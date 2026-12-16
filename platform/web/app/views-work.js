// Daily-work pages: Overview, Screen a Party, Customer Directory (+ party page), Bulk Screening,
// Shipment Screening (+ shipment page), Review Queue (+ case page).
import { $, $$, html, raw, render, toast, modal, confirmBox, utc, fmt, pill, scorebar, download, formData, esc } from "./core.js";
import { ctx, save, actor, allowed, writable, sourcesForAudit } from "./session.js";
import * as API from "./api.js";
import { refresh } from "./main.js";
import { matchCard, resultBlock, statusPill, reviewPill, sampleTag, country, idText, roleText, paginate, printReport, csvReport, reportCtx, MATCH_TYPE } from "./common.js";
import { addParty, updateParty, archiveParty, deleteParty, screenParty, createShipment, screenShipment, shipmentState, changeCase, assignCase, addCaseNote, dashboard } from "../shared/workspace.js";
import { STATUS, OPEN, FP_REASONS, allowedTransitions, checkTransition, partyReviewState } from "../shared/cases.js";
import { BAND_LABEL, PARTY_TYPES } from "../shared/engine.js";
import { COUNTRIES } from "../shared/countries.js";
import { ROLES as PARTY_ROLES, FIELDS, TEMPLATE_CSV, MAX_FILE_BYTES, MAX_ROWS, parseCSV, readXLSX, guessMapping, validateRows, partyKey } from "../shared/importer.js";
import { appendEvent, EVENT_TYPES } from "../shared/audit.js";
import { partyReport, shipmentReport } from "../shared/report.js";
import { IDENTIFIER_LABELS } from "../shared/normalize.js";

const ro = () => !writable();
const dis = (cond) => (cond ? raw("disabled") : "");
const countryOptions = (sel = "") => html`<option value="">Not known</option>${COUNTRIES.map(([c, n]) => html`<option value="${c}" ${sel === c ? raw("selected") : ""}>${n}</option>`)}`;
const roleOptions = (sel = "customer") => Object.entries(PARTY_ROLES).map(([k, v]) => html`<option value="${k}" ${sel === k ? raw("selected") : ""}>${v}</option>`);
const typeOptions = (sel = "") => Object.entries(PARTY_TYPES).map(([k, v]) => html`<option value="${k}" ${sel === k ? raw("selected") : ""}>${v}</option>`);
const ID_FIELDS = [["imo", "IMO number (vessels)"], ["reg", "Company registration / tax number"], ["email", "Email address"], ["web", "Website"], ["phone", "Phone"]];
const needIndex = () => { if (!ctx.index) throw new Error("No verified sanctions dataset is loaded, so screening is not possible right now. See Data Sources."); };
const fail = (e) => toast(e.message, true);

export function describeEvent(ev) {
  const d = ev.data || {};
  switch (ev.type) {
    case "screening.performed": return `Screened “${d.name}”: ${d.potentialMatches?.length ? d.potentialMatches.length + " potential match(es)" : "no potential match"}${d.context && d.context !== "manual" ? ` (${d.context})` : ""}`;
    case "party.created": return `Added “${d.name}”${d.sample ? " (sample)" : ""}`;
    case "party.updated": return `Updated “${d.name}”${d.changed?.length ? ": " + d.changed.join(", ") : ""}`;
    case "party.deleted": return `Deleted “${d.name}”: ${d.reason}`;
    case "case.created": return `Review case opened (${d.list}, ${Math.round((d.score || 0) * 100)}%)`;
    case "case.status_changed": return `Case ${STATUS[d.from] || d.from} → ${STATUS[d.to] || d.to}${d.reason ? ` (${d.reason})` : ""}`;
    case "rescreen.run": return `Re-screened ${d.partiesScreened} parties against ${d.toVersion}: ${d.newMatches} new, ${d.removedMatches} removed`;
    case "import.completed": return `Import: ${d.added} added${d.skipped ? `, ${d.skipped} skipped` : ""}`;
    case "shipment.created": return `Shipment ${d.reference} created`;
    case "shipment.screened": return `Shipment ${d.reference} screened (${d.parties} parties)`;
    case "report.generated": return `Report generated: ${d.reference} (${d.format})`;
    default: return EVENT_TYPES[ev.type] || ev.type;
  }
}

// ================================================================== Overview
export async function overview(el) {
  const st = ctx.state, d = dashboard(st);
  const steps = [
    ["Encrypted workspace created", true, ""],
    ["Add or import your parties", st.parties.length > 0, "#/bulk"],
    ["Review a potential match", st.cases.some((c) => !OPEN.has(c.status)), "#/review"],
    ["Screen a shipment", st.shipments.some((s) => s.screenings.length), "#/shipments"],
    ["Download an encrypted backup", !!st.lastBackupAt, "#/settings"],
    ["Invite a colleague", !!st.invitedSomeone, "#/team"],
  ];
  const left = steps.filter((s) => !s[1]).length;
  render(el, html`
    <div class="head"><h1>Overview</h1><p>Where your screening stands today.</p></div>
    <div class="grid g4">
      <a class="stat" href="#/directory"><b>${d.parties}</b><span>Parties in directory</span></a>
      <a class="stat" href="#/directory"><b>${d.screened}</b><span>Screened</span></a>
      <a class="stat ${d.needingReview ? "attn" : ""}" href="#/review"><b>${d.needingReview}</b><span>Alerts needing review</span></a>
      <a class="stat ${d.escalated ? "attn" : ""}" href="#/review?f=escalated"><b>${d.escalated}</b><span>Escalated</span></a>
      <div class="stat"><b>${d.newCases}</b><span>New alerts (not yet opened)</span></div>
      <div class="stat"><b>${d.closed}</b><span>Decided cases</span></div>
      <div class="stat"><b>${d.screenedLast7Days}</b><span>Screenings in last 7 days</span></div>
      <div class="stat"><b>${st.lastRescreenAt ? utc(st.lastRescreenAt).slice(0, 10) : "—"}</b><span>Last re-screen</span></div>
    </div>
    ${left ? html`<div class="card"><h2>Getting started</h2><ol class="steps">${steps.map(([t, done, href]) => html`<li class="${done ? "done" : ""}">${done || !href ? t : html`<a href="${href}">${t}</a>`}</li>`)}</ol>
      ${!st.parties.length && allowed("party.write") ? html`<p class="muted">Want to look around first? <button class="btn sm" data-sample>Load sample parties</button> (clearly marked as samples; delete them any time).</p>` : ""}</div>` : ""}
    <div class="grid g2">
      <div class="card"><h2>Recent activity</h2>${d.recent.length ? html`<div class="timeline">${d.recent.map((e) => html`<div><small>${fmt(e.ts)} · ${e.actor.name}</small>${describeEvent(e)}</div>`)}</div>` : html`<p class="muted">Nothing yet.</p>`}<p><a href="#/audit">Full activity record</a></p></div>
      <div class="card"><h2>Sanctions data</h2>${ctx.manifest ? html`<p>Dataset <b>${ctx.manifest.version}</b> · ${ctx.manifest.dataset.record_count.toLocaleString()} listed records from ${ctx.manifest.sources.filter((s) => s.status !== "unavailable").length} official sources.</p><p class="muted">Signature and fingerprint checked on this device.</p>` : html`<p class="muted">${ctx.datasetProblem || "Not loaded."}</p>`}<p><a href="#/sources">Source details and freshness</a></p></div>
    </div>`);
  el.onclick = async (e) => {
    if (e.target.closest("[data-sample]")) {
      try { await loadSamples(); toast("Sample parties added and screened."); refresh(); } catch (x) { fail(x); }
    }
  };
}

