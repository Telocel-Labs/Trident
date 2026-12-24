# PostgreSQL Backup & Restore Drill Runbook

This runbook covers backup automation, the restore procedure, and the
measured recovery metrics (**RPO / RTO**) for the Trident PostgreSQL
database (issue #619).

Before this runbook, no backup automation, restore procedure, tested
restore, or stated RPO/RTO existed anywhere in the repository — the
database grows without bound (see the disk-capacity alerts in
`monitoring/alerts.yml`), all migrations are forward-only with no rollback
path, and `docs/LAUNCH_CHECKLIST.md` hedged with "see `scripts/backup.sh`/
`restore.sh` if present" when neither was present.

---

## 1. What this covers, and what it does not

This is **periodic logical backup via `pg_dump`**, not continuous
point-in-time recovery (PITR). There is no WAL archiving or streaming
replication configured for Trident, so:

- **RPO is bounded by the backup interval**, not by continuous log
  shipping. If backups run every N minutes, the worst-case data loss on a
  restore is up to N minutes of writes (everything since the last
  completed backup).
- Recovery restores the database to the exact state of the most recent
  backup — there is no "replay to a specific timestamp" capability.

If a tighter RPO is ever required, that means adding WAL archiving/PITR as
a separate, larger piece of work — do not assume it exists because this
runbook exists.

## 2. Recovery Objectives (RPO / RTO)

| Metric | Target | Measured (this drill) | Mechanism |
|---|---|---|---|
| **RPO** | ≤ backup interval | N/A — bounded by schedule, not measured by a single drill | `pg_dump` on a schedule (see §5) |
| **RTO** | < 15 minutes | **~3 seconds** restore + validation, for a 205,000-row / 172 MB test database | `pg_restore --clean` into a fresh target database |

**How RTO was actually measured** (not asserted): a local Postgres 15
instance was seeded with 205,000 rows across `soroban_events` and its
partitions (172 MB total), backed up with `scripts/backup.sh` (1.16s,
producing a 16 MB compressed `-Fc` dump), the target database was dropped
and recreated to simulate total loss, and `scripts/restore.sh` was timed
restoring into the fresh database: **3 seconds** for `pg_restore` itself,
**2.8 seconds total wall-clock** including all validation queries. Row
counts and the maximum `ledger_sequence` after restore matched the seeded
data exactly.

This is one measurement at one data volume on one machine, not a
production SLO commitment. Production tables are large, partitioned
tables of significant size (`soroban_events` alone, per
`monitoring/alerts.yml`'s disk-capacity alerts, is the fastest-growing
table in the schema) — re-run this drill against a realistic production
snapshot size before relying on the ~3s figure operationally, and record
the new number here.

## 3. Automated Backup

```bash
DATABASE_URL="postgresql://trident:password@localhost:5432/trident" \
  ./scripts/backup.sh ./backups
```

Produces two files per run:
1. `trident_db_backup_<TIMESTAMP>.dump` — custom-format (`-Fc`), compressed
   `pg_dump` output.
2. `trident_db_backup_<TIMESTAMP>.dump.sha256` — SHA-256 checksum of the
   dump, verified automatically by `restore.sh` before restoring.

`scripts/backup.sh` exits non-zero on any `pg_dump` failure. It is the only
backup script (the former `scripts/db-backup.sh` was removed). Optional
environment, all off by default:

| Variable | Effect |
|---|---|
| `BACKUP_ENCRYPTION_PASSPHRASE` | Encrypts the dump with AES-256-CBC (PBKDF2) via `openssl`; the artifact becomes `trident_db_backup_<TIMESTAMP>.dump.enc` and the plaintext dump is removed. |
| `BACKUP_S3_URI` | e.g. `s3://bucket/trident`. Copies the artifact and its checksum off-site with the `aws` CLI (credentials from the usual `AWS_*` variables; `AWS_ENDPOINT_URL` for non-AWS S3-compatible storage). |
| `BACKUP_RETENTION_DAYS` | Deletes local copies older than this many days (default 30, `0` disables). Retention of the off-site copies belongs to the bucket's lifecycle policy. |
| `PUSHGATEWAY_URL` | Also pushes the `trident_database_backup_*` metrics to a Pushgateway (a CronJob has no node_exporter textfile collector). |

The metrics `TridentDatabaseBackupFailed` reads
(`trident_database_backup_last_success_timestamp_seconds`) are written by this
script in every mode.

### Scheduled job (Kubernetes)

The Helm chart has a backup CronJob, disabled by default because it needs
object-storage credentials. To enable it, create a Secret (default name
`trident-backup`) with the keys `BACKUP_S3_URI`, `BACKUP_ENCRYPTION_PASSPHRASE`,
`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (and optionally `AWS_DEFAULT_REGION`,
`AWS_ENDPOINT_URL`), then:

```bash
helm upgrade --install trident helm/trident \
  --set backup.enabled=true \
  --set backup.pushgatewayUrl=http://pushgateway.monitoring:9091
```

The job runs daily at 02:00 UTC (`backup.schedule`). The chart ships its own
copy of the script (`helm/trident/files/backup.sh`); `scripts/test-backup-restore.sh`
fails if it drifts from `scripts/backup.sh`.

## 4. Restore Procedure

```bash
./scripts/restore.sh ./backups/trident_db_backup_<TIMESTAMP>.dump "$TARGET_DATABASE_URL"

# Encrypted backup, fetched back from off-site storage first:
aws s3 cp s3://bucket/trident/trident_db_backup_<TIMESTAMP>.dump.enc ./backups/
aws s3 cp s3://bucket/trident/trident_db_backup_<TIMESTAMP>.dump.enc.sha256 ./backups/
BACKUP_ENCRYPTION_PASSPHRASE=... ./scripts/restore.sh ./backups/trident_db_backup_<TIMESTAMP>.dump.enc "$TARGET_DATABASE_URL"
```

This:
1. Verifies the `.sha256` checksum against the dump file, if present.
2. Runs `pg_restore --clean --if-exists` into `TARGET_DATABASE_URL`. A
   restore failure aborts the script (no `|| true` — a swallowed restore
   failure previously let the script fall through to validation queries
   against a database that was never actually restored).
3. Runs validation queries: row counts on `soroban_events`, `token_events`,
   `indexed_contracts`, and `api_keys`; confirms all `soroban_events`
   partition tables are present; reports the maximum `ledger_sequence` now
   in the restored database.

After the indexer is pointed at the restored database, confirm it resumes
from `system_state.last_ledger_indexed` (not from genesis) — this is the
real column the indexer's poll loop maintains:

```sql
SELECT last_ledger_indexed, last_poll_at FROM system_state;
```

and cross-check against `trident_indexer_ledger_lag` (see
`monitoring/alerts.yml`) once the indexer resumes polling — lag should
converge toward zero rather than staying pinned at a large value, which
would indicate the restored cursor is stale or wrong.

## 5. Approach, targets and what is still not covered

**Approach chosen (issue #794):** a scheduled logical `pg_dump`, encrypted and
copied to object storage (§3), as the baseline every deployment can run. It
is not a replacement for continuous archiving: where the database is managed
(RDS, Cloud SQL, ...), enable the provider's point-in-time recovery as well
and treat these dumps as the independent, off-platform copy.

| Target | Value | Status |
|---|---|---|
| RPO, dump-based backup | ≤ 24 hours (one `backup.schedule` interval) | by construction |
| RPO with provider PITR | provider-defined (typically ≤ 5 minutes) | not configured by this repo |
| RTO | < 15 minutes for the data volume measured in §2 | measured once, locally (§2); not measured from off-site storage |

Not done, and not claimed:

- **WAL archiving / PITR** is not configured by anything in this repository.
- **A restore drill from the off-site copy** (download, decrypt, restore, validate
  against a production-shaped dataset) has not been performed; the CronJob has
  not run against a real environment. `scripts/test-backup-restore.sh` proves
  the plain backup/restore round trip in CI only.
- **Off-site retention** is configured on the bucket (lifecycle rule), not by
  this repository.
## 6. Periodic Rehearsal

Re-run the drill in §2 periodically (recommended: before each production
launch readiness review, and after any migration that changes
`soroban_events`'s partitioning or the tables validated in §4) and record
the new measured numbers here, dated. A runbook with untested numbers is
worse than no runbook, because it is trusted.

| Date | Data volume | Restore time | Notes |
|---|---|---|---|
| 2026-09-26 | 205,000 rows / 172 MB | ~3s restore, ~2.8s total | Local Postgres 15, see §2 |
