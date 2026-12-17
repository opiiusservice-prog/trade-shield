// API routes. Every route states who may call it; the organisation always comes from the server-side session,
// never from the request, so one organisation can never reach another's data (tenant isolation).
import { HttpError, json, readJson, validate, EMAIL_RE, now, newId, rateLimit, securityEvent, ipHash, clientIp } from "./http.js";
import { hashPassword, verifyPassword, burnTime, passwordPolicy, createSession, clearCookie, endSession, endAllSessions, requireUser, requireOrg } from "./auth.js";
import { issueEntitlement, requireEntitled, orgState, PILOT_DAYS } from "./entitlements.js";
import { signingKey, publicKeys } from "./keys.js";
import { billingConfigured, createCheckout, portalLink, verifyWebhook, handleWebhook } from "./dodo.js";
import { mailConfigured, sendMail } from "./mail.js";
import { can, canAssignRole, ROLES } from "../../web/shared/permissions.js";
import { signObject, sha256Hex, randomId, b64url, randomBytes, safeEqual, canonical } from "../../web/shared/cryptoutil.js";
import { MANIFEST_SCHEMA } from "../../web/shared/manifest.js";

export const APP_VERSION = "2.2.0";
const need = (sess, perm) => { if (!can(sess.role, perm)) throw new HttpError(403, "Your role does not allow this.", "forbidden"); };
const HEX64 = /^[0-9a-f]{64}$/;
const DEVICE_RE = /^[A-Za-z0-9_-]{16,64}$/;

// ------------------------------------------------------------------ public
async function config(req, env) {
  return json({ appVersion: APP_VERSION, keys: await publicKeys(env), pricing: { pilotDays: PILOT_DAYS, setupUSD: 6, monthlyUSD: 120, currency: "USD" },
    billingEnabled: billingConfigured(env), billingProvider: "Dodo Payments", resetByEmail: mailConfigured(env) });
}

async function signup(req, env) {
  await rateLimit(env, "signup:" + (await ipHash(req, env)), 5, 3600);
  if (env.SIGNUP_MODE === "closed") throw new HttpError(403, "New pilots are opened by OPIIUS. Ask for an invitation.", "signup_closed");
  const b = validate(await readJson(req), {
    orgName: { type: "string", min: 2, max: 120, label: "Organisation name" },
    name: { type: "string", min: 2, max: 120, label: "Your name" },
    email: { type: "string", max: 200, re: EMAIL_RE, label: "Email" },
    password: { type: "string", max: 200, label: "Password" },
  });
  const email = b.email.toLowerCase();
  const pol = passwordPolicy(b.password, email);
  if (pol) throw new HttpError(400, pol, "weak_password");
  if (await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first()) throw new HttpError(409, "An account with this email already exists. Sign in instead.", "exists");
  const orgId = newId("org"), userId = newId("usr"), t = now();
  const exp = new Date(Date.now() + PILOT_DAYS * 864e5).toISOString();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO orgs(id, name, status, pilot_started, pilot_expires, created_at) VALUES(?,?,?,?,?,?)").bind(orgId, b.orgName, "pilot", t, exp, t),
    env.DB.prepare("INSERT INTO users(id, email, name, pw_hash, created_at) VALUES(?,?,?,?,?)").bind(userId, email, b.name, await hashPassword(b.password), t),
    env.DB.prepare("INSERT INTO memberships(org_id, user_id, role, created_at) VALUES(?,?,?,?)").bind(orgId, userId, "owner", t),
  ]);
  await securityEvent(env, { type: "org.created", orgId, userId, detail: "pilot started", req });
  const s = await createSession(env, req, userId);
  return json({ ok: true, orgId, pilotExpires: exp }, 201, { "Set-Cookie": s.cookie });
}

async function login(req, env) {
  const b = validate(await readJson(req), { email: { type: "string", max: 200, label: "Email" }, password: { type: "string", max: 200, label: "Password" } });
  const email = b.email.toLowerCase();
  await rateLimit(env, "login-ip:" + (await ipHash(req, env)), 30, 900);
  await rateLimit(env, "login-email:" + email, 10, 900);
  const u = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
  const ok = u ? await verifyPassword(b.password, u.pw_hash) : await burnTime(b.password);
  if (!u || !ok || u.disabled) {
    await securityEvent(env, { type: "auth.login_failed", userId: u?.id || null, detail: u ? (u.disabled ? "disabled account" : "wrong password") : "unknown email", req });
    throw new HttpError(401, "Email or password is not correct.", "bad_login");
  }
  await env.DB.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").bind(now(), u.id).run();
  const s = await createSession(env, req, u.id);
  await securityEvent(env, { type: "auth.login", userId: u.id, req });
  return json({ ok: true }, 200, { "Set-Cookie": s.cookie });
}

