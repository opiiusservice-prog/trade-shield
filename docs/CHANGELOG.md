# Changelog

## 2.1.0 — 16 Dec 2026 (branch `security-migration`, not deployed)

New platform alongside the unchanged live demo.

- Encrypted local workspace (AES-256-GCM, PBKDF2 600k), auto-lock, one-tab lock, encrypted backups with automatic pre-restore snapshots, import from the earlier app.
- Signed data pipeline from 7 official sources with provenance, hashes, validation, anomaly refusal, last-valid fallback and honest freshness.
- Matching engine 2.1.0 with explanations, identifiers, variant names, Cyrillic/Greek; false alarms cut from 19.2% to 6.4% and typo detection raised to 98.5% on the real dataset.
- Review queue with 7 statuses, roles, required reasons and evidence; suppression of decided false positives; automatic re-screening with change summary.
- Customer directory, bulk CSV/XLSX import with row-level validation, shipment screening, screening activity reports (PDF via print, CSV with formula protection).
- Tamper-evident activity record with server-signed anchors.
- Cloudflare Worker API: accounts, organisations, 5 roles, invitations, devices, 30-day pilot, US$120/month + US$6 setup, Stripe (not configured), admin console, security event log, rate limits.
- Tests: 72 unit/integration, 9 end-to-end, 14 pipeline; secret scan; false-positive measurement tool.

## 1.x — Nov 2026 (live demo, `main`)

Free name check and desk app on GitHub Pages. See `docs/AUDIT_REPORT.md` for its limitations.
