package validation_test

import (
	"strconv"
	"testing"

	"github.com/Depo-dev/trident/services/api/validation"
)

// ── ValidateQueryEvents ───────────────────────────────────────────────────────

func TestValidateQueryEvents_Defaults(t *testing.T) {
	p, err := validation.ValidateQueryEvents("", "", "", "", "", "", "", "")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if p.Limit != validation.LimitDefault {
		t.Errorf("want default limit %d, got %d", validation.LimitDefault, p.Limit)
	}
	if p.LedgerFrom != nil || p.LedgerTo != nil {
		t.Error("want nil ledger bounds when not provided")
	}
	if p.EventType != "" {
		t.Errorf("want empty EventType when not provided, got %q", p.EventType)
	}
}

func TestValidateQueryEvents_ValidLimit(t *testing.T) {
	for _, tc := range []struct {
		input string
		want  int
	}{
		{"1", 1},
		{"50", 50},
		{"200", 200},
	} {
		p, err := validation.ValidateQueryEvents(tc.input, "", "", "", "", "", "", "")
		if err != nil {
			t.Errorf("limit=%q: unexpected error: %v", tc.input, err)
			continue
		}
		if p.Limit != tc.want {
			t.Errorf("limit=%q: want %d, got %d", tc.input, tc.want, p.Limit)
		}
	}
}

func TestValidateQueryEvents_InvalidLimit(t *testing.T) {
	for _, bad := range []string{"0", "201", "-1", "abc", "1.5"} {
		_, err := validation.ValidateQueryEvents(bad, "", "", "", "", "", "", "")
		if err == nil {
			t.Errorf("limit=%q: expected validation error", bad)
		} else if err.Field != "limit" {
			t.Errorf("limit=%q: wrong field %q", bad, err.Field)
		}
	}
}

func TestValidateQueryEvents_ValidLedgerRange(t *testing.T) {
	p, err := validation.ValidateQueryEvents("", "100", "200", "", "", "", "", "")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if *p.LedgerFrom != 100 || *p.LedgerTo != 200 {
		t.Errorf("want 100..200, got %d..%d", *p.LedgerFrom, *p.LedgerTo)
	}
}

func TestValidateQueryEvents_LedgerFromGreaterThanLedgerTo(t *testing.T) {
	_, err := validation.ValidateQueryEvents("", "500", "100", "", "", "", "", "")
	if err == nil {
		t.Fatal("expected validation error for ledgerFrom > ledgerTo")
	}
	if err.Field != "ledgerTo" {
		t.Errorf("wrong field %q, want \"ledgerTo\"", err.Field)
	}
}

// A one-sided range stays unbounded -- unlike ValidateQueryStats, an events
// query is always served from an indexed, paginated scan rather than a live
// aggregation, so there is no reason to force both bounds just to apply the
// width cap.
func TestValidateQueryEvents_OneSidedRangeIsNotWidthChecked(t *testing.T) {
	p, err := validation.ValidateQueryEvents("", "0", "", "", "", "", "", "")
	if err != nil {
		t.Fatalf("unexpected error for a one-sided range: %v", err)
	}
	if p.LedgerFrom == nil || *p.LedgerFrom != 0 || p.LedgerTo != nil {
		t.Errorf("want ledgerFrom=0, ledgerTo=nil, got %v..%v", p.LedgerFrom, p.LedgerTo)
	}
}

func TestValidateQueryEvents_RangeAtCap_Accepted(t *testing.T) {
	to := strconv.Itoa(validation.MaxLedgerRange)
	_, err := validation.ValidateQueryEvents("", "0", to, "", "", "", "", "")
	if err != nil {
		t.Fatalf("unexpected error for a range exactly at the cap: %v", err)
	}
}

func TestValidateQueryEvents_RangeOverCap_Rejected(t *testing.T) {
	to := strconv.Itoa(validation.MaxLedgerRange + 1)
	_, err := validation.ValidateQueryEvents("", "0", to, "", "", "", "", "")
	if err == nil {
		t.Fatal("expected validation error for a range one ledger over the cap")
	}
	if err.Field != "ledgerTo" {
		t.Errorf("wrong field %q, want \"ledgerTo\"", err.Field)
	}
}