export const SAMPLE_PARTIES = [
  { name: "Northwind Freight Ltd", type: "entity", role: "customer", country: "GB", identifiers: [["email", "ops@northwind-freight.example"]] },
  { name: "Blue Harbor Logistics LLC", type: "entity", role: "consignee", country: "US", identifiers: [["web", "blueharbor-logistics.example"]] },
  { name: "Sakura Parts Trading Co.", type: "entity", role: "supplier", country: "JP", identifiers: [] },
  { name: "Andes Coffee Exporters S.A.", type: "entity", role: "shipper", country: "CO", identifiers: [] },
  { name: "Rosoboronexport JSC", type: "entity", role: "consignee", country: "RU", identifiers: [] },
  { name: "Islamic Revolutionary Guard Corp", type: "entity", role: "end_user", country: "IR", identifiers: [] },
  { name: "Ocean Pearl Carrier", type: "vessel", role: "vessel", country: "PA", identifiers: [["imo", "9123453"]] },
];
async function loadSamples() {
  needIndex();
  const st = ctx.state;
  for (const s of SAMPLE_PARTIES) {
    const p = await addParty(st, s, actor(), { sample: true });
    await screenParty(st, ctx.index, p.id, actor(), { context: "sample", sources: sourcesForAudit() });
  }
  await appendEvent(st.audit, { type: "sample.loaded", actor: actor(), data: { parties: SAMPLE_PARTIES.length } });
  await save();
}

// ================================================================== Screen a Party
let lastScreen = null;
export async function screenView(el) {
  render(el, html`
    <div class="head"><h1>Screen a party</h1><p>Check a customer, supplier, consignee, vessel or any other trade party against the official sanctions lists in the loaded dataset.</p></div>
    <div class="card"><form data-f="screen">
      <div class="grid g2">
        <label class="f"><span>Name *</span><input type="text" name="name" required maxlength="300" autocomplete="off" ${dis(ro())}></label>
        <label class="f"><span>Type</span><select name="type" ${dis(ro())}>${typeOptions("entity")}</select></label>
        <label class="f"><span>Country</span><select name="country" ${dis(ro())}>${countryOptions()}</select></label>
        <label class="f"><span>Role in your business</span><select name="role" ${dis(ro())}>${roleOptions()}</select></label>
        <label class="f"><span>Date of birth (individuals)</span><input type="text" name="dob" placeholder="e.g. 1971-04-12 or 1971" maxlength="20" ${dis(ro())}></label>
        <label class="f"><span>Your reference</span><input type="text" name="reference" maxlength="100" ${dis(ro())}></label>
        ${ID_FIELDS.map(([k, label]) => html`<label class="f"><span>${label}</span><input type="text" name="id_${k}" maxlength="200" autocomplete="off" ${dis(ro())}></label>`)}
      </div>
      <p class="muted small">The party is saved to your Customer Directory (encrypted on this device) so it is re-screened automatically when the lists change.</p>
      <button class="btn pri" ${dis(ro() || !allowed("screen.run") || !ctx.index)}>Screen now</button>
    </form></div>
    <div data-out>${lastScreen ? resultFor(lastScreen) : ""}</div>`);
  el.onsubmit = async (e) => {
    e.preventDefault();
    try {
      needIndex();
      const f = formData(e.target);
      const input = { name: f.name, type: f.type, country: f.country, role: f.role, dob: f.dob, reference: f.reference,
        identifiers: ID_FIELDS.map(([k]) => [k, f["id_" + k]]).filter(([, v]) => v && v.trim()) };
      const st = ctx.state;
      let p = st.parties.find((x) => !x.archived && partyKey(x) === partyKey({ name: input.name.trim(), country: input.country }));
      if (p) {
        const ids = [...p.identifiers, ...input.identifiers.filter(([t, v]) => !p.identifiers.some(([a, b]) => a === t && b === v))];
        await updateParty(st, p.id, { identifiers: ids, dob: p.dob || input.dob, type: p.type || input.type }, actor());
        toast("This party was already in your directory; the existing record was screened.");
      } else p = await addParty(st, input, actor());
      await screenParty(st, ctx.index, p.id, actor(), { context: "manual", sources: sourcesForAudit() });
      await save();
      lastScreen = p.id;
      render($("[data-out]", el), resultFor(p.id));
      e.target.reset();
      $("[data-out]", el).scrollIntoView({ behavior: "smooth" });
    } catch (x) { fail(x); }
  };
}
function resultFor(id) {
  const p = ctx.state.parties.find((x) => x.id === id);
  if (!p) return "";
  return html`<div class="card"><div class="row"><h2 class="grow">${p.name}</h2>${reviewPill(p)} <a class="btn sm" href="#/party/${p.id}">Party page</a></div>${resultBlock(p, p.lastResult)}</div>`;
}

