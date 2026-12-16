// Scheduled source checks (Cloudflare Cron Trigger). The Worker does NOT download and parse whole lists (that is the
// pipeline's job, in pipeline/). It checks that each official source answers and whether it changed (Last-Modified /
// ETag), and records it, so the admin console can show source health and a stale-release warning.
import { now, newId, securityEvent } from "./http.js";

export const SOURCE_URLS = [
  ["ofac_sdn", "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML"],
  ["ofac_cons", "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/CONSOLIDATED.XML"],
  ["us_csl", "https://data.trade.gov/downloadable_consolidated_screening_list/v1/consolidated.csv"],
  ["uk_fcdo", "https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.csv"],
  ["eu_fsf", "https://webgate.ec.europa.eu/fsd/fsf/public/files/csvFullSanctionsList_1_1/content?token=dG9rZW4tMjAxNw"],
  ["un_sc", "https://scsanctions.un.org/resources/xml/en/consolidated.xml"],
  ["ca_sema", "https://www.international.gc.ca/world-monde/assets/office_docs/international_relations-relations_internationales/sanctions/sema-lmes.xml"],
];

export async function checkSources(env, fetchImpl = fetch) {
  const results = [];
  for (const [id, url] of SOURCE_URLS) {
    let row = { ok: 0, http_status: null, last_modified: null, etag: null, error: null };
    try {
      const r = await fetchImpl(url, { headers: { Range: "bytes=0-1023", "User-Agent": "HugoTradeShield-SourceMonitor/2.0" }, redirect: "follow", signal: AbortSignal.timeout(20000) });
      row = { ok: r.ok ? 1 : 0, http_status: r.status, last_modified: r.headers.get("Last-Modified"), etag: r.headers.get("ETag"), error: r.ok ? null : `HTTP ${r.status}` };
      try { await r.body?.cancel(); } catch {}
    } catch (e) { row.error = String(e?.message || e).slice(0, 200); }
    const prev = await env.DB.prepare("SELECT last_modified, etag FROM source_checks WHERE source_id = ? AND ok = 1 ORDER BY checked_at DESC LIMIT 1").bind(id).first();
    const changed = prev && row.ok && ((row.last_modified && row.last_modified !== prev.last_modified) || (row.etag && row.etag !== prev.etag)) ? 1 : 0;
    await env.DB.prepare("INSERT INTO source_checks(id, source_id, url, checked_at, ok, http_status, last_modified, etag, changed, error) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .bind(newId("sc"), id, url, now(), row.ok, row.http_status, row.last_modified, row.etag, changed, row.error).run();
    results.push({ id, ...row, changed });
  }
  // keep 30 days of checks
  await env.DB.prepare("DELETE FROM source_checks WHERE checked_at < ?").bind(new Date(Date.now() - 30 * 864e5).toISOString()).run();
  const cur = await env.DB.prepare("SELECT version, activated_at FROM dataset_releases WHERE status = 'current'").first();
  if (!cur || Date.now() - Date.parse(cur.activated_at) > 36 * 3600e3) {
    await securityEvent(env, { type: "ops.dataset_release_stale", detail: cur ? `current release ${cur.version} activated ${cur.activated_at}` : "no release published" });
  }
  return results;
}
