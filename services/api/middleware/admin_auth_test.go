package middleware

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/Depo-dev/trident/services/api/internal/metrics"
	"github.com/prometheus/client_golang/prometheus/testutil"
)

func TestAdminAuth_PerOperatorAuditAttribution(t *testing.T) {
	entries := make(chan AuditEntry, 10)
	aw := &AuditWriter{
		ch:     entries,
		logger: newTestLogger(),
	}

	adminMW, err := AdminAuth(AdminAuthConfig{
		Operators: map[string]string{
			"alice": "secret-alice-key",
			"bob":   "secret-bob-key",
		},
		Logger: newTestLogger(),
	})
	if err != nil {
		t.Fatalf("AdminAuth init: %v", err)
	}

	var gotOperator string
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotOperator = AdminOperatorFromContext(r.Context())
		w.WriteHeader(http.StatusCreated)
	})

	// Mirrors main.go's admin listener chain: AuditMiddleware wraps AdminAuth.
	handler := AuditMiddleware(aw)(adminMW(inner))

	// Request authenticated as alice
	req := httptest.NewRequest(http.MethodPost, "/v1/api-keys", nil)
	req.RemoteAddr = "127.0.0.1:40001"
	req.Header.Set("X-Admin-Key", "secret-alice-key")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusCreated {
		t.Fatalf("alice status = %d, want 201", rec.Code)
	}
	if gotOperator != "alice" {
		t.Fatalf("handler saw operator = %q, want alice", gotOperator)
	}

	select {
	case entry := <-entries:
		if entry.AuthSource != "admin:alice" {
			t.Errorf("audit AuthSource = %q, want admin:alice", entry.AuthSource)
		}
		if entry.Endpoint != "/v1/api-keys" {
			t.Errorf("audit Endpoint = %q, want /v1/api-keys", entry.Endpoint)
		}
	case <-time.After(time.Second):
		t.Fatal("expected audit entry for alice")
	}

	// Request authenticated as bob
	req2 := httptest.NewRequest(http.MethodDelete, "/v1/api-keys/123", nil)
	req2.RemoteAddr = "127.0.0.1:40002"
	req2.Header.Set("X-Admin-Key", "secret-bob-key")
	rec2 := httptest.NewRecorder()
	handler.ServeHTTP(rec2, req2)

	if rec2.Code != http.StatusCreated {
		t.Fatalf("bob status = %d, want 201", rec2.Code)
	}
	if gotOperator != "bob" {
		t.Fatalf("handler saw operator = %q, want bob", gotOperator)
	}

	select {
	case entry := <-entries:
		if entry.AuthSource != "admin:bob" {
			t.Errorf("audit AuthSource = %q, want admin:bob", entry.AuthSource)
		}
	case <-time.After(time.Second):
		t.Fatal("expected audit entry for bob")
	}
}

func TestAdminAuth_LockoutAndFailureMetrics(t *testing.T) {
	now := time.Now()
	invalidBefore := testutil.ToFloat64(metrics.AdminAuthFailuresTotal.WithLabelValues("invalid_key"))
	lockedBefore := testutil.ToFloat64(metrics.AdminAuthFailuresTotal.WithLabelValues("locked_out"))

	adminMW, err := AdminAuth(AdminAuthConfig{
		Operators:       map[string]string{"alice": "valid-key"},
		MaxFailures:     3,
		FailureWindow:   5 * time.Minute,
		LockoutDuration: 15 * time.Minute,
		Logger:          newTestLogger(),
		Now:             func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("AdminAuth init: %v", err)
	}

	handler := adminMW(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	// 3 failed attempts trigger lockout.
	for i := 0; i < 3; i++ {
		req := httptest.NewRequest(http.MethodGet, "/v1/api-keys", nil)
		req.RemoteAddr = "10.0.0.50:5555"
		req.Header.Set("X-Admin-Key", "wrong-key")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("attempt %d: status = %d, want 401", i+1, rec.Code)
		}
	}

	// 4th attempt (even with valid key!) must be locked out with 429 + Retry-After.
	req := httptest.NewRequest(http.MethodGet, "/v1/api-keys", nil)
	req.RemoteAddr = "10.0.0.50:5555"
	req.Header.Set("X-Admin-Key", "valid-key")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("locked out status = %d, want 429", rec.Code)
	}
	if rec.Header().Get("Retry-After") == "" {
		t.Errorf("expected Retry-After header on 429 lockout")
	}

	invalidAfter := testutil.ToFloat64(metrics.AdminAuthFailuresTotal.WithLabelValues("invalid_key"))
	if invalidAfter-invalidBefore != 3 {
		t.Errorf("invalid_key metric delta = %v, want 3", invalidAfter-invalidBefore)
	}
	lockedAfter := testutil.ToFloat64(metrics.AdminAuthFailuresTotal.WithLabelValues("locked_out"))
	if lockedAfter-lockedBefore != 1 {
		t.Errorf("locked_out metric delta = %v, want 1", lockedAfter-lockedBefore)
	}

	// After lockout expires, valid key succeeds again.
	now = now.Add(16 * time.Minute)
	req2 := httptest.NewRequest(http.MethodGet, "/v1/api-keys", nil)
	req2.RemoteAddr = "10.0.0.50:5555"
	req2.Header.Set("X-Admin-Key", "valid-key")
	rec2 := httptest.NewRecorder()
	handler.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("post-lockout status = %d, want 200", rec2.Code)
	}
}

