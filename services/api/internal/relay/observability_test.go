package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/AlayaGear/gear-cadre/services/api/internal/observe"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// syncBuffer is a bytes.Buffer safe to read while the relay's goroutines are still logging into it.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

// String copies what has been written so far.
func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// jsonLogs decodes every JSON record in buf. A text handler would make this fail, which is the
// point: #749's contract is that a log line is machine-readable.
func jsonLogs(t *testing.T, buf *syncBuffer) []map[string]any {
	t.Helper()
	var lines []map[string]any
	for _, raw := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		if raw == "" {
			continue
		}
		var line map[string]any
		if err := json.Unmarshal([]byte(raw), &line); err != nil {
			t.Fatalf("log line is not JSON: %q", raw)
		}
		lines = append(lines, line)
	}
	return lines
}

func findLog(t *testing.T, buf *syncBuffer, msg string) map[string]any {
	t.Helper()
	for _, line := range jsonLogs(t, buf) {
		if line["msg"] == msg {
			return line
		}
	}
	t.Fatalf("no %q line in:\n%s", msg, buf.String())
	return nil
}

// waitForLog waits for a line to have been written, then returns it.
//
// The close line is written by the connection's own goroutine while it unwinds, and nothing an
// outside observer can see orders it before that goroutine reaches logClosed. `serve`'s teardown
// defer decrements the socket gauge one statement *before* it logs (server.go), so a test that
// waits on the gauge and then reads the log can be satisfied in the window before the line exists.
// The window is sub-microsecond, but `waitFor` polls every 50 ms: measured at 2 failures in 3000
// runs of TestConnectionLifecycleIsLoggedAndCounted, each with the line it was looking for sitting
// in the buffer it printed as evidence, and seen on main as "no `relay: connection closed` line".
//
// So for the close line the condition is the line itself. The other lifecycle lines do not need
// this: `opened` is written before the handshake, `authenticated` before `ready`, and the room
// verdict before its acknowledgement, so a test that has seen the wire event following one of them
// has already sequenced it. Only the close sites use this.
//
// The *wait* tolerates a buffer it cannot parse; the return does not. Once the line is there the
// whole buffer must decode, which is #749's machine-readable contract and what findLog checks.
func waitForLog(t *testing.T, buf *syncBuffer, msg string) map[string]any {
	t.Helper()
	var found map[string]any
	waitFor(t, 3*time.Second, "the "+msg+" line", func() bool {
		found = findLogIfPresent(buf, msg)
		return found != nil
	})
	jsonLogs(t, buf)
	return found
}

// findLogIfPresent is findLog without the failure: nil when the line has not been written yet. A
// record it cannot parse is skipped rather than fatal, because this runs inside a poll; the strict
// decode happens in waitForLog once the poll succeeds.
func findLogIfPresent(buf *syncBuffer, msg string) map[string]any {
	for _, raw := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		if raw == "" {
			continue
		}
		var line map[string]any
		if err := json.Unmarshal([]byte(raw), &line); err != nil {
			continue
		}
		if line["msg"] == msg {
			return line
		}
	}
	return nil
}

// observedHarness is newHarness served the way cmd/cadre-relay serves it: behind the observe
// middleware, which is what assigns the request id every lifecycle line joins on.
func observedHarness(t *testing.T, buf *syncBuffer) *harness {
	t.Helper()
	logger := observe.NewLogger(buf, "cadre-relay", slog.LevelInfo)
	h := newHarness(t, testFixture(), func(config *Config) { config.Logger = logger })
	server := httptest.NewServer(observe.NewMiddleware(logger).Wrap(h.relay.Handler(NewHealthReporter(HealthConfig{}), nil, nil)))
	t.Cleanup(server.Close)
	observed := *h
	observed.server = server
	observed.url = "ws" + strings.TrimPrefix(server.URL, "http") + Path
	return &observed
}

