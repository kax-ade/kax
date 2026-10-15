package server

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

func testHandler(t *testing.T) (http.Handler, *tokens.Signer) {
	t.Helper()
	seed := sha256.Sum256([]byte("cadre-api server test seed"))
	signer, err := tokens.NewSignerFromSeed(seed[:])
	if err != nil {
		t.Fatalf("NewSignerFromSeed: %v", err)
	}
	return mustNew(t, Config{Signer: signer}), signer
}

// testMachineKey is the stand-in for `public."Machine"."publicKey"`: a real Ed25519 public key,
// spelled in MachineKeyEncoding -- the padded standard base64 that column is written in and that
// tokens.KeyThumbprint decodes. Deterministic from a seed so a token minted here is the same
// string on every run.
func testMachineKey() string {
	seed := sha256.Sum256([]byte("cadre-api server test machine key"))
	public, _ := ed25519.NewKeyFromSeed(seed[:]).Public().(ed25519.PublicKey)
	return tokens.MachineKeyEncoding.EncodeToString(public)
}

// machineKeyThumbprint is #153's `cnf.jkt` for a machine principal and "" for a user, matching
// tokens.confirmationFor's kind-keyed rule: a machine token must carry the thumbprint of its
// enrolment key and a user token must carry none.
//
// It exists as one package-level helper, and is computed with the product's own
// tokens.KeyThumbprint over a genuine key, for two reasons. Three harnesses in this package mint
// machine tokens, and a rule spelled out at three call sites is a rule two of them will forget
// the next time it changes -- that is precisely how the six tests these serve reached `main` red.
// And a hard-coded `jkt` string would satisfy the mint while binding to no key at all: the
// relay's `pop` handshake wants the thumbprint of the key the daemon signs its proof with, so a
// made-up one is a token that mints here and cannot open a socket there.
func machineKeyThumbprint(t *testing.T, kind tokens.Kind) string {
	t.Helper()
	if kind != tokens.KindMachine {
		return ""
	}
	jkt, err := tokens.KeyThumbprint(testMachineKey())
	if err != nil {
		t.Fatalf("cannot thumbprint the test machine key: %v", err)
	}
	return jkt
}

func get(t *testing.T, handler http.Handler, path string) *httptest.ResponseRecorder {
	t.Helper()
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, path, nil))
	return recorder
}

func TestHealthIsLivenessOnly(t *testing.T) {
	handler, _ := testHandler(t)
	response := get(t, handler, "/health")
	if response.Code != http.StatusOK {
		t.Fatalf("status %d, want 200", response.Code)
	}
	var report HealthReport
	if err := json.Unmarshal(response.Body.Bytes(), &report); err != nil {
		t.Fatalf("parse body: %v (%s)", err, response.Body.String())
	}
	if report.Status != "ok" {
		t.Errorf("status %q, want ok", report.Status)
	}
	// testHandler configures no probes, so Postgres reports `disabled` -- "this deployment
	// does not run it", which is distinct from `down`. Reporting `down` for an unconfigured
	// dependency would make every probe-less deployment permanently degraded.
	if got := report.Checks["postgres"]; got != StatusDisabled {
		t.Errorf("checks.postgres = %q, want %q when no probe is configured", got, StatusDisabled)
	}
	if len(report.Checks) != 1 {
		t.Errorf("checks %v, want only the postgres key", report.Checks)
	}
}

// The route is unauthenticated, so the body is an allowlist and nothing else. The relay's
// health.ts makes the same promise; this is the same fence on this service, asserted on the
// serialized body so that adding a field to the struct fails here rather than in a scan.
func TestHealthLeaksNothing(t *testing.T) {
	handler, signer := testHandler(t)
	body := get(t, handler, "/health").Body.String()
	var parsed map[string]any
	if err := json.Unmarshal([]byte(body), &parsed); err != nil {
		t.Fatalf("parse body: %v", err)
	}
	for key := range parsed {
		if key != "status" && key != "checks" {
			t.Errorf("unexpected key %q in the health body: %s", key, body)
		}
	}
	// The specific leaks worth naming: a version string pins an exploitable release, a
	// hostname maps the internal network, and the kid belongs on the JWKS route only.
	for _, forbidden := range []string{"version", "hostname", "host", "uptime", "latency", "error", signer.Kid()} {
		if strings.Contains(body, forbidden) {
			t.Errorf("health body contains %q: %s", forbidden, body)
		}
	}
}

