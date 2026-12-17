# Deployment

For the first pilot, follow `PILOT_LAUNCH.md` (a tick-box version of this page).

**Nothing has been deployed.** Every step below needs Rishi's approval because it creates accounts, costs money or changes something public.
The live GitHub Pages demo keeps running from `main` and is not touched by any of this.

## Cost

| Item | Cost | Why |
|---|---|---|
| Cloudflare Workers **Paid** | US$5/month | Password hashing and dataset hashing need more than the Free plan's 10 ms CPU per request |
| D1, R2 | included at this size | ~21 MB per dataset release; old releases are not deleted automatically (about 7.5 GB a year if published daily: delete old ones by hand) |
| Domain | already owned | **shield.opiius.online** (production), **shield-staging.opiius.online** (staging), set in `wrangler.toml` |
| Dodo Payments | a fee per successful payment (see Dodo's pricing page) | only when billing is switched on |

## Step 1: staging (approval needed)

```powershell
$env:Path = "C:\Program Files\nodejs\;" + $env:Path
cd "C:\Users\RISHI\Desktop\code claude\trade-shield\dev\platform\worker"
npx wrangler login                                        # opens Cloudflare in the browser; you sign in yourself
npx wrangler d1 create trade-shield-staging                # copy the database_id into wrangler.toml [env.staging]
npx wrangler r2 bucket create trade-shield-staging-datasets
# set APP_ORIGIN for staging in wrangler.toml, e.g. https://trade-shield-staging.<account>.workers.dev
npx wrangler d1 migrations apply trade-shield-staging --remote --env staging
node ..\tools\make-keys.mjs --out "$env:USERPROFILE\trade-shield-secrets\staging"
#   then run the "secret put" lines it prints, adding: --env staging
npx wrangler deploy --env staging
```

Make yourself admin on staging (prints a SQL line; run it, do not save it):

```powershell
node ..\tools\create-admin.mjs --sql --email you@example.com --name "Rishi"
npx wrangler d1 execute trade-shield-staging --remote --env staging --command "<the printed SQL>"
```

Publish the first dataset:

```powershell
cd ..\..
python pipeline/build.py
$env:TS_PIPELINE_TOKEN = (Get-Content "$env:USERPROFILE\trade-shield-secrets\staging\secrets-<date>.json" -Raw | ConvertFrom-Json).PIPELINE_TOKEN
node platform/tools/publish-release.mjs --server https://trade-shield-staging.<account>.workers.dev
```

Check: open staging, start a pilot, create a workspace, load samples, run a screening. Then `npm run test:e2e` locally again.

## Step 2: Dodo Payments in test mode (approval needed)

Dodo Payments is the Merchant of Record: it is the legal seller, handles sales tax and receipts. The exact clicks are in `PILOT_LAUNCH.md` part B.
Secrets: `DODO_PAYMENTS_API_KEY` (test key), `DODO_PAYMENTS_WEBHOOK_KEY`, `DODO_PRODUCT_MONTHLY`, `DODO_PRODUCT_SETUP`.
Webhook endpoint: `https://<address>/api/billing/webhook`. Signatures are checked on the raw body (Standard Webhooks), stale or edited
deliveries are refused, each `webhook-id` is applied once, and the subscription is re-read from Dodo so late webhooks cannot undo newer state.

Without these secrets, “Subscribe” explains that online payment is not set up and OPIIUS activates accounts by hand (admin → Activate).
Live mode is refused unless `DODO_PAYMENTS_ENVIRONMENT = "live_mode"`, `BILLING_LIVE_APPROVED = "yes"` and a `dodo_live_` key are all present.

## Step 3: production (approval needed)

Same as staging without `--env staging`, with its own D1 database, R2 bucket, **new keys** (never reuse staging keys) and `APP_ORIGIN` set to the final address.
Consider `SIGNUP_MODE = "closed"` at first, so only invited organisations can start pilots.

## Step 4: daily data (approval needed)

Run the pipeline daily and publish (see `OPERATIONS.md`). The Worker's own cron (06:15 UTC) only checks the sources for changes and failures; it does not build releases.

## Not to do without a separate decision

- Do not point the GitHub Pages site or its domain at the Worker.
- Do not switch Dodo to live mode before a successful test-mode payment, cancellation and refund.
- Do not delete or rotate signing keys without reading “Key rotation” in `OPERATIONS.md` (rotating the dataset key means shipping the new public key to every app).
