// Stripe billing, prepared for TEST MODE first. Nothing here charges anyone unless the operator configures
// STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_MONTHLY and STRIPE_PRICE_SETUP as Cloudflare secrets.
import { subtle, utf8, hex, safeEqual } from "../../web/shared/cryptoutil.js";
import { HttpError, now } from "./http.js";

export const billingConfigured = (env) => !!(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET && env.STRIPE_PRICE_MONTHLY && env.STRIPE_PRICE_SETUP);

/** Verify a Stripe-Signature header (t=timestamp, v1=HMAC-SHA256 of "t.payload"), with a 5-minute tolerance. */
export async function verifyStripeSignature(rawBody, header, secret, toleranceSec = 300, nowSec = Math.floor(Date.now() / 1000)) {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=").map((s) => s.trim())).filter((p) => p.length === 2 && p[0] === "t"));
  const t = Number(parts.t);
  const sigs = header.split(",").map((p) => p.trim()).filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  if (!Number.isFinite(t) || !sigs.length || Math.abs(nowSec - t) > toleranceSec) return false;
  const key = await subtle.importKey("raw", utf8(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = hex(await subtle.sign("HMAC", key, utf8(`${t}.${rawBody}`)));
  return sigs.some((s) => safeEqual(s, expected));
}

export async function createCheckout(env, org, userEmail) {
  if (!billingConfigured(env)) throw new HttpError(501, "Online payment is not set up yet. Contact OPIIUS to activate your subscription.", "billing_off");
  const form = new URLSearchParams({
    mode: "subscription",
    client_reference_id: org.id,
    customer_email: userEmail,
    "line_items[0][price]": env.STRIPE_PRICE_MONTHLY, "line_items[0][quantity]": "1",
    "line_items[1][price]": env.STRIPE_PRICE_SETUP, "line_items[1][quantity]": "1",
    success_url: `${String(env.APP_ORIGIN).split(",")[0]}/#/settings?billing=success`,
    cancel_url: `${String(env.APP_ORIGIN).split(",")[0]}/#/settings?billing=cancelled`,
  });
  const r = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST", headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, "Content-Type": "application/x-www-form-urlencoded" }, body: form,
  });
  const data = await r.json();
  if (!r.ok) { console.error("stripe checkout failed", data?.error?.type); throw new HttpError(502, "The payment page could not be opened. Try again later.", "billing_error"); }
  return { url: data.url };
}

const SUB_STATUS = { active: "active", trialing: "active", past_due: "past_due", unpaid: "past_due", canceled: "cancelled", incomplete_expired: "cancelled" };

/** Apply one verified Stripe event to the database. Idempotent: an event id is processed once. */
export async function handleStripeEvent(env, event) {
  const seen = await env.DB.prepare("SELECT id FROM billing_events WHERE id = ?").bind(event.id).first();
  if (seen) return { duplicate: true };
  const o = event.data?.object || {};
  let orgId = null;
  if (event.type === "checkout.session.completed") {
    orgId = o.client_reference_id;
    if (orgId) await env.DB.prepare("UPDATE orgs SET stripe_customer_id = ?, stripe_subscription_id = ?, setup_fee_status = 'paid', status = 'active', subscription_status = 'active' WHERE id = ?")
      .bind(o.customer || null, o.subscription || null, orgId).run();
  } else if (event.type.startsWith("customer.subscription.")) {
    const org = await env.DB.prepare("SELECT id FROM orgs WHERE stripe_subscription_id = ? OR stripe_customer_id = ?").bind(o.id || "", o.customer || "").first();
    orgId = org?.id || null;
    if (orgId) {
      const st = event.type === "customer.subscription.deleted" ? "cancelled" : SUB_STATUS[o.status] || "past_due";
      const end = o.current_period_end ? new Date(o.current_period_end * 1000).toISOString() : null;
      await env.DB.prepare("UPDATE orgs SET subscription_status = ?, status = ?, current_period_end = COALESCE(?, current_period_end), stripe_subscription_id = ? WHERE id = ?")
        .bind(st, st === "active" ? "active" : st === "past_due" ? "past_due" : "cancelled", end, o.id, orgId).run();
    }
  } else if (event.type === "invoice.payment_failed") {
    const org = await env.DB.prepare("SELECT id FROM orgs WHERE stripe_customer_id = ?").bind(o.customer || "").first();
    orgId = org?.id || null;
    if (orgId) await env.DB.prepare("UPDATE orgs SET subscription_status = 'past_due', status = 'past_due' WHERE id = ?").bind(orgId).run();
  }
  await env.DB.prepare("INSERT INTO billing_events(id, type, org_id, received_at) VALUES(?,?,?,?)").bind(event.id, event.type, orgId, now()).run();
  return { orgId };
}
