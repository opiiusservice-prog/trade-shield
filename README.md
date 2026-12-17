# Hugo Trade Shield

Trade-party sanctions screening for freight forwarders, customs brokers and importers/exporters.
A screening aid by OPIIUS. It does not give legal advice and is not a substitute for your own compliance procedures.

This repository holds two things:

| Folder | What it is | Status |
|---|---|---|
| repository root (`index.html`, `app/`, `match.js`, `lists.json`) | The original free name check and desk app | **Live** at https://opiiusservice-prog.github.io/trade-shield/ (GitHub Pages, `main` branch). Unchanged by this branch. |
| `platform/`, `pipeline/`, `docs/` | The new platform: encrypted local workspace, signed official-source data, review workflow, accounts, pilots and billing | **Not deployed.** Runs on your PC. Launch steps for shield.opiius.online: `docs/PILOT_LAUNCH.md`. |

## What the new platform does

- Screens customers, suppliers, consignees, vessels and other parties against **7 official sources**, downloaded directly from the authorities: OFAC SDN, OFAC Consolidated (non-SDN), US Consolidated Screening List, UK Sanctions List, EU Financial Sanctions, UN Security Council, Canada SEMA.
- Explains every potential match: which name or alias matched, how similar, which details agree or conflict.
- Never treats a fuzzy match as a confirmed match. A person decides each case, with a recorded reason.
- Keeps customer records **encrypted on the customer's own device** (AES-256-GCM, key from their workspace password). The server never receives them.
- Keeps a tamper-evident activity record (SHA-256 hash chain) whose head is anchored on the server with a signed time receipt.
- Bulk CSV/XLSX import, automatic re-screening when the data changes, shipment screening, screening activity reports (print to PDF, CSV).
- Accounts, organisations, 5 roles, password reset links, 30-day pilot, US$120/month + US$6 setup through Dodo Payments (test mode until approved), OPIIUS admin console.

## Run it on this PC

Needs Node.js 22.5+ and Python 3.11+.

```powershell
$env:Path = "C:\Program Files\nodejs\;" + $env:Path
cd "C:\Users\RISHI\Desktop\code claude\trade-shield\dev"
python pipeline/build.py          # downloads the 7 official lists and builds a release (about 5-15 minutes)
npm run dev                       # http://localhost:8787   (admin console: http://localhost:8787/admin)
```

Make yourself an admin on the local server:

```powershell
node platform/tools/create-admin.mjs --local --email you@example.com --name "Your Name"
```

## Tests

```powershell
npm test                          # unit + integration (82 tests)
npm run test:e2e                  # real Chrome/Edge, full flow (10 steps, about 75 seconds)
npm run test:pipeline             # data pipeline (14 tests)
npm run security:scan             # fails if anything secret-looking is tracked
npm run measure:false-positives   # false-alarm and detection rates on the real dataset
```

Results are in `docs/TEST_REPORT.md`. To launch a pilot on shield.opiius.online, follow `docs/PILOT_LAUNCH.md`.

## Documents

`docs/ARCHITECTURE.md` · `docs/SECURITY.md` · `docs/DATA_SOURCES.md` · `docs/DEPLOYMENT.md` · `docs/BACKUP_AND_RECOVERY.md` ·
`docs/PILOT_GUIDE.md` · `docs/TEST_REPORT.md` · `docs/OPERATIONS.md` · `docs/CHANGELOG.md` · `docs/AUDIT_REPORT.md`

## What it is not

Not a government certificate, a compliance certificate or a legal clearance. Not certified, approved or endorsed by any regulator.
Matching cannot be guaranteed accurate. “No potential match found” only means no listed record met the configured thresholds in the dataset version shown.
