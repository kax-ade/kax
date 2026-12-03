package ratelimit

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"
)

// clock is the injected time source. Every test that cares about a window moves this rather
// than sleeping: the whole Go suite runs in seconds, and a limiter test that sleeps for a
// window would be the slowest thing in it as well as the flakiest.
type clock struct{ at time.Time }

func newClock() *clock {
	return &clock{at: time.Date(2026, 8, 16, 12, 0, 0, 0, time.UTC)}
}

func (c *clock) now() time.Time      { return c.at }
func (c *clock) add(d time.Duration) { c.at = c.at.Add(d) }

// ok is the handler behind the middleware: 200 and a marker, so a test can tell "the limiter
// let it through" from "the limiter answered 200 itself".
func ok() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("served"))
	})
}

type harness struct {
	handler http.Handler
	clock   *clock
}

func newHarness(t *testing.T, cfg Config) *harness {
	t.Helper()
	c := newClock()
	cfg.Now = c.now
	return &harness{handler: New(cfg).Wrap(ok()), clock: c}
}

// call sends one request from `addr` with optional headers, and returns the recorder.
func (h *harness) call(path, addr string, headers map[string]string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(http.MethodPost, path, nil)
	request.RemoteAddr = addr
	for name, value := range headers {
		request.Header.Set(name, value)
	}
	recorder := httptest.NewRecorder()
	h.handler.ServeHTTP(recorder, request)
	return recorder
}

func (h *harness) from(path, addr string) *httptest.ResponseRecorder {
	return h.call(path, addr, nil)
}

const (
	clientA = "198.51.100.7:41234"
	clientB = "203.0.113.9:5555"
)

func globalOnly(max int) Config {
	return Config{
		Global: Policy{Max: max, Window: time.Minute},
		Exempt: []string{"/health"},
	}
}

func TestUnderTheLimitEveryRequestIsServed(t *testing.T) {
	h := newHarness(t, globalOnly(5))
	for attempt := 1; attempt <= 5; attempt++ {
		response := h.from("/auth/refresh", clientA)
		if response.Code != http.StatusOK {
			t.Fatalf("request %d: status %d, want 200", attempt, response.Code)
		}
		if body := response.Body.String(); body != "served" {
			t.Fatalf("request %d: body %q, want the wrapped handler's", attempt, body)
		}
	}
}

