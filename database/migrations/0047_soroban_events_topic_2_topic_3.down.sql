-- Down migration for 0047_soroban_events_topic_2_topic_3.sql.
-- No data is lost: both columns are derived from `topics`.
DROP INDEX IF EXISTS idx_soroban_events_contract_topic2;
DROP INDEX IF EXISTS idx_soroban_events_contract_topic3;

ALTER TABLE soroban_events
    DROP COLUMN IF EXISTS topic_2,
    DROP COLUMN IF EXISTS topic_3;
