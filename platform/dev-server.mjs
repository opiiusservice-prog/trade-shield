// Runs the whole product on this PC:  npm run dev   ->  http://localhost:8787
//   - the web app (platform/web) with the same security headers Cloudflare will send (platform/web/_headers)
//   - the API: the real Worker code (platform/worker/src) with a local SQLite database instead of D1
//   - publishes the newest dataset release from pipeline/out/ if the local server has none yet
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { handle } from "./worker/src/index.js";
import { localEnv, ROOT } from "./dev/env.mjs";

const PORT = Number(process.env.PORT || 8787);
const WEB = path.join(ROOT, "platform", "web");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json",
  ".csv": "text/csv; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8" };

function staticHeaders() {
  const text = fs.readFileSync(path.join(WEB, "_headers"), "utf8");
  const h = {};
  let on = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\S/.test(line)) on = line.trim() === "/*";
    else if (on && line.includes(":")) { const i = line.indexOf(":"); h[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
  }
  delete h["Strict-Transport-Security"];   // not on plain http://localhost
  return h;
}

export async function publishLatest(env, log = console.log) {
  const cur = await env.DB.prepare("SELECT version FROM dataset_releases WHERE status = 'current'").first();
  const latestFile = path.join(ROOT, "pipeline", "out", "latest.json");
  if (!fs.existsSync(latestFile)) { if (!cur) log("No dataset yet. Run: python pipeline/build.py"); return; }
  const { version } = JSON.parse(fs.readFileSync(latestFile, "utf8"));
  if (cur && cur.version === version) return;
  const dir = path.join(ROOT, "pipeline", "out", version);
  const bytes = fs.readFileSync(path.join(dir, "dataset.json"));
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  const auth = { Authorization: `Bearer ${env.PIPELINE_TOKEN}` };
  let r = await handle(new Request(`http://localhost/api/pipeline/releases/${version}/dataset`, { method: "PUT", headers: auth, body: bytes }), env);
  if (r.status !== 201) { log("dataset upload failed", await r.text()); return; }
  r = await handle(new Request("http://localhost/api/pipeline/releases", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ manifest }) }), env);
  log(r.status === 201 ? `Published dataset release ${version} (${manifest.dataset.record_count} records) to the local server.` : `Release not published: ${await r.text()}`);
}

/** Start the local server. Tests pass their own `env` (fresh in-memory database) and `quiet`. */
export async function start(port = PORT, { env: given, quiet = false } = {}) {
  const env = given || (await localEnv(port));
  await publishLatest(env, quiet ? () => {} : console.log);
  const sh = staticHeaders();
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://localhost:${port}`);
      if (url.pathname.startsWith("/api/")) {
        const body = ["GET", "HEAD"].includes(req.method) ? undefined : Readable.toWeb(req);
        const r = await handle(new Request(url, { method: req.method, headers: req.headers, body, duplex: "half" }), env);
        const headers = {};
        r.headers.forEach((v, k) => { headers[k] = k === "set-cookie" ? r.headers.getSetCookie() : v; });
        res.writeHead(r.status, headers);
        if (r.body) for await (const chunk of r.body) res.write(chunk);
        return res.end();
      }
      let p = decodeURIComponent(url.pathname);
      if (p === "/") p = "/index.html";
      if (p === "/admin" || p === "/admin/") p = "/admin.html";
      const file = path.resolve(WEB, "." + p);
      if (!file.startsWith(WEB) || p.includes("..") || path.basename(file).startsWith("_") || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404, { ...sh, "Content-Type": "text/plain" }); return res.end("Not found");
      }
      res.writeHead(200, { ...sh, "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-cache" });
      fs.createReadStream(file).pipe(res);
    } catch (e) {
      console.error(e);
      res.writeHead(500); res.end("Server error");
    }
  });
  await new Promise((ok) => server.listen(port, "127.0.0.1", ok));
  if (!quiet) console.log(`Hugo Trade Shield is running: http://localhost:${port}   (admin console: http://localhost:${port}/admin)`);
  return { server, env };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) start();
