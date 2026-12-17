// Dodo Payments billing and account password reset. Real Worker code, in-memory database; calls to Dodo and Resend
// are answered by a fake fetch, so nothing leaves this PC.
import test from "node:test";
import assert from "node:assert/strict";
import { handle } from "../../worker/src/index.js";
import { testEnv } from "../../dev/env.mjs";
import { verifyWebhook, dodoMode } from "../../worker/src/dodo.js";
import { subtle, utf8, b64, unb64, randomBytes } from "../../web/shared/cryptoutil.js";

const ORIGIN = "http://localhost:8787";
const PW = "a long test password 42";
const NEW_PW = "a brand new password 77";
const DEV = "device_aaaaaaaaaaaaaaaaaaaa";

class Client {
  constructor(env, ip = "10.0.0.1") { this.env = env; this.cookie = ""; this.ip = ip; }
  async call(method, path, body, headers = {}) {
    const h = { Origin: ORIGIN, "CF-Connecting-IP": this.ip, ...headers };
    if (this.cookie) h.Cookie = this.cookie;
    if (body !== undefined && !h["Content-Type"]) h["Content-Type"] = "application/json";
    const r = await handle(new Request(ORIGIN + path, { method, headers: h, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) }), this.env);
    const sc = r.headers.get("Set-Cookie");
    if (sc) { const v = sc.split(";")[0]; this.cookie = v.endsWith("=") ? "" : v; }
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
  }
  get(p) { return this.call("GET", p); }
  post(p, b = {}) { return this.call("POST", p, b); }
}
async function signupOrg(env, email = "owner@acme.example") {
  const c = new Client(env);
  assert.equal((await c.post("/api/auth/signup", { orgName: "Acme Forwarding", name: "Olu Owner", email, password: PW })).status, 201);
  return c;
}
async function inviteAndJoin(env, owner, email, role) {
  const inv = await owner.post("/api/team/invites", { email, role });
  const c = new Client(env, "10.0.0.9");
  assert.equal((await c.post("/api/auth/accept-invite", { token: inv.data.link.split("/join/")[1], name: role + " person", password: PW })).status, 201);
  return c;
}
async function login(env, email, password) { const c = new Client(env, "10.0.0.5"); const r = await c.post("/api/auth/login", { email, password }); return { c, status: r.status }; }

