// Package server is `cadre-api`'s HTTP surface: two unauthenticated routes -- liveness and the
// public key set the relay verifies against -- plus, when a database is configured, the
// read-only half of the recovery routes (§10.1). See recovery.go for that group and for the six
// mutating routes it deliberately does not serve.
//
// Everything here is behind one piece of middleware, the per-client rate limiter, and it runs
// *before* authentication -- see New and internal/ratelimit. That placement is the whole point:
// the routes worth bounding are the anonymous ones.
//
// Token issuance is still deliberately *not* here. Spec 4 gave this service a way to *verify*
// a caller's token (internal/auth), which is what made an authenticated route possible; minting
// one needs the accounts and challenge/verify flow that has not moved yet, and a mint route
// with nothing in front of it is a token oracle for whoever can reach the port.
package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/observe"
	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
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
	// redis is the carrier's PING alone, for Ready. Unexported, so the body is unchanged.
	redis DependencyStatus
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
	// Org mounts the workspace/project/member/checkout/credential surface of spec §3: the 31
	// routes moving off the TypeScript relay. Nil leaves them unmounted entirely, for the same
	// reason Recovery and Accounts do. See org.go.
	Org *OrgRoutes
	// RateLimit is the per-client bound in front of everything. The **zero value is the relay's
	// policy**, not "no limiter": a Config literal that never mentions it gets 100 requests a
	// minute per client address, which is what packages/relay registers today.
	RateLimit RateLimit
}

// RateLimit is the policy this service's limiter runs. See internal/ratelimit.
type RateLimit struct {
	// Global is the bucket every non-exempt path is counted against. Zero takes the relay's
	// 100/minute.
	Global ratelimit.Policy
	// Credential is the tighter bucket in front of CredentialPaths, checked first. Zero takes
	// ratelimit.DefaultCredentialMax over the default window.
	Credential ratelimit.Policy
	// Trust decides whether `X-Forwarded-For` may name the bucket. **Zero trusts nothing**, and
	// that default is a security decision rather than an omission: see ratelimit.Trust.
	Trust ratelimit.Trust
	// Shared moves the counters to Redis so the limit holds across replicas. Zero counts per
	// process. See internal/ratelimit/redis.go.
	Shared ratelimit.Shared
	// Now is a seam for tests. Nil reads the wall clock.
	Now func() time.Time
}

// CredentialPaths are the routes behind the tighter bucket.
//
// # Why these
//
// Each one turns an anonymous request into either expensive work or a guess at a secret:
//
//   - `/auth/login` and `/auth/register` both run argon2 at the relay's parameters (m=19456 KiB,
//     t=2 -- see internal/password). The caller pays nothing; this process pays ~19 MiB of
//     memory-hard work per attempt. That makes an unbounded endpoint a CPU and memory exhaustion
//     vector quite apart from being a credential-stuffing one.
//   - `/auth/device/approve` is the only thing standing between a guessed `userCode` -- 8 symbols
//     over a 32-character alphabet, i.e. 40 bits -- and an approved device.
//   - `/enroll/machine` is an auth-key token presented by a machine that has no other credential.
//
// **Two of them are not served by this mux yet.** `/auth/device/approve` and `/enroll/machine`
// are still the TypeScript relay's (see accounts.go's "What is not served here"), so they answer
// 404 here today. They are listed anyway, deliberately: the limiter sits in front of the mux, so
// naming them now means the bound arrives *with* the route rather than in a follow-up change
// somebody has to remember to make. Guarding a path that 404s costs nothing and grants nothing --
// a caller can already spend the same bucket on `/auth/login`.
var CredentialPaths = []string{
	"/auth/clerk/start",
	"/auth/clerk/confirm-deletion",
	"/auth/clerk/callback",
	"/auth/clerk/session",
	"/auth/login",
	"/auth/register",
	"/auth/device/approve",
	"/auth/device/deny",
	"/auth/device/inspect",
	"/enroll/machine",
	// The proof-of-work challenge. Not a credential path in the sense the four above are --
	// nothing here is guessable and nothing expensive runs -- but it is the *doorway* to
	// `/auth/register`, and leaving it on the global bucket lets a caller mint challenges an
	// order of magnitude faster than it can spend them. That is free entropy and free HMAC
	// work on an anonymous route, and it is the natural place to start if you are looking for
	// solved challenges to farm. It costs a legitimate user one request per registration.
	"/auth/altcha/challenge",
	// Self-service account deletion (#747): it verifies the account password with argon2, so it
	// is the same work, and the same guess at a secret, that `/auth/login` is. The limiter does not
	// look at the method, so the DELETE is covered.
	AccountDeletionPath,
	// The data export (#992 §5): no secret to guess, but the most expensive read on the service, so
	// it is bounded per address here as well as per account in the handler.
	AccountExportPath,
	// The address-reclaim pair (#880). The request mails a link, so an unbounded one fills a
	// mailbox; the confirm runs argon2 once its token checks out. The request also has its own
	// per-address cap (accounts.ReclaimPerAddressMax), since this bucket is per client.
	"/auth/reclaim",
	"/auth/reclaim/confirm",
}

