// Talks to the control-plane API (same origin). Customer screening records are never sent here.
export class ApiError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}

export async function api(method, path, body) {
  let r;
  try {
    r = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: body !== undefined ? { "Content-Type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
  } catch {
    throw new ApiError(0, "Cannot reach the Trade Shield server. You can keep working offline; changes are saved on this device.", "offline");
  }
  let data = null;
  try { data = await r.json(); } catch {}
  if (!r.ok) throw new ApiError(r.status, data?.error || `Server error (${r.status}).`, data?.code || "error");
  return data;
}
export const get = (p) => api("GET", p);
export const post = (p, b = {}) => api("POST", p, b);
export const patch = (p, b = {}) => api("PATCH", p, b);
export const del = (p) => api("DELETE", p);

export async function getBytes(path) {
  const r = await fetch(path, { credentials: "same-origin" });
  if (!r.ok) throw new ApiError(r.status, `Download failed (${r.status}).`, "download");
  return new Uint8Array(await r.arrayBuffer());
}

let reported = 0;
/** Report an app error to OPIIUS: only the message and code location, never screening data. */
export function reportError(message, location) {
  if (reported++ > 5) return;
  fetch("/api/errors", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: String(message).slice(0, 480), location: String(location || "").slice(0, 280), appVersion: "2.0.0" }) }).catch(() => {});
}
