# Architecture

## Three parts

```
 official sources ──► pipeline (Python, run by OPIIUS) ──► Worker API (Cloudflare) ──► browser app (customer device)
 OFAC, CSL, UK, EU,     download, validate, hash,            accounts, orgs, roles,       encrypted workspace,
 UN, Canada             detect anomalies, build release      entitlements, signs           screening engine, review,
                                                              releases and anchors          reports, backups
```

1. **Pipeline** (`pipeline/`): stdlib Python. One adapter per source (`adapters.py`). Downloads each file from the authority,
   records SHA-256, size, retrieval time and the source's own publication date when the source states one, parses it,
   validates record counts, refuses suspicious drops/rises (>20% drop, >60% rise) unless an operator accepts them, keeps the
   last valid copy of every source and marks it “failed, using last valid” when a refresh fails. Output: `pipeline/out/<version>/dataset.json` + `manifest.json`.
   A release is refused if it has fewer than 15,000 records or 2+ sources unavailable.
2. **Worker** (`platform/worker/`): one Cloudflare Worker with D1 (SQLite) and R2. Holds accounts, organisations, memberships,
   sessions, invitations, devices, entitlements, audit-anchor hashes, dataset releases, source checks, security events, error reports,
   rate limits, billing events, checkout records and password-reset hashes. **No customer screening records.** Signs three kinds of things with three separate keys:
   entitlement tokens, dataset manifests, audit-anchor receipts.
3. **Browser app** (`platform/web/`): no build step, plain ES modules, strict Content Security Policy (`script-src 'self'`, no inline script).
   The same pure modules in `platform/web/shared/` run in the browser, the Worker and the Node tests.

## Trust boundaries

| Question | Who decides | How |
|---|---|---|
| Is this organisation on a pilot / paid / expired / suspended? | Server only | `orgState()` from D1; the browser receives a 72-hour ES256 token and verifies it with the public key |
| What role does this person have? | Server only | From D1 memberships, put in the signed token; team, devices, anchors, admin endpoints re-check on every call |
| Is this dataset genuine? | Server signs, browser verifies | ECDSA P-256 signature over the manifest + SHA-256 of the dataset bytes, checked on every load (cached copies too) |
| Was the activity record rewritten? | Browser chain + server receipts | Each event hashes the previous one; the head is sent to the server, which refuses a shorter or different chain at the same sequence (409) and signs a receipt |
| Customer records | Customer's device only | AES-256-GCM in IndexedDB; key derived from the workspace password (PBKDF2-SHA256, 600,000 iterations) and kept non-extractable in memory |

## Matching engine (`platform/web/shared/engine.js`, version 2.1.0)

- Normalises names: Unicode folding, Cyrillic and Greek transliteration, accents, punctuation, legal-form words (also when their letters are scrambled), common trade words weigh less.
- Candidate lookup by the first two letters and the 1st+3rd letters of each distinctive word, plus spelling-variant groups (Mohammed/Muhammad…).
- Word-by-word Jaro-Winkler; a word less than 80% similar counts as not found. People: extra listed words (middle names) cost less. Companies/vessels: both names weigh equally, except a typed name found whole inside a longer listed name still alerts.
- Exact identifiers (IMO, email, website domain, phone, registration, SWIFT) alert regardless of the name.
- Thresholds: review 88%, strong 95% (organisation can change review between 80% and 97%).
- Output per match: band, match type (exact / normalised / fuzzy / identifier), matching / conflicting / not-comparable fields and plain-language explanation.

## Workflow data (`platform/web/shared/workspace.js`, `cases.js`)

Parties → screenings → one review case per (party, listed record). Statuses: new, under review, awaiting information, escalated,
false positive, confirmed match, closed, plus reopen. Confirmed match needs a reviewer role, a 20-character note, evidence and an explicit tick.
A false positive is not re-opened while neither the party details nor the listed record change. Re-screening runs automatically when a new
dataset version arrives and records new, removed and changed matches. Every change is an audit event.

## Files

```
pipeline/           adapters.py build.py common.py tests/
platform/web/       index.html admin.html app.css _headers  app/ (page code)  shared/ (engine, crypto, workflow)
platform/worker/    src/ (routes, auth, entitlements, dodo, mail, sources, keys, http)  migrations/  wrangler.toml
platform/dev/       local D1/R2 shims and dev environment      platform/dev-server.mjs
platform/tools/     make-keys, create-admin, publish-release, secret-scan, false-positive-corpus
platform/tests/     unit/ integration/ e2e/ fixtures/
```
