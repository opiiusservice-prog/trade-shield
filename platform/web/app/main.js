// App start-up, sign-in, vault set-up/unlock and the page router.
import { $, $$, html, render, toast, esc, fmtDay, modal } from "./core.js";
import * as API from "./api.js";
import * as store from "./store.js";
import { ctx, loadConfig, loadMe, refreshEntitlement, hasVault, openVault, lock, loadDataset, dataHealth, autoRescreen, writable, actor, realRole, orgId, onOtherTabUnlock, save } from "./session.js";
import { createVault, unlockVault, passwordProblems, MIN_PASSWORD } from "../shared/vault.js";
import { OPEN } from "../shared/cases.js";
import { ROLES } from "../shared/permissions.js";
import { VIEWS } from "./views.js";
import { restoreFromFile } from "./backup.js";

const gate = $("#gate"), shell = $("#shell");
window.addEventListener("error", (e) => API.reportError(e.message, `${(e.filename || "").split("/").pop()}:${e.lineno}`));
window.addEventListener("unhandledrejection", (e) => API.reportError(e.reason?.message || String(e.reason), "promise"));

function showGate(content, wide = false) {
  shell.hidden = true; gate.hidden = false;
  render(gate, html`<div class="box${wide ? " wide" : ""}"><div class="brand"><img src="icon.svg" alt="" width="34" height="34"><div><b>Hugo Trade Shield</b><small>Trade-party sanctions screening</small></div></div>${content}</div>`);
  const f = gate.querySelector("input"); f && f.focus();
}
const busy = (text) => showGate(html`<p class="muted" data-busy>${text}</p><div class="progress"><i data-w="35"></i></div>`);

// ------------------------------------------------------------------ boot
async function boot() {
  try {
    busy("Starting…");
    await loadConfig();
    const hash = location.hash;
    if (hash.startsWith("#/reset/")) return resetScreen(hash.slice(8));
    if (hash.startsWith("#/join/")) {
      const st = await loadMe();
      if (st !== "signed_in") return joinScreen(hash.slice(7));
    }
    const st = ctx.me ? "signed_in" : await loadMe();
    if (st === "signed_out") return signInScreen();
    await refreshEntitlement();
    if (!ctx.ent && !ctx.me) return signInScreen("You are offline and this device has no saved sign-in.");
    if (ctx.entProblem?.code === "device_revoked" || ctx.entProblem?.code === "device_owner") return revokedScreen(ctx.entProblem.message);
    if (ctx.entProblem?.code === "device_limit") return deviceLimitScreen(ctx.entProblem.message);
    if (!orgId()) return signInScreen("This account is not part of an organisation.");
    if (await hasVault()) unlockScreen(); else setupScreen();
  } catch (e) {
    console.error(e);
    showGate(html`<div class="bar bad"><b>Trade Shield could not start.</b> ${e.message}</div><button class="btn pri" data-retry>Try again</button>`);
    gate.querySelector("[data-retry]").onclick = () => location.reload();
  }
}

// ------------------------------------------------------------------ sign in / start pilot / join
function signInScreen(note = "", tab = "in") {
  const p = ctx.config?.pricing || { pilotDays: 30, setupUSD: 6, monthlyUSD: 120 };
  showGate(html`
    <div class="tabs"><button data-tab="in" class="${tab === "in" ? "on" : ""}">Sign in</button><button data-tab="up" class="${tab === "up" ? "on" : ""}">Start a free pilot</button></div>
    ${note ? html`<div class="bar info">${note}</div>` : ""}
    ${tab === "in" ? html`
      <form data-f="in">
        <label class="f"><span>Work email</span><input type="email" name="email" autocomplete="username" required></label>
        <label class="f"><span>Password</span><input type="password" name="password" autocomplete="current-password" required></label>
        <div class="err" data-err></div>
        <button class="btn pri">Sign in</button>
      </form>
      <p class="small"><a href="#/overview" data-forgot>Forgot your account password?</a></p>` : html`
      <p class="muted">${p.pilotDays}-day pilot with your own data. After the pilot: US$${p.monthlyUSD} per month plus a one-time US$${p.setupUSD} setup fee. No card needed to start.</p>
      <form data-f="up">
        <label class="f"><span>Company name</span><input type="text" name="orgName" required maxlength="120" autocomplete="organization"></label>
        <label class="f"><span>Your name</span><input type="text" name="name" required maxlength="120" autocomplete="name"></label>
        <label class="f"><span>Work email</span><input type="email" name="email" required autocomplete="username"></label>
        <label class="f"><span>Account password</span><input type="password" name="password" required autocomplete="new-password"><small>At least 12 characters. This signs you in; your screening records get their own separate password next.</small></label>
        <div class="err" data-err></div>
        <button class="btn pri">Start my pilot</button>
      </form>`}
    <p class="muted small">Hugo Trade Shield is a screening aid. It does not give legal advice and does not replace your own compliance procedures.</p>`);
  $$("[data-tab]", gate).forEach((b) => (b.onclick = () => signInScreen("", b.dataset.tab)));
  const fg = gate.querySelector("[data-forgot]");
  if (fg) fg.onclick = (e) => { e.preventDefault(); forgotScreen(); };
  const f = gate.querySelector("form");
  f.onsubmit = async (e) => {
    e.preventDefault();
    const d = Object.fromEntries(new FormData(f));
    const btn = f.querySelector("button"); btn.disabled = true;
    try {
      await API.post(f.dataset.f === "in" ? "/api/auth/login" : "/api/auth/signup", d);
      ctx.me = null; boot();
    } catch (err) { f.querySelector("[data-err]").textContent = err.message; btn.disabled = false; }
  };
}

