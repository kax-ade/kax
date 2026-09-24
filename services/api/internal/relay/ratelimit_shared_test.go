package relay

import (
	"bytes"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
)

// TestTheSharedStoreReachesTheRelaysLimiter: the relay's twin of internal/server's wiring test.
// A dead-port Redis can only produce the fallback warning if the limiter was actually given it.
func TestTheSharedStoreReachesTheRelaysLimiter(t *testing.T) {
	client := redis.NewClient(&redis.Options{Addr: "127.0.0.1:1", MaxRetries: -1, DialTimeout: 50 * time.Millisecond})
	t.Cleanup(func() { _ = client.Close() })
	var logged bytes.Buffer
	store := NewFixtureStore(testFixture())
	server, err := NewServer(Config{
		Store: store, Registry: store.Registry(), Verifier: refusingVerifier{},
		RateLimit: RateLimit{Shared: ratelimit.Shared{
			Client: client, Service: "relay", Logger: slog.New(slog.NewTextHandler(&logged, nil)),
		}},
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	handler := server.Handler(NewHealthReporter(HealthConfig{}), nil, nil)
	if code := send(handler, http.MethodGet, "/machines").Code; code == http.StatusTooManyRequests {
		t.Fatalf("a Redis failure refused the request")
	}
	if !strings.Contains(logged.String(), "Redis did not answer") {
		t.Fatalf("the relay's limiter never consulted the shared store; log:\n%s", logged.String())
	}
}
