package server

import (
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/tokens"
)

func testHandler(t *testing.T) (http.Handler, *tokens.Signer) {
	t.Helper()
	seed := sha256.Sum256([]byte("cadre-api server test seed"))
	signer, err := tokens.NewSignerFromSeed(seed[:])
	if err != nil {
		t.Fatalf("NewSignerFromSeed: %v", err)
	}
	return New(Config{Signer: signer}), signer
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
// wire-up is the whole improvement, so it is asserted rather than left to a comment.
func TestNewRefusesToBuildAHandlerWithNoSigner(t *testing.T) {
	defer func() {
		if recovered := recover(); recovered == nil {
			t.Error("New(Config{}) returned a handler; it would nil-deref on the first JWKS request")
		}
	}()
	New(Config{})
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