// ------------------------------------------------------------------ account password reset
function forgotScreen() {
  const byEmail = !!ctx.config?.resetByEmail;
  showGate(html`<h2>Reset your account password</h2>
    <p class="muted">This resets the password you sign in with. Your <b>workspace password</b>, which encrypts your records on this device, cannot be reset by anyone.</p>
    ${byEmail ? html`<form><label class="f"><span>Work email</span><input type="email" name="email" required autocomplete="username"></label>
      <div class="err" data-err></div><button class="btn pri">Email me a reset link</button></form>`
      : html`<div class="bar info">Ask your organisation's owner or admin for a reset link (Team page, “Reset link”). If you are the owner, contact OPIIUS.</div>`}
    <p class="small"><a href="#/overview" data-back>Back to sign in</a></p>`);
  gate.querySelector("[data-back]").onclick = (e) => { e.preventDefault(); signInScreen(); };
  const f = gate.querySelector("form");
  if (f) f.onsubmit = async (e) => {
    e.preventDefault();
    const btn = f.querySelector("button"); btn.disabled = true;
    try { const r = await API.post("/api/auth/reset/request", Object.fromEntries(new FormData(f))); signInScreen(r.message); }
    catch (err) { f.querySelector("[data-err]").textContent = err.message; btn.disabled = false; }
  };
}

function resetScreen(token) {
  showGate(html`<h2>Choose a new account password</h2>
    <p class="muted">At least 12 characters. Every device signed in to this account will be signed out.</p>
    <form><label class="f"><span>New account password</span><input type="password" name="password" required autocomplete="new-password"></label>
    <label class="f"><span>Repeat it</span><input type="password" name="password2" required autocomplete="new-password"></label>
    <div class="err" data-err></div><button class="btn pri">Save new password</button></form>`);
  const f = gate.querySelector("form");
  f.onsubmit = async (e) => {
    e.preventDefault();
    const d = Object.fromEntries(new FormData(f));
    if (d.password !== d.password2) { f.querySelector("[data-err]").textContent = "The two passwords are not the same."; return; }
    const btn = f.querySelector("button"); btn.disabled = true;
    try {
      await API.post("/api/auth/reset/complete", { token, password: d.password });
      history.replaceState(null, "", "#/overview"); ctx.me = null;
      signInScreen("Your account password was changed. Sign in with the new password.");
    } catch (err) { f.querySelector("[data-err]").textContent = err.message; btn.disabled = false; }
  };
}

function joinScreen(token) {
  showGate(html`<h2>Join your team</h2><p class="muted">You were invited to an organisation on Hugo Trade Shield. Choose your name and a password.</p>
    <form><label class="f"><span>Your name</span><input type="text" name="name" required maxlength="120" autocomplete="name"></label>
    <label class="f"><span>Account password</span><input type="password" name="password" required autocomplete="new-password"><small>At least 12 characters.</small></label>
    <div class="err" data-err></div><button class="btn pri">Join</button></form>
    <p class="muted small"><a href="#/overview" data-signin>Already have an account? Sign in</a></p>`);
  gate.querySelector("[data-signin]").onclick = () => { history.replaceState(null, "", "#/overview"); signInScreen(); };
  const f = gate.querySelector("form");
  f.onsubmit = async (e) => {
    e.preventDefault();
    try {
      await API.post("/api/auth/accept-invite", { token, ...Object.fromEntries(new FormData(f)) });
      history.replaceState(null, "", "#/overview"); ctx.me = null; boot();
    } catch (err) { f.querySelector("[data-err]").textContent = err.message; }
  };
}

function revokedScreen(msg) {
  showGate(html`<div class="bar bad"><b>This device cannot open the workspace.</b> ${msg}</div>
    <p class="muted">If this device should not keep your organisation's records, you can erase them from this browser now.</p>
    <div class="row"><button class="btn red" data-erase>Erase local records from this device</button><button class="btn" data-out>Sign out</button></div>`);
  gate.querySelector("[data-erase]").onclick = async () => {
    const org = ctx.me?.org?.id; if (!org) return;
    if (!confirm("Erase this organisation's encrypted records from this browser? Keep a backup elsewhere if you need them.")) return;
    await store.eraseOrg(org); toast("Local records erased from this device.");
  };
  gate.querySelector("[data-out]").onclick = signOut;
}
function deviceLimitScreen(msg) {
  showGate(html`<div class="bar bad"><b>Device limit reached.</b> ${msg}</div><p class="muted">An administrator can remove an old device in Team → Devices on a device that is already registered.</p><button class="btn" data-out>Sign out</button>`);
  gate.querySelector("[data-out]").onclick = signOut;
}

export async function signOut() {
  await lock("signed out");
  try { await API.post("/api/auth/logout"); } catch {}
  ctx.me = null; ctx.ent = null;
  location.hash = "#/overview";
  signInScreen("You are signed out. Your records stay encrypted on this device.");
}

// ------------------------------------------------------------------ vault set-up and unlock
function setupScreen() {
  showGate(html`
    <h2>Protect your screening records</h2>
    <p>Your customer list, screening results and review decisions are stored <b>encrypted on this device</b>. They are not uploaded to OPIIUS.</p>
    <p class="muted">Choose a workspace password. It is different from your account password. <b>OPIIUS cannot recover it.</b> If you lose it, the only way back is an encrypted backup file and its password.</p>
    <form>
      <label class="f"><span>Workspace password</span><input type="password" name="p1" required autocomplete="new-password"><small>At least ${MIN_PASSWORD} characters. A short sentence is easiest to remember.</small></label>
      <label class="f"><span>Type it again</span><input type="password" name="p2" required autocomplete="new-password"></label>
      <label class="check"><input type="checkbox" name="ack" required> I understand OPIIUS cannot recover this password.</label>
      <div class="err" data-err></div>
      <button class="btn pri">Create encrypted workspace</button>
    </form>
    <p class="muted small">Moving from another device? <a href="#" data-restore>Restore an encrypted backup file</a> instead.</p>`, true);
  const f = gate.querySelector("form");
  f.onsubmit = async (e) => {
    e.preventDefault();
    const err = f.querySelector("[data-err]");
    if (f.p1.value !== f.p2.value) { err.textContent = "The two passwords are different."; return; }
    const probs = passwordProblems(f.p1.value);
    if (probs.length) { err.textContent = probs.join(" "); return; }
    busy("Creating your encrypted workspace…");
    try {
      const { header, key } = await createVault(f.p1.value);
      await store.saveVaultHeader(orgId(), header);
      await openVault(header, key);
      enterApp(true);
    } catch (x) { setupScreen(); toast(x.message, true); }
  };
  gate.querySelector("[data-restore]").onclick = (e) => { e.preventDefault(); restoreFirstRun(); };
}

function restoreFirstRun() {
  showGate(html`<h2>Restore an encrypted backup</h2>
    <p class="muted">Pick the backup file, then enter the backup password. After that you choose a workspace password for this device.</p>
    <form><label class="f"><span>Backup file</span><input type="file" name="file" accept=".json,.tsbackup,application/json" required></label>
    <label class="f"><span>Backup password</span><input type="password" name="bp" required autocomplete="off"></label>
    <label class="f"><span>New workspace password for this device</span><input type="password" name="p1" required autocomplete="new-password"></label>
    <div class="err" data-err></div><div class="row"><button type="button" class="btn" data-back>Back</button><button class="btn pri">Restore</button></div></form>`, true);
  gate.querySelector("[data-back]").onclick = setupScreen;
  const f = gate.querySelector("form");
  f.onsubmit = async (e) => {
    e.preventDefault();
    const err = f.querySelector("[data-err]");
    const probs = passwordProblems(f.p1.value);
    if (probs.length) { err.textContent = probs.join(" "); return; }
    try {
      const text = await f.file.files[0].text();
      busy("Restoring…");
      const { header, key } = await createVault(f.p1.value);
      await store.saveVaultHeader(orgId(), header);
      await openVault(header, key);
      await restoreFromFile(text, f.bp.value, { firstRun: true });
      enterApp();
    } catch (x) { restoreFirstRun(); toast(x.message, true); }
  };
}

function unlockScreen(note = "") {
  const who = ctx.ent?.name || ctx.me?.user?.name || "";
  const org = ctx.ent?.orgName || ctx.me?.org?.name || "";
  showGate(html`
    <h2>Unlock workspace</h2>
    <p class="muted">${org}${who ? html` · signed in as ${who}` : ""}</p>
    ${note ? html`<div class="bar info">${note}</div>` : ""}
    ${ctx.entProblem ? html`<div class="bar bad">${ctx.entProblem.message} The workspace will open read-only.</div>` : ""}
    <form><label class="f"><span>Workspace password</span><input type="password" name="p" required autocomplete="current-password"></label>
    <div class="err" data-err></div><button class="btn pri">Unlock</button></form>
    <p class="muted small"><a href="#" data-out>Sign out</a> · <a href="#" data-forgot>Forgot the workspace password?</a></p>`);
  const f = gate.querySelector("form");
  f.onsubmit = async (e) => {
    e.preventDefault();
    const btn = f.querySelector("button"); btn.disabled = true; btn.textContent = "Unlocking…";
    try {
      const header = await store.vaultHeader(orgId());
      const key = await unlockVault(header, f.p.value);
      await openVault(header, key);
      enterApp();
    } catch (x) { f.querySelector("[data-err]").textContent = x.message === "Wrong password" ? "That password is not correct." : x.message; btn.disabled = false; btn.textContent = "Unlock"; f.p.select(); }
  };
  gate.querySelector("[data-out]").onclick = (e) => { e.preventDefault(); signOut(); };
  gate.querySelector("[data-forgot]").onclick = (e) => {
    e.preventDefault();
    modal(html`<h2>Forgotten workspace password</h2><p>OPIIUS never sees this password and cannot reset it. Your options:</p>
      <ul><li>Try again: passwords are case-sensitive.</li><li>Restore from an encrypted backup file (you need the backup password). To do that, erase this device's copy first, then choose “Restore an encrypted backup file”.</li></ul>
      <div class="acts"><button class="btn" data-close>Close</button><button class="btn red" data-wipe>Erase this device's copy</button></div>`).el.querySelector("[data-wipe]").onclick = async () => {
      if (!confirm("Erase the encrypted records on this device? Without a backup file they cannot be recovered.")) return;
      await store.eraseOrg(orgId()); location.reload();
    };
  };
}

