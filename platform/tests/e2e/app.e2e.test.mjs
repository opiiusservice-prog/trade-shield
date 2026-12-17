// End-to-end: the real app in a real headless Chrome/Edge against the real Worker code (fresh in-memory database)
// and the newest real dataset release in pipeline/out. Drives the browser through the DevTools protocol (no extra packages).
//   npm run test:e2e
// Skips (with a message) if no Chrome/Edge is installed or no dataset release has been built yet.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { start } from "../../dev-server.mjs";
import { testEnv, ROOT } from "../../dev/env.mjs";

const BROWSERS = [process.env.TS_BROWSER, "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].filter(Boolean);
const browserPath = BROWSERS.find((p) => fs.existsSync(p));
const haveData = fs.existsSync(path.join(ROOT, "pipeline", "out", "latest.json"));
const skip = !browserPath ? "no Chrome or Edge found (set TS_BROWSER)" : !haveData ? "no dataset release (run: python pipeline/build.py)" : false;

const PORT = 8800 + Math.floor(Math.random() * 100);
const ORIGIN = `http://localhost:${PORT}`;
const ACCOUNT_PW = "e2e-account-" + Math.random().toString(36).slice(2, 12);
const VAULT_PW = "e2e-vault-" + Math.random().toString(36).slice(2, 12);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- a tiny DevTools-protocol client ----------
class Page {
  constructor(ws, sessionId) { this.ws = ws; this.sid = sessionId; this.id = 0; this.wait = new Map(); }
  static async open(browser) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-e2e-"));
    const proc = spawn(browser, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${dir}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
    const wsUrl = await new Promise((ok, bad) => {
      let buf = ""; const t = setTimeout(() => bad(new Error("browser did not start")), 20000);
      proc.stderr.on("data", (d) => { buf += d; const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf); if (m) { clearTimeout(t); ok(m[1]); } });
    });
    const ws = new WebSocket(wsUrl);
    await new Promise((ok) => ws.addEventListener("open", ok, { once: true }));
    const p = new Page(ws, null);
    ws.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.id && p.wait.has(m.id)) { p.wait.get(m.id)(m); p.wait.delete(m.id); } });
    const { targetId } = await p.cmd("Target.createTarget", { url: "about:blank" }, null);
    p.sid = (await p.cmd("Target.attachToTarget", { targetId, flatten: true }, null)).sessionId;
    p.proc = proc; p.dir = dir;
    await p.cmd("Page.enable");
    return p;
  }
  cmd(method, params = {}, sid = this.sid) {
    const id = ++this.id;
    return new Promise((ok, bad) => {
      this.wait.set(id, (m) => (m.error ? bad(new Error(method + ": " + m.error.message)) : ok(m.result)));
      this.ws.send(JSON.stringify({ id, method, params, ...(sid ? { sessionId: sid } : {}) }));
    });
  }
  /** Run an async function body in the page and return its value. */
  async run(body, timeout = 120000) {
    const r = await this.cmd("Runtime.evaluate", { expression: `(async () => { const wait = (ms) => new Promise((r) => setTimeout(r, ms)); ${body} })()`, awaitPromise: true, returnByValue: true, timeout });
    if (r.exceptionDetails) throw new Error("page script failed: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }
  async goto(url) { await this.cmd("Page.navigate", { url }); await sleep(300); await this.until("document.readyState === 'complete'"); }
  async reload(hash = "") { if (hash) await this.run(`history.replaceState(null, "", ${JSON.stringify(hash)}); return true;`); await this.cmd("Page.reload", { ignoreCache: true }); await sleep(500); await this.until("document.readyState === 'complete'"); }
  async until(cond, ms = 90000) { const end = Date.now() + ms; while (Date.now() < end) { if (await this.run(`return !!(${cond});`).catch(() => false)) return; await sleep(250); } throw new Error("timed out waiting for: " + cond); }
  async close() { try { await this.cmd("Browser.close", {}, null); } catch {} this.ws.close(); await sleep(500); try { this.proc.kill(); } catch {} try { fs.rmSync(this.dir, { recursive: true, force: true }); } catch {} }
}

const text = (sel = "#view") => `(document.querySelector(${JSON.stringify(sel)})?.innerText || "")`;
const unlock = `const f = document.querySelector('#gate form'); f.p.value = ${JSON.stringify(VAULT_PW)}; f.requestSubmit(); return true;`;

test("end to end: onboarding, screening, bulk import, review, shipment report, audit, expiry and revocation", { skip, timeout: 15 * 60000 }, async (t) => {
  const env = await testEnv({ APP_ORIGIN: ORIGIN });
  const { server } = await start(PORT, { env, quiet: true });
  const page = await Page.open(browserPath);
  try {
    await t.test("start a pilot and create the encrypted workspace", async () => {
      await page.goto(ORIGIN + "/");
      await page.until("document.querySelector('[data-tab=\"up\"]')");
      await page.run(`document.querySelector('[data-tab="up"]').click(); await wait(100);
        const f = document.querySelector('#gate form'); f.orgName.value = 'E2E Forwarding (test)'; f.name.value = 'E2E Owner'; f.email.value = 'owner@e2e.test';
        f.password.value = ${JSON.stringify(ACCOUNT_PW)}; f.requestSubmit(); return true;`);
      await page.until("document.querySelector('#gate input[name=p2]')");
      await page.run(`const f = document.querySelector('#gate form'); f.p1.value = f.p2.value = ${JSON.stringify(VAULT_PW)}; f.ack.checked = true; f.requestSubmit(); return true;`);
      await page.until("!document.querySelector('#shell').hidden", 180000);
      const top = await page.run(`return ${text(".top")};`);
      assert.match(top, /Pilot · 30 days left/);
      assert.match(await page.run(`return ${text()};`), /listed records from \d official sources/);
      // nothing customer-related may be stored in plain text
      const raw = await page.run(`const db = await new Promise((r) => { const q = indexedDB.open('hugo-trade-shield-v2'); q.onsuccess = () => r(q.result); });
        const all = await new Promise((r) => { const q = db.transaction('vault').objectStore('vault').getAll(); q.onsuccess = () => r(q.result); }); return JSON.stringify(all);`);
      assert.ok(raw.length > 100 && !raw.includes("E2E Owner") && !raw.includes("vault.created"), "vault contents must be ciphertext only");
    });

    await t.test("screen one party: a listed name opens review cases, an ordinary name does not", async () => {
      await page.run(`location.hash = '#/screen'; return true;`); await page.until("document.querySelector('form[data-f=screen]')");
      await page.run(`const f = document.querySelector('form[data-f=screen]'); f.name.value = 'Mahan Air'; f.country.value = 'IR'; f.requestSubmit(); return true;`);
      await page.until(`${text()}.includes('need human review')`);
      await page.run(`const f = document.querySelector('form[data-f=screen]'); f.name.value = 'Harbourline Shipping Agency Ltd'; f.country.value = 'GB'; f.requestSubmit(); return true;`);
      await page.until(`${text()}.includes('No potential match found')`);
      assert.match(await page.run(`return ${text()};`), /not a legal clearance/);
    });

    await t.test("bulk import: valid rows imported and screened, errors and duplicates reported", async () => {
      await page.run(`location.hash = '#/bulk'; return true;`); await page.until("document.querySelector('[data-file]')");
      const csv = fs.readFileSync(path.join(ROOT, "demo", "sample-parties.csv"), "utf8");
      await page.run(`const dt = new DataTransfer(); dt.items.add(new File([${JSON.stringify(csv)}], 'sample.csv', { type: 'text/csv' }));
        const i = document.querySelector('[data-file]'); i.files = dt.files; i.dispatchEvent(new Event('change', { bubbles: true })); return true;`);
      await page.until("document.querySelector('[data-run]')");
      const check = await page.run(`return ${text()};`);
      // Harbourline and Mahan Air were added by the previous test, so both are recognised as already in the directory
      assert.match(check, /Name is empty/); assert.match(check, /Already in your Customer Directory/); assert.match(check, /“Mars” is not recognised/);
      await page.run(`document.querySelector('[data-run]').click(); return true;`);
      await page.until(`${text()}.includes('Import finished')`, 300000);
      const done = await page.run(`return [...document.querySelectorAll('.stat')].map((s) => s.innerText.replace(/\\s+/g, ' '));`);
      assert.ok(done.some((s) => /^4 Parties added/.test(s)), JSON.stringify(done));    // 8 rows: 1 error, 3 already present, 4 new
      assert.ok(done.some((s) => /^1 Rows with errors/.test(s)));
    });

    await t.test("review: false positive needs a reason and note, and is not re-opened by a re-screen", async () => {
      await page.run(`location.hash = '#/review'; return true;`); await page.until("document.querySelector('#view tbody tr')");
      const open = Number(await page.run(`return document.querySelector('#nav-review').textContent;`));
      await page.run(`location.hash = document.querySelector('#view tbody tr').dataset.go; return true;`);
      await page.until("document.querySelector('[data-tr=false_positive]')");
      await page.run(`document.querySelector('[data-tr=false_positive]').click(); await wait(200);
        const f = document.querySelector('.modal form'); f.reason.value = 'Different business or industry'; f.note.value = 'E2E: checked against the official record, different company.'; f.requestSubmit(); return true;`);
      await page.until(`document.querySelector('.head .pill')?.textContent === 'False positive'`);
      assert.equal(Number(await page.run(`return document.querySelector('#nav-review').textContent;`)), open - 1);
      await page.run(`location.hash = document.querySelector('a[href^="#/party/"]').getAttribute('href'); return true;`);
      await page.until("document.querySelector('[data-act=screen]')");
      await page.run(`document.querySelector('[data-act=screen]').click(); return true;`); await sleep(1500);
      assert.equal(Number(await page.run(`return document.querySelector('#nav-review').textContent;`)), open - 1, "a decided false positive must not re-open");
    });

    await t.test("shipment screening and screening activity report", async () => {
      await page.run(`location.hash = '#/shipments'; return true;`); await page.until("document.querySelector('form[data-f=ship]')");
      await page.run(`const f = document.querySelector('form[data-f=ship]'); f.reference.value = 'HBL-E2E-1';
        const r = f.querySelectorAll('[data-shiprow] input'); r[0].value = 'Harbourline Shipping Agency Ltd — GB'; r[1].value = 'Mahan Air — IR'; f.requestSubmit(); return true;`);
      await page.until("location.hash.startsWith('#/shipment/')");
      assert.match(await page.run(`return ${text(".head")};`), /Potential match: review pending/);
      const report = await page.run(`window.print = () => { window.__r = document.querySelector('#print-root').innerText; }; document.querySelector('[data-act=print]').click(); await wait(400); return window.__r;`);
      assert.match(report, /Screening activity report: shipment/);
      assert.match(report, /It is not a government certificate/);
      // outside the stated limitations, the report never claims a clearance, a certification or compliance
      assert.doesNotMatch(report.split("Limitations")[0], /\bcertified\b|\bcertificate\b|\bcompliant\b|\bcleared\b/i);
    });

    await t.test("activity record verifies and matches the server's signed anchors", async () => {
      await sleep(61000);                       // anchors are throttled to one a minute
      await page.run(`location.hash = '#/settings'; await wait(300); location.hash = '#/audit'; return true;`);
      await page.until("document.querySelector('[data-verify]')");
      await page.run(`document.querySelector('[data-verify]').click(); return true;`);
      await page.until(`${text()}.includes('Chain intact')`);
      assert.match(await page.run(`return ${text("#view .bar")};`), /server receipt\(s\): (\d+) valid and matching/);
    });

    await t.test("an expired pilot opens read-only (enforced by the server, not the browser)", async () => {
      const org = await env.DB.prepare("SELECT id FROM orgs").first();
      await env.DB.prepare("UPDATE orgs SET pilot_expires = ? WHERE id = ?").bind(new Date(Date.now() - 864e5).toISOString(), org.id).run();
      await page.reload("#/screen");
      await page.until("document.querySelector('#gate form input[name=p]')");
      assert.match(await page.run(`return ${text("#gate")};`), /pilot ended/);
      await page.run(unlock);
      await page.until("!document.querySelector('#shell').hidden", 180000);
      assert.match(await page.run(`return ${text("#banner")};`), /Read-only/);
      assert.equal(await page.run(`return document.querySelector('form[data-f=screen] button').disabled;`), true);
      // the dataset endpoint refuses too: the server does not trust the browser's view of the plan
      assert.equal(await page.run(`return (await fetch('/api/datasets/current')).status;`), 402);
      await env.DB.prepare("UPDATE orgs SET pilot_expires = ? WHERE id = ?").bind(new Date(Date.now() + 864e5).toISOString(), org.id).run();
    });

    await t.test("forgotten account password: reset link, new password, sign in again", async () => {
      await env.DB.prepare("UPDATE users SET platform_admin = 1").run();          // only to make a link; OPIIUS staff do this in the admin console
      const link = await page.run(`const r = await fetch('/api/admin/reset-link', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'owner@e2e.test' }) }); return (await r.json()).link;`);
      await env.DB.prepare("UPDATE users SET platform_admin = 0").run();
      await page.run(`await fetch('/api/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); return true;`);
      await page.reload(link.slice(ORIGIN.length + 1));
      await page.until("document.querySelector('#gate input[name=password2]')");
      const NEW = ACCOUNT_PW + "-new";
      await page.run(`const f = document.querySelector('#gate form'); f.password.value = f.password2.value = ${JSON.stringify(NEW)}; f.requestSubmit(); return true;`);
      await page.until(`${text("#gate")}.includes('Your account password was changed')`);
      await page.run(`document.querySelector('[data-forgot]').click(); return true;`);
      await page.until(`${text("#gate")}.includes('Ask your organisation')`);       // no email service configured: tells them who to ask
      await page.run(`document.querySelector('[data-back]').click(); await wait(100);
        const f = document.querySelector('#gate form'); f.email.value = 'owner@e2e.test'; f.password.value = ${JSON.stringify(NEW)}; f.requestSubmit(); return true;`);
      await page.until("document.querySelector('#gate form input[name=p]')");    // signed in again: workspace unlock screen
    });

    await t.test("a removed device cannot open the workspace", async () => {
      await env.DB.prepare("UPDATE devices SET revoked_at = ?").bind(new Date().toISOString()).run();
      await page.reload("#/overview");
      await page.until(`${text("#gate")}.includes('cannot open the workspace')`);
    });
  } finally {
    await page.close();
    server.close();
  }
});
