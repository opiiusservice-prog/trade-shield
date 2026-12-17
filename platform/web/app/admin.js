// OPIIUS admin console. Every action is checked again on the server (platform_admin flag in the database)
// and written to the security event log. Customer screening records never reach the server, so none are shown here.
import { $, $$, html, raw, render, toast, modal, confirmBox, utc } from "./core.js";
import * as API from "./api.js";

const gate = $("#gate"), shell = $("#shell");
const fail = (e) => toast(e.message, true);

function signIn(note = "") {
  shell.hidden = true; gate.hidden = false;
  render(gate, html`<div class="box"><div class="brand"><img src="icon.svg" alt="" width="34" height="34"><div><b>Trade Shield admin</b><small>OPIIUS staff only</small></div></div>
    ${note ? html`<div class="bar info">${note}</div>` : ""}
    <form><label class="f"><span>Email</span><input type="email" name="email" required autocomplete="username"></label>
    <label class="f"><span>Password</span><input type="password" name="password" required autocomplete="current-password"></label>
    <div class="err" data-err></div><button class="btn pri">Sign in</button></form></div>`);
  gate.querySelector("form").onsubmit = async (e) => {
    e.preventDefault();
    try { await API.post("/api/auth/login", Object.fromEntries(new FormData(e.target))); start(); }
    catch (x) { gate.querySelector("[data-err]").textContent = x.message; }
  };
}

async function start() {
  let me;
  try { me = await API.get("/api/me"); } catch (e) { return signIn(e.status === 401 ? "" : e.message); }
  try { await API.get("/api/admin/usage"); } catch (e) { return signIn(e.status === 404 ? "This account is not an OPIIUS administrator." : e.message); }
  gate.hidden = true; shell.hidden = false;
  $("#top-user").textContent = me.user.name;
  $("#signout").onclick = async () => { await API.post("/api/auth/logout").catch(() => {}); signIn("Signed out."); };
  window.addEventListener("hashchange", go);
  if (!location.hash) location.hash = "#/orgs";
  go();
}

