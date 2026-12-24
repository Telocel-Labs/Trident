package handlers_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/Depo-dev/trident/services/api/cursor"
	"github.com/Depo-dev/trident/services/api/gen"
	"github.com/Depo-dev/trident/services/api/handlers"
	"github.com/jackc/pgx/v5"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// MockEventsClient is a mock implementation of gen.EventsClient
type MockEventsClient struct {
	ListEventsFunc func(context.Context, *gen.ListEventsRequest) (*gen.ListEventsResponse, error)
	GetEventFunc   func(context.Context, *gen.GetEventRequest) (*gen.Event, error)
}

func (m *MockEventsClient) ListEvents(ctx context.Context, req *gen.ListEventsRequest, opts ...grpc.CallOption) (*gen.ListEventsResponse, error) {
	if m.ListEventsFunc != nil {
		return m.ListEventsFunc(ctx, req)
	}
	return &gen.ListEventsResponse{}, nil
}

func (m *MockEventsClient) GetEvent(ctx context.Context, req *gen.GetEventRequest, opts ...grpc.CallOption) (*gen.Event, error) {
	if m.GetEventFunc != nil {
		return m.GetEventFunc(ctx, req)
	}
	return &gen.Event{}, nil
}

func (m *MockEventsClient) StreamEvents(ctx context.Context, req *gen.StreamEventsRequest, opts ...grpc.CallOption) (gen.Events_StreamEventsClient, error) {
	return nil, nil
}

func TestListEvents_NoParams_Returns200(t *testing.T) {
	mock := &MockEventsClient{
		ListEventsFunc: func(ctx context.Context, req *gen.ListEventsRequest) (*gen.ListEventsResponse, error) {
			return &gen.ListEventsResponse{
				Events:     []*gen.Event{},
				NextCursor: "",
				HasMore:    false,
			}, nil
		},
	}
	handlers.SetEventsClient(mock)

	req := httptest.NewRequest(http.MethodGet, "/v1/events", nil)
	rr := httptest.NewRecorder()

	handlers.ListEvents(nil)(rr, req)

	if rr.Code != http.StatusOK {
		t.Errorf("want 200, got %d", rr.Code)
	}
}

