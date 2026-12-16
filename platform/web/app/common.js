// Pieces shared by several pages: match explanations, status pills, pagers and the printable report.
import { html, raw, render, pill, scorebar, utc, fmt, $, download, toast } from "./core.js";
import { ctx, actor, save } from "./session.js";
import { BAND_LABEL, PARTY_TYPES } from "../shared/engine.js";
import { STATUS, partyReviewState } from "../shared/cases.js";
import { IDENTIFIER_LABELS, countryName } from "../shared/normalize.js";
import { ROLES as PARTY_ROLES } from "../shared/importer.js";
import { appendEvent } from "../shared/audit.js";
import { reportToCSV } from "../shared/report.js";

export const MATCH_TYPE = { exact: "Exact name", normalised: "Same name after normalising", fuzzy: "Similar name (fuzzy)", identifier: "Identifier only" };
export const country = (c) => (c ? `${countryName(c) || c}` : "—");
export const idText = (ids) => (ids || []).map(([t, v]) => `${IDENTIFIER_LABELS[t] || t}: ${v}`).join(" · ");
export const roleText = (roles) => (roles || []).map((r) => PARTY_ROLES[r] || r).join(", ");
export const statusPill = (s) => pill(s, STATUS[s] || s);
export const reviewPill = (p) => { const r = partyReviewState(p, ctx.state.cases); return pill(r.key, r.label); };
export const sampleTag = (p) => (p.sample ? pill("demo", "Sample") : "");

/** One potential match, fully explained. */
export function matchCard(m, party, c, { onCase = false } = {}) {
  const f = m.fields || { matching: [], conflicting: [], unknown: [] };
  return html`<div class="match">
    <div class="mh">${pill(m.band, BAND_LABEL[m.band])} <span>${scorebar(m.score)}</span> <span class="muted">${MATCH_TYPE[m.matchType] || ""}</span>
      ${onCase ? "" : c ? html`<span class="spacer"></span>${statusPill(c.status)} <a class="btn sm" href="#/case/${c.id}">Open review case</a>` : html`<span class="spacer"></span><span class="muted">Previously reviewed as not a match; not re-opened because nothing changed.</span>`}</div>
    <div class="cmp">
      <div><small>Your party</small><b>${party.name}</b><div class="muted">${PARTY_TYPES[party.type || ""]} · ${country(party.country)}${party.dob ? ` · born ${party.dob}` : ""}</div>${party.identifiers?.length ? html`<div class="muted">${idText(party.identifiers)}</div>` : ""}</div>
      <div><small>Listed record · ${m.list}</small><b>${m.primaryName}</b>${m.matchedAlias ? html`<div>Matched alias: <b>${m.matchedAlias}</b></div>` : ""}
        <div class="muted">${PARTY_TYPES[m.recordType || ""] || m.recordType} · ${(m.countries || []).map(country).join(", ") || "no country listed"}${m.programmes ? ` · ${m.programmes}` : ""}</div>
        <div class="muted">${m.authority} · record ${m.sourceRecordId}${m.officialReference ? ` · ref ${m.officialReference}` : ""}${m.listedOn ? ` · listed ${m.listedOn}` : ""}</div>
        ${m.aliases?.length ? html`<div class="muted">Also known as: ${m.aliases.slice(0, 6).join("; ")}${m.aliases.length > 6 ? "…" : ""}</div>` : ""}</div>
    </div>
    <ul class="why">${m.explanation.map((w) => html`<li>${w}</li>`)}</ul>
    <div class="fields">
      <div><b>Matching details</b>${f.matching.length ? f.matching.map((x) => html`<div class="m">${x.text}</div>`) : html`<div class="muted">None beyond the name.</div>`}</div>
      <div><b>Conflicting details</b>${f.conflicting.length ? f.conflicting.map((x) => html`<div class="m">${x.text}</div>`) : html`<div class="muted">None found.</div>`}</div>
      <div><b>Not comparable</b>${f.unknown.length ? f.unknown.map((x) => html`<div class="m">${x.text}</div>`) : html`<div class="muted">—</div>`}</div>
    </div>
  </div>`;
}

/** Screening result block for a party (potential matches + what was checked). */
export function resultBlock(party, res) {
  if (!res) return html`<div class="empty">Not screened yet.</div>`;
  const cases = ctx.state.cases.filter((c) => c.partyId === party.id);
  const head = html`<p class="muted">Screened ${utc(res.screenedAt)} against dataset ${res.datasetVersion} (engine ${res.engineVersion}). Review threshold ${Math.round(res.thresholds.review * 100)}%, strong ${Math.round(res.thresholds.strong * 100)}%.</p>`;
  if (!res.potentialMatches.length) return html`${head}<div class="bar info"><b>No potential match found</b> at the configured thresholds in this dataset version. This is not a legal clearance; it means no listed record was similar enough to flag.</div>
    ${res.nearMisses?.length ? html`<details><summary class="muted">Closest names below the threshold (not alerts)</summary><ul>${res.nearMisses.map((n) => html`<li>${n.listedName} (${n.list}) · ${Math.round(n.score * 100)}%</li>`)}</ul></details>` : ""}`;
  return html`${head}<div class="bar bad"><b>${res.potentialMatches.length} potential match${res.potentialMatches.length > 1 ? "es" : ""} need${res.potentialMatches.length > 1 ? "" : "s"} human review.</b> A potential match is not a confirmed sanctions match.</div>
    ${res.totalPotentialMatches > res.potentialMatches.length ? html`<div class="bar info">Showing the ${res.potentialMatches.length} closest of ${res.totalPotentialMatches} potential matches. Adding a country, identifier or date of birth helps sort the most relevant records first; a more complete name also helps.</div>` : ""}
    ${res.potentialMatches.map((m) => matchCard(m, party, cases.find((c) => c.recordId === m.recordId)))}`;
}

