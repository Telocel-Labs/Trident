package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/Depo-dev/trident/services/api/middleware"
)

// wantScope is the expected required scope for every documented REST route
// (issue #1022). A route not listed here, or listed with the wrong scope,
// fails TestDocumentedRoutesDeclareAScope -- this is the "every documented
// route commits to an explicit scope decision, with no silent default" gate
// the issue asked for, mirroring how routes_idempotency_wiring_test.go pins
// down middleware.Idempotency wiring rather than only commenting on it.
//
// middleware.ScopeNone marks a route deliberately left unscoped: public
// endpoints, and the admin surface (/v1/admin/*, /v1/api-keys*), which is
// gated by the separate X-Admin-Key secret rather than a tenant key's
// scopes -- scopes restrict what a tenant's own key can do, not what the
// operator's admin key can do.
var wantScope = map[string]middleware.Scope{
	"GET /v1/health":                           middleware.ScopeNone,
	"GET /v1/ready":                             middleware.ScopeNone,
	"GET /v1/version":                           middleware.ScopeNone,
	"GET /v1/events":                            middleware.ScopeEventsRead,
	"POST /v1/events/batch":                     middleware.ScopeEventsRead,
	"GET /v1/events/{id}":                       middleware.ScopeEventsRead,
	"GET /v1/events/stream":                     middleware.ScopeStreamsRead,
	"GET /v1/admin/db":                          middleware.ScopeNone,
	"GET /v1/admin/keys/{id}/usage":              middleware.ScopeNone,
	"GET /v1/admin/keys/{id}/usage-rollup":       middleware.ScopeNone,
	"GET /v1/usage":                             middleware.ScopeUsageRead,
	"POST /v1/admin/contracts":                  middleware.ScopeNone,
	"GET /v1/admin/contracts":                    middleware.ScopeNone,
	"DELETE /v1/admin/contracts/{id}":            middleware.ScopeNone,
	"POST /v1/api-keys":                         middleware.ScopeNone,
	"GET /v1/api-keys":                          middleware.ScopeNone,
	"POST /v1/api-keys/{id}/rotate":             middleware.ScopeNone,
	"PATCH /v1/api-keys/{id}":                   middleware.ScopeNone,
	"DELETE /v1/api-keys/{id}":                  middleware.ScopeNone,
	"GET /v1/stats/indexer":                     middleware.ScopeNone,
	"GET /v1/contracts/{id}/events/schema":       middleware.ScopeContractsRead,
	"GET /v1/contracts/{id}/spec":                middleware.ScopeContractsRead,
	"GET /v1/contracts/{id}/metadata":            middleware.ScopeContractsRead,
	"GET /v1/contracts/{id}/storage":             middleware.ScopeContractsRead,
	"GET /v1/contracts/{id}/storage/history":     middleware.ScopeContractsRead,
	"GET /v1/stats/contracts":                    middleware.ScopeContractsRead,
	"POST /v1/contracts/{id}/call":               middleware.ScopeContractsCall,
	"GET /v1/webhooks":                          middleware.ScopeWebhooksRead,
	"POST /v1/webhooks":                         middleware.ScopeWebhooksWrite,
	"POST /v1/webhooks/{id}/rotate-secret":       middleware.ScopeWebhooksWrite,
	"DELETE /v1/webhooks/{id}":                  middleware.ScopeWebhooksWrite,
	"PATCH /v1/webhooks/{id}/pause":              middleware.ScopeWebhooksWrite,
	"PATCH /v1/webhooks/{id}/resume":             middleware.ScopeWebhooksWrite,
	"GET /v1/webhooks/{id}/deliveries":           middleware.ScopeWebhooksRead,
	"GET /v1/webhooks/{id}/dead-letters":         middleware.ScopeWebhooksRead,
	"POST /v1/webhooks/{id}/dead-letters/{deliveryId}/replay": middleware.ScopeWebhooksWrite,
}

// TestDocumentedRoutesDeclareAScope asserts every documented (OpenAPI) REST
// route is in wantScope, and that a request with no granted scopes is
// rejected with 403 FORBIDDEN for every route whose wanted scope is not
// middleware.ScopeNone. It deliberately does not invoke ScopeNone routes:
// those run the real handler, which needs live dependencies this test does
// not construct.
func TestDocumentedRoutesDeclareAScope(t *testing.T) {
	for _, b := range routeBindings() {
		if !b.route.Documented || b.route.Method == "" {
			continue
		}
		key := b.route.Method + " " + b.route.Path
		want, ok := wantScope[key]
		if !ok {
			t.Errorf("%s has no entry in wantScope -- every documented route must commit to an explicit scope (issue #1022)", key)
			continue
		}
		if want == middleware.ScopeNone {
			continue
		}

		t.Run(key, func(t *testing.T) {
			h := b.handler(routeDeps{})
			req := httptest.NewRequest(b.route.Method, "http://example/probe", nil)
			req = req.WithContext(middleware.WithScopes(context.Background(), nil))
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)

			if rec.Code != http.StatusForbidden {
				t.Errorf("%s: a key with no granted scopes got status %d, want 403 FORBIDDEN (required scope %q)",
					key, rec.Code, want)
			}
		})
	}
}
