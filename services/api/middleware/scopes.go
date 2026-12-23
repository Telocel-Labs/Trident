package middleware

import (
	"fmt"
	"net/http"

	"github.com/Depo-dev/trident/services/api/internal/httputil"
)

// Scope is a permission grant an API key can hold (issue #1022). A read-only
// key for a frontend or third-party dashboard can be issued with only the
// scopes it needs, instead of every key implicitly being able to do
// everything a tenant can do.
//
// ScopeNone ("") on a route means "being authenticated is enough, no
// specific scope required" — used for public routes (health/ready/
// stats/indexer, which skip NewDBAuth entirely and so never reach a scope
// check anyway) and for /v1/admin/* and /v1/api-keys* routes, which are
// gated by the operator's X-Admin-Key (see handlers.requireAdmin), a
// completely separate secret from a tenant's scoped API key. Scopes
// restrict what a tenant's own key can do; they are not an admin
// permission system.
type Scope string

const (
	ScopeEventsRead    Scope = "events:read"
	ScopeStreamsRead   Scope = "streams:read"
	ScopeContractsRead Scope = "contracts:read"
	ScopeContractsCall Scope = "contracts:call"
	ScopeWebhooksRead  Scope = "webhooks:read"
	ScopeWebhooksWrite Scope = "webhooks:write"
	ScopeUsageRead     Scope = "usage:read"
	ScopeNone          Scope = ""
)

// AllScopes is every real (non-empty) grantable scope, in the order
// documented in docs/api-keys.md. A key created without an explicit scopes
// list gets exactly this set (full access, matching the pre-#1022
// behavior every key had); migration 0046 backfilled every existing key to
// this same set so nothing broke on upgrade.
var AllScopes = []Scope{
	ScopeEventsRead,
	ScopeStreamsRead,
	ScopeContractsRead,
	ScopeContractsCall,
	ScopeWebhooksRead,
	ScopeWebhooksWrite,
	ScopeUsageRead,
}

// AllScopeStrings is AllScopes as plain strings, for binding a Postgres
// text[] parameter or building a JSON response.
func AllScopeStrings() []string {
	out := make([]string, len(AllScopes))
	for i, s := range AllScopes {
		out[i] = string(s)
	}
	return out
}

// ValidScope reports whether s is one of AllScopes.
func ValidScope(s string) bool {
	for _, v := range AllScopes {
		if string(v) == s {
			return true
		}
	}
	return false
}

// HasScope reports whether granted contains required. required == ScopeNone
// always passes (see Scope's doc comment).
func HasScope(granted []string, required Scope) bool {
	if required == ScopeNone {
		return true
	}
	for _, g := range granted {
		if g == string(required) {
			return true
		}
	}
	return false
}

// RequireScope wraps a handler so it rejects a request whose authenticated
// key lacks required with 403 FORBIDDEN naming the missing scope. Reads the
// scopes NewDBAuth attached to the request context (ScopesFromContext) — it
// does not itself authenticate; it must sit behind NewDBAuth in the
// middleware chain (it already does: it wraps only the per-route handler,
// inside the single NewDBAuth instance main.go installs once for the whole
// mux).
//
// required == ScopeNone makes this a no-op passthrough. Routes still pass
// it explicitly at the route table (see routes.go's routeBindings) rather
// than omitting the wrapper, so every route's scope requirement — including
// "none" — is visible at its binding and provable by
// TestDocumentedRoutesDeclareAScope.
func RequireScope(required Scope) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		if required == ScopeNone {
			return next
		}
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			granted := ScopesFromContext(r.Context())
			if !HasScope(granted, required) {
				httputil.WriteErrorCtx(r.Context(), w, http.StatusForbidden, httputil.FORBIDDEN,
					fmt.Sprintf("this API key is missing the required scope %q", string(required)))
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}
