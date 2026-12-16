// Builds a local "env" (the bindings and secrets a Cloudflare Worker receives) for the dev server and the tests.
// Development secrets are generated once into .dev/secrets.json, which is git-ignored and never published.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1Shim, R2Shim } from "./shims.mjs";
import { generateSigningKey, b64url, randomBytes } from "../web/shared/cryptoutil.js";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const MIGRATIONS = path.join(ROOT, "platform", "worker", "migrations");

export async function makeSecrets() {
  return {
    ENTITLEMENT_SIGNING_KEY: JSON.stringify((await generateSigningKey()).privateJwk),
    DATASET_SIGNING_KEY: JSON.stringify((await generateSigningKey()).privateJwk),
    AUDIT_SIGNING_KEY: JSON.stringify((await generateSigningKey()).privateJwk),
    PIPELINE_TOKEN: b64url(randomBytes(32)),
    IP_HASH_SALT: b64url(randomBytes(16)),
  };
}

export async function devSecrets(dir = path.join(ROOT, ".dev")) {
  const file = path.join(dir, "secrets.json");
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, "utf8"));
  fs.mkdirSync(dir, { recursive: true });
  const s = await makeSecrets();
  fs.writeFileSync(file, JSON.stringify(s, null, 2));
  return s;
}

/** In-memory environment for tests: fresh database and storage each time. */
export async function testEnv(extra = {}) {
  const DB = new D1Shim(":memory:");
  DB.migrate(MIGRATIONS);
  return { DB, DATASETS: new R2Shim(null), APP_ORIGIN: "http://localhost:8787", SIGNUP_MODE: "open", ...(await makeSecrets()), ...extra };
}

export async function localEnv(port) {
  const DB = new D1Shim(path.join(ROOT, ".dev", "dev.sqlite"));
  DB.migrate(MIGRATIONS);
  return { DB, DATASETS: new R2Shim(path.join(ROOT, ".dev", "r2")), APP_ORIGIN: `http://localhost:${port}`, SIGNUP_MODE: "open", ...(await devSecrets()) };
}
