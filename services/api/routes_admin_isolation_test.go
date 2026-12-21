package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

// TestAdminRoutesUnreachableOnPublicMux verifies issue #792: /v1/admin/* and
// /v1/api-keys* must not be registered on the public listener mux and must be
// registered exclusively on the dedicated internal admin mux.
func TestAdminRoutesUnreachableOnPublicMux(t *testing.T) {
	publicMux := http.NewServeMux()
	adminMux := http.NewServeMux()

	deps := routeDeps{}
	registerPublicRoutes(publicMux, deps)
	registerAdminRoutes(adminMux, deps)

	adminEndpoints := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/v1/admin/db"},
		{http.MethodGet, "/v1/admin/keys/00000000-0000-0000-0000-000000000000/usage"},
		{http.MethodGet, "/v1/admin/keys/00000000-0000-0000-0000-000000000000/usage-rollup"},
		{http.MethodPost, "/v1/admin/contracts"},
		{http.MethodGet, "/v1/admin/contracts"},
		{http.MethodDelete, "/v1/admin/contracts/C123"},
		{http.MethodPost, "/v1/api-keys"},
		{http.MethodGet, "/v1/api-keys"},
		{http.MethodPost, "/v1/api-keys/00000000-0000-0000-0000-000000000000/rotate"},
		{http.MethodPatch, "/v1/api-keys/00000000-0000-0000-0000-000000000000"},
		{http.MethodDelete, "/v1/api-keys/00000000-0000-0000-0000-000000000000"},
	}

	for _, ep := range adminEndpoints {
		req := httptest.NewRequest(ep.method, ep.path, nil)
		_, pubPattern := publicMux.Handler(req)
		if pubPattern != "" {
			t.Errorf("admin route %s %s must NOT be mounted on public mux (matched %q)", ep.method, ep.path, pubPattern)
		}

		_, admPattern := adminMux.Handler(req)
		if admPattern == "" {
			t.Errorf("admin route %s %s MUST be mounted on internal admin mux", ep.method, ep.path)
		}
	}

	// Sanity check: public routes stay on the public mux and are not on the admin mux.
	reqHealth := httptest.NewRequest(http.MethodGet, "/v1/health", nil)
	if _, pubPattern := publicMux.Handler(reqHealth); pubPattern == "" {
		t.Errorf("expected GET /v1/health on public mux")
	}
	if _, admPattern := adminMux.Handler(reqHealth); admPattern != "" {
		t.Errorf("GET /v1/health should not be mounted on admin mux (matched %q)", admPattern)
	}
}
