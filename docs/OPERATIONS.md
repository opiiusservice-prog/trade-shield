# Operations (OPIIUS)

## Daily

1. Build and publish the dataset (once deployed):
   ```powershell
   cd "C:\Users\RISHI\Desktop\code claude\trade-shield\dev"
   python pipeline/build.py
   $env:TS_PIPELINE_TOKEN = "<from your secrets file>"
   node platform/tools/publish-release.mjs --server https://<production address>
   ```
   If the build prints `REFUSED`, read why. Do not use `--accept-anomaly` unless the official source explains the change (for example a large delisting announced by OFAC).
2. Admin console → Source checks: any source failing two days in a row? Check its official page.
3. Admin console → Security events: repeated `auth.login_failed`, any `audit.anchor_conflict` or `audit.anchor_regression` (contact that customer).
4. Admin console → App errors.

## Customers

| Task | Where |
|---|---|
| Extend a pilot | Admin → Organisations → Extend pilot (days) |
| Activate after a bank transfer | Admin → Organisations → Activate (paid outside Dodo) — only after the money has arrived |
| Payment did not activate an organisation | Admin → Security events, type `billing.unmatched`; find the payment in the Dodo dashboard, then Activate by hand |
| Waive the setup fee | Admin → Organisations → Waive setup fee |
| Lost / stolen laptop | Admin → Organisations → Remove all devices (or the customer's admin: Team → Devices) |
| Non-payment / abuse | Admin → Organisations → Suspend (reason required) |
| Forgotten **account** password | Their owner/admin: Team → Reset link. An owner: you, in Admin → Organisations → “Account password reset link”. Confirm who is asking (reply from their known email or a call) before you send it. |
| Forgotten **workspace** password | Cannot be reset. Restore from their encrypted backup |

Price rule: US$120/month + US$6 setup. No discounts.

## Releases and rollback

Admin → Dataset releases → “Make current” on an earlier release. Every customer loads it on next open. Then fix the pipeline and publish a new release.

## Key rotation

1. `node platform/tools/make-keys.mjs --out <new folder>`.
2. Put only the key being rotated: `npx wrangler secret put <NAME>`.
3. Entitlement key: apps get new tokens on next sign-in. Dataset key: re-publish the current release so it is signed with the new key. Audit key: keep the old public key (from `/api/config` before rotating) here, so old receipts can still be checked:

| Retired key | Public key id | Retired on |
|---|---|---|
| — | — | — |

## Before changing the database

`npx wrangler d1 export trade-shield --remote --output backup-<date>.sql`, then `npx wrangler d1 migrations apply trade-shield --remote`.

## The live GitHub Pages demo

Lives on `main` in `C:\Users\RISHI\Desktop\code claude\trade-shield\publish`. The outreach scheduled task runs `PUBLISH.py` there when `site/lists.json` is 6+ days old; it commits **everything** in that folder and pushes to `main`. Never put development files in `publish/`.