async function acceptInvite(req, env) {
  await rateLimit(env, "invite:" + (await ipHash(req, env)), 20, 3600);
  const b = validate(await readJson(req), { token: { type: "string", min: 20, max: 100 }, name: { type: "string", min: 2, max: 120, label: "Your name" }, password: { type: "string", max: 200, label: "Password" } });
  const inv = await env.DB.prepare("SELECT * FROM invites WHERE token_hash = ?").bind(await sha256Hex(b.token)).first();
  if (!inv || inv.used_at || Date.parse(inv.expires_at) < Date.now()) throw new HttpError(400, "This invitation link is not valid or has expired. Ask for a new one.", "bad_invite");
  if (await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(inv.email).first()) throw new HttpError(409, "An account with this email already exists. Each person can belong to one organisation.", "exists");
  const pol = passwordPolicy(b.password, inv.email);
  if (pol) throw new HttpError(400, pol, "weak_password");
  const userId = newId("usr"), t = now();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users(id, email, name, pw_hash, created_at) VALUES(?,?,?,?,?)").bind(userId, inv.email, b.name, await hashPassword(b.password), t),
    env.DB.prepare("INSERT INTO memberships(org_id, user_id, role, created_at) VALUES(?,?,?,?)").bind(inv.org_id, userId, inv.role, t),
    env.DB.prepare("UPDATE invites SET used_at = ? WHERE id = ?").bind(t, inv.id),
  ]);
  await securityEvent(env, { type: "team.invite_accepted", orgId: inv.org_id, userId, detail: inv.role, req });
  const s = await createSession(env, req, userId);
  return json({ ok: true }, 201, { "Set-Cookie": s.cookie });
}

async function billingWebhook(req, env) {
  if (!billingConfigured(env)) throw new HttpError(404, "Not found.", "not_found");
  const raw = await req.text();                      // verify the exact raw bytes, never re-serialised JSON
  if (raw.length > 512 * 1024) throw new HttpError(413, "Too large.", "too_large");
  if (!(await verifyWebhook(raw, req.headers, env.DODO_PAYMENTS_WEBHOOK_KEY))) {
    await securityEvent(env, { type: "billing.bad_signature", req });
    throw new HttpError(401, "Invalid signature.", "bad_signature");
  }
  let event;
  try { event = JSON.parse(raw); } catch { throw new HttpError(400, "Bad body.", "invalid"); }
  // a non-2xx answer (thrown error) makes Dodo retry; 2xx only after the change is committed
  const r = await handleWebhook(env, String(req.headers.get("webhook-id")).slice(0, 100), event, req);
  return json({ received: true, ...r });
}

// ------------------------------------------------------------------ password reset
const RESET_EMAIL_MINUTES = 60, RESET_LINK_HOURS = 48;
async function makeResetLink(env, userId, createdBy, ms) {
  const token = b64url(randomBytes(32)), t = now();
  await env.DB.prepare("INSERT INTO password_resets(token_hash, user_id, created_at, expires_at, created_by) VALUES(?,?,?,?,?)")
    .bind(await sha256Hex(token), userId, t, new Date(Date.now() + ms).toISOString(), createdBy).run();
  return `${String(env.APP_ORIGIN).split(",")[0].trim()}/#/reset/${token}`;
}
async function resetRequest(req, env) {
  const b = validate(await readJson(req), { email: { type: "string", max: 200, label: "Email" } });
  const email = b.email.toLowerCase();
  await rateLimit(env, "reset-ip:" + (await ipHash(req, env)), 10, 3600);
  await rateLimit(env, "reset-email:" + email, 3, 3600);
  const sent = "If an account exists for this email, a reset link has been sent. It works once, for 60 minutes.";
  if (!mailConfigured(env)) return json({ ok: true, emailed: false, message: "Email reset is not switched on. Ask your organisation owner for a reset link (Team page), or contact OPIIUS." });
  const u = await env.DB.prepare("SELECT id, name, disabled FROM users WHERE email = ?").bind(email).first();
  if (u && !u.disabled) {
    const link = await makeResetLink(env, u.id, "self", RESET_EMAIL_MINUTES * 60e3);
    await sendMail(env, { to: email, subject: "Reset your Hugo Trade Shield password",
      text: `Hello ${u.name},\n\nSomeone asked to reset the password of your Hugo Trade Shield account. If it was you, open this link within 60 minutes:\n\n${link}\n\nIf it was not you, ignore this email: your password stays the same.\n\nThis resets your account password only. Your workspace password (which encrypts your records) cannot be reset.\n\nOPIIUS` });
    await securityEvent(env, { type: "auth.reset_requested", userId: u.id, req });
  } else await burnTime("x".repeat(12));                  // same timing whether or not the account exists
  return json({ ok: true, emailed: true, message: sent });
}
async function resetComplete(req, env) {
  await rateLimit(env, "reset-done:" + (await ipHash(req, env)), 20, 3600);
  const b = validate(await readJson(req), { token: { type: "string", min: 20, max: 100 }, password: { type: "string", max: 200, label: "Password" } });
  const r = await env.DB.prepare("SELECT p.*, u.email, u.disabled FROM password_resets p JOIN users u ON u.id = p.user_id WHERE p.token_hash = ?").bind(await sha256Hex(b.token)).first();
  if (!r || r.used_at || r.disabled || Date.parse(r.expires_at) < Date.now()) throw new HttpError(400, "This reset link is not valid or has expired. Ask for a new one.", "bad_reset");
  const pol = passwordPolicy(b.password, r.email);
  if (pol) throw new HttpError(400, pol, "weak_password");
  const t = now();
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET pw_hash = ? WHERE id = ?").bind(await hashPassword(b.password), r.user_id),
    env.DB.prepare("UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL").bind(t, r.user_id),   // every open link for this user dies
    env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(r.user_id),
  ]);
  await securityEvent(env, { type: "auth.password_reset", userId: r.user_id, detail: r.created_by === "self" ? "by email link" : "by link from " + r.created_by, req });
  return json({ ok: true });
}

