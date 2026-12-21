package middleware

import (
	"context"
	"crypto/subtle"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/Depo-dev/trident/services/api/internal/httputil"
	"github.com/Depo-dev/trident/services/api/internal/metrics"
)

const (
	defaultAdminMaxFailures     = 5
	defaultAdminFailureWindow   = 5 * time.Minute
	defaultAdminLockoutDuration = 15 * time.Minute
	legacyAdminOperatorName     = "legacy-admin"
)

type adminOperatorContextKey struct{}

// WithAdminOperator stores the authenticated admin operator identity in ctx.
func WithAdminOperator(ctx context.Context, operator string) context.Context {
	return context.WithValue(ctx, adminOperatorContextKey{}, operator)
}

// AdminOperatorFromContext returns the authenticated admin operator identity,
// or "" if the request did not pass through AdminAuth.
func AdminOperatorFromContext(ctx context.Context) string {
	if v := ctx.Value(adminOperatorContextKey{}); v != nil {
		if op, ok := v.(string); ok {
			return op
		}
	}
	return ""
}

// AdminAuthConfig configures per-operator authentication, IP allowlisting,
// SSO proxy identity headers, and strict failed-attempt lockout for the
// internal admin listener (issue #792).
type AdminAuthConfig struct {
	// Operators maps operator name -> secret key (e.g. from ADMIN_OPERATORS).
	Operators map[string]string
	// OperatorsFile is an optional path to a newline-delimited "operator:key"
	// file. When set, the file is hot-reloaded whenever its mtime changes so
	// credentials can be rotated without redeploying replicas.
	OperatorsFile string
	// LegacyAdminKey is the optional fallback single ADMIN_API_KEY, used only
	// when no per-operator key matches. Authenticated requests using it are
	// attributed to "legacy-admin".
	LegacyAdminKey string
	// AllowedCIDRs restricts admin access to matching client IPs/CIDRs.
	// When empty, any client able to reach the internal admin listener is allowed.
	AllowedCIDRs []string
	// TrustedSSOHeader, when non-empty AND AllowedCIDRs is non-empty, accepts
	// an operator identity asserted by a trusted upstream SSO/OIDC proxy
	// (e.g. "X-Forwarded-Email" or "X-Auth-Request-User").
	TrustedSSOHeader string
	// MaxFailures is the number of failed auth attempts from an IP within
	// FailureWindow before the IP is locked out for LockoutDuration.
	MaxFailures     int
	FailureWindow   time.Duration
	LockoutDuration time.Duration
	Logger          *slog.Logger
	// Now overrides time.Now in tests.
	Now func() time.Time
}

// ParseAdminOperators parses comma- or newline-separated "operator:secret" pairs.
// Blank lines and lines starting with '#' are ignored.
func ParseAdminOperators(raw string) (map[string]string, error) {
	ops := make(map[string]string)
	if strings.TrimSpace(raw) == "" {
		return ops, nil
	}
	// Support both comma-separated (env var) and newline-separated (file) formats.
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	var entries []string
	for _, line := range strings.Split(normalized, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		for _, part := range strings.Split(line, ",") {
			part = strings.TrimSpace(part)
			if part != "" {
				entries = append(entries, part)
			}
		}
	}
	for _, entry := range entries {
		idx := strings.IndexByte(entry, ':')
		if idx <= 0 || idx == len(entry)-1 {
			return nil, fmt.Errorf("invalid admin operator entry (expected operator:key)")
		}
		name := strings.TrimSpace(entry[:idx])
		secret := strings.TrimSpace(entry[idx+1:])
		if name == "" || secret == "" {
			return nil, fmt.Errorf("invalid admin operator entry (empty operator or key)")
		}
		ops[name] = secret
	}
	return ops, nil
}

// LoadAdminAuthConfigFromEnv builds AdminAuthConfig from environment variables:
//   - ADMIN_OPERATORS: comma-separated "operator:secret" pairs
//   - ADMIN_OPERATORS_FILE: path to hot-reloadable "operator:secret" file
//   - ADMIN_API_KEY: legacy single-key fallback
//   - ADMIN_ALLOWED_CIDRS: comma-separated IP/CIDR allowlist
//   - ADMIN_TRUSTED_SSO_HEADER: header asserted by trusted SSO proxy (requires ADMIN_ALLOWED_CIDRS)
func LoadAdminAuthConfigFromEnv() (AdminAuthConfig, error) {
	ops, err := ParseAdminOperators(os.Getenv("ADMIN_OPERATORS"))
	if err != nil {
		return AdminAuthConfig{}, fmt.Errorf("parse ADMIN_OPERATORS: %w", err)
	}

	var cidrs []string
	if raw := strings.TrimSpace(os.Getenv("ADMIN_ALLOWED_CIDRS")); raw != "" {
		for _, c := range strings.Split(raw, ",") {
			c = strings.TrimSpace(c)
			if c != "" {
				cidrs = append(cidrs, c)
			}
		}
	}

	return AdminAuthConfig{
		Operators:        ops,
		OperatorsFile:    strings.TrimSpace(os.Getenv("ADMIN_OPERATORS_FILE")),
		LegacyAdminKey:   os.Getenv("ADMIN_API_KEY"),
		AllowedCIDRs:     cidrs,
		TrustedSSOHeader: strings.TrimSpace(os.Getenv("ADMIN_TRUSTED_SSO_HEADER")),
		Logger:           slog.Default(),
	}, nil
}