/** Simple pager. Returns { slice, bar } where bar is html with data-page buttons. */
export function paginate(list, page, size = 50) {
  const pages = Math.max(1, Math.ceil(list.length / size));
  const p = Math.min(Math.max(1, page || 1), pages);
  const bar = pages > 1 ? html`<div class="pager"><button class="btn sm" data-page="${p - 1}" ${p <= 1 ? raw("disabled") : ""}>Previous</button><span>Page ${p} of ${pages} · ${list.length} items</span><button class="btn sm" data-page="${p + 1}" ${p >= pages ? raw("disabled") : ""}>Next</button></div>` : html`<div class="pager"><span class="muted">${list.length} item${list.length === 1 ? "" : "s"}</span></div>`;
  return { slice: list.slice((p - 1) * size, p * size), bar, page: p };
}

// ------------------------------------------------------------------ screening activity report (print to PDF + CSV)
function reportHtml(r) {
  return html`<div class="report">
    <h1>${r.title}</h1>
    <div class="rhead"><div><b>Organisation:</b> ${r.organisation}</div><div><b>Reference:</b> ${r.reference}</div>
      <div><b>Generated:</b> ${utc(r.generatedAt)} by ${r.generatedBy}</div><div><b>Dataset version:</b> ${r.datasetVersion || "—"}</div>
      <div><b>Activity record head:</b> ${r.auditHead ? `#${r.auditHead.seq} ${r.auditHead.hash.slice(0, 32)}…` : "—"}</div>
      <div><b>Last server anchor:</b> ${r.lastAnchor ? `#${r.lastAnchor.seq} at ${utc(r.lastAnchor.serverTime)}` : "none"}</div></div>
    ${r.shipment ? html`<p><b>Shipment ${r.shipment.reference}</b> · last screened ${utc(r.shipment.lastScreenedAt)} · ${r.shipment.reviewStatus}</p>` : ""}
    <h2>Parties</h2>
    ${r.parties.map((p) => html`<div class="rparty"><h3>${p.name}</h3>
      <p>${p.role} · ${country(p.country)}${p.identifiers ? ` · ${p.identifiers}` : ""}<br>Screened ${utc(p.screenedAt)} · dataset ${p.datasetVersion} · engine ${p.engineVersion}<br><b>Review position:</b> ${p.reviewStatus}</p>
      ${p.potentialMatches.length ? html`<table><thead><tr><th>List</th><th>Listed record</th><th>Matched name</th><th>Similarity</th><th>Case status</th><th>Decision</th></tr></thead><tbody>
        ${p.potentialMatches.map((m) => html`<tr><td>${m.list}</td><td>${m.recordId}</td><td>${m.matchedName}</td><td>${Math.round(m.score * 100)}% · ${m.band}</td><td>${m.caseStatus}</td><td>${m.decision || "—"}${m.evidence ? html`<br><small>${m.evidence}</small>` : ""}</td></tr>`)}</tbody></table>`
      : html`<p>No potential match found at the configured thresholds in the dataset version shown.</p>`}</div>`)}
    <h2>Sources in the dataset version</h2>
    <table><thead><tr><th>Source</th><th>Retrieved (UTC)</th><th>Published by source</th><th>Records</th><th>Status</th></tr></thead><tbody>
      ${r.sources.map((s) => html`<tr><td>${s.name}<br><small>${s.authority}</small></td><td>${utc(s.retrievedAt)}</td><td>${s.publishedAt || "Not stated by the source"}</td><td>${s.records ?? "—"}</td><td>${s.status}</td></tr>`)}</tbody></table>
    <div class="lim"><h2>Limitations</h2><ul>${r.limitations.map((l) => html`<li>${l}</li>`)}</ul></div>
  </div>`;
}

export async function printReport(r) {
  render($("#print-root"), reportHtml(r));
  await logReport(r, "print");
  document.body.classList.add("printing");
  const done = () => { document.body.classList.remove("printing"); $("#print-root").innerHTML = ""; window.removeEventListener("afterprint", done); };
  window.addEventListener("afterprint", done);
  setTimeout(() => window.print(), 50);
}
export async function csvReport(r, name) {
  download(`${name}.csv`, "﻿" + reportToCSV(r), "text/csv;charset=utf-8");
  await logReport(r, "csv");
}
async function logReport(r, format) {
  try {
    await appendEvent(ctx.state.audit, { type: "report.generated", actor: actor(), data: { kind: r.kind, reference: r.reference, format, datasetVersion: r.datasetVersion, auditHead: r.auditHead } });
    await save();
  } catch (e) { toast(e.message, true); }
}
export const reportCtx = () => ({ actor: actor(), manifest: ctx.manifest });
export { fmt };
