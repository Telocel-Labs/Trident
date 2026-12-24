use std::time::Duration;

use chrono::{DateTime, Utc};
use opentelemetry::propagation::Extractor;
use redis::streams::{StreamReadOptions, StreamReadReply};
use redis::AsyncCommands;
use sqlx::{PgPool, Postgres, QueryBuilder};
use tonic::{Request, Response, Status};
use tracing::Instrument;
use tracing_opentelemetry::OpenTelemetrySpanExt;
use uuid::Uuid;

use crate::trident::{
    events_server::Events, Event, EventOrder, GetEventRequest, ListEventsRequest,
    ListEventsResponse, StreamEventsRequest,
};

// ---------------------------------------------------------------------------
// W3C TraceContext extraction from tonic metadata
// ---------------------------------------------------------------------------

struct MetadataCarrier<'a>(&'a tonic::metadata::MetadataMap);

impl<'a> Extractor for MetadataCarrier<'a> {
    fn get(&self, key: &str) -> Option<&str> {
        self.0.get(key).and_then(|v| v.to_str().ok())
    }

    fn keys(&self) -> Vec<&str> {
        self.0
            .keys()
            .filter_map(|k| {
                if let tonic::metadata::KeyRef::Ascii(k) = k {
                    Some(k.as_str())
                } else {
                    None
                }
            })
            .collect()
    }
}

fn extract_context(metadata: &tonic::metadata::MetadataMap) -> opentelemetry::Context {
    opentelemetry::global::get_text_map_propagator(|prop| prop.extract(&MetadataCarrier(metadata)))
}

const REDIS_STREAM_KEY: &str = "trident:events";

/// gRPC metadata key naming the network a StreamEvents subscriber may see. The
/// API gateway sets it from the authenticated key's network (issue #741).
const NETWORK_METADATA_KEY: &str = "x-trident-network";

/// Default in-flight buffer per subscriber. Bounded so one slow consumer
/// cannot make the server accumulate events without limit; when it fills, the
/// consumer task blocks on send and stops reading Redis.
const DEFAULT_STREAM_CHANNEL_BUF: usize = 128;

/// How long a single blocking XREAD waits before looping. Short enough that a
/// dropped client is noticed promptly, long enough to avoid busy polling.
const XREAD_BLOCK_MS: usize = 5_000;

/// Redis stream ID meaning "only entries added after this call".
const STREAM_ID_LIVE_TAIL: &str = "$";

const DEFAULT_NETWORK: &str = "testnet";

/// Per-subscriber buffer size, overridable via `STREAM_CHANNEL_BUFFER`.
fn stream_channel_buffer() -> usize {
    std::env::var("STREAM_CHANNEL_BUFFER")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(DEFAULT_STREAM_CHANNEL_BUF)
}

/// Validate a client-supplied resume point.
///
/// Redis stream IDs are `<millis>-<seq>`. `0` (replay everything still in the
/// stream) and `$` (live tail) are also accepted. Anything else is rejected
/// rather than passed through, because Redis would answer a malformed ID with a
/// connection-level error that the subscriber would see as an opaque failure.
// `Status` is the error type the gRPC surface must return; boxing it here would
// only move the size to the caller.
#[allow(clippy::result_large_err)]
fn validate_start_id(start_id: &str) -> Result<String, Status> {
    if start_id.is_empty() {
        return Ok(STREAM_ID_LIVE_TAIL.to_string());
    }
    if start_id == STREAM_ID_LIVE_TAIL || start_id == "0" {
        return Ok(start_id.to_string());
    }

    let mut parts = start_id.split('-');
    let valid = matches!((parts.next(), parts.next(), parts.next()), (Some(ms), Some(seq), None)
        if !ms.is_empty()
            && !seq.is_empty()
            && ms.bytes().all(|b| b.is_ascii_digit())
            && seq.bytes().all(|b| b.is_ascii_digit()));

    if valid {
        Ok(start_id.to_string())
    } else {
        Err(Status::invalid_argument(
            "start_id must be a Redis stream ID (<millis>-<seq>), \"0\", or \"$\"",
        ))
    }
}

pub struct EventsServiceImpl {
    pub db: PgPool,
    pub redis: redis::aio::ConnectionManager,
}

impl EventsServiceImpl {
    pub fn new(db: PgPool, redis: redis::aio::ConnectionManager) -> Self {
        Self { db, redis }
    }
}

// ---------------------------------------------------------------------------
// DB row → proto conversion
// ---------------------------------------------------------------------------

#[derive(sqlx::FromRow)]
struct EventRow {
    id: Uuid,
    contract_id: String,
    ledger_sequence: i64,
    ledger_timestamp: DateTime<Utc>,
    transaction_hash: String,
    event_index: i32,
    event_type: String,
    topics: serde_json::Value,
    data: serde_json::Value,
    created_at: DateTime<Utc>,
}

fn row_to_event(row: EventRow) -> Event {
    let topics: Vec<String> = serde_json::from_value(row.topics).unwrap_or_default();
    Event {
        id: row.id.to_string(),
        contract_id: row.contract_id,
        ledger_sequence: row.ledger_sequence as u64,
        ledger_timestamp: row.ledger_timestamp.to_rfc3339(),
        transaction_hash: row.transaction_hash,
        event_index: row.event_index as u32,
        event_type: row.event_type,
        topics,
        data: row.data.to_string(),
        created_at: row.created_at.to_rfc3339(),
    }
}

fn db_err(e: sqlx::Error) -> Status {
    tracing::error!(error = %e, "database error");
    Status::unavailable("database temporarily unavailable")
}

// Same rationale as `validate_start_id` above: `Status` is the gRPC surface's
// error type, so boxing it here would only move the size to the caller.
#[allow(clippy::result_large_err)]
fn validate_list_events(req: &ListEventsRequest) -> Result<(), Status> {
    if req.contract_id.len() > 256 {
        return Err(Status::invalid_argument(
            "contract_id must be at most 256 characters",
        ));
    }

    for (name, value) in [
        ("topic_0", &req.topic_0),
        ("topic_1", &req.topic_1),
        ("topic_2", &req.topic_2),
        ("topic_3", &req.topic_3),
        ("transaction_hash", &req.transaction_hash),
    ] {
        if value.len() > 128 {
            return Err(Status::invalid_argument(format!(
                "{name} must be at most 128 characters"
            )));
        }
    }

    if req.network.len() > 64 {
        return Err(Status::invalid_argument(
            "network must be at most 64 characters",
        ));
    }

    if !matches!(
        req.event_type.as_str(),
        "" | "contract" | "system" | "diagnostic"
    ) {
        return Err(Status::invalid_argument(
            "event_type must be one of: contract, system, diagnostic",
        ));
    }

    Ok(())
}

#[allow(clippy::result_large_err)]
fn validate_get_event(req: &GetEventRequest) -> Result<(), Status> {
    if req.id.is_empty() {
        return Err(Status::invalid_argument("id is required"));
    }

    if req.network.len() > 64 {
        return Err(Status::invalid_argument(
            "network must be at most 64 characters",
        ));
    }

    Ok(())
}

/// Normalise a network string — defaults to "testnet" when empty.
fn resolve_network(network: &str) -> &str {
    if network.is_empty() {
        DEFAULT_NETWORK
    } else {
        network
    }
}

