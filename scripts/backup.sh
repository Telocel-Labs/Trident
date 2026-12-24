#!/usr/bin/env bash
# =============================================================================
# Trident — Automated PostgreSQL Backup Script
# =============================================================================
# Generates a compressed, custom-format PostgreSQL dump with SHA-256 checksum.
# Preserves table partitions, indexes, constraints, and sequences. Optionally
# encrypts the dump, copies it off-site to S3-compatible object storage and
# prunes old local copies (issue #794).
#
# This is the single backup script: the Helm chart's backup CronJob
# (helm/trident/templates/backup-cronjob.yaml) runs a copy of this file kept
# at helm/trident/files/backup.sh — scripts/test-backup-restore.sh fails if the
# two drift apart.
#
# Usage:
#   ./scripts/backup.sh [output_dir]
#
# Required Environment:
#   DATABASE_URL — Connection string to the source PostgreSQL instance
#
# Optional Environment:
#   BACKUP_ENCRYPTION_PASSPHRASE — when set, the dump is encrypted with
#       AES-256-CBC (PBKDF2) via openssl and stored as <name>.dump.enc;
#       the plaintext dump is removed. scripts/restore.sh decrypts it when it
#       is given the same passphrase.
#   BACKUP_S3_URI — e.g. s3://my-bucket/trident. When set, the (encrypted)
#       dump and its checksum are copied there with the aws CLI. Credentials,
#       region and a custom endpoint (AWS_ENDPOINT_URL) come from the usual
#       AWS_* variables. Retention for the off-site copies is owned by the
#       bucket's lifecycle policy, not by this script.
#   BACKUP_RETENTION_DAYS — local copies in output_dir older than this many
#       days are deleted after a successful backup (default 30, 0 disables).
#   PUSHGATEWAY_URL — when set, the metrics below are also pushed to a
#       Prometheus Pushgateway (for runs that have no node_exporter textfile
#       collector, such as a Kubernetes CronJob).
#
# Metrics:
#   On exit, writes trident_database_backup_last_success_timestamp_seconds
#   (only on success) and trident_database_backup_last_attempt_timestamp_seconds
#   (always) to node_exporter's textfile collector directory, so
#   monitoring/alerts.yml's TridentDatabaseBackupFailed can tell a healthy
#   backup cadence from a job that stopped running or started failing.
#   Override the directory with TEXTFILE_COLLECTOR_DIR if it is not at
#   node_exporter's default.
# =============================================================================

set -euo pipefail

OUTPUT_DIR="${1:-./backups}"
mkdir -p "$OUTPUT_DIR"
TEXTFILE_COLLECTOR_DIR="${TEXTFILE_COLLECTOR_DIR:-/var/lib/node_exporter/textfile_collector}"
BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-30}"

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "[-] ERROR: DATABASE_URL environment variable is required." >&2
  exit 1
fi

write_metric() {
  # Best-effort: a missing/unwritable textfile collector directory or an
  # unreachable Pushgateway must never fail the backup itself, only the
  # observability of it.
  local metric_file="${TEXTFILE_COLLECTOR_DIR}/trident_database_backup.prom"
  local now
  now=$(date +%s)
  local body
  body="trident_database_backup_last_attempt_timestamp_seconds ${now}"
  if [[ "$1" == "success" ]]; then
    body+=$'\n'"trident_database_backup_last_success_timestamp_seconds ${now}"
  fi
  if mkdir -p "$TEXTFILE_COLLECTOR_DIR" 2>/dev/null; then
    { printf '%s\n' "$body" > "${metric_file}.tmp" && mv "${metric_file}.tmp" "$metric_file"; } 2>/dev/null || true
  fi
  if [[ -n "${PUSHGATEWAY_URL:-}" ]]; then
    printf '%s\n' "$body" \
      | curl --silent --show-error --max-time 10 --data-binary @- \
          "${PUSHGATEWAY_URL%/}/metrics/job/trident_database_backup" 2>/dev/null || true
  fi
}

on_failure() {
  echo "[-] Backup failed." >&2
  write_metric "failure"
}
trap on_failure ERR

TIMESTAMP=$(date -u +"%Y%m%d_%H%M%SZ")
BACKUP_FILENAME="trident_db_backup_${TIMESTAMP}.dump"
BACKUP_PATH="${OUTPUT_DIR}/${BACKUP_FILENAME}"

echo "[+] Starting Trident PostgreSQL backup at ${TIMESTAMP}..."
echo "[+] Target output: ${BACKUP_PATH}"

START_TIME=$(date +%s)

# Use custom format (-Fc) with maximum compression (-Z 6)
pg_dump \
  --format=custom \
  --compress=6 \
  --verbose \
  --no-owner \
  --no-privileges \
  --dbname="$DATABASE_URL" \
  --file="$BACKUP_PATH"

if [[ -n "${BACKUP_ENCRYPTION_PASSPHRASE:-}" ]]; then
  echo "[+] Encrypting backup (AES-256-CBC, PBKDF2)..."
  openssl enc -aes-256-cbc -pbkdf2 -salt \
    -pass env:BACKUP_ENCRYPTION_PASSPHRASE \
    -in "$BACKUP_PATH" -out "${BACKUP_PATH}.enc"
  rm -f "$BACKUP_PATH"
  BACKUP_PATH="${BACKUP_PATH}.enc"
  BACKUP_FILENAME="${BACKUP_FILENAME}.enc"
fi

END_TIME=$(date +%s)
DURATION=$((END_TIME - START_TIME))

# Generate SHA-256 Checksum (of the stored artifact, i.e. after encryption)
echo "[+] Computing SHA-256 checksum..."
( cd "$OUTPUT_DIR" && sha256sum "$BACKUP_FILENAME" > "${BACKUP_FILENAME}.sha256" )
CHECKSUM_PATH="${BACKUP_PATH}.sha256"

SIZE=$(du -h "$BACKUP_PATH" | cut -f1)
echo "[+] Backup successfully completed in ${DURATION}s (${SIZE})."
echo "[+] Artifact: ${BACKUP_PATH}"
echo "[+] Checksum: $(cat "$CHECKSUM_PATH")"

if [[ -n "${BACKUP_S3_URI:-}" ]]; then
  echo "[+] Copying backup off-site to ${BACKUP_S3_URI%/}/ ..."
  aws s3 cp "$BACKUP_PATH" "${BACKUP_S3_URI%/}/${BACKUP_FILENAME}"
  aws s3 cp "$CHECKSUM_PATH" "${BACKUP_S3_URI%/}/${BACKUP_FILENAME}.sha256"
  echo "[+] Off-site copy complete."
fi

if [[ "$BACKUP_RETENTION_DAYS" -gt 0 ]]; then
  echo "[+] Removing local backups older than ${BACKUP_RETENTION_DAYS} days from ${OUTPUT_DIR}..."
  find "$OUTPUT_DIR" -maxdepth 1 -type f -name 'trident_db_backup_*' \
    -mtime "+${BACKUP_RETENTION_DAYS}" -delete
fi

write_metric "success"
