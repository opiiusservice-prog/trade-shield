// Small UI helpers. All dynamic text goes through esc() (or the html`` tag, which escapes every value),
// so names typed by users or published on official lists can never become HTML or script.
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export const esc = (s) => String(s ?? "").replace(/[&<>"'`]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "`": "&#96;" }[c]));
export class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
export const raw = (s) => new Raw(s);
const one = (v) => v instanceof Raw ? v.s : Array.isArray(v) ? v.map(one).join("") : v === false || v === null || v === undefined ? "" : esc(v);
/** Tagged template: every ${value} is escaped unless it is raw(...) or another html`` result. */
export function html(strings, ...vals) {
  let out = strings[0];
  vals.forEach((v, i) => { out += one(v) + strings[i + 1]; });
  return new Raw(out);
}
/** Put html into an element and apply widths (style attributes are blocked by the Content Security Policy). */
export function render(el, content) {
  el.innerHTML = content instanceof Raw ? content.s : esc(content);
  for (const w of el.querySelectorAll("[data-w]")) w.style.width = Math.max(0, Math.min(100, Number(w.dataset.w))) + "%";
}

export const fmt = (iso) => iso ? new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";
export const fmtDay = (iso) => iso ? new Date(String(iso).length === 10 ? iso + "T00:00:00Z" : iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "—";
export const utc = (iso) => iso ? String(iso).replace("T", " ").slice(0, 16) + " UTC" : "—";
export const pct = (s) => Math.round((s || 0) * 100) + "%";

let toastT = null;
export function toast(msg, bad = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast on" + (bad ? " bad" : "");
  clearTimeout(toastT);
  toastT = setTimeout(() => (t.className = "toast"), bad ? 6000 : 3000);
}

/** Open a modal. `body` is html; returns { el, close }. Clicking [data-close] or pressing Escape closes it. */
export function modal(body, { wide = false, onClose } = {}) {
  const root = $("#modal-root");
  const bg = document.createElement("div");
  bg.className = "modal-bg";
  bg.innerHTML = `<div class="modal${wide ? " wide" : ""}" role="dialog" aria-modal="true"></div>`;
  const m = bg.firstElementChild;
  render(m, body);
  root.appendChild(bg);
  const close = () => { bg.remove(); document.removeEventListener("keydown", key); onClose && onClose(); };
  const key = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", key);
  bg.addEventListener("click", (e) => { if (e.target === bg || e.target.closest("[data-close]")) close(); });
  setTimeout(() => (m.querySelector("input, select, textarea, button.pri") || m).focus(), 20);
  return { el: m, close };
}

export function confirmBox(title, text, { ok = "Confirm", danger = false } = {}) {
  return new Promise((res) => {
    let done = false;
    const m = modal(html`<h2>${title}</h2><p>${text}</p><div class="acts"><button class="btn" data-close>Cancel</button><button class="btn ${danger ? "red" : "pri"}" data-ok>${ok}</button></div>`,
      { onClose: () => { if (!done) res(false); } });
    m.el.querySelector("[data-ok]").onclick = () => { done = true; m.close(); res(true); };
  });
}

/** Ask for a password (never shown, never stored). */
export function askPassword(title, text, { confirm = false, okLabel = "Continue" } = {}) {
  return new Promise((res) => {
    let done = false;
    const m = modal(html`<h2>${title}</h2><p class="muted">${text}</p>
      <form data-f><label class="f"><span>Password</span><input type="password" name="p1" autocomplete="new-password" required></label>
      ${confirm ? html`<label class="f"><span>Type it again</span><input type="password" name="p2" autocomplete="new-password" required></label>` : ""}
      <div class="err" data-err></div><div class="acts"><button type="button" class="btn" data-close>Cancel</button><button class="btn pri">${okLabel}</button></div></form>`,
      { onClose: () => { if (!done) res(null); } });
    m.el.querySelector("form").onsubmit = (e) => {
      e.preventDefault();
      const f = e.target;
      if (confirm && f.p1.value !== f.p2.value) { m.el.querySelector("[data-err]").textContent = "The two passwords are different."; return; }
      done = true; m.close(); res(f.p1.value);
    };
  });
}

export function download(name, data, type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type }));
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

export const pill = (cls, text) => html`<span class="pill ${cls}">${text}</span>`;
export const scorebar = (s) => html`<span class="scorebar"><i data-w="${Math.round((s || 0) * 100)}"></i></span>${pct(s)}`;
export const formData = (form) => Object.fromEntries(new FormData(form).entries());
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
