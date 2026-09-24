package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// dialRefused dials and expects the upgrade itself to be refused, returning its HTTP status.
func (h *harness) dialRefused(t *testing.T) *http.Response {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	socket, response, err := websocket.Dial(ctx, h.url, nil)
	if err == nil {
		_ = socket.CloseNow()
		t.Fatal("the upgrade was accepted; the connection cap should have refused it")
	}
	if response == nil {
		t.Fatalf("the dial failed without an HTTP response: %v", err)
	}
	return response
}

// TestOneAddressCannotHoldMoreUnauthenticatedSocketsThanTheCap is #747's acceptance case: an
// anonymous caller opens sockets and sends nothing. Past the cap, the upgrade is refused with 429
// before a socket exists; once a held socket goes away, its slot comes back.
func TestOneAddressCannotHoldMoreUnauthenticatedSocketsThanTheCap(t *testing.T) {
	h := newHarness(t, testFixture(), func(c *Config) {
		c.Sockets = SocketLimits{PendingPerClient: 3, PerClient: 10, Total: 100}
	})
	var held []*client
	for i := 0; i < 3; i++ {
		held = append(held, h.dial(t))
	}
	response := h.dialRefused(t)
	if response.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("the fourth anonymous socket was answered %d, want 429", response.StatusCode)
	}
	// The default 10s handshake plus the close allowance: the longest a pending slot is held.
	if got := response.Header.Get("Retry-After"); got != "17" {
		t.Errorf("Retry-After %q on a pending-bound refusal, want 17", got)
	}
	var body struct {
		StatusCode int    `json:"statusCode"`
		Message    string `json:"message"`
	}
	if err := json.NewDecoder(response.Body).Decode(&body); err != nil || body.StatusCode != 429 {
		t.Errorf("refusal body %+v (err %v), want the {statusCode,error,message} shape", body, err)
	}

	_ = held[0].socket.CloseNow()
	waitFor(t, 5*time.Second, "the closed socket's slot to be released", func() bool {
		pending, _, _ := h.relay.sockets.counts("127.0.0.1")
		return pending == 2
	})
	h.dial(t) // admitted again
}

// TestAuthenticatedSocketsLeaveThePendingCapButCountAgainstThePerAddressOne: authenticating moves a
// socket out of the anonymous bound, so a person's many machines behind one NAT are not throttled
// as if they were anonymous -- but every socket still counts against the per-address total.
func TestAuthenticatedSocketsLeaveThePendingCapButCountAgainstThePerAddressOne(t *testing.T) {
	h := newHarness(t, testFixture(), func(c *Config) {
		c.Sockets = SocketLimits{PendingPerClient: 1, PerClient: 3, Total: 100}
	})
	token := h.token(t, tokens.KindUser, testOwner)
	for i := 0; i < 3; i++ {
		c := h.dial(t) // one pending at a time: each is authenticated before the next is opened
		c.hello(token, "h")
	}
	pending, open, _ := h.relay.sockets.counts("127.0.0.1")
	if pending != 0 || open != 3 {
		t.Fatalf("counts pending=%d open=%d after three handshakes, want 0/3", pending, open)
	}
	if code := h.dialRefused(t).StatusCode; code != http.StatusTooManyRequests {
		t.Fatalf("a fourth socket from the address was answered %d, want 429 (per-address cap)", code)
	}
}

// TestTheNodeCeilingIsA503: the node-wide bound says nothing about the caller, so it is not a 429.
func TestTheNodeCeilingIsA503(t *testing.T) {
	h := newHarness(t, testFixture(), func(c *Config) {
		c.Sockets = SocketLimits{PendingPerClient: 1, PerClient: 1, Total: 1}
	})
	h.dial(t)
	if code := h.dialRefused(t).StatusCode; code != http.StatusServiceUnavailable {
		t.Fatalf("status %d at the node ceiling, want 503", code)
	}
}

