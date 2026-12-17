// Fails (exit 1) if anything that looks like a secret is tracked or staged in git, or sits in the public web folder.
//   npm run security:scan
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../dev/env.mjs";

const RULES = [
  ["private EC JWK", /"kty"\s*:\s*"EC"[^}]*"d"\s*:\s*"[A-Za-z0-9_-]{20,}"|"d"\s*:\s*"[A-Za-z0-9_-]{40,}"[^}]*"kty"\s*:\s*"EC"/s],
  ["PEM private key", /-----BEGIN (?:RSA |EC |ENCRYPTED )?PRIVATE KEY-----/],
  ["Stripe secret key", /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/],
  ["Webhook signing secret (Dodo / Standard Webhooks)", /\bwhsec_[A-Za-z0-9+/=]{16,}/],
  ["Dodo Payments API key", /\bdodo_(?:live|test)_[A-Za-z0-9_-]{12,}/],
  ["Resend API key", /\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,}/],
  ["Cloudflare API token", /\bCLOUDFLARE_API_TOKEN\s*[=:]\s*["']?[A-Za-z0-9_-]{30,}/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ["secret assignment", /\b(?:PIPELINE_TOKEN|IP_HASH_SALT|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET|DODO_PAYMENTS_API_KEY|DODO_PAYMENTS_WEBHOOK_KEY|RESEND_API_KEY)\s*[=:]\s*["'][A-Za-z0-9_+/=-]{16,}["']/],
];
const FORBIDDEN_PATHS = [/(^|\/)\.dev\//, /(^|\/)\.dev\.vars$/, /(^|\/)\.env(\.|$)/, /private\.jwk$/, /licences\.csv$/, /secrets?[-_.].*\.json$/i, /\.pem$/];
const ALLOW = [/^platform\/tools\/secret-scan\.mjs$/, /^platform\/tests\//];

const git = (...a) => execFileSync("git", a, { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
const files = new Set([...git("ls-files"), ...git("diff", "--cached", "--name-only")]);
for (const f of fs.readdirSync(path.join(ROOT, "platform", "web"), { recursive: true })) files.add(path.posix.join("platform/web", String(f).replace(/\\/g, "/")));

const found = [];
for (const f of files) {
  if (FORBIDDEN_PATHS.some((re) => re.test(f))) found.push([f, "file must never be committed"]);
  if (ALLOW.some((re) => re.test(f))) continue;
  const p = path.join(ROOT, f);
  if (!fs.existsSync(p) || fs.statSync(p).isDirectory() || fs.statSync(p).size > 5e6) continue;
  const text = fs.readFileSync(p, "utf8");
  for (const [label, re] of RULES) if (re.test(text)) found.push([f, label]);
}
if (found.length) {
  console.error("Possible secrets found:");
  for (const [f, why] of found) console.error(`  ${f}: ${why}`);
  process.exit(1);
}
console.log(`Secret scan passed: ${files.size} files checked, nothing found.`);
