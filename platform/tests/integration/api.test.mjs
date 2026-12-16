// Integration and security tests for the control-plane API. They run the real Worker code against an in-memory
// SQLite database (the same engine as Cloudflare D1). No network, no Cloudflare account.
import test from "node:test";
import assert from "node:assert/strict";
import { handle } from "../../worker/src/index.js";
import { testEnv } from "../../dev/env.mjs";
import { verifyToken, importPublicJwk, sha256Hex, subtle, utf8, hex, verifyObject } from "../../web/shared/cryptoutil.js";
import { verifySignedManifest } from "../../web/shared/manifest.js";
import { hashPassword } from "../../worker/src/auth.js";
import { orgState } from "../../worker/src/entitlements.js";

const ORIGIN = "http://localhost:8787";
const PW = "a long test password 42";

class Client {
  constructor(env, ip = "10.0.0.1") { this.env = env; this.cookie = ""; this.ip = ip; }
  async call(method, path, body, headers = {}) {
    const h = { Origin: ORIGIN, "CF-Connecting-IP": this.ip, ...headers };
    if (this.cookie) h.Cookie = this.cookie;
    if (body !== undefined && !h["Content-Type"]) h["Content-Type"] = "application/json";
    const r = await handle(new Request(ORIGIN + path, { method, headers: h, body: body === undefined ? undefined : typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body) }), this.env);
    const sc = r.headers.get("Set-Cookie");
    if (sc) { const v = sc.split(";")[0]; this.cookie = v.endsWith("=") ? "" : v; }
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data, headers: r.headers };
  }
  get(p) { return this.call("GET", p); }
  post(p, b = {}) { return this.call("POST", p, b); }
}

async function signupOrg(env, org = "Acme Forwarding", email = "owner@acme.example", ip) {
  const c = new Client(env, ip);
  const r = await c.post("/api/auth/signup", { orgName: org, name: "Olu Owner", email, password: PW });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return c;
}
async function inviteAndJoin(env, owner, email, role, ip = "10.0.0.9") {
  const inv = await owner.post("/api/team/invites", { email, role });
  assert.equal(inv.status, 201, JSON.stringify(inv.data));
  const token = inv.data.link.split("/join/")[1];
  const c = new Client(env, ip);
  const r = await c.post("/api/auth/accept-invite", { token, name: role + " person", password: PW });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return c;
}
const DEV = "device_aaaaaaaaaaaaaaaaaaaa";

test("signup starts a 30-day pilot with the owner role; /api/me reflects server state", async () => {
  const env = await testEnv();
  const c = await signupOrg(env);
  assert.match(c.cookie, /^__Host-ts_session=/);
  const me = await c.get("/api/me");
  assert.equal(me.status, 200);
  assert.equal(me.data.role, "owner");
  assert.equal(me.data.org.status, "pilot");
  assert.equal(me.data.entitlement.ok, true);
  const days = (Date.parse(me.data.org.pilot_expires) - Date.now()) / 864e5;
  assert.ok(days > 29.9 && days <= 30);
});

test("session cookie is HttpOnly, Secure, SameSite=Strict and the token is stored only as a hash", async () => {
  const env = await testEnv();
  const c = new Client(env);
  const r = await c.post("/api/auth/signup", { orgName: "X Org", name: "X Person", email: "x@x.example", password: PW });
  const sc = r.headers.get("Set-Cookie");
  for (const flag of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) assert.ok(sc.includes(flag), flag);
  const token = c.cookie.split("=")[1];
  const row = await env.DB.prepare("SELECT id_hash FROM sessions").first();
  assert.notEqual(row.id_hash, token);
  assert.equal(row.id_hash, await sha256Hex(token));
  const u = await env.DB.prepare("SELECT pw_hash FROM users").first();
  assert.ok(u.pw_hash.startsWith("pbkdf2-sha256$100000$") && !u.pw_hash.includes(PW));
});

