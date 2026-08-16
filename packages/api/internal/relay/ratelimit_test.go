package relay

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/auth"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/ratelimit"
)

// The per-client bound this binary puts in front of its REST surface, and the two paths it
// deliberately leaves alone. See Server.Handler.

// refusingVerifier answers every token with an error. The rate-limit cases never reach a
// verifier -- the point is that they are refused *before* one runs -- so this is enough, and it
// keeps this file from rebuilding the whole signer/issuer/key-set chain server_test.go needs.
type refusingVerifier struct{}

func (refusingVerifier) Verify(context.Context, string) (auth.Principal, error) {
	return auth.Principal{}, context.Canceled
}

type limitClock struct{ at time.Time }

func (c *limitClock) now() time.Time { return c.at }

// limitedRelay builds the handler with a small global bucket and a moveable clock.
func limitedRelay(t *testing.T, max int) (http.Handler, *limitClock) {
	t.Helper()
	store := NewFixtureStore(testFixture())
	clock := &limitClock{at: time.Date(2026, 8, 16, 12, 0, 0, 0, time.UTC)}
	server, err := NewServer(Config{
		Store:    store,
		Registry: store.Registry(),
		Verifier: refusingVerifier{},
		RateLimit: RateLimit{
			Global: ratelimit.Policy{Max: max, Window: time.Minute},
			Now:    clock.now,
		},
	})
	if err != nil {
		t.Fatalf("cannot build a relay: %v", err)
	}
	return server.Handler(NewHealthReporter(HealthConfig{}), nil, nil), clock
}

func send(handler http.Handler, method, path string) *httptest.ResponseRecorder {
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(method, path, nil))
	return recorder
}

// The REST surface is limited. `/archives/...` is unmounted in this fixture relay, so these are
// 404s -- which is exactly what makes the assertion about the *limiter* rather than about a
// route: the refusal has to happen in front of the mux, before anything is dispatched.
func TestTheRelayRestSurfaceIsRateLimited(t *testing.T) {
	handler, _ := limitedRelay(t, 3)
	for attempt := 1; attempt <= 3; attempt++ {
		if code := send(handler, http.MethodGet, "/archives/anything").Code; code == http.StatusTooManyRequests {
			t.Fatalf("request %d was refused while under the limit", attempt)
		}
	}
	response := send(handler, http.MethodGet, "/archives/anything")
	if response.Code != http.StatusTooManyRequests {
		t.Fatalf("status %d, want 429 once the bucket is spent", response.Code)
	}
	if response.Header().Get("Retry-After") == "" {
		t.Error("a 429 with no Retry-After: the client is not told when to come back")
	}
}

// `/health` is what a container healthcheck asks, and a 429 is not "this process is alive". The
// TypeScript relay exempts the same route with `rateLimit: false`.
func TestTheRelayHealthRouteIsNeverRateLimited(t *testing.T) {
	handler, _ := limitedRelay(t, 2)
	for attempt := 1; attempt <= 10; attempt++ {
		if code := send(handler, http.MethodGet, HealthPath).Code; code != http.StatusOK {
			t.Fatalf("health probe %d: status %d, want 200", attempt, code)
		}
	}
}

// The WebSocket upgrade is exempt, and the reasoning is on Server.Handler. Asserted with plain
// GETs, which `websocket.Accept` refuses with a 4xx of its own: whatever that status is, it must
// never become 429, because a client that is told "come back in 60 seconds" by a *failed
// upgrade* has no way to hear it -- browsers surface a failed handshake as an untyped error, and
// the daemon's reconnect loop reads a closed socket, not a status line.
func TestTheWebSocketUpgradeIsNeverRateLimited(t *testing.T) {
	handler, _ := limitedRelay(t, 2)
	for attempt := 1; attempt <= 10; attempt++ {
		response := send(handler, http.MethodGet, Path)
		if response.Code == http.StatusTooManyRequests {
			t.Fatalf("upgrade attempt %d answered 429; the ingress must not be rate limited", attempt)
		}
	}
	// And the upgrades did not spend the caller's REST budget either: a reconnect storm must not
	// lock a client out of the archive plane.
	for attempt := 1; attempt <= 2; attempt++ {
		if code := send(handler, http.MethodGet, "/archives/anything").Code; code == http.StatusTooManyRequests {
			t.Fatalf("REST request %d was refused after 10 upgrade attempts", attempt)
		}
	}
}

func TestTheRelayRateLimitWindowRefills(t *testing.T) {
	handler, clock := limitedRelay(t, 1)
	send(handler, http.MethodGet, "/archives/anything")
	if code := send(handler, http.MethodGet, "/archives/anything").Code; code != http.StatusTooManyRequests {
		t.Fatalf("status %d, want 429", code)
	}
	clock.at = clock.at.Add(time.Minute)
	if code := send(handler, http.MethodGet, "/archives/anything").Code; code == http.StatusTooManyRequests {
		t.Fatal("still refused after the window elapsed")
	}
}

// Two addresses, two buckets. Without this the limiter is a switch the first noisy caller flips
// for everyone else.
func TestTheRelayKeysOnTheClientAddress(t *testing.T) {
	handler, _ := limitedRelay(t, 1)
	call := func(addr string) int {
		request := httptest.NewRequest(http.MethodGet, "/archives/anything", nil)
		request.RemoteAddr = addr
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request)
		return recorder.Code
	}
	call("198.51.100.7:1111")
	if code := call("198.51.100.7:2222"); code != http.StatusTooManyRequests {
		t.Fatalf("second request from the same address: status %d, want 429 (the port is not "+
			"part of the identity)", code)
	}
	if code := call("203.0.113.9:3333"); code == http.StatusTooManyRequests {
		t.Fatal("a different address was refused; each client has its own bucket")
	}
}
