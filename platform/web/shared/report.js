// Screening Activity Reports. A record of screening work done with Hugo Trade Shield.
// It is NOT a government certificate, a compliance certificate or a legal clearance.
import { partyReviewState, STATUS } from "./cases.js";
import { shipmentState } from "./workspace.js";
import { BAND_LABEL } from "./engine.js";

export const LIMITATIONS = [
  "This is a screening activity report produced by software. It is not a government certificate, a compliance certificate or a legal clearance.",
  "Similarity scores show how alike two names are. They do not establish identity. Potential matches must be confirmed against the official source.",
  "“No potential match found” means no listed record met the configured thresholds in the dataset version shown. It does not mean a party or shipment is legally cleared.",
  "Results depend on the dataset version, the source freshness shown, and the information entered for each party.",
  "Timestamps come from the device that did the screening, unless a server anchor receipt is listed. They are not independent trusted timestamps.",
];

export function csvCell(v) {
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;          // stop spreadsheet formula injection
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export const csvLine = (arr) => arr.map(csvCell).join(",");

function sourcesFrom(manifest) {
  return (manifest?.sources || []).map((s) => ({ id: s.id, name: s.name, authority: s.authority, retrievedAt: s.retrieved_at || "",
    publishedAt: s.published_at || "", records: s.record_count, sha256: s.sha256 || "", status: s.status }));
}

function partyBlock(state, p, role) {
  const cases = state.cases.filter((c) => c.partyId === p.id);
  const res = p.lastResult;
  return {
    partyId: p.id, name: p.name, role: role || (p.roles || []).join(", "), type: p.type, country: p.country,
    identifiers: (p.identifiers || []).map(([t, v]) => `${t}: ${v}`).join("; "),
    screenedAt: p.lastScreening?.at || "", datasetVersion: p.lastScreening?.datasetVersion || "", engineVersion: p.lastScreening?.engineVersion || "",
    reviewStatus: partyReviewState(p, state.cases).label,
    potentialMatches: (res?.potentialMatches || []).map((m) => {
      const c = cases.find((x) => x.recordId === m.recordId);
      return { list: m.list, authority: m.authority, recordId: m.sourceRecordId, matchedName: m.matchedName, score: m.score, band: BAND_LABEL[m.band],
        caseId: c?.id || "", caseStatus: c ? STATUS[c.status] : "Previously reviewed (no new case)", decision: c?.decision ? `${STATUS[c.decision.status]} by ${c.decision.by.name || c.decision.by.id} on ${c.decision.at}: ${c.decision.note}` : "",
        evidence: (c?.evidence || []).map((e) => `audit #${e.auditSeq} ${e.auditHash.slice(0, 16)}`).join("; ") };
    }),
  };
}

function base(state, ctx, title, reference) {
  const head = state.audit[state.audit.length - 1];
  const anchor = (state.anchors || [])[0];
  return {
    title, reference, organisation: state.org.name || "", generatedAt: ctx.now || new Date().toISOString(),
    generatedBy: ctx.actor ? `${ctx.actor.name} (${ctx.actor.role})` : "",
    datasetVersion: ctx.manifest?.version || state.datasetVersion || "", sources: sourcesFrom(ctx.manifest),
    auditHead: head ? { seq: head.seq, hash: head.hash } : null,
    lastAnchor: anchor ? { seq: anchor.payload.seq, serverTime: anchor.payload.serverTime } : null,
    limitations: LIMITATIONS,
  };
}

export function partyReport(state, partyId, ctx = {}) {
  const p = state.parties.find((x) => x.id === partyId);
  if (!p) throw new Error("Party not found.");
  return { ...base(state, ctx, "Screening activity report: party", p.reference || p.name), kind: "party", parties: [partyBlock(state, p)] };
}

export function shipmentReport(state, shipmentId, ctx = {}) {
  const sh = state.shipments.find((x) => x.id === shipmentId);
  if (!sh) throw new Error("Shipment not found.");
  const parties = sh.parties.map((x) => { const p = state.parties.find((y) => y.id === x.partyId); return p ? partyBlock(state, p, x.role) : null; }).filter(Boolean);
  return { ...base(state, ctx, "Screening activity report: shipment", sh.reference), kind: "shipment", shipment: { reference: sh.reference,
    lastScreenedAt: sh.screenings[0]?.at || "", datasetVersions: [...new Set(sh.screenings.map((s) => s.datasetVersion))], reviewStatus: shipmentState(state, sh).label }, parties };
}

export function reportToCSV(r) {
  const lines = [csvLine(["report", r.title]), csvLine(["organisation", r.organisation]), csvLine(["reference", r.reference]),
    csvLine(["generated_at_utc", r.generatedAt]), csvLine(["generated_by", r.generatedBy]), csvLine(["dataset_version", r.datasetVersion]),
    csvLine(["audit_head", r.auditHead ? `#${r.auditHead.seq} ${r.auditHead.hash}` : ""]), ""];
  lines.push(csvLine(["source", "authority", "retrieved_at_utc", "published_at", "records", "sha256", "status"]));
  for (const s of r.sources) lines.push(csvLine([s.name, s.authority, s.retrievedAt, s.publishedAt, s.records, s.sha256, s.status]));
  lines.push("");
  lines.push(csvLine(["party", "role", "country", "identifiers", "screened_at_utc", "dataset_version", "engine_version", "review_status",
    "potential_match_list", "listed_record_id", "matched_name", "similarity", "band", "case_id", "case_status", "decision", "evidence"]));
  for (const p of r.parties) {
    const pre = [p.name, p.role, p.country, p.identifiers, p.screenedAt, p.datasetVersion, p.engineVersion, p.reviewStatus];
    if (!p.potentialMatches.length) lines.push(csvLine([...pre, "", "", "", "", "No potential match found", "", "", "", ""]));
    for (const m of p.potentialMatches) lines.push(csvLine([...pre, m.list, m.recordId, m.matchedName, m.score, m.band, m.caseId, m.caseStatus, m.decision, m.evidence]));
  }
  lines.push("");
  for (const l of r.limitations) lines.push(csvLine(["limitation", l]));
  return lines.join("\r\n");
}
