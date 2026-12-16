// Accounts and sessions, built only from standard primitives (Web Crypto) following the OWASP session and password
// storage guidance:
//  - passwords: PBKDF2-HMAC-SHA256, 16-byte random salt, 100,000 iterations (the maximum Cloudflare Workers allows;
//    OWASP recommends 600,000 for PBKDF2-SHA256, see SECURITY.md), compared in constant time
//  - sessions: 32 random bytes, sent once in an HttpOnly, Secure, SameSite=Strict cookie with the __Host- prefix;
//    only the SHA-256 of the token is stored, so a database leak does not leak usable sessions
import { subtle, utf8, b64, unb64, randomBytes, b64url, sha256Hex, safeEqual } from "../../web/shared/cryptoutil.js";
import { HttpError, now, ipHash } from "./http.js";

export const PW_ITERATIONS = 100000;
export const SESSION_DAYS = 7;
export const SESSION_IDLE_HOURS = 24;
const COOKIE = "__Host-ts_session";

export async function hashPassword(pw, iterations = PW_ITERATIONS) {
  const salt = randomBytes(16);
  const base = await subtle.importKey("raw", utf8(String(pw).normalize("NFKC")), "PBKDF2", false, ["deriveBits"]);
  const bits = await subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, base, 256);
  return `pbkdf2-sha256$${iterations}$${b64(salt)}$${b64(bits)}`;
}
export async function verifyPassword(pw, stored) {
  const [alg, it, salt, hash] = String(stored || "").split("$");
  if (alg !== "pbkdf2-sha256" || !salt || !hash) return false;
  const base = await subtle.importKey("raw", utf8(String(pw).normalize("NFKC")), "PBKDF2", false, ["deriveBits"]);
  const bits = await subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: unb64(salt), iterations: Number(it) }, base, 256);
  return safeEqual(b64(bits), hash);
}
// a fixed dummy hash so a login for an unknown email takes as long as one for a known email
const DUMMY = "pbkdf2-sha256$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
export const burnTime = (pw) => verifyPassword(pw, DUMMY);

const COMMON = ["password", "123456", "qwerty", "letmein", "welcome", "admin", "tradeshield", "iloveyou", "monkey", "dragon"];
export function passwordPolicy(pw, email = "") {
  const p = String(pw || "");
  if (p.length < 12) return "Use a password of at least 12 characters.";
  if (p.length > 200) return "Password is too long.";
  if (COMMON.some((c) => p.toLowerCase().includes(c)) && p.length < 20) return "That password is too easy to guess.";
  if (email && p.toLowerCase().includes(String(email).split("@")[0].toLowerCase()) && p.length < 20) return "Do not use your email name in the password.";
  return "";
}

export async function createSession(env, req, userId) {
  const token = b64url(randomBytes(32));
  const t = now();
  const exp = new Date(Date.now() + SESSION_DAYS * 864e5).toISOString();
  await env.DB.prepare("INSERT INTO sessions(id_hash, user_id, created_at, expires_at, last_seen_at, ip_hash, user_agent) VALUES(?,?,?,?,?,?,?)")
    .bind(await sha256Hex(token), userId, t, exp, t, await ipHash(req, env), (req.headers.get("User-Agent") || "").slice(0, 200)).run();
  return { token, cookie: `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}` };
}
export const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

function readCookie(req) {
  const c = req.headers.get("Cookie") || "";
  for (const part of c.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE) return v.join("=");
  }
  return "";
}

/** Load the signed-in user, their organisation and role. Returns null if not signed in. Every lookup is server-side. */
export async function loadSession(env, req) {
  const token = readCookie(req);
  if (!token || token.length > 100) return null;
  const idHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT s.id_hash, s.expires_at, s.last_seen_at, u.id AS user_id, u.email, u.name, u.platform_admin, u.disabled,
            m.org_id, m.role, o.name AS org_name, o.status AS org_status
       FROM sessions s JOIN users u ON u.id = s.user_id
       LEFT JOIN memberships m ON m.user_id = u.id LEFT JOIN orgs o ON o.id = m.org_id
      WHERE s.id_hash = ?`).bind(idHash).first();
  if (!row) return null;
  const t = Date.now();
  const idle = t - Date.parse(row.last_seen_at) > SESSION_IDLE_HOURS * 3600e3;
  if (row.disabled || Date.parse(row.expires_at) < t || idle) {
    await env.DB.prepare("DELETE FROM sessions WHERE id_hash = ?").bind(idHash).run();
    return null;
  }
  if (t - Date.parse(row.last_seen_at) > 5 * 60e3) await env.DB.prepare("UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?").bind(now(), idHash).run();
  return { sessionHash: idHash, user: { id: row.user_id, email: row.email, name: row.name, platformAdmin: !!row.platform_admin },
    orgId: row.org_id || null, role: row.role || null, orgName: row.org_name || "", orgStatus: row.org_status || "" };
}

export async function endSession(env, sessionHash) {
  await env.DB.prepare("DELETE FROM sessions WHERE id_hash = ?").bind(sessionHash).run();
}
export async function endAllSessions(env, userId, exceptHash = "") {
  await env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND id_hash != ?").bind(userId, exceptHash).run();
}

export function requireUser(sess) {
  if (!sess) throw new HttpError(401, "Please sign in.", "unauthenticated");
  return sess;
}
export function requireOrg(sess) {
  requireUser(sess);
  if (!sess.orgId) throw new HttpError(403, "Your account is not part of an organisation.", "no_org");
  return sess;
}
