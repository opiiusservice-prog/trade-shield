// HTTP plumbing for the API: responses, security headers, CSRF protection, body limits, validation, rate limits.
import { sha256Hex, randomId } from "../../web/shared/cryptoutil.js";

export class HttpError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code || "error"; }
}

const API_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
};

export function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...API_HEADERS, ...extra } });
}

export function withSecurityHeaders(res, env) {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(API_HEADERS)) if (k !== "Content-Type" && !h.has(k)) h.set(k, v);
  if (String(env.APP_ORIGIN || "").startsWith("https://")) h.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

/**
 * CSRF defence for cookie-authenticated requests that change state:
 *  - the session cookie is SameSite=Strict, so other sites cannot send it;
 *  - the Origin header must equal the app's own origin;
 *  - the body must be JSON (an HTML form cannot send application/json).
 */
export function checkCsrf(req, env) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return;
  const origin = req.headers.get("Origin");
  const allowed = String(env.APP_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!origin || !allowed.includes(origin)) throw new HttpError(403, "Request blocked: it did not come from the Trade Shield app.", "csrf");
  const ct = req.headers.get("Content-Type") || "";
  const hasBody = req.method !== "DELETE" || Number(req.headers.get("Content-Length") || 0) > 0 || ct;
  if (hasBody && !ct.startsWith("application/json")) throw new HttpError(415, "Send JSON.", "content_type");
}

export async function readJson(req, maxBytes = 64 * 1024) {
  const len = Number(req.headers.get("Content-Length") || 0);
  if (len > maxBytes) throw new HttpError(413, "Request too large.", "too_large");
  const text = await req.text();
  if (text.length > maxBytes) throw new HttpError(413, "Request too large.", "too_large");
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== "object" || Array.isArray(v)) throw 0;
    return v;
  } catch { throw new HttpError(400, "Invalid JSON.", "bad_json"); }
}

/** Minimal schema check: { field: { type, min, max, re, enum, optional } }. Unknown fields are dropped. */
export function validate(body, schema) {
  const out = {};
  for (const [k, rule] of Object.entries(schema)) {
    let v = body[k];
    if (v === undefined || v === null || v === "") {
      if (rule.optional) { if (rule.default !== undefined) out[k] = rule.default; continue; }
      throw new HttpError(400, `Missing ${rule.label || k}.`, "invalid");
    }
    if (rule.type === "string") {
      if (typeof v !== "string") throw new HttpError(400, `${rule.label || k} must be text.`, "invalid");
      v = v.trim();
      if (rule.min && v.length < rule.min) throw new HttpError(400, `${rule.label || k} is too short (at least ${rule.min} characters).`, "invalid");
      if (v.length > (rule.max || 500)) throw new HttpError(400, `${rule.label || k} is too long.`, "invalid");
      if (rule.re && !rule.re.test(v)) throw new HttpError(400, `${rule.label || k} is not valid.`, "invalid");
      if (rule.enum && !rule.enum.includes(v)) throw new HttpError(400, `${rule.label || k} is not allowed.`, "invalid");
    } else if (rule.type === "int") {
      if (!Number.isInteger(v) || v < (rule.min ?? -Infinity) || v > (rule.max ?? Infinity)) throw new HttpError(400, `${rule.label || k} is not valid.`, "invalid");
    } else if (rule.type === "bool") {
      if (typeof v !== "boolean") throw new HttpError(400, `${rule.label || k} must be true or false.`, "invalid");
    }
    out[k] = v;
  }
  return out;
}

export const EMAIL_RE = /^[^\s@<>"']{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
export const now = () => new Date().toISOString();
export const newId = (p) => p + "_" + randomId(12);

export function clientIp(req) {
  return req.headers.get("CF-Connecting-IP") || req.headers.get("X-Forwarded-For")?.split(",")[0].trim() || "local";
}
export async function ipHash(req, env) {
  return (await sha256Hex((env.IP_HASH_SALT || "dev-salt") + "|" + clientIp(req))).slice(0, 24);
}

/** Fixed-window rate limit stored in D1. Throws 429 when the limit is passed. */
export async function rateLimit(env, key, limit, windowSec) {
  const win = Math.floor(Date.now() / 1000 / windowSec);
  const row = await env.DB.prepare(
    "INSERT INTO rate_limits(key, window_start, count) VALUES(?1, ?2, 1) ON CONFLICT(key) DO UPDATE SET " +
    "count = CASE WHEN rate_limits.window_start = excluded.window_start THEN rate_limits.count + 1 ELSE 1 END, window_start = excluded.window_start RETURNING count"
  ).bind(key, win).first();
  if (row && row.count > limit) throw new HttpError(429, "Too many attempts. Wait a few minutes and try again.", "rate_limited");
}

export async function securityEvent(env, { type, orgId = null, userId = null, detail = "", req = null }) {
  await env.DB.prepare("INSERT INTO security_events(id, ts, org_id, user_id, type, detail, ip_hash) VALUES(?,?,?,?,?,?,?)")
    .bind(newId("se"), now(), orgId, userId, type, String(detail).slice(0, 500), req ? await ipHash(req, env) : null).run();
}
