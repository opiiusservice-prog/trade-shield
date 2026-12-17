// Billing through Dodo Payments (Merchant of Record: Dodo is the legal seller and handles sales tax and chargebacks).
// Nothing here charges anyone unless the operator loads these Cloudflare secrets:
//   DODO_PAYMENTS_API_KEY       dodo_test_… (test mode) or dodo_live_… (live mode)
//   DODO_PAYMENTS_WEBHOOK_KEY   whsec_… signing secret of the webhook endpoint (one per mode)
//   DODO_PRODUCT_MONTHLY        pdt_… recurring product, US$120 / month
//   DODO_PRODUCT_SETUP          pdt_… one-time product, US$6 setup fee
// and, only for live mode: DODO_PAYMENTS_ENVIRONMENT = "live_mode" AND BILLING_LIVE_APPROVED = "yes".
// Access is granted only from a verified webhook (or a server-side read of the subscription), never from the return URL.
import { subtle, utf8, unb64 } from "../../web/shared/cryptoutil.js";
import { HttpError, now, securityEvent } from "./http.js";

const HOSTS = { test_mode: "https://test.dodopayments.com", live_mode: "https://live.dodopayments.com" };

/** Test mode unless live mode is asked for AND approved AND the key is a live key. A missing variable never selects live mode. */
export function dodoMode(env) {
  const wantLive = env.DODO_PAYMENTS_ENVIRONMENT === "live_mode";
  if (!wantLive) return String(env.DODO_PAYMENTS_API_KEY || "").startsWith("dodo_live_") ? null : "test_mode";   // live key in test mode: refuse
  return env.BILLING_LIVE_APPROVED === "yes" && String(env.DODO_PAYMENTS_API_KEY || "").startsWith("dodo_live_") ? "live_mode" : null;
}

export const billingConfigured = (env) =>
  !!(env.DODO_PAYMENTS_API_KEY && env.DODO_PAYMENTS_WEBHOOK_KEY && env.DODO_PRODUCT_MONTHLY && env.DODO_PRODUCT_SETUP && dodoMode(env));

