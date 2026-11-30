# Migration recovery: duplicate versions 0033, 0034, 0037 and 0038

## Background

Concurrent branches merged migrations that shared a version number. sqlx keys
`_sqlx_migrations` by version, so `sqlx migrate run` could not apply both files
of a pair. The newer file of each pair was renumbered:

| Old file | New file |
|---|---|
| `0033_per_network_cursor.sql` | `0042_per_network_cursor.sql` |
| `0034_webhook_delivery_idempotency_and_retry_state.sql` | `0039_webhook_delivery_idempotency_and_retry_state.sql` |
| `0037_api_keys_expires_at.sql` | `0040_api_keys_expires_at.sql` |
| `0038_token_events_network_backfill.sql` | `0043_token_events_network_backfill.sql` |

Every renumbered file is idempotent (`IF NOT EXISTS` guards, or updates that are
no-ops once applied), so applying it a second time changes nothing.

## Recovery for an environment that applied an old number

1. List what the database recorded:

   ```sql
   SELECT version, description, checksum FROM _sqlx_migrations ORDER BY version;
   ```

2. For each of versions 33, 34, 37 and 38, compare the recorded `description`
   with the file that now owns that version (`audit_log_failed_auth_details`,
   `partition_default_guard`, `event_outbox_dead_letter`, `dead_letter_network`).
   If they match, nothing needs doing for that version.

3. If a version was recorded for the file that has since moved (for example
   version 33 recorded as `per_network_cursor`), delete that row so sqlx does
   not report it as modified:

   ```sql
   DELETE FROM _sqlx_migrations WHERE version = 33 AND description = 'per network cursor';
   ```

   Do not insert rows by hand. sqlx checks each recorded checksum against the
   file, so a made-up checksum fails the next run.

4. Run `sqlx migrate run --source database/migrations`. It applies the file
   that now owns the freed version and the renumbered file. The renumbered file
   is a no-op where its changes already exist.

Take a database backup before step 3.
