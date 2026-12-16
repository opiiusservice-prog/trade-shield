# Stage 1 — Audit of the existing Hugo Trade Shield (16 Dec 2026)

Audited: branch `main` at commit `7e7d949` of `opiiusservice-prog/trade-shield`, plus the local
source folder `Desktop\code claude\trade-shield\` (the git repo only holds the *built* site; the
list builder, tests and licence tool lived outside git).

## 1. What actually exists

| Part | Where | What it really does |
|---|---|---|
| Free check page | `index.html`, `match.js`, `lists.json` (7.5 MB) | Name search in the browser against one bundled JSON file. |
| Desk app | `app/index.html`, `app/app.js`, `app/engine.js`, `app/pub.js` | Customer book, quick check, shipments, review drawer, "proof log", "certificate", JSON backup, licence key box. All data in IndexedDB, in plain text. |
| List builder | `build_index.py` (outside git) | Downloads US CSL, UN XML, UK CSV, EU CSV, Canada XML. Writes `lists.json` with a `built` date only. |
| Licence tool | `admin/keygen.mjs` (outside git) | ECDSA P-256 signed keys `TS1.payload.sig`; private key in `admin/private.jwk` (gitignored, never committed — verified across all commits). |
| Deployment | `PUBLISH.py` → copies files into `publish/` → `git push origin HEAD:main` → GitHub Pages | Manual, weekly. The GitHub Actions file was never pushed (token lacks `workflow` scope). |
| Tests | `test_engine.js` (36/36 pass), `test_match.js` (20/22 pass) | The two "failures" are real list aliases (`Mohammed Khan`, `David Lee` are aliases on official lists), so they show the false-positive problem, not a crash. |

Source coverage verified in code: US CSL (which already contains OFAC SDN and non-SDN lists plus
BIS and State lists), UN, UK (FCDO CSV), EU (public token CSV), Canada SEMA XML. **No direct OFAC
feed**: OFAC data arrives second-hand through the CSL.

## 2. Problems found (most serious first)

| # | Severity | Problem | Why it matters |
|---|---|---|---|
| 1 | Critical | **Freshness is not truthful.** If a download fails, `build_index.py` silently reuses the old file but stamps today's date as `built`. The app shows "Lists of <today>". | A customer can believe they screened against today's list when part of it is days or weeks old. |
| 2 | Critical | **Fuzzy name scores are presented as sanctions hits.** Score ≥ 0.95 → "On a sanctions list"; shipments say "Clear to proceed". | A similarity score is not an identity decision; "clear to proceed" reads like legal clearance. |
| 3 | High | **"Proof log" and "certificate" are freely editable.** Plain array in IndexedDB; restoring a backup replaces it wholesale; no integrity check. Named "proof" and "certificate". | Misleading. Anyone can rewrite history; documents look like official certificates. |
| 4 | High | **Customer data stored unencrypted** in IndexedDB and in backup files (plain JSON with every customer, note and decision). | A lost laptop or a forwarded backup file exposes the customer book. |
| 5 | High | **Licence is enforced only in the browser.** Signature cannot be forged (good), but: expiry uses the device clock (set the clock back), keys are not bound to a device or account, no revocation is possible, and a saved copy of the page can be edited to skip the check. | No server-side control of who may use the product. |
| 6 | Medium | **No provenance per source.** No source URL, retrieval time, hash, record count, publication date or validation result is recorded. No anomaly check (a half-empty file would be published). | Cannot show what was screened against, or detect a broken download. |
| 7 | Medium | **No dataset signature.** `lists.json` integrity relies only on GitHub Pages HTTPS. | Acceptable on Pages; not enough once datasets move to separate storage. |
| 8 | Medium | **CSV export formula injection.** Values starting with `=`, `+`, `-`, `@` are written as-is. | Opening a log in Excel can run a formula planted in a party name. |
| 9 | Medium | **No clickjacking or header protection.** GitHub Pages cannot send headers; the meta CSP has `style-src 'unsafe-inline'` and no `frame-ancestors`. | Needs a host that sends real security headers (Cloudflare Pages `_headers`). |
| 10 | Low | **Unescaped ids from a restored backup** (`data-id="${p.id}"`). The strict `script-src 'self'` CSP blocks script execution, so impact is limited. | Defence in depth: restored data must be validated. |
| 11 | Low | Matching treats every identifier type the same; no conflict detection (different IMO / country / date of birth never lowers concern or explains a difference). | Reviewers get no "why" and no "what conflicts". |
| 12 | Low | No Unicode transliteration (Cyrillic input does not meet Latin list spellings and vice-versa). | Missed or weak matches for non-Latin names. |
| 13 | Info | Public page claims "A dated proof log for every check" and "A screening certificate for every shipment file". | Wording to change on the next public release (needs your approval because it changes the live site). |

## 3. Decisions taken for the rebuild

1. **Keep the live demo untouched.** The files at the repo root (`index.html`, `match.js`,
   `lists.json`, `app/`) stay exactly as they are on `main`. All new work goes on the
   `security-migration` branch in new folders (`platform/`, `pipeline/`, `docs/`).
2. **No framework, no build step for the browser app.** Plain ES modules, so the code stays
   readable and nothing breaks when a framework releases a new major version.
3. **One local command** (`npm run dev`) runs the whole product on your PC: the web app, the
   backend (same code as the Cloudflare Worker) and a local SQLite database standing in for D1.
4. **Pipeline stays in Python (stdlib only)** because the existing parsers already work against the
   real files; it gains provenance, validation, anomaly checks and rollback. Manifests are signed by
   the backend with a key that lives only in server secret storage.