// ================================================================== Customer Directory
const dirState = { q: "", f: "all", role: "", page: 1 };
export async function directory(el) {
  const st = ctx.state;
  const q = dirState.q.toLowerCase();
  let list = st.parties.filter((p) => (dirState.f === "archived" ? p.archived : !p.archived));
  if (q) list = list.filter((p) => p.name.toLowerCase().includes(q) || (p.reference || "").toLowerCase().includes(q));
  if (dirState.role) list = list.filter((p) => p.roles.includes(dirState.role));
  if (!["all", "archived"].includes(dirState.f)) list = list.filter((p) => partyReviewState(p, st.cases).key === dirState.f);
  list.sort((a, b) => a.name.localeCompare(b.name));
  const { slice, bar } = paginate(list, dirState.page);
  render(el, html`
    <div class="head row"><div class="grow"><h1>Customer Directory</h1><p>Every party you screen, with its current review position.</p></div>
      <a class="btn" href="#/bulk">Import a list</a> <a class="btn pri" href="#/screen">Add and screen</a></div>
    <div class="card"><div class="row">
      <input type="search" class="grow" name="q" placeholder="Search name or reference" value="${dirState.q}" data-q>
      <select data-filter><option value="all">All active</option>${[["pending", "Review pending"], ["escalated", "Escalated"], ["confirmed", "Confirmed match"], ["reviewed", "Reviewed: no open alerts"], ["no_match", "No potential match"], ["not_screened", "Not screened"], ["archived", "Archived"]].map(([k, v]) => html`<option value="${k}" ${dirState.f === k ? raw("selected") : ""}>${v}</option>`)}</select>
      <select data-role><option value="">Any role</option>${Object.entries(PARTY_ROLES).map(([k, v]) => html`<option value="${k}" ${dirState.role === k ? raw("selected") : ""}>${v}</option>`)}</select>
      <button class="btn" data-rescreen ${dis(ro() || !ctx.index || !allowed("screen.run"))}>Re-screen all now</button>
    </div>
    ${list.length ? html`<div class="tw"><table><thead><tr><th>Name</th><th>Role</th><th>Country</th><th>Last screened</th><th>Review position</th></tr></thead><tbody>
      ${slice.map((p) => html`<tr class="go" data-go="#/party/${p.id}"><td><a href="#/party/${p.id}">${p.name}</a> ${sampleTag(p)}${p.reference ? html`<div class="muted small">${p.reference}</div>` : ""}</td><td>${roleText(p.roles)}</td><td>${country(p.country)}</td><td>${p.lastScreening ? utc(p.lastScreening.at) : "—"}</td><td>${reviewPill(p)}</td></tr>`)}
      </tbody></table></div>${bar}` : html`<div class="empty">${st.parties.length ? "No parties match this filter." : "No parties yet. Screen one, or import your customer list."}</div>`}
    </div>`);
  const q$ = $("[data-q]", el);
  let t;
  q$.oninput = () => { clearTimeout(t); t = setTimeout(() => { dirState.q = q$.value; dirState.page = 1; directory(el).then(() => { const n = $("[data-q]", el); n.focus(); n.setSelectionRange(n.value.length, n.value.length); }); }, 250); };
  $("[data-filter]", el).onchange = (e) => { dirState.f = e.target.value; dirState.page = 1; directory(el); };
  $("[data-role]", el).onchange = (e) => { dirState.role = e.target.value; dirState.page = 1; directory(el); };
  el.onclick = async (e) => {
    const pg = e.target.closest("[data-page]"); if (pg) { dirState.page = Number(pg.dataset.page); return directory(el); }
    if (e.target.closest("[data-rescreen]")) return rescreenModal(true);
    const row = e.target.closest("[data-go]"); if (row && !e.target.closest("a")) location.hash = row.dataset.go;
  };
}

export async function rescreenModal(force) {
  try { needIndex(); } catch (x) { return fail(x); }
  const { rescreenAll } = await import("../shared/workspace.js");
  const m = modal(html`<h2>Re-screening</h2><p data-t>Starting…</p><div class="progress"><i data-w="0"></i></div>`);
  try {
    const run = await rescreenAll(ctx.state, ctx.index, actor(), { force, sources: sourcesForAudit(), onProgress: async (k, n) => {
      $("[data-t]", m.el).textContent = `${k} of ${n} parties…`; $(".progress i", m.el).style.width = Math.round((k / n) * 100) + "%"; await new Promise((r) => setTimeout(r)); } });
    await save();
    render(m.el, html`<h2>Re-screening finished</h2><p>${run.partiesScreened} parties screened against ${run.toVersion}.</p>
      <ul><li>${run.newMatches.length} new potential match(es)</li><li>${run.removedMatches.length} earlier match(es) no longer found</li><li>${run.changedMatches.length} changed score(s)</li></ul>
      <div class="acts"><button class="btn" data-close>Close</button><a class="btn pri" href="#/review" data-close>Open review queue</a></div>`);
    refresh();
  } catch (x) { m.close(); fail(x); }
}

