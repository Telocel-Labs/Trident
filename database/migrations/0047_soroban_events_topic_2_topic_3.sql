-- Migration 0047: per-position columns and indexes for topics 2 and 3
-- (issue #1001).
-- ---------------------------------------------------------------------------
-- Soroban events carry up to four topics. topic_0 and topic_1 already have
-- generated columns; this adds the other two with the same expression, so all
-- four positions match on the same decoded string.
--
-- Why generated columns and not a GIN index on `topics`: jsonb containment
-- (`topics @> '["G..."]'`) ignores array position, so a GIN lookup for
-- topic2 = X also returns every event with X at any other position (for a
-- SEP-41 transfer, every event X *sent*) and has to recheck each row. It also
-- cannot be combined with contract_id or return rows in ledger order. The
-- btree below does all three.
--
-- ledger_sequence is the last key column so a page is read in ledger order
-- and stops at LIMIT, forwards or backwards. The indexes are partial because
-- most events have fewer than four topics.
--
-- Backfill cost: adding a STORED generated column rewrites the table. Every
-- existing partition is rewritten in full, and all of its indexes are rebuilt,
-- under ACCESS EXCLUSIVE, so reads and writes of soroban_events block until it
-- finishes. Both columns are added in one ALTER TABLE so that happens once
-- rather than twice. The rewrite needs free disk space for a second copy of
-- the table and its indexes, because the old files are only removed at commit.
-- Run it in a maintenance window. There is no separate backfill step.
--
-- lint:allow-long-lock  The ALTER TABLE below already holds ACCESS EXCLUSIVE
--   for the rewrite, and CREATE INDEX CONCURRENTLY cannot run inside sqlx's
--   per-migration transaction.

ALTER TABLE soroban_events
    ADD COLUMN IF NOT EXISTS topic_2 TEXT GENERATED ALWAYS AS (topics ->> 2) STORED,
    ADD COLUMN IF NOT EXISTS topic_3 TEXT GENERATED ALWAYS AS (topics ->> 3) STORED;

CREATE INDEX IF NOT EXISTS idx_soroban_events_contract_topic2
    ON soroban_events (contract_id, topic_2, ledger_sequence)
    WHERE topic_2 IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_soroban_events_contract_topic3
    ON soroban_events (contract_id, topic_3, ledger_sequence)
    WHERE topic_3 IS NOT NULL;
