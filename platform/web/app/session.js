// The running session: who is signed in, what the organisation may do, the unlocked workspace and the loaded dataset.
// Trust rules:
//  - plan, role and organisation come ONLY from a server-signed entitlement token, checked here with the server's public key;
//    the server enforces the same rules again on every request that touches accounts, team, datasets or audit anchors.
//  - the dataset is used only after its manifest signature AND its SHA-256 have been checked.
//  - customer records live only in the encrypted local vault; only audit-chain hashes are sent to the server.
import * as API from "./api.js";
import * as store from "./store.js";
import { importPublicJwk, verifyToken, fromUtf8 } from "../shared/cryptoutil.js";
import { verifySignedManifest, verifyDatasetBytes, releaseFreshness, sourceFreshness } from "../shared/manifest.js";
import { buildIndex } from "../shared/engine.js";
import { appendEvent } from "../shared/audit.js";
import { newState, STATE_VERSION, rescreenAll } from "../shared/workspace.js";
import { can } from "../shared/permissions.js";

export const ctx = {
  config: null,          // { keys: { entitlement, dataset, audit }, pricing, billingEnabled }
  me: null,              // /api/me result (account details shown in the UI)
  ent: null,             // verified entitlement payload { sub, name, role, org, orgName, plan, planUntil, exp }
  entProblem: null,      // { code, message } when the server refused an entitlement
  offline: false,
  deviceId: "",
  key: null, header: null, state: null,
  manifest: null, index: null, datasetProblem: null,
  lastAnchorAt: 0,
};

export const orgId = () => ctx.ent?.org || ctx.me?.org?.id || "";
/** Writing is allowed only with a valid, unexpired entitlement. Without one the workspace opens read-only. */
export const writable = () => !!ctx.ent && ctx.ent.exp * 1000 > Date.now() && ["pilot", "active", "past_due"].includes(ctx.ent.plan);
export const actor = () => ({ id: ctx.ent?.sub || ctx.me?.user?.id || "", name: ctx.ent?.name || ctx.me?.user?.name || "", role: writable() ? ctx.ent.role : "viewer" });
export const realRole = () => ctx.ent?.role || ctx.me?.role || "viewer";
export const allowed = (perm) => can(actor().role, perm);

// ------------------------------------------------------------------ config + account
export async function loadConfig() {
  try {
    ctx.config = await API.get("/api/config");
    await store.setItem("meta", "config", ctx.config);
  } catch (e) {
    if (e.status !== 0) throw e;
    ctx.offline = true;
    ctx.config = await store.getItem("meta", "config");
    if (!ctx.config) throw new Error("Trade Shield cannot reach its server and has never been set up on this device.");
  }
  ctx.deviceId = await store.deviceId();
}

/** Returns "signed_in", "signed_out" or "offline". */
export async function loadMe() {
  try { ctx.me = await API.get("/api/me"); return "signed_in"; }
  catch (e) {
    if (e.status === 401) { ctx.me = null; return "signed_out"; }
    if (e.status === 0) { ctx.offline = true; return "offline"; }
    throw e;
  }
}

const deviceName = () => {
  const ua = navigator.userAgent;
  const b = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "Mac" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Linux/.test(ua) ? "Linux" : "";
  return `${b}${os ? " on " + os : ""}`;
};

async function checkToken(token) {
  if (!token || !ctx.config?.keys?.entitlement) return null;
  const p = await verifyToken(await importPublicJwk(ctx.config.keys.entitlement), token);
  if (!p || p.iss !== "hugo-trade-shield" || p.device !== ctx.deviceId) return null;
  return p;
}

/** Ask the server for a fresh entitlement token; fall back to a cached, still-valid one when offline. */
export async function refreshEntitlement() {
  ctx.entProblem = null;
  try {
    const r = await API.post("/api/entitlement", { deviceId: ctx.deviceId, deviceName: deviceName() });
    const p = await checkToken(r.token);
    if (!p) throw new Error("The server's entitlement could not be verified.");
    ctx.ent = p;
    await store.setItem("meta", "ent:" + p.org, r.token);
    await store.setItem("meta", "lastOrg", p.org);
  } catch (e) {
    if (e.status === 0) {
      ctx.offline = true;
      const org = ctx.me?.org?.id || (await store.getItem("meta", "lastOrg"));
      ctx.ent = org ? await checkToken(await store.getItem("meta", "ent:" + org)) : null;
      if (!ctx.ent) ctx.entProblem = { code: "offline", message: "You are offline and the saved permission on this device has expired. Connect to the internet to continue editing." };
    } else {
      ctx.ent = null;
      ctx.entProblem = { code: e.code || "error", message: e.message };
      if (e.code === "device_revoked" || e.code === "not_entitled") {
        const org = ctx.me?.org?.id;
        if (org) await store.delItem("meta", "ent:" + org);
      }
    }
  }
  return ctx.ent;
}