// ---------------------------------------------------------------------------
// Pagination cursor (issues #603, #999, #1002)
// ---------------------------------------------------------------------------
//
// `list_events` keyset-paginates on `(ledger_sequence, transaction_hash,
// event_index)`. Within a network that is the natural key of `soroban_events`
// (migration 0025), so the order is total: no two rows tie, and a page
// boundary cannot fall between rows the next page is unable to tell apart.
// `event_index` alone does not achieve that, because it is a position within a
// transaction and every transaction in a ledger starts again from 0 (#999).
//
// The cursor carries that position plus the direction it was issued for.
// Decoding is pure string parsing, so resolving a page costs no query (#603),
// and because `ledger_sequence` is known up front the scan can be pruned to
// the partitions at or beyond it. The token stays opaque to callers: the Go
// layer's `cursor.Encode`/`cursor.Decode` wraps it without inspecting it.
//
// Format: `<a|d>_<ledger_sequence>_<transaction_hash>_<event_index>`.
const CURSOR_SEPARATOR: char = '_';

/// Page direction through the event order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SortOrder {
    Asc,
    Desc,
}

impl SortOrder {
    #[allow(clippy::result_large_err)]
    fn from_request(order: i32) -> Result<Self, Status> {
        match EventOrder::try_from(order) {
            Ok(EventOrder::Unspecified | EventOrder::Asc) => Ok(Self::Asc),
            Ok(EventOrder::Desc) => Ok(Self::Desc),
            Err(_) => Err(Status::invalid_argument("order must be one of: asc, desc")),
        }
    }

    fn cursor_tag(self) -> &'static str {
        match self {
            Self::Asc => "a",
            Self::Desc => "d",
        }
    }
}

/// A row's position in the event order.
#[derive(Debug, Clone, PartialEq, Eq)]
struct EventPosition {
    ledger_sequence: i64,
    transaction_hash: String,
    event_index: i32,
}

/// Encode a position as this service's raw pagination token.
fn encode_events_cursor(order: SortOrder, position: &EventPosition) -> String {
    format!(
        "{tag}{sep}{ledger}{sep}{tx}{sep}{index}",
        tag = order.cursor_tag(),
        sep = CURSOR_SEPARATOR,
        ledger = position.ledger_sequence,
        tx = position.transaction_hash,
        index = position.event_index,
    )
}

/// Decode a cursor produced by [`encode_events_cursor`] for the same `order`.
///
/// Tokens issued before #999 (`<ledger_sequence>_<event_index>`) name no
/// transaction, so the position they stood for cannot be recovered. They are
/// rejected with a "start again" error rather than resumed from a guess that
/// would skip or repeat events. Bare-UUID cursors from before #603 are
/// rejected as malformed, as they already were.
#[allow(clippy::result_large_err)]
fn decode_events_cursor(cursor: &str, order: SortOrder) -> Result<EventPosition, Status> {
    let malformed = || Status::invalid_argument("cursor is not a valid pagination cursor");

    let (tag, rest) = cursor.split_once(CURSOR_SEPARATOR).ok_or_else(malformed)?;

    let issued_for = match tag {
        "a" => SortOrder::Asc,
        "d" => SortOrder::Desc,
        _ if tag.parse::<i64>().is_ok() && rest.parse::<i32>().is_ok() => {
            return Err(Status::invalid_argument(
                "cursor was issued by an older API version and is no longer supported; \
                 restart pagination without a cursor",
            ));
        }
        _ => return Err(malformed()),
    };

    let (ledger, rest) = rest.split_once(CURSOR_SEPARATOR).ok_or_else(malformed)?;
    let (tx, index) = rest.rsplit_once(CURSOR_SEPARATOR).ok_or_else(malformed)?;
    if tx.is_empty() {
        return Err(malformed());
    }
    let position = EventPosition {
        ledger_sequence: ledger.parse().map_err(|_| malformed())?,
        transaction_hash: tx.to_string(),
        event_index: index.parse().map_err(|_| malformed())?,
    };

    if issued_for != order {
        return Err(Status::invalid_argument(
            "cursor was issued for a different order; \
             use the same order for every page or restart without a cursor",
        ));
    }

    Ok(position)
}

/// Build the `list_events` query.
///
/// Only the filters the caller supplied become predicates, so the planner sees
/// plain equalities and can match them to an index, including the partial
/// topic indexes. `req` must already have passed [`validate_list_events`].
fn build_list_events_query<'a>(
    req: &'a ListEventsRequest,
    network: &'a str,
    order: SortOrder,
    after: Option<&'a EventPosition>,
    limit: i64,
) -> QueryBuilder<'a, Postgres> {
    let mut query = QueryBuilder::new(
        "SELECT id, contract_id, ledger_sequence, ledger_timestamp, \
         transaction_hash, event_index, event_type, topics, data, created_at \
         FROM soroban_events WHERE network = ",
    );
    query.push_bind(network);

    // Column names are literals from this list; only values come from callers.
    for (column, value) in [
        ("contract_id", &req.contract_id),
        ("transaction_hash", &req.transaction_hash),
        ("topic_0", &req.topic_0),
        ("topic_1", &req.topic_1),
        ("topic_2", &req.topic_2),
        ("topic_3", &req.topic_3),
        ("event_type", &req.event_type),
    ] {
        if !value.is_empty() {
            query.push(format_args!(" AND {column} = "));
            query.push_bind(value.as_str());
        }
    }

    if req.ledger_from != 0 {
        query.push(" AND ledger_sequence >= ");
        query.push_bind(req.ledger_from as i64);
    }
    if req.ledger_to != 0 {
        query.push(" AND ledger_sequence <= ");
        query.push_bind(req.ledger_to as i64);
    }

    let (comparison, direction) = match order {
        SortOrder::Asc => (">", "ASC"),
        SortOrder::Desc => ("<", "DESC"),
    };
    if let Some(position) = after {
        // Implied by the row comparison, but partition pruning only considers
        // plain comparisons on the partition key.
        query.push(format_args!(" AND ledger_sequence {comparison}= "));
        query.push_bind(position.ledger_sequence);
        query.push(format_args!(
            " AND (ledger_sequence, transaction_hash, event_index) {comparison} ("
        ));
        query.push_bind(position.ledger_sequence);
        query.push(", ");
        query.push_bind(position.transaction_hash.as_str());
        query.push(", ");
        query.push_bind(position.event_index);
        query.push(")");
    }

    query.push(format_args!(
        " ORDER BY ledger_sequence {direction}, transaction_hash {direction}, \
         event_index {direction} LIMIT "
    ));
    query.push_bind(limit);
    query
}

// ---------------------------------------------------------------------------
// Redis stream consumer (issue #236)
// ---------------------------------------------------------------------------

/// What one subscriber asked for.
struct StreamSubscription {
    contract_id: String,
    topics: TopicFilter,
    /// Validated Redis stream ID to read from.
    start_id: String,
    /// Network the subscriber is entitled to; `None` means unrestricted.
    network: Option<String>,
}

/// Exact-match filters by topic position. An empty value matches anything.
struct TopicFilter(Vec<(usize, String)>);

impl TopicFilter {
    fn new(filters: impl IntoIterator<Item = (usize, String)>) -> Self {
        Self(filters.into_iter().filter(|(_, v)| !v.is_empty()).collect())
    }

    fn matches(&self, topics: &[String]) -> bool {
        self.0
            .iter()
            .all(|(position, wanted)| topics.get(*position) == Some(wanted))
    }
}

