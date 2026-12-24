-- Migration 0046: index to translate a timestamp window to a ledger range
-- (issue #1003).
--
-- GET /v1/events accepted only ledgerFrom/ledgerTo, which forced API callers
-- to know how to convert a wall-clock window into a ledger range themselves.
-- The new from/to filters do that conversion server-side: a MIN/MAX
-- ledger_sequence lookup bounded by (network, ledger_timestamp), then the
-- existing ledger_sequence predicate (and its partition pruning) handles the
-- actual paginated query exactly as it already does for ledgerFrom/ledgerTo.
--
-- idx_soroban_events_ledger_timestamp (ledger_timestamp DESC) already exists
-- but has no leading network column, so it cannot be used to satisfy a
-- network-scoped lookup without also scanning rows for the other network.
-- This index adds that leading column.
CREATE INDEX IF NOT EXISTS idx_soroban_events_network_ledger_timestamp
    ON soroban_events (network, ledger_timestamp);
