// Server signing keys. They live ONLY in Cloudflare secret storage (wrangler secret put ...), never in the repository,
// the browser, build artefacts or public files. Three separate keys so one purpose cannot be used for another:
//   ENTITLEMENT_SIGNING_KEY  signs short-lived entitlement tokens (what plan an organisation has, on which device)
//   DATASET_SIGNING_KEY      signs dataset release manifests
//   AUDIT_SIGNING_KEY        signs audit-anchor receipts
// Each secret is a private JWK (ECDSA P-256) as JSON text. Create them with: node platform/tools/make-keys.mjs
import { importPrivateJwk, keyId } from "../../web/shared/cryptoutil.js";
import { HttpError } from "./http.js";

const cache = new Map();

export async function signingKey(env, name) {
  const raw = env[name];
  if (!raw) throw new HttpError(500, "Server is not configured.", "config");
  if (cache.has(raw)) return cache.get(raw);
  let jwk;
  try { jwk = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { throw new HttpError(500, "Server is not configured.", "config"); }
  const pub = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
  const v = { key: await importPrivateJwk(jwk), kid: await keyId(pub), publicJwk: pub };
  cache.set(raw, v);
  return v;
}

export async function publicKeys(env) {
  const out = {};
  for (const [label, name] of [["entitlement", "ENTITLEMENT_SIGNING_KEY"], ["dataset", "DATASET_SIGNING_KEY"], ["audit", "AUDIT_SIGNING_KEY"]]) {
    const k = await signingKey(env, name);
    out[label] = { ...k.publicJwk, kid: k.kid };
  }
  return out;
}