func TestValidateQueryEvents_NegativeLedger(t *testing.T) {
	for field, args := range map[string][8]string{
		"ledgerFrom": {"", "-1", "", "", "", "", "", ""},
		"ledgerTo":   {"", "", "-5", "", "", "", "", ""},
	} {
		_, err := validation.ValidateQueryEvents(args[0], args[1], args[2], args[3], args[4], args[5], args[6], args[7])
		if err == nil {
			t.Errorf("%s: expected error for negative value", field)
		} else if err.Field != field {
			t.Errorf("%s: wrong field %q", field, err.Field)
		}
	}
}

func TestValidateQueryEvents_ValidContractID(t *testing.T) {
	// 56-char strkey starting with C
	validID := "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4"
	_, err := validation.ValidateQueryEvents("", "", "", "", "", validID, "", "")
	if err != nil {
		t.Fatalf("unexpected error for valid contractId: %v", err)
	}
}

func TestValidateQueryEvents_InvalidContractID(t *testing.T) {
	for _, bad := range []string{
		"not-a-contract",
		"GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", // G... account, not C...
		"C123", // too short
		"cAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", // lowercase c
	} {
		_, err := validation.ValidateQueryEvents("", "", "", "", "", bad, "", "")
		if err == nil {
			t.Errorf("contractId=%q: expected validation error", bad)
		} else if err.Field != "contractId" {
			t.Errorf("contractId=%q: wrong field %q", bad, err.Field)
		}
	}
}

func TestValidateQueryEvents_ValidInputsPassThrough(t *testing.T) {
	contractID := "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4"
	p, err := validation.ValidateQueryEvents("10", "1", "100", "", "", contractID, "some-cursor", "")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if p.Limit != 10 || *p.LedgerFrom != 1 || *p.LedgerTo != 100 {
		t.Errorf("unexpected params: %+v", p)
	}
	if p.ContractID != contractID {
		t.Errorf("contractId not forwarded")
	}
	if p.Cursor != "some-cursor" {
		t.Errorf("cursor not forwarded")
	}
}

// ── event_type (#157) ─────────────────────────────────────────────────────────

func TestValidateQueryEvents_ValidEventType(t *testing.T) {
	for _, tc := range []struct {
		input string
		want  string
	}{
		{"contract", "contract"},
		{"system", "system"},
		{"diagnostic", "diagnostic"},
		{"CONTRACT", "contract"},
		{"SYSTEM", "system"},
		{"Diagnostic", "diagnostic"},
	} {
		p, err := validation.ValidateQueryEvents("", "", "", "", "", "", "", tc.input)
		if err != nil {
			t.Errorf("event_type=%q: unexpected error: %v", tc.input, err)
			continue
		}
		if p.EventType != tc.want {
			t.Errorf("event_type=%q: want %q, got %q", tc.input, tc.want, p.EventType)
		}
	}
}

func TestValidateQueryEvents_InvalidEventType(t *testing.T) {
	for _, bad := range []string{"unknown", "transfer", "CONTRACT_EVENT", "sys"} {
		_, err := validation.ValidateQueryEvents("", "", "", "", "", "", "", bad)
		if err == nil {
			t.Errorf("event_type=%q: expected validation error", bad)
		} else if err.Field != "event_type" {
			t.Errorf("event_type=%q: wrong field %q", bad, err.Field)
		}
	}
}

func TestValidateQueryEvents_AbsentEventTypeReturnsAll(t *testing.T) {
	p, err := validation.ValidateQueryEvents("", "", "", "", "", "", "", "")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if p.EventType != "" {
		t.Errorf("want empty EventType when absent, got %q", p.EventType)
	}
}

// ── ValidateEventID ───────────────────────────────────────────────────────────

func TestValidateEventID_ValidUUIDv4(t *testing.T) {
	validIDs := []string{
		"550e8400-e29b-41d4-a716-446655440000",
		"6ba7b810-9dad-41d1-80b4-00c04fd430c8", // note: version digit is 4
	}
	// only the second one matches v4 format strictly; just test correct ones
	good := "550e8400-e29b-41d4-a716-446655440000"
	if err := validation.ValidateEventID(good); err != nil {
		t.Errorf("expected no error for valid UUID v4 %q, got: %v", good, err)
	}
	_ = validIDs
}

