package ratelimit

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
)

// envTestRedisURL is the variable internal/relay's multi-node cases read, and CI sets it. Same
// rule: only a *server* is named, and everything written lives under a fresh random prefix.
const envTestRedisURL = "CADRE_RELAY_REDIS_URL"

// requireRedis returns a client and a prefix no other test is using, or skips loudly.
func requireRedis(t *testing.T) (*redis.Client, string) {
	t.Helper()
	url := strings.TrimSpace(os.Getenv(envTestRedisURL))
	if url == "" {
		t.Skip(envTestRedisURL + " is not set, so the shared-limiter tests are skipped. Set it to a " +
			"Redis these tests may write to; they only touch keys under a fresh random prefix.")
	}
	options, err := redis.ParseURL(url)
	if err != nil {
		t.Skipf("%s is not a usable Redis URL: %v", envTestRedisURL, err)
	}
	client := redis.NewClient(options)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := client.Ping(ctx).Err(); err != nil {
		_ = client.Close()
		t.Skipf("cannot reach the Redis named by %s: %v", envTestRedisURL, err)
	}
	random := make([]byte, 6)
	_, _ = rand.Read(random)
	prefix := "cadre-test-ratelimit-" + hex.EncodeToString(random) + ":"
	t.Cleanup(func() {
		ctx := context.Background()
		keys, _ := client.Keys(ctx, prefix+"*").Result()
		if len(keys) > 0 {
			_ = client.Del(ctx, keys...).Err()
		}
		_ = client.Close()
	})
	return client, prefix
}

func serve(handler http.Handler, path, addr string) int {
	request := httptest.NewRequest(http.MethodPost, path, nil)
	request.RemoteAddr = addr
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	return recorder.Code
}

// TestTwoReplicasShareOneLimitThroughRedis is the property the shared store exists for: two
// middlewares -- two processes, as far as either can tell -- over one Redis admit the limit
// between them, not twice it. With the in-memory store each would admit three.
func TestTwoReplicasShareOneLimitThroughRedis(t *testing.T) {
	client, prefix := requireRedis(t)
	replica := func() http.Handler {
		return New(Config{
			Global: Policy{Max: 3, Window: time.Minute},
			Shared: Shared{Client: client, Prefix: prefix, Service: "api"},
		}).Wrap(ok())
	}
	first, second := replica(), replica()

	served := 0
	for attempt := 0; attempt < 6; attempt++ {
		handler := first
		if attempt%2 == 1 {
			handler = second
		}
		if serve(handler, "/auth/refresh", clientA) == http.StatusOK {
			served++
		}
	}
	if served != 3 {
		t.Fatalf("two replicas over one Redis served %d of 6 requests, want 3 (the shared limit)", served)
	}
	// A different client still has its own budget.
	if code := serve(second, "/auth/refresh", clientB); code != http.StatusOK {
		t.Fatalf("an unrelated client was refused with %d", code)
	}
}

// TestASharedRefusalCarriesTheWindowsRetryAfter: the Redis path answers the same 429 contract the
// in-memory one does, with a Retry-After taken from the key's remaining TTL.
func TestASharedRefusalCarriesTheWindowsRetryAfter(t *testing.T) {
	client, prefix := requireRedis(t)
	handler := New(Config{
		Global: Policy{Max: 1, Window: 30 * time.Second},
		Shared: Shared{Client: client, Prefix: prefix, Service: "relay"},
	}).Wrap(ok())
	if code := serve(handler, "/x", clientA); code != http.StatusOK {
		t.Fatalf("first request: %d", code)
	}
	request := httptest.NewRequest(http.MethodGet, "/x", nil)
	request.RemoteAddr = clientA
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusTooManyRequests {
		t.Fatalf("second request: %d, want 429", recorder.Code)
	}
	if got := recorder.Header().Get("Retry-After"); got != "30" && got != "29" {
		t.Fatalf("Retry-After %q, want the window's remaining ~30s", got)
	}
	ttl, err := client.PTTL(context.Background(), prefix+"ratelimit:relay:global:"+BucketKey("198.51.100.7")).Result()
	if err != nil || ttl <= 0 || ttl > 30*time.Second {
		t.Fatalf("the counter key has ttl %v (err %v); every counter must expire with its window", ttl, err)
	}
}

