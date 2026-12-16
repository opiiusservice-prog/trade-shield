// Creates the production server secrets: three ECDSA P-256 signing keys, the pipeline token and the IP-hash salt.
// The file is written OUTSIDE the repository (default: %USERPROFILE%\trade-shield-secrets\). Nothing secret is printed.
//   node platform/tools/make-keys.mjs                 -> writes the file and prints the commands to load it into Cloudflare
//   node platform/tools/make-keys.mjs --out <folder>
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeSecrets, ROOT } from "../dev/env.mjs";
import { keyId } from "../web/shared/cryptoutil.js";

const i = process.argv.indexOf("--out");
const dir = path.resolve(i > 0 ? process.argv[i + 1] : path.join(os.homedir(), "trade-shield-secrets"));
if (dir.toLowerCase().startsWith(ROOT.toLowerCase())) { console.error("Refusing to write secrets inside the repository folder. Choose a folder outside it."); process.exit(1); }
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `secrets-${new Date().toISOString().slice(0, 10)}.json`);
if (fs.existsSync(file)) { console.error(`${file} already exists. Delete or move it first; existing keys are never overwritten.`); process.exit(1); }
const s = await makeSecrets();
fs.writeFileSync(file, JSON.stringify(s, null, 2), { mode: 0o600 });

console.log(`Secrets written to ${file}`);
console.log("Keep this file private (password manager or encrypted drive). Never commit it, email it or paste it into chat.\n");
for (const k of ["ENTITLEMENT_SIGNING_KEY", "DATASET_SIGNING_KEY", "AUDIT_SIGNING_KEY"]) {
  const j = JSON.parse(s[k]);
  console.log(`${k.padEnd(24)} key id ${await keyId(j)} (public part only)`);
}
console.log("\nLoad them into Cloudflare (PowerShell, from platform/worker):");
console.log(`  $s = Get-Content "${file}" -Raw | ConvertFrom-Json`);
for (const k of Object.keys(s)) console.log(`  $s.${k} | npx wrangler secret put ${k}`);
console.log("\nThe pipeline also needs PIPELINE_TOKEN (GitHub: Settings → Secrets → Actions → TS_PIPELINE_TOKEN).");