type adminFailureState struct {
	failures    []time.Time
	lockedUntil time.Time
}

type adminAuthenticator struct {
	cfg           AdminAuthConfig
	allowedNets   []*net.IPNet
	now           func() time.Time
	logger        *slog.Logger
	fileMu        sync.RWMutex
	fileModTime   time.Time
	fileOperators map[string]string
	lockMu        sync.Mutex
	failuresByIP  map[string]*adminFailureState
}

func newAdminAuthenticator(cfg AdminAuthConfig) (*adminAuthenticator, error) {
	if cfg.MaxFailures <= 0 {
		cfg.MaxFailures = defaultAdminMaxFailures
	}
	if cfg.FailureWindow <= 0 {
		cfg.FailureWindow = defaultAdminFailureWindow
	}
	if cfg.LockoutDuration <= 0 {
		cfg.LockoutDuration = defaultAdminLockoutDuration
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	var nets []*net.IPNet
	for _, raw := range cfg.AllowedCIDRs {
		if !strings.Contains(raw, "/") {
			ip := net.ParseIP(raw)
			if ip == nil {
				return nil, fmt.Errorf("invalid admin allowlist IP %q", raw)
			}
			if ip.To4() != nil {
				raw += "/32"
			} else {
				raw += "/128"
			}
		}
		_, ipNet, err := net.ParseCIDR(raw)
		if err != nil {
			return nil, fmt.Errorf("invalid admin allowlist CIDR %q: %w", raw, err)
		}
		nets = append(nets, ipNet)
	}

	a := &adminAuthenticator{
		cfg:          cfg,
		allowedNets:  nets,
		now:          nowFn,
		logger:       cfg.Logger,
		failuresByIP: make(map[string]*adminFailureState),
	}
	return a, nil
}

func (a *adminAuthenticator) ipAllowed(ipStr string) bool {
	if len(a.allowedNets) == 0 {
		return true
	}
	ip := net.ParseIP(ipStr)
	if ip == nil {
		return false
	}
	for _, n := range a.allowedNets {
		if n.Contains(ip) {
			return true
		}
	}
	return false
}

func (a *adminAuthenticator) checkLockout(ip string) (locked bool, retryAfter time.Duration) {
	now := a.now()
	a.lockMu.Lock()
	defer a.lockMu.Unlock()

	st, ok := a.failuresByIP[ip]
	if !ok {
		return false, 0
	}
	if now.Before(st.lockedUntil) {
		return true, st.lockedUntil.Sub(now)
	}
	return false, 0
}

func (a *adminAuthenticator) recordFailure(ip string) {
	now := a.now()
	cutoff := now.Add(-a.cfg.FailureWindow)

	a.lockMu.Lock()
	defer a.lockMu.Unlock()

	st, ok := a.failuresByIP[ip]
	if !ok {
		st = &adminFailureState{}
		a.failuresByIP[ip] = st
	}
	kept := st.failures[:0]
	for _, ts := range st.failures {
		if ts.After(cutoff) {
			kept = append(kept, ts)
		}
	}
	kept = append(kept, now)
	st.failures = kept

	if len(st.failures) >= a.cfg.MaxFailures {
		st.lockedUntil = now.Add(a.cfg.LockoutDuration)
		st.failures = st.failures[:0]
		a.logger.Warn("admin auth IP locked out after repeated failures",
			"ip", ip,
			"lockout_duration", a.cfg.LockoutDuration,
		)
	}
}

func (a *adminAuthenticator) clearFailures(ip string) {
	a.lockMu.Lock()
	delete(a.failuresByIP, ip)
	a.lockMu.Unlock()
}

func (a *adminAuthenticator) loadOperators() map[string]string {
	merged := make(map[string]string, len(a.cfg.Operators))
	for k, v := range a.cfg.Operators {
		merged[k] = v
	}

	if a.cfg.OperatorsFile == "" {
		return merged
	}

	info, err := os.Stat(a.cfg.OperatorsFile)
	if err != nil {
		a.logger.Warn("failed to stat admin operators file", "path", a.cfg.OperatorsFile, "err", err)
		return merged
	}

	a.fileMu.RLock()
	cached := a.fileOperators
	modTime := a.fileModTime
	a.fileMu.RUnlock()

	if cached == nil || !info.ModTime().Equal(modTime) {
		raw, err := os.ReadFile(a.cfg.OperatorsFile)
		if err != nil {
			a.logger.Warn("failed to read admin operators file", "path", a.cfg.OperatorsFile, "err", err)
		} else if parsed, err := ParseAdminOperators(string(raw)); err != nil {
			a.logger.Warn("failed to parse admin operators file", "path", a.cfg.OperatorsFile, "err", err)
		} else {
			a.fileMu.Lock()
			a.fileOperators = parsed
			a.fileModTime = info.ModTime()
			cached = parsed
			a.fileMu.Unlock()
		}
	}

	for k, v := range cached {
		merged[k] = v
	}
	return merged
}

func (a *adminAuthenticator) matchOperator(providedKey string) (operator string, configured bool, ok bool) {
	ops := a.loadOperators()
	configured = len(ops) > 0 || a.cfg.LegacyAdminKey != ""
	if !configured || providedKey == "" {
		return "", configured, false
	}

	// Scan all operator keys without early exit to avoid timing side channels.
	var matched string
	for name, secret := range ops {
		if subtle.ConstantTimeCompare([]byte(secret), []byte(providedKey)) == 1 {
			matched = name
		}
	}
	if matched != "" {
		return matched, true, true
	}

	if a.cfg.LegacyAdminKey != "" &&
		subtle.ConstantTimeCompare([]byte(a.cfg.LegacyAdminKey), []byte(providedKey)) == 1 {
		return legacyAdminOperatorName, true, true
	}
	return "", true, false
}

// AdminAuth enforces IP allowlisting, strict failed-auth lockout, and
// per-operator credential / SSO proxy authentication on the internal admin
// listener (issue #792).
func AdminAuth(cfg AdminAuthConfig) (func(http.Handler) http.Handler, error) {
	auth, err := newAdminAuthenticator(cfg)
	if err != nil {
		return nil, err
	}

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			clientIP := ExtractClientIP(r)

			if !auth.ipAllowed(clientIP) {
				metrics.AdminAuthFailuresTotal.WithLabelValues("ip_denied").Inc()
				auth.logger.Warn("admin request rejected: IP not in allowlist",
					"ip", clientIP,
					"path", r.URL.Path,
				)
				httputil.WriteErrorCtx(r.Context(), w, http.StatusForbidden, httputil.UNAUTHORIZED, "admin access denied from this IP")
				return
			}

			if locked, retryAfter := auth.checkLockout(clientIP); locked {
				metrics.AdminAuthFailuresTotal.WithLabelValues("locked_out").Inc()
				secs := int(retryAfter.Seconds())
				if secs < 1 {
					secs = 1
				}
				w.Header().Set("Retry-After", strconv.Itoa(secs))
				httputil.WriteErrorCtx(r.Context(), w, http.StatusTooManyRequests, httputil.RATE_LIMITED, "too many failed admin authentication attempts")
				return
			}

			// Trusted SSO/OIDC proxy header path: only honored when an explicit
			// CIDR allowlist restricts who can send the header.
			if auth.cfg.TrustedSSOHeader != "" && len(auth.allowedNets) > 0 {
				if ssoUser := strings.TrimSpace(r.Header.Get(auth.cfg.TrustedSSOHeader)); ssoUser != "" {
					auth.clearFailures(clientIP)
					metrics.AdminAuthSuccessTotal.WithLabelValues(ssoUser).Inc()
					ctx := WithAdminOperator(r.Context(), ssoUser)
					ctx = WithAuditAuthSource(ctx, "admin:"+ssoUser)
					next.ServeHTTP(w, r.WithContext(ctx))
					return
				}
			}

			provided := r.Header.Get("X-Admin-Key")
			operator, configured, ok := auth.matchOperator(provided)
			if !configured {
				metrics.AdminAuthFailuresTotal.WithLabelValues("not_configured").Inc()
				httputil.WriteErrorCtx(r.Context(), w, http.StatusForbidden, httputil.UNAUTHORIZED, "admin authentication is not configured")
				return
			}
			if !ok {
				reason := "invalid_key"
				if provided == "" {
					reason = "missing_key"
				}
				auth.recordFailure(clientIP)
				metrics.AdminAuthFailuresTotal.WithLabelValues(reason).Inc()
				auth.logger.Warn("admin authentication failed",
					"ip", clientIP,
					"path", r.URL.Path,
					"reason", reason,
				)
				httputil.WriteErrorCtx(r.Context(), w, http.StatusUnauthorized, httputil.UNAUTHORIZED, "invalid or missing admin key")
				return
			}

			auth.clearFailures(clientIP)
			metrics.AdminAuthSuccessTotal.WithLabelValues(operator).Inc()
			ctx := WithAdminOperator(r.Context(), operator)
			ctx = WithAuditAuthSource(ctx, "admin:"+operator)
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}, nil
}
