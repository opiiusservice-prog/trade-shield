// The customer workspace: parties, screenings, review cases, shipments and re-screening runs.
// Pure data operations over one state object (the decrypted vault contents). The page calls these and then saves.
// Every change appends an event to the audit chain.
import { screen, ENGINE_VERSION, DEFAULT_THRESHOLDS } from "./engine.js";
import { appendEvent } from "./audit.js";
import { applyTransition, OPEN, partyReviewState } from "./cases.js";
import { can } from "./permissions.js";
import { randomId } from "./cryptoutil.js";
import { toCountryCode, normId } from "./normalize.js";
import { ROLES as PARTY_ROLES } from "./importer.js";

export const STATE_VERSION = 2;

export function newState(org = {}) {
  return {
    v: STATE_VERSION,
    org: { id: org.id || "", name: org.name || "" },
    settings: { thresholds: { ...DEFAULT_THRESHOLDS }, autoLockMinutes: 10 },
    parties: [], cases: [], shipments: [], rescreens: [], audit: [], anchors: [],
    datasetVersion: "", lastRescreenAt: "", lastBackupAt: "",
  };
}

const need = (actor, perm) => { if (!can(actor.role, perm)) throw new Error("Your role does not allow this action."); };
const clean = (s, max = 300) => String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);

/** Validate and clean party input. Throws on a missing name. */
export function cleanPartyInput(input) {
  const name = clean(input.name);
  if (!name) throw new Error("A party needs a name.");
  const identifiers = [];
  for (const [t, v] of input.identifiers || []) {
    const raw = clean(v, 200);
    if (raw && normId(t, raw) && !identifiers.some(([a, b]) => a === t && b === raw)) identifiers.push([t, raw]);
  }
  const roles = (Array.isArray(input.roles) ? input.roles : [input.role]).filter((r) => PARTY_ROLES[r]);
  return {
    name,
    type: ["entity", "person", "vessel", "aircraft"].includes(input.type) ? input.type : "",
    roles: roles.length ? [...new Set(roles)] : ["customer"],
    country: toCountryCode(input.country),
    identifiers,
    dob: clean(input.dob, 20),
    reference: clean(input.reference, 100),
    notes: clean(input.notes, 2000),
  };
}

export async function addParty(state, input, actor, { sample = false, now } = {}) {
  need(actor, "party.write");
  const at = now || new Date().toISOString();
  const p = { id: "p_" + randomId(9), ...cleanPartyInput(input), archived: false, sample: !!sample, createdAt: at, updatedAt: at, lastScreening: null, lastResult: null };
  state.parties.push(p);
  await appendEvent(state.audit, { type: "party.created", actor, ts: at, data: { partyId: p.id, name: p.name, roles: p.roles, country: p.country, sample: p.sample } });
  return p;
}

export async function updateParty(state, id, input, actor) {
  need(actor, "party.write");
  const p = getParty(state, id);
  const before = { name: p.name, type: p.type, country: p.country, identifiers: p.identifiers, dob: p.dob, roles: p.roles };
  Object.assign(p, cleanPartyInput({ ...p, ...input }), { updatedAt: new Date().toISOString() });
  const changed = Object.keys(before).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(p[k]));
  await appendEvent(state.audit, { type: "party.updated", actor, data: { partyId: p.id, name: p.name, changed } });
  return { party: p, needsRescreen: changed.some((k) => ["name", "type", "country", "identifiers", "dob"].includes(k)) };
}

export async function archiveParty(state, id, actor, archived = true) {
  need(actor, "party.archive");
  const p = getParty(state, id);
  p.archived = archived; p.updatedAt = new Date().toISOString();
  await appendEvent(state.audit, { type: archived ? "party.archived" : "party.restored", actor, data: { partyId: p.id, name: p.name } });
}