// ================================================================== Party page
export async function partyView(el, route) {
  const st = ctx.state;
  const p = st.parties.find((x) => x.id === route.arg);
  if (!p) { render(el, html`<div class="empty">This party no longer exists. <a href="#/directory">Back to the directory</a></div>`); return; }
  const cases = st.cases.filter((c) => c.partyId === p.id).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const history = st.audit.filter((e) => e.data?.partyId === p.id).slice(-30).reverse();
  render(el, html`
    <p><a href="#/directory">← Customer Directory</a></p>
    <div class="head row"><div class="grow"><h1>${p.name} ${sampleTag(p)}</h1><p>${PARTY_TYPES[p.type || ""]} · ${roleText(p.roles)} · ${country(p.country)}${p.archived ? " · archived" : ""}</p></div>${reviewPill(p)}</div>
    <div class="row">
      <button class="btn pri" data-act="screen" ${dis(ro() || !ctx.index || !allowed("screen.run"))}>Screen again</button>
      <button class="btn" data-act="edit" ${dis(ro() || !allowed("party.write"))}>Edit details</button>
      <button class="btn" data-act="print">Report (print / PDF)</button>
      <button class="btn" data-act="csv">Report (CSV)</button>
      <span class="spacer"></span>
      <button class="btn" data-act="archive" ${dis(ro() || !allowed("party.archive"))}>${p.archived ? "Restore" : "Archive"}</button>
      <button class="btn red" data-act="delete" ${dis(ro() || !allowed("party.delete"))}>Delete</button>
    </div>
    <div class="grid g2">
      <div class="card"><h2>Details</h2><dl class="kv">
        <dt>Name</dt><dd>${p.name}</dd><dt>Type</dt><dd>${PARTY_TYPES[p.type || ""]}</dd><dt>Country</dt><dd>${country(p.country)}</dd>
        <dt>Identifiers</dt><dd>${idText(p.identifiers) || "—"}</dd><dt>Date of birth</dt><dd>${p.dob || "—"}</dd><dt>Reference</dt><dd>${p.reference || "—"}</dd>
        <dt>Notes</dt><dd>${p.notes || "—"}</dd><dt>Added</dt><dd>${utc(p.createdAt)}</dd></dl></div>
      <div class="card"><h2>Review cases</h2>${cases.length ? html`<div class="tw"><table><tbody>${cases.map((c) => html`<tr class="go" data-go="#/case/${c.id}"><td><a href="#/case/${c.id}">${c.match.matchedName}</a><div class="muted small">${c.match.list}</div></td><td>${Math.round(c.match.score * 100)}%</td><td>${statusPill(c.status)}</td></tr>`)}</tbody></table></div>` : html`<p class="muted">No review cases.</p>`}</div>
    </div>
    <div class="card"><h2>Latest screening</h2>${resultBlock(p, p.lastResult)}</div>
    <div class="card"><h2>History</h2>${history.length ? html`<div class="timeline">${history.map((e) => html`<div><small>${fmt(e.ts)} · ${e.actor.name} · #${e.seq}</small>${describeEvent(e)}</div>`)}</div>` : html`<p class="muted">—</p>`}</div>`);
  el.onclick = async (e) => {
    const row = e.target.closest("[data-go]"); if (row && !e.target.closest("a")) { location.hash = row.dataset.go; return; }
    const a = e.target.closest("[data-act]")?.dataset.act;
    if (!a) return;
    try {
      if (a === "screen") { needIndex(); await screenParty(st, ctx.index, p.id, actor(), { context: "manual", sources: sourcesForAudit() }); await save(); toast("Screened."); refresh(); }
      if (a === "edit") editParty(p);
      if (a === "print") printReport(partyReport(st, p.id, reportCtx()));
      if (a === "csv") csvReport(partyReport(st, p.id, reportCtx()), `screening-report-${p.name.replace(/[^\w]+/g, "-").slice(0, 40)}`);
      if (a === "archive") { await archiveParty(st, p.id, actor(), !p.archived); await save(); refresh(); }
      if (a === "delete") {
        const m = modal(html`<h2>Delete ${p.name}?</h2><p>This removes the party and its review cases from your workspace. The activity record keeps the events that mention it, because they cannot be removed without breaking its tamper protection.</p>
          <p class="muted">Usually <b>archive</b> is better: it keeps the history for your records.</p>
          <form><label class="f"><span>Reason (kept in the activity record)</span><input type="text" name="reason" required minlength="5" maxlength="300"></label>
          <div class="acts"><button type="button" class="btn" data-close>Cancel</button><button class="btn red">Delete permanently</button></div></form>`);
        m.el.querySelector("form").onsubmit = async (ev) => { ev.preventDefault(); try { await deleteParty(st, p.id, actor(), ev.target.reason.value); await save(); m.close(); toast("Party deleted."); location.hash = "#/directory"; } catch (x) { fail(x); } };
      }
    } catch (x) { fail(x); }
  };
}

function editParty(p) {
  const idv = (k) => p.identifiers.filter(([t]) => t === k).map(([, v]) => v).join("; ");
  const m = modal(html`<h2>Edit ${p.name}</h2><form>
    <div class="grid g2">
      <label class="f"><span>Name</span><input type="text" name="name" value="${p.name}" required maxlength="300"></label>
      <label class="f"><span>Type</span><select name="type">${typeOptions(p.type)}</select></label>
      <label class="f"><span>Country</span><select name="country">${countryOptions(p.country)}</select></label>
      <label class="f"><span>Role</span><select name="role">${roleOptions(p.roles[0])}</select></label>
      <label class="f"><span>Date of birth</span><input type="text" name="dob" value="${p.dob}" maxlength="20"></label>
      <label class="f"><span>Reference</span><input type="text" name="reference" value="${p.reference}" maxlength="100"></label>
      ${ID_FIELDS.map(([k, label]) => html`<label class="f"><span>${label}</span><input type="text" name="id_${k}" value="${idv(k)}" maxlength="200"><small>Separate several with ;</small></label>`)}
    </div>
    <label class="f"><span>Notes</span><textarea name="notes" maxlength="2000">${p.notes}</textarea></label>
    <div class="acts"><button type="button" class="btn" data-close>Cancel</button><button class="btn pri">Save</button></div></form>`, { wide: true });
  m.el.querySelector("form").onsubmit = async (e) => {
    e.preventDefault();
    const f = formData(e.target);
    const identifiers = ID_FIELDS.flatMap(([k]) => String(f["id_" + k] || "").split(";").map((v) => v.trim()).filter(Boolean).map((v) => [k, v]));
    try {
      const { needsRescreen } = await updateParty(ctx.state, p.id, { name: f.name, type: f.type, country: f.country, roles: [f.role, ...p.roles.filter((r) => r !== f.role)], dob: f.dob, reference: f.reference, notes: f.notes, identifiers }, actor());
      if (needsRescreen && ctx.index) await screenParty(ctx.state, ctx.index, p.id, actor(), { context: "details changed", sources: sourcesForAudit() });
      await save(); m.close(); toast(needsRescreen && ctx.index ? "Saved and screened again with the new details." : "Saved."); refresh();
    } catch (x) { fail(x); }
  };
}