// ------------------------------------------------------------------ vault
export const hasVault = async () => !!(await store.vaultHeader(orgId()));

export async function openVault(header, key) {
  ctx.header = header; ctx.key = key;
  let st = await store.loadState(orgId(), key);
  if (!st) {
    st = newState({ id: orgId(), name: ctx.ent?.orgName || ctx.me?.org?.name || "" });
    await appendEvent(st.audit, { type: "vault.created", actor: actor(), data: { device: ctx.deviceId } });
  }
  if (st.v !== STATE_VERSION) throw new Error("This workspace was saved by a newer version of Trade Shield. Reload the page.");
  if (ctx.ent?.orgName && st.org.name !== ctx.ent.orgName) st.org.name = ctx.ent.orgName;
  ctx.state = st;
  await appendEvent(st.audit, { type: "vault.unlocked", actor: actor(), data: { device: ctx.deviceId } });
  await save();
  announceUnlock();
}

let saving = Promise.resolve();
/** Encrypt and store the workspace. Saves run one at a time, in order. */
export function save() {
  const st = ctx.state, key = ctx.key, org = orgId();
  if (!st || !key) return saving;
  saving = saving.then(() => store.saveState(org, key, st)).catch((e) => { console.error(e); throw new Error("Could not save on this device: " + e.message); });
  maybeAnchor();
  return saving;
}

export async function lock(reason = "") {
  if (ctx.state && ctx.key) {
    try { await appendEvent(ctx.state.audit, { type: "vault.locked", actor: actor(), data: { reason } }); await save(); await anchorNow(); } catch {}
  }
  ctx.key = null; ctx.state = null; ctx.header = null;
}

// only one tab may hold the workspace open, so two tabs can never overwrite each other's changes
const chan = "BroadcastChannel" in window ? new BroadcastChannel("hugo-trade-shield") : null;
let onOtherTab = null;
export const onOtherTabUnlock = (fn) => (onOtherTab = fn);
function announceUnlock() { chan && chan.postMessage({ t: "unlocked", device: ctx.deviceId, at: Date.now(), tab: TAB }); }
const TAB = Math.random().toString(36).slice(2);
if (chan) chan.onmessage = (e) => { if (e.data?.t === "unlocked" && e.data.tab !== TAB && ctx.state && onOtherTab) onOtherTab(); };

// ------------------------------------------------------------------ audit anchors
/** Send only the head hash and sequence number of the activity record to the server, which signs a time receipt. */
export async function anchorNow() {
  const st = ctx.state;
  if (!st || !st.audit.length || !writable() || ctx.offline) return null;
  const head = st.audit[st.audit.length - 1];
  if (st.anchors[0] && st.anchors[0].payload.seq === head.seq) return st.anchors[0];
  try {
    const r = await API.post("/api/audit/anchor", { deviceId: ctx.deviceId, seq: head.seq, head: head.hash });
    st.anchors.unshift(r.receipt);
    st.anchors = st.anchors.slice(0, 500);
    ctx.lastAnchorAt = Date.now();
    await store.saveState(orgId(), ctx.key, st);
    return r.receipt;
  } catch (e) {
    if (e.status === 409) ctx.anchorProblem = e.message;
    return null;
  }
}
let anchorTimer = null;
function maybeAnchor() {
  if (anchorTimer) return;
  const wait = Math.max(0, 60000 - (Date.now() - ctx.lastAnchorAt));
  anchorTimer = setTimeout(() => { anchorTimer = null; anchorNow(); }, wait);
}

// ------------------------------------------------------------------ dataset
/**
 * Load the current signed dataset. Uses the cached copy when the server has nothing newer or cannot be reached.
 * Every load re-checks the signature and the hash, including for cached copies.
 */