func TestJwksServesThePublicKey(t *testing.T) {
	handler, signer := testHandler(t)
	response := get(t, handler, "/.well-known/jwks.json")
	if response.Code != http.StatusOK {
		t.Fatalf("status %d, want 200", response.Code)
	}
	if contentType := response.Header().Get("Content-Type"); !strings.HasPrefix(contentType, "application/json") {
		t.Errorf("content-type %q", contentType)
	}
	if cacheControl := response.Header().Get("Cache-Control"); cacheControl != "public, max-age=300" {
		t.Errorf("cache-control %q, want the relay's 300s cache window", cacheControl)
	}
	var served tokens.JWKS
	if err := json.Unmarshal(response.Body.Bytes(), &served); err != nil {
		t.Fatalf("parse body: %v (%s)", err, response.Body.String())
	}
	if len(served.Keys) != 1 || served.Keys[0] != signer.JWKS().Keys[0] {
		t.Errorf("served %+v, want the signer's own key set", served.Keys)
	}
	// The one thing this route must never do.
	if strings.Contains(response.Body.String(), `"d"`) {
		t.Errorf("the key set contains a private key member: %s", response.Body.String())
	}
}

// A `Config{}` literal that forgets the signer used to build a handler that started, logged a
// healthy line, answered /health 200, and only then nil-derefed on the relay's *first* key
// fetch - a service that looks up while every token in the fleet stops verifying. Failing at
// wire-up is the whole improvement, so it is asserted rather than left to a comment; and it is
// an error, not a panic, so the binary reports it through its ordinary startup-error path.
func TestNewRefusesToBuildAHandlerWithNoSigner(t *testing.T) {
	defer func() {
		if recovered := recover(); recovered != nil {
			t.Errorf("New(Config{}) panicked (%v); it must return an error instead", recovered)
		}
	}()
	handler, err := New(Config{})
	if err == nil {
		t.Fatal("New(Config{}) returned no error; the handler would nil-deref on the first JWKS request")
	}
	if !strings.Contains(err.Error(), "Signer") {
		t.Errorf("error %q does not name the missing field", err)
	}
	if handler != nil {
		t.Errorf("New(Config{}) returned a handler alongside its error: %v", handler)
	}
}

// mustNew is New for a test whose config is meant to be valid: an error is a broken test.
func mustNew(t testing.TB, config Config) http.Handler {
	t.Helper()
	handler, err := New(config)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	return handler
}

func TestRoutesAreExactAndReadOnly(t *testing.T) {
	handler, _ := testHandler(t)
	for _, path := range []string{"/", "/healthz", "/health/", "/jwks.json", "/.well-known/", "/.well-known/openid-configuration"} {
		if code := get(t, handler, path).Code; code != http.StatusNotFound {
			t.Errorf("GET %s returned %d, want 404", path, code)
		}
	}
	for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodDelete, http.MethodPatch} {
		for _, path := range []string{"/health", "/.well-known/jwks.json"} {
			recorder := httptest.NewRecorder()
			handler.ServeHTTP(recorder, httptest.NewRequest(method, path, nil))
			if recorder.Code != http.StatusMethodNotAllowed {
				t.Errorf("%s %s returned %d, want 405", method, path, recorder.Code)
			}
			if allow := recorder.Header().Get("Allow"); allow == "" {
				t.Errorf("%s %s: 405 with no Allow header", method, path)
			}
		}
	}
}

// --- the rate limiter -------------------------------------------------------------------

// A moveable clock, so the window is asserted without sleeping for one.
type testClock struct{ at time.Time }

func (c *testClock) now() time.Time { return c.at }

// limitedHandler builds the mux with a small global bucket and a smaller credential one.
func limitedHandler(t *testing.T, global, credential int) (http.Handler, *testClock) {
	t.Helper()
	seed := sha256.Sum256([]byte("cadre-api rate limit test seed"))
	signer, err := tokens.NewSignerFromSeed(seed[:])
	if err != nil {
		t.Fatalf("NewSignerFromSeed: %v", err)
	}
	clock := &testClock{at: time.Date(2026, 8, 16, 12, 0, 0, 0, time.UTC)}
	return mustNew(t, Config{
		Signer: signer,
		RateLimit: RateLimit{
			Global:     ratelimit.Policy{Max: global, Window: time.Minute},
			Credential: ratelimit.Policy{Max: credential, Window: time.Minute},
			Now:        clock.now,
		},
	}), clock
}

func post(t *testing.T, handler http.Handler, path string) *httptest.ResponseRecorder {
	t.Helper()
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodPost, path, nil))
	return recorder
}

// The limiter is on the mux rather than on a route, which is what "before authentication"
// means here: the JWKS route needs no credential and is still counted.
func TestTheMuxIsRateLimited(t *testing.T) {
	handler, _ := limitedHandler(t, 2, 1)
	for attempt := 1; attempt <= 2; attempt++ {
		if code := get(t, handler, "/.well-known/jwks.json").Code; code != http.StatusOK {
			t.Fatalf("request %d: status %d, want 200", attempt, code)
		}
	}
	response := get(t, handler, "/.well-known/jwks.json")
	if response.Code != http.StatusTooManyRequests {
		t.Fatalf("status %d, want 429 once the bucket is spent", response.Code)
	}
	if response.Header().Get("Retry-After") == "" {
		t.Error("a 429 with no Retry-After: the client is not told when to come back")
	}
}

