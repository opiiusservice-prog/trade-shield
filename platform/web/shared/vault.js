// Encryption at rest for the local vault and for backup files.
// Design (see SECURITY.md):
//   password --PBKDF2-SHA256 (600,000 iterations, 16-byte random salt)--> key-encryption key (AES-256-GCM, never stored)
//   random data key (AES-256-GCM) is wrapped by the key-encryption key; only the wrapped form is stored
//   every saved record is AES-256-GCM encrypted with the data key and a fresh 12-byte random IV
// The password and the raw keys are never written anywhere. After unlocking, the data key exists only as a
// non-extractable CryptoKey in memory, and it is dropped when the app locks.
import { subtle, utf8, fromUtf8, b64, unb64, randomBytes, canonical } from "./cryptoutil.js";

export const PBKDF2_ITERATIONS = 600000;
export const MIN_PASSWORD = 12;

async function deriveKek(password, salt, iterations) {
  const base = await subtle.importKey("raw", utf8(password.normalize("NFKC")), "PBKDF2", false, ["deriveKey"]);
  return subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, base, { name: "AES-GCM", length: 256 }, false, ["wrapKey", "unwrapKey"]);
}

export function passwordProblems(pw) {
  const p = String(pw || "");
  const out = [];
  if (p.length < MIN_PASSWORD) out.push(`Use at least ${MIN_PASSWORD} characters.`);
  if (/^(.)\1+$/.test(p)) out.push("Do not repeat one character.");
  if (/^(password|passw0rd|123456|qwerty|letmein|tradeshield)/i.test(p)) out.push("Avoid common passwords.");
  return out;
}

/** Create a new vault header and an unlocked data key. */
export async function createVault(password, iterations = PBKDF2_ITERATIONS) {
  const probs = passwordProblems(password);
  if (probs.length) throw new Error(probs.join(" "));
  const salt = randomBytes(16), iv = randomBytes(12);
  const kek = await deriveKek(password, salt, iterations);
  const tmp = await subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
  const wrapped = await subtle.wrapKey("raw", tmp, kek, { name: "AES-GCM", iv });
  const header = { v: 1, kdf: { alg: "PBKDF2-SHA256", iterations, salt: b64(salt) }, wrap: { alg: "AES-256-GCM", iv: b64(iv), key: b64(wrapped) }, created: new Date().toISOString() };
  const key = await unlockVault(header, password);   // re-import as non-extractable; the extractable copy is dropped
  return { header, key };
}

async function unwrap(header, password, extractable) {
  const kek = await deriveKek(password, unb64(header.kdf.salt), header.kdf.iterations);
  return subtle.unwrapKey("raw", unb64(header.wrap.key), kek, { name: "AES-GCM", iv: unb64(header.wrap.iv) },
    { name: "AES-GCM", length: 256 }, extractable, ["encrypt", "decrypt"]);
}

/** Returns the data key, or throws "Wrong password" (AES-GCM authentication fails on a wrong password). */
export async function unlockVault(header, password) {
  try { return await unwrap(header, password, false); } catch { throw new Error("Wrong password"); }
}

/** Re-wrap the same data key under a new password. Existing encrypted records stay valid. */
export async function changeVaultPassword(header, oldPassword, newPassword, iterations = PBKDF2_ITERATIONS) {
  const probs = passwordProblems(newPassword);
  if (probs.length) throw new Error(probs.join(" "));
  let raw;
  try { raw = await unwrap(header, oldPassword, true); } catch { throw new Error("Wrong password"); }
  const salt = randomBytes(16), iv = randomBytes(12);
  const kek = await deriveKek(newPassword, salt, iterations);
  const wrapped = await subtle.wrapKey("raw", raw, kek, { name: "AES-GCM", iv });
  return { ...header, kdf: { alg: "PBKDF2-SHA256", iterations, salt: b64(salt) }, wrap: { alg: "AES-256-GCM", iv: b64(iv), key: b64(wrapped) }, changed: new Date().toISOString() };
}

/** Encrypt any JSON value. `aad` (additional authenticated data) binds the ciphertext to its purpose, e.g. "state". */
export async function encryptJSON(key, value, aad = "") {
  const iv = randomBytes(12);
  const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8(aad) }, key, utf8(JSON.stringify(value)));
  return { iv: b64(iv), ct: b64(ct) };
}
export async function decryptJSON(key, box, aad = "") {
  const pt = await subtle.decrypt({ name: "AES-GCM", iv: unb64(box.iv), additionalData: utf8(aad) }, key, unb64(box.ct));
  return JSON.parse(fromUtf8(pt));
}

// ---------- encrypted backup files ----------
export const BACKUP_FORMAT = "hugo-trade-shield-backup";

/** Make an encrypted backup file (a JSON string). The backup password is separate from the vault password. */
export async function makeBackup(payload, password, meta = {}, iterations = PBKDF2_ITERATIONS) {
  const probs = passwordProblems(password);
  if (probs.length) throw new Error(probs.join(" "));
  const salt = randomBytes(16), iv = randomBytes(12);
  const base = await subtle.importKey("raw", utf8(password.normalize("NFKC")), "PBKDF2", false, ["deriveKey"]);
  const key = await subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const header = { format: BACKUP_FORMAT, v: 2, created: new Date().toISOString(), app: meta.app || "", org: meta.org || "",
    kdf: { alg: "PBKDF2-SHA256", iterations, salt: b64(salt) }, cipher: { alg: "AES-256-GCM", iv: b64(iv) } };
  const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8(canonical(header)) }, key, utf8(JSON.stringify(payload)));
  return JSON.stringify({ ...header, data: b64(ct) });
}

/** Decrypt a backup file. Throws a plain-language error for a wrong file, a wrong password or a damaged file. */
export async function openBackup(text, password) {
  let doc;
  try { doc = JSON.parse(text); } catch { throw new Error("This file is not a Trade Shield backup."); }
  if (!doc || doc.format !== BACKUP_FORMAT || doc.v !== 2 || !doc.kdf || !doc.cipher || typeof doc.data !== "string") throw new Error("This file is not a Trade Shield encrypted backup.");
  if (!(doc.kdf.iterations >= 1000 && doc.kdf.iterations <= 10000000)) throw new Error("This backup has unsupported settings.");
  const { data, ...header } = doc;
  const base = await subtle.importKey("raw", utf8(String(password).normalize("NFKC")), "PBKDF2", false, ["deriveKey"]);
  const key = await subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: unb64(header.kdf.salt), iterations: header.kdf.iterations }, base, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  let pt;
  try { pt = await subtle.decrypt({ name: "AES-GCM", iv: unb64(header.cipher.iv), additionalData: utf8(canonical(header)) }, key, unb64(data)); }
  catch { throw new Error("Wrong backup password, or the file was changed or damaged."); }
  return { header, payload: JSON.parse(fromUtf8(pt)) };
}