// ================================================================== Bulk Screening
let bulk = null;
export async function bulkView(el) {
  const canImport = !ro() && allowed("import.run") && !!ctx.index;
  if (!bulk || bulk.stage === "done" && bulk.leave) bulk = { stage: "pick" };
  const b = bulk;
  let body;
  if (b.stage === "pick") body = html`<div class="card"><h2>1. Choose your file</h2>
      <p>CSV or Excel (.xlsx), up to ${MAX_ROWS.toLocaleString()} rows and ${MAX_FILE_BYTES / 1048576} MB. The first row must be column headings. The file is read on this device and never uploaded.</p>
      <div class="row"><input type="file" accept=".csv,.txt,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" data-file ${dis(!canImport)}>
      <button class="btn" data-template>Download template</button></div>
      ${!canImport ? html`<p class="muted">${!ctx.index ? "A verified sanctions dataset must be loaded first." : "Your role or current permission does not allow imports."}</p>` : ""}</div>`;
  else if (b.stage === "map") {
    const val = b.validated;
    const ok = val.filter((r) => !r.errors.length && !r.duplicateOf).length;
    const errs = val.filter((r) => r.errors.length), dups = val.filter((r) => !r.errors.length && r.duplicateOf), warns = val.filter((r) => r.warnings.length && !r.errors.length && !r.duplicateOf);
    body = html`<div class="card"><h2>2. Check the columns</h2><p class="muted">${b.fileName} · ${b.rows.length} data rows. Tell Trade Shield which column holds what.</p>
      <div class="grid g3">${Object.entries(FIELDS).map(([k, def]) => html`<label class="f"><span>${def.label}${k === "name" ? " *" : ""}</span><select data-map="${k}"><option value="">— not in file —</option>${b.header.map((h, i) => html`<option value="${i}" ${b.mapping[k] === i ? raw("selected") : ""}>${h || `Column ${i + 1}`}</option>`)}</select></label>`)}</div></div>
      <div class="card"><h2>3. Check the rows</h2>
      <div class="grid g4"><div class="stat"><b>${ok}</b><span>Ready to import</span></div><div class="stat ${errs.length ? "attn" : ""}"><b>${errs.length}</b><span>Rows with errors (not imported)</span></div><div class="stat"><b>${dups.length}</b><span>Duplicates (skipped)</span></div><div class="stat"><b>${warns.length}</b><span>Imported with warnings</span></div></div>
      ${[...errs, ...dups, ...warns].length ? html`<div class="tw"><table><thead><tr><th>Line</th><th>Name</th><th>Problem</th></tr></thead><tbody>${[...errs, ...dups, ...warns].slice(0, 200).map((r) => html`<tr><td>${r.line}</td><td>${r.party.name || "—"}</td><td>${r.errors.length ? html`<b>${r.errors.join(" ")}</b> ` : ""}${r.warnings.join(" ")}</td></tr>`)}</tbody></table></div>${[...errs, ...dups, ...warns].length > 200 ? html`<p class="muted">Showing the first 200 rows with notes.</p>` : ""}` : html`<p class="muted">No problems found.</p>`}
      <div class="row"><button class="btn" data-restart>Choose another file</button><span class="spacer"></span><button class="btn pri" data-run ${dis(!ok || !canImport)}>Import ${ok} and screen</button></div></div>`;
  } else if (b.stage === "run") body = html`<div class="card"><h2>Importing and screening…</h2><p data-t>Starting…</p><div class="progress"><i data-w="0"></i></div><p class="muted">Keep this tab open.</p></div>`;
  else body = html`<div class="card"><h2>Import finished</h2>
      <div class="grid g4"><div class="stat"><b>${b.summary.added}</b><span>Parties added and screened</span></div><div class="stat ${b.summary.withMatches ? "attn" : ""}"><b>${b.summary.withMatches}</b><span>With potential matches</span></div><div class="stat"><b>${b.summary.skipped}</b><span>Skipped (duplicates)</span></div><div class="stat"><b>${b.summary.errors}</b><span>Rows with errors</span></div></div>
      <div class="row"><a class="btn pri" href="#/review">Open review queue</a><a class="btn" href="#/directory">Customer Directory</a><button class="btn" data-errcsv ${dis(!b.summary.errors)}>Download rows with errors</button><button class="btn" data-restart>Import another file</button></div></div>`;
  render(el, html`<div class="head"><h1>Bulk screening</h1><p>Import your customer, supplier or consignee list and screen every row at once.</p></div>${body}`);

  el.onchange = async (e) => {
    if (e.target.matches("[data-file]")) {
      const file = e.target.files[0]; if (!file) return;
      try {
        if (file.size > MAX_FILE_BYTES) throw new Error(`The file is larger than ${MAX_FILE_BYTES / 1048576} MB.`);
        const rows = /\.xlsx$/i.test(file.name) ? await readXLSX(await file.arrayBuffer()) : parseCSV(await file.text());
        if (rows.length < 2) throw new Error("The file has no data rows under the heading row.");
        if (rows.length - 1 > MAX_ROWS) throw new Error(`The file has ${rows.length - 1} rows; the limit is ${MAX_ROWS}. Split it into smaller files.`);
        const header = rows[0].map((h) => String(h ?? "").trim());
        const mapping = guessMapping(header);
        bulk = { stage: "map", fileName: file.name, header, rows: rows.slice(1).filter((r) => r.some((c) => String(c ?? "").trim())), mapping };
        bulk.validated = validateRows(bulk.rows, mapping, ctx.state.parties);
        bulkView(el);
      } catch (x) { fail(x); e.target.value = ""; }
    }
    if (e.target.matches("[data-map]")) {
      const v = e.target.value; bulk.mapping[e.target.dataset.map] = v === "" ? undefined : Number(v);
      if (v === "") delete bulk.mapping[e.target.dataset.map];
      bulk.validated = validateRows(bulk.rows, bulk.mapping, ctx.state.parties);
      bulkView(el);
    }
  };
  el.onclick = async (e) => {
    if (e.target.closest("[data-template]")) download("trade-shield-import-template.csv", TEMPLATE_CSV, "text/csv");
    if (e.target.closest("[data-restart]")) { bulk = { stage: "pick" }; bulkView(el); }
    if (e.target.closest("[data-errcsv]")) {
      const { csvLine } = await import("../shared/report.js");
      download("rows-with-errors.csv", [csvLine(["line", "name", "errors", "warnings"]), ...bulk.errorRows.map((r) => csvLine([r.line, r.party.name, r.errors.join(" "), r.warnings.join(" ")]))].join("\r\n"), "text/csv");
    }
    if (e.target.closest("[data-run]")) runImport(el);
  };
}
async function runImport(el) {
  const b = bulk, st = ctx.state, me = actor();
  const todo = b.validated.filter((r) => !r.errors.length && !r.duplicateOf);
  b.errorRows = b.validated.filter((r) => r.errors.length);
  b.stage = "run"; bulkView(el);
  let added = 0, withMatches = 0;
  try {
    needIndex();
    for (const r of todo) {
      const p = await addParty(st, r.party, me);
      const { result } = await screenParty(st, ctx.index, p.id, me, { context: "bulk import", sources: sourcesForAudit() });
      added++; if (result.potentialMatches.length) withMatches++;
      if (added % 20 === 0) {
        const t = $("[data-t]", el); if (t) t.textContent = `${added} of ${todo.length} parties…`;
        const i = $(".progress i", el); if (i) i.style.width = Math.round((added / todo.length) * 100) + "%";
        await new Promise((r) => setTimeout(r));
      }
      if (added % 500 === 0) await save();
    }
    const skipped = b.validated.filter((r) => !r.errors.length && r.duplicateOf).length;
    await appendEvent(st.audit, { type: "import.completed", actor: me, data: { file: b.fileName, rows: b.validated.length, added, skipped, errors: b.errorRows.length, withMatches, datasetVersion: ctx.index.version } });
    await save();
    b.summary = { added, skipped, errors: b.errorRows.length, withMatches };
    b.stage = "done";
  } catch (x) { await save(); fail(x); b.summary = { added, skipped: 0, errors: b.errorRows.length, withMatches }; b.stage = "done"; }
  bulkView(el);
}