/** Delete a party and its review cases. The audit chain keeps the events that mention it (they cannot be removed without breaking the chain). */
export async function deleteParty(state, id, actor, reason) {
  need(actor, "party.delete");
  const p = getParty(state, id);
  if (clean(reason).length < 5) throw new Error("Give a reason for deleting this party.");
  state.parties = state.parties.filter((x) => x.id !== id);
  const removedCases = state.cases.filter((c) => c.partyId === id).length;
  state.cases = state.cases.filter((c) => c.partyId !== id);
  for (const sh of state.shipments) sh.parties = sh.parties.filter((x) => x.partyId !== id);
  await appendEvent(state.audit, { type: "party.deleted", actor, data: { partyId: id, name: p.name, reason: clean(reason), removedCases } });
}

export function getParty(state, id) {
  const p = state.parties.find((x) => x.id === id);
  if (!p) throw new Error("Party not found.");
  return p;
}

// a short fingerprint of what a listed record says, so a re-screen can tell a changed record from an unchanged one
const recordPrint = (m) => JSON.stringify([m.primaryName, m.aliases, m.countries, m.identifiers, m.programmes]);
const partyPrint = (p) => JSON.stringify([p.name, p.type, p.country, p.identifiers, p.dob]);

/**
 * Screen one party against the loaded dataset. Opens a review case for each potential match that has no case yet.
 * A match that a reviewer already marked as a false positive is not re-opened while neither the party details nor the
 * listed record have changed; the screening record says so.
 */
export async function screenParty(state, index, id, actor, ctx = {}) {
  need(actor, "screen.run");
  const p = getParty(state, id);
  const at = ctx.now || new Date().toISOString();
  const res = screen(index, p, { thresholds: state.settings.thresholds, now: at });
  const opened = [], suppressed = [];
  for (const m of res.potentialMatches) {
    const existing = state.cases.filter((c) => c.partyId === p.id && c.recordId === m.recordId);
    const open = existing.find((c) => OPEN.has(c.status));
    if (open) { open.latest = { score: m.score, band: m.band, at, datasetVersion: res.datasetVersion }; open.removedFromList = false; continue; }
    const decided = existing.find((c) => c.status === "false_positive" && c.recordPrint === recordPrint(m) && c.partyPrint === partyPrint(p));
    if (decided) { suppressed.push({ caseId: decided.id, recordId: m.recordId }); continue; }
    const c = { id: "c_" + randomId(9), partyId: p.id, partyName: p.name, recordId: m.recordId, status: "new", createdAt: at, updatedAt: at,
      match: m, recordPrint: recordPrint(m), partyPrint: partyPrint(p), datasetVersion: res.datasetVersion, assignee: null, notes: [], history: [], decision: null,
      latest: { score: m.score, band: m.band, at, datasetVersion: res.datasetVersion }, removedFromList: false, shipmentRef: ctx.shipmentRef || "" };
    state.cases.push(c);
    opened.push(c);
  }
  const previous = p.lastScreening;
  p.lastScreening = { at, datasetVersion: res.datasetVersion, engineVersion: ENGINE_VERSION, matchRecordIds: res.potentialMatches.map((m) => m.recordId),
    scores: Object.fromEntries(res.potentialMatches.map((m) => [m.recordId, m.score])), suppressed: suppressed.map((s) => s.recordId) };
  p.lastResult = res;
  const ev = await appendEvent(state.audit, { type: "screening.performed", actor, ts: at, data: {
    partyId: p.id, name: p.name, datasetVersion: res.datasetVersion, engineVersion: ENGINE_VERSION, sources: ctx.sources || [],
    thresholds: res.thresholds, potentialMatches: res.potentialMatches.map((m) => ({ recordId: m.recordId, list: m.list, score: m.score, band: m.band })),
    casesOpened: opened.map((c) => c.id), previouslyReviewed: suppressed, context: ctx.context || "manual", shipmentRef: ctx.shipmentRef || "" } });
  for (const c of opened) {
    c.evidence = [{ auditSeq: ev.seq, auditHash: ev.hash }];
    await appendEvent(state.audit, { type: "case.created", actor, ts: at, data: { caseId: c.id, partyId: p.id, recordId: c.recordId, list: c.match.list, score: c.match.score, band: c.match.band } });
  }
  return { result: res, opened, suppressed, previous };
}

