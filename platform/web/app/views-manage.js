// Management pages: Audit & Reports, Data Sources, Team, Settings.
import { $, html, raw, render, toast, modal, confirmBox, askPassword, utc, fmt, pill, download, formData } from "./core.js";
import { ctx, save, actor, allowed, writable, realRole, orgId, loadDataset, autoRescreen, lock } from "./session.js";
import * as API from "./api.js";
import * as store from "./store.js";
import { refresh, signOut, topbar } from "./main.js";
import { describeEvent, rescreenModal } from "./views-work.js";
import { paginate, printReport, csvReport, reportCtx } from "./common.js";
import { verifyChain, verifyAnchors, appendEvent, EVENT_TYPES } from "../shared/audit.js";
import { sourceFreshness, releaseFreshness } from "../shared/manifest.js";
import { ROLES, ROLE_ORDER, can, canAssignRole } from "../shared/permissions.js";
import { csvLine } from "../shared/report.js";
import { partyReviewState } from "../shared/cases.js";
import { changeVaultPassword, passwordProblems, MIN_PASSWORD } from "../shared/vault.js";
import { exportBackup, restoreFromFile, restoreSnapshot, readLegacy, importLegacy } from "./backup.js";
import { DEFAULT_THRESHOLDS, ENGINE_VERSION } from "../shared/engine.js";

const ro = () => !writable();
const dis = (c) => (c ? raw("disabled") : "");
const fail = (e) => toast(e.message, true);
const today = () => new Date().toISOString().slice(0, 10);

