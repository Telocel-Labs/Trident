package handlers

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"github.com/Depo-dev/trident/services/api/cursor"
	"github.com/Depo-dev/trident/services/api/gen"
	"github.com/Depo-dev/trident/services/api/internal/httputil"
	"github.com/Depo-dev/trident/services/api/middleware"
	"github.com/Depo-dev/trident/services/api/validation"
	"github.com/jackc/pgx/v5"
)

// eventsRowQuerier is the minimal pool capability ListEvents needs to
// translate a from/to timestamp window into a ledger range (issue #1003). A
// narrow interface — rather than taking *pgxpool.Pool directly — lets tests
// supply a fake single-row querier instead of a real Postgres connection.
// *pgxpool.Pool satisfies it already.
type eventsRowQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// grpcCallTimeout is the per-call deadline applied to all gRPC backend requests.
const grpcCallTimeout = 10 * time.Second

// ListEventsResponse is the response envelope for GET /v1/events.
type ListEventsResponse struct {
	Events     []*EventJSON `json:"events"`
	HasMore    bool         `json:"has_more"`
	NextCursor *string      `json:"next_cursor"`
}

// EventJSON is the JSON representation of an event
type EventJSON struct {
	ID              string   `json:"id"`
	ContractID      string   `json:"contract_id"`
	LedgerSequence  uint64   `json:"ledger_sequence"`
	LedgerTimestamp string   `json:"ledger_timestamp"`
	TransactionHash string   `json:"transaction_hash"`
	EventIndex      uint32   `json:"event_index"`
	EventType       string   `json:"event_type"`
	Topics          []string `json:"topics"`
	Data            string   `json:"data"`
	CreatedAt       string   `json:"created_at"`
}

// eventsClient is set at initialization
var eventsClient gen.EventsClient

// SetEventsClient sets the gRPC events client (called from main)
func SetEventsClient(client gen.EventsClient) {
	eventsClient = client
}

// listEventsQueryParams are the query parameters GET /v1/events accepts. Every
// one must change the gRPC request: a filter that is accepted but not forwarded
// returns unfiltered data with a 200 (issue #950).
var listEventsQueryParams = []string{
	"limit", "ledgerFrom", "ledgerTo", "from", "to", "contractId", "cursor",
	"event_type", "topic0", "topic1", "topic2", "topic3", "txHash", "order",
}

// timeRangeToLedgerRange translates a [from, to) timestamp window into an
// inclusive ledger_sequence range using an indexed MIN/MAX lookup scoped to
// network, then hands that range to the same ledgerFrom/ledgerTo predicate
// GET /v1/events already applies — so partition pruning and every other
// ledger-range code path are exercised exactly as they are for an explicit
// ledgerFrom/ledgerTo (issue #1003).
//
// A window with no events in it is not an error: it returns (nil, nil, nil)
// so the caller can short-circuit to an empty result instead of asking the
// gRPC backend for an unbounded (ledgerFrom=0, ledgerTo=0) query.
func timeRangeToLedgerRange(ctx context.Context, pool eventsRowQuerier, network string, from, to time.Time) (ledgerFrom, ledgerTo *uint64, err error) {
	var minSeq, maxSeq *int64
	err = pool.QueryRow(ctx,
		`SELECT MIN(ledger_sequence), MAX(ledger_sequence)
		 FROM soroban_events
		 WHERE network = $1 AND ledger_timestamp >= $2 AND ledger_timestamp < $3`,
		network, from, to,
	).Scan(&minSeq, &maxSeq)
	if err != nil && err != pgx.ErrNoRows {
		return nil, nil, err
	}
	if minSeq == nil || maxSeq == nil {
		return nil, nil, nil
	}
	from64 := uint64(*minSeq)
	to64 := uint64(*maxSeq)
	return &from64, &to64, nil
}