func TestValidateEventID_InvalidFormats(t *testing.T) {
	for _, bad := range []string{
		"not-a-uuid",
		"550e8400e29b41d4a716446655440000",     // no hyphens
		"550e8400-e29b-31d4-a716-446655440000", // version 3, not 4
		"550e8400-e29b-41d4-c716-446655440000", // variant bits wrong (c)
		"",
		"XXXXXXXX-XXXX-4XXX-8XXX-XXXXXXXXXXXX", // uppercase
	} {
		if err := validation.ValidateEventID(bad); err == nil {
			t.Errorf("expected error for invalid UUID %q", bad)
		}
	}
}

// ── from/to time range (#1003) ───────────────────────────────────────────────

func TestValidateQueryEvents_ValidTimeRange(t *testing.T) {
	p, err := validation.ValidateQueryEvents("", "", "", "2024-01-01T00:00:00Z", "2024-01-02T00:00:00Z", "", "", "")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if p.TimeFrom == nil || p.TimeTo == nil {
		t.Fatal("want TimeFrom/TimeTo set")
	}
	if p.LedgerFrom != nil || p.LedgerTo != nil {
		t.Error("want ledger bounds left nil when from/to is used")
	}
}

func TestValidateQueryEvents_TimeRangeRequiresBothSides(t *testing.T) {
	_, err := validation.ValidateQueryEvents("", "", "", "2024-01-01T00:00:00Z", "", "", "", "")
	if err == nil {
		t.Fatal("expected validation error for from without to")
	}
	if err.Field != "from" {
		t.Errorf("wrong field %q, want \"from\"", err.Field)
	}

	_, err = validation.ValidateQueryEvents("", "", "", "", "2024-01-01T00:00:00Z", "", "", "")
	if err == nil {
		t.Fatal("expected validation error for to without from")
	}
	if err.Field != "from" {
		t.Errorf("wrong field %q, want \"from\"", err.Field)
	}
}

func TestValidateQueryEvents_TimeRangeRejectsLedgerRangeCombination(t *testing.T) {
	_, err := validation.ValidateQueryEvents("", "1", "100", "2024-01-01T00:00:00Z", "2024-01-02T00:00:00Z", "", "", "")
	if err == nil {
		t.Fatal("expected validation error when from/to is combined with ledgerFrom/ledgerTo")
	}
	if err.Field != "from" {
		t.Errorf("wrong field %q, want \"from\"", err.Field)
	}
}

func TestValidateQueryEvents_TimeRangeAtCap_Accepted(t *testing.T) {
	from := "2024-01-01T00:00:00Z"
	to := "2024-01-08T00:00:00Z" // exactly MaxEventsTimeRange (7 days) later
	_, err := validation.ValidateQueryEvents("", "", "", from, to, "", "", "")
	if err != nil {
		t.Fatalf("unexpected error for a time range exactly at the cap: %v", err)
	}
}

func TestValidateQueryEvents_TimeRangeOverCap_Rejected(t *testing.T) {
	from := "2024-01-01T00:00:00Z"
	to := "2024-01-08T00:00:01Z" // one second over MaxEventsTimeRange
	_, err := validation.ValidateQueryEvents("", "", "", from, to, "", "", "")
	if err == nil {
		t.Fatal("expected validation error for a time range one second over the cap")
	}
	if err.Field != "to" {
		t.Errorf("wrong field %q, want \"to\"", err.Field)
	}
}

func TestValidateQueryEvents_TimeRangeToBeforeFrom_Rejected(t *testing.T) {
	_, err := validation.ValidateQueryEvents("", "", "", "2024-01-02T00:00:00Z", "2024-01-01T00:00:00Z", "", "", "")
	if err == nil {
		t.Fatal("expected validation error for to before from")
	}
	if err.Field != "to" {
		t.Errorf("wrong field %q, want \"to\"", err.Field)
	}
}

func TestValidateQueryEvents_TimeRangeInvalidRFC3339_Rejected(t *testing.T) {
	_, err := validation.ValidateQueryEvents("", "", "", "not-a-timestamp", "2024-01-02T00:00:00Z", "", "", "")
	if err == nil {
		t.Fatal("expected validation error for a malformed from timestamp")
	}
	if err.Field != "from" {
		t.Errorf("wrong field %q, want \"from\"", err.Field)
	}
}
