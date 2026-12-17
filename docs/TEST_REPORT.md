# Test report — 17 December 2026

All results below were produced on Rishi's Windows 11 PC (Node 24.17, Python, Chrome) on 16–17 Dec 2026, branch `security-migration`.
Nothing was tested on Cloudflare, against Dodo Payments' real servers, or by a third party.

## Summary

| Suite | Command | Result |
|---|---|---|
| Unit + integration (engine, crypto, vault, backups, audit chain, importer, permissions, cases, workspace, API, auth, roles, entitlements, anchors, datasets, Dodo billing and webhooks, password reset, admin) | `npm test` | **82 / 82 pass** |
| End-to-end, real headless Chrome against the real Worker code and the real dataset | `npm run test:e2e` | **10 / 10 pass** (74 s) |
| Data pipeline (parsers, validation, anomaly refusal, cache fallback, rollback-safe swap) | `npm run test:pipeline` | **14 / 14 pass** |
| Secret scan of tracked files and the public web folder | `npm run security:scan` | **pass** (84 files) |
| Real pipeline run against all 7 official sources | `python pipeline/build.py` | release `2026.12.16.1234-52f0c030`, 46,108 records, all 7 sources |
| Manual browser walk-through (Claude's browser pane) | — | sign-up, vault, sample data, review, bulk import, shipment report, audit verification: worked; 2 bugs found and fixed (below) |

## End-to-end steps (all pass)

1. Start a pilot and create the encrypted workspace; vault contents in IndexedDB contain no plain text.
2. Screen one party: “Mahan Air” opens review cases; an ordinary name does not and says it is not a clearance.
3. Bulk import: errors, duplicates and unknown countries reported per row; valid rows imported and screened.
4. Review: a false positive needs a reason and note; a re-screen does not re-open it.
5. Shipment screening and its screening activity report; no clearance/certificate/compliance claims outside the limitations.
6. Activity record verifies; server anchor receipts are valid and match.
7. Expired pilot (changed on the server): app opens read-only, screening disabled, dataset endpoint returns 402.
8. Forgotten account password: reset link → new password → sign in again; the “forgot” screen says who to ask when email is off.
9. Removed device (changed on the server): app refuses to open the workspace.

## Billing and password reset (17 Dec)

- Webhook signature code reproduces the published Standard Webhooks example and refuses edited bodies, other secrets, unknown versions and deliveries older than 5 minutes.
- Test mode is forced unless live mode is requested, approved and used with a live key.
- Checkout sends the US$120 plan plus the US$6 setup fee (monthly only when the fee is paid or waived); the browser gets only the URL; Dodo errors become a plain message.
- Webhooks: activation, setup fee marked paid, one application per webhook-id, Dodo's current state wins over late events, on-hold → past due, cancel at period end keeps access, expiry blocks new permissions, unmatched payments logged, suspended accounts not reactivated.
- Reset links: hash-only storage, one use, expiry, sessions ended, owner-only for owners, admin endpoint hidden, same answer for unknown emails, per-email rate limit.

## Matching quality, measured on the real dataset

`npm run measure:false-positives` (fixed seed; full output in `docs/measurements/`):

| Measure | Engine 2.0.0 (before) | Engine 2.1.0 (now) |
|---|---|---|
| False alarms, 3,000 invented ordinary company names | 19.2% | **6.4%** |
| False alarms, 1,000 invented common person names | 15.8% | **8.6%** |
| Real listed names, exact | 100% | 100% |
| Real listed names, lower case + “ltd” | 100% | 100% |
| Real listed names, one swapped letter | 93.0% | **98.5%** |
| Real listed names, words reversed | 100% | 100% |

Remaining company false alarms are true look-alikes (e.g. “Sapphire Marine Ltd” vs “SAPPHIRE MARITIME LTD”). Invented names are not a real customer list: the rate on a real list will differ.
Speed: about 30 ms per party on this PC, so a 20,000-row import takes about 10 minutes. Index build: about 2 s.

## Bugs found and fixed today

1. The daily `PUBLISH.py` job (run by the outreach scheduled task) commits everything in `publish/` with `git add -A` and pushes to `main`. It pushed `docs/AUDIT_REPORT.md` to the public repository at 17:39. Development moved to a separate folder (`trade-shield/dev`, git worktree); `publish/` is back to a clean `main`.
2. The dev server did not start from a folder whose path contains a space.
3. The case page wrongly said “Previously reviewed as not a match”.
4. Matches beyond the first 25 per party were dropped silently; the app now says “Showing the 25 closest of N”.
5. Engine: unrelated words counted as half a match; typo in the 2nd/3rd letter of the only distinctive word missed the listed name; misspelled legal-form words counted against the match. Fixed in 2.1.0 with regression tests.

## Not tested

Cloudflare deployment, D1/R2 in the cloud, cron trigger, a real Dodo test-mode payment, real reset emails, email delivery (none is sent), multi-device teams, Safari/Firefox, mobile layout, screen readers, load testing, penetration testing.