export async function loadDataset(onStatus = () => {}) {
  ctx.datasetProblem = null;
  const keys = [ctx.config.keys.dataset];
  let signed = null, url = null;
  try {
    onStatus("Checking for the latest sanctions data…");
    const r = await API.get("/api/datasets/current");
    signed = r.signed; url = r.url;
  } catch (e) {
    if (e.status === 0) ctx.offline = true;
    else if (e.status !== 404 && e.status !== 402) ctx.datasetProblem = e.message;
    else if (e.status === 402) ctx.datasetProblem = e.message;
  }
  const cached = await store.getItem("datasets", "current");
  let manifest = null, bytes = null;
  if (signed) {
    const v = await verifySignedManifest(signed, keys);
    if (!v.ok) { ctx.datasetProblem = v.reason; signed = null; }
    else manifest = v.manifest;
  }
  if (manifest && cached && cached.signed.manifest.version === manifest.version) bytes = cached.bytes;
  else if (manifest) {
    onStatus(`Downloading sanctions data (${Math.round(manifest.dataset.bytes / 1e6)} MB, once per release)…`);
    try { bytes = await API.getBytes(url); } catch (e) { ctx.datasetProblem = "The new dataset could not be downloaded: " + e.message; manifest = null; }
  }
  if (!manifest && cached) {           // fall back to the last verified copy on this device
    const v = await verifySignedManifest(cached.signed, keys);
    if (v.ok) { manifest = v.manifest; bytes = cached.bytes; signed = cached.signed; }
  }
  if (!manifest || !bytes) {
    ctx.manifest = null; ctx.index = null;
    if (!ctx.datasetProblem) ctx.datasetProblem = "No sanctions dataset has been published yet.";
    return null;
  }
  onStatus("Checking the dataset's integrity…");
  const h = await verifyDatasetBytes(bytes, manifest);
  if (!h.ok) {
    await store.delItem("datasets", "current");
    ctx.manifest = null; ctx.index = null;
    ctx.datasetProblem = "The dataset did not match its signed fingerprint and was not used. It will be downloaded again next time.";
    return null;
  }
  if (!cached || cached.signed.manifest.version !== manifest.version) await store.setItem("datasets", "current", { signed: signed || cached.signed, bytes });
  onStatus("Preparing the matching index…");
  const dataset = JSON.parse(fromUtf8(bytes));
  if (dataset.version !== manifest.version) { ctx.datasetProblem = "The dataset version does not match its manifest."; return null; }
  ctx.manifest = manifest;
  ctx.index = buildIndex(dataset);
  return manifest;
}

export const sourcesForAudit = () => (ctx.manifest?.sources || []).map((s) => ({ id: s.id, status: s.status, retrievedAt: s.retrieved_at, publishedAt: s.published_at || "", sha256: s.sha256 || "" }));

/** Overall data freshness for the top bar. */
export function dataHealth() {
  if (!ctx.manifest) return { status: "bad", text: "No sanctions data loaded" };
  const rel = releaseFreshness(ctx.manifest);
  const src = ctx.manifest.sources.map((s) => sourceFreshness(s));
  const bad = src.filter((s) => s.status === "failed").length;
  const stale = src.filter((s) => s.status === "stale").length + (rel.status === "stale" ? 1 : 0);
  if (bad) return { status: "bad", text: `${bad} source${bad > 1 ? "s" : ""} not current`, rel };
  if (stale) return { status: "warn", text: "Data may be stale", rel };
  return { status: "ok", text: "Sanctions data current", rel };
}

/** Re-screen stored parties when the dataset version changed since they were last screened. */
export async function autoRescreen(onProgress) {
  const st = ctx.state;
  if (!st || !ctx.index || !writable() || !allowed("screen.run")) return null;
  const due = st.parties.filter((p) => !p.archived && (!p.lastScreening || p.lastScreening.datasetVersion !== ctx.index.version));
  if (!due.some((p) => p.lastScreening)) { if (st.datasetVersion !== ctx.index.version && !due.length) { st.datasetVersion = ctx.index.version; await save(); } return null; }
  const run = await rescreenAll(st, ctx.index, actor(), { onProgress, sources: sourcesForAudit() });
  await save();
  return run;
}
