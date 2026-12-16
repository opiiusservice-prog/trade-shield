// Local storage in IndexedDB.
//   meta      device id, vault headers (salt + wrapped key, no secrets), cached entitlement token (signed, short-lived)
//   vault     the workspace, AES-256-GCM encrypted (only ciphertext is stored)
//   snapshots encrypted copies taken before a restore or migration, so a mistake can be undone
//   datasets  the public sanctions dataset and its signed manifest (public data; checked against its hash every load)
import { encryptJSON, decryptJSON } from "../shared/vault.js";
import { randomId } from "../shared/cryptoutil.js";

const DB_NAME = "hugo-trade-shield-v2";
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const rq = indexedDB.open(DB_NAME, 1);
    rq.onupgradeneeded = () => { for (const s of ["meta", "vault", "snapshots", "datasets"]) if (!rq.result.objectStoreNames.contains(s)) rq.result.createObjectStore(s); };
    rq.onsuccess = () => res(rq.result);
    rq.onerror = () => rej(new Error("This browser blocked local storage (private window?). Trade Shield needs it to keep your records."));
  });
  return dbp;
}
async function tx(store, mode, fn) {
  const db = await open();
  return new Promise((res, rej) => {
    const t = db.transaction(store, mode);
    const r = fn(t.objectStore(store));
    t.oncomplete = () => res(r && "result" in r ? r.result : undefined);
    t.onerror = () => rej(t.error || new Error("Storage error"));
    t.onabort = () => rej(t.error || new Error("Storage was full or blocked"));
  });
}
export const getItem = (store, key) => tx(store, "readonly", (s) => s.get(key));
export const setItem = (store, key, value) => tx(store, "readwrite", (s) => s.put(value, key));
export const delItem = (store, key) => tx(store, "readwrite", (s) => s.delete(key));
export const keys = (store) => tx(store, "readonly", (s) => s.getAllKeys());

export async function deviceId() {
  let id = await getItem("meta", "deviceId");
  if (!id) { id = "dev_" + randomId(18); await setItem("meta", "deviceId", id); }
  return id;
}

export const vaultHeader = (orgId) => getItem("meta", "vault:" + orgId);
export const saveVaultHeader = (orgId, h) => setItem("meta", "vault:" + orgId, h);

export async function loadState(orgId, key) {
  const box = await getItem("vault", "state:" + orgId);
  if (!box) return null;
  return decryptJSON(key, box, "state:" + orgId);
}
export async function saveState(orgId, key, state) {
  const box = await encryptJSON(key, state, "state:" + orgId);
  box.savedAt = new Date().toISOString();
  await setItem("vault", "state:" + orgId, box);
}
export async function snapshot(orgId, key, state, reason) {
  const box = await encryptJSON(key, state, "snapshot:" + orgId);
  const id = new Date().toISOString() + "-" + reason;
  await setItem("snapshots", orgId + "|" + id, { ...box, reason, at: new Date().toISOString() });
  const all = (await keys("snapshots")).filter((k) => String(k).startsWith(orgId + "|")).sort();
  for (const k of all.slice(0, Math.max(0, all.length - 5))) await delItem("snapshots", k);   // keep the 5 newest
  return id;
}
export async function listSnapshots(orgId) {
  const out = [];
  for (const k of (await keys("snapshots")).filter((k) => String(k).startsWith(orgId + "|"))) { const v = await getItem("snapshots", k); out.push({ key: k, at: v.at, reason: v.reason }); }
  return out.sort((a, b) => b.at.localeCompare(a.at));
}
export async function loadSnapshot(orgId, k, key) { return decryptJSON(key, await getItem("snapshots", k), "snapshot:" + orgId); }

/** Erase everything this app stored for one organisation on this device. */
export async function eraseOrg(orgId) {
  await delItem("vault", "state:" + orgId);
  await delItem("meta", "vault:" + orgId);
  for (const k of (await keys("snapshots")).filter((k) => String(k).startsWith(orgId + "|"))) await delItem("snapshots", k);
}