func TestAdminAuth_IPAllowlistAndSSOProxy(t *testing.T) {
	deniedBefore := testutil.ToFloat64(metrics.AdminAuthFailuresTotal.WithLabelValues("ip_denied"))

	adminMW, err := AdminAuth(AdminAuthConfig{
		AllowedCIDRs:     []string{"10.10.0.0/16"},
		TrustedSSOHeader: "X-Forwarded-Email",
		Logger:           newTestLogger(),
	})
	if err != nil {
		t.Fatalf("AdminAuth init: %v", err)
	}

	var seenOp string
	handler := adminMW(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenOp = AdminOperatorFromContext(r.Context())
		w.WriteHeader(http.StatusOK)
	}))

	// Untrusted IP rejected with 403 even if SSO header is forged.
	reqDenied := httptest.NewRequest(http.MethodGet, "/v1/admin/db", nil)
	reqDenied.RemoteAddr = "203.0.113.9:1234"
	reqDenied.Header.Set("X-Forwarded-Email", "attacker@evil.example")
	recDenied := httptest.NewRecorder()
	handler.ServeHTTP(recDenied, reqDenied)
	if recDenied.Code != http.StatusForbidden {
		t.Fatalf("denied IP status = %d, want 403", recDenied.Code)
	}

	deniedAfter := testutil.ToFloat64(metrics.AdminAuthFailuresTotal.WithLabelValues("ip_denied"))
	if deniedAfter-deniedBefore != 1 {
		t.Errorf("ip_denied metric delta = %v, want 1", deniedAfter-deniedBefore)
	}

	// Trusted proxy IP with SSO header succeeds and names the operator.
	reqOK := httptest.NewRequest(http.MethodGet, "/v1/admin/db", nil)
	reqOK.RemoteAddr = "10.10.1.5:1234"
	reqOK.Header.Set("X-Forwarded-Email", "carol@telocel.io")
	recOK := httptest.NewRecorder()
	handler.ServeHTTP(recOK, reqOK)
	if recOK.Code != http.StatusOK {
		t.Fatalf("trusted SSO status = %d, want 200", recOK.Code)
	}
	if seenOp != "carol@telocel.io" {
		t.Errorf("seen operator = %q, want carol@telocel.io", seenOp)
	}
}

func TestAdminAuth_OperatorsFileHotReload(t *testing.T) {
	opsFile := filepath.Join(t.TempDir(), "admin_operators.txt")
	if err := os.WriteFile(opsFile, []byte("alice:key-v1\n"), 0o600); err != nil {
		t.Fatalf("write v1: %v", err)
	}

	adminMW, err := AdminAuth(AdminAuthConfig{
		OperatorsFile: opsFile,
		Logger:        newTestLogger(),
	})
	if err != nil {
		t.Fatalf("AdminAuth init: %v", err)
	}

	var seenOp string
	handler := adminMW(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenOp = AdminOperatorFromContext(r.Context())
		w.WriteHeader(http.StatusOK)
	}))

	// v1 key works
	req1 := httptest.NewRequest(http.MethodGet, "/v1/api-keys", nil)
	req1.RemoteAddr = "127.0.0.1:1001"
	req1.Header.Set("X-Admin-Key", "key-v1")
	rec1 := httptest.NewRecorder()
	handler.ServeHTTP(rec1, req1)
	if rec1.Code != http.StatusOK || seenOp != "alice" {
		t.Fatalf("v1: code=%d op=%q, want 200/alice", rec1.Code, seenOp)
	}

	// Rotate key in file and bump mtime so hot-reload triggers without restart.
	if err := os.WriteFile(opsFile, []byte("alice:key-v2\ndave:key-dave\n"), 0o600); err != nil {
		t.Fatalf("write v2: %v", err)
	}
	future := time.Now().Add(2 * time.Second)
	if err := os.Chtimes(opsFile, future, future); err != nil {
		t.Fatalf("chtimes: %v", err)
	}

	// Old key is now rejected.
	reqOld := httptest.NewRequest(http.MethodGet, "/v1/api-keys", nil)
	reqOld.RemoteAddr = "127.0.0.1:1002"
	reqOld.Header.Set("X-Admin-Key", "key-v1")
	recOld := httptest.NewRecorder()
	handler.ServeHTTP(recOld, reqOld)
	if recOld.Code != http.StatusUnauthorized {
		t.Fatalf("revoked v1 key status = %d, want 401", recOld.Code)
	}

	// New operator key works immediately.
	reqNew := httptest.NewRequest(http.MethodGet, "/v1/api-keys", nil)
	reqNew.RemoteAddr = "127.0.0.1:1003"
	reqNew.Header.Set("X-Admin-Key", "key-dave")
	recNew := httptest.NewRecorder()
	handler.ServeHTTP(recNew, reqNew)
	if recNew.Code != http.StatusOK || seenOp != "dave" {
		t.Fatalf("v2 dave: code=%d op=%q, want 200/dave", recNew.Code, seenOp)
	}
}
