# Data sources

Every list is downloaded directly from the authority that publishes it. No third-party copies (no OpenSanctions or similar).
Each record keeps its source, list name, issuing authority and the source's own record id.

| Id | Source | Authority | Format used | Publication date | Min records | Fresh if retrieved within |
|---|---|---|---|---|---|---|
| `ofac_sdn` | Specially Designated Nationals and Blocked Persons List | US Treasury, OFAC | SDN.XML | `Publish_Date` in the file; `Record_Count` must match | 8,000 | 3 days |
| `ofac_cons` | Consolidated Sanctions List (non-SDN) | US Treasury, OFAC | CONSOLIDATED.XML | `Publish_Date` in the file | 150 | 3 days |
| `us_csl` | Consolidated Screening List | US Commerce, ITA (each list keeps its agency) | CSV | **not stated by the source** | 8,000 | 3 days |
| `uk_fcdo` | UK Sanctions List | UK FCDO | CSV | `Report Date` in the file | 3,000 | 3 days |
| `eu_fsf` | EU Financial Sanctions (consolidated) | European Commission for the Council | CSV | **not stated** in the CSV version used | 3,000 | 3 days |
| `un_sc` | UN Security Council Consolidated List | UN Security Council | XML | `dateGenerated` | 600 | 7 days |
| `ca_sema` | Consolidated Canadian Autonomous Sanctions List | Global Affairs Canada | XML | **not stated by the source** | 2,000 | 7 days |

Notes:
- The UK list is the **UK Sanctions List** (FCDO), not the retired OFSI Consolidated List.
- OFAC rows inside the US CSL are dropped when OFAC's own files are present, so OFAC records are not counted twice.
- OFAC “weak” aliases are kept for reviewers but are not used for name matching (OFAC says they are not reliable for screening).
- Passport and national identity numbers are not included in the dataset.
- When a source does not state a publication date, the app says “Not stated by the source”. Dates are never guessed.

## Statuses

- **current**: downloaded and validated within its freshness window.
- **cached / failed_using_last_valid**: the latest download failed or was refused; the release carries the last valid copy, with its original retrieval time. The app shows “Not current”.
- **unavailable**: no valid copy exists. A release with 2+ unavailable sources is refused.
- **potentially stale**: the copy is older than the source's window (3 or 7 days), or the whole release is older than 3 days.

## Checks on every build

SHA-256 and size of every downloaded file · parser version · minimum record count · OFAC `Record_Count` equality ·
change versus the previous valid copy (>20% drop or >60% rise refused unless `--accept-anomaly`) · atomic swap of cached files ·
release refused under 15,000 records · version `YYYY.MM.DD.HHMM-<8 hex of dataset hash>`.

## Release of 16 Dec 2026

`2026.12.16.1234-52f0c030`: 46,108 records, 20.4 MB. All 7 sources present.
OFAC SDN 19,643 (published 2026-12-15) · OFAC Consolidated 486 (2026-11-04) · US CSL 26,254 · UK 6,480 (2026-12-15) · EU 6,443 · UN 1,008 (2026-12-16) · Canada 5,830.
The first EU download timed out after 240 s; the EU adapter now allows 900 s and the retry succeeded.

## Rebuild

```powershell
cd "C:\Users\RISHI\Desktop\code claude\trade-shield\dev"
python pipeline/build.py                     # all sources
python pipeline/build.py --only eu_fsf       # one source; others reuse their last valid copy
python pipeline/build.py --offline           # rebuild from cached copies only
python pipeline/build.py --accept-anomaly    # ONLY after checking the official source explains a big change
```