// ================================================================== Audit & Reports
const au = { type: "", page: 1, verify: null };
export async function auditView(el) {
  const st = ctx.state;
  let list = st.audit.slice().reverse();
  if (au.type) list = list.filter((e) => e.type === au.type);
  const { slice, bar } = paginate(list, au.page, 40);
  const v = au.verify;
  const lastRun = st.rescreens[0];
  render(el, html`
    <div class="head"><h1>Audit &amp; reports</h1><p>A tamper-evident record of every screening and decision, and reports you can file or share.</p></div>
    <div class="grid g2">
      <div class="card"><h2>Activity record integrity</h2>
        <p>${st.audit.length} events. Each event includes the fingerprint (SHA-256) of the one before it, so changing or removing an earlier event breaks the chain. The latest fingerprint is sent to the Trade Shield server, which returns a signed time receipt (no customer data is sent).</p>
        <div class="row"><button class="btn pri" data-verify>Verify now</button>${allowed("audit.read") ? html`<button class="btn" data-auditcsv>Export activity record (CSV)</button>` : ""}</div>
        ${v ? html`<div class="bar ${v.chain.ok && v.anchorsOk ? "info" : "bad"}"><b>${v.chain.ok ? "Chain intact" : "Chain broken"}</b>: ${v.chain.ok ? `${v.chain.count} events verified.` : `${v.chain.reason} (at event #${v.chain.brokenAt})`}
          ${v.anchors ? html`<br>${v.anchors.length} server receipt(s): ${v.anchors.filter((a) => a.signatureValid && a.matchesChain).length} valid and matching${v.anchors.some((a) => !a.matchesChain) ? html`, <b>${v.anchors.filter((a) => !a.matchesChain).length} do not match the record on this device</b>` : ""}.${v.anchorsSource === "local" ? " (Checked against receipts stored on this device; the server could not be reached.)" : ""}` : ""}</div>` : ""}
        <p class="muted small">Limits: this proves the record was not changed after each receipt. It does not prove that what was typed was true, and device times are only as accurate as the device clock. ${st.legacyLog ? `An unverified log from the earlier app (${st.legacyLog.events.length} entries) is kept separately.` : ""}</p>
      </div>
      <div class="card"><h2>Screening activity reports</h2>
        <p>Open a party or a shipment and choose <b>Report</b>. Reports print to PDF from your browser's print dialog, or download as CSV.</p>
        <div class="row"><button class="btn" data-summary>Directory summary (CSV)</button></div>
        <p class="muted small">A screening activity report records the screening work done. It is not a government certificate, a compliance certificate or a legal clearance.</p>
        ${lastRun ? html`<h3>Last re-screening</h3><p>${utc(lastRun.at)}: ${lastRun.partiesScreened} parties against ${lastRun.toVersion}. ${lastRun.newMatches.length} new, ${lastRun.removedMatches.length} removed, ${lastRun.changedMatches.length} changed.</p>` : ""}
      </div>
    </div>
    <div class="card"><div class="row"><h2 class="grow">Activity record</h2>
      <select data-type><option value="">All events</option>${Object.entries(EVENT_TYPES).map(([k, t]) => html`<option value="${k}" ${au.type === k ? raw("selected") : ""}>${t}</option>`)}</select></div>
      <div class="tw"><table><thead><tr><th>#</th><th>Time (device)</th><th>Who</th><th>What</th><th>Fingerprint</th></tr></thead><tbody>
        ${slice.map((e) => html`<tr><td>${e.seq}</td><td class="nowrap">${fmt(e.ts)}</td><td>${e.actor.name}<div class="muted small">${ROLES[e.actor.role] || e.actor.role}</div></td><td>${describeEvent(e)}</td><td><code>${e.hash.slice(0, 12)}</code></td></tr>`)}
      </tbody></table></div>${bar}</div>`);
  el.onchange = (e) => { if (e.target.matches("[data-type]")) { au.type = e.target.value; au.page = 1; auditView(el); } };
  el.onclick = async (e) => {
    const pg = e.target.closest("[data-page]"); if (pg) { au.page = Number(pg.dataset.page); return auditView(el); }
    if (e.target.closest("[data-verify]")) {
      const chain = await verifyChain(st.audit);
      let receipts = st.anchors, src = "local";
      try { const r = await API.get("/api/audit/anchors?device=" + encodeURIComponent(ctx.deviceId)); receipts = r.receipts; src = "server"; } catch {}
      const anchors = await verifyAnchors(st.audit, receipts, ctx.config.keys.audit);
      au.verify = { chain, anchors, anchorsSource: src, anchorsOk: anchors.every((a) => a.signatureValid && a.matchesChain) };
      return auditView(el);
    }
    if (e.target.closest("[data-auditcsv]")) {
      const lines = [csvLine(["seq", "time_device_utc", "type", "actor", "role", "description", "data_json", "prev_hash", "hash"]),
        ...st.audit.map((x) => csvLine([x.seq, x.ts, x.type, x.actor.name, x.actor.role, describeEvent(x), JSON.stringify(x.data), x.prev, x.hash]))];
      download(`activity-record-${today()}.csv`, "﻿" + lines.join("\r\n"), "text/csv;charset=utf-8");
      await appendEvent(st.audit, { type: "data.exported", actor: actor(), data: { what: "activity record CSV", events: st.audit.length } }); await save();
    }
    if (e.target.closest("[data-summary]")) {
      const lines = [csvLine(["party", "reference", "roles", "country", "last_screened_utc", "dataset_version", "potential_matches", "review_position", "archived"]),
        ...st.parties.map((p) => csvLine([p.name, p.reference, p.roles.join(" "), p.country, p.lastScreening?.at || "", p.lastScreening?.datasetVersion || "", p.lastScreening?.matchRecordIds.length ?? "", partyReviewState(p, st.cases).label, p.archived ? "yes" : "no"]))];
      download(`directory-summary-${today()}.csv`, "﻿" + lines.join("\r\n"), "text/csv;charset=utf-8");
      await appendEvent(st.audit, { type: "report.generated", actor: actor(), data: { kind: "directory summary", format: "csv", parties: st.parties.length } }); await save();
    }
  };
}