// The client-visible contract, and it is transcribed from `@fastify/rate-limit` rather than
// invented: that plugin is what answers today, and packages/client reads the `error` member of
// the body (packages/client/src/relay/errors.ts) to build the message a person sees.
func TestOverTheLimitAnswers429WithRetryAfterAndTheFastifyBody(t *testing.T) {
	h := newHarness(t, globalOnly(2))
	h.from("/auth/refresh", clientA)
	h.from("/auth/refresh", clientA)

	response := h.from("/auth/refresh", clientA)
	if response.Code != http.StatusTooManyRequests {
		t.Fatalf("status %d, want 429", response.Code)
	}
	if body := response.Body.String(); body == "served" {
		t.Fatal("the wrapped handler ran; the limiter must answer instead of passing through")
	}
	retryAfter := response.Header().Get("Retry-After")
	seconds, err := strconv.Atoi(retryAfter)
	if err != nil {
		t.Fatalf("Retry-After=%q is not an integer number of seconds: %v", retryAfter, err)
	}
	// The whole window is still ahead: nothing has moved the clock.
	if seconds != 60 {
		t.Errorf("Retry-After=%d, want 60 (the whole window remains)", seconds)
	}
	// @fastify/rate-limit's default header set, so a client already reading these keeps working.
	if got := response.Header().Get("X-RateLimit-Limit"); got != "2" {
		t.Errorf("X-RateLimit-Limit=%q, want \"2\"", got)
	}
	if got := response.Header().Get("X-RateLimit-Remaining"); got != "0" {
		t.Errorf("X-RateLimit-Remaining=%q, want \"0\"", got)
	}
	if got := response.Header().Get("X-RateLimit-Reset"); got != "60" {
		t.Errorf("X-RateLimit-Reset=%q, want \"60\"", got)
	}

	var body struct {
		StatusCode int    `json:"statusCode"`
		Error      string `json:"error"`
		Message    string `json:"message"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatalf("parse body: %v (%s)", err, response.Body.String())
	}
	if body.StatusCode != 429 || body.Error != "Too Many Requests" {
		t.Errorf("body %+v, want Fastify's {statusCode:429, error:\"Too Many Requests\"}", body)
	}
	// `format(ttlInSeconds * 1000, true)` from @lukeed/ms, which is what the plugin embeds.
	if body.Message != "Rate limit exceeded, retry in 1 minute" {
		t.Errorf("message %q, want @fastify/rate-limit's wording", body.Message)
	}
}

// A refusal that never lifts is an outage, so the window has to actually refill. Asserted by
// moving the injected clock rather than by sleeping.
func TestTheWindowRefills(t *testing.T) {
	h := newHarness(t, globalOnly(2))
	h.from("/auth/refresh", clientA)
	h.from("/auth/refresh", clientA)
	if code := h.from("/auth/refresh", clientA).Code; code != http.StatusTooManyRequests {
		t.Fatalf("status %d before the window elapsed, want 429", code)
	}

	// One second short of the window: still refused, and Retry-After says how long is left.
	h.clock.add(59 * time.Second)
	refused := h.from("/auth/refresh", clientA)
	if refused.Code != http.StatusTooManyRequests {
		t.Fatalf("status %d one second before the window ends, want 429", refused.Code)
	}
	if got := refused.Header().Get("Retry-After"); got != "1" {
		t.Errorf("Retry-After=%q one second before the window ends, want \"1\"", got)
	}

	h.clock.add(time.Second)
	if code := h.from("/auth/refresh", clientA).Code; code != http.StatusOK {
		t.Fatalf("status %d after the window elapsed, want 200", code)
	}
}

// The key is the client, not the service. Without this the limiter is a global switch that the
// first noisy caller flips for everyone.
func TestTwoAddressesHaveIndependentBuckets(t *testing.T) {
	h := newHarness(t, globalOnly(2))
	h.from("/auth/refresh", clientA)
	h.from("/auth/refresh", clientA)
	if code := h.from("/auth/refresh", clientA).Code; code != http.StatusTooManyRequests {
		t.Fatalf("client A: status %d, want 429 once it is over its own limit", code)
	}

	for attempt := 1; attempt <= 2; attempt++ {
		if code := h.from("/auth/refresh", clientB).Code; code != http.StatusOK {
			t.Fatalf("client B request %d: status %d, want 200 - B has its own bucket", attempt, code)
		}
	}
}

// A 429 is not "this process is alive". A monitor or an orchestrator reading only the status
// code would declare a healthy process dead, which is the failure the route exists to prevent -
// the same reason `packages/relay/src/app.ts` sets `rateLimit: false` on it.
func TestTheExemptPathIsNeverLimited(t *testing.T) {
	h := newHarness(t, globalOnly(2))
	for attempt := 1; attempt <= 20; attempt++ {
		if code := h.from("/health", clientA).Code; code != http.StatusOK {
			t.Fatalf("health request %d: status %d, want 200 - /health is exempt", attempt, code)
		}
	}
	// And the exempt requests did not consume the caller's global budget either.
	for attempt := 1; attempt <= 2; attempt++ {
		if code := h.from("/auth/refresh", clientA).Code; code != http.StatusOK {
			t.Fatalf("request %d after 20 health probes: status %d, want 200", attempt, code)
		}
	}
}

func credentialConfig() Config {
	return Config{
		Global:          Policy{Max: 100, Window: time.Minute},
		Credential:      Policy{Max: 3, Window: time.Minute},
		CredentialPaths: []string{"/auth/login", "/auth/device/approve", "/enroll/machine"},
		Exempt:          []string{"/health"},
	}
}

// The tighter bucket has to bite *first*, or it is decorative: at 100/minute globally, a fourth
// login would be served and the argon2 cost of the first hundred would already have been paid.
func TestCredentialRoutesHitTheTighterBucketBeforeTheGlobalOne(t *testing.T) {
	for _, path := range []string{"/auth/login", "/auth/device/approve", "/enroll/machine"} {
		t.Run(path, func(t *testing.T) {
			h := newHarness(t, credentialConfig())
			for attempt := 1; attempt <= 3; attempt++ {
				if code := h.from(path, clientA).Code; code != http.StatusOK {
					t.Fatalf("request %d: status %d, want 200 under the credential limit", attempt, code)
				}
			}
			if code := h.from(path, clientA).Code; code != http.StatusTooManyRequests {
				t.Fatalf("request 4: status %d, want 429 - the global bucket still has 96 left", code)
			}
		})
	}
}

// A caller refused by the credential bucket has not spent its whole global budget on the way,
// so being wrong about a password does not cost it the rest of the API.
func TestACredentialRefusalDoesNotDrainTheGlobalBucket(t *testing.T) {
	h := newHarness(t, credentialConfig())
	for attempt := 1; attempt <= 40; attempt++ {
		h.from("/auth/login", clientA)
	}
	if code := h.from("/auth/refresh", clientA).Code; code != http.StatusOK {
		t.Fatalf("status %d on an ordinary route, want 200: 40 refused logins must not "+
			"have consumed the 100/minute global budget", code)
	}
}

// The security decision, and it is the same one packages/relay/src/app.ts documents at its
// `trustProxy` default: with the header trusted and no proxy actually in front, a caller names
// its own bucket and the limiter is decorative.
func TestForwardedForIsIgnoredUnlessAProxyIsTrusted(t *testing.T) {
	h := newHarness(t, globalOnly(2))
	// A different forged address every time. Trusted, each would be a fresh bucket and the
	// limiter would never refuse anything.
	h.call("/auth/refresh", clientA, map[string]string{"X-Forwarded-For": "10.0.0.1"})
	h.call("/auth/refresh", clientA, map[string]string{"X-Forwarded-For": "10.0.0.2"})
	response := h.call("/auth/refresh", clientA, map[string]string{"X-Forwarded-For": "10.0.0.3"})
	if response.Code != http.StatusTooManyRequests {
		t.Fatalf("status %d, want 429: a fresh X-Forwarded-For must not mint a fresh bucket", response.Code)
	}
}

// The other half of the same decision: configured, the header *is* the key, or a relay behind
// Caddy rate-limits the whole deployment as one client.
func TestForwardedForIsTheKeyWhenEveryProxyIsTrusted(t *testing.T) {
	cfg := globalOnly(2)
	cfg.Trust = TrustEveryProxy
	h := newHarness(t, cfg)

	proxy := "192.168.16.5:33333"
	for attempt := 1; attempt <= 2; attempt++ {
		if code := h.call("/auth/refresh", proxy, map[string]string{"X-Forwarded-For": "1.2.3.4"}).Code; code != http.StatusOK {
			t.Fatalf("request %d: status %d, want 200", attempt, code)
		}
	}
	if code := h.call("/auth/refresh", proxy, map[string]string{"X-Forwarded-For": "1.2.3.4"}).Code; code != http.StatusTooManyRequests {
		t.Fatalf("status %d, want 429: the forwarded client is over its limit", code)
	}
	// A different forwarded client through the same proxy is a different bucket.
	if code := h.call("/auth/refresh", proxy, map[string]string{"X-Forwarded-For": "5.6.7.8"}).Code; code != http.StatusOK {
		t.Fatalf("status %d, want 200: a second forwarded client has its own bucket", code)
	}
}

func TestClientIPWalksTheConfiguredNumberOfHops(t *testing.T) {
	cases := []struct {
		name      string
		trust     Trust
		remote    string
		forwarded string
		want      string
	}{
		{"no proxy trusted", TrustNoProxy, "198.51.100.7:41234", "1.2.3.4, 5.6.7.8", "198.51.100.7"},
		{"no header at all", TrustEveryProxy, "198.51.100.7:41234", "", "198.51.100.7"},
		{"one hop of one", 1, "192.168.16.5:1", "1.2.3.4", "1.2.3.4"},
		// Two entries, one trusted hop: the nearest forwarded address, not the leftmost. This is
		// what a hop count is for -- the leftmost entry is whatever the outermost client wrote.
		{"one hop of two", 1, "192.168.16.5:1", "1.2.3.4, 5.6.7.8", "5.6.7.8"},
		{"two hops of two", 2, "192.168.16.5:1", "1.2.3.4, 5.6.7.8", "1.2.3.4"},
		// More hops configured than present: stop at the far end rather than run off it.
		{"three hops of two", 3, "192.168.16.5:1", "1.2.3.4, 5.6.7.8", "1.2.3.4"},
		{"trust everything", TrustEveryProxy, "192.168.16.5:1", "1.2.3.4, 5.6.7.8", "1.2.3.4"},
		// A junk entry stops the walk: the last address that parsed is the most specific one
		// this process is entitled to believe.
		{"junk in the chain", TrustEveryProxy, "192.168.16.5:1", "not-an-ip, 5.6.7.8", "5.6.7.8"},
		{"junk nearest", TrustEveryProxy, "192.168.16.5:1", "1.2.3.4, junk", "192.168.16.5"},
		// IPv6, with the port stripped and the brackets gone.
		{"ipv6 socket", TrustNoProxy, "[2001:db8::1]:443", "", "2001:db8::1"},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodPost, "/auth/login", nil)
			request.RemoteAddr = testCase.remote
			if testCase.forwarded != "" {
				request.Header.Set("X-Forwarded-For", testCase.forwarded)
			}
			if got := ClientIP(request, testCase.trust); got != testCase.want {
				t.Errorf("ClientIP = %q, want %q", got, testCase.want)
			}
		})
	}
}

// A per-key map is itself a memory-exhaustion vector, so the structure has to evict. The bound
// is the number of tracked keys, and it holds while three times that many distinct keys arrive.
func TestTheKeyMapIsBounded(t *testing.T) {
	const capacity = 512
	c := newClock()
	limiter := NewLimiter(Policy{Max: 100, Window: time.Minute}, capacity, c.now)

	for i := 0; i < capacity*3; i++ {
		limiter.Take(fmt.Sprintf("10.%d.%d.%d", i>>16&0xff, i>>8&0xff, i&0xff))
		if size := limiter.Size(); size > capacity {
			t.Fatalf("after %d distinct keys the map holds %d, above the %d bound", i+1, size, capacity)
		}
	}
	if limiter.Size() == 0 {
		t.Fatal("the map is empty; eviction must bound it, not empty it")
	}
}

// Eviction must not be the only thing keeping the map small: an entry whose window has ended is
// dead weight and goes without anyone having to be evicted for it.
func TestExpiredKeysAreReclaimed(t *testing.T) {
	c := newClock()
	limiter := NewLimiter(Policy{Max: 100, Window: time.Minute}, DefaultMaxKeys, c.now)
	for i := 0; i < 100; i++ {
		limiter.Take(fmt.Sprintf("10.0.0.%d", i))
	}
	if limiter.Size() != 100 {
		t.Fatalf("size %d, want 100 live keys", limiter.Size())
	}
	c.add(2 * time.Minute)
	limiter.Take("10.1.1.1")
	if size := limiter.Size(); size > 10 {
		t.Errorf("size %d after the window elapsed, want the expired keys reclaimed", size)
	}
}

func TestFullLimiterEvictsOneWindowWithTheEarliestExpiry(t *testing.T) {
	c := newClock()
	limiter := NewLimiter(Policy{Max: 1, Window: time.Minute}, 3, c.now)
	for _, key := range []string{"oldest", "next", "latest"} {
		limiter.Take(key)
		c.add(time.Second)
	}
	if limiter.Take("oldest").Allowed {
		t.Fatal("the oldest window lost its count before eviction")
	}
	if !limiter.Take("new").Allowed || limiter.Size() != 3 {
		t.Fatal("a fresh key should replace exactly one window at capacity")
	}
	for _, key := range []string{"next", "latest", "new"} {
		if decision := limiter.Take(key); decision.Allowed {
			t.Errorf("%q lost its existing window", key)
		}
	}
	if !limiter.Take("oldest").Allowed {
		t.Error("the oldest window should have been evicted")
	}
}

func TestExpiredWindowsAreReclaimedInBoundedBatches(t *testing.T) {
	c := newClock()
	const capacity = expiryLimit + 2
	limiter := NewLimiter(Policy{Max: 1, Window: time.Minute}, capacity, c.now)
	for i := range capacity {
		limiter.Take(strconv.Itoa(i))
	}
	c.add(time.Minute)
	// This key expires behind the first batch. Its own request still starts a fresh window.
	key := strconv.Itoa(capacity - 1)
	if !limiter.Take(key).Allowed || limiter.Size() != 2 {
		t.Fatal("the request should reset its own window and reclaim only the first batch")
	}
	if limiter.Take(key).Allowed || limiter.Size() != 1 {
		t.Fatal("the next request should reclaim the final expired window and keep the new count")
	}
}

func TestClockRollbackKeepsWindowsOrdered(t *testing.T) {
	c := newClock()
	limiter := NewLimiter(Policy{Max: 1, Window: time.Minute}, 3, c.now)
	limiter.Take("first")
	c.add(-time.Minute)
	limiter.Take("second")
	c.add(time.Minute)
	if decision := limiter.Take("second"); decision.Allowed || decision.RetryAfter != time.Minute {
		t.Fatalf("the second window should still have a minute left: %+v", decision)
	}
	c.add(time.Minute)
	limiter.Take("new")
	if size := limiter.Size(); size != 1 {
		t.Fatalf("kept %d windows after both earlier keys expired, want 1", size)
	}
}

func BenchmarkLimiterAtCapacity(b *testing.B) {
	for _, operation := range []string{"cached", "admit", "expire"} {
		b.Run(operation, func(b *testing.B) {
			c := newClock()
			limiter := NewLimiter(Policy{}, DefaultMaxKeys, c.now)
			keys := make([]string, 2*DefaultMaxKeys)
			for i := range keys {
				keys[i] = strconv.Itoa(i)
			}
			for i := range DefaultMaxKeys {
				limiter.Take(keys[i])
			}
			i := 0
			for b.Loop() {
				switch operation {
				case "cached":
					limiter.Take(keys[i%DefaultMaxKeys])
				case "admit":
					limiter.Take(keys[(i+DefaultMaxKeys)%len(keys)])
				case "expire":
					if i%DefaultMaxKeys == 0 {
						c.add(DefaultWindow)
					}
					limiter.Take(keys[i%DefaultMaxKeys])
				}
				i++
			}
		})
	}
}