// ================================================================== Shipments
export async function shipmentsView(el) {
  const st = ctx.state;
  const canWrite = !ro() && allowed("shipment.write");
  const parties = st.parties.filter((p) => !p.archived).sort((a, b) => a.name.localeCompare(b.name));
  const label = (p) => `${p.name}${p.country ? " — " + p.country : ""}`;
  render(el, html`
    <div class="head"><h1>Shipment screening</h1><p>Screen every party on a booking or bill of lading together, and keep one report per shipment.</p></div>
    <div class="card"><h2>New shipment</h2>
      ${parties.length ? html`<form data-f="ship">
        <div class="grid g2"><label class="f"><span>Shipment reference *</span><input type="text" name="reference" required maxlength="80" placeholder="Booking, house bill or file number" ${dis(!canWrite)}></label>
        <label class="f"><span>Notes</span><input type="text" name="notes" maxlength="2000" ${dis(!canWrite)}></label></div>
        <datalist id="dl-parties">${parties.map((p) => html`<option value="${label(p)}"></option>`)}</datalist>
        <div data-rows>${["shipper", "consignee", "notify"].map((r) => shipRow(r, canWrite))}</div>
        <div class="row"><button type="button" class="btn sm" data-addrow ${dis(!canWrite)}>Add another party</button><span class="spacer"></span><button class="btn pri" ${dis(!canWrite || !ctx.index)}>Create and screen</button></div>
        <p class="muted small">Parties must be in your Customer Directory first. <a href="#/screen">Add a party</a></p>
      </form>` : html`<p class="muted">Add parties to your Customer Directory first. <a href="#/screen">Add a party</a> or <a href="#/bulk">import a list</a>.</p>`}
    </div>
    <div class="card"><h2>Shipments</h2>${st.shipments.length ? html`<div class="tw"><table><thead><tr><th>Reference</th><th>Parties</th><th>Last screened</th><th>Review position</th></tr></thead><tbody>
      ${st.shipments.map((s) => { const k = shipmentState(st, s); return html`<tr class="go" data-go="#/shipment/${s.id}"><td><a href="#/shipment/${s.id}">${s.reference}</a></td><td>${s.parties.length}</td><td>${s.screenings[0] ? utc(s.screenings[0].at) : "—"}</td><td>${pill(k.key, k.label)}</td></tr>`; })}
      </tbody></table></div>` : html`<p class="muted">No shipments yet.</p>`}</div>`);
  el.onclick = (e) => {
    if (e.target.closest("[data-addrow]")) { const d = document.createElement("div"); render(d, shipRow("other", canWrite)); $("[data-rows]", el).appendChild(d.firstElementChild); }
    if (e.target.closest("[data-delrow]")) e.target.closest(".row").remove();
    const row = e.target.closest("[data-go]"); if (row && !e.target.closest("a")) location.hash = row.dataset.go;
  };
  el.onsubmit = async (e) => {
    e.preventDefault();
    try {
      needIndex();
      const f = e.target;
      const byLabel = new Map(parties.map((p) => [label(p).toLowerCase(), p.id]));
      const list = [];
      for (const r of $$("[data-shiprow]", f)) {
        const name = r.querySelector("input").value.trim(); if (!name) continue;
        const id = byLabel.get(name.toLowerCase());
        if (!id) throw new Error(`“${name}” is not in your Customer Directory. Pick a name from the list, or add the party first.`);
        list.push({ partyId: id, role: r.querySelector("select").value });
      }
      const sh = await createShipment(st, { reference: f.reference.value, notes: f.notes.value, parties: list }, actor());
      await screenShipment(st, ctx.index, sh.id, actor(), { sources: sourcesForAudit() });
      await save();
      location.hash = "#/shipment/" + sh.id;
    } catch (x) { fail(x); }
  };
}
const shipRow = (role, canWrite) => html`<div class="row" data-shiprow><select ${dis(!canWrite)}>${roleOptions(role)}</select><input type="text" class="grow" list="dl-parties" placeholder="Start typing a party name" ${dis(!canWrite)}><button type="button" class="btn sm link" data-delrow>Remove</button></div>`;