// TestConnectionLifecycleIsLoggedAndCounted is #749's acceptance for "why did my teammate not see
// my session": opened, authenticated, the room request and its verdict, and how the socket ended --
// each joined by the upgrade request's id, with no plain principal id anywhere.
func TestConnectionLifecycleIsLoggedAndCounted(t *testing.T) {
	var buf syncBuffer
	h := observedHarness(t, &buf)

	socketsBefore := currentSockets(t, h)
	closesBefore := map[string]float64{}
	for _, label := range []string{"peer_1000", "1000"} {
		closesBefore[label] = metricCloses.Value(label)
	}

	c := h.dial(t)
	c.hello(h.token(t, tokens.KindUser, testOwner), "h")
	if granted := c.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r"); !granted {
		t.Fatal("the owner was refused its own session")
	}
	c.close()
	// The wait is for the line, not for the gauge. The gauge reaches its final value one statement
	// *before* `serve` writes this line (server.go), so waiting on it here read the log early.
	closed := waitForLog(t, &buf, "relay: connection closed")
	// Safe to assert *after* the wait rather than as the wait: the teardown runs
	// `stage.Add(-1)` and only then `s.logClosed`, so a close line in the buffer means the gauge
	// has already been decremented.
	if after := currentSockets(t, h); after != socketsBefore {
		t.Fatalf("the socket gauge did not return to %+v, got %+v", socketsBefore, after)
	}

	opened := findLog(t, &buf, "relay: connection opened")
	authenticated := findLog(t, &buf, "relay: connection authenticated")
	room := findLog(t, &buf, "relay: room request")

	requestID, _ := opened["request_id"].(string)
	if requestID == "" {
		t.Fatalf("the opened line carries no request_id: %v", opened)
	}
	// Every line of one socket's life joins on the request id, which is also what the client's 101
	// carried -- this is the chain a tester's screenshot starts.
	for _, line := range []map[string]any{authenticated, room, closed} {
		if line["request_id"] != requestID {
			t.Errorf("line %v does not join to the socket's request id %q", line, requestID)
		}
	}
	if authenticated["principal_kind"] != string(tokens.KindUser) ||
		authenticated["principal"] != observe.HashID(testOwner) {
		t.Fatalf("authenticated line = %v", authenticated)
	}
	// A session join names the session only; the machine is resolved inside and is not on the line.
	if room["type"] != "session.join" || room["outcome"] != "granted" || room["session"] != testSession {
		t.Fatalf("room line = %v", room)
	}
	// The peer closed first; the relay's own 1000 afterwards is only the reply.
	if closed["close"] != "peer_1000" || closed["reason"] != "peer closed" {
		t.Fatalf("closed line = %v", closed)
	}
	// The hello is the handshake and is not counted; the room request is the one message after it.
	if closed["messages_in"] != float64(1) || closed["messages_out"] == float64(0) {
		t.Fatalf("traffic not counted on the closed line: %v", closed)
	}
	if metricCloses.Value("peer_1000") != closesBefore["peer_1000"]+1 {
		t.Fatalf("close counter did not move: %v", metricCloses.Value("peer_1000"))
	}
	// The privacy rule: the principal id is hashed, and a session id is in the clear (it is a cuid
	// the client already knows) -- but the user id is not.
	if strings.Contains(buf.String(), testOwner) {
		t.Fatalf("a plain principal id reached the log:\n%s", buf.String())
	}
}

// TestRefusedHandshakeIsLoggedAndCounted covers the other half: a peer that never authenticates
// still leaves one correlatable line, and `cadre_auth_failures_total` moves.
func TestRefusedHandshakeIsLoggedAndCounted(t *testing.T) {
	var buf syncBuffer
	h := observedHarness(t, &buf)
	usersBefore := observe.AuthFailures.Value("ws")

	c := h.dial(t)
	c.sendJSON("hello", "h", map[string]string{"token": "not-a-token"})
	if code := c.closeCode(2 * time.Second); code != CloseUnauthorized {
		t.Fatalf("close code %d, want %d", code, CloseUnauthorized)
	}
	line := findLog(t, &buf, "relay: handshake refused")
	if line["request_id"] == "" || line["connection"] == "" {
		t.Fatalf("refusal line = %v", line)
	}
	if observe.AuthFailures.Value("ws") != usersBefore+1 {
		t.Fatalf("auth failures %v, want %v", observe.AuthFailures.Value("ws"), usersBefore+1)
	}
}

// TestSocketGaugeTracksPrincipalKind keeps `/metrics` honest about how many sockets are open, by
// kind -- which is what a dashboard's first panel reads.
func TestSocketGaugeTracksPrincipalKind(t *testing.T) {
	h := newHarness(t, testFixture(), nil)
	if got := currentSockets(t, h); got.user != 0 || got.machine != 0 || got.pending != 0 {
		t.Fatalf("a fresh relay reports sockets %+v", got)
	}
	c := h.dial(t)
	c.hello(h.token(t, tokens.KindUser, testOwner), "h")
	waitFor(t, 3*time.Second, "the user socket to be counted", func() bool { return currentSockets(t, h).user == 1 })

	roomBefore := h.relay.RoomCount()
	c.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r")
	if after := h.relay.RoomCount(); after <= roomBefore {
		t.Fatalf("rooms %v -> %v after a join", roomBefore, after)
	}

	c.close()
	waitFor(t, 3*time.Second, "the user socket to be released", func() bool { return currentSockets(t, h).user == 0 })
}