// TestTheTwoServicesDoNotShareABucket: cadre-api and cadre-relay run different policies over the
// same addresses and one Redis. A shared key would let one service spend the other's budget.
func TestTheTwoServicesDoNotShareABucket(t *testing.T) {
	client, prefix := requireRedis(t)
	build := func(service string) http.Handler {
		return New(Config{
			Global: Policy{Max: 1, Window: time.Minute},
			Shared: Shared{Client: client, Prefix: prefix, Service: service},
		}).Wrap(ok())
	}
	api, relay := build("api"), build("relay")
	if serve(api, "/x", clientA) != http.StatusOK || serve(relay, "/x", clientA) != http.StatusOK {
		t.Fatal("each service's first request must be served from its own bucket")
	}
}

// TestAnUnreachableRedisFallsBackToThePerProcessLimit: a Redis failure never turns into "429 for
// everyone" and never into "no limit". The request is counted locally instead, so the bound is
// what it was before a shared store existed -- and the failure is logged, once.
func TestAnUnreachableRedisFallsBackToThePerProcessLimit(t *testing.T) {
	// Port 1 on loopback: nothing listens there, so every dial is refused at once.
	client := redis.NewClient(&redis.Options{Addr: "127.0.0.1:1", MaxRetries: -1, DialTimeout: 50 * time.Millisecond})
	t.Cleanup(func() { _ = client.Close() })
	var logged bytes.Buffer
	handler := New(Config{
		Global: Policy{Max: 2, Window: time.Minute},
		Shared: Shared{
			Client: client, Prefix: "unused:", Service: "api",
			Logger: slog.New(slog.NewTextHandler(&logged, nil)),
		},
	}).Wrap(ok())

	codes := []int{serve(handler, "/x", clientA), serve(handler, "/x", clientA), serve(handler, "/x", clientA)}
	if codes[0] != http.StatusOK || codes[1] != http.StatusOK {
		t.Fatalf("with Redis down the first two requests got %v; a Redis failure must not refuse", codes)
	}
	if codes[2] != http.StatusTooManyRequests {
		t.Fatalf("with Redis down the third request got %d; the per-process limit must still hold", codes[2])
	}
	if count := strings.Count(logged.String(), "Redis did not answer"); count != 1 {
		t.Fatalf("logged the fallback %d times over three failures, want exactly once:\n%s", count, logged.String())
	}
}

// TestIPv6ClientsAreKeyedOnTheirSlash64: rotating through addresses inside one delegated /64 must
// not buy a fresh bucket per address.
func TestIPv6ClientsAreKeyedOnTheirSlash64(t *testing.T) {
	h := newHarness(t, globalOnly(2))
	if h.from("/x", "[2001:db8:1:2::1]:1000").Code != http.StatusOK ||
		h.from("/x", "[2001:db8:1:2:aaaa:bbbb:cccc:dddd]:1000").Code != http.StatusOK {
		t.Fatal("the first two requests from one /64 must be served")
	}
	if code := h.from("/x", "[2001:db8:1:2:ffff::9]:1000").Code; code != http.StatusTooManyRequests {
		t.Fatalf("a third address in the same /64 got %d, want 429: the /64 is one client", code)
	}
	if code := h.from("/x", "[2001:db8:1:3::1]:1000").Code; code != http.StatusOK {
		t.Fatalf("a neighbouring /64 got %d, want its own bucket", code)
	}
}

func TestBucketKey(t *testing.T) {
	for input, want := range map[string]string{
		"198.51.100.7":           "198.51.100.7",
		"2001:db8:1:2:3:4:5:6":   "2001:db8:1:2::/64",
		"::ffff:198.51.100.7":    "::ffff:198.51.100.7", // ClientIP unmaps first; kept as-is here
		"not-an-address":         "not-an-address",
		"2001:db8:abcd:12::dead": "2001:db8:abcd:12::/64",
	} {
		if got := BucketKey(input); got != want {
			t.Errorf("BucketKey(%q) = %q, want %q", input, got, want)
		}
	}
}

// TestTheFirstRequestSetsTheWindowsExpiry: the key written by a client's first request already
// expires. Checked after one request on purpose -- after two, the script's repair branch would
// set it anyway and hide a missing first PEXPIRE.
func TestTheFirstRequestSetsTheWindowsExpiry(t *testing.T) {
	client, prefix := requireRedis(t)
	handler := New(Config{
		Global: Policy{Max: 5, Window: 20 * time.Second},
		Shared: Shared{Client: client, Prefix: prefix, Service: "api"},
	}).Wrap(ok())
	if code := serve(handler, "/x", clientA); code != http.StatusOK {
		t.Fatalf("first request: %d", code)
	}
	ttl, err := client.PTTL(context.Background(), prefix+"ratelimit:api:global:198.51.100.7").Result()
	if err != nil || ttl <= 0 || ttl > 20*time.Second {
		t.Fatalf("after one request the counter has ttl %v (err %v), want (0, 20s]", ttl, err)
	}
}