func TestListEvents_InvalidLimit_Returns400(t *testing.T) {
	handlers.SetEventsClient(&MockEventsClient{})

	req := httptest.NewRequest(http.MethodGet, "/v1/events?limit=999", nil)
	rr := httptest.NewRecorder()

	handlers.ListEvents(nil)(rr, req)

	if rr.Code != http.StatusBadRequest {
		t.Errorf("want 400, got %d", rr.Code)
	}

	if ct := rr.Header().Get("Content-Type"); ct != "application/json" {
		t.Errorf("expected application/json, got %s", ct)
	}

	var body map[string]any
	if err := json.NewDecoder(rr.Body).Decode(&body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if errObj, _ := body["error"].(map[string]any); errObj["code"] != "INVALID_ARGUMENT" {
		t.Errorf("want code=INVALID_ARGUMENT, got %v", body["error"])
	}
	if body["error"] == nil {
		t.Error("error message should be present")
	}
}

func TestListEvents_InvalidContractID_Returns400(t *testing.T) {
	handlers.SetEventsClient(&MockEventsClient{})

	req := httptest.NewRequest(http.MethodGet, "/v1/events?contractId=not-a-contract", nil)
	rr := httptest.NewRecorder()

	handlers.ListEvents(nil)(rr, req)

	if rr.Code != http.StatusBadRequest {
		t.Errorf("want 400, got %d", rr.Code)
	}
}

func TestListEvents_LedgerRangeInverted_Returns400(t *testing.T) {
	handlers.SetEventsClient(&MockEventsClient{})

	req := httptest.NewRequest(http.MethodGet, "/v1/events?ledgerFrom=500&ledgerTo=100", nil)
	rr := httptest.NewRecorder()

	handlers.ListEvents(nil)(rr, req)

	if rr.Code != http.StatusBadRequest {
		t.Errorf("want 400, got %d", rr.Code)
	}
}

func TestListEvents_ValidParams_CallsGRPC(t *testing.T) {
	called := false
	mock := &MockEventsClient{
		ListEventsFunc: func(ctx context.Context, req *gen.ListEventsRequest) (*gen.ListEventsResponse, error) {
			called = true
			if req.ContractId != "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4" {
				t.Errorf("want contractId passed through, got %s", req.ContractId)
			}
			if req.Limit != 10 {
				t.Errorf("want limit=10, got %d", req.Limit)
			}
			return &gen.ListEventsResponse{
				Events: []*gen.Event{
					{
						Id:              "550e8400-e29b-41d4-a716-446655440000",
						ContractId:      "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
						LedgerSequence:  100,
						LedgerTimestamp: "2024-01-01T00:00:00Z",
						Data:            "{}",
					},
				},
				NextCursor: "",
				HasMore:    false,
			}, nil
		},
	}
	handlers.SetEventsClient(mock)

	req := httptest.NewRequest(http.MethodGet, "/v1/events?limit=10&contractId=CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4", nil)
	rr := httptest.NewRecorder()

	handlers.ListEvents(nil)(rr, req)

	if rr.Code != http.StatusOK {
		t.Errorf("want 200, got %d", rr.Code)
	}
	if !called {
		t.Error("gRPC ListEvents was not called")
	}
}

func TestListEvents_WithCursor_DecodesProperly(t *testing.T) {
	cursorValue := cursor.Encode("ledger:42")
	mock := &MockEventsClient{
		ListEventsFunc: func(ctx context.Context, req *gen.ListEventsRequest) (*gen.ListEventsResponse, error) {
			if req.Cursor != "ledger:42" {
				t.Errorf("want decoded cursor 'ledger:42', got %s", req.Cursor)
			}
			return &gen.ListEventsResponse{}, nil
		},
	}
	handlers.SetEventsClient(mock)

	req := httptest.NewRequest(http.MethodGet, "/v1/events?cursor="+cursorValue, nil)
	rr := httptest.NewRecorder()

	handlers.ListEvents(nil)(rr, req)

	if rr.Code != http.StatusOK {
		t.Errorf("want 200, got %d", rr.Code)
	}
}

func TestGetEvent_ValidUUID_Returns200(t *testing.T) {
	mock := &MockEventsClient{
		GetEventFunc: func(ctx context.Context, req *gen.GetEventRequest) (*gen.Event, error) {
			if req.Id != "550e8400-e29b-41d4-a716-446655440000" {
				t.Errorf("want id passed through")
			}
			return &gen.Event{
				Id:              "550e8400-e29b-41d4-a716-446655440000",
				ContractId:      "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
				LedgerSequence:  100,
				LedgerTimestamp: "2024-01-01T00:00:00Z",
				Data:            "{}",
			}, nil
		},
	}
	handlers.SetEventsClient(mock)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/events/{id}", handlers.GetEvent)

	req := httptest.NewRequest(http.MethodGet, "/v1/events/550e8400-e29b-41d4-a716-446655440000", nil)
	rr := httptest.NewRecorder()
	mux.ServeHTTP(rr, req)

	if rr.Code != http.StatusOK {
		t.Errorf("want 200, got %d", rr.Code)
	}

	var body map[string]any
	if err := json.NewDecoder(rr.Body).Decode(&body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if body["event"] == nil {
		t.Error("event not returned in response")
	}
}

func TestGetEvent_InvalidUUID_Returns400(t *testing.T) {
	handlers.SetEventsClient(&MockEventsClient{})

	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/events/{id}", handlers.GetEvent)

	req := httptest.NewRequest(http.MethodGet, "/v1/events/not-a-uuid", nil)
	rr := httptest.NewRecorder()
	mux.ServeHTTP(rr, req)

	if rr.Code != http.StatusBadRequest {
		t.Errorf("want 400, got %d", rr.Code)
	}

	if ct := rr.Header().Get("Content-Type"); ct != "application/json" {
		t.Errorf("expected application/json, got %s", ct)
	}

	var body map[string]any
	if err := json.NewDecoder(rr.Body).Decode(&body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if errObj, _ := body["error"].(map[string]any); errObj["code"] != "INVALID_ARGUMENT" {
		t.Errorf("want code=INVALID_ARGUMENT, got %v", body["error"])
	}
}

// TestListEvents_HasMoreField verifies the response always contains has_more.
func TestListEvents_HasMoreField_PresentInResponse(t *testing.T) {
	mock := &MockEventsClient{
		ListEventsFunc: func(ctx context.Context, req *gen.ListEventsRequest) (*gen.ListEventsResponse, error) {
			return &gen.ListEventsResponse{Events: []*gen.Event{}, HasMore: false, NextCursor: ""}, nil
		},
	}
	handlers.SetEventsClient(mock)

	req := httptest.NewRequest(http.MethodGet, "/v1/events", nil)
	rr := httptest.NewRecorder()

	handlers.ListEvents(nil)(rr, req)

	if rr.Code != http.StatusOK {
		t.Fatalf("want 200, got %d", rr.Code)
	}
	var body map[string]any
	if err := json.NewDecoder(rr.Body).Decode(&body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if _, ok := body["has_more"]; !ok {
		t.Error("response must contain has_more field")
	}
}

// TestListEvents_EmptyPage_HasMoreFalseAndNullCursor checks the last-page contract.
// gRPC returning HasMore=false and empty NextCursor → has_more=false, next_cursor=null.
func TestListEvents_EmptyPage_HasMoreFalseAndNullCursor(t *testing.T) {
	mock := &MockEventsClient{
		ListEventsFunc: func(ctx context.Context, req *gen.ListEventsRequest) (*gen.ListEventsResponse, error) {
			return &gen.ListEventsResponse{Events: []*gen.Event{}, HasMore: false, NextCursor: ""}, nil
		},
	}
	handlers.SetEventsClient(mock)

	req := httptest.NewRequest(http.MethodGet, "/v1/events", nil)
	rr := httptest.NewRecorder()

	handlers.ListEvents(nil)(rr, req)

	if rr.Code != http.StatusOK {
		t.Fatalf("want 200, got %d", rr.Code)
	}
	var body map[string]any
	if err := json.NewDecoder(rr.Body).Decode(&body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	hasMore, ok := body["has_more"].(bool)
	if !ok {
		t.Fatalf("has_more must be a boolean, got %T", body["has_more"])
	}
	if hasMore {
		t.Error("has_more must be false when no events returned")
	}
	if body["next_cursor"] != nil {
		t.Errorf("next_cursor must be null on last page, got %v", body["next_cursor"])
	}
}

// TestListEvents_ValidCursor_Returns200WithNullCursor verifies that when gRPC
// returns HasMore=false, next_cursor is null even if the request included a cursor.
func TestListEvents_ValidCursor_Returns200WithNullCursor(t *testing.T) {
	mock := &MockEventsClient{
		ListEventsFunc: func(ctx context.Context, req *gen.ListEventsRequest) (*gen.ListEventsResponse, error) {
			return &gen.ListEventsResponse{Events: []*gen.Event{}, HasMore: false, NextCursor: ""}, nil
		},
	}
	handlers.SetEventsClient(mock)

	opaque := cursor.Encode("ledger:42")
	req := httptest.NewRequest(http.MethodGet, "/v1/events?cursor="+opaque, nil)
	rr := httptest.NewRecorder()

	handlers.ListEvents(nil)(rr, req)

	if rr.Code != http.StatusOK {
		t.Fatalf("want 200, got %d", rr.Code)
	}
	var body map[string]any
	if err := json.NewDecoder(rr.Body).Decode(&body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if body["next_cursor"] != nil {
		t.Errorf("want next_cursor=null, got %v", body["next_cursor"])
	}
	hasMore, _ := body["has_more"].(bool)
	if hasMore {
		t.Error("has_more must be false when gRPC returns HasMore=false")
	}
}

// TestListEvents_HasMore_NonNullCursor verifies has_more=true yields a non-null next_cursor.
func TestListEvents_HasMore_NonNullCursor(t *testing.T) {
	mock := &MockEventsClient{
		ListEventsFunc: func(ctx context.Context, req *gen.ListEventsRequest) (*gen.ListEventsResponse, error) {
			return &gen.ListEventsResponse{
				Events:     []*gen.Event{},
				HasMore:    true,
				NextCursor: "ledger:100",
			}, nil
		},
	}
	handlers.SetEventsClient(mock)

	req := httptest.NewRequest(http.MethodGet, "/v1/events", nil)
	rr := httptest.NewRecorder()

	handlers.ListEvents(nil)(rr, req)

	if rr.Code != http.StatusOK {
		t.Fatalf("want 200, got %d", rr.Code)
	}
	var body map[string]any
	if err := json.NewDecoder(rr.Body).Decode(&body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	hasMore, _ := body["has_more"].(bool)
	if !hasMore {
		t.Error("has_more must be true when gRPC returns HasMore=true")
	}
	if body["next_cursor"] == nil {
		t.Error("next_cursor must be non-null when has_more=true")
	}
}

func TestListEvents_InvalidCursor_Returns400(t *testing.T) {
	handlers.SetEventsClient(&MockEventsClient{})

	req := httptest.NewRequest(http.MethodGet, "/v1/events?cursor=!!!notbase64!!!", nil)
	rr := httptest.NewRecorder()

	handlers.ListEvents(nil)(rr, req)

	if rr.Code != http.StatusBadRequest {
		t.Errorf("want 400, got %d", rr.Code)
	}

	if ct := rr.Header().Get("Content-Type"); ct != "application/json" {
		t.Errorf("expected application/json, got %s", ct)
	}

	var body map[string]any
	if err := json.NewDecoder(rr.Body).Decode(&body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if errObj, _ := body["error"].(map[string]any); errObj["code"] != "INVALID_ARGUMENT" {
		t.Errorf("want code=INVALID_ARGUMENT, got %v", body["error"])
	}
}

func TestGetEvent_DeadlineExceeded_Returns504(t *testing.T) {
	handlers.SetEventsClient(&MockEventsClient{
		GetEventFunc: func(ctx context.Context, req *gen.GetEventRequest) (*gen.Event, error) {
			return nil, status.Error(codes.DeadlineExceeded, "deadline exceeded")
		},
	})

	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/events/{id}", handlers.GetEvent)

	req := httptest.NewRequest(http.MethodGet, "/v1/events/550e8400-e29b-41d4-a716-446655440000", nil)
	rr := httptest.NewRecorder()
	mux.ServeHTTP(rr, req)

	if rr.Code != http.StatusGatewayTimeout {
		t.Errorf("want 504, got %d", rr.Code)
	}
	var body map[string]any
	if err := json.NewDecoder(rr.Body).Decode(&body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	errObj, _ := body["error"].(map[string]any)
	if errObj["code"] != "UNAVAILABLE" {
		t.Errorf("want code=UNAVAILABLE, got %v", body["error"])
	}
	if msg, _ := errObj["message"].(string); msg == "event not found" {
		t.Error("a timeout must not be reported as 'event not found'")
	}
}

func TestGetEvent_Unavailable_Returns503(t *testing.T) {
	handlers.SetEventsClient(&MockEventsClient{
		GetEventFunc: func(ctx context.Context, req *gen.GetEventRequest) (*gen.Event, error) {
			return nil, status.Error(codes.Unavailable, "connection refused")
		},
	})

	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/events/{id}", handlers.GetEvent)

	req := httptest.NewRequest(http.MethodGet, "/v1/events/550e8400-e29b-41d4-a716-446655440000", nil)
	rr := httptest.NewRecorder()
	mux.ServeHTTP(rr, req)

	if rr.Code != http.StatusServiceUnavailable {
		t.Errorf("want 503, got %d", rr.Code)
	}
}

// ── from/to time range (#1003) ───────────────────────────────────────────────

// fakeTimeRangeRow is a pgx.Row double always scanning as (minSeq, maxSeq),
// or as two SQL NULLs when empty is set (an empty time window).
type fakeTimeRangeRow struct {
	minSeq, maxSeq int64
	empty          bool
}

func (r fakeTimeRangeRow) Scan(dest ...any) error {
	if r.empty {
		*(dest[0].(**int64)) = nil
		*(dest[1].(**int64)) = nil
		return nil
	}
	min, max := r.minSeq, r.maxSeq
	*(dest[0].(**int64)) = &min
	*(dest[1].(**int64)) = &max
	return nil
}

type fakeEventsRowQuerier struct{ row fakeTimeRangeRow }

func (f fakeEventsRowQuerier) QueryRow(_ context.Context, _ string, _ ...any) pgx.Row {
	return f.row
}

func TestListEvents_TimeRange_TranslatesToLedgerRange(t *testing.T) {
	var gotReq *gen.ListEventsRequest
	handlers.SetEventsClient(&MockEventsClient{
		ListEventsFunc: func(ctx context.Context, req *gen.ListEventsRequest) (*gen.ListEventsResponse, error) {
			gotReq = req
			return &gen.ListEventsResponse{Events: []*gen.Event{}}, nil
		},
	})

	pool := fakeEventsRowQuerier{row: fakeTimeRangeRow{minSeq: 500, maxSeq: 900}}
	req := httptest.NewRequest(http.MethodGet, "/v1/events?from=2024-01-01T00:00:00Z&to=2024-01-02T00:00:00Z", nil)
	rr := httptest.NewRecorder()

	handlers.ListEvents(pool)(rr, req)

	if rr.Code != http.StatusOK {
		t.Fatalf("want 200, got %d: %s", rr.Code, rr.Body.String())
	}
	if gotReq == nil {
		t.Fatal("expected the gRPC backend to be called")
	}
	if gotReq.LedgerFrom != 500 || gotReq.LedgerTo != 900 {
		t.Errorf("want ledgerFrom=500, ledgerTo=900 (the boundary ledgers found inside the window), got %d..%d", gotReq.LedgerFrom, gotReq.LedgerTo)
	}
}

func TestListEvents_TimeRange_EmptyWindowReturnsEmptyWithoutCallingBackend(t *testing.T) {
	called := false
	handlers.SetEventsClient(&MockEventsClient{
		ListEventsFunc: func(ctx context.Context, req *gen.ListEventsRequest) (*gen.ListEventsResponse, error) {
			called = true
			return &gen.ListEventsResponse{}, nil
		},
	})

	pool := fakeEventsRowQuerier{row: fakeTimeRangeRow{empty: true}}
	req := httptest.NewRequest(http.MethodGet, "/v1/events?from=2024-01-01T00:00:00Z&to=2024-01-02T00:00:00Z", nil)
	rr := httptest.NewRecorder()

	handlers.ListEvents(pool)(rr, req)

	if rr.Code != http.StatusOK {
		t.Fatalf("want 200 for an empty window, got %d: %s", rr.Code, rr.Body.String())
	}
	if called {
		t.Error("an empty time window must short-circuit, not call the gRPC backend with an unbounded range")
	}
	var body handlers.ListEventsResponse
	if err := json.NewDecoder(rr.Body).Decode(&body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(body.Events) != 0 || body.HasMore {
		t.Errorf("want an empty, non-paginated result for an empty window, got %+v", body)
	}
}

func TestListEvents_TimeRange_SpanOverCap_Returns400(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/v1/events?from=2024-01-01T00:00:00Z&to=2024-01-09T00:00:00Z", nil)
	rr := httptest.NewRecorder()

	handlers.ListEvents(nil)(rr, req)

	if rr.Code != http.StatusBadRequest {
		t.Errorf("want 400 for a time range over the cap, got %d: %s", rr.Code, rr.Body.String())
	}
}

func TestListEvents_TimeRange_CombinedWithLedgerRange_Returns400(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/v1/events?from=2024-01-01T00:00:00Z&to=2024-01-02T00:00:00Z&ledgerFrom=1&ledgerTo=100", nil)
	rr := httptest.NewRecorder()

	handlers.ListEvents(nil)(rr, req)

	if rr.Code != http.StatusBadRequest {
		t.Errorf("want 400 for from/to combined with ledgerFrom/ledgerTo, got %d: %s", rr.Code, rr.Body.String())
	}
}

func TestListEvents_TimeRange_NoPoolConfigured_Returns503(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/v1/events?from=2024-01-01T00:00:00Z&to=2024-01-02T00:00:00Z", nil)
	rr := httptest.NewRecorder()

	handlers.ListEvents(nil)(rr, req)

	if rr.Code != http.StatusServiceUnavailable {
		t.Errorf("want 503 when from/to is used but no pool is configured, got %d: %s", rr.Code, rr.Body.String())
	}
}
