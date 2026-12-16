// Organisation entitlements: what an organisation may use, decided ONLY on the server from the database.
// The browser never tells the server its plan, role or licence; it receives a short-lived signed token instead.
import { signToken, randomId } from "../../web/shared/cryptoutil.js";
import { signingKey } from "./keys.js";
import { HttpError, now } from "./http.js";

export const PILOT_DAYS = 30;
export const TOKEN_HOURS = 72;       // offline grace: the app keeps working this long without reaching the server
export const PAST_DUE_GRACE_DAYS = 7;

/** Work out an organisation's state at time `t`. Returns { ok, plan, until, reason }. */
export function orgState(org, t = Date.now()) {
  if (!org) return { ok: false, plan: "none", reason: "Organisation not found." };
  if (org.status === "suspended") return { ok: false, plan: "suspended", reason: "This account is suspended. Contact OPIIUS." };
  if (org.status === "cancelled") return { ok: false, plan: "cancelled", reason: "The subscription has been cancelled." };
  if (org.status === "pilot") {
    if (Date.parse(org.pilot_expires) > t) return { ok: true, plan: "pilot", until: org.pilot_expires };
    return { ok: false, plan: "expired", reason: `The free pilot ended on ${String(org.pilot_expires).slice(0, 10)}.` };
  }
  if (org.status === "active" || org.status === "past_due") {
    if (org.subscription_status === "manual" && (!org.current_period_end || Date.parse(org.current_period_end) > t)) return { ok: true, plan: "active", until: org.current_period_end || null };
    const end = Date.parse(org.current_period_end || "");
    const grace = (org.status === "past_due" ? PAST_DUE_GRACE_DAYS : 3) * 864e5;
    if (Number.isFinite(end) && end + grace > t) return { ok: true, plan: org.status === "past_due" ? "past_due" : "active", until: org.current_period_end };
    return { ok: false, plan: "expired", reason: "The subscription period has ended." };
  }
  return { ok: false, plan: "expired", reason: "No active plan." };
}

/** Issue an entitlement token for one user on one device, after checking the organisation, the user and the device. */
export async function issueEntitlement(env, sess, deviceId, deviceName) {
  const org = await env.DB.prepare("SELECT * FROM orgs WHERE id = ?").bind(sess.orgId).first();
  const st = orgState(org);
  if (!st.ok) throw new HttpError(402, st.reason, "not_entitled");
  const dev = await env.DB.prepare("SELECT * FROM devices WHERE org_id = ? AND id = ?").bind(sess.orgId, deviceId).first();
  if (dev && dev.revoked_at) throw new HttpError(403, "This device has been removed from your organisation. Ask an administrator.", "device_revoked");
  if (dev && dev.user_id !== sess.user.id) throw new HttpError(403, "This device is registered to another user.", "device_owner");
  if (!dev) {
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM devices WHERE org_id = ? AND revoked_at IS NULL").bind(sess.orgId).first();
    if (n.n >= org.device_limit) throw new HttpError(403, `Your organisation already uses ${org.device_limit} devices. Remove one in Team → Devices first.`, "device_limit");
    await env.DB.prepare("INSERT INTO devices(id, org_id, user_id, name, created_at, last_seen_at) VALUES(?,?,?,?,?,?)")
      .bind(deviceId, sess.orgId, sess.user.id, deviceName || "Browser", now(), now()).run();
  } else {
    await env.DB.prepare("UPDATE devices SET last_seen_at = ?, name = COALESCE(?, name) WHERE org_id = ? AND id = ?").bind(now(), deviceName || null, sess.orgId, deviceId).run();
  }
  const iat = Math.floor(Date.now() / 1000);
  let exp = iat + TOKEN_HOURS * 3600;
  if (st.until) exp = Math.min(exp, Math.floor(Date.parse(st.until) / 1000) + (st.plan === "past_due" ? PAST_DUE_GRACE_DAYS * 86400 : 0));
  const jti = randomId(12);
  const payload = { iss: "hugo-trade-shield", sub: sess.user.id, name: sess.user.name, email: sess.user.email, org: sess.orgId, orgName: org.name,
    role: sess.role, device: deviceId, plan: st.plan, planUntil: st.until || null, iat, exp, jti };
  const k = await signingKey(env, "ENTITLEMENT_SIGNING_KEY");
  const token = await signToken(k.key, k.kid, payload);
  await env.DB.prepare("INSERT INTO entitlements(jti, org_id, user_id, device_id, plan, issued_at, expires_at) VALUES(?,?,?,?,?,?,?)")
    .bind(jti, sess.orgId, sess.user.id, deviceId, st.plan, new Date(iat * 1000).toISOString(), new Date(exp * 1000).toISOString()).run();
  return { token, payload };
}

/** Throw unless the session's organisation is currently entitled (used by dataset and anchor endpoints). */
export async function requireEntitled(env, sess) {
  const org = await env.DB.prepare("SELECT * FROM orgs WHERE id = ?").bind(sess.orgId).first();
  const st = orgState(org);
  if (!st.ok) throw new HttpError(402, st.reason, "not_entitled");
  return { org, st };
}