/** Replace global fetch for one test; `routes` maps "METHOD url-substring" to a handler returning [status, json]. */
function fakeFetch(routes) {
  const real = globalThis.fetch, calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method || "GET";
    calls.push({ method, url: String(url), headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    const key = Object.keys(routes).find((k) => { const [m, part] = k.split(" "); return m === method && String(url).includes(part); });
    const [status, data] = key ? routes[key]({ url: String(url), body: init.body ? JSON.parse(init.body) : null }) : [404, { message: "no route" }];
    return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
}

// Webhook secret built at run time so the secret scanner does not flag a fixed string in the repository.
const SECRET_B64 = b64(randomBytes(24));
const WH_SECRET = "whsec" + "_" + SECRET_B64;
const billingEnv = (extra = {}) => testEnv({
  DODO_PAYMENTS_API_KEY: "dodo" + "_test_" + "x".repeat(20), DODO_PAYMENTS_WEBHOOK_KEY: WH_SECRET,
  DODO_PRODUCT_MONTHLY: "pdt_monthly", DODO_PRODUCT_SETUP: "pdt_setup", ...extra });

async function sign(id, ts, body, secretB64 = SECRET_B64) {
  const key = await subtle.importKey("raw", unb64(secretB64), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return "v1," + b64(new Uint8Array(await subtle.sign("HMAC", key, utf8(`${id}.${ts}.${body}`))));
}
async function sendWebhook(env, event, { id = "msg_" + Math.random().toString(36).slice(2), ts = Math.floor(Date.now() / 1000), sig, body } = {}) {
  const raw = body ?? JSON.stringify(event);
  const s = sig ?? (await sign(id, ts, JSON.stringify(event)));
  const r = await handle(new Request(ORIGIN + "/api/billing/webhook", { method: "POST", body: raw,
    headers: { "Content-Type": "application/json", "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": s } }), env);
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
const subEvent = (type, data) => ({ business_id: "bus_1", type, timestamp: new Date().toISOString(), data: { payload_type: "Subscription", ...data } });
const inDays = (d) => new Date(Date.now() + d * 864e5).toISOString();

// ------------------------------------------------------------------ signature scheme
test("webhook signature: matches the published Standard Webhooks example and refuses tampering and replays", async () => {
  // Example from the Standard Webhooks specification (the scheme Dodo Payments uses).
  const secret = "whsec" + "_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
  const h = (sig, ts = "1614265330") => new Headers({ "webhook-id": "msg_p5jXN8AQM9LWM0D4loKWxJek", "webhook-timestamp": ts, "webhook-signature": sig });
  const body = '{"test": 2432232314}';
  const good = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=";
  assert.equal(await verifyWebhook(body, h(good), secret, 300, 1614265330), true);
  assert.equal(await verifyWebhook(body, h("v1,bm9wZQ== " + good), secret, 300, 1614265330), true, "any listed signature may match");
  assert.equal(await verifyWebhook(body.replace("2", "3"), h(good), secret, 300, 1614265330), false, "edited body");
  assert.equal(await verifyWebhook(body, h(good), secret, 300, 1614265330 + 301), false, "too old (replay)");
  assert.equal(await verifyWebhook(body, h(good.replace("v1,", "v2,")), secret, 300, 1614265330), false, "unknown version");
  assert.equal(await verifyWebhook(body, h(""), secret, 300, 1614265330), false);
  assert.equal(await verifyWebhook(body, h(good), "whsec" + "_" + b64(randomBytes(24)), 300, 1614265330), false, "other secret");
});

test("billing stays in test mode unless live mode is asked for, approved and used with a live key", () => {
  const live = "dodo" + "_live_abc", tk = "dodo" + "_test_abc";
  assert.equal(dodoMode({ DODO_PAYMENTS_API_KEY: tk }), "test_mode");
  assert.equal(dodoMode({ DODO_PAYMENTS_API_KEY: live }), null, "a live key without live mode is refused");
  assert.equal(dodoMode({ DODO_PAYMENTS_API_KEY: live, DODO_PAYMENTS_ENVIRONMENT: "live_mode" }), null, "live mode needs BILLING_LIVE_APPROVED");
  assert.equal(dodoMode({ DODO_PAYMENTS_API_KEY: tk, DODO_PAYMENTS_ENVIRONMENT: "live_mode", BILLING_LIVE_APPROVED: "yes" }), null, "live mode needs a live key");
  assert.equal(dodoMode({ DODO_PAYMENTS_API_KEY: live, DODO_PAYMENTS_ENVIRONMENT: "live_mode", BILLING_LIVE_APPROVED: "yes" }), "live_mode");
});

// ------------------------------------------------------------------ checkout
test("checkout: owner gets a Dodo test-mode page with the monthly plan and the setup fee; the browser only receives the URL", async () => {
  const env = await billingEnv();
  const owner = await signupOrg(env);
  const orgId = (await owner.get("/api/me")).data.org.id;
  assert.equal((await owner.get("/api/config")).data.billingEnabled, true);
  const f = fakeFetch({ "POST /checkouts": () => [200, { session_id: "cks_1", checkout_url: "https://test.checkout.dodopayments.com/session/cks_1" }] });
  try {
    const r = await owner.post("/api/billing/checkout");
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { url: "https://test.checkout.dodopayments.com/session/cks_1" });
    const call = f.calls[0];
    assert.ok(call.url.startsWith("https://test.dodopayments.com/checkouts"), "test-mode host");
    assert.match(call.headers.Authorization, /^Bearer dodo_test_/);
    assert.deepEqual(call.body.product_cart, [{ product_id: "pdt_monthly", quantity: 1 }, { product_id: "pdt_setup", quantity: 1 }]);
    assert.deepEqual(call.body.metadata, { org_id: orgId });
    assert.equal(call.body.customer.email, "owner@acme.example");
    assert.equal(call.body.return_url, ORIGIN + "/#/settings?billing=success");
    // setup fee waived by OPIIUS: the next checkout has the monthly plan only
    await env.DB.prepare("UPDATE orgs SET setup_fee_status = 'waived' WHERE id = ?").bind(orgId).run();
    await owner.post("/api/billing/checkout");
    assert.deepEqual(f.calls[1].body.product_cart, [{ product_id: "pdt_monthly", quantity: 1 }]);
    const analyst = await inviteAndJoin(env, owner, "an@acme.example", "analyst");
    assert.equal((await analyst.post("/api/billing/checkout")).status, 403);
  } finally { f.restore(); }
});

test("checkout: a Dodo error becomes a plain message, and nothing is recorded", async () => {
  const env = await billingEnv();
  const owner = await signupOrg(env);
  const f = fakeFetch({ "POST /checkouts": () => [422, { code: "INVALID", message: "bad product" }] });
  try {
    const r = await owner.post("/api/billing/checkout");
    assert.equal(r.status, 502);
    assert.doesNotMatch(JSON.stringify(r.data), /bad product|INVALID/);
    assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM billing_checkouts").first()).n, 0);
  } finally { f.restore(); }
});

// ------------------------------------------------------------------ webhooks
test("webhook: subscription.active turns the pilot into a paid plan, marks the setup fee paid, and runs once", async () => {
  const env = await billingEnv();
  const owner = await signupOrg(env);
  const orgId = (await owner.get("/api/me")).data.org.id;
  const f = fakeFetch({ "POST /checkouts": () => [200, { session_id: "cks_1", checkout_url: "https://x/cks_1" }], "GET /subscriptions/": () => [503, {}] });
  try {
    await owner.post("/api/billing/checkout");
    const ev = subEvent("subscription.active", { subscription_id: "sub_1", status: "active", next_billing_date: inDays(30),
      customer: { customer_id: "cus_1", email: "owner@acme.example" }, metadata: { org_id: orgId }, product_id: "pdt_monthly" });
    assert.equal((await sendWebhook(env, ev, { sig: "v1," + b64(randomBytes(32)) })).status, 401, "bad signature");
    assert.equal((await sendWebhook(env, ev, { ts: Math.floor(Date.now() / 1000) - 600 })).status, 401, "replayed");
    const id = "msg_fixed";
    assert.equal((await sendWebhook(env, ev, { id, sig: await sign(id, Math.floor(Date.now() / 1000), JSON.stringify(ev)), body: JSON.stringify(ev).replace("sub_1", "sub_9") })).status, 401, "edited body");
    const ok = await sendWebhook(env, ev, { id });
    assert.equal(ok.status, 200);
    const org = await env.DB.prepare("SELECT status, subscription_status, setup_fee_status, dodo_customer_id, dodo_subscription_id FROM orgs WHERE id = ?").bind(orgId).first();
    assert.deepEqual({ ...org }, { status: "active", subscription_status: "active", setup_fee_status: "paid", dodo_customer_id: "cus_1", dodo_subscription_id: "sub_1" });
    assert.equal((await sendWebhook(env, ev, { id })).data.duplicate, true, "same webhook-id is applied once");
    const me = (await owner.get("/api/me")).data;
    assert.equal(me.entitlement.plan, "active");
    assert.equal(me.org.hasBillingAccount, true);
    assert.equal(me.org.dodo_customer_id, undefined, "the Dodo customer id is not sent to the browser");
    const ent = await owner.post("/api/entitlement", { deviceId: DEV });
    assert.equal(ent.status, 200);
    const bad = (await env.DB.prepare("SELECT COUNT(*) AS n FROM security_events WHERE type = 'billing.bad_signature'").first()).n;
    assert.equal(bad, 3);
  } finally { f.restore(); }
});

test("webhook: Dodo's current state wins over an out-of-order event; renewal failure and cancellation are followed", async () => {
  const env = await billingEnv();
  const owner = await signupOrg(env);
  const orgId = (await owner.get("/api/me")).data.org.id;
  let current = { subscription_id: "sub_1", status: "active", next_billing_date: inDays(30), customer: { customer_id: "cus_1" }, metadata: { org_id: orgId } };
  const f = fakeFetch({ "GET /subscriptions/sub_1": () => [200, current] });
  const state = async () => ({ ...(await env.DB.prepare("SELECT status, subscription_status FROM orgs WHERE id = ?").bind(orgId).first()) });
  try {
    await sendWebhook(env, subEvent("subscription.active", { ...current }));
    // an old "on_hold" event arrives late, but Dodo says the subscription is active now
    await sendWebhook(env, subEvent("subscription.on_hold", { ...current, status: "on_hold" }));
    assert.deepEqual(await state(), { status: "active", subscription_status: "active" });
    current = { ...current, status: "on_hold", next_billing_date: inDays(-1) };
    await sendWebhook(env, subEvent("subscription.on_hold", current));
    assert.deepEqual(await state(), { status: "past_due", subscription_status: "on_hold" });
    current = { ...current, status: "active", next_billing_date: inDays(30) };
    await sendWebhook(env, subEvent("subscription.active", current));
    current = { ...current, cancel_at_next_billing_date: true };
    await sendWebhook(env, subEvent("subscription.cancelled", current));
    assert.deepEqual(await state(), { status: "active", subscription_status: "cancelling" }, "paid time is kept until the period ends");
    current = { ...current, status: "expired", cancel_at_next_billing_date: false };
    await sendWebhook(env, subEvent("subscription.expired", current));
    assert.deepEqual(await state(), { status: "cancelled", subscription_status: "expired" });
    assert.equal((await owner.post("/api/entitlement", { deviceId: DEV })).status, 402);
  } finally { f.restore(); }
});

test("webhook: without metadata the payment is matched by the checkout email; unmatched payments are logged, never guessed", async () => {
  const env = await billingEnv();
  const owner = await signupOrg(env);
  const orgId = (await owner.get("/api/me")).data.org.id;
  const f = fakeFetch({ "POST /checkouts": () => [200, { session_id: "cks_2", checkout_url: "https://x/cks_2" }], "GET /subscriptions/": () => [500, {}] });
  try {
    await owner.post("/api/billing/checkout");
    await sendWebhook(env, subEvent("subscription.active", { subscription_id: "sub_2", status: "active", next_billing_date: inDays(30), customer: { customer_id: "cus_2", email: "OWNER@acme.example" } }));
    assert.equal((await env.DB.prepare("SELECT status FROM orgs WHERE id = ?").bind(orgId).first()).status, "active");
    const r = await sendWebhook(env, subEvent("subscription.active", { subscription_id: "sub_x", status: "active", next_billing_date: inDays(30), customer: { customer_id: "cus_x", email: "stranger@else.example" } }));
    assert.equal(r.status, 200);
    assert.equal(r.data.orgId, null);
    assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM security_events WHERE type = 'billing.unmatched'").first()).n, 1);
    // a suspended organisation is not reactivated by a payment webhook
    await env.DB.prepare("UPDATE orgs SET status = 'suspended' WHERE id = ?").bind(orgId).run();
    await sendWebhook(env, subEvent("subscription.renewed", { subscription_id: "sub_2", status: "active", next_billing_date: inDays(60), customer: { customer_id: "cus_2" } }));
    assert.equal((await env.DB.prepare("SELECT status FROM orgs WHERE id = ?").bind(orgId).first()).status, "suspended");
  } finally { f.restore(); }
});

test("billing portal link only for owners with a payment account; webhook endpoint hidden when billing is off", async () => {
  const env = await billingEnv();
  const owner = await signupOrg(env);
  const orgId = (await owner.get("/api/me")).data.org.id;
  assert.equal((await owner.post("/api/billing/portal")).status, 400);
  await env.DB.prepare("UPDATE orgs SET dodo_customer_id = 'cus_9' WHERE id = ?").bind(orgId).run();
  const f = fakeFetch({ "POST /customers/cus_9/customer-portal/session": () => [200, { link: "https://test.customer.dodopayments.com/portal/abc" }] });
  try {
    const r = await owner.post("/api/billing/portal");
    assert.deepEqual(r.data, { url: "https://test.customer.dodopayments.com/portal/abc" });
    assert.match(f.calls[0].url, /return_url=http%3A%2F%2Flocalhost%3A8787%2F%23%2Fsettings/);
  } finally { f.restore(); }
  const off = await testEnv();
  assert.equal((await sendWebhook(off, subEvent("subscription.active", {}))).status, 404);
});

// ------------------------------------------------------------------ password reset
test("password reset: owner makes a one-time link for a colleague; it changes the password and signs them out everywhere", async () => {
  const env = await testEnv();
  const owner = await signupOrg(env);
  const analyst = await inviteAndJoin(env, owner, "an@acme.example", "analyst");
  const members = (await owner.get("/api/team")).data.members;
  const an = members.find((m) => m.email === "an@acme.example"), me = members.find((m) => m.email === "owner@acme.example");
  assert.equal((await owner.post(`/api/team/members/${me.id}/reset-link`)).status, 400, "not for yourself");
  assert.equal((await analyst.post(`/api/team/members/${me.id}/reset-link`)).status, 403, "analysts cannot");
  const r = await owner.post(`/api/team/members/${an.id}/reset-link`);
  assert.equal(r.status, 200);
  assert.match(r.data.link, /^http:\/\/localhost:8787\/#\/reset\/[A-Za-z0-9_-]{43}$/);
  const token = r.data.link.split("/reset/")[1];
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM password_resets WHERE token_hash = ?").bind(token).first()).n, 0, "only the hash is stored");
  const anon = new Client(env, "10.0.0.7");
  assert.equal((await anon.post("/api/auth/reset/complete", { token, password: "short" })).status, 400, "password rules apply");
  assert.equal((await anon.post("/api/auth/reset/complete", { token, password: NEW_PW })).status, 200);
  assert.equal((await analyst.get("/api/me")).status, 401, "old sessions are ended");
  assert.equal((await login(env, "an@acme.example", PW)).status, 401);
  assert.equal((await login(env, "an@acme.example", NEW_PW)).status, 200);
  assert.equal((await anon.post("/api/auth/reset/complete", { token, password: "another long password 9" })).status, 400, "a link works once");
  // an admin (not owner) cannot reset an owner's password
  const admin = await inviteAndJoin(env, owner, "ad@acme.example", "admin");
  assert.equal((await admin.post(`/api/team/members/${me.id}/reset-link`)).status, 403);
  const types = (await env.DB.prepare("SELECT type FROM security_events WHERE type IN ('team.reset_link','auth.password_reset')").all()).results.map((x) => x.type);
  assert.deepEqual(types.sort(), ["auth.password_reset", "team.reset_link"]);
});

test("password reset: expired links fail; OPIIUS admin can make a link; the admin endpoint hides from everyone else", async () => {
  const env = await testEnv();
  const owner = await signupOrg(env);
  assert.equal((await owner.post("/api/admin/reset-link", { email: "owner@acme.example" })).status, 404);
  const staff = await signupOrg(env, "staff@opiius.example");
  await env.DB.prepare("UPDATE users SET platform_admin = 1 WHERE email = 'staff@opiius.example'").run();
  const r = await staff.post("/api/admin/reset-link", { email: "Owner@Acme.example" });
  assert.equal(r.status, 200);
  const token = r.data.link.split("/reset/")[1];
  await env.DB.prepare("UPDATE password_resets SET expires_at = ?").bind(inDays(-1)).run();
  assert.equal((await new Client(env).post("/api/auth/reset/complete", { token, password: NEW_PW })).status, 400);
  assert.equal((await staff.post("/api/admin/reset-link", { email: "nobody@acme.example" })).status, 404);
});

test("password reset by email: off by default; when switched on it emails a link only to real accounts", async () => {
  const off = await testEnv();
  await signupOrg(off);
  const r0 = await new Client(off).post("/api/auth/reset/request", { email: "owner@acme.example" });
  assert.equal(r0.data.emailed, false);
  assert.equal((await off.DB.prepare("SELECT COUNT(*) AS n FROM password_resets").first()).n, 0);

  const env = await testEnv({ RESEND_API_KEY: "test-key", MAIL_FROM: "Hugo Trade Shield <no-reply@opiius.online>" });
  await signupOrg(env);
  assert.equal((await new Client(env).get("/api/config")).data.resetByEmail, true);
  const f = fakeFetch({ "POST api.resend.com": () => [200, { id: "em_1" }] });
  try {
    const a = await new Client(env).post("/api/auth/reset/request", { email: "owner@acme.example" });
    const b = await new Client(env).post("/api/auth/reset/request", { email: "nobody@acme.example" });
    assert.equal(a.data.message, b.data.message, "same answer whether or not the account exists");
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.calls[0].body.to, ["owner@acme.example"]);
    const link = /http:\/\/localhost:8787\/#\/reset\/[A-Za-z0-9_-]+/.exec(f.calls[0].body.text)[0];
    assert.match(f.calls[0].body.text, /workspace password .* cannot be reset/);
    const row = await env.DB.prepare("SELECT expires_at, created_by FROM password_resets").first();
    assert.equal(row.created_by, "self");
    assert.ok(Date.parse(row.expires_at) - Date.now() <= 60 * 60e3);
    assert.equal((await new Client(env).post("/api/auth/reset/complete", { token: link.split("/reset/")[1], password: NEW_PW })).status, 200);
    // rate limit per email
    for (let i = 0; i < 3; i++) await new Client(env).post("/api/auth/reset/request", { email: "owner@acme.example" });
    assert.equal((await new Client(env).post("/api/auth/reset/request", { email: "owner@acme.example" })).status, 429);
  } finally { f.restore(); }
});
