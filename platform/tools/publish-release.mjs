// Uploads the newest pipeline release (pipeline/out/latest.json) to a Trade Shield server, which checks it and signs it.
//   $env:TS_PIPELINE_TOKEN = "<token>"; node platform/tools/publish-release.mjs --server https://<your worker or domain>
// The server refuses a release whose hash does not match, whose record count drops sharply, or that is older than the current one.
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "../dev/env.mjs";

const i = process.argv.indexOf("--server");
const server = (i > 0 ? process.argv[i + 1] : process.env.TS_SERVER || "").replace(/\/+$/, "");
const token = process.env.TS_PIPELINE_TOKEN;
if (!/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(server) || !token) {
  console.error("Usage: set TS_PIPELINE_TOKEN, then: node platform/tools/publish-release.mjs --server https://your-server   (https required except localhost)");
  process.exit(1);
}
const out = process.env.TS_PIPELINE_OUT || path.join(ROOT, "pipeline", "out");
const { version } = JSON.parse(fs.readFileSync(path.join(out, "latest.json"), "utf8"));
const dir = path.join(out, version);
const bytes = fs.readFileSync(path.join(dir, "dataset.json"));
const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
const auth = { Authorization: `Bearer ${token}` };

console.log(`Uploading ${version}: ${manifest.dataset.record_count} records, ${(bytes.length / 1e6).toFixed(1)} MB`);
let r = await fetch(`${server}/api/pipeline/releases/${encodeURIComponent(version)}/dataset`, { method: "PUT", headers: auth, body: bytes });
if (r.status !== 201) { console.error("Dataset upload refused:", r.status, await r.text()); process.exit(2); }
r = await fetch(`${server}/api/pipeline/releases`, { method: "POST", headers: { ...auth, "Content-Type": "application/json", Origin: server }, body: JSON.stringify({ manifest }) });
const body = await r.text();
if (r.status !== 201) { console.error("Release refused:", r.status, body); process.exit(3); }
console.log(`Published and signed: ${version}`);