/**
 * Re-screen stored parties whose last screening used an older dataset version (or all, with force).
 * Records what changed: newly detected potential matches, matches that disappeared, and changed scores.
 */
export async function rescreenAll(state, index, actor, { force = false, onProgress, now, sources } = {}) {
  need(actor, "screen.run");
  const todo = state.parties.filter((p) => !p.archived && (force || !p.lastScreening || p.lastScreening.datasetVersion !== index.version));
  const run = { id: "r_" + randomId(9), at: now || new Date().toISOString(), toVersion: index.version, fromVersions: [], partiesScreened: 0, newMatches: [], removedMatches: [], changedMatches: [] };
  const from = new Set();
  let k = 0;
  for (const p of todo) {
    const before = p.lastScreening;
    if (before) from.add(before.datasetVersion);
    const { result } = await screenParty(state, index, p.id, actor, { context: "rescreen", sources, now: run.at });
    const oldIds = new Set(before ? before.matchRecordIds : []);
    const newIds = new Set(result.potentialMatches.map((m) => m.recordId));
    if (before) {
      for (const m of result.potentialMatches) {
        if (!oldIds.has(m.recordId)) run.newMatches.push({ partyId: p.id, name: p.name, recordId: m.recordId, list: m.list, score: m.score });
        else if (Math.abs((before.scores?.[m.recordId] ?? m.score) - m.score) >= 0.01) run.changedMatches.push({ partyId: p.id, name: p.name, recordId: m.recordId, from: before.scores[m.recordId], to: m.score });
      }
      for (const rid of oldIds) if (!newIds.has(rid)) {
        run.removedMatches.push({ partyId: p.id, name: p.name, recordId: rid });
        for (const c of state.cases.filter((x) => x.partyId === p.id && x.recordId === rid && OPEN.has(x.status))) c.removedFromList = true;
      }
    }
    run.partiesScreened++;
    if (onProgress && ++k % 25 === 0) await onProgress(k, todo.length);
  }
  run.fromVersions = [...from];
  state.rescreens.unshift(run);
  state.rescreens = state.rescreens.slice(0, 200);
  state.datasetVersion = index.version;
  state.lastRescreenAt = run.at;
  await appendEvent(state.audit, { type: "rescreen.run", actor, ts: run.at, data: { runId: run.id, fromVersions: run.fromVersions, toVersion: run.toVersion,
    partiesScreened: run.partiesScreened, newMatches: run.newMatches.length, removedMatches: run.removedMatches.length, changedMatches: run.changedMatches.length } });
  return run;
}

// ---------- review cases ----------
export async function changeCase(state, caseId, to, actor, input = {}) {
  const c = state.cases.find((x) => x.id === caseId);
  if (!c) throw new Error("Case not found.");
  const h = applyTransition(c, to, actor, input);
  const ev = await appendEvent(state.audit, { type: "case.status_changed", actor, ts: h.at, data: { caseId, partyId: c.partyId, recordId: c.recordId, from: h.from, to: h.to, action: to, note: h.note, reason: h.reason, evidence: h.evidence } });
  (c.evidence || (c.evidence = [])).push({ auditSeq: ev.seq, auditHash: ev.hash });
  return c;
}
export async function assignCase(state, caseId, assignee, actor) {
  need(actor, "case.assign");
  const c = state.cases.find((x) => x.id === caseId);
  if (!c) throw new Error("Case not found.");
  c.assignee = assignee ? { id: clean(assignee.id, 80), name: clean(assignee.name, 120) } : null;
  c.updatedAt = new Date().toISOString();
  await appendEvent(state.audit, { type: "case.assigned", actor, data: { caseId, assignee: c.assignee } });
}
export async function addCaseNote(state, caseId, text, actor) {
  need(actor, "case.note");
  const c = state.cases.find((x) => x.id === caseId);
  if (!c) throw new Error("Case not found.");
  const t = clean(text, 4000);
  if (!t) throw new Error("The note is empty.");
  const n = { at: new Date().toISOString(), by: actor, text: t };
  c.notes.push(n); c.updatedAt = n.at;
  await appendEvent(state.audit, { type: "case.note_added", actor, ts: n.at, data: { caseId, note: t } });
}