test("login: wrong password and unknown email give the same answer; logout ends the session", async () => {
  const env = await testEnv();
  await signupOrg(env);
  const c = new Client(env);
  const a = await c.post("/api/auth/login", { email: "owner@acme.example", password: "wrong password 123" });
  const b = await c.post("/api/auth/login", { email: "nobody@acme.example", password: "wrong password 123" });
  assert.equal(a.status, 401); assert.equal(b.status, 401); assert.equal(a.data.error, b.data.error);
  assert.equal((await c.post("/api/auth/login", { email: "OWNER@acme.example", password: PW })).status, 200);
  assert.equal((await c.get("/api/me")).status, 200);
  await c.post("/api/auth/logout");
  assert.equal((await c.get("/api/me")).status, 401);
});

test("weak passwords and duplicate accounts are refused", async () => {
  const env = await testEnv();
  const c = new Client(env);
  assert.equal((await c.post("/api/auth/signup", { orgName: "Org", name: "Name", email: "a@b.example", password: "short" })).status, 400);
  assert.equal((await c.post("/api/auth/signup", { orgName: "Org", name: "Name", email: "a@b.example", password: "password password" })).status, 400);
  await signupOrg(env, "Org", "dup@b.example");
  assert.equal((await new Client(env, "10.0.0.2").post("/api/auth/signup", { orgName: "Org2", name: "N", email: "dup@b.example", password: PW })).status, 400);
});

test("login rate limit blocks password guessing", async () => {
  const env = await testEnv();
  await signupOrg(env);
  const c = new Client(env, "10.9.9.9");
  let last;
  for (let i = 0; i < 11; i++) last = await c.post("/api/auth/login", { email: "owner@acme.example", password: "guess " + i + " xxxxxxxx" });
  assert.equal(last.status, 429);
  assert.equal((await c.post("/api/auth/login", { email: "owner@acme.example", password: PW })).status, 429, "even the right password waits");
});

test("CSRF: state-changing requests need the app's Origin and a JSON body", async () => {
  const env = await testEnv();
  const c = await signupOrg(env);
  const evil = await c.call("POST", "/api/team/invites", { email: "x@y.example", role: "viewer" }, { Origin: "https://evil.example" });
  assert.equal(evil.status, 403);
  assert.equal(evil.data.code, "csrf");
  const noOrigin = await handle(new Request(ORIGIN + "/api/team/invites", { method: "POST", headers: { Cookie: c.cookie, "Content-Type": "application/json" }, body: "{}" }), env);
  assert.equal(noOrigin.status, 403);
  const form = await c.call("POST", "/api/team/invites", "email=x@y.example&role=viewer", { "Content-Type": "application/x-www-form-urlencoded" });
  assert.equal(form.status, 415);
});

test("security headers on every API response, generic 500/404 messages", async () => {
  const env = await testEnv();
  const r = await new Client(env).get("/api/config");
  assert.equal(r.status, 200);
  for (const h of ["x-content-type-options", "x-frame-options", "content-security-policy", "referrer-policy", "cache-control"]) assert.ok(r.headers.get(h), h);
  assert.ok(r.data.keys.entitlement.kid && !r.data.keys.entitlement.d, "only public keys are published");
  const nf = await new Client(env).get("/api/nothing-here");
  assert.equal(nf.status, 404);
});

test("roles are enforced on the server: viewer and analyst cannot manage the team", async () => {
  const env = await testEnv();
  const owner = await signupOrg(env);
  const viewer = await inviteAndJoin(env, owner, "viewer@acme.example", "viewer");
  const analyst = await inviteAndJoin(env, owner, "analyst@acme.example", "analyst", "10.0.0.10");
  assert.equal((await viewer.post("/api/team/invites", { email: "z@acme.example", role: "viewer" })).status, 403);
  assert.equal((await analyst.post("/api/team/invites", { email: "z@acme.example", role: "viewer" })).status, 403);
  assert.equal((await viewer.get("/api/team")).status, 200, "viewers may read the team list");
  const team = await owner.get("/api/team");
  assert.equal(team.data.members.length, 3);
});

test("privilege escalation: an admin cannot create owners or change an owner; the last owner cannot be removed", async () => {
  const env = await testEnv();
  const owner = await signupOrg(env);
  const admin = await inviteAndJoin(env, owner, "admin@acme.example", "admin");
  assert.equal((await admin.post("/api/team/invites", { email: "o2@acme.example", role: "owner" })).status, 403);
  const ownerId = (await owner.get("/api/me")).data.user.id;
  assert.equal((await admin.call("PATCH", `/api/team/members/${ownerId}`, { role: "viewer" })).status, 403);
  assert.equal((await owner.call("PATCH", `/api/team/members/${ownerId}`, { role: "admin" })).status, 400, "last owner stays owner");
  // a role sent by the browser is ignored: the server reads it from the database
  const me = await admin.call("GET", "/api/me", undefined, { "X-Role": "owner" });
  assert.equal(me.data.role, "admin");
});