// TestAHandshakeTimeoutReleasesTheSlot: the anonymous-hold case ends by the relay's own deadline,
// and the slot must come back with it or the cap would ratchet shut.
func TestAHandshakeTimeoutReleasesTheSlot(t *testing.T) {
	h := newHarness(t, testFixture(), func(c *Config) {
		c.HandshakeTimeout = 100 * time.Millisecond
		c.Sockets = SocketLimits{PendingPerClient: 1, PerClient: 1, Total: 10}
	})
	c := h.dial(t)
	if code := c.closeCode(5 * time.Second); code != CloseHandshakeTimeout {
		t.Fatalf("close %d, want %d", code, CloseHandshakeTimeout)
	}
	waitFor(t, 5*time.Second, "the timed-out socket's slot to be released", func() bool {
		_, _, total := h.relay.sockets.counts("127.0.0.1")
		return total == 0
	})
	h.dial(t)
}

// TestTheSocketLimiterAccounting pins the counter arithmetic the integration cases rely on,
// including the double-release and release-after-authenticate paths.
func TestTheSocketLimiterAccounting(t *testing.T) {
	limiter := newSocketLimiter(SocketLimits{PendingPerClient: 2, PerClient: 3, Total: 4}, nil)
	a1, _ := limiter.admit("a")
	a2, _ := limiter.admit("a")
	if _, refusal := limiter.admit("a"); refusal != refusedPendingPerClient {
		t.Fatalf("third pending from a: %v, want refusedPendingPerClient", refusal)
	}
	a1.authenticate()
	a1.authenticate() // idempotent
	a3, refusal := limiter.admit("a")
	if refusal != socketAdmitted {
		t.Fatalf("after one authenticated, a new pending socket was refused: %v", refusal)
	}
	if _, refusal := limiter.admit("a"); refusal != refusedPerClient {
		t.Fatalf("fourth socket from a: %v, want refusedPerClient", refusal)
	}
	b1, _ := limiter.admit("b")
	if _, refusal := limiter.admit("c"); refusal != refusedTotal {
		t.Fatalf("fifth socket on the node: %v, want refusedTotal", refusal)
	}
	for _, slot := range []*socketSlot{a1, a2, a3, b1, a1} { // a1 twice: release is idempotent
		slot.release()
	}
	a2.authenticate() // after release: must not resurrect a count
	if pending, open, total := limiter.counts("a"); pending != 0 || open != 0 || total != 0 {
		t.Fatalf("after releasing everything: pending=%d open=%d total=%d, want 0/0/0", pending, open, total)
	}
	if len(limiter.clients) != 0 {
		t.Fatalf("%d clients still tracked with no sockets; the map must shrink", len(limiter.clients))
	}
}

// TestAProgrammaticConfigNests: the library path clamps as LoadConfig does, so a Config that sets
// only a small per-client cap does not end up with a pending bound that can never bind.
func TestAProgrammaticConfigNests(t *testing.T) {
	got := SocketLimits{PerClient: 10}.WithDefaults()
	if got.PendingPerClient != 10 || got.PerClient != 10 || got.Total != DefaultMaxSockets {
		t.Fatalf("WithDefaults gave %+v", got)
	}
	got = SocketLimits{PendingPerClient: 50, PerClient: 500, Total: 20}.WithDefaults()
	if got.PendingPerClient != 20 || got.PerClient != 20 {
		t.Fatalf("explicit non-nesting values were not clamped to the tighter bound: %+v", got)
	}
}

