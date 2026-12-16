# Backup and recovery

## Customer records (on each customer device)

Records exist only on the device. OPIIUS cannot recover them. Customers must keep encrypted backups.

- **Make a backup:** Settings → Download encrypted backup. Choose a backup password (12+ characters). File: `trade-shield-backup-YYYY-MM-DD.tsbackup`.
- **Restore:** Settings → Restore a backup → file + backup password. The current workspace is first saved as an encrypted snapshot on the device, so a wrong restore can be undone (Settings → Automatic snapshots → Restore). The 5 newest snapshots are kept.
- **New device:** sign in, then on the workspace screen choose “Restore an encrypted backup file”, then set a workspace password for that device.
- A backup from another organisation is refused.
- After a restore the activity record is verified; if a restored record is shorter than one already anchored on the server, the app warns that it may come from an old backup.
- The app reminds users when there is no backup, or the last one is more than 7 days old.
- **Forgotten workspace password:** no reset is possible. Restore from a backup (needs the backup password).

### Moving from the earlier app (v1)

In the old app: download the backup (plain JSON). In the new app: Settings → “Moving from the earlier Trade Shield app?” → choose the file.
Parties are imported (duplicates skipped), a snapshot is taken first, the old log is kept but marked **unverified**. Then delete the old file: it is not encrypted.

## Server (OPIIUS)

| What | How | When |
|---|---|---|
| D1 database | Cloudflare D1 Time Travel restores to any minute in the last 30 days: `npx wrangler d1 time-travel restore trade-shield --timestamp <ISO time>` | after a bad migration or mistake |
| D1 export copy | `npx wrangler d1 export trade-shield --remote --output trade-shield-<date>.sql` (store encrypted, outside git) | weekly, and before every migration |
| Dataset releases (R2) | Re-buildable from `pipeline/cache` + `pipeline/out`; releases stay in R2 until deleted by hand; roll back in admin → Dataset releases (lists the newest 60) | after a bad release |
| Signing keys | `secrets-<date>.json` from `make-keys.mjs` in a password manager or encrypted drive | once, at creation |

**Before any migration:** export D1 first (row above). Migrations only add tables or columns; none deletes data.

## Losing a signing key

- Entitlement key lost: make a new one; everyone's app gets a new token at next sign-in (the app reads the public key from `/api/config`).
- Dataset key lost: make a new one and re-publish the current release; apps verify with the key from `/api/config`.
- Audit key lost: old receipts stay valid against the old public key only if you kept it; keep public keys of retired keys in `OPERATIONS.md`.