async function errorReport(req, env, sess) {
  await rateLimit(env, "err:" + (await ipHash(req, env)), 30, 3600);
  const b = validate(await readJson(req, 8 * 1024), { message: { type: "string", max: 500 }, location: { type: "string", max: 300, optional: true }, appVersion: { type: "string", max: 40, optional: true } });
  // strip anything that looks like an email address or a long number, in case a message carried user data
  const scrub = (s) => String(s || "").replace(/[^\s@]+@[^\s@]+/g, "[email]").replace(/\d{6,}/g, "[number]");
  await env.DB.prepare("INSERT INTO error_reports(id, ts, org_id, message, location, app_version) VALUES(?,?,?,?,?,?)")
    .bind(newId("er"), now(), sess?.orgId || null, scrub(b.message), scrub(b.location), b.appVersion || "").run();
  return json({ ok: true }, 202);
}

// ------------------------------------------------------------------ signed-in user
async function me(req, env, sess) {
  requireUser(sess);
  let org = null, state = null;
  if (sess.orgId) {
    org = await env.DB.prepare("SELECT id, name, status, pilot_expires, subscription_status, current_period_end, setup_fee_status, device_limit, dodo_customer_id FROM orgs WHERE id = ?").bind(sess.orgId).first();
    state = orgState(org);
    org.hasBillingAccount = !!org.dodo_customer_id; delete org.dodo_customer_id;
  }
  return json({ user: sess.user, role: sess.role, roleLabel: ROLES[sess.role] || "", org, entitlement: state });
}
async function logout(req, env, sess) {
  if (sess) await endSession(env, sess.sessionHash);
  return json({ ok: true }, 200, { "Set-Cookie": clearCookie() });
}
async function changePassword(req, env, sess) {
  requireUser(sess);
  const b = validate(await readJson(req), { current: { type: "string", max: 200 }, next: { type: "string", max: 200 } });
  const u = await env.DB.prepare("SELECT pw_hash FROM users WHERE id = ?").bind(sess.user.id).first();
  if (!(await verifyPassword(b.current, u.pw_hash))) throw new HttpError(400, "Current password is not correct.", "bad_password");
  const pol = passwordPolicy(b.next, sess.user.email);
  if (pol) throw new HttpError(400, pol, "weak_password");
  await env.DB.prepare("UPDATE users SET pw_hash = ? WHERE id = ?").bind(await hashPassword(b.next), sess.user.id).run();
  await endAllSessions(env, sess.user.id, sess.sessionHash);
  await securityEvent(env, { type: "auth.password_changed", userId: sess.user.id, orgId: sess.orgId, req });
  return json({ ok: true });
}

async function entitlement(req, env, sess) {
  requireOrg(sess);
  const b = validate(await readJson(req), { deviceId: { type: "string", re: DEVICE_RE, label: "Device id" }, deviceName: { type: "string", max: 80, optional: true } });
  await rateLimit(env, "ent:" + sess.user.id, 120, 3600);
  const r = await issueEntitlement(env, sess, b.deviceId, b.deviceName);
  return json({ token: r.token, entitlement: r.payload });
}