// ExemptPaths are the paths no bucket applies to, and there is exactly one.
//
// `/health` is exempt for the reason app.ts gives when it sets `rateLimit: false` on the same
// route: a 429 is not "this relay is alive", and a monitor or an orchestrator reading only the
// status code would declare a perfectly healthy process dead -- the exact failure the route
// exists to prevent. The cost is that the endpoint is unmetered, which is why the probes behind
// it are cached and bounded (see health.go): the work an anonymous flood can induce is one round
// trip per dependency per cache interval, not one per request.
//
// `/.well-known/jwks.json` is deliberately **not** exempt. It is cheap and it is public, but it
// is served from a per-process cache with no dependency behind it, so a flood of it costs
// bandwidth rather than work -- and the relay does not exempt it either.
// `/version` is exempt for the same reason, one audience along. It is the first request a
// client makes when a user types a relay address, and a 429 there is indistinguishable from
// an unreachable host -- so the dialog would tell the user to check an address that was
// correct. It reads no database and holds no cache, so an anonymous flood costs bandwidth
// rather than work, which is the property `/.well-known/jwks.json` does *not* have a
// stronger claim to and is why that one is still metered.
//
// `/ready` is exempt for `/health`'s reason: a monitor that got a 429 would page someone about a
// healthy process. It reads the same cached report, so it costs no more than `/health` does.
var ExemptPaths = []string{"/health", ReadyPath, "/version"}

// ReadyPath is the readiness route (#749).
//
// # Why a second route instead of changing /health
//
// `/health` answers 200 while Postgres is down on purpose -- a supervisor that restarted the
// process for it would sever every connection over a fault a restart cannot fix (see health.go).
// That leaves no status code a load balancer or an uptime monitor can act on, and "Postgres died
// and nobody was paged" is exactly the failure the alpha cannot have. So readiness is its own
// route: 503 while a dependency is down, for callers that *route or page* rather than restart.
//
// Migrations are not a separate check because they cannot be pending here: this process applies
// them before it listens (cmd/cadre-api), so a process answering at all has already migrated.
const ReadyPath = "/ready"

// Ready is the readiness verdict over a health report: Postgres must not be down, and Redis must
// answer a PING when one is configured. `disabled` is ready: a deployment with no Redis has chosen
// not to run one, and that is reported by /health, not paged on by /ready.
//
// Deliberately *not* the `orgbus` check. That one is also down while the last publish failed, and
// it stays down until the next publish lands -- on an idle deployment, indefinitely after Redis
// recovered. /health keeps reporting it; readiness pages only on what is down now. Found by an
// independent review.
func Ready(report HealthReport) bool {
	return report.Checks["postgres"] != StatusDown && report.redis != StatusDown
}

// DefaultJWKSMaxAge matches the relay's DEFAULT_JWKS_CACHE_MAX_AGE_MS (300s), so the
// document does not advertise a freshness the consumer is not using anyway. The relay's
// jose resolver enforces its own bound and ignores this header; it is here for every other
// HTTP participant between the two (a proxy, a CDN, a curl in an incident).
const DefaultJWKSMaxAge = 300 * time.Second

// New builds the mux, wrapped in the rate limiter.
//
// The limiter is the only middleware, and it is unconditional -- see the wrap at the end of this
// function. There is still no request-body logging and no CORS: nothing here reads an Origin, and
// a body on these routes is a credential or a sealed blob.
func New(config Config) (http.Handler, error) {
	if config.Signer == nil {
		// Refused at wire-up, and returned rather than panicked so the binary reports it
		// through the same startup-error path as every other configuration it cannot serve
		// with. Refusing is the part that matters: without this check, a `Config{}` literal
		// missing the field builds a handler that starts, logs a healthy line, answers
		// /health 200, and then nil-derefs on the relay's *first* key fetch - i.e. the service
		// appears up and every token in the fleet stops verifying.
		return nil, errors.New("server.New: Config.Signer is required")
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
	mux.HandleFunc(ReadyPath, onlyGET(func(w http.ResponseWriter, r *http.Request) {
		// Readiness, where /health is liveness: the *status code* answers "should traffic and
		// monitors treat this process as serving?", so it is 503 while a dependency every
		// request needs is down. The body is /health's, unchanged. See ReadyPath.
		report := reporter.Report(r.Context())
		status := http.StatusOK
		if !Ready(report) {
			status = http.StatusServiceUnavailable
		}
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, status, report)
	}))
	mux.HandleFunc("/version", onlyGET(func(w http.ResponseWriter, _ *http.Request) {
		// Constant, cheap and public. See version.go for why this is a separate endpoint
		// from /health rather than a field added to it.
		writeJSON(w, http.StatusOK, versionReport())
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
		registerAccounts(mux, config.Accounts, config.RateLimit.Trust)
	}
	if config.Org != nil {
		registerOrg(mux, config.Org)
	}
	// Unconditional, and in front of the mux rather than inside a route, which is what makes it
	// run *before* authentication: `@fastify/rate-limit` is registered on Fastify's `onRequest`
	// hook for the same reason. A limiter that only guarded authenticated routes would leave the
	// login path -- the expensive, anonymous one -- unbounded.
	//
	// There is no `if config.RateLimit != nil` here on purpose. An optional limiter is one a
	// deployment can be missing without noticing, and the whole reason this exists is that the
	// Go services were missing one without anybody noticing.
	return ratelimit.New(ratelimit.Config{
		Global:          config.RateLimit.Global,
		Credential:      config.RateLimit.Credential,
		CredentialPaths: CredentialPaths,
		Exempt:          ExemptPaths,
		Trust:           config.RateLimit.Trust,
		Shared:          config.RateLimit.Shared,
		Now:             config.RateLimit.Now,
	}).Wrap(observe.Routes(mux)), nil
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