// ------------------------------------------------------------------ the app shell
let route = { name: "overview", arg: "" };
let started = false;

async function enterApp(fresh = false) {
  busy("Loading sanctions data…");
  const status = (t) => { const b = gate.querySelector("[data-busy]"); if (b) b.textContent = t; };
  try { await loadDataset(status); } catch (e) { ctx.datasetProblem = e.message; }
  if (ctx.index) {
    try {
      const run = await autoRescreen(async (k, n) => { status(`Re-screening your parties against the new data… ${k} of ${n}`); await new Promise((r) => setTimeout(r)); });
      if (run) setTimeout(() => toast(`Re-screened ${run.partiesScreened} parties against the new data: ${run.newMatches.length} new potential match(es), ${run.removedMatches.length} no longer matching.`), 400);
    } catch (e) { console.error(e); }
  }
  gate.hidden = true; shell.hidden = false;
  if (!started) {
    started = true;
    window.addEventListener("hashchange", go);
    $("#lock").onclick = () => doLock("Locked.");
    for (const ev of ["pointerdown", "keydown", "wheel", "touchstart"]) document.addEventListener(ev, bump, { passive: true });
    setInterval(checkIdle, 15000);
    onOtherTabUnlock(() => doLock("The workspace was opened in another tab or window, so it was locked here to keep the two from overwriting each other."));
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && ctx.state) checkIdle(); });
  }
  bump();
  if (fresh || location.hash === "" || location.hash === "#/") location.hash = "#/overview";
  go();
}