const PAGES = { orgs, releases, sources, events, errors, usage };
async function go() {
  const name = location.hash.replace(/^#\/?/, "").split("/")[0] || "orgs";
  $$("#nav a").forEach((a) => a.classList.toggle("on", a.dataset.r === name));
  const el = $("#view");
  el.onclick = el.onchange = null;
  render(el, html`<p class="muted">Loading…</p>`);
  try { await (PAGES[name] || orgs)(el); } catch (e) { render(el, html`<div class="bar bad">${e.message}</div>`); }
}

const PLAN = (s) => (s.ok ? pillOk(s.plan) : html`<span class="pill escalated">${s.plan}</span>`);
const pillOk = (t) => html`<span class="pill no_match">${t}</span>`;

async function orgs(el) {
  const { orgs } = await API.get("/api/admin/orgs");
  render(el, html`<div class="head"><h1>Organisations</h1><p>${orgs.length} organisations. Pricing: US$120/month + US$6 one-time setup. No discounts.</p></div>
    <div class="card"><div class="tw"><table><thead><tr><th>Organisation</th><th>Plan</th><th>Pilot ends / paid until</th><th>Setup fee</th><th>Devices</th><th>Billing</th><th>Actions</th></tr></thead><tbody>
    ${orgs.map((o) => html`<tr><td><b>${o.name}</b><div class="small muted">${o.id} · created ${utc(o.created_at)}</div>${o.suspended_reason ? html`<div class="small">Suspended: ${o.suspended_reason}</div>` : ""}</td>
      <td>${PLAN(o.state)}<div class="small muted">${o.status}${o.subscription_status && o.subscription_status !== "none" ? " · " + o.subscription_status : ""}</div></td>
      <td>${o.status === "pilot" ? utc(o.pilot_expires) : utc(o.current_period_end)}</td><td>${o.setup_fee_status}</td><td>limit ${o.device_limit}</td><td>${o.dodo_customer_id ? "Dodo" : "—"}</td>
      <td><select data-org="${o.id}" data-name="${o.name}"><option value="">Choose…</option><option value="extend_pilot">Extend pilot</option><option value="activate_manual">Activate (paid outside Dodo)</option><option value="waive_setup_fee">Waive setup fee</option><option value="set_device_limit">Set device limit</option><option value="revoke_devices">Remove all devices</option><option value="suspend">Suspend</option><option value="reinstate">Reinstate</option></select></td></tr>`)}
    </tbody></table></div></div>
    <div class="card"><h2>Account password reset link</h2>
      <p class="muted small">For a person who forgot their account password and cannot get a link from their own organisation's owner. Check who is asking first. The link works once, for 48 hours, and signs them out everywhere. It cannot recover a workspace password.</p>
      <form data-reset class="row"><input type="email" name="email" placeholder="their account email" required><button class="btn">Make link</button></form>
      <div data-reset-out></div></div>`);
  el.querySelector("[data-reset]").onsubmit = async (e) => {
    e.preventDefault();
    try {
      const r = await API.post("/api/admin/reset-link", { email: e.target.email.value });
      render(el.querySelector("[data-reset-out]"), html`<p>Send this link to them yourself (valid ${r.hours} hours):</p><input type="text" readonly value="${r.link}">`);
    } catch (x) { fail(x); }
  };
  el.onchange = (e) => {
    const s = e.target.closest("[data-org]"); if (!s || !s.value) return;
    const action = s.value; s.value = "";
    const needDays = action === "extend_pilot" || action === "activate_manual";
    const m = modal(html`<h2>${s.selectedOptions[0]?.textContent || action}: ${s.dataset.name}</h2><form>
      ${needDays ? html`<label class="f"><span>Days</span><input type="number" name="days" min="1" max="400" value="${action === "extend_pilot" ? 14 : 31}" required></label>` : ""}
      ${action === "set_device_limit" ? html`<label class="f"><span>Device limit</span><input type="number" name="limit" min="1" max="500" value="10" required></label>` : ""}
      <label class="f"><span>Reason (kept in the security log)${action === "suspend" ? " *" : ""}</span><input type="text" name="reason" maxlength="300" ${action === "suspend" ? raw("required minlength=\"5\"") : ""}></label>
      ${action === "activate_manual" ? html`<p class="muted small">Only after the customer has actually paid (e.g. bank transfer received). This does not charge anyone.</p>` : ""}
      <div class="acts"><button type="button" class="btn" data-close>Cancel</button><button class="btn ${["suspend", "revoke_devices"].includes(action) ? "red" : "pri"}">Apply</button></div></form>`);
    m.el.querySelector("form").onsubmit = async (ev) => {
      ev.preventDefault();
      const f = ev.target, body = { action };
      if (f.days) body.days = Number(f.days.value);
      if (f.limit) body.limit = Number(f.limit.value);
      if (f.reason.value) body.reason = f.reason.value;
      try { await API.post(`/api/admin/orgs/${s.dataset.org}/action`, body); m.close(); toast("Done."); go(); } catch (x) { fail(x); }
    };
  };
}

async function releases(el) {
  const { releases } = await API.get("/api/admin/releases");
  render(el, html`<div class="head"><h1>Dataset releases</h1><p>Releases are built by the pipeline from official sources and signed on the server. Rolling back makes an earlier release current for every customer.</p></div>
    <div class="card"><div class="tw"><table><thead><tr><th>Version</th><th>Status</th><th>Records</th><th>Sources</th><th>Created</th><th></th></tr></thead><tbody>
    ${releases.map((r) => html`<tr><td><code>${r.version}</code><div class="small muted">${r.sha256.slice(0, 16)}… · ${(r.bytes / 1e6).toFixed(1)} MB</div></td><td>${r.status === "current" ? pillOk("current") : r.status}</td><td>${r.record_count.toLocaleString()}</td>
      <td class="small">${r.sources.map((s) => html`<div>${s.id}: ${s.status}${s.status !== "current" ? html` <b>(${s.last_error || "not current"})</b>` : ""} · ${s.record_count}</div>`)}</td>
      <td>${utc(r.created_at)}</td><td>${r.status !== "current" ? html`<button class="btn sm" data-rb="${r.version}">Make current</button>` : ""}</td></tr>`)}
    </tbody></table></div></div>`);
  el.onclick = async (e) => {
    const b = e.target.closest("[data-rb]"); if (!b) return;
    if (!(await confirmBox("Roll back the dataset?", `Every customer will load ${b.dataset.rb} the next time they open Trade Shield.`, { ok: "Roll back", danger: true }))) return;
    try { await API.post(`/api/admin/releases/${encodeURIComponent(b.dataset.rb)}/rollback`); toast("Rolled back."); go(); } catch (x) { fail(x); }
  };
}

async function sources(el) {
  const { latest, recentFailures } = await API.get("/api/admin/sources");
  render(el, html`<div class="head"><h1>Source checks</h1><p>The server checks each official source on a schedule and records whether it changed or failed.</p></div>
    <div class="card"><h2>Latest check per source</h2>${latest.length ? html`<div class="tw"><table><thead><tr><th>Source</th><th>Checked</th><th>HTTP</th><th>Changed</th><th>Result</th></tr></thead><tbody>
      ${latest.map((s) => html`<tr><td>${s.source_id}</td><td>${utc(s.checked_at)}</td><td>${s.http_status ?? "—"}</td><td>${s.changed ? "yes" : "no"}</td><td>${s.ok ? "ok" : html`<b>${s.error || "failed"}</b>`}</td></tr>`)}</tbody></table></div>` : html`<p class="muted">No checks recorded yet (the scheduled check runs on Cloudflare).</p>`}</div>
    <div class="card"><h2>Recent failures</h2>${recentFailures.length ? html`<div class="tw"><table><tbody>${recentFailures.map((f) => html`<tr><td>${f.source_id}</td><td>${utc(f.checked_at)}</td><td>${f.http_status ?? ""}</td><td>${f.error}</td></tr>`)}</tbody></table></div>` : html`<p class="muted">None.</p>`}</div>`);
}

async function events(el) {
  const { events } = await API.get("/api/admin/security-events");
  render(el, html`<div class="head"><h1>Security events</h1><p>Sign-ins, failed sign-ins, role changes, device removals, audit-anchor conflicts and every admin action. IP addresses are stored only as salted hashes.</p></div>
    <div class="card"><div class="tw"><table><thead><tr><th>Time</th><th>Type</th><th>Organisation</th><th>User</th><th>Detail</th></tr></thead><tbody>
    ${events.map((e) => html`<tr><td class="nowrap">${utc(e.ts)}</td><td>${/fail|conflict|regression|bad_|limit/.test(e.type) ? html`<b>${e.type}</b>` : e.type}</td><td class="small">${e.org_id || "—"}</td><td class="small">${e.user_id || "—"}</td><td class="small">${e.detail || ""}</td></tr>`)}
    </tbody></table></div></div>`);
}

async function errors(el) {
  const { errors } = await API.get("/api/admin/errors");
  render(el, html`<div class="head"><h1>App errors</h1><p>Reported automatically by the app: message and code location only. Email addresses and long numbers are removed before storing.</p></div>
    <div class="card">${errors.length ? html`<div class="tw"><table><thead><tr><th>Time</th><th>Message</th><th>Where</th><th>Version</th></tr></thead><tbody>${errors.map((e) => html`<tr><td class="nowrap">${utc(e.ts)}</td><td>${e.message}</td><td class="small">${e.location}</td><td>${e.app_version}</td></tr>`)}</tbody></table></div>` : html`<p class="muted">No errors reported.</p>`}</div>`);
}

async function usage(el) {
  const u = await API.get("/api/admin/usage");
  render(el, html`<div class="head"><h1>Usage (last 30 days)</h1><p>${u.note}</p></div>
    <div class="grid g4"><div class="stat"><b>${u.orgs}</b><span>Organisations</span></div><div class="stat"><b>${u.activeDevices30d}</b><span>Active devices</span></div>
    <div class="stat"><b>${u.entitlements30d}</b><span>Permissions issued</span></div><div class="stat"><b>${u.anchors30d}</b><span>Audit anchors</span></div></div>`);
}

start();