// TestTheCapKeysOnTheClientTheRateLimiterSees: behind a trusted proxy, two clients arriving through
// one proxy address are two clients, and the key is the forwarded address. Without the trust
// posture threaded through, every socket would share the proxy's bucket.
func TestTheCapKeysOnTheClientTheRateLimiterSees(t *testing.T) {
	h := newHarness(t, testFixture(), func(c *Config) {
		c.RateLimit.Trust = 1
		c.Sockets = SocketLimits{PendingPerClient: 1, PerClient: 10, Total: 100}
	})
	dialFrom := func(forwarded string) (*websocket.Conn, *http.Response, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		socket, response, err := websocket.Dial(ctx, h.url, &websocket.DialOptions{
			HTTPHeader: http.Header{"X-Forwarded-For": []string{forwarded}},
		})
		if socket != nil {
			t.Cleanup(func() { _ = socket.CloseNow() })
		}
		return socket, response, err
	}
	if _, _, err := dialFrom("198.51.100.7"); err != nil {
		t.Fatalf("first client: %v", err)
	}
	if _, _, err := dialFrom("203.0.113.9"); err != nil {
		t.Fatalf("a second client behind the same proxy was refused: %v", err)
	}
	_, response, err := dialFrom("198.51.100.7")
	if err == nil || response == nil || response.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("a second pending socket from 198.51.100.7 was not refused with 429 (err %v)", err)
	}
	if pending, _, _ := h.relay.sockets.counts("198.51.100.7"); pending != 1 {
		t.Fatalf("pending=%d under the forwarded address, want 1", pending)
	}
	// IPv6 is keyed on the /64, as the rate limiter keys it: a second address in the same prefix
	// is the same client.
	if _, _, err := dialFrom("2001:db8:1:2::1"); err != nil {
		t.Fatalf("an IPv6 client: %v", err)
	}
	_, response, err = dialFrom("2001:db8:1:2::ffff")
	if err == nil || response == nil || response.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("a second address in the same /64 was not refused with 429 (err %v)", err)
	}
}

// TestAnAuthenticatedSocketGivesItsSlotBack end to end, through ServeHTTP: the unit test proves
// the arithmetic, this proves the release runs for a socket that made it past the handshake.
func TestAnAuthenticatedSocketGivesItsSlotBack(t *testing.T) {
	h := newHarness(t, testFixture(), func(c *Config) {
		c.Sockets = SocketLimits{PendingPerClient: 1, PerClient: 1, Total: 10}
	})
	c := h.dial(t)
	c.hello(h.token(t, tokens.KindUser, testOwner), "h")
	if code := h.dialRefused(t).StatusCode; code != http.StatusTooManyRequests {
		t.Fatalf("a second socket was answered %d, want 429", code)
	}
	_ = c.socket.Close(websocket.StatusNormalClosure, "bye")
	waitFor(t, 5*time.Second, "the authenticated socket's slot to be released", func() bool {
		_, _, total := h.relay.sockets.counts("127.0.0.1")
		return total == 0
	})
	h.dial(t)
}

// TestRefusalsAreLoggedSampled: a cap refusing honest users must be visible, once, with the bound
// and the client, and a flood of refusals must not become a flood of lines.
func TestRefusalsAreLoggedSampled(t *testing.T) {
	var logged bytes.Buffer
	limiter := newSocketLimiter(SocketLimits{PendingPerClient: 1, PerClient: 1, Total: 10},
		slog.New(slog.NewTextHandler(&logged, nil)))
	limiter.admit("a")
	for i := 0; i < 5; i++ {
		limiter.admit("a")
	}
	if got := strings.Count(logged.String(), "connection cap refused"); got != 1 {
		t.Fatalf("logged %d refusal lines for five refusals, want 1:\n%s", got, logged.String())
	}
	if !strings.Contains(logged.String(), "client=a") || !strings.Contains(logged.String(), "bound=per-client") {
		t.Fatalf("the refusal line does not name the client and the bound:\n%s", logged.String())
	}
}

// TestRetryAfterMatchesTheBound: a pending refusal quotes the longest a pending socket can hold its
// slot; the other two quote the long retry, because nothing about them frees on a deadline.
func TestRetryAfterMatchesTheBound(t *testing.T) {
	for refusal, want := range map[socketRefusal]string{
		refusedPendingPerClient: "17", // 10s handshake + 2s drain + 5s close handshake
		refusedPerClient:        "30",
		refusedTotal:            "30",
	} {
		recorder := httptest.NewRecorder()
		refuseSocket(recorder, refusal, HandshakeTimeout)
		if got := recorder.Header().Get("Retry-After"); got != want {
			t.Errorf("%v: Retry-After %q, want %q", refusal, got, want)
		}
	}
}
