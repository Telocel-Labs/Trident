#!/usr/bin/env bash
set -euo pipefail
# =============================================================================
# Trident — E2E Stream Verification Script
# =============================================================================
# Verifies that indexed events arrive correctly across:
# REST, /ws, /graphql, /v1/events/stream, gRPC, and signed Webhooks.
# =============================================================================

docker compose -f docker/docker-compose.e2e.yml up -d

# Wait for services
until curl -s http://localhost:8080/health; do sleep 1; done

# 1. Deploy & Emit multi-event transaction
echo "Emitting multi-event transaction..."
TX_HASH=$(node ./scripts/emit-multi-event-tx.js)

# 2. Assert REST
curl -s http://localhost:8080/events/$TX_HASH | grep -q "$TX_HASH"

# 3. Assert WebSocket (Timeout after 5s)
echo '{"query":"subscribe"}' | timeout 5s wscat -c ws://localhost:8080/ws | grep -q "$TX_HASH"

# 4. Assert SSE
curl -s http://localhost:8080/v1/events/stream | grep -m 1 -q "$TX_HASH"

# 5. Assert GraphQL subscription
curl -s -X POST -H "Content-Type: application/json" --data '{"query":"subscription { events(tx_hash: \"'$TX_HASH'\") { id } }"}' http://localhost:8080/graphql | grep -q "$TX_HASH"

# 6. Assert gRPC
grpcurl -plaintext -d "{\"tx_hash\": \"$TX_HASH\"}" localhost:9090 trident.Events/StreamEvents | grep -q "$TX_HASH"

# 7. Assert Webhook (verify signature)
# Expected logic: webhook receiver stores last payload and secret signature in redis
curl -s http://localhost:8080/webhooks/verify-last-signed | grep -q "$TX_HASH"

echo "Verification passed."
docker compose -f docker/docker-compose.e2e.yml down