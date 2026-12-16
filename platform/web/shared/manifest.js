// Dataset release manifests: what the dataset contains, where each source came from, and how fresh it is.
// A manifest is signed on the server with a key that never leaves server secret storage; the app checks the
// signature with the public key built into the app, then checks the dataset file's SHA-256 against the manifest.
import { importPublicJwk, verifyObject, sha256Hex } from "./cryptoutil.js";

export const MANIFEST_SCHEMA = "hugo-ts-manifest/1";
export const DATASET_SCHEMA = "hugo-ts-dataset/2";

/** Check the signature. Returns { ok, manifest, reason }. */
export async function verifySignedManifest(signed, publicJwks) {
  if (!signed || !signed.manifest || !signed.signature) return { ok: false, reason: "No signed manifest was received." };
  const m = signed.manifest;
  if (m.schema !== MANIFEST_SCHEMA) return { ok: false, reason: "Unknown manifest format." };
  const keys = Array.isArray(publicJwks) ? publicJwks : [publicJwks];
  for (const jwk of keys.filter(Boolean)) {
    if (signed.signature.kid && jwk.kid && jwk.kid !== signed.signature.kid) continue;
    if (await verifyObject(await importPublicJwk(jwk), m, signed.signature.sig)) return { ok: true, manifest: m, reason: "" };
  }
  return { ok: false, reason: "The manifest signature is not valid. The dataset was not loaded." };
}

/** Check downloaded dataset bytes against the manifest. */
export async function verifyDatasetBytes(bytes, manifest) {
  const got = await sha256Hex(bytes);
  return { ok: got === manifest.dataset.sha256, sha256: got };
}

const DAY = 864e5;
/**
 * How current is one source? Never "current" just because a download worked:
 *  - failed:  the latest refresh failed and the release carries the last valid copy (dated)
 *  - stale:   the copy in the release was retrieved longer ago than the source's expected update interval
 *  - current: retrieved within the expected interval and validated
 */
export function sourceFreshness(src, now = Date.now(), releaseGeneratedAt = null) {
  const retrieved = Date.parse(src.retrieved_at || "");
  const maxAge = (src.max_age_days || 3) * DAY;
  if (src.status === "failed_using_last_valid") return { status: "failed", text: `Latest refresh failed (${src.last_error || "unknown error"}). Using the copy retrieved ${fmt(src.retrieved_at)}.` };
  if (src.status === "unavailable") return { status: "failed", text: "Not available in this release." };
  if (!Number.isFinite(retrieved)) return { status: "unknown", text: "Retrieval time unknown." };
  if (now - retrieved > maxAge) return { status: "stale", text: `Potentially stale: retrieved ${fmt(src.retrieved_at)}, more than ${src.max_age_days || 3} day(s) ago.` };
  return { status: "current", text: `Retrieved ${fmt(src.retrieved_at)} and validated.` };
}
/** The release as a whole: stale if the app has not received a newer release for too long. */
export function releaseFreshness(manifest, now = Date.now()) {
  const gen = Date.parse(manifest.generated_at || "");
  if (!Number.isFinite(gen)) return { status: "unknown", text: "Release time unknown." };
  const days = (now - gen) / DAY;
  if (days > 3) return { status: "stale", text: `This dataset release is ${Math.floor(days)} days old. Newer data may exist.` };
  return { status: "current", text: `Released ${fmt(manifest.generated_at)}.` };
}
const fmt = (iso) => (iso ? String(iso).replace("T", " ").slice(0, 16) + " UTC" : "unknown");
