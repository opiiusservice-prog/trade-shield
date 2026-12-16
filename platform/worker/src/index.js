// Cloudflare Worker entry point for the Hugo Trade Shield control plane.
// Bindings (wrangler.toml): DB (D1), DATASETS (R2). Secrets: see DEPLOYMENT.md.
import { ROUTES } from "./routes.js";
import { HttpError, json, checkCsrf, withSecurityHeaders } from "./http.js";
import { loadSession } from "./auth.js";
import { checkSources } from "./sources.js";
import { randomId } from "../../web/shared/cryptoutil.js";

const compiled = ROUTES.map(([method, path, handler, opts = {}]) => {
  const names = [];
  const re = new RegExp("^" + path.replace(/:([a-zA-Z]+)/g, (_, n) => { names.push(n); return "([A-Za-z0-9._-]{1,100})"; }) + "$");
  return { method, re, names, handler, opts };
});

export async function handle(req, env) {
  const url = new URL(req.url);
  const reqId = randomId(8);
  try {
    let route = null, params = {}, pathMatched = false;
    for (const r of compiled) {
      const m = r.re.exec(url.pathname);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== req.method) continue;
      route = r; r.names.forEach((n, i) => (params[n] = m[i + 1]));
      break;
    }
    if (!route) throw new HttpError(pathMatched ? 405 : 404, pathMatched ? "Method not allowed." : "Not found.", "not_found");
    const auth = route.opts.auth || "session";
    if (auth !== "pipeline" && route.opts.csrf !== false) checkCsrf(req, env);
    const sess = auth === "none" || auth === "pipeline" ? null : await loadSession(env, req);
    if (auth === "session" && !sess && route.handler.name !== "logout") throw new HttpError(401, "Please sign in.", "unauthenticated");
    return withSecurityHeaders(await route.handler(req, env, sess, params), env);
  } catch (e) {
    if (e instanceof HttpError) return withSecurityHeaders(json({ error: e.message, code: e.code, requestId: reqId }, e.status), env);
    console.error("request failed", reqId, req.method, url.pathname, e && e.stack ? e.stack : e);     // details stay in server logs
    return withSecurityHeaders(json({ error: "Something went wrong on our side. Please try again.", code: "server_error", requestId: reqId }, 500), env);
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) return handle(req, env);
    // everything else is the static app, served by Cloudflare Pages/Workers static assets
    if (env.ASSETS) return env.ASSETS.fetch(req);
    return new Response("Not found", { status: 404 });
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(checkSources(env));
  },
};