let lastActive = Date.now();
const bump = () => (lastActive = Date.now());
function checkIdle() {
  const mins = ctx.state?.settings?.autoLockMinutes || 10;
  if (ctx.state && Date.now() - lastActive > mins * 60000) doLock(`Locked after ${mins} minutes without activity.`);
}
export async function doLock(note) {
  await lock(note);
  $("#modal-root").innerHTML = "";
  unlockScreen(note);
}

function parseRoute() {
  const parts = location.hash.replace(/^#\/?/, "").split("?")[0].split("/");
  return { name: parts[0] || "overview", arg: decodeURIComponent(parts.slice(1).join("/")), query: new URLSearchParams(location.hash.split("?")[1] || "") };
}

export async function go() {
  if (!ctx.state) return;
  route = parseRoute();
  if (route.name === "join" || route.name === "reset") { location.hash = "#/overview"; return; }
  const view = VIEWS[route.name] || VIEWS.overview;
  const navName = { party: "directory", case: "review", shipment: "shipments" }[route.name] || route.name;
  $$("#nav a").forEach((a) => a.classList.toggle("on", a.dataset.r === navName));
  topbar();
  const el = $("#view");
  el.onclick = el.onsubmit = el.onchange = el.oninput = null;
  try { await view(el, route); }
  catch (e) { console.error(e); render(el, html`<div class="bar bad"><b>Something went wrong.</b> ${e.message}</div>`); API.reportError(e.message, "view:" + route.name); }
  el.focus({ preventScroll: true });
  window.scrollTo(0, 0);
}
/** Re-draw the current page (after a change). */
export const refresh = () => go();

export function topbar() {
  const st = ctx.state;
  render($("#top-org"), html`<b>${st.org.name || ctx.ent?.orgName || ""}</b>`);
  const h = dataHealth();
  const d = $("#top-data");
  d.className = "chip " + h.status;
  render(d, html`<a href="#/sources">${h.text}</a>`);
  const p = $("#top-plan");
  const ent = ctx.ent;
  let planText = "Read-only", cls = "bad";
  if (ent && writable()) {
    if (ent.plan === "pilot") { const days = Math.max(0, Math.ceil((Date.parse(ent.planUntil) - Date.now()) / 864e5)); planText = `Pilot · ${days} day${days === 1 ? "" : "s"} left`; cls = days <= 5 ? "warn" : "ok"; }
    else if (ent.plan === "past_due") { planText = "Payment overdue"; cls = "warn"; }
    else { planText = "Subscription active"; cls = "ok"; }
  }
  p.className = "chip " + cls;
  render(p, html`<a href="#/settings">${planText}</a>`);
  render($("#top-user"), html`${actor().name} <span class="muted">· ${ROLES[realRole()] || ""}</span>`);
  const open = st.cases.filter((c) => OPEN.has(c.status)).length;
  $("#nav-review").textContent = open ? String(open) : "";
  $("#nav-sources").className = "dot" + (h.status !== "ok" ? " warn" : "");
  banner();
}

function banner() {
  const b = [];
  if (!writable()) b.push(html`<div class="bar bad"><b>Read-only.</b> ${ctx.entProblem?.message || "This device does not currently hold a valid permission from the server."} You can view records and export reports and backups, but not change anything.</div>`);
  else if (ctx.offline) b.push(html`<div class="bar info"><b>Offline.</b> Working from this device. Your permission is valid until ${fmtDay(new Date(ctx.ent.exp * 1000).toISOString())}.</div>`);
  if (ctx.datasetProblem) b.push(html`<div class="bar bad"><b>Sanctions data problem.</b> ${ctx.datasetProblem}${ctx.manifest ? " Using the last verified copy on this device." : " Screening is unavailable until a verified dataset loads."}</div>`);
  if (ctx.anchorProblem) b.push(html`<div class="bar bad"><b>Activity record warning.</b> ${ctx.anchorProblem}</div>`);
  const st = ctx.state;
  if (writable() && st.parties.length && (!st.lastBackupAt || Date.now() - Date.parse(st.lastBackupAt) > 7 * 864e5))
    b.push(html`<div class="bar info">${st.lastBackupAt ? "Your last encrypted backup is more than a week old." : "You have no encrypted backup yet."} Records live only on this device. <a href="#/settings">Make a backup</a></div>`);
  render($("#banner"), html`${b}`);
}

export { route };
boot();