// `rateLimit: false` on the relay's health route, reproduced. A 429 is not "this process is
// alive", and an orchestrator reading only the status code would restart a healthy service.
func TestHealthIsNeverRateLimited(t *testing.T) {
	handler, _ := limitedHandler(t, 2, 1)
	for attempt := 1; attempt <= 10; attempt++ {
		if code := get(t, handler, "/health").Code; code != http.StatusOK {
			t.Fatalf("health probe %d: status %d, want 200", attempt, code)
		}
	}
}

// The credential bucket bites first, on every path it guards.
//
// Two of those paths are not served by this mux yet -- `/auth/device/approve` and
// `/enroll/machine` are still the TypeScript relay's -- so they answer 404 here. That is the
// point of asserting them anyway: the limiter is registered in front of the mux, so the bound
// arrives with the route rather than in a follow-up change that somebody has to remember.
func TestTheCredentialRoutesHaveTheTighterBucket(t *testing.T) {
	for _, path := range CredentialPaths {
		t.Run(path, func(t *testing.T) {
			handler, _ := limitedHandler(t, 100, 2)
			for attempt := 1; attempt <= 2; attempt++ {
				if code := post(t, handler, path).Code; code == http.StatusTooManyRequests {
					t.Fatalf("request %d: 429 while under the credential limit", attempt)
				}
			}
			if code := post(t, handler, path).Code; code != http.StatusTooManyRequests {
				t.Fatalf("request 3: status %d, want 429 - the global bucket still has 97 left", code)
			}
		})
	}
}

func TestTheRateLimitWindowRefills(t *testing.T) {
	handler, clock := limitedHandler(t, 1, 1)
	get(t, handler, "/.well-known/jwks.json")
	if code := get(t, handler, "/.well-known/jwks.json").Code; code != http.StatusTooManyRequests {
		t.Fatalf("status %d, want 429", code)
	}
	clock.at = clock.at.Add(time.Minute)
	if code := get(t, handler, "/.well-known/jwks.json").Code; code != http.StatusOK {
		t.Fatalf("status %d after the window elapsed, want 200", code)
	}
}

// `/version` is what a client with nothing but a URL asks first, so it has to answer three
// distinct questions: is anything there, is it CADRE, and can this build talk to it.
func TestVersionIdentifiesTheProduct(t *testing.T) {
	handler, _ := testHandler(t)
	response := get(t, handler, "/version")
	if response.Code != http.StatusOK {
		t.Fatalf("status %d, want 200", response.Code)
	}

	var body VersionReport
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatalf("unmarshalling the version report: %v", err)
	}
	if body.Product != "cadre" {
		t.Errorf("product %q, want cadre -- this is the marker that makes the origin identifiable", body.Product)
	}
	if body.APIVersion == "" || body.MinClientVersion == "" {
		t.Errorf("version report %+v, want both versions populated", body)
	}
}

// The same discipline health.go holds: a public endpoint says what it must and nothing else.
// A hostname or a dependency status here would be a free reconnaissance answer to an
// unauthenticated caller.
func TestVersionSaysNothingBeyondTheContract(t *testing.T) {
	handler, _ := testHandler(t)
	var fields map[string]any
	if err := json.Unmarshal(get(t, handler, "/version").Body.Bytes(), &fields); err != nil {
		t.Fatalf("unmarshalling the version report: %v", err)
	}
	for field := range fields {
		switch field {
		case "product", "apiVersion", "minClientVersion":
		default:
			t.Errorf("unexpected field %q in the version report", field)
		}
	}
}

// A first-run probe that answers 429 is indistinguishable from an unreachable relay, and the
// remedy a user would infer -- check the address -- is the wrong one. Same argument as
// /health, different consumer.
func TestVersionIsNeverRateLimited(t *testing.T) {
	handler, _ := limitedHandler(t, 2, 1)
	for attempt := 1; attempt <= 10; attempt++ {
		if code := get(t, handler, "/version").Code; code != http.StatusOK {
			t.Fatalf("version probe %d: status %d, want 200", attempt, code)
		}
	}
}

func TestVersionRefusesAWrite(t *testing.T) {
	handler, _ := testHandler(t)
	if code := post(t, handler, "/version").Code; code != http.StatusMethodNotAllowed {
		t.Fatalf("POST /version: status %d, want 405", code)
	}
}
