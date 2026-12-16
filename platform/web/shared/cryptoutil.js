// Small helpers around the standard Web Crypto API (available in browsers, Node 20+ and Cloudflare Workers).
// No home-made cryptography: only SHA-256, PBKDF2, AES-256-GCM, HMAC-SHA256 and ECDSA P-256 from the platform.
export const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder(), dec = new TextDecoder();

export const utf8 = (s) => enc.encode(s);
export const fromUtf8 = (b) => dec.decode(b);

export function b64(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
}
export function unb64(str) {
  const s = atob(String(str));
  const u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u;
}
export const b64url = (bytes) => b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const unb64url = (s) => unb64(String(s).replace(/-/g, "+").replace(/_/g, "/") + "===".slice((String(s).length + 3) % 4));
export const hex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");
export const randomBytes = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));
export const randomId = (n = 16) => b64url(randomBytes(n));

export async function sha256Hex(data) {
  return hex(await subtle.digest("SHA-256", typeof data === "string" ? utf8(data) : data));
}

/** Canonical JSON: object keys sorted, no whitespace. The same value always gives the same bytes, so hashes and signatures are stable. */
export function canonical(v) {
  if (v === null || typeof v !== "object") {
    if (typeof v === "number" && !Number.isFinite(v)) throw new Error("non-finite number");
    return JSON.stringify(v === undefined ? null : v);
  }
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  return "{" + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
}

/** Constant-time comparison of two strings of equal length (used for tokens and signatures). */
export function safeEqual(a, b) {
  a = String(a); b = String(b);
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

// ---------- ECDSA P-256 signatures over canonical JSON ----------
const ECDSA = { name: "ECDSA", namedCurve: "P-256" };
const SIGN = { name: "ECDSA", hash: "SHA-256" };
export const importPublicJwk = (jwk) => subtle.importKey("jwk", { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, ECDSA, false, ["verify"]);
export const importPrivateJwk = (jwk) => subtle.importKey("jwk", jwk, ECDSA, false, ["sign"]);
export async function generateSigningKey() {
  const kp = await subtle.generateKey(ECDSA, true, ["sign", "verify"]);
  const priv = await subtle.exportKey("jwk", kp.privateKey);
  const pub = await subtle.exportKey("jwk", kp.publicKey);
  return { privateJwk: priv, publicJwk: { kty: pub.kty, crv: pub.crv, x: pub.x, y: pub.y } };
}
export async function signObject(privateKey, obj) {
  return b64url(await subtle.sign(SIGN, privateKey, utf8(canonical(obj))));
}
export async function verifyObject(publicKey, obj, sig) {
  try { return await subtle.verify(SIGN, publicKey, unb64url(sig), utf8(canonical(obj))); } catch { return false; }
}
/** Key id: first 16 hex chars of SHA-256 of the canonical public JWK. */
export const keyId = async (pubJwk) => (await sha256Hex(canonical({ crv: pubJwk.crv, kty: pubJwk.kty, x: pubJwk.x, y: pubJwk.y }))).slice(0, 16);

// ---------- compact signed tokens (JWT-style, ES256) ----------
export async function signToken(privateKey, kid, payload) {
  const head = b64url(utf8(JSON.stringify({ alg: "ES256", typ: "JWT", kid })));
  const body = b64url(utf8(JSON.stringify(payload)));
  const sig = b64url(await subtle.sign(SIGN, privateKey, utf8(head + "." + body)));
  return `${head}.${body}.${sig}`;
}
/** Verify an ES256 token; returns the payload or null. Expiry is checked against `nowSec` (seconds). */
export async function verifyToken(publicKey, token, nowSec = Math.floor(Date.now() / 1000)) {
  try {
    const [h, b, s] = String(token).split(".");
    if (!h || !b || !s) return null;
    const head = JSON.parse(fromUtf8(unb64url(h)));
    if (head.alg !== "ES256") return null;
    if (!(await subtle.verify(SIGN, publicKey, unb64url(s), utf8(h + "." + b)))) return null;
    const p = JSON.parse(fromUtf8(unb64url(b)));
    if (typeof p.exp !== "number" || p.exp < nowSec) return null;
    return p;
  } catch { return null; }
}