// ------------------------------------------------------------------ team
async function teamList(req, env, sess) {
  requireOrg(sess); need(sess, "team.read");
  const members = await env.DB.prepare("SELECT u.id, u.name, u.email, m.role, u.last_login_at, u.disabled FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? ORDER BY u.name").bind(sess.orgId).all();
  const invites = can(sess.role, "team.manage") ? await env.DB.prepare("SELECT id, email, role, created_at, expires_at FROM invites WHERE org_id = ? AND used_at IS NULL AND expires_at > ?").bind(sess.orgId, now()).all() : { results: [] };
  const devices = await env.DB.prepare("SELECT d.id, d.name, d.user_id, u.name AS user_name, d.created_at, d.last_seen_at, d.revoked_at FROM devices d JOIN users u ON u.id = d.user_id WHERE d.org_id = ? ORDER BY d.last_seen_at DESC")
    .bind(sess.orgId).all();
  const visibleDevices = can(sess.role, "devices.manage") ? devices.results : devices.results.filter((d) => d.user_id === sess.user.id);
  return json({ members: members.results, invites: invites.results, devices: visibleDevices });
}
async function teamInvite(req, env, sess) {
  requireOrg(sess); need(sess, "team.manage");
  const b = validate(await readJson(req), { email: { type: "string", max: 200, re: EMAIL_RE, label: "Email" }, role: { type: "string", enum: Object.keys(ROLES), label: "Role" } });
  if (!canAssignRole(sess.role, null, b.role)) throw new HttpError(403, "Only an owner can invite another owner.", "forbidden");
  await rateLimit(env, "invite-create:" + sess.orgId, 50, 86400);
  const token = b64url(randomBytes(24));
  const id = newId("inv");
  await env.DB.prepare("INSERT INTO invites(id, token_hash, org_id, email, role, created_by, created_at, expires_at) VALUES(?,?,?,?,?,?,?,?)")
    .bind(id, await sha256Hex(token), sess.orgId, b.email.toLowerCase(), b.role, sess.user.id, now(), new Date(Date.now() + 7 * 864e5).toISOString()).run();
  await securityEvent(env, { type: "team.invited", orgId: sess.orgId, userId: sess.user.id, detail: `${b.role} invite created`, req });
  return json({ id, link: `${String(env.APP_ORIGIN).split(",")[0]}/#/join/${token}`, expiresInDays: 7 }, 201);
}
async function teamRevokeInvite(req, env, sess, p) {
  requireOrg(sess); need(sess, "team.manage");
  await env.DB.prepare("UPDATE invites SET used_at = ?, expires_at = ? WHERE id = ? AND org_id = ?").bind(now(), now(), p.id, sess.orgId).run();
  return json({ ok: true });
}
async function memberOf(env, orgId, userId) {
  const m = await env.DB.prepare("SELECT * FROM memberships WHERE org_id = ? AND user_id = ?").bind(orgId, userId).first();
  if (!m) throw new HttpError(404, "Member not found.", "not_found");     // also what another organisation's member looks like
  return m;
}
async function ownersLeft(env, orgId) { return (await env.DB.prepare("SELECT COUNT(*) AS n FROM memberships WHERE org_id = ? AND role = 'owner'").bind(orgId).first()).n; }
async function teamSetRole(req, env, sess, p) {
  requireOrg(sess); need(sess, "team.manage");
  const b = validate(await readJson(req), { role: { type: "string", enum: Object.keys(ROLES), label: "Role" } });
  const m = await memberOf(env, sess.orgId, p.userId);
  if (!canAssignRole(sess.role, m.role, b.role)) throw new HttpError(403, "Your role cannot make this change.", "forbidden");
  if (m.role === "owner" && b.role !== "owner" && (await ownersLeft(env, sess.orgId)) <= 1) throw new HttpError(400, "An organisation needs at least one owner.", "last_owner");
  await env.DB.prepare("UPDATE memberships SET role = ? WHERE org_id = ? AND user_id = ?").bind(b.role, sess.orgId, p.userId).run();
  await endAllSessions(env, p.userId);            // new role takes effect at next sign-in
  await securityEvent(env, { type: "team.role_changed", orgId: sess.orgId, userId: sess.user.id, detail: `${p.userId}: ${m.role} -> ${b.role}`, req });
  return json({ ok: true });
}
async function teamResetLink(req, env, sess, p) {
  requireOrg(sess); need(sess, "team.manage");
  const m = await memberOf(env, sess.orgId, p.userId);
  if (p.userId === sess.user.id) throw new HttpError(400, "Use “Change account password” in Settings for your own account.", "invalid");
  if (!canAssignRole(sess.role, m.role, m.role)) throw new HttpError(403, "Your role cannot reset this member's password.", "forbidden");
  await rateLimit(env, "reset-link:" + sess.user.id, 20, 3600);
  const link = await makeResetLink(env, p.userId, sess.user.id, RESET_LINK_HOURS * 3600e3);
  await securityEvent(env, { type: "team.reset_link", orgId: sess.orgId, userId: sess.user.id, detail: p.userId, req });
  return json({ link, hours: RESET_LINK_HOURS });
}
async function teamRemove(req, env, sess, p) {
  requireOrg(sess); need(sess, "team.manage");
  const m = await memberOf(env, sess.orgId, p.userId);
  if (!canAssignRole(sess.role, m.role, "viewer")) throw new HttpError(403, "Your role cannot remove this member.", "forbidden");
  if (m.role === "owner" && (await ownersLeft(env, sess.orgId)) <= 1) throw new HttpError(400, "An organisation needs at least one owner.", "last_owner");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM memberships WHERE org_id = ? AND user_id = ?").bind(sess.orgId, p.userId),
    env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL").bind(now(), sess.orgId, p.userId),
    env.DB.prepare("UPDATE users SET disabled = 1 WHERE id = ?").bind(p.userId),
    env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(p.userId),
  ]);
  await securityEvent(env, { type: "team.member_removed", orgId: sess.orgId, userId: sess.user.id, detail: p.userId, req });
  return json({ ok: true });
}
async function deviceRevoke(req, env, sess, p) {
  requireOrg(sess);
  const d = await env.DB.prepare("SELECT * FROM devices WHERE org_id = ? AND id = ?").bind(sess.orgId, p.id).first();
  if (!d) throw new HttpError(404, "Device not found.", "not_found");
  if (d.user_id !== sess.user.id) need(sess, "devices.manage");
  await env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE org_id = ? AND id = ?").bind(now(), sess.orgId, p.id).run();
  await securityEvent(env, { type: "device.revoked", orgId: sess.orgId, userId: sess.user.id, detail: p.id, req });
  return json({ ok: true });
}