// TestACounterWithNoExpiryIsRepairedRatherThanRefusingForever: a counter key that somehow lost its
// TTL (a PERSIST by hand, an older writer) must not become a permanent 429 for that address.
func TestACounterWithNoExpiryIsRepairedRatherThanRefusingForever(t *testing.T) {
	client, prefix := requireRedis(t)
	key := prefix + "ratelimit:api:global:198.51.100.7"
	if err := client.Set(context.Background(), key, 999, 0).Err(); err != nil {
		t.Fatalf("seed: %v", err)
	}
	handler := New(Config{
		Global: Policy{Max: 5, Window: 20 * time.Second},
		Shared: Shared{Client: client, Prefix: prefix, Service: "api"},
	}).Wrap(ok())
	request := httptest.NewRequest(http.MethodGet, "/x", nil)
	request.RemoteAddr = clientA
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusTooManyRequests {
		t.Fatalf("an over-limit counter answered %d, want 429", recorder.Code)
	}
	if got := recorder.Header().Get("Retry-After"); got != "20" && got != "19" {
		t.Fatalf("Retry-After %q, want the window (~20s), not an unbounded wait", got)
	}
	if ttl, err := client.PTTL(context.Background(), key).Result(); err != nil || ttl <= 0 {
		t.Fatalf("the counter still has ttl %v (err %v); it must have been given one", ttl, err)
	}
}

// hungRedis accepts connections and never answers: the failover / blackhole / CLIENT PAUSE case,
// as opposed to a refused port.
func hungRedis(t *testing.T) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	var held []net.Conn
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			held = append(held, conn)
		}
	}()
	t.Cleanup(func() {
		_ = listener.Close()
		<-done
		for _, conn := range held {
			_ = conn.Close()
		}
	})
	return listener.Addr().String()
}

// TestAHungRedisCostsOneBoundedRequestNotOnePerRequest: a Redis that accepts and never replies is
// bounded by the round-trip budget (go-redis ignores a context deadline on reads by default, so
// this fails at ~3s per request without the client clone), and the breaker then keeps the
// requests after it off Redis entirely.
func TestAHungRedisCostsOneBoundedRequestNotOnePerRequest(t *testing.T) {
	client := redis.NewClient(&redis.Options{Addr: hungRedis(t), MaxRetries: -1})
	t.Cleanup(func() { _ = client.Close() })
	handler := New(Config{
		Global: Policy{Max: 100, Window: time.Minute},
		Shared: Shared{Client: client, Prefix: "unused:", Service: "api"},
	}).Wrap(ok())

	started := time.Now()
	if code := serve(handler, "/x", clientA); code != http.StatusOK {
		t.Fatalf("a hung Redis refused the request with %d", code)
	}
	if first := time.Since(started); first > time.Second {
		t.Fatalf("the first request over a hung Redis took %v; the round trip must be bounded at %v", first, redisTakeBudget)
	}
	started = time.Now()
	for attempt := 0; attempt < 10; attempt++ {
		if code := serve(handler, "/x", clientA); code != http.StatusOK {
			t.Fatalf("request %d: %d", attempt, code)
		}
	}
	if rest := time.Since(started); rest > redisTakeBudget {
		t.Fatalf("ten requests after the failure took %v; with the breaker open none should wait on Redis", rest)
	}
}

// TestRecoveryIsLoggedOnce: when Redis answers again after an outage, one line says so, so an
// operator can tell when counting went back to being deployment-wide.
func TestRecoveryIsLoggedOnce(t *testing.T) {
	client, prefix := requireRedis(t)
	var logged bytes.Buffer
	c := newClock()
	shared := Shared{Client: client, Prefix: prefix, Service: "api", Logger: slog.New(slog.NewTextHandler(&logged, nil))}
	counter := newRedisCounter(shared, "global", NewLimiter(Policy{Max: 10, Window: time.Minute}, 0, c.now), c.now)
	counter.failed(errors.New("simulated outage"))
	c.add(redisBreakerOpen + time.Second)
	for attempt := 0; attempt < 3; attempt++ {
		if decision := counter.take(context.Background(), "k"); !decision.Allowed {
			t.Fatalf("attempt %d refused", attempt)
		}
	}
	if got := strings.Count(logged.String(), "answering again"); got != 1 {
		t.Fatalf("logged recovery %d times, want once:\n%s", got, logged.String())
	}
}