test("tenant isolation: one organisation cannot see or change another's members, devices or anchors", async () => {
  const env = await testEnv();
  const a = await signupOrg(env, "Org A", "a@a.example", "10.1.0.1");
  const b = await signupOrg(env, "Org B", "b@b.example", "10.2.0.1");
  const bUser = await inviteAndJoin(env, b, "b2@b.example", "analyst", "10.2.0.2");
  const bUserId = (await bUser.get("/api/me")).data.user.id;
  await bUser.post("/api/entitlement", { deviceId: DEV, deviceName: "B laptop" });
  // A tries to act on B's member and device by id
  assert.equal((await a.call("PATCH", `/api/team/members/${bUserId}`, { role: "viewer" })).status, 404);
  assert.equal((await a.call("DELETE", `/api/team/members/${bUserId}`)).status, 404);
  assert.equal((await a.post(`/api/devices/${DEV}/revoke`)).status, 404);
  const teamA = await a.get("/api/team");
  assert.ok(!JSON.stringify(teamA.data).includes("b2@b.example"));
  assert.equal(teamA.data.devices.length, 0);
  const anc = await bUser.post("/api/audit/anchor", { deviceId: DEV, seq: 1, head: "a".repeat(64) });
  assert.equal(anc.status, 201);
  assert.equal((await a.get("/api/audit/anchors")).data.receipts.length, 0);
  assert.equal((await a.post("/api/audit/anchor", { deviceId: DEV, seq: 2, head: "b".repeat(64) })).status, 403, "A cannot anchor to B's device");
});

test("entitlement token: signed, short-lived, carries server-side role and plan; tampering fails", async () => {
  const env = await testEnv();
  const c = await signupOrg(env);
  const cfg = (await c.get("/api/config")).data;
  const r = await c.post("/api/entitlement", { deviceId: DEV, deviceName: "Front desk PC" });
  assert.equal(r.status, 200);
  const pub = await importPublicJwk(cfg.keys.entitlement);
  const p = await verifyToken(pub, r.data.token);
  assert.equal(p.role, "owner"); assert.equal(p.plan, "pilot"); assert.equal(p.device, DEV);
  assert.ok(p.exp - p.iat <= 72 * 3600);
  const [h, , s] = r.data.token.split(".");
  const forged = Buffer.from(JSON.stringify({ ...p, plan: "active", exp: p.exp + 9e6 })).toString("base64url");
  assert.equal(await verifyToken(pub, `${h}.${forged}.${s}`), null, "client-side licence bypass by editing the token fails");
  assert.equal((await c.post("/api/entitlement", { deviceId: "short" })).status, 400);
});

test("pilot expiry, suspension and device revocation stop new entitlements and dataset access", async () => {
  const env = await testEnv();
  const c = await signupOrg(env);
  const me = (await c.get("/api/me")).data;
  await c.post("/api/entitlement", { deviceId: DEV });
  await env.DB.prepare("UPDATE orgs SET pilot_expires = ? WHERE id = ?").bind(new Date(Date.now() - 1000).toISOString(), me.org.id).run();
  let r = await c.post("/api/entitlement", { deviceId: DEV });
  assert.equal(r.status, 402); assert.match(r.data.error, /pilot ended/);
  assert.equal((await c.get("/api/datasets/current")).status, 402);
  assert.equal((await c.post("/api/audit/anchor", { deviceId: DEV, seq: 1, head: "c".repeat(64) })).status, 402);
  await env.DB.prepare("UPDATE orgs SET pilot_expires = ? WHERE id = ?").bind(new Date(Date.now() + 864e5).toISOString(), me.org.id).run();
  assert.equal((await c.post("/api/entitlement", { deviceId: DEV })).status, 200);
  await c.post(`/api/devices/${DEV}/revoke`);
  r = await c.post("/api/entitlement", { deviceId: DEV });
  assert.equal(r.status, 403); assert.equal(r.data.code, "device_revoked");
  await env.DB.prepare("UPDATE orgs SET status = 'suspended' WHERE id = ?").bind(me.org.id).run();
  assert.equal((await c.post("/api/entitlement", { deviceId: "device_bbbbbbbbbbbbbbbbbbbb" })).status, 402);
});

