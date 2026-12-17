# Security

What is protected, how, and what is **not** protected. Nothing here has been independently audited or penetration-tested.

## Secrets

| Secret | Where it lives | Never in |
|---|---|---|
| ENTITLEMENT_SIGNING_KEY, DATASET_SIGNING_KEY, AUDIT_SIGNING_KEY (ECDSA P-256 private JWKs) | Cloudflare secret storage | repository, browser, HTML, build output, dataset files |
| PIPELINE_TOKEN, IP_HASH_SALT | Cloudflare secrets; pipeline runner's secret store | repository |
| DODO_PAYMENTS_API_KEY, DODO_PAYMENTS_WEBHOOK_KEY | Cloudflare secrets (only when billing is approved) | repository, browser |
| RESEND_API_KEY (optional, reset emails) | Cloudflare secret | repository, browser |
| Local dev keys | `.dev/secrets.json` (git-ignored, generated per PC) | repository |
| Old licence key `admin/private.jwk` (previous app) | Rishi's PC only, outside git | repository (verified: not in git history) |

`npm run security:scan` fails on private JWKs, PEM keys, Dodo/Stripe/Resend/GitHub/Cloudflare keys, webhook secrets, secret assignments and forbidden files.
`platform/tools/make-keys.mjs` refuses to write inside the repository.

## Accounts and sessions

- Passwords: PBKDF2-SHA256, 100,000 iterations, 16-byte salt (Workers' WebCrypto limit; OWASP suggests 600,000 — see “Known gaps”). Minimum 12 characters, not containing the email name.
- Session: random 32-byte token, only its SHA-256 is stored. Cookie `__Host-ts_session`, HttpOnly, Secure, SameSite=Strict. 7 days absolute, 24 hours idle. Password change and role change end other sessions.
- CSRF: every state-changing request must carry an allowed `Origin` and a JSON content type.
- Rate limits (D1, fixed window): sign-up 5/hour/IP, reset requests 3/hour/email, login 30/15 min/IP and 10/15 min/email, invitations, entitlements, anchors, error reports.
- Unknown email and wrong password give the same message and take the same time.
- Admin API answers 404 to non-admins; admins are made only from the command line (`create-admin.mjs`).
- Security events (sign-ins, failures, role changes, removals, anchor conflicts, every admin action) are logged with salted IP hashes.

## Customer data

- Stored only in the browser (IndexedDB), encrypted with AES-256-GCM. The data key is wrapped by a key derived from the workspace password (PBKDF2-SHA256, 600,000 iterations); after unlock it is non-extractable. Each ciphertext is bound to its purpose with additional authenticated data.
- Auto-lock after inactivity (default 10 minutes); only one tab may hold the workspace open.
- Backups: separate password, PBKDF2 600,000 + AES-256-GCM, header authenticated. Restores take an encrypted snapshot first.
- The server receives: account details, device ids, audit-chain head hashes and sequence numbers, app error messages (emails and long numbers stripped). Not names of screened parties.

## Integrity

- Datasets: manifest signed on the server; app checks signature and SHA-256 before every use, including cached copies.
- Activity record: SHA-256 hash chain; heads anchored on the server; regressions and conflicts refused and logged.
- Reports and CSV exports neutralise spreadsheet formulas (`=`, `+`, `-`, `@` prefixes).
- All dynamic text is HTML-escaped by one template function; CSP blocks inline scripts and other origins.

## Known gaps (be honest with customers)

1. **The customer's own device is trusted with its own records.** Someone with the workspace password and developer tools can change local records. The hash chain and server anchors make changes *after an anchor* detectable; they cannot stop them.
2. **Offline grace:** a removed device or an expired plan keeps a valid token for up to 72 hours if the device stays offline. After that it opens read-only.
3. **No shared team workspace yet.** Each person's records stay on their own device; colleagues share by encrypted backup file. Review cases are not synchronised between devices.
4. **Account password reset works by link.** An owner/admin makes a one-time link for a colleague (Team page), OPIIUS makes one for an owner (admin console), or, if Resend is configured, people get it by email. Links work once (48 hours; 60 minutes by email), store only a hash, and end all sessions. Whoever sends a link by hand must check who is asking. Workspace passwords cannot be reset by anyone, by design.
5. **No multi-factor authentication** and no email-address verification at sign-up. Use `SIGNUP_MODE = "closed"` to open pilots only by invitation.
6. Password hashing at 100,000 iterations on the server (Workers CPU limit).
7. Dodo billing is tested with locally signed webhooks and a fake Dodo API (and the signature code against the published Standard Webhooks example), never against Dodo itself. Whether Dodo copies checkout metadata onto subscriptions is not documented; the code also matches by subscription id, customer id and checkout email, and logs `billing.unmatched` instead of guessing.
8. Rate limits are per Worker database, fixed window; a distributed attack would need Cloudflare WAF rules on top.
9. Not penetration-tested. No third-party audit.