// ListEvents handles GET /v1/events (issues #42, #44, #143, #1003).
//
// Validates query parameters and decodes the opaque pagination cursor before
// forwarding to the gRPC backend. The network is derived from the authenticated
// API key context and enforced server-side — callers cannot override it.
// Returns 400 on any validation failure.
//
// pool is used only to translate an explicit from/to timestamp window into a
// ledger_sequence range (issue #1003); every other code path is unchanged by
// its presence, including when pool is nil (a from/to request then answers
// UNAVAILABLE instead of silently ignoring the filter, matching how the
// handler already answers when eventsClient is nil).
func ListEvents(pool eventsRowQuerier) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		// Input is validated before backend availability: a malformed request is
		// invalid whether or not the gRPC backend is up, and answering 503 for it
		// tells the client to retry something that can never succeed (#222).
		q := r.URL.Query()
		// An unrecognised parameter is a client bug — a typo'd `limitt` silently
		// changing the page size hides it — so it is rejected, not ignored (#222).
		if verr := validation.RejectUnknownParams(q, listEventsQueryParams...); verr != nil {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, verr.Message)
			return
		}

		params, verr := validation.ValidateQueryEvents(
			q.Get("limit"),
			q.Get("ledgerFrom"),
			q.Get("ledgerTo"),
			q.Get("from"),
			q.Get("to"),
			q.Get("contractId"),
			q.Get("cursor"),
			q.Get("event_type"),
		)
		if verr != nil {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, verr.Message)
			return
		}

		// Decode opaque cursor → internal paging token (issues #44, #222).
		pagingToken, verr := validation.ValidateCursor("cursor", q.Get("cursor"))
		if verr != nil {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, verr.Message)
			return
		}

		txHash, verr := validation.ValidateTransactionHash("txHash", q.Get("txHash"))
		if verr != nil {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, verr.Message)
			return
		}

		order, verr := validation.ValidateOrder("order", q.Get("order"))
		if verr != nil {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, verr.Message)
			return
		}

		if eventsClient == nil {
			httputil.WriteErrorCtx(r.Context(), w, http.StatusServiceUnavailable, httputil.INTERNAL, "gRPC backend unavailable")
			return
		}

		// Network is enforced server-side from the authenticated API key context.
		// Unauthenticated requests default to "testnet".
		network := middleware.NetworkFromContext(r.Context())

		var ledgerFrom, ledgerTo *uint64
		if params.LedgerFrom != nil {
			v := uint64(*params.LedgerFrom)
			ledgerFrom = &v
		}
		if params.LedgerTo != nil {
			v := uint64(*params.LedgerTo)
			ledgerTo = &v
		}
		if params.TimeFrom != nil {
			if pool == nil {
				httputil.WriteErrorCtx(r.Context(), w, http.StatusServiceUnavailable, httputil.UNAVAILABLE, "from/to filtering is unavailable")
				return
			}
			translateCtx, cancel := context.WithTimeout(r.Context(), grpcCallTimeout)
			tf, tt, err := timeRangeToLedgerRange(translateCtx, pool, network, *params.TimeFrom, *params.TimeTo)
			cancel()
			if err != nil {
				slog.ErrorContext(r.Context(), "translate from/to to ledger range failed", "err", err)
				httputil.WriteErrorCtx(r.Context(), w, http.StatusInternalServerError, httputil.INTERNAL, "failed to resolve time range")
				return
			}
			if tf == nil {
				// Nothing in soroban_events falls inside the window: answer an
				// empty page rather than letting an all-zero ledgerFrom/ledgerTo
				// fall through as "unbounded" and return unrelated events.
				writeJSON(w, http.StatusOK, ListEventsResponse{Events: []*EventJSON{}, HasMore: false})
				return
			}
			ledgerFrom, ledgerTo = tf, tt
		}

		grpcReq := &gen.ListEventsRequest{
			ContractId:      params.ContractID,
			Topic_0:         q.Get("topic0"),
			Topic_1:         q.Get("topic1"),
			Topic_2:         q.Get("topic2"),
			Topic_3:         q.Get("topic3"),
			TransactionHash: txHash,
			Order:           eventOrderToProto(order),
			Cursor:          pagingToken,
			Limit:           uint32(params.Limit),
			Network:         network,
			EventType:       params.EventType,
		}

		if ledgerFrom != nil {
			grpcReq.LedgerFrom = *ledgerFrom
		}
		if ledgerTo != nil {
			grpcReq.LedgerTo = *ledgerTo
		}

		ctx, cancel := context.WithTimeout(r.Context(), grpcCallTimeout)
		defer cancel()

		resp, err := eventsClient.ListEvents(ctx, grpcReq)
		if err != nil {
			statusCode, code := httputil.GRPCToHTTP(err)
			slog.ErrorContext(r.Context(), "grpc ListEvents failed", "err", err)
			httputil.WriteErrorCtx(r.Context(), w, statusCode, code, "failed to fetch events")
			return
		}

		events := make([]*EventJSON, len(resp.Events))
		for i, event := range resp.Events {
			events[i] = protoEventToJSON(event)
		}

		hasMore := resp.HasMore
		var nextCursor *string
		if resp.NextCursor != "" {
			encoded := cursor.Encode(resp.NextCursor)
			nextCursor = &encoded
		}

		writeJSON(w, http.StatusOK, ListEventsResponse{
			Events:     events,
			HasMore:    hasMore,
			NextCursor: nextCursor,
		})
	}
}

