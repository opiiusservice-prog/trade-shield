// Encrypted backups, restore (with an automatic snapshot first) and import from the old version of the app.
import { ctx, save, actor, orgId } from "./session.js";
import * as store from "./store.js";
import { makeBackup, openBackup } from "../shared/vault.js";
import { appendEvent, verifyChain } from "../shared/audit.js";
import { addParty, STATE_VERSION } from "../shared/workspace.js";
import { partyKey } from "../shared/importer.js";
import { normId } from "../shared/normalize.js";
import { download } from "./core.js";

const today = () => new Date().toISOString().slice(0, 10);

/** Build an encrypted backup file of the whole workspace and download it. */
export async function exportBackup(password) {
  const st = ctx.state;
  st.lastBackupAt = new Date().toISOString();
  await appendEvent(st.audit, { type: "backup.exported", actor: actor(), data: { parties: st.parties.length, cases: st.cases.length, events: st.audit.length + 1 } });
  const text = await makeBackup({ kind: "hugo-ts-workspace", state: st }, password, { app: "2.1.0", org: st.org.name });
  await save();
  download(`trade-shield-backup-${today()}.tsbackup`, text, "application/json");
}

/** Replace the workspace with a backup. The current workspace is snapshotted (encrypted) first, so this can be undone. */
export async function restoreFromFile(text, password, { firstRun = false } = {}) {
  const { header, payload } = await openBackup(text, password);
  const incoming = payload?.state;
  if (payload?.kind !== "hugo-ts-workspace" || !incoming || incoming.v !== STATE_VERSION) throw new Error("This backup is not a Trade Shield workspace this version can read.");
  if (incoming.org?.id && incoming.org.id !== orgId()) throw new Error("This backup belongs to a different organisation and was not restored.");
  const chain = await verifyChain(incoming.audit || []);
  if (!firstRun) await store.snapshot(orgId(), ctx.key, ctx.state, "before-restore");
  ctx.state = incoming;
  await appendEvent(incoming.audit, { type: "backup.restored", actor: actor(), data: { backupCreated: header.created, parties: incoming.parties.length,
    cases: incoming.cases.length, chainOk: chain.ok, chainProblem: chain.reason || "" } });
  await save();
  return { header, chain };
}

export async function restoreSnapshot(key) {
  const snap = await store.loadSnapshot(orgId(), key, ctx.key);
  await store.snapshot(orgId(), ctx.key, ctx.state, "before-snapshot-restore");
  ctx.state = snap;
  await appendEvent(snap.audit, { type: "backup.restored", actor: actor(), data: { fromSnapshot: key.split("|")[1] } });
  await save();
}

// ---------- the previous (v1) app stored plaintext JSON: { v: 1, parties: [{ name, cc, ids }], audit: [...] } ----------
function legacyIds(text) {
  const out = [];
  for (const piece of String(text || "").split(/[,;|\s]+/).filter(Boolean)) {
    if (/@/.test(piece) && normId("email", piece)) out.push(["email", piece]);
    else if (/^(imo)?\d{7}$/i.test(piece) && normId("imo", piece)) out.push(["imo", piece]);
    else if (/\.[a-z]{2,}$/i.test(piece) && normId("web", piece)) out.push(["web", piece]);
  }
  return out;
}

export function readLegacy(text) {
  let d;
  try { d = JSON.parse(text); } catch { throw new Error("This file is not a backup from the earlier Trade Shield app."); }
  if (!d || d.v !== 1 || !Array.isArray(d.parties)) throw new Error("This file is not a backup from the earlier Trade Shield app.");
  return d;
}

/** Import parties from an old plaintext backup. Its old activity log is kept for reference, marked unverified. */
export async function importLegacy(d) {
  const st = ctx.state;
  await store.snapshot(orgId(), ctx.key, st, "before-legacy-import");
  const have = new Set(st.parties.map(partyKey));
  let added = 0, skipped = 0;
  for (const p of d.parties) {
    const input = { name: String(p.name || "").slice(0, 300), country: p.cc || "", identifiers: legacyIds(p.ids), role: "customer" };
    if (!input.name) { skipped++; continue; }
    const k = partyKey({ name: input.name, country: String(input.country).toUpperCase() });
    if (have.has(k)) { skipped++; continue; }
    await addParty(st, input, actor(), { sample: !!p.sample });
    have.add(k); added++;
  }
  const legacyEvents = Array.isArray(d.audit) ? d.audit.slice(-5000) : [];
  st.legacyLog = { importedAt: new Date().toISOString(), verified: false, note: "Copied from the earlier app's plaintext file. It had no tamper protection, so it cannot be verified.", events: legacyEvents };
  await appendEvent(st.audit, { type: "import.completed", actor: actor(), data: { source: "earlier Trade Shield app (plaintext v1 backup)", added, skipped, legacyEventsKeptUnverified: legacyEvents.length } });
  await save();
  return { added, skipped, legacyEvents: legacyEvents.length };
}
