# Deployment

**Nothing has been deployed.** Every step below needs Rishi's approval because it creates accounts, costs money or changes something public.
The live GitHub Pages demo keeps running from `main` and is not touched by any of this.

## Cost

| Item | Cost | Why |
|---|---|---|
| Cloudflare Workers **Paid** | US$5/month | Password hashing and dataset hashing need more than the Free plan's 10 ms CPU per request |
| D1, R2 | included at this size | ~21 MB per dataset release; old releases are not deleted automatically (about 7.5 GB a year if published daily: delete old ones by hand) |
| Domain (optional) | ~US$10/year | otherwise `trade-shield.<account>.workers.dev` |
| Stripe | 2.9% + 30¢ per card payment (US) | only when billing is switched on |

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

## Step 2: Stripe in test mode (approval needed)

1. In Stripe (test mode): create product “Hugo Trade Shield”, a recurring price US$120/month and a one-time price US$6.
2. Add a webhook endpoint `https://<staging>/api/billing/webhook` for: `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.payment_failed`.
3. Load secrets: `STRIPE_SECRET_KEY` (test key), `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_MONTHLY`, `STRIPE_PRICE_SETUP` with `npx wrangler secret put … --env staging`.
4. Pay with Stripe's test card in staging; confirm the organisation turns “active” in the admin console.

Without these secrets, “Subscribe” explains that online payment is not set up and OPIIUS activates accounts by hand (admin → Activate).

## Step 3: production (approval needed)

Same as staging without `--env staging`, with its own D1 database, R2 bucket, **new keys** (never reuse staging keys) and `APP_ORIGIN` set to the final address.
Consider `SIGNUP_MODE = "closed"` at first, so only invited organisations can start pilots.

## Step 4: daily data (approval needed)

Run the pipeline daily and publish (see `OPERATIONS.md`). The Worker's own cron (06:15 UTC) only checks the sources for changes and failures; it does not build releases.

## Not to do without a separate decision

- Do not point the GitHub Pages site or its domain at the Worker.
- Do not switch Stripe to live keys before a successful test-mode payment and refund.
- Do not delete or rotate signing keys without reading “Key rotation” in `OPERATIONS.md` (rotating the dataset key means shipping the new public key to every app).