// GetEvent handles GET /v1/events/{id}.
//
// Validates the :id path parameter as a UUID v4 (issue #42). The network is
// derived from the authenticated API key context to prevent cross-network
// data exposure. Returns 400 when the format is invalid.
func GetEvent(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if verr := validation.ValidateEventID(id); verr != nil {
		httputil.WriteErrorCtx(r.Context(), w, http.StatusBadRequest, httputil.INVALID_ARGUMENT, verr.Message)
		return
	}

	if eventsClient == nil {
		httputil.WriteErrorCtx(r.Context(), w, http.StatusServiceUnavailable, httputil.INTERNAL, "gRPC backend unavailable")
		return
	}

	// Network enforced from authenticated API key context.
	network := middleware.NetworkFromContext(r.Context())

	ctx, cancel := context.WithTimeout(r.Context(), grpcCallTimeout)
	defer cancel()

	event, err := eventsClient.GetEvent(ctx, &gen.GetEventRequest{Id: id, Network: network})
	if err != nil {
		statusCode, code := httputil.GRPCToHTTP(err)
		slog.ErrorContext(r.Context(), "grpc GetEvent failed", "err", err)
		// "event not found" only fits a 404; a timeout or backend outage
		// must not masquerade as a missing event (issue #227).
		msg := "event not found"
		if statusCode != http.StatusNotFound {
			msg = "failed to fetch event"
		}
		httputil.WriteErrorCtx(r.Context(), w, statusCode, code, msg)
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"event": protoEventToJSON(event),
	})
}

// eventOrderToProto maps a value from validation.ValidateOrder to its wire enum.
func eventOrderToProto(order string) gen.EventOrder {
	if order == validation.OrderDesc {
		return gen.EventOrder_EVENT_ORDER_DESC
	}
	return gen.EventOrder_EVENT_ORDER_ASC
}

// protoEventToJSON converts a proto Event to EventJSON
func protoEventToJSON(event *gen.Event) *EventJSON {
	return &EventJSON{
		ID:              event.Id,
		ContractID:      event.ContractId,
		LedgerSequence:  event.LedgerSequence,
		LedgerTimestamp: event.LedgerTimestamp,
		TransactionHash: event.TransactionHash,
		EventIndex:      event.EventIndex,
		EventType:       event.EventType,
		Topics:          event.Topics,
		Data:            event.Data,
		CreatedAt:       event.CreatedAt,
	}
}