export async function shipmentView(el, route) {
  const st = ctx.state;
  const sh = st.shipments.find((s) => s.id === route.arg);
  if (!sh) { render(el, html`<div class="empty">Shipment not found. <a href="#/shipments">Back</a></div>`); return; }
  const k = shipmentState(st, sh);
  render(el, html`<p><a href="#/shipments">← Shipments</a></p>
    <div class="head row"><div class="grow"><h1>Shipment ${sh.reference}</h1><p>${sh.notes || ""}</p></div>${pill(k.key, k.label)}</div>
    <div class="row"><button class="btn pri" data-act="screen" ${dis(ro() || !ctx.index || !allowed("screen.run"))}>Screen all parties again</button><button class="btn" data-act="print">Report (print / PDF)</button><button class="btn" data-act="csv">Report (CSV)</button></div>
    <div class="card"><h2>Parties</h2><div class="tw"><table><thead><tr><th>Role</th><th>Party</th><th>Country</th><th>Last screened</th><th>Review position</th></tr></thead><tbody>
      ${sh.parties.map((x) => { const p = st.parties.find((y) => y.id === x.partyId); return p ? html`<tr class="go" data-go="#/party/${p.id}"><td>${PARTY_ROLES[x.role]}</td><td><a href="#/party/${p.id}">${p.name}</a></td><td>${country(p.country)}</td><td>${p.lastScreening ? utc(p.lastScreening.at) : "—"}</td><td>${reviewPill(p)}</td></tr>` : ""; })}
    </tbody></table></div></div>
    <div class="card"><h2>Screening history</h2>${sh.screenings.length ? html`<div class="timeline">${sh.screenings.map((s) => html`<div><small>${fmt(s.at)} · ${s.by.name}</small>Dataset ${s.datasetVersion} · engine ${s.engineVersion}</div>`)}</div>` : html`<p class="muted">Not screened yet.</p>`}</div>`);
  el.onclick = async (e) => {
    const row = e.target.closest("[data-go]"); if (row && !e.target.closest("a")) { location.hash = row.dataset.go; return; }
    const a = e.target.closest("[data-act]")?.dataset.act;
    try {
      if (a === "screen") { needIndex(); await screenShipment(st, ctx.index, sh.id, actor(), { sources: sourcesForAudit() }); await save(); toast("Shipment parties screened."); refresh(); }
      if (a === "print") printReport(shipmentReport(st, sh.id, reportCtx()));
      if (a === "csv") csvReport(shipmentReport(st, sh.id, reportCtx()), `shipment-report-${sh.reference.replace(/[^\w]+/g, "-").slice(0, 40)}`);
    } catch (x) { fail(x); }
  };
}

// ================================================================== Review Queue
const rq = { f: "open", page: 1, mine: false };
export async function reviewView(el, route) {
  const st = ctx.state;
  if (route.query?.get("f")) { rq.f = route.query.get("f"); }
  const tabs = [["open", "All open"], ["new", "New"], ["under_review", "Under review"], ["awaiting_info", "Awaiting info"], ["escalated", "Escalated"], ["decided", "Decided"]];
  let list = st.cases.filter((c) => rq.f === "open" ? OPEN.has(c.status) : rq.f === "decided" ? !OPEN.has(c.status) : c.status === rq.f);
  if (rq.mine) list = list.filter((c) => c.assignee?.id === actor().id);
  list.sort((a, b) => (b.match.band === "identifier") - (a.match.band === "identifier") || b.match.score - a.match.score || a.createdAt.localeCompare(b.createdAt));
  const { slice, bar } = paginate(list, rq.page);
  const age = (iso) => { const d = Math.floor((Date.now() - Date.parse(iso)) / 864e5); return d <= 0 ? "today" : d === 1 ? "1 day" : `${d} days`; };
  render(el, html`
    <div class="head"><h1>Review queue</h1><p>Every potential match waits here for a person to decide. Trade Shield never decides a case by itself.</p></div>
    <div class="card"><div class="tabs">${tabs.map(([k, v]) => html`<button data-tab="${k}" class="${rq.f === k ? "on" : ""}">${v} (${st.cases.filter((c) => k === "open" ? OPEN.has(c.status) : k === "decided" ? !OPEN.has(c.status) : c.status === k).length})</button>`)}</div>
      <label class="check"><input type="checkbox" data-mine ${rq.mine ? raw("checked") : ""}> Only cases assigned to me</label>
      ${list.length ? html`<div class="tw"><table><thead><tr><th>Your party</th><th>Listed name</th><th>List</th><th>Similarity</th><th>Status</th><th>Assigned</th><th>Age</th></tr></thead><tbody>
        ${slice.map((c) => html`<tr class="go" data-go="#/case/${c.id}"><td><a href="#/case/${c.id}">${c.partyName}</a>${c.removedFromList ? html`<div class="small muted">No longer matched in latest data</div>` : ""}</td><td>${c.match.matchedName}</td><td>${c.match.list}</td><td>${pill(c.match.band, BAND_LABEL[c.match.band])} ${scorebar(c.latest?.score ?? c.match.score)}</td><td>${statusPill(c.status)}</td><td>${c.assignee?.name || "—"}</td><td>${age(c.createdAt)}</td></tr>`)}
        </tbody></table></div>${bar}` : html`<div class="empty">${rq.f === "open" ? "No open alerts. New potential matches appear here after screening." : "No cases in this view."}</div>`}</div>`);
  el.onclick = (e) => {
    const t = e.target.closest("[data-tab]"); if (t) { rq.f = t.dataset.tab; rq.page = 1; if (location.hash.includes("?")) location.hash = "#/review"; else reviewView(el, { query: null }); return; }
    const pg = e.target.closest("[data-page]"); if (pg) { rq.page = Number(pg.dataset.page); return reviewView(el, { query: null }); }
    const row = e.target.closest("[data-go]"); if (row && !e.target.closest("a")) location.hash = row.dataset.go;
  };
  el.onchange = (e) => { if (e.target.matches("[data-mine]")) { rq.mine = e.target.checked; rq.page = 1; reviewView(el, { query: null }); } };
}

