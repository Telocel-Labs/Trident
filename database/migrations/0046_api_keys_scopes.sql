-- Migration 0046: add scopes to api_keys (issue #1022)
--
-- Previously: any valid API key could call every route — a key only meant
-- to read events could also create webhooks, rotate webhook secrets, or
-- call contracts.
--
-- Now: each key carries an explicit set of scopes
-- (events:read, streams:read, contracts:read, contracts:call,
-- webhooks:read, webhooks:write, usage:read) and
-- services/api/middleware.RequireScope rejects a request for a route whose
-- scope the key does not hold with 403 FORBIDDEN.
--
-- Existing rows are backfilled to every scope, so a key that already existed
-- keeps working exactly as before this migration; only a key created or
-- updated after this ships can be restricted to a subset.

ALTER TABLE api_keys ADD COLUMN scopes TEXT[] NOT NULL DEFAULT ARRAY[
    'events:read',
    'streams:read',
    'contracts:read',
    'contracts:call',
    'webhooks:read',
    'webhooks:write',
    'usage:read'
];

ALTER TABLE api_keys ALTER COLUMN scopes DROP DEFAULT;