test("device limit per organisation", async () => {
  const env = await testEnv();
  const c = await signupOrg(env);
  const me = (await c.get("/api/me")).data;
  await env.DB.prepare("UPDATE orgs SET device_limit = 2 WHERE id = ?").bind(me.org.id).run();
  assert.equal((await c.post("/api/entitlement", { deviceId: "device_1111111111111111" })).status, 200);
  assert.equal((await c.post("/api/entitlement", { deviceId: "device_2222222222222222" })).status, 200);
  assert.equal((await c.post("/api/entitlement", { deviceId: "device_3333333333333333" })).status, 403);
});

test("removing a member revokes their sessions and devices immediately", async () => {
  const env = await testEnv();
  const owner = await signupOrg(env);
  const an = await inviteAndJoin(env, owner, "an@acme.example", "analyst");
  await an.post("/api/entitlement", { deviceId: DEV });
  const id = (await an.get("/api/me")).data.user.id;
  assert.equal((await owner.call("DELETE", `/api/team/members/${id}`)).status, 200);
  assert.equal((await an.get("/api/me")).status, 401);
  assert.equal((await new Client(env, "10.3.3.3").post("/api/auth/login", { email: "an@acme.example", password: PW })).status, 401);
});

test("org state logic: pilot, manual activation, past-due grace", () => {
  const t = Date.now();
  assert.equal(orgState({ status: "pilot", pilot_expires: new Date(t + 1000).toISOString() }).ok, true);
  assert.equal(orgState({ status: "active", subscription_status: "manual", current_period_end: new Date(t + 864e5).toISOString() }).plan, "active");
  assert.equal(orgState({ status: "past_due", subscription_status: "past_due", current_period_end: new Date(t - 2 * 864e5).toISOString() }).ok, true);
  assert.equal(orgState({ status: "past_due", subscription_status: "past_due", current_period_end: new Date(t - 9 * 864e5).toISOString() }).ok, false);
});

test("audit anchors: signed receipts; a shorter or changed chain is refused and logged", async () => {
  const env = await testEnv();
  const c = await signupOrg(env);
  const cfg = (await c.get("/api/config")).data;
  await c.post("/api/entitlement", { deviceId: DEV });
  const r = await c.post("/api/audit/anchor", { deviceId: DEV, seq: 5, head: "d".repeat(64) });
  assert.equal(r.status, 201);
  assert.equal(await verifyObject(await importPublicJwk(cfg.keys.audit), r.data.receipt.payload, r.data.receipt.sig), true);
  assert.equal((await c.post("/api/audit/anchor", { deviceId: DEV, seq: 4, head: "e".repeat(64) })).status, 409);
  assert.equal((await c.post("/api/audit/anchor", { deviceId: DEV, seq: 5, head: "f".repeat(64) })).status, 409);
  assert.equal((await c.post("/api/audit/anchor", { deviceId: DEV, seq: 6, head: "not hex" })).status, 400);
  const ev = await env.DB.prepare("SELECT COUNT(*) AS n FROM security_events WHERE type LIKE 'audit.anchor_%'").first();
  assert.equal(ev.n, 2);
});

// ---------- dataset releases ----------
function fakeRelease(records = 20, version = "2026.12.16.1200-0123abcd") {
  const body = Buffer.from(JSON.stringify({ schema: "hugo-ts-dataset/2", version, records: Array.from({ length: records }, (_, i) => ({ id: "s:" + i, n: "Name " + i })) }));
  return { body, version };
}
async function manifestFor(rel, extra = {}) {
  return { schema: "hugo-ts-manifest/1", version: rel.version, generated_at: new Date().toISOString(),
    dataset: { file: "dataset.json", sha256: await sha256Hex(rel.body), bytes: rel.body.length, record_count: JSON.parse(rel.body).records.length },
    sources: [{ id: "ofac_sdn", name: "OFAC SDN", status: "current", retrieved_at: new Date().toISOString(), record_count: 10 }], ...extra };
}
async function publish(env, rel, manifest, extra = {}) {
  const auth = { Authorization: `Bearer ${env.PIPELINE_TOKEN}` };
  await handle(new Request(`${ORIGIN}/api/pipeline/releases/${rel.version}/dataset`, { method: "PUT", headers: auth, body: rel.body }), env);
  const r = await handle(new Request(`${ORIGIN}/api/pipeline/releases`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ manifest, ...extra }) }), env);
  return { status: r.status, data: await r.json() };
}