func TestRoomRequestOutcomesAreCounted(t *testing.T) {
	h := newHarness(t, testFixture(), nil)
	grantedBefore := metricRoomRequests.Value("session.join", "granted")
	deniedBefore := metricRoomRequests.Value("session.join", "denied")

	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r")

	stranger := h.dial(t)
	stranger.hello(h.token(t, tokens.KindUser, testStranger), "h")
	stranger.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r")

	if got := metricRoomRequests.Value("session.join", "granted"); got != grantedBefore+1 {
		t.Fatalf("granted %v, want %v", got, grantedBefore+1)
	}
	if got := metricRoomRequests.Value("session.join", "denied"); got != deniedBefore+1 {
		t.Fatalf("denied %v, want %v", got, deniedBefore+1)
	}
}

func TestVisibilitySweepIsTimed(t *testing.T) {
	h := newHarness(t, testFixture(), nil)
	before := metricVisibilitySweep.Count()
	watcher, err := NewVisibilityWatcher(VisibilityConfig{Server: h.relay, Logger: testLogger()})
	if err != nil {
		t.Fatal(err)
	}
	watcher.Sweep(t.Context())
	if metricVisibilitySweep.Count() != before+1 {
		t.Fatalf("sweeps counted %v, want %v", metricVisibilitySweep.Count(), before+1)
	}
}

func TestTurnCredentialIssuanceIsCounted(t *testing.T) {
	before := metricTurnCredentials.Value()
	config := IceConfig{TurnURL: "turn:example.test:3478", TurnSecret: "s3cret"}
	_ = iceServersFor(config, "user-1", time.Now())
	// Deliberately no assertion on the earlier value: another test in this package may have issued
	// some. What matters is that this call moved the counter.
	if metricTurnCredentials.Value() <= before {
		t.Fatal("issuing a TURN credential did not move the counter")
	}
}

// sockets is a snapshot of the gauge. Plain integers: socketCounts holds atomics and must not be
// copied.
type sockets struct{ pending, user, machine int64 }

// currentSockets reads the gauge the way a scrape would.
func currentSockets(t *testing.T, h *harness) sockets {
	t.Helper()
	var counts sockets
	for _, sample := range h.relay.SocketSamples() {
		switch sample.Labels[0] {
		case "pending":
			counts.pending = int64(sample.Value)
		case "user":
			counts.user = int64(sample.Value)
		case "machine":
			counts.machine = int64(sample.Value)
		}
	}
	return counts
}

func testLogger() *slog.Logger { return slog.New(slog.DiscardHandler) }

// TestRelayReadyIs503WhileADependencyIsDown mirrors cadre-api's: Postgres or Redis down is 503,
// a stale sweep is not (it degrades /health but does not stop the relay forwarding).
func TestRelayReadyIs503WhileADependencyIsDown(t *testing.T) {
	up := func(context.Context) error { return nil }
	down := func(context.Context) error { return errors.New("connection refused") }
	cases := []struct {
		name   string
		config HealthConfig
		want   int
	}{
		{"fixture relay (nothing configured)", HealthConfig{}, http.StatusOK},
		{"all up", HealthConfig{Postgres: up, Redis: up}, http.StatusOK},
		{"postgres down", HealthConfig{Postgres: down, Redis: up}, http.StatusServiceUnavailable},
		{"redis down", HealthConfig{Postgres: up, Redis: down}, http.StatusServiceUnavailable},
		{"stale visibility sweep", HealthConfig{Postgres: up, Visibility: func() (VisibilityStatus, bool) {
			return VisibilityStatus{}, true
		}}, http.StatusOK},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tc.config.CacheTTL = time.Nanosecond
			server := httptest.NewServer(newHarness(t, testFixture(), nil).relay.Handler(NewHealthReporter(tc.config), nil, nil))
			defer server.Close()
			res, err := http.Get(server.URL + ReadyPath)
			if err != nil {
				t.Fatal(err)
			}
			_ = res.Body.Close()
			if res.StatusCode != tc.want {
				t.Fatalf("GET /ready = %d, want %d", res.StatusCode, tc.want)
			}
		})
	}
}

// TestSocketCapRefusalsAreCounted: the connection cap (sockets.go) refuses before any request id or
// principal exists, so its counter is the dashboard's only view of it besides a sampled warning.
func TestSocketCapRefusalsAreCounted(t *testing.T) {
	h := newHarness(t, testFixture(), func(c *Config) {
		c.Sockets = SocketLimits{PendingPerClient: 1, PerClient: 10, Total: 100}
	})
	before := metricSocketRefusals.Value("unauthenticated-per-client")
	h.dial(t)
	_ = h.dialRefused(t)
	if got := metricSocketRefusals.Value("unauthenticated-per-client"); got != before+1 {
		t.Fatalf("refusals %v, want %v", got, before+1)
	}
}

