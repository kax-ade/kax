package server

import (
	"bytes"
	"crypto/sha256"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// TestTheSharedStoreReachesTheLimiter pins the wiring from Config.RateLimit.Shared to the
// middleware (#747). A Redis on a dead port is used on purpose: the only way the limiter can log
// "Redis did not answer" is if it was handed the store, so a dropped field fails here rather than
// silently reverting the deployment to per-process counting.
func TestTheSharedStoreReachesTheLimiter(t *testing.T) {
	seed := sha256.Sum256([]byte("cadre-api shared limiter test seed"))
	signer, err := tokens.NewSignerFromSeed(seed[:])
	if err != nil {
		t.Fatalf("NewSignerFromSeed: %v", err)
	}
	client := redis.NewClient(&redis.Options{Addr: "127.0.0.1:1", MaxRetries: -1, DialTimeout: 50 * time.Millisecond})
	t.Cleanup(func() { _ = client.Close() })
	var logged bytes.Buffer
	handler := mustNew(t, Config{Signer: signer, RateLimit: RateLimit{Shared: ratelimit.Shared{
		Client: client, Service: "api", Logger: slog.New(slog.NewTextHandler(&logged, nil)),
	}}})
	if code := get(t, handler, "/.well-known/jwks.json").Code; code != http.StatusOK {
		t.Fatalf("status %d: a Redis failure must not refuse", code)
	}
	if !strings.Contains(logged.String(), "Redis did not answer") {
		t.Fatalf("the limiter never consulted the shared store it was configured with; log:\n%s", logged.String())
	}
}