// ------------------------------------------------------------------ audit anchors (only hashes reach the server)
async function anchor(req, env, sess) {
  requireOrg(sess); await requireEntitled(env, sess);
  const b = validate(await readJson(req), { deviceId: { type: "string", re: DEVICE_RE }, seq: { type: "int", min: 1, max: 1e9 }, head: { type: "string", re: HEX64 } });
  const dev = await env.DB.prepare("SELECT * FROM devices WHERE org_id = ? AND id = ? AND revoked_at IS NULL").bind(sess.orgId, b.deviceId).first();
  if (!dev) throw new HttpError(403, "Unknown or removed device.", "device");
  await rateLimit(env, "anchor:" + b.deviceId, 120, 3600);
  const last = await env.DB.prepare("SELECT seq, head FROM audit_anchors WHERE org_id = ? AND device_id = ? ORDER BY seq DESC LIMIT 1").bind(sess.orgId, b.deviceId).first();
  if (last && b.seq < last.seq) {
    await securityEvent(env, { type: "audit.anchor_regression", orgId: sess.orgId, userId: sess.user.id, detail: `device ${b.deviceId}: seq ${b.seq} after ${last.seq}`, req });
    throw new HttpError(409, "This activity record is shorter than one already anchored. It may have been restored from an old backup or changed.", "anchor_regression");
  }
  if (last && b.seq === last.seq && b.head !== last.head) {
    await securityEvent(env, { type: "audit.anchor_conflict", orgId: sess.orgId, userId: sess.user.id, detail: `device ${b.deviceId}: seq ${b.seq} head changed`, req });
    throw new HttpError(409, "The activity record no longer matches the copy anchored earlier.", "anchor_conflict");
  }
  const payload = { org: sess.orgId, device: b.deviceId, user: sess.user.id, seq: b.seq, head: b.head, serverTime: now() };
  const k = await signingKey(env, "AUDIT_SIGNING_KEY");
  const sig = await signObject(k.key, payload);
  await env.DB.prepare("INSERT INTO audit_anchors(id, org_id, device_id, user_id, seq, head, server_time, sig, kid) VALUES(?,?,?,?,?,?,?,?,?)")
    .bind(newId("anc"), sess.orgId, b.deviceId, sess.user.id, b.seq, b.head, payload.serverTime, sig, k.kid).run();
  return json({ receipt: { payload, sig, kid: k.kid } }, 201);
}
async function anchors(req, env, sess) {
  requireOrg(sess); need(sess, "audit.read");
  const dev = new URL(req.url).searchParams.get("device") || "";
  const rows = await env.DB.prepare("SELECT org_id, device_id, user_id, seq, head, server_time, sig, kid FROM audit_anchors WHERE org_id = ? AND (? = '' OR device_id = ?) ORDER BY server_time DESC LIMIT 500")
    .bind(sess.orgId, dev, dev).all();
  return json({ receipts: rows.results.map((r) => ({ payload: { org: r.org_id, device: r.device_id, user: r.user_id, seq: r.seq, head: r.head, serverTime: r.server_time }, sig: r.sig, kid: r.kid })) });
}

// ------------------------------------------------------------------ datasets
async function currentDataset(req, env, sess) {
  requireOrg(sess); await requireEntitled(env, sess);
  const r = await env.DB.prepare("SELECT version, manifest_json, signature_json FROM dataset_releases WHERE status = 'current'").first();
  if (!r) throw new HttpError(503, "No dataset release has been published yet.", "no_release");
  return json({ signed: { manifest: JSON.parse(r.manifest_json), signature: JSON.parse(r.signature_json) }, url: `/api/datasets/${r.version}/dataset.json` });
}
async function datasetFile(req, env, sess, p) {
  requireOrg(sess); await requireEntitled(env, sess);
  const rel = await env.DB.prepare("SELECT version FROM dataset_releases WHERE version = ? AND status IN ('current','superseded')").bind(p.version).first();
  if (!rel) throw new HttpError(404, "Not found.", "not_found");
  const obj = await env.DATASETS.get(`datasets/${rel.version}/dataset.json`);
  if (!obj) throw new HttpError(404, "Not found.", "not_found");
  return new Response(obj.body, { headers: { "Content-Type": "application/json", "Cache-Control": "private, max-age=86400, immutable" } });
}

