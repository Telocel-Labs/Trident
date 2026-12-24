package middleware

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestHasScope(t *testing.T) {
	cases := []struct {
		name    string
		granted []string
		want    Scope
		ok      bool
	}{
		{"none required always passes", nil, ScopeNone, true},
		{"granted matches", []string{"events:read", "usage:read"}, ScopeUsageRead, true},
		{"granted does not match", []string{"events:read"}, ScopeWebhooksWrite, false},
		{"no scopes granted", nil, ScopeEventsRead, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := HasScope(c.granted, c.want); got != c.ok {
				t.Errorf("HasScope(%v, %q) = %v, want %v", c.granted, c.want, got, c.ok)
			}
		})
	}
}

func TestValidScope(t *testing.T) {
	if !ValidScope("events:read") {
		t.Error("events:read should be a valid scope")
	}
	if ValidScope("not-a-real-scope") {
		t.Error("not-a-real-scope should not be a valid scope")
	}
}

func TestRequireScope_RejectsMissingScope(t *testing.T) {
	called := false
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		w.WriteHeader(http.StatusOK)
	})

	h := RequireScope(ScopeWebhooksWrite)(inner)
	req := httptest.NewRequest(http.MethodPost, "/v1/webhooks", nil)
	req = req.WithContext(WithScopes(context.Background(), []string{"events:read"}))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want 403", rec.Code)
	}
	if called {
		t.Error("inner handler ran despite the missing scope")
	}
}

func TestRequireScope_AllowsGrantedScope(t *testing.T) {
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})

	h := RequireScope(ScopeWebhooksWrite)(inner)
	req := httptest.NewRequest(http.MethodPost, "/v1/webhooks", nil)
	req = req.WithContext(WithScopes(context.Background(), []string{"webhooks:write"}))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
}

func TestRequireScope_NoneSkipsCheckEntirely(t *testing.T) {
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})

	h := RequireScope(ScopeNone)(inner)
	req := httptest.NewRequest(http.MethodGet, "/v1/health", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (ScopeNone must never gate a route)", rec.Code)
	}
}
