# Pilot launch checklist (opiius.online)

The code is ready for a small pilot (1–3 friendly companies). These steps need **you**: they create accounts,
cost money, or change something public. Do them in order. Tick each box.

Time: about 1–2 hours the first time. Cost: US$5/month (Cloudflare Workers Paid). Dodo charges only a fee per real payment.

## A. Cloudflare (you sign in yourself)

- [ ] 1. In the Cloudflare dashboard, on the account that holds **opiius.online**: Workers & Pages → Plans → **Workers Paid** (US$5/month).
- [ ] 2. On this PC:

```powershell
$env:Path = "C:\Program Files\nodejs\;" + $env:Path
cd "C:\Users\RISHI\Desktop\code claude\trade-shield\dev\platform\worker"
npx wrangler login
npx wrangler d1 create trade-shield
npx wrangler r2 bucket create trade-shield-datasets
```

- [ ] 3. Copy the `database_id` that `d1 create` printed into `wrangler.toml` (replace `REPLACE_WITH_D1_DATABASE_ID`).
- [ ] 4. Make the signing keys (saved **outside** the project, in your user folder):

```powershell
node ..\tools\make-keys.mjs --out "$env:USERPROFILE\trade-shield-secrets\production"
```

  Then run each `npx wrangler secret put …` line it prints. Paste the value when asked. Never paste keys into chat or email.

- [ ] 5a. **Free up opiius.online (this takes down the old OPIIUS agency site).** In Cloudflare → opiius.online → DNS → Records,
  delete the records named `opiius.online` and `www` of type **A, AAAA or CNAME** (they point to GitHub Pages).
  Do **not** delete MX or TXT records (those are for email). Then in the GitHub repo of the old site → Settings → Pages,
  remove the custom domain. Keep the repo if you want the old site's files.
- [ ] 5. Create the database tables and go live on your domain:

```powershell
npx wrangler d1 migrations apply trade-shield --remote
npx wrangler deploy
```

  The deploy puts Trade Shield on **opiius.online** and **www.opiius.online**. If it says the domain is already in use, step 5a is not finished.

- [ ] 6. Make yourself the OPIIUS admin (it prints one SQL line; run it):

```powershell
node ..\tools\create-admin.mjs --sql --email you@example.com --name "Rishi"
npx wrangler d1 execute trade-shield --remote --command "<the printed SQL>"
```

- [ ] 7. Publish today's sanctions data:

```powershell
cd ..\..
python pipeline/build.py
$env:TS_PIPELINE_TOKEN = (Get-Content "$env:USERPROFILE\trade-shield-secrets\production\secrets-<date>.json" -Raw | ConvertFrom-Json).PIPELINE_TOKEN
node platform/tools/publish-release.mjs --server https://opiius.online
```

- [ ] 8. Open https://opiius.online, start a pilot with a test company, load the samples, screen a name. Open https://opiius.online/admin.

## B. Dodo Payments, TEST mode first (you sign in yourself)

- [ ] 9. In the Dodo dashboard, switch to **Test mode**. Products → create:
  - “Hugo Trade Shield”: **Subscription**, US$120, every 1 month, tax category SaaS. Copy its `pdt_…` id.
  - “Hugo Trade Shield setup”: **One-time**, US$6, tax category SaaS. Copy its `pdt_…` id.
- [ ] 10. Developer → API keys → create a **test** key (starts `dodo_test_`).
- [ ] 11. Developer → Webhooks → add `https://opiius.online/api/billing/webhook`, events:
  `subscription.active, subscription.renewed, subscription.updated, subscription.on_hold, subscription.past_due, subscription.cancelled, subscription.expired, subscription.failed, subscription.paused, subscription.unpaused, subscription.plan_changed, payment.succeeded, payment.failed`. Copy its signing secret (`whsec_…`).
- [ ] 12. Load them (in `platform\worker`):

```powershell
npx wrangler secret put DODO_PAYMENTS_API_KEY
npx wrangler secret put DODO_PAYMENTS_WEBHOOK_KEY
npx wrangler secret put DODO_PRODUCT_MONTHLY
npx wrangler secret put DODO_PRODUCT_SETUP
```

- [ ] 13. In the app, as your test company's owner: Settings → **Subscribe**. Pay with Dodo's test card `4242 4242 4242 4242`, any future date, any CVC.
- [ ] 14. Check: Settings shows “Subscription”, the admin console shows the organisation active with setup fee “paid”. Then Settings → Manage billing → cancel, and check it shows “cancelling” and keeps access to the end of the month.

If step 14 does not match, stop and tell Claude what you see (admin console → Security events, look for `billing.unmatched`).

## C. Live payments (separate decision, later)

Only after B works end to end. Test mode and live mode share nothing in Dodo: new products, new key, new webhook, new secret.

- [ ] 15. Dodo dashboard: business verification (KYC) shows **approved**. Live mode does not work before that.
- [ ] 16. Switch the dashboard to **Live mode**. Create the same two products again (US$120/month subscription, US$6 one-time, tax category SaaS). Copy both new `pdt_…` ids.
- [ ] 17. Developer → API keys → create a **live** key (starts `dodo_live_`).
- [ ] 18. Developer → Webhooks (still in Live mode) → add `https://opiius.online/api/billing/webhook` with the same events as step 11. Copy its new `whsec_…` secret.
- [ ] 19. Replace the four test values with the live ones (in `platform\worker`). Paste each when asked:

```powershell
npx wrangler secret put DODO_PAYMENTS_API_KEY
npx wrangler secret put DODO_PAYMENTS_WEBHOOK_KEY
npx wrangler secret put DODO_PRODUCT_MONTHLY
npx wrangler secret put DODO_PRODUCT_SETUP
```

- [ ] 20. In `wrangler.toml`, under `[vars]`, add these two lines, then `npx wrangler deploy`:

```toml
DODO_PAYMENTS_ENVIRONMENT = "live_mode"
BILLING_LIVE_APPROVED = "yes"
```

  Without both lines and a `dodo_live_` key, the app refuses to take payments (it never falls into live mode by accident).
- [ ] 21. One real purchase with your own card on a test company (US$126). Check Settings shows “Subscription” and the admin console shows it active. Then refund it in the Dodo dashboard and cancel the subscription.
- [ ] 22. Turn on Dodo's email alerts for failed payments and disputes. Check the admin console → Security events once a week for `billing.unmatched` or `billing.bad_signature`.

To go back to test mode: remove the two lines from step 20, put the test values back (step 12), and deploy.

## D. Optional: password reset by email

Without this, people ask their organisation owner (Team → Reset link) or you (admin console) for a reset link, which is fine for a pilot.
To send reset emails automatically: create a Resend account, verify `opiius.online` there (it adds DNS records: your approval), then:

```powershell
npx wrangler secret put RESEND_API_KEY
```

and add `MAIL_FROM = "Hugo Trade Shield <no-reply@opiius.online>"` to `[vars]`, then `npx wrangler deploy`.

## Known limits to tell pilot customers

- Each person's records are stored on their own computer, encrypted. Colleagues share by encrypted backup file.
- A 20,000-name import takes about 10 minutes.
- No two-step login yet.
- It is a screening aid, not legal advice. Reports are “screening activity reports”, not certificates.