// ------------------------------------------------------------------ release publishing (machine credential: PIPELINE_TOKEN)
function requirePipeline(req, env) {
  const h = req.headers.get("Authorization") || "";
  if (!env.PIPELINE_TOKEN || env.PIPELINE_TOKEN.length < 32 || !h.startsWith("Bearer ") || !safeEqual(h.slice(7), env.PIPELINE_TOKEN)) throw new HttpError(401, "Not authorised.", "unauthenticated");
}
const VERSION_RE = /^\d{4}\.\d{2}\.\d{2}\.\d{4}-[0-9a-f]{8}$/;
async function stageDataset(req, env, sess, p) {
  requirePipeline(req, env);
  if (!VERSION_RE.test(p.version)) throw new HttpError(400, "Bad version.", "invalid");
  const len = Number(req.headers.get("Content-Length") || 0);
  if (len > 90 * 1024 * 1024) throw new HttpError(413, "Too large.", "too_large");
  const bytes = await req.arrayBuffer();
  await env.DATASETS.put(`datasets/${p.version}/dataset.json`, bytes, { httpMetadata: { contentType: "application/json" } });
  return json({ ok: true, sha256: await sha256Hex(bytes), bytes: bytes.byteLength }, 201);
}
export function checkManifestShape(m) {
  const probs = [];
  if (!m || m.schema !== MANIFEST_SCHEMA) probs.push("unknown manifest schema");
  if (!VERSION_RE.test(m?.version || "")) probs.push("bad version");
  if (!HEX64.test(m?.dataset?.sha256 || "")) probs.push("bad dataset hash");
  if (!Number.isInteger(m?.dataset?.record_count) || m.dataset.record_count < 1) probs.push("bad record count");
  if (!Array.isArray(m?.sources) || !m.sources.length) probs.push("no sources");
  for (const s of m?.sources || []) {
    if (!s.id || !s.name || !["current", "cached", "failed_using_last_valid", "unavailable"].includes(s.status)) probs.push(`bad source entry ${s.id || "?"}`);
  }
  if ((m?.sources || []).filter((s) => s.status === "unavailable").length >= 2) probs.push("two or more sources unavailable");
  return probs;
}
async function publishRelease(req, env) {
  requirePipeline(req, env);
  const b = await readJson(req, 512 * 1024);
  const m = b.manifest;
  const probs = checkManifestShape(m);
  if (probs.length) throw new HttpError(400, "Manifest rejected: " + probs.join("; "), "bad_manifest");
  const obj = await env.DATASETS.get(`datasets/${m.version}/dataset.json`);
  if (!obj) throw new HttpError(400, "Upload the dataset file first.", "no_dataset");
  const bytes = await obj.arrayBuffer();
  if ((await sha256Hex(bytes)) !== m.dataset.sha256 || bytes.byteLength !== m.dataset.bytes) throw new HttpError(400, "The uploaded dataset does not match the manifest hash. Nothing was published.", "hash_mismatch");
  const cur = await env.DB.prepare("SELECT version, record_count FROM dataset_releases WHERE status = 'current'").first();
  if (cur && cur.version === m.version) throw new HttpError(409, "This version is already current.", "exists");
  if (cur && m.dataset.record_count < cur.record_count * 0.8 && b.acceptAnomaly !== true)
    throw new HttpError(400, `Record count fell from ${cur.record_count} to ${m.dataset.record_count}. Nothing was published. Check the sources, then publish with acceptAnomaly.`, "anomaly");
  const k = await signingKey(env, "DATASET_SIGNING_KEY");
  const signature = { alg: "ES256", kid: k.kid, sig: await signObject(k.key, m) };
  const t = now();
  await env.DB.batch([
    env.DB.prepare("UPDATE dataset_releases SET status = 'superseded' WHERE status = 'current'"),
    env.DB.prepare("INSERT OR REPLACE INTO dataset_releases(version, manifest_json, signature_json, sha256, bytes, record_count, status, created_at, activated_at, activated_by) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .bind(m.version, JSON.stringify(m), JSON.stringify(signature), m.dataset.sha256, m.dataset.bytes, m.dataset.record_count, "current", t, t, "pipeline"),
  ]);
  await securityEvent(env, { type: "dataset.published", detail: `${m.version} (${m.dataset.record_count} records)${b.acceptAnomaly ? " anomaly accepted" : ""}`, req });
  return json({ ok: true, version: m.version, signature }, 201);
}

// ------------------------------------------------------------------ billing
async function checkout(req, env, sess) {
  requireOrg(sess); need(sess, "billing.manage");
  const org = await env.DB.prepare("SELECT * FROM orgs WHERE id = ?").bind(sess.orgId).first();
  return json(await createCheckout(env, org, sess.user));
}
async function billingPortal(req, env, sess) {
  requireOrg(sess); need(sess, "billing.manage");
  const org = await env.DB.prepare("SELECT * FROM orgs WHERE id = ?").bind(sess.orgId).first();
  return json(await portalLink(env, org));
}

// ------------------------------------------------------------------ platform administration (OPIIUS staff only)
function requireAdmin(sess) {
  requireUser(sess);
  if (!sess.user.platformAdmin) throw new HttpError(404, "Not found.", "not_found");   // the admin API does not reveal itself
}
async function adminOrgs(req, env, sess) {
  requireAdmin(sess);
  const rows = await env.DB.prepare(`SELECT o.*, (SELECT COUNT(*) FROM memberships m WHERE m.org_id = o.id) AS members,
      (SELECT COUNT(*) FROM devices d WHERE d.org_id = o.id AND d.revoked_at IS NULL) AS devices,
      (SELECT COUNT(*) FROM audit_anchors a WHERE a.org_id = o.id AND a.server_time > ?) AS anchors_30d,
      (SELECT MAX(seq) FROM audit_anchors a WHERE a.org_id = o.id) AS max_events,
      (SELECT COUNT(*) FROM entitlements e WHERE e.org_id = o.id AND e.issued_at > ?) AS entitlements_30d
      FROM orgs o ORDER BY o.created_at DESC LIMIT 500`).bind(new Date(Date.now() - 30 * 864e5).toISOString(), new Date(Date.now() - 30 * 864e5).toISOString()).all();
  return json({ orgs: rows.results.map((o) => ({ ...o, stripe_customer_id: undefined, stripe_subscription_id: undefined, dodo_customer_id: o.dodo_customer_id ? "set" : null, state: orgState(o) })) });
}
async function adminOrgAction(req, env, sess, p) {
  requireAdmin(sess);
  const b = validate(await readJson(req), { action: { type: "string", enum: ["extend_pilot", "activate_manual", "suspend", "reinstate", "revoke_devices", "set_device_limit", "waive_setup_fee"] },
    days: { type: "int", min: 1, max: 400, optional: true }, reason: { type: "string", max: 300, optional: true }, limit: { type: "int", min: 1, max: 500, optional: true } });
  const org = await env.DB.prepare("SELECT * FROM orgs WHERE id = ?").bind(p.id).first();
  if (!org) throw new HttpError(404, "Organisation not found.", "not_found");
  const t = now();
  if (b.action === "extend_pilot") {
    const base = Math.max(Date.now(), Date.parse(org.pilot_expires || t));
    await env.DB.prepare("UPDATE orgs SET status = 'pilot', pilot_expires = ? WHERE id = ?").bind(new Date(base + (b.days || 14) * 864e5).toISOString(), p.id).run();
  } else if (b.action === "activate_manual") {
    // for a payment received outside Dodo (e.g. bank transfer): active until the given number of days from now
    await env.DB.prepare("UPDATE orgs SET status = 'active', subscription_status = 'manual', current_period_end = ? WHERE id = ?").bind(new Date(Date.now() + (b.days || 31) * 864e5).toISOString(), p.id).run();
  } else if (b.action === "suspend") {
    if (!b.reason || b.reason.length < 5) throw new HttpError(400, "Give a reason.", "invalid");
    await env.DB.prepare("UPDATE orgs SET status = 'suspended', suspended_reason = ? WHERE id = ?").bind(b.reason, p.id).run();
  } else if (b.action === "reinstate") {
    const back = org.subscription_status === "none" ? "pilot" : "active";
    await env.DB.prepare("UPDATE orgs SET status = ?, suspended_reason = NULL WHERE id = ?").bind(back, p.id).run();
  } else if (b.action === "revoke_devices") {
    await env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE org_id = ? AND revoked_at IS NULL").bind(t, p.id).run();
  } else if (b.action === "set_device_limit") {
    await env.DB.prepare("UPDATE orgs SET device_limit = ? WHERE id = ?").bind(b.limit || 10, p.id).run();
  } else if (b.action === "waive_setup_fee") {
    await env.DB.prepare("UPDATE orgs SET setup_fee_status = 'waived' WHERE id = ?").bind(p.id).run();
  }
  await securityEvent(env, { type: "admin." + b.action, orgId: p.id, userId: sess.user.id, detail: JSON.stringify({ days: b.days, reason: b.reason, limit: b.limit }), req });
  return json({ ok: true });
}
async function adminUser(req, env, sess, p) {
  requireAdmin(sess);
  const b = validate(await readJson(req), { disabled: { type: "bool" } });
  if (p.id === sess.user.id) throw new HttpError(400, "You cannot disable yourself.", "invalid");
  await env.DB.prepare("UPDATE users SET disabled = ? WHERE id = ?").bind(b.disabled ? 1 : 0, p.id).run();
  if (b.disabled) await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(p.id).run();
  await securityEvent(env, { type: b.disabled ? "admin.user_disabled" : "admin.user_enabled", userId: sess.user.id, detail: p.id, req });
  return json({ ok: true });
}
async function adminResetLink(req, env, sess) {
  requireAdmin(sess);
  const b = validate(await readJson(req), { email: { type: "string", max: 200, label: "Email" } });
  const u = await env.DB.prepare("SELECT id, disabled FROM users WHERE email = ?").bind(b.email.toLowerCase()).first();
  if (!u) throw new HttpError(404, "No account with this email.", "not_found");
  if (u.disabled) throw new HttpError(400, "This account is disabled. Enable it first.", "invalid");
  const link = await makeResetLink(env, u.id, sess.user.id, RESET_LINK_HOURS * 3600e3);
  await securityEvent(env, { type: "admin.reset_link", userId: sess.user.id, detail: u.id, req });
  return json({ link, hours: RESET_LINK_HOURS });
}
async function adminReleases(req, env, sess) {
  requireAdmin(sess);
  const r = await env.DB.prepare("SELECT version, sha256, bytes, record_count, status, created_at, activated_at, activated_by, manifest_json FROM dataset_releases ORDER BY created_at DESC LIMIT 60").all();
  return json({ releases: r.results.map((x) => { const m = JSON.parse(x.manifest_json); delete x.manifest_json; return { ...x, sources: m.sources.map((s) => ({ id: s.id, status: s.status, record_count: s.record_count, retrieved_at: s.retrieved_at, published_at: s.published_at, last_error: s.last_error })) }; }) });
}
async function adminRollback(req, env, sess, p) {
  requireAdmin(sess);
  const r = await env.DB.prepare("SELECT version, status FROM dataset_releases WHERE version = ?").bind(p.version).first();
  if (!r || r.status === "current") throw new HttpError(400, "Choose an earlier release.", "invalid");
  await env.DB.batch([
    env.DB.prepare("UPDATE dataset_releases SET status = 'rolled_back' WHERE status = 'current'"),
    env.DB.prepare("UPDATE dataset_releases SET status = 'current', activated_at = ?, activated_by = ? WHERE version = ?").bind(now(), sess.user.id, p.version),
  ]);
  await securityEvent(env, { type: "admin.dataset_rollback", userId: sess.user.id, detail: p.version, req });
  return json({ ok: true });
}
async function adminSources(req, env, sess) {
  requireAdmin(sess);
  const r = await env.DB.prepare(`SELECT c.* FROM source_checks c JOIN (SELECT source_id, MAX(checked_at) AS t FROM source_checks GROUP BY source_id) x ON x.source_id = c.source_id AND x.t = c.checked_at`).all();
  const failures = await env.DB.prepare("SELECT source_id, checked_at, http_status, error FROM source_checks WHERE ok = 0 ORDER BY checked_at DESC LIMIT 50").all();
  return json({ latest: r.results, recentFailures: failures.results });
}
async function adminEvents(req, env, sess) {
  requireAdmin(sess);
  const type = new URL(req.url).searchParams.get("type") || "";
  const r = await env.DB.prepare("SELECT * FROM security_events WHERE (? = '' OR type LIKE ?) ORDER BY ts DESC LIMIT 300").bind(type, type + "%").all();
  return json({ events: r.results });
}
async function adminErrors(req, env, sess) {
  requireAdmin(sess);
  return json({ errors: (await env.DB.prepare("SELECT * FROM error_reports ORDER BY ts DESC LIMIT 200").all()).results });
}
async function adminUsage(req, env, sess) {
  requireAdmin(sess);
  const since = new Date(Date.now() - 30 * 864e5).toISOString();
  const q = async (sql, ...a) => (await env.DB.prepare(sql).bind(...a).first()).n;
  return json({ orgs: await q("SELECT COUNT(*) AS n FROM orgs WHERE ? = ?", 1, 1), activeDevices30d: await q("SELECT COUNT(*) AS n FROM devices WHERE last_seen_at > ? AND revoked_at IS NULL", since),
    entitlements30d: await q("SELECT COUNT(*) AS n FROM entitlements WHERE issued_at > ?", since), anchors30d: await q("SELECT COUNT(*) AS n FROM audit_anchors WHERE server_time > ?", since),
    note: "Customer screening records are not stored on the server; usage is counted from device activity and audit anchors only." });
}

// ------------------------------------------------------------------ table
export const ROUTES = [
  ["GET", "/api/config", config, { auth: "none" }],
  ["POST", "/api/auth/signup", signup, { auth: "none" }],
  ["POST", "/api/auth/login", login, { auth: "none" }],
  ["POST", "/api/auth/accept-invite", acceptInvite, { auth: "none" }],
  ["POST", "/api/auth/reset/request", resetRequest, { auth: "none" }],
  ["POST", "/api/auth/reset/complete", resetComplete, { auth: "none" }],
  ["POST", "/api/auth/logout", logout],
  ["POST", "/api/auth/change-password", changePassword],
  ["GET", "/api/me", me],
  ["POST", "/api/entitlement", entitlement],
  ["GET", "/api/team", teamList],
  ["POST", "/api/team/invites", teamInvite],
  ["DELETE", "/api/team/invites/:id", teamRevokeInvite],
  ["PATCH", "/api/team/members/:userId", teamSetRole],
  ["DELETE", "/api/team/members/:userId", teamRemove],
  ["POST", "/api/team/members/:userId/reset-link", teamResetLink],
  ["POST", "/api/devices/:id/revoke", deviceRevoke],
  ["POST", "/api/audit/anchor", anchor],
  ["GET", "/api/audit/anchors", anchors],
  ["GET", "/api/datasets/current", currentDataset],
  ["GET", "/api/datasets/:version/dataset.json", datasetFile],
  ["PUT", "/api/pipeline/releases/:version/dataset", stageDataset, { auth: "pipeline" }],
  ["POST", "/api/pipeline/releases", publishRelease, { auth: "pipeline" }],
  ["POST", "/api/billing/checkout", checkout],
  ["POST", "/api/billing/portal", billingPortal],
  ["POST", "/api/billing/webhook", billingWebhook, { auth: "none", csrf: false }],
  ["POST", "/api/errors", errorReport, { auth: "optional" }],
  ["GET", "/api/admin/orgs", adminOrgs],
  ["POST", "/api/admin/orgs/:id/action", adminOrgAction],
  ["PATCH", "/api/admin/users/:id", adminUser],
  ["POST", "/api/admin/reset-link", adminResetLink],
  ["GET", "/api/admin/releases", adminReleases],
  ["POST", "/api/admin/releases/:version/rollback", adminRollback],
  ["GET", "/api/admin/sources", adminSources],
  ["GET", "/api/admin/security-events", adminEvents],
  ["GET", "/api/admin/errors", adminErrors],
  ["GET", "/api/admin/usage", adminUsage],
];
