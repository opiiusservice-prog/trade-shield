// Screening activity record: an append-only list of events linked by SHA-256 hashes (a hash chain).
// Each event stores the hash of the one before it, so changing, removing or reordering any earlier event breaks
// every hash after it. On its own a local chain can be rebuilt by someone with full access to the device, so the
// app also sends the latest hash (never the content) to the server, which returns a signed receipt ("anchor").
// An anchored part of the chain cannot be rewritten without the change being detected.
import { canonical, sha256Hex, importPublicJwk, verifyObject } from "./cryptoutil.js";

export const GENESIS = "0".repeat(64);

export const EVENT_TYPES = {
  "vault.created": "Encrypted vault created", "vault.unlocked": "Vault unlocked", "vault.locked": "Vault locked","vault.password_changed": "Vault password changed",
  "party.created": "Party created", "party.updated": "Party updated", "party.archived": "Party archived", "party.restored": "Party restored", "party.deleted": "Party deleted",
  "screening.performed": "Screening performed", "rescreen.run": "Re-screening run", "case.created": "Review case opened",
  "case.status_changed": "Review status changed", "case.assigned": "Case assigned", "case.note_added": "Review note added",
  "shipment.created": "Shipment created", "shipment.updated": "Shipment updated", "shipment.screened": "Shipment parties screened",
  "import.completed": "Bulk import completed", "report.generated": "Screening activity report generated",
  "backup.exported": "Encrypted backup exported", "backup.restored": "Backup restored", "settings.changed": "Settings changed",
  "data.exported": "Data exported", "data.erased": "Local data erased", "dataset.loaded": "Dataset version loaded",
  "anchor.recorded": "Audit anchor received from server", "sample.loaded": "Demonstration data loaded",
};

async function hashOf(ev) {
  const { hash, ...rest } = ev;
  return sha256Hex(canonical(rest));
}

/** Append one event. `chain` is the existing array (oldest first). Returns the new event (and pushes it). */
export async function appendEvent(chain, { type, actor, data, ts }) {
  if (!EVENT_TYPES[type]) throw new Error("unknown audit event type " + type);
  const prev = chain.length ? chain[chain.length - 1] : null;
  const ev = {
    seq: prev ? prev.seq + 1 : 1,
    ts: ts || new Date().toISOString(),
    type,
    actor: { id: actor?.id || "", name: actor?.name || "", role: actor?.role || "" },
    data: data || {},
    prev: prev ? prev.hash : GENESIS,
  };
  ev.hash = await hashOf(ev);
  chain.push(ev);
  return ev;
}

/** Re-compute every hash. Returns { ok, count, head, brokenAt, reason }. */
export async function verifyChain(chain) {
  let prev = GENESIS;
  for (let i = 0; i < chain.length; i++) {
    const ev = chain[i];
    if (ev.seq !== i + 1) return { ok: false, count: chain.length, brokenAt: i + 1, reason: "Events are missing or out of order." };
    if (ev.prev !== prev) return { ok: false, count: chain.length, brokenAt: ev.seq, reason: "An earlier event was changed or removed." };
    if ((await hashOf(ev)) !== ev.hash) return { ok: false, count: chain.length, brokenAt: ev.seq, reason: "This event was changed after it was recorded." };
    prev = ev.hash;
  }
  return { ok: true, count: chain.length, head: prev, brokenAt: null, reason: "" };
}

/**
 * Check server receipts against the chain. A receipt is { payload: { org, device, seq, head, serverTime }, sig, kid }.
 * Returns per-receipt results; a receipt whose head no longer matches the event at its seq proves the chain was rewritten.
 */
export async function verifyAnchors(chain, receipts, publicJwk) {
  const key = publicJwk ? await importPublicJwk(publicJwk) : null;
  const out = [];
  for (const rc of receipts || []) {
    const sigOk = key ? await verifyObject(key, rc.payload, rc.sig) : false;
    const ev = chain[rc.payload.seq - 1];
    out.push({ seq: rc.payload.seq, serverTime: rc.payload.serverTime, signatureValid: sigOk, matchesChain: !!ev && ev.hash === rc.payload.head });
  }
  return out;
}