// ================================================================== Data Sources
export async function sourcesView(el) {
  const m = ctx.manifest;
  const rel = m ? releaseFreshness(m) : null;
  render(el, html`
    <div class="head row"><div class="grow"><h1>Data sources</h1><p>Where the sanctions data comes from, when it was retrieved and how current it is.</p></div><button class="btn" data-reload>Check for newer data</button></div>
    ${ctx.datasetProblem ? html`<div class="bar bad">${ctx.datasetProblem}</div>` : ""}
    ${m ? html`<div class="card"><h2>Dataset release ${m.version}</h2>
      <div class="grid g4"><div class="stat"><b>${m.dataset.record_count.toLocaleString()}</b><span>Listed records</span></div><div class="stat"><b>${utc(m.generated_at).slice(0, 10)}</b><span>Built (UTC)</span></div>
      <div class="stat ${rel.status !== "current" ? "attn" : ""}"><b>${rel.status === "current" ? "Current" : "Stale"}</b><span>${rel.text}</span></div><div class="stat"><b>Verified</b><span>Signature and SHA-256 checked on this device</span></div></div>
      <p class="muted small">Fingerprint ${m.dataset.sha256}. ${(m.notes || []).join(" ")}</p></div>
    <div class="card"><h2>Sources</h2><div class="tw"><table><thead><tr><th>Source</th><th>Status</th><th>Retrieved (UTC)</th><th>Published by the source</th><th>Records</th><th>File fingerprint</th></tr></thead><tbody>
      ${m.sources.map((s) => { const f = sourceFreshness(s); return html`<tr><td><b>${s.name}</b><div class="muted small">${s.authority}</div>${(s.urls || []).slice(0, 1).map((u) => html`<div class="small"><a href="${u}" target="_blank" rel="noopener noreferrer">Official source</a></div>`)}</td>
        <td>${pill(f.status === "current" ? "no_match" : f.status === "stale" ? "under_review" : "escalated", f.status === "current" ? "Current" : f.status === "stale" ? "Potentially stale" : f.status === "failed" ? "Not current" : "Unknown")}<div class="small muted">${f.text}</div></td>
        <td class="nowrap">${utc(s.retrieved_at)}</td><td>${s.published_at || html`<span class="muted">Not stated by the source</span>`}</td><td>${s.record_count?.toLocaleString() ?? "—"}${s.authoritative_count ? html`<div class="small muted">Source says ${s.authoritative_count.toLocaleString()}</div>` : ""}</td>
        <td><code>${(s.sha256 || "").slice(0, 12)}</code><div class="small muted">${s.schedule_note || ""}</div></td></tr>`; })}
    </tbody></table></div>
    <p class="muted small">Trade Shield downloads each list directly from the authority that publishes it, checks it, and signs the release. If a download fails, the last valid copy is kept and marked as not current. Retrieved time is when Trade Shield downloaded the list; the source's own publication date is shown only when the source states one.</p></div>` : html`<div class="empty">No verified dataset is loaded.</div>`}`);
  el.onclick = async (e) => {
    if (!e.target.closest("[data-reload]")) return;
    const before = ctx.manifest?.version;
    const mm = modal(html`<h2>Checking for newer data</h2><p data-t>…</p>`);
    try {
      await loadDataset((t) => { const x = $("[data-t]", mm.el); if (x) x.textContent = t; });
      if (ctx.manifest?.version !== before && ctx.index) {
        const run = await autoRescreen(async (k, n) => { const x = $("[data-t]", mm.el); if (x) x.textContent = `Re-screening ${k} of ${n}…`; await new Promise((r) => setTimeout(r)); });
        if (ctx.manifest) { await appendEvent(ctx.state.audit, { type: "dataset.loaded", actor: actor(), data: { version: ctx.manifest.version, previous: before || "" } }); await save(); }
        toast(run ? `New data loaded. ${run.partiesScreened} parties re-screened: ${run.newMatches.length} new potential match(es).` : "New data loaded.");
      } else toast(ctx.manifest ? "You already have the latest verified data." : ctx.datasetProblem || "No data.", !ctx.manifest);
    } catch (x) { fail(x); }
    mm.close(); refresh();
  };
}

// ================================================================== Team
export async function teamView(el) {
  render(el, html`<div class="head"><h1>Team</h1><p>Who can use Trade Shield in your organisation, and on which devices.</p></div><p class="muted">Loading…</p>`);
  let t;
  try { t = await API.get("/api/team"); }
  catch (e) { render(el, html`<div class="head"><h1>Team</h1></div><div class="bar bad">${e.status === 0 ? "The team list needs a connection to the Trade Shield server." : e.message}</div>`); return; }
  const role = realRole();
  const manage = can(role, "team.manage") && writable();
  render(el, html`
    <div class="head"><h1>Team</h1><p>Who can use Trade Shield in your organisation, and on which devices.</p></div>
    <div class="card"><div class="row"><h2 class="grow">Members</h2>${manage ? html`<button class="btn pri" data-invite>Invite a colleague</button>` : ""}</div>
      <div class="tw"><table><thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Last sign-in</th><th></th></tr></thead><tbody>
      ${t.members.map((u) => html`<tr><td>${u.name}${u.id === ctx.me?.user?.id ? html` <span class="muted">(you)</span>` : ""}</td><td>${u.email}</td>
        <td>${manage && u.id !== ctx.me?.user?.id ? html`<select data-role="${u.id}">${ROLE_ORDER.filter((r) => canAssignRole(role, u.role, r) || r === u.role).map((r) => html`<option value="${r}" ${r === u.role ? raw("selected") : ""}>${ROLES[r]}</option>`)}</select>` : ROLES[u.role]}</td>
        <td>${u.last_login_at ? utc(u.last_login_at) : "—"}</td><td>${manage && u.id !== ctx.me?.user?.id && canAssignRole(role, u.role, "viewer") ? html`<button class="btn sm" data-reset="${u.id}" data-name="${u.name}">Reset link</button> <button class="btn sm red" data-remove="${u.id}" data-name="${u.name}">Remove</button>` : ""}</td></tr>`)}
      </tbody></table></div>
      ${t.invites.length ? html`<h3>Pending invitations</h3><div class="tw"><table><tbody>${t.invites.map((i) => html`<tr><td>${i.email}</td><td>${ROLES[i.role]}</td><td>expires ${utc(i.expires_at)}</td><td>${manage ? html`<button class="btn sm" data-revoke-inv="${i.id}">Cancel</button>` : ""}</td></tr>`)}</tbody></table></div>` : ""}
    </div>
    <div class="card"><h2>Roles</h2><dl class="kv">
      <dt>${ROLES.owner}</dt><dd>Everything, including billing, erasing data and managing owners.</dd>
      <dt>${ROLES.admin}</dt><dd>Team, devices, settings, backups, plus all review work.</dd>
      <dt>${ROLES.reviewer}</dt><dd>Decides cases: false positive, confirmed match, close, reopen.</dd>
      <dt>${ROLES.analyst}</dt><dd>Adds, imports and screens parties; works cases but cannot decide them.</dd>
      <dt>${ROLES.viewer}</dt><dd>Reads records and exports reports only.</dd></dl>
      <p class="muted small">Each person's records are kept encrypted on their own device. Share workspace data between colleagues with an encrypted backup file.</p></div>
    <div class="card"><h2>Devices</h2><div class="tw"><table><thead><tr><th>Device</th><th>User</th><th>Registered</th><th>Last seen</th><th></th></tr></thead><tbody>
      ${t.devices.map((d) => html`<tr><td>${d.name}${d.id === ctx.deviceId ? html` <span class="muted">(this device)</span>` : ""}</td><td>${d.user_name}</td><td>${utc(d.created_at)}</td><td>${utc(d.last_seen_at)}</td>
        <td>${d.revoked_at ? html`<span class="muted">Removed ${utc(d.revoked_at)}</span>` : (manage || d.user_id === ctx.me?.user?.id) && d.id !== ctx.deviceId ? html`<button class="btn sm red" data-revoke-dev="${d.id}">Remove</button>` : ""}</td></tr>`)}
    </tbody></table></div><p class="muted small">Removing a device stops it from receiving new permissions. Its current permission expires within 72 hours, after which it can no longer edit; it cannot sync with the server again.</p></div>`);
  el.onchange = async (e) => {
    const s = e.target.closest("[data-role]"); if (!s) return;
    if (!(await confirmBox("Change role?", `The new role (${ROLES[s.value]}) applies the next time this person signs in.`))) return teamView(el);
    try { await API.patch("/api/team/members/" + s.dataset.role, { role: s.value }); toast("Role changed."); } catch (x) { fail(x); }
    teamView(el);
  };
  el.onclick = async (e) => {
    const b = e.target.closest("button"); if (!b) return;
    try {
      if (b.matches("[data-invite]")) return inviteModal(el, role);
      if (b.dataset.remove && await confirmBox(`Remove ${b.dataset.name}?`, "They lose access, their devices are removed and their account is disabled. Records already on their device stay there; their permission to edit expires within 72 hours.", { ok: "Remove", danger: true })) { await API.del("/api/team/members/" + b.dataset.remove); toast("Member removed."); }
      if (b.dataset.reset && await confirmBox(`Make a password reset link for ${b.dataset.name}?`, "Use this when they forgot their account password. Send the link to them yourself; it works once, for 48 hours, and signs them out everywhere. It cannot recover their workspace password.", { ok: "Make link" })) {
        const r = await API.post(`/api/team/members/${b.dataset.reset}/reset-link`);
        const m = modal(html`<h2>Reset link for ${b.dataset.name}</h2><p>Send this link to them (for example by email or chat). It works once, for ${r.hours} hours.</p>
          <input type="text" readonly value="${r.link}" data-link><div class="acts"><button class="btn" data-copy>Copy</button><button class="btn pri" data-close>Done</button></div>`);
        m.el.querySelector("[data-copy]").onclick = async () => { try { await navigator.clipboard.writeText(r.link); toast("Link copied."); } catch { m.el.querySelector("[data-link]").select(); } };
        return;
      }
      if (b.dataset.revokeInv) { await API.del("/api/team/invites/" + b.dataset.revokeInv); toast("Invitation cancelled."); }
      if (b.dataset.revokeDev && await confirmBox("Remove this device?", "It will not receive new permissions.", { ok: "Remove", danger: true })) { await API.post(`/api/devices/${b.dataset.revokeDev}/revoke`); toast("Device removed."); }
      teamView(el);
    } catch (x) { fail(x); }
  };
}
function inviteModal(el, role) {
  const m = modal(html`<h2>Invite a colleague</h2><form>
    <label class="f"><span>Their work email</span><input type="email" name="email" required></label>
    <label class="f"><span>Role</span><select name="role">${ROLE_ORDER.filter((r) => canAssignRole(role, null, r)).map((r) => html`<option value="${r}" ${r === "analyst" ? raw("selected") : ""}>${ROLES[r]}</option>`)}</select></label>
    <div class="err" data-err></div><div class="acts"><button type="button" class="btn" data-close>Cancel</button><button class="btn pri">Create invitation link</button></div></form>`);
  m.el.querySelector("form").onsubmit = async (e) => {
    e.preventDefault();
    try {
      const r = await API.post("/api/team/invites", formData(e.target));
      ctx.state.invitedSomeone = true; await save();
      render(m.el, html`<h2>Invitation link</h2><p>Send this link to your colleague yourself (Trade Shield does not send emails). It works once and expires in ${r.expiresInDays} days.</p>
        <input type="text" readonly value="${r.link}" data-link><div class="acts"><button class="btn" data-copy>Copy link</button><button class="btn pri" data-close>Done</button></div>`);
      m.el.querySelector("[data-copy]").onclick = async () => { try { await navigator.clipboard.writeText(r.link); toast("Link copied."); } catch { m.el.querySelector("[data-link]").select(); } };
      teamView(el);
    } catch (x) { m.el.querySelector("[data-err]").textContent = x.message; }
  };
}

// ================================================================== Settings
export async function settingsView(el, route) {
  const st = ctx.state, ent = ctx.ent, role = realRole();
  const snaps = await store.listSnapshots(orgId());
  const billingMsg = route?.query?.get("billing");
  const th = st.settings.thresholds;
  render(el, html`
    <div class="head"><h1>Settings</h1><p>Your plan, how matching behaves, and how your records are protected.</p></div>
    ${billingMsg === "success" ? html`<div class="bar info">Thank you. Your subscription becomes active as soon as the payment is confirmed (this can take a minute).</div>` : billingMsg === "cancelled" ? html`<div class="bar info">Payment was cancelled. Nothing was charged.</div>` : ""}
    <div class="grid g2">
      <div class="card"><h2>Plan</h2>
        ${ent ? html`<dl class="kv"><dt>Organisation</dt><dd>${ent.orgName}</dd><dt>Plan</dt><dd>${{ pilot: "Free pilot", active: "Subscription", past_due: "Subscription (payment overdue)" }[ent.plan] || ent.plan}</dd>
          <dt>${ent.plan === "pilot" ? "Pilot ends" : "Paid until"}</dt><dd>${ent.planUntil ? utc(ent.planUntil) : "—"}</dd><dt>This device's permission</dt><dd>valid until ${utc(new Date(ent.exp * 1000).toISOString())}</dd></dl>`
        : html`<p>${ctx.entProblem?.message || "No valid permission on this device."}</p>`}
        <p>Price: US$${ctx.config.pricing.monthlyUSD} per month, plus a one-time US$${ctx.config.pricing.setupUSD} setup fee.</p>
        ${!can(role, "billing.manage") ? html`<p class="muted">Only the organisation owner can manage billing.</p>`
          : !ctx.config.billingEnabled ? html`<p class="muted">Online payment is not switched on yet. To subscribe, contact OPIIUS and your account will be activated by invoice.</p>`
          : html`<div class="row">${ctx.me?.org?.hasBillingAccount ? html`<button class="btn" data-portal>Manage billing (card, invoices, cancel)</button>` : ""}
              ${ent?.plan === "active" && ctx.me?.org?.hasBillingAccount ? "" : html`<button class="btn pri" data-checkout>Subscribe</button>`}</div>
            <p class="muted small">Payments are handled by ${ctx.config.billingProvider || "our payment provider"}, the seller of record, which also handles sales tax and receipts. Your plan changes once the payment is confirmed.</p>`}
      </div>
      <div class="card"><h2>Matching</h2><form data-f="thresholds">
        <label class="f"><span>Review threshold (${Math.round(th.review * 100)}%)</span><input type="number" name="review" min="80" max="97" step="1" value="${Math.round(th.review * 100)}" ${dis(ro() || !allowed("settings.manage"))}><small>Names at least this similar open a review case. Lower finds more spelling variants and creates more false alarms. Default ${Math.round(DEFAULT_THRESHOLDS.review * 100)}%.</small></label>
        <label class="f"><span>Strong similarity (${Math.round(th.strong * 100)}%)</span><input type="number" name="strong" min="85" max="100" step="1" value="${Math.round(th.strong * 100)}" ${dis(ro() || !allowed("settings.manage"))}><small>Used only to label and sort alerts. Default ${Math.round(DEFAULT_THRESHOLDS.strong * 100)}%.</small></label>
        <label class="f"><span>Lock after inactivity (minutes)</span><input type="number" name="autolock" min="1" max="120" value="${st.settings.autoLockMinutes}" ${dis(ro())}></label>
        <button class="btn" ${dis(ro())}>Save</button></form>
        <p class="muted small">Exact identifier matches (IMO number, email, website, registration) always open a case, whatever the name score.</p></div>
    </div>
    <div class="grid g2">
      <div class="card"><h2>Backups</h2>
        <p>Your records exist only on this device. An encrypted backup file lets you recover them, or move them to another device or colleague.</p>
        <p class="muted">Last backup: ${st.lastBackupAt ? utc(st.lastBackupAt) : "never"}.</p>
        <div class="row"><button class="btn pri" data-backup ${dis(!can(role, "backup.export"))}>Download encrypted backup</button><button class="btn" data-restore ${dis(ro() || !allowed("backup.restore"))}>Restore a backup</button></div>
        ${snaps.length ? html`<h3>Automatic snapshots on this device</h3><p class="muted small">Taken before each restore or import, so it can be undone.</p><div class="tw"><table><tbody>${snaps.map((s) => html`<tr><td>${utc(s.at)}</td><td>${s.reason}</td><td><button class="btn sm" data-snap="${s.key}" ${dis(ro() || !allowed("backup.restore"))}>Restore</button></td></tr>`)}</tbody></table></div>` : ""}
        <h3>Moving from the earlier Trade Shield app?</h3><p class="muted small">Download a backup in the old app, then import it here. Parties are imported and screened again; the old log is kept but marked unverified.</p>
        <input type="file" accept=".json,application/json" data-legacy ${dis(ro() || !allowed("import.run"))}>
      </div>
      <div class="card"><h2>Security</h2>
        <div class="row"><button class="btn" data-vaultpw ${dis(ro())}>Change workspace password</button><button class="btn" data-accountpw>Change account password</button></div>
        <div class="row"><button class="btn" data-lock>Lock now</button><button class="btn" data-signout>Sign out</button></div>
        ${can(role, "data.export") ? html`<h3>Export unencrypted data</h3><p class="muted small">A plain JSON file of everything in this workspace, for moving to another system. Anyone with the file can read it.</p><button class="btn" data-plain>Export unencrypted JSON</button>` : ""}
        ${can(role, "data.erase") ? html`<h3>Erase this device</h3><p class="muted small">Deletes this organisation's encrypted records from this browser. Download a backup first.</p><button class="btn red" data-erase>Erase local records</button>` : ""}
      </div>
    </div>
    <p class="muted small">Hugo Trade Shield ${ctx.config.appVersion} · engine ${ENGINE_VERSION} · device ${ctx.deviceId.slice(0, 10)}…</p>`);

  el.onsubmit = async (e) => {
    e.preventDefault();
    const f = formData(e.target);
    const review = Number(f.review) / 100, strong = Number(f.strong) / 100, mins = Math.round(Number(f.autolock));
    try {
      if (allowed("settings.manage")) {
        if (!(review >= 0.8 && review <= 0.97)) throw new Error("The review threshold must be between 80% and 97%.");
        if (!(strong >= review && strong <= 1)) throw new Error("Strong similarity must be at least the review threshold.");
      }
      if (!(mins >= 1 && mins <= 120)) throw new Error("Auto-lock must be between 1 and 120 minutes.");
      const before = { ...st.settings.thresholds, autoLockMinutes: st.settings.autoLockMinutes };
      if (allowed("settings.manage")) st.settings.thresholds = { ...st.settings.thresholds, review, strong };
      st.settings.autoLockMinutes = mins;
      await appendEvent(st.audit, { type: "settings.changed", actor: actor(), data: { before, after: { ...st.settings.thresholds, autoLockMinutes: mins } } });
      await save();
      toast(before.review !== review ? "Saved. Use “Re-screen all now” in the Customer Directory to apply the new threshold to existing parties." : "Saved.");
      settingsView(el, route);
    } catch (x) { fail(x); }
  };
  el.onchange = async (e) => {
    if (!e.target.matches("[data-legacy]")) return;
    try {
      const d = readLegacy(await e.target.files[0].text());
      if (!(await confirmBox("Import from the earlier app?", `${d.parties.length} parties found. They are added to this workspace and should then be screened again.`))) return;
      const r = await importLegacy(d);
      modal(html`<h2>Imported</h2><p>${r.added} parties added, ${r.skipped} skipped (already here or no name). ${r.legacyEvents} old log entries kept, marked unverified.</p>
        <p><b>Now delete the old backup file</b>: it is not encrypted. Then screen the imported parties (Customer Directory → Re-screen all now).</p><div class="acts"><button class="btn pri" data-close>OK</button></div>`);
      refresh();
    } catch (x) { fail(x); }
    e.target.value = "";
  };
  el.onclick = async (e) => {
    const b = e.target.closest("button"); if (!b) return;
    try {
      if (b.matches("[data-checkout]")) { b.disabled = true; const r = await API.post("/api/billing/checkout"); location.href = r.url; }
      if (b.matches("[data-portal]")) { b.disabled = true; const r = await API.post("/api/billing/portal"); location.href = r.url; }
      if (b.matches("[data-backup]")) {
        const pw = await askPassword("Backup password", `Choose a password for this backup file (at least ${MIN_PASSWORD} characters). It can be different from your workspace password. Without it the backup cannot be opened, by you or anyone else.`, { confirm: true, okLabel: "Download backup" });
        if (!pw) return;
        const probs = passwordProblems(pw); if (probs.length) throw new Error(probs.join(" "));
        toast("Encrypting backup…"); await exportBackup(pw); toast("Encrypted backup downloaded."); refresh();
      }
      if (b.matches("[data-restore]")) restoreModal();
      if (b.dataset.snap) {
        if (!(await confirmBox("Restore this snapshot?", "Your current workspace is snapshotted first, so this can be undone too."))) return;
        await restoreSnapshot(b.dataset.snap); toast("Snapshot restored."); refresh();
      }
      if (b.matches("[data-vaultpw]")) vaultPwModal();
      if (b.matches("[data-accountpw]")) accountPwModal();
      if (b.matches("[data-lock]")) (await import("./main.js")).doLock("Locked.");
      if (b.matches("[data-signout]")) signOut();
      if (b.matches("[data-plain]")) {
        if (!(await confirmBox("Export unencrypted data?", "The file will not be protected. Store it somewhere safe and delete it when you no longer need it.", { ok: "Export" }))) return;
        await appendEvent(st.audit, { type: "data.exported", actor: actor(), data: { what: "unencrypted workspace JSON", parties: st.parties.length } }); await save();
        download(`trade-shield-export-${today()}.json`, JSON.stringify(st, null, 1), "application/json");
      }
      if (b.matches("[data-erase]")) eraseModal();
    } catch (x) { fail(x); }
  };
}

function restoreModal() {
  const m = modal(html`<h2>Restore a backup</h2><p>This replaces the workspace on this device with the backup. Your current workspace is saved as a snapshot first, so you can undo it.</p>
    <form><label class="f"><span>Backup file</span><input type="file" name="file" required accept=".tsbackup,.json,application/json"></label>
    <label class="f"><span>Backup password</span><input type="password" name="pw" required autocomplete="off"></label>
    <div class="err" data-err></div><div class="acts"><button type="button" class="btn" data-close>Cancel</button><button class="btn pri">Restore</button></div></form>`);
  m.el.querySelector("form").onsubmit = async (e) => {
    e.preventDefault();
    try {
      const r = await restoreFromFile(await e.target.file.files[0].text(), e.target.pw.value);
      m.close();
      toast(r.chain.ok ? "Backup restored. Its activity record verified." : "Backup restored, but its activity record did not verify: " + r.chain.reason, !r.chain.ok);
      refresh();
    } catch (x) { m.el.querySelector("[data-err]").textContent = x.message; }
  };
}
function vaultPwModal() {
  const m = modal(html`<h2>Change workspace password</h2><form>
    <label class="f"><span>Current workspace password</span><input type="password" name="old" required autocomplete="current-password"></label>
    <label class="f"><span>New password</span><input type="password" name="p1" required autocomplete="new-password"><small>At least ${MIN_PASSWORD} characters.</small></label>
    <label class="f"><span>Type it again</span><input type="password" name="p2" required autocomplete="new-password"></label>
    <div class="err" data-err></div><div class="acts"><button type="button" class="btn" data-close>Cancel</button><button class="btn pri">Change</button></div></form>`);
  m.el.querySelector("form").onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target, err = m.el.querySelector("[data-err]");
    if (f.p1.value !== f.p2.value) { err.textContent = "The two new passwords are different."; return; }
    try {
      err.textContent = "Working…";
      const h = await changeVaultPassword(ctx.header, f.old.value, f.p1.value);
      await store.saveVaultHeader(orgId(), h); ctx.header = h;
      await appendEvent(ctx.state.audit, { type: "vault.password_changed", actor: actor(), data: {} }); await save();
      m.close(); toast("Workspace password changed. Old backups still use their own backup passwords.");
    } catch (x) { err.textContent = x.message === "Wrong password" ? "The current password is not correct." : x.message; }
  };
}
function accountPwModal() {
  const m = modal(html`<h2>Change account password</h2><form>
    <label class="f"><span>Current account password</span><input type="password" name="current" required autocomplete="current-password"></label>
    <label class="f"><span>New account password</span><input type="password" name="next" required autocomplete="new-password"></label>
    <div class="err" data-err></div><div class="acts"><button type="button" class="btn" data-close>Cancel</button><button class="btn pri">Change</button></div></form>`);
  m.el.querySelector("form").onsubmit = async (e) => {
    e.preventDefault();
    try { await API.post("/api/auth/change-password", formData(e.target)); m.close(); toast("Account password changed. Other sessions were signed out."); }
    catch (x) { m.el.querySelector("[data-err]").textContent = x.message; }
  };
}
function eraseModal() {
  const name = ctx.state.org.name || "ERASE";
  const m = modal(html`<h2>Erase local records</h2><p>This deletes every party, case, shipment and the activity record for <b>${name}</b> from this browser. It cannot be undone without a backup file.</p>
    <form><label class="f"><span>Type <b>${name}</b> to confirm</span><input type="text" name="c" required autocomplete="off"></label>
    <div class="err" data-err></div><div class="acts"><button type="button" class="btn" data-close>Cancel</button><button class="btn red">Erase</button></div></form>`);
  m.el.querySelector("form").onsubmit = async (e) => {
    e.preventDefault();
    if (e.target.c.value.trim() !== name) { m.el.querySelector("[data-err]").textContent = "The text does not match."; return; }
    const org = orgId();
    await lock("erased");
    await store.eraseOrg(org);
    location.reload();
  };
}