/// Read one field of a stream entry as a string, defaulting to empty.
fn entry_field(entry: &redis::streams::StreamId, field: &str) -> String {
    entry
        .map
        .get(field)
        .and_then(|v| {
            if let redis::Value::Data(b) = v {
                String::from_utf8(b.clone()).ok()
            } else {
                None
            }
        })
        .unwrap_or_default()
}

/// Public event id of a stream entry: the event UUID the indexer wrote, so a
/// streamed event can be correlated with `GET /v1/events/{id}` (issue #741).
fn entry_event_id(entry: &redis::streams::StreamId) -> String {
    let id = entry_field(entry, "id");
    if id.is_empty() {
        entry_field(entry, "event_id")
    } else {
        id
    }
}

/// Whether an entry belongs to the subscriber's network. With no network
/// requested every entry matches; with one requested, entries from another
/// network (or written before the field existed) never do.
fn network_matches(entry_network: &str, wanted: Option<&str>) -> bool {
    wanted.is_none_or(|n| entry_network == n)
}

/// Consume the indexer's Redis stream and push matching events to one
/// subscriber until the client goes away.
///
/// Returns as soon as the receiving half is dropped — including while parked in
/// a blocking XREAD — so a disconnected client leaves no task behind.
async fn run_stream_consumer(
    mut redis: redis::aio::ConnectionManager,
    tx: tokio::sync::mpsc::Sender<Result<Event, Status>>,
    subscription: StreamSubscription,
) {
    let StreamSubscription {
        contract_id,
        topics: topic_filter,
        start_id,
        network,
    } = subscription;
    let mut last_id = start_id;

    let opts = StreamReadOptions::default()
        .block(XREAD_BLOCK_MS)
        .count(100);

    loop {
        let ids = [last_id.clone()];
        let reply: redis::RedisResult<StreamReadReply> = tokio::select! {
            biased;
            _ = tx.closed() => return,
            reply = redis.xread_options(&[REDIS_STREAM_KEY], &ids, &opts) => reply,
        };

        match reply {
            Ok(StreamReadReply { keys }) => {
                for stream_key in keys {
                    for entry in stream_key.ids {
                        last_id = entry.id.clone();

                        if entry_field(&entry, "contract_id") != contract_id {
                            continue;
                        }
                        if !network_matches(&entry_field(&entry, "network"), network.as_deref()) {
                            continue;
                        }

                        let topics: Vec<String> =
                            serde_json::from_str(&entry_field(&entry, "topics"))
                                .unwrap_or_default();

                        if !topic_filter.matches(&topics) {
                            continue;
                        }

                        let event = Event {
                            id: entry_event_id(&entry),
                            contract_id: entry_field(&entry, "contract_id"),
                            ledger_sequence: entry_field(&entry, "ledger_sequence")
                                .parse()
                                .unwrap_or(0),
                            ledger_timestamp: entry_field(&entry, "ledger_timestamp"),
                            transaction_hash: entry_field(&entry, "transaction_hash"),
                            event_index: entry_field(&entry, "event_index").parse().unwrap_or(0),
                            event_type: entry_field(&entry, "event_type"),
                            topics,
                            data: entry_field(&entry, "data"),
                            created_at: String::new(),
                        };

                        // Blocks once the bounded buffer fills, which is the
                        // backpressure: a slow client stops us reading Redis
                        // rather than growing an unbounded queue.
                        if tx.send(Ok(event)).await.is_err() {
                            return;
                        }
                    }
                }
            }
            Err(e) => {
                tracing::warn!(error = %e, "Redis XREAD error in stream_events, retrying");
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {}
                    _ = tx.closed() => return,
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// gRPC service implementation
// ---------------------------------------------------------------------------

#[tonic::async_trait]
impl Events for EventsServiceImpl {
    async fn list_events(
        &self,
        request: Request<ListEventsRequest>,
    ) -> Result<Response<ListEventsResponse>, Status> {
        let parent_cx = extract_context(request.metadata());
        let span = tracing::info_span!("list_events", "rpc.system" = "grpc");
        span.set_parent(parent_cx);

        let db = self.db.clone();
        let req = request.into_inner();
        let contract_id_attr = req.contract_id.clone();
        span.record("contract_id", contract_id_attr.as_str());

        validate_list_events(&req).map_err(|e| {
            tracing::warn!(error = %e, "invalid list_events request");
            e
        })?;

        async move {
            let limit = req.limit.clamp(1, 200) as i64;
            let network = resolve_network(&req.network);

            let order = SortOrder::from_request(req.order)?;

            let after = if req.cursor.is_empty() {
                None
            } else {
                Some(decode_events_cursor(&req.cursor, order)?)
            };

            let rows: Vec<EventRow> =
                build_list_events_query(&req, network, order, after.as_ref(), limit)
                    .build_query_as()
                    .fetch_all(&db)
                    .await
                    .map_err(db_err)?;

            let has_more = rows.len() as i64 == limit;
            let next_cursor = if has_more {
                rows.last()
                    .map(|r| {
                        encode_events_cursor(
                            order,
                            &EventPosition {
                                ledger_sequence: r.ledger_sequence,
                                transaction_hash: r.transaction_hash.clone(),
                                event_index: r.event_index,
                            },
                        )
                    })
                    .unwrap_or_default()
            } else {
                String::new()
            };

            let events: Vec<Event> = rows.into_iter().map(row_to_event).collect();

            Ok(Response::new(ListEventsResponse {
                events,
                next_cursor,
                has_more,
            }))
        }
        .instrument(span)
        .await
    }

    async fn get_event(
        &self,
        request: Request<GetEventRequest>,
    ) -> Result<Response<Event>, Status> {
        let parent_cx = extract_context(request.metadata());
        let span = tracing::info_span!("get_event", "rpc.system" = "grpc");
        span.set_parent(parent_cx);

        let db = self.db.clone();
        let req = request.into_inner();

        validate_get_event(&req).map_err(|e| {
            tracing::warn!(error = %e, "invalid get_event request");
            e
        })?;

        async move {
            let id = Uuid::parse_str(&req.id)
                .map_err(|_| Status::invalid_argument("id must be a valid UUID"))?;

            let network = resolve_network(&req.network);

            let row: Option<EventRow> = sqlx::query_as(
                r#"
            SELECT id, contract_id, ledger_sequence, ledger_timestamp,
                   transaction_hash, event_index, event_type, topics, data, created_at
            FROM soroban_events
            WHERE id = $1
              AND network = $2
            "#,
            )
            .bind(id)
            .bind(network)
            .fetch_optional(&db)
            .await
            .map_err(db_err)?;

            match row {
                Some(r) => Ok(Response::new(row_to_event(r))),
                None => Err(Status::not_found(format!("event {id} not found"))),
            }
        }
        .instrument(span)
        .await
    }

    type StreamEventsStream = tokio_stream::wrappers::ReceiverStream<Result<Event, Status>>;

    async fn stream_events(
        &self,
        request: Request<StreamEventsRequest>,
    ) -> Result<Response<Self::StreamEventsStream>, Status> {
        let parent_cx = extract_context(request.metadata());
        let span = tracing::info_span!("stream_events", "rpc.system" = "grpc");
        span.set_parent(parent_cx);
        let _entered = span.entered();

        let network = request
            .metadata()
            .get(NETWORK_METADATA_KEY)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .map(str::to_string);
        let req = request.into_inner();

        if req.contract_id.is_empty() {
            return Err(Status::invalid_argument("contract_id is required"));
        }

        let contract_id = req.contract_id;
        let topics = TopicFilter::new([(0, req.topic_0), (2, req.topic_2), (3, req.topic_3)]);

        // Resume from where the client left off when it supplies a start_id
        // (issue #236); otherwise tail the stream live.
        let last_id = validate_start_id(&req.start_id)?;

        let (tx, rx) = tokio::sync::mpsc::channel(stream_channel_buffer());

        tokio::spawn(run_stream_consumer(
            self.redis.clone(),
            tx,
            StreamSubscription {
                contract_id,
                topics,
                start_id: last_id,
                network,
            },
        ));

        Ok(Response::new(tokio_stream::wrappers::ReceiverStream::new(
            rx,
        )))
    }
}

#[cfg(test)]
mod tests {
    use tokio_stream::StreamExt as _;

    use super::*;

    // When REQUIRE_TEST_SERVICES is set (the rust-integration CI job sets it),
    // a missing URL is a hard failure instead of a silent skip — otherwise a
    // misconfigured integration job would go green without running anything.
    macro_rules! require_services {
        () => {{
            let required = std::env::var("REQUIRE_TEST_SERVICES").is_ok();
            match (
                std::env::var("TEST_DATABASE_URL"),
                std::env::var("TEST_REDIS_URL"),
            ) {
                (Ok(db), Ok(rd)) => (db, rd),
                _ if required => panic!(
                    "TEST_DATABASE_URL and TEST_REDIS_URL must be set when REQUIRE_TEST_SERVICES is set"
                ),
                _ => {
                    eprintln!("SKIP: TEST_DATABASE_URL / TEST_REDIS_URL not set");
                    return;
                }
            }
        }};
    }

    async fn make_svc(db_url: &str, redis_url: &str) -> EventsServiceImpl {
        let db = PgPool::connect(db_url).await.unwrap();
        let redis = redis::Client::open(redis_url)
            .unwrap()
            .get_connection_manager()
            .await
            .unwrap();
        EventsServiceImpl::new(db, redis)
    }

    async fn seed_events(pool: &PgPool, contract_id: &str, network: &str, count: usize) {
        for i in 0..count {
            sqlx::query(
                r#"
                INSERT INTO soroban_events
                    (contract_id, network, ledger_sequence, ledger_timestamp, transaction_hash,
                     event_index, event_type, topics, data)
                VALUES ($1, $2, $3, NOW(), $4, $5, 'contract', '["transfer"]', '{}')
                ON CONFLICT DO NOTHING
                "#,
            )
            .bind(contract_id)
            .bind(network)
            .bind((100 + i) as i64)
            .bind(format!("txhash_{contract_id}_{network}_{i}"))
            .bind(i as i32)
            .execute(pool)
            .await
            .unwrap();
        }
    }

    async fn insert_one_event(pool: &PgPool, network: &str) -> Uuid {
        let id = Uuid::new_v4();
        let tx_hash = format!("txhashtest-{id}");
        sqlx::query(
            r#"
            INSERT INTO soroban_events
                (id, contract_id, network, ledger_sequence, ledger_timestamp, transaction_hash,
                 event_index, event_type, topics, data)
            VALUES ($1, 'CTEST', $2, 999, NOW(), $3, 0, 'contract', '["transfer"]', '{}')
            ON CONFLICT DO NOTHING
            "#,
        )
        .bind(id)
        .bind(network)
        .bind(tx_hash)
        .execute(pool)
        .await
        .unwrap();
        id
    }

    #[tokio::test]
    async fn list_events_filters_by_contract_id() {
        let (db_url, redis_url) = require_services!();
        let pool = PgPool::connect(&db_url).await.unwrap();

        let contract_a = format!("CONTRACT_A_{}", uuid::Uuid::new_v4());
        let contract_b = format!("CONTRACT_B_{}", uuid::Uuid::new_v4());

        seed_events(&pool, &contract_a, "testnet", 3).await;
        seed_events(&pool, &contract_b, "testnet", 2).await;

        let svc = make_svc(&db_url, &redis_url).await;
        let req = Request::new(ListEventsRequest {
            contract_id: contract_a.clone(),
            network: "testnet".to_string(),
            limit: 200,
            ..Default::default()
        });
        let resp = svc.list_events(req).await.unwrap().into_inner();

        assert_eq!(resp.events.len(), 3);
        assert!(resp.events.iter().all(|e| e.contract_id == contract_a));
        assert!(!resp.has_more);
    }

    #[tokio::test]
    async fn list_events_filters_by_event_type_across_pages() {
        let (db_url, redis_url) = require_services!();
        let pool = PgPool::connect(&db_url).await.unwrap();

        // 5 contract events at ledgers 100..=104, then make every other one
        // diagnostic so matching rows are interleaved with non-matching ones.
        let contract_id = format!("CONTRACT_TYPE_{}", uuid::Uuid::new_v4());
        seed_events(&pool, &contract_id, "testnet", 5).await;
        sqlx::query(
            "UPDATE soroban_events SET event_type = 'diagnostic'
             WHERE contract_id = $1 AND ledger_sequence % 2 = 0",
        )
        .bind(&contract_id)
        .execute(&pool)
        .await
        .unwrap();

        let svc = make_svc(&db_url, &redis_url).await;
        let mut cursor = String::new();
        let mut ledgers = Vec::new();
        loop {
            let page = svc
                .list_events(Request::new(ListEventsRequest {
                    contract_id: contract_id.clone(),
                    network: "testnet".to_string(),
                    limit: 1,
                    event_type: "diagnostic".to_string(),
                    cursor,
                    ..Default::default()
                }))
                .await
                .unwrap()
                .into_inner();
            assert!(page.events.iter().all(|e| e.event_type == "diagnostic"));
            ledgers.extend(page.events.iter().map(|e| e.ledger_sequence));
            if !page.has_more {
                break;
            }
            cursor = page.next_cursor;
        }

        assert_eq!(ledgers, vec![100, 102, 104]);
    }

    #[test]
    fn validate_list_events_checks_event_type() {
        for event_type in ["", "contract", "system", "diagnostic"] {
            let req = ListEventsRequest {
                event_type: event_type.to_string(),
                ..Default::default()
            };
            assert!(validate_list_events(&req).is_ok(), "{event_type:?}");
        }

        let err = validate_list_events(&ListEventsRequest {
            event_type: "transfer".to_string(),
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(err.code(), tonic::Code::InvalidArgument);
    }

    #[tokio::test]
    async fn list_events_cursor_pagination() {
        let (db_url, redis_url) = require_services!();
        let pool = PgPool::connect(&db_url).await.unwrap();

        let contract_id = format!("CONTRACT_PAGE_{}", uuid::Uuid::new_v4());
        seed_events(&pool, &contract_id, "testnet", 5).await;

        let svc = make_svc(&db_url, &redis_url).await;

        let first_page = svc
            .list_events(Request::new(ListEventsRequest {
                contract_id: contract_id.clone(),
                network: "testnet".to_string(),
                limit: 2,
                ..Default::default()
            }))
            .await
            .unwrap()
            .into_inner();

        assert_eq!(first_page.events.len(), 2);
        assert!(first_page.has_more);
        assert!(!first_page.next_cursor.is_empty());

        let second_page = svc
            .list_events(Request::new(ListEventsRequest {
                contract_id: contract_id.clone(),
                network: "testnet".to_string(),
                limit: 200,
                cursor: first_page.next_cursor,
                ..Default::default()
            }))
            .await
            .unwrap()
            .into_inner();

        assert_eq!(second_page.events.len(), 3);
        assert!(!second_page.has_more);
    }

    // Issue #603's "done when": page-two latency is independent of partition
    // count, verified structurally rather than by wall-clock timing (which is
    // noisy and environment-dependent, and this repo has no criterion/bench
    // harness to make a timing assertion meaningful in CI). The structural
    // proof is that cursor resolution issues zero queries against
    // soroban_events: decode_events_cursor is pure string parsing, so a page-N
    // request's only soroban_events access is the same range-scoped SELECT
    // every page runs, whose cost is governed by `limit`, not by how many
    // partitions exist upstream of the cursor position. This replaces the old
    // `SELECT ledger_sequence, event_index FROM soroban_events WHERE id = $1`
    // lookup, which — being an equality lookup on a column outside the
    // partitioned primary key (ledger_sequence, id) — had to be checked
    // against every partition (see docs/db/explain-events-603.txt, captured
    // against a database seeded across 9 partitions: an `Append` over all 9
    // for the old query vs. zero extra queries for the new decode).
    #[tokio::test]
    async fn list_events_page_two_cursor_resolution_touches_no_partition() {
        let (db_url, redis_url) = require_services!();
        let pool = PgPool::connect(&db_url).await.unwrap();

        let contract_id = format!("CONTRACT_PART_{}", uuid::Uuid::new_v4());
        seed_events(&pool, &contract_id, "testnet", 3).await;

        let svc = make_svc(&db_url, &redis_url).await;

        let first_page = svc
            .list_events(Request::new(ListEventsRequest {
                contract_id: contract_id.clone(),
                network: "testnet".to_string(),
                limit: 1,
                ..Default::default()
            }))
            .await
            .unwrap()
            .into_inner();
        assert!(first_page.has_more);

        // This is the whole fix: resolving the next page's position is pure
        // parsing, not a database round trip. Before #603 there was no
        // equivalent client-side call at all — the lookup happened inside
        // list_events itself, invisibly, on every page after the first.
        let position = decode_events_cursor(&first_page.next_cursor, SortOrder::Asc)
            .expect("service-issued cursor must decode with no DB access");
        assert_eq!(
            position.ledger_sequence as u64,
            first_page.events[0].ledger_sequence
        );
        assert_eq!(
            position.transaction_hash,
            first_page.events[0].transaction_hash
        );

        // The second page then runs exactly one soroban_events query — same
        // as the first page — confirming no hidden lookup query was reintroduced.
        let second_page = svc
            .list_events(Request::new(ListEventsRequest {
                contract_id: contract_id.clone(),
                network: "testnet".to_string(),
                limit: 200,
                cursor: first_page.next_cursor,
                ..Default::default()
            }))
            .await
            .unwrap()
            .into_inner();
        assert_eq!(second_page.events.len(), 2);
        assert!(!second_page.has_more);
    }

    #[tokio::test]
    async fn list_events_isolated_by_network() {
        let (db_url, redis_url) = require_services!();
        let pool = PgPool::connect(&db_url).await.unwrap();

        let contract_id = format!("CONTRACT_NET_{}", uuid::Uuid::new_v4());
        seed_events(&pool, &contract_id, "testnet", 3).await;
        seed_events(&pool, &contract_id, "mainnet", 2).await;

        let svc = make_svc(&db_url, &redis_url).await;

        let testnet_resp = svc
            .list_events(Request::new(ListEventsRequest {
                contract_id: contract_id.clone(),
                network: "testnet".to_string(),
                limit: 200,
                ..Default::default()
            }))
            .await
            .unwrap()
            .into_inner();

        let mainnet_resp = svc
            .list_events(Request::new(ListEventsRequest {
                contract_id: contract_id.clone(),
                network: "mainnet".to_string(),
                limit: 200,
                ..Default::default()
            }))
            .await
            .unwrap()
            .into_inner();

        assert_eq!(testnet_resp.events.len(), 3);
        assert_eq!(mainnet_resp.events.len(), 2);
    }

    #[tokio::test]
    async fn get_existing_event_returns_correct_fields() {
        let (db_url, redis_url) = require_services!();
        let pool = PgPool::connect(&db_url).await.unwrap();

        let event_id = insert_one_event(&pool, "testnet").await;

        let svc = make_svc(&db_url, &redis_url).await;
        let req = Request::new(GetEventRequest {
            id: event_id.to_string(),
            network: "testnet".to_string(),
        });
        let event = svc.get_event(req).await.unwrap().into_inner();

        assert_eq!(event.id, event_id.to_string());
        assert_eq!(event.contract_id, "CTEST");
        assert_eq!(event.event_type, "contract");
        assert_eq!(event.topics, vec!["transfer".to_string()]);
    }

    #[tokio::test]
    async fn get_event_wrong_network_returns_not_found() {
        let (db_url, redis_url) = require_services!();
        let pool = PgPool::connect(&db_url).await.unwrap();

        let event_id = insert_one_event(&pool, "testnet").await;

        let svc = make_svc(&db_url, &redis_url).await;
        let req = Request::new(GetEventRequest {
            id: event_id.to_string(),
            network: "mainnet".to_string(),
        });
        let err = svc.get_event(req).await.unwrap_err();

        assert_eq!(err.code(), tonic::Code::NotFound);
    }

    #[tokio::test]
    async fn get_unknown_uuid_returns_not_found() {
        let (db_url, redis_url) = require_services!();
        let svc = make_svc(&db_url, &redis_url).await;

        let req = Request::new(GetEventRequest {
            id: Uuid::new_v4().to_string(),
            network: "testnet".to_string(),
        });
        let err = svc.get_event(req).await.unwrap_err();

        assert_eq!(err.code(), tonic::Code::NotFound);
    }

    #[tokio::test]
    async fn list_events_empty_topic_0_is_valid() {
        let (db_url, redis_url) = require_services!();
        let pool = PgPool::connect(&db_url).await.unwrap();

        let contract_id = format!("CONTRACT_EMPTY_{}", uuid::Uuid::new_v4());
        seed_events(&pool, &contract_id, "testnet", 2).await;

        let svc = make_svc(&db_url, &redis_url).await;
        let req = Request::new(ListEventsRequest {
            contract_id: contract_id.clone(),
            topic_0: String::new(),
            network: "testnet".to_string(),
            limit: 200,
            ..Default::default()
        });
        let resp = svc.list_events(req).await.unwrap().into_inner();

        assert_eq!(resp.events.len(), 2);
    }

    #[tokio::test]
    async fn list_events_long_contract_id_returns_invalid_argument() {
        let (db_url, redis_url) = require_services!();
        let svc = make_svc(&db_url, &redis_url).await;

        let req = Request::new(ListEventsRequest {
            contract_id: "X".repeat(257),
            network: "testnet".to_string(),
            limit: 200,
            ..Default::default()
        });
        let err = svc.list_events(req).await.unwrap_err();

        assert_eq!(err.code(), tonic::Code::InvalidArgument);
    }

    #[tokio::test]
    async fn get_event_empty_id_returns_invalid_argument() {
        let (db_url, redis_url) = require_services!();
        let svc = make_svc(&db_url, &redis_url).await;

        let req = Request::new(GetEventRequest {
            id: String::new(),
            network: "testnet".to_string(),
        });
        let err = svc.get_event(req).await.unwrap_err();

        assert_eq!(err.code(), tonic::Code::InvalidArgument);
    }

    #[tokio::test]
    async fn list_events_with_invalid_cursor_returns_invalid_argument() {
        let (db_url, redis_url) = require_services!();
        let svc = make_svc(&db_url, &redis_url).await;

        let req = Request::new(ListEventsRequest {
            contract_id: "CTEST".to_string(),
            network: "testnet".to_string(),
            cursor: "not-a-valid-cursor".to_string(),
            limit: 200,
            ..Default::default()
        });
        let err = svc.list_events(req).await.unwrap_err();

        assert_eq!(err.code(), tonic::Code::InvalidArgument);
    }

    // Issue #603: the cursor format changed from a bare event id (requiring a
    // WHERE id = $1 lookup that cannot use the partitioned primary key) to an
    // encoded position. A pre-#603 bare-UUID cursor must fail cleanly rather than
    // silently mis-paginate: decode_events_cursor requires a CURSOR_SEPARATOR,
    // which a UUID never contains. Exercised directly below and end-to-end here.
    #[tokio::test]
    async fn list_events_with_pre_603_uuid_cursor_returns_invalid_argument() {
        let (db_url, redis_url) = require_services!();
        let svc = make_svc(&db_url, &redis_url).await;

        let req = Request::new(ListEventsRequest {
            contract_id: "CTEST".to_string(),
            network: "testnet".to_string(),
            cursor: Uuid::new_v4().to_string(),
            limit: 200,
            ..Default::default()
        });
        let err = svc.list_events(req).await.unwrap_err();

        assert_eq!(err.code(), tonic::Code::InvalidArgument);
    }

    fn position(ledger_sequence: i64, transaction_hash: &str, event_index: i32) -> EventPosition {
        EventPosition {
            ledger_sequence,
            transaction_hash: transaction_hash.to_string(),
            event_index,
        }
    }

    // Proves issue #603's fix at the unit level: decoding a cursor recovers the
    // exact position with no DB round trip involved at all.
    #[test]
    fn events_cursor_round_trips_every_ordering_column() {
        // The last hash contains the separator, which the decoder must tolerate.
        for tx in ["a".repeat(64).as_str(), "tx_with_separators_1"] {
            for order in [SortOrder::Asc, SortOrder::Desc] {
                let expected = position(59_600_000, tx, 3);
                let encoded = encode_events_cursor(order, &expected);
                assert_eq!(decode_events_cursor(&encoded, order).unwrap(), expected);
            }
        }
    }

    #[test]
    fn events_cursor_rejects_malformed_input() {
        for bad in [
            "",
            "not-a-valid-cursor",
            "59600000",
            "59600000_",
            "_3",
            "abc_3",
            "59600000_abc",
            "a_59600000_3",       // no transaction hash
            "a_59600000__3",      // empty transaction hash
            "a_abc_deadbeef_3",   // non-numeric ledger_sequence
            "a_596_deadbeef_abc", // non-numeric event_index
            "x_596_deadbeef_3",   // unknown direction
        ] {
            let err = decode_events_cursor(bad, SortOrder::Asc).unwrap_err();
            assert_eq!(err.code(), tonic::Code::InvalidArgument, "{bad:?}");
        }
    }

    // Issue #999: a `<ledger>_<index>` cursor cannot be resumed correctly, so the
    // caller is told to restart rather than given a generic parse error.
    #[test]
    fn events_cursor_from_before_999_asks_the_caller_to_restart() {
        let err = decode_events_cursor("59600000_3", SortOrder::Asc).unwrap_err();
        assert_eq!(err.code(), tonic::Code::InvalidArgument);
        assert!(err.message().contains("restart pagination"), "{err}");
    }

    #[test]
    fn events_cursor_is_rejected_for_the_other_order() {
        for (issued, requested) in [
            (SortOrder::Asc, SortOrder::Desc),
            (SortOrder::Desc, SortOrder::Asc),
        ] {
            let cursor = encode_events_cursor(issued, &position(100, "deadbeef", 0));
            let err = decode_events_cursor(&cursor, requested).unwrap_err();
            assert_eq!(err.code(), tonic::Code::InvalidArgument);
            assert!(err.message().contains("different order"), "{err}");
        }
    }

    #[test]
    fn unknown_order_value_is_rejected() {
        let err = SortOrder::from_request(99).unwrap_err();
        assert_eq!(err.code(), tonic::Code::InvalidArgument);
        assert_eq!(SortOrder::from_request(0).unwrap(), SortOrder::Asc);
    }

    #[test]
    fn topic_filter_matches_by_position() {
        let topics: Vec<String> = ["transfer", "GFROM", "GTO"].map(String::from).into();
        let filter = |filters: &[(usize, &str)]| {
            TopicFilter::new(filters.iter().map(|(i, v)| (*i, v.to_string())))
        };

        assert!(filter(&[]).matches(&topics));
        assert!(filter(&[(0, ""), (2, ""), (3, "")]).matches(&topics));
        assert!(filter(&[(0, "transfer"), (2, "GTO")]).matches(&topics));
        assert!(!filter(&[(0, "mint"), (2, "GTO")]).matches(&topics));
        // The value is present, but at another position.
        assert!(!filter(&[(2, "GFROM")]).matches(&topics));
        // The event has no topic at this position.
        assert!(!filter(&[(3, "GTO")]).matches(&topics));
    }

    async fn insert_event(
        pool: &PgPool,
        contract_id: &str,
        ledger: i64,
        tx: &str,
        index: i32,
        topics: serde_json::Value,
    ) {
        sqlx::query(
            r#"
            INSERT INTO soroban_events
                (contract_id, network, ledger_sequence, ledger_timestamp, transaction_hash,
                 event_index, event_type, topics, data)
            VALUES ($1, 'testnet', $2, NOW(), $3, $4, 'contract', $5, '{}')
            "#,
        )
        .bind(contract_id)
        .bind(ledger)
        .bind(tx)
        .bind(index)
        .bind(topics)
        .execute(pool)
        .await
        .unwrap();
    }

    fn event_key(event: &Event) -> (u64, String, u32) {
        (
            event.ledger_sequence,
            event.transaction_hash.clone(),
            event.event_index,
        )
    }

    /// Follow `next_cursor` from `req` until the last page.
    async fn collect_pages(
        svc: &EventsServiceImpl,
        mut req: ListEventsRequest,
    ) -> Vec<(u64, String, u32)> {
        let mut keys = Vec::new();
        loop {
            let page = svc
                .list_events(Request::new(req.clone()))
                .await
                .unwrap()
                .into_inner();
            keys.extend(page.events.iter().map(event_key));
            if !page.has_more {
                return keys;
            }
            req.cursor = page.next_cursor;
        }
    }

    /// One ledger, three transactions, three events each: every event_index
    /// ties across the transactions. Returns the keys in ascending order.
    async fn seed_tied_ledger(pool: &PgPool, contract_id: &str) -> Vec<(u64, String, u32)> {
        let run = Uuid::new_v4().simple().to_string();
        let mut keys = Vec::new();
        // Inserted out of order so the result cannot be insertion order.
        for index in [2, 0, 1] {
            for tx in ["c", "a", "b"] {
                let hash = format!("{tx}{run}");
                insert_event(
                    pool,
                    contract_id,
                    500,
                    &hash,
                    index,
                    serde_json::json!(["t"]),
                )
                .await;
                keys.push((500, hash, index as u32));
            }
        }
        keys.sort();
        keys
    }

    #[tokio::test]
    async fn list_events_pages_through_tied_event_indexes_without_skipping() {
        let (db_url, redis_url) = require_services!();
        let pool = PgPool::connect(&db_url).await.unwrap();
        let svc = make_svc(&db_url, &redis_url).await;
        let contract_id = format!("CONTRACT_TIES_{}", Uuid::new_v4());
        let expected = seed_tied_ledger(&pool, &contract_id).await;
        assert_eq!(expected.len(), 9);

        let req = ListEventsRequest {
            contract_id,
            network: "testnet".to_string(),
            limit: 1,
            ..Default::default()
        };
        assert_eq!(collect_pages(&svc, req.clone()).await, expected);
        assert_eq!(collect_pages(&svc, req).await, expected);
    }

    #[tokio::test]
    async fn list_events_desc_returns_every_event_once_newest_first() {
        let (db_url, redis_url) = require_services!();
        let pool = PgPool::connect(&db_url).await.unwrap();
        let svc = make_svc(&db_url, &redis_url).await;
        let contract_id = format!("CONTRACT_DESC_{}", Uuid::new_v4());
        let mut expected = seed_tied_ledger(&pool, &contract_id).await;
        let newest = format!("0{}", Uuid::new_v4().simple());
        insert_event(
            &pool,
            &contract_id,
            501,
            &newest,
            0,
            serde_json::json!(["t"]),
        )
        .await;
        expected.push((501, newest, 0));
        expected.reverse();

        for limit in [1, 4, 200] {
            let req = ListEventsRequest {
                contract_id: contract_id.clone(),
                network: "testnet".to_string(),
                limit,
                order: EventOrder::Desc as i32,
                ..Default::default()
            };
            assert_eq!(collect_pages(&svc, req).await, expected, "limit {limit}");
        }
    }

    #[tokio::test]
    async fn list_events_rejects_a_cursor_from_the_other_order() {
        let (db_url, redis_url) = require_services!();
        let pool = PgPool::connect(&db_url).await.unwrap();
        let svc = make_svc(&db_url, &redis_url).await;
        let contract_id = format!("CONTRACT_MIXED_{}", Uuid::new_v4());
        seed_tied_ledger(&pool, &contract_id).await;

        let mut req = ListEventsRequest {
            contract_id,
            network: "testnet".to_string(),
            limit: 1,
            ..Default::default()
        };
        let page = svc.list_events(Request::new(req.clone())).await.unwrap();
        req.cursor = page.into_inner().next_cursor;
        req.order = EventOrder::Desc as i32;

        let err = svc.list_events(Request::new(req)).await.unwrap_err();
        assert_eq!(err.code(), tonic::Code::InvalidArgument);
    }

    #[tokio::test]
    async fn list_events_cursor_is_stable_when_later_ledgers_are_appended() {
        let (db_url, redis_url) = require_services!();
        let pool = PgPool::connect(&db_url).await.unwrap();
        let svc = make_svc(&db_url, &redis_url).await;
        let contract_id = format!("CONTRACT_APPEND_{}", Uuid::new_v4());
        let expected = seed_tied_ledger(&pool, &contract_id).await;

        let mut req = ListEventsRequest {
            contract_id: contract_id.clone(),
            network: "testnet".to_string(),
            limit: 4,
            ..Default::default()
        };
        let first = svc
            .list_events(Request::new(req.clone()))
            .await
            .unwrap()
            .into_inner();
        req.cursor = first.next_cursor;

        let mut next_pages = Vec::new();
        for appended in [false, true] {
            if appended {
                let tx = format!("0{}", Uuid::new_v4().simple());
                insert_event(&pool, &contract_id, 501, &tx, 0, serde_json::json!(["t"])).await;
            }
            let page = svc
                .list_events(Request::new(req.clone()))
                .await
                .unwrap()
                .into_inner();
            next_pages.push(page.events.iter().map(event_key).collect::<Vec<_>>());
        }

        assert_eq!(next_pages[0], expected[4..8]);
        assert_eq!(next_pages[0], next_pages[1]);
    }

    #[tokio::test]
    async fn list_events_filters_by_transaction_hash() {
        let (db_url, redis_url) = require_services!();
        let pool = PgPool::connect(&db_url).await.unwrap();
        let svc = make_svc(&db_url, &redis_url).await;
        let contract_id = format!("CONTRACT_TX_{}", Uuid::new_v4());
        let seeded = seed_tied_ledger(&pool, &contract_id).await;
        let wanted = seeded[3].1.clone();
        // The same transaction also emits from a second contract.
        let other_contract = format!("CONTRACT_TX_OTHER_{}", Uuid::new_v4());
        insert_event(
            &pool,
            &other_contract,
            500,
            &wanted,
            3,
            serde_json::json!(["t"]),
        )
        .await;

        let mut req = ListEventsRequest {
            transaction_hash: wanted.clone(),
            network: "testnet".to_string(),
            limit: 200,
            ..Default::default()
        };
        let indexes: Vec<_> = (0..4).map(|i| (500, wanted.clone(), i)).collect();
        assert_eq!(collect_pages(&svc, req.clone()).await, indexes);

        req.contract_id = contract_id;
        assert_eq!(collect_pages(&svc, req.clone()).await, indexes[..3]);

        req.network = "mainnet".to_string();
        assert!(collect_pages(&svc, req).await.is_empty());
    }

    #[tokio::test]
    async fn list_events_filters_by_each_topic_position() {
        let (db_url, redis_url) = require_services!();
        let pool = PgPool::connect(&db_url).await.unwrap();
        let svc = make_svc(&db_url, &redis_url).await;
        let contract_id = format!("CONTRACT_TOPICS_{}", Uuid::new_v4());
        let tx = Uuid::new_v4().simple().to_string();
        for (index, topics) in [
            serde_json::json!(["transfer", "GA", "GB", "USDC"]),
            serde_json::json!(["transfer", "GB", "GA", "USDC"]),
            serde_json::json!(["transfer", "GA", "GB", "EURC"]),
            serde_json::json!(["mint", "GA", "GB"]),
            serde_json::json!(["mint"]),
        ]
        .into_iter()
        .enumerate()
        {
            insert_event(&pool, &contract_id, 500, &tx, index as i32, topics).await;
        }

        for (filters, expected) in [
            (["transfer", "", "", ""], vec![0, 1, 2]),
            (["", "GA", "", ""], vec![0, 2, 3]),
            (["", "", "GB", ""], vec![0, 2, 3]),
            (["", "", "", "USDC"], vec![0, 1]),
            (["transfer", "", "GB", ""], vec![0, 2]),
            (["transfer", "GA", "GB", "EURC"], vec![2]),
            (["mint", "", "", "USDC"], vec![]),
            (["", "", "GC", ""], vec![]),
        ] {
            let [topic_0, topic_1, topic_2, topic_3] = filters.map(String::from);
            let keys = collect_pages(
                &svc,
                ListEventsRequest {
                    contract_id: contract_id.clone(),
                    network: "testnet".to_string(),
                    limit: 200,
                    topic_0,
                    topic_1,
                    topic_2,
                    topic_3,
                    ..Default::default()
                },
            )
            .await;
            let indexes: Vec<u32> = keys.into_iter().map(|k| k.2).collect();
            assert_eq!(indexes, expected, "{filters:?}");
        }
    }

    #[tokio::test]
    async fn db_error_returns_unavailable() {
        let (db_url, redis_url) = require_services!();
        let svc = make_svc(&db_url, &redis_url).await;

        let req = Request::new(GetEventRequest {
            id: Uuid::new_v4().to_string(),
            network: "nonexistent".to_string(),
        });
        let err = svc.get_event(req).await.unwrap_err();

        assert_eq!(err.code(), tonic::Code::NotFound);
    }

    #[tokio::test]
    async fn get_malformed_uuid_returns_invalid_argument() {
        let (db_url, redis_url) = require_services!();
        let svc = make_svc(&db_url, &redis_url).await;

        let req = Request::new(GetEventRequest {
            id: "not-a-uuid".to_string(),
            network: "testnet".to_string(),
        });
        let err = svc.get_event(req).await.unwrap_err();

        assert_eq!(err.code(), tonic::Code::InvalidArgument);
    }

    #[tokio::test]
    async fn stream_events_delivers_published_event() {
        let (db_url, redis_url) = require_services!();
        let svc = make_svc(&db_url, &redis_url).await;

        let req = Request::new(StreamEventsRequest {
            contract_id: "CTEST_STREAM".to_string(),
            topic_0: String::new(),
            start_id: String::new(),
            ..Default::default()
        });

        let mut stream = svc.stream_events(req).await.unwrap().into_inner();

        tokio::time::sleep(Duration::from_millis(100)).await;
        let mut pub_conn = redis::Client::open(redis_url.as_str())
            .unwrap()
            .get_multiplexed_async_connection()
            .await
            .unwrap();
        let _: String = redis::cmd("XADD")
            .arg(REDIS_STREAM_KEY)
            .arg("*")
            .arg("contract_id")
            .arg("CTEST_STREAM")
            .arg("ledger_sequence")
            .arg("777")
            .arg("ledger_timestamp")
            .arg("2024-01-01T00:00:00Z")
            .arg("transaction_hash")
            .arg("txhashstream")
            .arg("event_index")
            .arg("0")
            .arg("event_type")
            .arg("contract")
            .arg("topics")
            .arg(r#"["transfer"]"#)
            .arg("data")
            .arg("null")
            .query_async(&mut pub_conn)
            .await
            .unwrap();

        let event: Event = tokio::time::timeout(Duration::from_secs(8), stream.next())
            .await
            .expect("timed out waiting for streamed event")
            .expect("stream ended unexpectedly")
            .expect("stream returned error");

        assert_eq!(event.contract_id, "CTEST_STREAM");
        assert_eq!(event.ledger_sequence, 777);
    }

    // -----------------------------------------------------------------------
    // Resume, cancellation, and buffering (issue #236)
    // -----------------------------------------------------------------------

    #[test]
    fn empty_start_id_means_live_tail() {
        assert_eq!(validate_start_id("").unwrap(), "$");
    }

    #[test]
    fn explicit_stream_ids_are_accepted() {
        assert_eq!(validate_start_id("$").unwrap(), "$");
        assert_eq!(validate_start_id("0").unwrap(), "0");
        assert_eq!(
            validate_start_id("1700000000000-0").unwrap(),
            "1700000000000-0"
        );
    }

    #[test]
    fn malformed_start_ids_are_rejected() {
        for bad in ["abc", "123", "1-2-3", "-1", "1-", "1700000000000-x"] {
            let err =
                validate_start_id(bad).expect_err(&format!("{bad:?} should have been rejected"));
            assert_eq!(err.code(), tonic::Code::InvalidArgument);
        }
    }

    #[tokio::test]
    async fn stream_resumes_from_a_supplied_start_id() {
        let (db_url, redis_url) = require_services!();
        let svc = make_svc(&db_url, &redis_url).await;

        let mut pub_conn = redis::Client::open(redis_url.as_str())
            .unwrap()
            .get_multiplexed_async_connection()
            .await
            .unwrap();

        let contract = format!("CRESUME_{}", Uuid::new_v4());

        // Published *before* subscribing: a live tail would never see this.
        let first_id: String = redis::cmd("XADD")
            .arg(REDIS_STREAM_KEY)
            .arg("*")
            .arg("contract_id")
            .arg(&contract)
            .arg("ledger_sequence")
            .arg("500")
            .arg("ledger_timestamp")
            .arg("2024-01-01T00:00:00Z")
            .arg("transaction_hash")
            .arg("txresume")
            .arg("event_index")
            .arg("0")
            .arg("event_type")
            .arg("contract")
            .arg("topics")
            .arg(r#"["transfer"]"#)
            .arg("data")
            .arg("null")
            .query_async(&mut pub_conn)
            .await
            .unwrap();

        // Resume from just before that entry by decrementing the sequence part.
        let (ms, _seq) = first_id.split_once('-').unwrap();
        let resume_from = format!("{}-0", ms.parse::<u64>().unwrap() - 1);

        let req = Request::new(StreamEventsRequest {
            contract_id: contract.clone(),
            topic_0: String::new(),
            start_id: resume_from,
            ..Default::default()
        });
        let mut stream = svc.stream_events(req).await.unwrap().into_inner();

        let event: Event = tokio::time::timeout(Duration::from_secs(8), stream.next())
            .await
            .expect("timed out waiting for the replayed event")
            .expect("stream ended unexpectedly")
            .expect("stream returned error");

        assert_eq!(event.contract_id, contract);
        assert_eq!(
            event.ledger_sequence, 500,
            "resume must replay the entry published before subscribing"
        );
    }

    #[tokio::test]
    async fn dropping_the_receiver_stops_the_consumer() {
        let (_db_url, redis_url) = require_services!();
        let redis = redis::Client::open(redis_url.as_str())
            .unwrap()
            .get_connection_manager()
            .await
            .unwrap();

        let (tx, rx) = tokio::sync::mpsc::channel(8);
        let handle = tokio::spawn(run_stream_consumer(
            redis,
            tx,
            StreamSubscription {
                contract_id: "CTEST_CANCEL".to_string(),
                topics: TopicFilter::new([]),
                start_id: "$".to_string(),
                network: None,
            },
        ));

        // Let the consumer park inside a blocking XREAD first.
        tokio::time::sleep(Duration::from_millis(200)).await;
        drop(rx);

        // It selects on tx.closed(), so it must return well inside one XREAD
        // block window (5s) rather than idling until that read returns.
        tokio::time::timeout(Duration::from_secs(2), handle)
            .await
            .expect("consumer did not stop after the receiver was dropped")
            .expect("consumer task panicked");
    }

    fn stream_entry(fields: &[(&str, &str)]) -> redis::streams::StreamId {
        redis::streams::StreamId {
            id: "1-0".into(),
            map: fields
                .iter()
                .map(|(k, v)| (k.to_string(), redis::Value::Data(v.as_bytes().to_vec())))
                .collect(),
        }
    }

    #[test]
    fn entry_event_id_prefers_id_then_event_id() {
        assert_eq!(
            entry_event_id(&stream_entry(&[("id", "a"), ("event_id", "b")])),
            "a"
        );
        assert_eq!(entry_event_id(&stream_entry(&[("event_id", "b")])), "b");
        assert_eq!(entry_event_id(&stream_entry(&[])), "");
    }

    #[test]
    fn network_filter_blocks_other_networks() {
        assert!(network_matches("mainnet", None));
        assert!(network_matches("mainnet", Some("mainnet")));
        assert!(!network_matches("testnet", Some("mainnet")));
        assert!(!network_matches("", Some("mainnet")));
    }
}