// TestARelayInitiatedCloseIsNotBlamedOnThePeer: when the relay closes first (here a revocation-style
// closeWith from another goroutine), the peer's echoed close frame must not turn the close line into
// "peer closed". Found by an independent review.
func TestARelayInitiatedCloseIsNotBlamedOnThePeer(t *testing.T) {
	var buf syncBuffer
	h := observedHarness(t, &buf)
	c := h.dial(t)
	c.hello(h.token(t, tokens.KindUser, testOwner), "h")
	waitFor(t, 3*time.Second, "the socket to be admitted", func() bool { return currentSockets(t, h).user == 1 })

	for _, conn := range h.relay.hub.membersIn("user:" + testOwner) {
		conn.closeWith(CloseInternalError, "relay going away")
	}
	c.closeCode(3 * time.Second)
	// The close line, not the gauge: same ordering as the lifecycle test above -- the teardown
	// decrements the gauge before it logs, so the line is the later of the two. Assert the gauge
	// separately afterwards, rather than as the wait, for the same reason.
	closed := waitForLog(t, &buf, "relay: connection closed")
	if left := currentSockets(t, h).user; left != 0 {
		t.Fatalf("the relay-initiated close left %d user socket(s) on the gauge", left)
	}
	if closed["close"] != "1011" || closed["reason"] != "relay going away" {
		t.Fatalf("a relay-initiated close was logged as %v", closed)
	}
}

func TestPeerCloseLabelsAreBounded(t *testing.T) {
	for code, want := range map[int]string{
		1000: "peer_1000", 1001: "peer_1001", CloseUnauthorized: "peer_4401",
		3000: "peer_other", 4999: "peer_other", 4123: "peer_other",
	} {
		if got := peerCloseLabel(code); got != want {
			t.Errorf("peerCloseLabel(%d) = %q, want %q", code, got, want)
		}
	}
}

// TestASlowConsumerAbortSaysSo: the runbook tells an operator to look for this reason, so it has to
// be the one recorded. A real socket pair, and an outbound queue with no room, which is exactly the
// state send() evicts on.
func TestASlowConsumerAbortSaysSo(t *testing.T) {
	accepted := make(chan *websocket.Conn, 1)
	// Not r.Context(): net/http stops cancelling it once the connection is hijacked, so the
	// handler would outlive the test.
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		socket, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		accepted <- socket
		<-release
	}))
	defer server.Close()
	peer, _, err := websocket.Dial(t.Context(), "ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer peer.CloseNow()

	conn := &Conn{ws: <-accepted, out: make(chan []byte), done: make(chan struct{}), writerDone: make(chan struct{})}
	conn.send([]byte("x"))
	if code, reason := conn.closeCause(); code != -1 || reason != "slow consumer: outbound queue full" {
		t.Fatalf("recorded (%d, %q)", code, reason)
	}
}

// TestAMachineThatHangsUpDuringTheProofIsAPeerClose: between challenge and proof, a daemon going
// away is a disconnect, not a failed proof, and must not be logged as one.
func TestAMachineThatHangsUpDuringTheProofIsAPeerClose(t *testing.T) {
	var buf syncBuffer
	h := observedHarness(t, &buf)
	c := h.helloAwaitingProof(t, h.token(t, tokens.KindMachine, testMachine), "h")
	_ = c.socket.Close(1001, "going away")

	closed := waitForLog(t, &buf, "relay: connection closed")
	if closed["close"] != "peer_1001" || closed["peer_code"] != float64(1001) {
		t.Fatalf("close line = %v", closed)
	}
	if strings.Contains(buf.String(), "did not prove possession") {
		t.Fatalf("a hang-up was logged as a refused proof:\n%s", buf.String())
	}
}

// TestAnOversizedMessageRecordsWhyTheSocketEnded: the library answers 1009 itself and the read
// fails with no close frame, so the relay's line must say "read error", not a clean 1000 with no
// reason.
func TestAnOversizedMessageRecordsWhyTheSocketEnded(t *testing.T) {
	var buf syncBuffer
	logger := observe.NewLogger(&buf, "cadre-relay", slog.LevelInfo)
	h := newHarness(t, testFixture(), func(config *Config) {
		config.Logger = logger
		config.MaxMessageBytes = 1024
	})
	c := h.dial(t)
	c.hello(h.token(t, tokens.KindUser, testOwner), "h")
	c.sendJSON("room", "big", map[string]string{"type": "session.join", "sessionId": strings.Repeat("x", 4096)})

	closed := waitForLog(t, &buf, "relay: connection closed")
	reason, _ := closed["reason"].(string)
	if !strings.HasPrefix(reason, "read error: ") {
		t.Fatalf("close line = %v", closed)
	}
}