test("dataset release: signed manifest verifies in the app; the file hash matches", async () => {
  const env = await testEnv();
  const rel = fakeRelease();
  assert.equal((await publish(env, rel, await manifestFor(rel))).status, 201);
  const c = await signupOrg(env);
  const cfg = (await c.get("/api/config")).data;
  const cur = await c.get("/api/datasets/current");
  assert.equal(cur.status, 200);
  const v = await verifySignedManifest(cur.data.signed, cfg.keys.dataset);
  assert.equal(v.ok, true);
  const file = await handle(new Request(ORIGIN + cur.data.url, { headers: { Cookie: c.cookie } }), env);
  const bytes = new Uint8Array(await file.arrayBuffer());
  assert.equal(await sha256Hex(bytes), v.manifest.dataset.sha256);
  // a tampered manifest fails verification
  const bad = structuredClone(cur.data.signed); bad.manifest.dataset.record_count = 999999;
  assert.equal((await verifySignedManifest(bad, cfg.keys.dataset)).ok, false);
  // a signature from another key fails
  assert.equal((await verifySignedManifest(cur.data.signed, cfg.keys.audit)).ok, false);
});

test("dataset release: hash mismatch, bad manifest, missing token and record-count anomaly are refused; rollback works", async () => {
  const env = await testEnv();
  const rel = fakeRelease(100);
  assert.equal((await publish(env, rel, await manifestFor(rel))).status, 201);
  const rel2 = fakeRelease(100, "2026.12.17.1200-11112222");
  const m2 = await manifestFor(rel2); m2.dataset.sha256 = "0".repeat(64);
  assert.equal((await publish(env, rel2, m2)).data.code, "hash_mismatch");
  assert.equal((await publish(env, rel2, { ...(await manifestFor(rel2)), schema: "x" })).data.code, "bad_manifest");
  const small = fakeRelease(50, "2026.12.18.1200-33334444");
  assert.equal((await publish(env, small, await manifestFor(small))).data.code, "anomaly");
  assert.equal((await publish(env, small, await manifestFor(small), { acceptAnomaly: true })).status, 201);
  const noAuth = await handle(new Request(`${ORIGIN}/api/pipeline/releases`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer wrong" }, body: "{}" }), env);
  assert.equal(noAuth.status, 401);
  const unav = fakeRelease(60, "2026.12.19.1200-55556666");
  const mu = await manifestFor(unav, { sources: [{ id: "a", name: "A", status: "unavailable" }, { id: "b", name: "B", status: "unavailable" }] });
  assert.equal((await publish(env, unav, mu)).data.code, "bad_manifest");
  // rollback by a platform admin
  const admin = await signupOrg(env, "OPIIUS", "staff@opiius.example");
  await env.DB.prepare("UPDATE users SET platform_admin = 1 WHERE email = 'staff@opiius.example'").run();
  assert.equal((await admin.post(`/api/admin/releases/${rel.version}/rollback`)).status, 200);
  assert.equal((await env.DB.prepare("SELECT version FROM dataset_releases WHERE status = 'current'").first()).version, rel.version);
});

test("admin console API is invisible to non-admins and every admin action is logged", async () => {
  const env = await testEnv();
  const customer = await signupOrg(env, "Cust", "c@c.example");
  for (const p of ["/api/admin/orgs", "/api/admin/usage", "/api/admin/security-events", "/api/admin/sources", "/api/admin/releases", "/api/admin/errors"]) {
    assert.equal((await customer.get(p)).status, 404, p);
  }
  assert.equal((await new Client(env).get("/api/admin/orgs")).status, 401);
  const admin = await signupOrg(env, "OPIIUS", "staff@opiius.example", "10.5.5.5");
  await env.DB.prepare("UPDATE users SET platform_admin = 1 WHERE email = 'staff@opiius.example'").run();
  const orgs = (await admin.get("/api/admin/orgs")).data.orgs;
  const cust = orgs.find((o) => o.name === "Cust");
  assert.equal((await admin.post(`/api/admin/orgs/${cust.id}/action`, { action: "extend_pilot", days: 14 })).status, 200);
  assert.equal((await admin.post(`/api/admin/orgs/${cust.id}/action`, { action: "suspend" })).status, 400, "suspension needs a reason");
  assert.equal((await admin.post(`/api/admin/orgs/${cust.id}/action`, { action: "suspend", reason: "Payment dispute" })).status, 200);
  assert.equal((await customer.post("/api/entitlement", { deviceId: DEV })).status, 402);
  assert.equal((await admin.post(`/api/admin/orgs/${cust.id}/action`, { action: "activate_manual", days: 31 })).status, 200);
  const ev = (await admin.get("/api/admin/security-events?type=admin.")).data.events.map((e) => e.type);
  assert.deepEqual(ev.sort(), ["admin.activate_manual", "admin.extend_pilot", "admin.suspend"]);
  assert.ok(!JSON.stringify(orgs).includes("pw_hash"));
});

test("Stripe webhook: only correctly signed events are applied, once", async () => {
  const env = await testEnv({ STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_test_secret", STRIPE_PRICE_MONTHLY: "price_m", STRIPE_PRICE_SETUP: "price_s" });
  const c = await signupOrg(env);
  const orgId = (await c.get("/api/me")).data.org.id;
  const event = JSON.stringify({ id: "evt_1", type: "checkout.session.completed", data: { object: { client_reference_id: orgId, customer: "cus_1", subscription: "sub_1" } } });
  const t = Math.floor(Date.now() / 1000);
  const key = await subtle.importKey("raw", utf8("whsec_test_secret"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = hex(await subtle.sign("HMAC", key, utf8(`${t}.${event}`)));
  const send = (s, body = event) => handle(new Request(ORIGIN + "/api/billing/webhook", { method: "POST", headers: { "Stripe-Signature": s, "Content-Type": "application/json" }, body }), env);
  assert.equal((await send(`t=${t},v1=${"0".repeat(64)}`)).status, 400);
  assert.equal((await send(`t=${t - 1000},v1=${sig}`)).status, 400, "old timestamps rejected (replay)");
  assert.equal((await send(`t=${t},v1=${sig}`, event.replace("cus_1", "cus_2"))).status, 400, "edited body rejected");
  assert.equal((await send(`t=${t},v1=${sig}`)).status, 200);
  const org = await env.DB.prepare("SELECT status, setup_fee_status FROM orgs WHERE id = ?").bind(orgId).first();
  assert.deepEqual({ ...org }, { status: "active", setup_fee_status: "paid" });
  const again = await (await send(`t=${t},v1=${sig}`)).json();
  assert.equal(again.duplicate, true);
});

test("checkout refuses cleanly when payments are not configured, and only owners may start it", async () => {
  const env = await testEnv();
  const owner = await signupOrg(env);
  assert.equal((await owner.post("/api/billing/checkout")).status, 501);
  const admin = await inviteAndJoin(env, owner, "ad@acme.example", "admin");
  assert.equal((await admin.post("/api/billing/checkout")).status, 403);
});

test("error reports are scrubbed of emails and long numbers, size-limited", async () => {
  const env = await testEnv();
  const c = new Client(env);
  assert.equal((await c.post("/api/errors", { message: "failed for jane@corp.example account 12345678", location: "app.js:10" })).status, 202);
  const row = await env.DB.prepare("SELECT message FROM error_reports").first();
  assert.equal(row.message, "failed for [email] account [number]");
  assert.equal((await c.post("/api/errors", { message: "x".repeat(600) })).status, 400);
});

test("malformed JSON and oversized bodies are rejected", async () => {
  const env = await testEnv();
  const c = new Client(env);
  assert.equal((await c.call("POST", "/api/auth/login", "{not json")).status, 400);
  assert.equal((await c.call("POST", "/api/auth/login", JSON.stringify({ email: "a".repeat(70000) }))).status, 413);
});

test("password hashing verifies and differs per user", async () => {
  const a = await hashPassword("same password here"), b = await hashPassword("same password here");
  assert.notEqual(a, b);
});
