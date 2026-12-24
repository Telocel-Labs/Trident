-- Down migration for 0046_soroban_events_transaction_hash_index.sql.
DROP INDEX IF EXISTS idx_soroban_events_network_tx;
