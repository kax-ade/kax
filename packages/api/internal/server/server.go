// Package server is `cadre-api`'s HTTP surface: two unauthenticated routes -- liveness and the
// public key set the relay verifies against -- plus, when a database is configured, the
// read-only half of the recovery routes (§10.1). See recovery.go for that group and for the six
// mutating routes it deliberately does not serve.
//
// Token issuance is still deliberately *not* here. Spec 4 gave this service a way to *verify*
// a caller's token (internal/auth), which is what made an authenticated route possible; minting
// one needs the accounts and challenge/verify flow that has not moved yet, and a mint route
// with nothing in front of it is a token oracle for whoever can reach the port.
package server

import (
	"encoding/json"
	"net/http"
	"strconv"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/tokens"
)

// DependencyStatus mirrors the relay's three-valued health vocabulary (health.ts).
//
// `disabled` means this deployment does not run the dependency at all - not that it is
// down. Postgres is the first real dependency to report; see health.go for the probe and for
// why the status code stays 200 while it is down.
type DependencyStatus string

const (
	StatusUp       DependencyStatus = "up"
	StatusDown     DependencyStatus = "down"
	StatusDisabled DependencyStatus = "disabled"
)

// HealthReport is the /health body. Same shape and same posture as the relay's.
//
// The route is unauthenticated - a container healthcheck cannot hold a token - so the body
// is an allowlist of three-valued statuses and nothing else: no version, no hostname, no
// latency, no error text. A driver error quotes the connection string it failed to dial,
// which is how a database password ends up published to anyone who can reach the port.
//
// `checks` gained its "postgres" key in spec 3, which is why it was always present and empty
// rather than omitted: a monitor written against the 2b body still parses this one.
type HealthReport struct {
	// Status is "ok" when every configured dependency answered, "degraded" when one did not.
	Status string                      `json:"status"`
	Checks map[string]DependencyStatus `json:"checks"`
}

// Config is what the HTTP surface needs. Nothing else from the process is reachable from a
// handler, which is why the signing key is behind a *tokens.Signer that cannot serve it.
type Config struct {
	Signer *tokens.Signer
	// JWKSMaxAge is the Cache-Control lifetime advertised on the key set.
	JWKSMaxAge time.Duration
	// Health configures the dependency probes behind /health. A zero value reports every
	// dependency as `disabled`, which is the honest answer for a deployment with no database
	// wired up - and keeps the route working in the tests that only care about JWKS.
	Health HealthProbes
	// Recovery mounts the read-only recovery routes of §10.1. Nil leaves them unmounted
	// entirely rather than mounted-and-failing: a deployment with no database should 404 those
	// paths, not answer 500 to every one of them. See recovery.go.
	Recovery *RecoveryRoutes
	// Accounts mounts the account surface of §10.1: registration, login, refresh, logout,
	// devices and challenge/verify. Nil leaves them unmounted entirely, for the same reason
	// Recovery does -- a deployment with no database should 404 those paths rather than answer
	// 500 to each. See accounts.go.
	Accounts *AccountRoutes
}

// DefaultJWKSMaxAge matches the relay's DEFAULT_JWKS_CACHE_MAX_AGE_MS (300s), so the
// document does not advertise a freshness the consumer is not using anyway. The relay's
// jose resolver enforces its own bound and ignores this header; it is here for every other
// HTTP participant between the two (a proxy, a CDN, a curl in an incident).
const DefaultJWKSMaxAge = 300 * time.Second

// New builds the mux. No middleware, no logging of request bodies, no CORS: both routes are
// public GETs returning fixed-shape JSON.
func New(config Config) http.Handler {
	if config.Signer == nil {
		// A programming error, not a configuration one, so it is a panic at wire-up rather
		// than an error to thread through. The alternative is worse than it looks: without
		// this, a `Config{}` literal missing the field builds a handler that starts, logs a
		// healthy line, answers /health 200, and then nil-derefs on the relay's *first* key
		// fetch - i.e. the service appears up and every token in the fleet stops verifying.
		panic("server.New: Config.Signer is required")
	}
	maxAge := config.JWKSMaxAge
	if maxAge <= 0 {
		maxAge = DefaultJWKSMaxAge
	}
	reporter := newHealthReporter(config.Health)

	mux := http.NewServeMux()
	// Exact paths. `http.ServeMux` treats a trailing-slash pattern as a subtree, and
	// "/health/../anything" answering the health route is a small thing that reads as a
	// bigger one in a scan report.
	mux.HandleFunc("/health", onlyGET(func(w http.ResponseWriter, r *http.Request) {
		// Always 200, including when Postgres is down. Liveness, not readiness: the status
		// code answers "should this process be restarted?" (no, unless it cannot reply at
		// all) and the body answers "is it serving correctly right now?". The full reasoning
		// is in packages/relay/src/health.ts and summarised at the top of health.go.
		writeJSON(w, http.StatusOK, reporter.Report(r.Context()))
	}))
	mux.HandleFunc("/.well-known/jwks.json", onlyGET(func(w http.ResponseWriter, _ *http.Request) {
		// A JWKS is public by definition: it is the *public* half of the signing key, and
		// the relay fetches it unauthenticated over the network.
		w.Header().Set("Cache-Control", "public, max-age="+durationSeconds(maxAge))
		writeJSON(w, http.StatusOK, config.Signer.JWKS())
	}))
	if config.Recovery != nil {
		registerRecovery(mux, config.Recovery)
	}
	if config.Accounts != nil {
		registerAccounts(mux, config.Accounts)
	}
	return mux
}

// onlyGET answers anything but GET/HEAD with 405. Both routes are reads; a POST that
// silently succeeds as a GET is the kind of laxity a later authenticated route inherits.
func onlyGET(handler http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		handler(w, r)
	}
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	encoded, err := json.Marshal(body)
	if err != nil {
		// Both bodies are fixed-shape structs of strings, so this is unreachable; it is
		// handled rather than ignored so that a future field of an unmarshalable type
		// fails as a 500 instead of a 200 with a truncated body.
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	// Set before WriteHeader, or it is ignored - and a JWKS is exactly the kind of URL a
	// sniffing browser should not be guessing a type for.
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_, _ = w.Write(encoded)
}

func durationSeconds(d time.Duration) string {
	return strconv.FormatInt(int64(d/time.Second), 10)
}