async function dodo(env, method, pathName, body) {
  const r = await fetch(HOSTS[dodoMode(env)] + pathName, {
    method, headers: { Authorization: `Bearer ${env.DODO_PAYMENTS_API_KEY}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { console.error("dodo api", method, pathName, r.status, data?.code || data?.message || ""); throw new HttpError(502, "The payment page could not be opened. Try again later.", "billing_error"); }
  return data;
}

const origin = (env) => String(env.APP_ORIGIN).split(",")[0].trim();

/** Open a Dodo checkout page for this organisation. The browser only ever receives the URL. */
export async function createCheckout(env, org, user) {
  if (!billingConfigured(env)) throw new HttpError(501, "Online payment is not set up yet. Contact OPIIUS to activate your subscription.", "billing_off");
  if (org.status === "active" && org.dodo_subscription_id) throw new HttpError(409, "This organisation already has a subscription. Use “Manage billing”.", "already_subscribed");
  const withSetup = !["paid", "waived"].includes(org.setup_fee_status);
  const cart = [{ product_id: env.DODO_PRODUCT_MONTHLY, quantity: 1 }];
  if (withSetup) cart.push({ product_id: env.DODO_PRODUCT_SETUP, quantity: 1 });   // Dodo allows one subscription + one-time products in one cart
  const s = await dodo(env, "POST", "/checkouts", {
    product_cart: cart,
    customer: org.dodo_customer_id ? { customer_id: org.dodo_customer_id } : { email: user.email, name: user.name },
    customer_business_name: org.name,
    metadata: { org_id: org.id },
    return_url: `${origin(env)}/#/settings?billing=success`,
  });
  if (!s.checkout_url || !s.session_id) throw new HttpError(502, "The payment page could not be opened. Try again later.", "billing_error");
  await env.DB.prepare("INSERT OR REPLACE INTO billing_checkouts(session_id, org_id, email, with_setup_fee, created_at) VALUES(?,?,?,?,?)")
    .bind(s.session_id, org.id, user.email.toLowerCase(), withSetup ? 1 : 0, now()).run();
  return { url: s.checkout_url };
}

/** Link to Dodo's customer portal (change card, download invoices, cancel). */
export async function portalLink(env, org) {
  if (!billingConfigured(env)) throw new HttpError(501, "Online payment is not set up yet.", "billing_off");
  if (!org.dodo_customer_id) throw new HttpError(400, "There is no payment account for this organisation yet.", "no_customer");
  const r = await dodo(env, "POST", `/customers/${encodeURIComponent(org.dodo_customer_id)}/customer-portal/session?return_url=${encodeURIComponent(origin(env) + "/#/settings")}`);
  if (!r.link) throw new HttpError(502, "The billing page could not be opened. Try again later.", "billing_error");
  return { url: r.link };
}

/**
 * Verify a Standard Webhooks signature (the scheme Dodo uses): base64 HMAC-SHA256 of "id.timestamp.rawBody" with the
 * base64-decoded secret after "whsec_". The header may list several space-separated "v1,<sig>" values. Uses
 * WebCrypto's verify(), which compares in constant time. Timestamps more than 5 minutes off are refused (replay).
 */
export async function verifyWebhook(rawBody, headers, secret, toleranceSec = 300, nowSec = Math.floor(Date.now() / 1000)) {
  const id = headers.get("webhook-id"), ts = headers.get("webhook-timestamp"), sigHeader = headers.get("webhook-signature");
  if (!id || !ts || !sigHeader || !secret || !/^\d{1,12}$/.test(ts)) return false;
  if (Math.abs(nowSec - Number(ts)) > toleranceSec) return false;
  let keyBytes;
  try { keyBytes = unb64(String(secret).replace(/^whsec_/, "")); } catch { return false; }
  const key = await subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const data = utf8(`${id}.${ts}.${rawBody}`);
  for (const part of sigHeader.split(" ")) {
    const [ver, sig] = part.split(",");
    if (ver !== "v1" || !sig) continue;
    let sigBytes;
    try { sigBytes = unb64(sig); } catch { continue; }
    if (sigBytes.length === 32 && (await subtle.verify("HMAC", key, sigBytes, data))) return true;
  }
  return false;
}

// Dodo subscription status -> [orgs.status, orgs.subscription_status]
const STATUS = {
  active: ["active", "active"],
  past_due: ["past_due", "past_due"],
  on_hold: ["past_due", "on_hold"],          // renewal failed: access runs to the paid-until date plus the past-due grace days
  paused: ["cancelled", "paused"],
  cancelled: ["cancelled", "cancelled"],
  expired: ["cancelled", "expired"],
  failed: [null, "failed"],                   // never started: leave the plan (pilot) as it is
};

/** Re-read the subscription from Dodo (webhooks can arrive out of order); fall back to the webhook's copy. */
async function currentSubscription(env, data) {
  if (!data.subscription_id) return data;
  try { return { ...data, ...(await dodo(env, "GET", `/subscriptions/${encodeURIComponent(data.subscription_id)}`)) }; }
  catch { return data; }
}

async function findOrg(env, sub) {
  const byId = async (id) => (id ? await env.DB.prepare("SELECT * FROM orgs WHERE id = ?").bind(id).first() : null);
  const cust = sub.customer?.customer_id || "";
  return (await byId(sub.metadata?.org_id))
    || (sub.subscription_id && await env.DB.prepare("SELECT * FROM orgs WHERE dodo_subscription_id = ?").bind(sub.subscription_id).first())
    || (cust && await env.DB.prepare("SELECT * FROM orgs WHERE dodo_customer_id = ?").bind(cust).first())
    || (sub.customer?.email && await byId((await env.DB.prepare("SELECT org_id FROM billing_checkouts WHERE email = ? ORDER BY created_at DESC LIMIT 1").bind(String(sub.customer.email).toLowerCase()).first())?.org_id))
    || null;
}

/**
 * Apply one verified webhook. Idempotent on webhook-id: the state change and the record of the webhook are written in
 * one batch (one transaction), so a retry after a crash runs again and a duplicate changes nothing.
 */
export async function handleWebhook(env, webhookId, event, req = null) {
  if (await env.DB.prepare("SELECT id FROM billing_events WHERE id = ?").bind(webhookId).first()) return { duplicate: true };
  const type = String(event.type || "");
  const stmts = [];
  let orgId = null;
  if (type.startsWith("subscription.")) {
    const sub = await currentSubscription(env, event.data || {});
    const org = await findOrg(env, sub);
    if (org) {
      orgId = org.id;
      let [status, subStatus] = STATUS[sub.status] || [null, String(sub.status || "").slice(0, 30) || null];
      const end = sub.next_billing_date || null;
      // cancelled "at the end of the period": access continues until the paid-until date
      if (sub.cancel_at_next_billing_date && ["active", "cancelled"].includes(sub.status) && end && Date.parse(end) > Date.now()) [status, subStatus] = ["active", "cancelling"];
      const setupPaid = sub.status === "active" && org.setup_fee_status === "not_charged"
        && !!(await env.DB.prepare("SELECT 1 AS x FROM billing_checkouts WHERE org_id = ? AND with_setup_fee = 1").bind(org.id).first());
      stmts.push(env.DB.prepare(`UPDATE orgs SET status = COALESCE(?, status), subscription_status = COALESCE(?, subscription_status),
          current_period_end = COALESCE(?, current_period_end), dodo_subscription_id = COALESCE(?, dodo_subscription_id),
          dodo_customer_id = COALESCE(?, dodo_customer_id), setup_fee_status = CASE WHEN ? THEN 'paid' ELSE setup_fee_status END
          WHERE id = ? AND status != 'suspended'`)
        .bind(status, subStatus, end, sub.subscription_id || null, sub.customer?.customer_id || null, setupPaid ? 1 : 0, org.id));
    } else {
      await securityEvent(env, { type: "billing.unmatched", detail: `${type} ${sub.subscription_id || ""} could not be matched to an organisation`, req });
    }
  }
  // payment.*, refund.*, dispute.*: recorded for the admin console; access follows the subscription status
  stmts.push(env.DB.prepare("INSERT INTO billing_events(id, type, org_id, received_at) VALUES(?,?,?,?)").bind(webhookId, type.slice(0, 60), orgId, now()));
  await env.DB.batch(stmts);
  return { orgId };
}