const ACTION = {
  under_review: ["Start review", "pri"], awaiting_info: ["Request more information", ""], escalated: ["Escalate", "amb"],
  false_positive: ["Mark as false positive", "grn"], confirmed_match: ["Record confirmed match", "red"], closed: ["Close case", ""], reopen: ["Reopen", ""],
};
export async function caseView(el, route) {
  const st = ctx.state;
  const c = st.cases.find((x) => x.id === route.arg);
  if (!c) { render(el, html`<div class="empty">Case not found. <a href="#/review">Back to the queue</a></div>`); return; }
  const p = st.parties.find((x) => x.id === c.partyId);
  const acts = ro() ? [] : allowedTransitions(c, actor().role);
  render(el, html`<p><a href="#/review">← Review queue</a></p>
    <div class="head row"><div class="grow"><h1>Review: ${c.partyName}</h1><p>Potential match with ${c.match.matchedName} · ${c.match.list} · opened ${utc(c.createdAt)}</p></div>${statusPill(c.status)}</div>
    ${c.removedFromList ? html`<div class="bar info">In the latest dataset this listed record no longer matches this party (it may have been delisted or changed). Check the official source before deciding.</div>` : ""}
    ${c.status === "confirmed_match" ? html`<div class="bar bad"><b>Confirmed match recorded.</b> Follow your organisation's procedure. Depending on the regime this can include stopping the transaction, freezing assets and reporting to the authority. Trade Shield does not file reports for you.</div>` : ""}
    <div class="row">${acts.map((a) => html`<button class="btn ${ACTION[a][1]}" data-tr="${a}">${ACTION[a][0]}</button>`)}
      <span class="spacer"></span>${allowed("case.assign") && !ro() ? html`<button class="btn" data-assign>Assign${c.assignee ? `: ${c.assignee.name}` : ""}</button>` : c.assignee ? html`<span class="muted">Assigned to ${c.assignee.name}</span>` : ""}
      ${p ? html`<a class="btn" href="#/party/${p.id}">Party page</a>` : ""}</div>
    ${matchCard(c.match, p || { name: c.partyName, identifiers: [] }, null, { onCase: true })}
    <p class="muted small">Score when opened: ${Math.round(c.match.score * 100)}% (dataset ${c.datasetVersion}). Latest: ${Math.round((c.latest?.score ?? c.match.score) * 100)}% (${c.latest?.datasetVersion || c.datasetVersion}). Always check the official source before a decision.</p>
    <div class="grid g2">
      <div class="card"><h2>Notes</h2>${c.notes.length ? html`<div class="timeline">${c.notes.map((n) => html`<div><small>${fmt(n.at)} · ${n.by.name}</small>${n.text}</div>`)}</div>` : html`<p class="muted">No notes yet.</p>`}
        ${!ro() && allowed("case.note") ? html`<form data-f="note"><label class="f"><span>Add a note</span><textarea name="text" maxlength="4000" required></textarea></label><button class="btn sm">Add note</button></form>` : ""}</div>
      <div class="card"><h2>Decision history</h2>${c.history.length ? html`<div class="timeline">${c.history.map((h) => html`<div><small>${fmt(h.at)} · ${h.by.name} (${h.by.role})</small><b>${STATUS[h.from]} → ${STATUS[h.to]}</b>${h.reason ? html`<div>Reason: ${h.reason}</div>` : ""}${h.note ? html`<div>${h.note}</div>` : ""}${h.evidence ? html`<div class="muted">Evidence: ${h.evidence}</div>` : ""}</div>`)}</div>` : html`<p class="muted">No decisions yet.</p>`}
        <p class="muted small">Evidence references: ${(c.evidence || []).map((e) => `#${e.auditSeq}`).join(", ") || "—"} in the activity record.</p></div>
    </div>`);
  el.onsubmit = async (e) => {
    e.preventDefault();
    try { await addCaseNote(st, c.id, e.target.text.value, actor()); await save(); refresh(); } catch (x) { fail(x); }
  };
  el.onclick = async (e) => {
    const tr = e.target.closest("[data-tr]")?.dataset.tr;
    if (tr) return transitionModal(c, tr);
    if (e.target.closest("[data-assign]")) return assignModal(c);
  };
}

function transitionModal(c, to) {
  const needs = { awaiting_info: 5, escalated: 5, false_positive: 10, confirmed_match: 20, closed: 10, reopen: 5 }[to] || 0;
  const hints = {
    under_review: "You are taking this case. Nothing is decided yet.",
    awaiting_info: "Say what information you asked for, and from whom.",
    escalated: "Say why this needs a senior reviewer or your compliance officer.",
    false_positive: "Record why the listed record is not your party. This alert will not re-open while neither the party details nor the listed record change.",
    confirmed_match: "Only record a confirmed match after checking the official source record. This is a serious finding: follow your organisation's procedure.",
    closed: "Close without a match decision (for example, the business relationship ended). Explain why.",
    reopen: "Say why the case needs another look.",
  };
  const m = modal(html`<h2>${ACTION[to][0]}</h2><p class="muted">${hints[to]}</p><form>
    ${to === "false_positive" ? html`<label class="f"><span>Why is this not the listed party?</span><select name="reason" required><option value="">Choose…</option>${FP_REASONS.map((r) => html`<option>${r}</option>`)}</select></label>` : ""}
    ${needs ? html`<label class="f"><span>Note (at least ${needs} characters)</span><textarea name="note" required minlength="${needs}" maxlength="4000"></textarea></label>` : html`<input type="hidden" name="note" value="">`}
    ${to === "confirmed_match" ? html`<label class="f"><span>Evidence relied on</span><input type="text" name="evidence" required maxlength="500" placeholder="e.g. OFAC SDN entry 12345 matches passport copy on file"></label>
      <label class="check"><input type="checkbox" name="ack"> I have authority under our procedures to record a confirmed match, and I checked the official source.</label>` : ""}
    <div class="err" data-err></div>
    <div class="acts"><button type="button" class="btn" data-close>Cancel</button><button class="btn ${ACTION[to][1] || "pri"}">${ACTION[to][0]}</button></div></form>`);
  m.el.querySelector("form").onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    const input = { note: f.note.value, reason: f.reason?.value || "", evidence: f.evidence?.value || "", ack: !!f.ack?.checked };
    const probs = checkTransition(c, to, actor().role, input);
    if (probs.length) { m.el.querySelector("[data-err]").textContent = probs.join(" "); return; }
    try { await changeCase(ctx.state, c.id, to, actor(), input); await save(); m.close(); toast("Case updated."); refresh(); }
    catch (x) { m.el.querySelector("[data-err]").textContent = x.message; }
  };
}

async function assignModal(c) {
  let members = [];
  try { members = (await API.get("/api/team")).members.filter((x) => !x.disabled && x.role !== "viewer"); } catch {}
  if (!members.length) members = [{ id: actor().id, name: actor().name }];
  const m = modal(html`<h2>Assign case</h2><form><label class="f"><span>Assign to</span><select name="who"><option value="">Nobody</option>${members.map((x) => html`<option value="${x.id}" ${c.assignee?.id === x.id ? raw("selected") : ""}>${x.name}</option>`)}</select></label>
    <div class="acts"><button type="button" class="btn" data-close>Cancel</button><button class="btn pri">Save</button></div></form>`);
  m.el.querySelector("form").onsubmit = async (e) => {
    e.preventDefault();
    const who = members.find((x) => x.id === e.target.who.value);
    try { await assignCase(ctx.state, c.id, who ? { id: who.id, name: who.name } : null, actor()); await save(); m.close(); refresh(); } catch (x) { fail(x); }
  };
}