// ---------- shipments ----------
export async function createShipment(state, { reference, parties, notes }, actor) {
  need(actor, "shipment.write");
  const ref = clean(reference, 80);
  if (!ref) throw new Error("A shipment needs a reference (booking, house bill or file number).");
  if (state.shipments.some((s) => s.reference.toLowerCase() === ref.toLowerCase())) throw new Error("A shipment with this reference already exists.");
  const list = [];
  for (const x of parties || []) {
    if (!x.partyId || !state.parties.some((p) => p.id === x.partyId)) throw new Error("Each shipment party must be in the Customer Directory.");
    if (!PARTY_ROLES[x.role]) throw new Error("Unknown shipment role.");
    if (!list.some((y) => y.partyId === x.partyId && y.role === x.role)) list.push({ partyId: x.partyId, role: x.role });
  }
  if (!list.length) throw new Error("Add at least one party to the shipment.");
  const sh = { id: "s_" + randomId(9), reference: ref, notes: clean(notes, 2000), createdAt: new Date().toISOString(), createdBy: actor, parties: list, screenings: [] };
  state.shipments.unshift(sh);
  await appendEvent(state.audit, { type: "shipment.created", actor, data: { shipmentId: sh.id, reference: ref, parties: list } });
  return sh;
}
export async function screenShipment(state, index, shipmentId, actor, ctx = {}) {
  const sh = state.shipments.find((s) => s.id === shipmentId);
  if (!sh) throw new Error("Shipment not found.");
  const at = new Date().toISOString();
  for (const x of sh.parties) await screenParty(state, index, x.partyId, actor, { ...ctx, context: "shipment", shipmentRef: sh.reference, now: at });
  sh.screenings.unshift({ at, datasetVersion: index.version, engineVersion: ENGINE_VERSION, by: actor });
  await appendEvent(state.audit, { type: "shipment.screened", actor, ts: at, data: { shipmentId: sh.id, reference: sh.reference, datasetVersion: index.version, parties: sh.parties.length } });
  return sh;
}
/** Review position of a shipment. Never says "cleared": the best it says is that no open alerts remain. */
export function shipmentState(state, sh) {
  if (!sh.screenings.length) return { key: "not_screened", label: "Not screened yet" };
  const states = sh.parties.map((x) => { const p = state.parties.find((y) => y.id === x.partyId); return p ? partyReviewState(p, state.cases).key : "missing"; });
  if (states.includes("confirmed")) return { key: "confirmed", label: "Confirmed match recorded on a party" };
  if (states.includes("escalated")) return { key: "escalated", label: "A party is escalated" };
  if (states.includes("pending")) return { key: "pending", label: "Potential match: review pending" };
  if (states.includes("not_screened")) return { key: "not_screened", label: "A party is not screened yet" };
  return { key: "no_open", label: "No open alerts on screened parties" };
}

// ---------- overview ----------
export function dashboard(state) {
  const live = state.parties.filter((p) => !p.archived);
  const by = (k) => state.cases.filter((c) => c.status === k).length;
  const since = Date.now() - 7 * 864e5;
  return {
    parties: live.length,
    screened: live.filter((p) => p.lastScreening).length,
    newCases: by("new"),
    needingReview: state.cases.filter((c) => OPEN.has(c.status)).length,
    pending: by("under_review") + by("awaiting_info"),
    escalated: by("escalated"),
    closed: by("false_positive") + by("confirmed_match") + by("closed"),
    screenedLast7Days: state.audit.filter((e) => e.type === "screening.performed" && Date.parse(e.ts) >= since).length,
    recent: state.audit.slice(-12).reverse(),
  };
}
