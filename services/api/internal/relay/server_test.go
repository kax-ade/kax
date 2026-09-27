package relay

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// The wire, end to end, driven by a Go client.
//
// This is the *weaker* of the two oracles this slice has, and it is worth saying which is
// which. A server and a client written in one sitting by one author agree by construction on
// everything the author misread; what breaks that circularity is
// `packages/relay/src/go-relay-conformance.test.ts`, which drives this same server with the
// `ws` clients the TypeScript relay's own parity suite uses. These tests are here for the
// cases that suite cannot reach cheaply -- close codes, the handshake timeout, the size
// ceiling -- and as the fast loop.

const (
	testIssuer   = "cadre-api-test"
	testUserAud  = "cadre-relay"
	testMachAud  = "cadre-relay-uplink"
	testMachine  = "m-1"
	testSession  = "s-1"
	testOwner    = "u-owner"
	testStranger = "u-stranger"
)

// testGrantee holds an observer share on testMachine and nothing else. It is who a targeted frame is
// addressed at: a machine may only target a user who can read it (routeauth.go), so the stranger --
// who can read nothing -- is the one user a targeting test must not use.
const testGrantee = "u-grantee"

func granteeFixture() Fixture {
	fixture := testFixture()
	fixture.Shares = []FixtureShare{{MachineID: testMachine, UserID: testGrantee, Role: ShareObserver}}
	return fixture
}

// testFixture is the shape every case below starts from: one machine owned by testOwner with
// one session on it, and a stranger who is in nothing.
func testFixture() Fixture {
	return Fixture{
		Machines: []FixtureMachine{{ID: testMachine, OwnerUserID: testOwner, Shared: true}},
		Sessions: []FixtureSession{{ID: testSession, MachineID: testMachine}},
	}
}

// The machine's enrolment key: the one `cnf.jkt` binds a machine token to and the one a `proof`
// signs the relay's nonce with (issue #153).
//
// **One key for every harness in this package**, derived from a fixed sentence rather than
// generated per harness, and that is load-bearing for twonode_test.go: a machine that connects to
// node A and then to node B is one machine with one key, so two harnesses that minted tokens
// bound to two different keys would make a legitimate failover look like an impostor.
var testMachineSeed = sha256.Sum256([]byte("relay server test machine enrolment key"))

// testMachineKeyPair returns the machine's key in the two spellings this file needs: the stored,
// padded-base64 public key (which is what a `proof` carries and what the thumbprint is computed
// from) and the private key that signs.
func testMachineKeyPair() (publicKey string, private ed25519.PrivateKey) {
	private = ed25519.NewKeyFromSeed(testMachineSeed[:])
	public, _ := private.Public().(ed25519.PublicKey)
	return tokens.MachineKeyEncoding.EncodeToString(public), private
}

type harness struct {
	server *httptest.Server
	// relay is the server under test, kept so the revocation tests can attach a watcher to the
	// same hub the connections are in.
	relay  *Server
	issuer *tokens.Issuer
	url    string
}

func newHarness(t *testing.T, fixture Fixture, configure func(*Config)) *harness {
	t.Helper()
	return newHarnessWithFloor(t, fixture, nil, configure)
}

// newHarnessWithFloor is newHarness with §4.3's revocation floor wired into the verifier. A nil
// floor is "nothing has ever been revoked", which is what every case outside revocation_test.go
// wants and what auth.NewVerifier defaults to.
func newHarnessWithFloor(t *testing.T, fixture Fixture, floor auth.EpochFloor, configure func(*Config)) *harness {
	t.Helper()
	seed := sha256.Sum256([]byte("relay server test seed"))
	signer, err := tokens.NewSignerFromSeed(seed[:])
	if err != nil {
		t.Fatalf("cannot build a signer: %v", err)
	}
	issuer, err := tokens.NewIssuer(signer, tokens.IssuerConfig{
		Issuer: testIssuer, UserAudience: testUserAud, MachineAudience: testMachAud,
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("cannot build an issuer: %v", err)
	}
	keys, err := auth.NewKeySet(signer.JWKS())
	if err != nil {
		t.Fatalf("cannot build a key set: %v", err)
	}
	verifier, err := auth.NewVerifier(auth.VerifierConfig{
		Keys: keys, Issuer: testIssuer, UserAudience: testUserAud, MachineAudience: testMachAud,
		Floor: floor,
	})
	if err != nil {
		t.Fatalf("cannot build a verifier: %v", err)
	}

	store := NewFixtureStore(fixture)
	config := Config{Store: store, Registry: store.Registry(), Verifier: verifier}
	if configure != nil {
		configure(&config)
	}
	relay, err := NewServer(config)
	if err != nil {
		t.Fatalf("cannot build a relay: %v", err)
	}
	// A health reporter with no probes: `postgres: "disabled"`, which is the truth about a fixture
	// relay and is what health_test.go asserts the mount with.
	server := httptest.NewServer(relay.Handler(NewHealthReporter(HealthConfig{}), nil, nil))
	t.Cleanup(server.Close)
	return &harness{
		server: server,
		relay:  relay,
		issuer: issuer,
		url:    "ws" + strings.TrimPrefix(server.URL, "http") + Path,
	}
}

func (h *harness) token(t *testing.T, kind tokens.Kind, id string) string {
	t.Helper()
	token, err := h.issuer.IssueAccessToken(tokens.Principal{
		Kind: kind, ID: id, KeyThumbprint: machineThumbprint(t, kind),
	})
	if err != nil {
		t.Fatalf("cannot issue a token: %v", err)
	}
	return token
}

// tokenAt mints a token carrying `aze`, which is what `cadre-api` stamps from the principal's
// row in `authorization_epoch` at mint time.
func (h *harness) tokenAt(t *testing.T, kind tokens.Kind, id string, aze int64) string {
	t.Helper()
	token, err := h.issuer.IssueAccessToken(tokens.Principal{
		Kind: kind, ID: id, Aze: &aze, KeyThumbprint: machineThumbprint(t, kind),
	})
	if err != nil {
		t.Fatalf("cannot issue a token at epoch %d: %v", aze, err)
	}
	return token
}

// machineThumbprint is #153's `cnf.jkt` for a machine principal and "" for a user, matching
// tokens.confirmationFor's kind-keyed rule. In one helper so that every mint in this package
// binds to the key `client.hello` signs with, rather than each call site remembering to.
func machineThumbprint(t *testing.T, kind tokens.Kind) string {
	t.Helper()
	if kind != tokens.KindMachine {
		return ""
	}
	publicKey, _ := testMachineKeyPair()
	jkt, err := tokens.KeyThumbprint(publicKey)
	if err != nil {
		t.Fatalf("cannot thumbprint the test machine key: %v", err)
	}
	return jkt
}

// client is the reference client of `docs/relay-ws-protocol.md`, in Go. Written from the
// document, not from the server's helpers, except for the envelope codec -- which is the
// artifact under test and so must be shared.
//
// # Why a pump goroutine rather than a Read with a deadline
//
// coder/websocket closes the connection when a Read's context expires -- reasonably, since a
// half-read message cannot be abandoned in place. That makes "read with a 300ms timeout and
// expect nothing" destroy the very connection the next assertion needs, which is exactly the
// shape of `expectNothing`. So one goroutine owns the reads and everything else selects on
// channels: a timeout then costs nothing.
//
// # Why registry traffic goes to a second channel
//
// Since the registry landed, a user socket receives `registry.user.online` the moment it is
// admitted and a `presence` event on every `session.join` -- unsolicited messages interleaved with
// the acks and frames these tests assert on. Routing them to their own channel keeps
// `expectNothing` meaning what it says: a test asserting that a frame was *not* forwarded still
// asserts silence on the forwarding channel rather than being weakened into "no frame among the
// noise". The registry cases below read `events` and assert on it just as strictly.
//
// # Why one client can turn the two channels back into one
//
// Two channels are the right default -- see above -- but they discard exactly one fact: the order
// `ready` and an unsolicited push arrived in. Issue #216's decision is an ordering claim about that
// pair, so a client that has already sorted them cannot state it. `dialInterleaved` keeps every
// envelope in `messages`, in arrival order, so a test can name the sequence the relay wrote. It is
// a one-way choice made at dial time; see dialInterleaved for why there is no way back.
type client struct {
	t      *testing.T
	socket *websocket.Conn
	// messages carries `ready`, `ack`, `frame`, `signal`, `revoked` -- the request/response and
	// forwarding traffic.
	messages chan Envelope
	// events carries the relay's unsolicited pushes: `registry`, `presence`, `viewer.left`,
	// `fenced`.
	events chan Envelope
	closed chan websocket.StatusCode
	// interleaved routes *everything* to `messages`, in arrival order. Set once before the pump
	// starts and never afterwards; atomic because the pump goroutine reads it.
	interleaved atomic.Bool
}

// pushedEventTypes are the envelope types the relay sends unbidden. `org`, `share` and
// `share.revoked` join the list with orgbus.go: they arrive from `cadre-api` by way of Redis and are
// as unsolicited as a registry event.
var pushedEventTypes = map[string]bool{
	"registry": true, "presence": true, "viewer.left": true, "fenced": true,
	"org": true, "share": true, "share.revoked": true,
}

func (h *harness) dial(t *testing.T) *client {
	t.Helper()
	return h.dialWith(t, false)
}

// dialInterleaved is dial with every envelope kept in one ordered stream, so a test can assert what
// the relay wrote *first*. The choice is made here and cannot be undone on a live connection -- see
// the note below the constructor.
func (h *harness) dialInterleaved(t *testing.T) *client {
	t.Helper()
	return h.dialWith(t, true)
}

func (h *harness) dialWith(t *testing.T, interleaved bool) *client {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	socket, _, err := websocket.Dial(ctx, h.url, nil)
	if err != nil {
		t.Fatalf("cannot dial the relay: %v", err)
	}
	t.Cleanup(func() { _ = socket.CloseNow() })
	c := &client{
		t: t, socket: socket,
		messages: make(chan Envelope, 32),
		events:   make(chan Envelope, 32),
		closed:   make(chan websocket.StatusCode, 1),
	}
	c.interleaved.Store(interleaved)
	go c.pump()
	return c
}

// There is deliberately no way back to the two channels on a live connection. A `split()` that
// flipped the flag mid-flight would race the pump: an unsolicited event the pump had already taken
// off the socket, but not yet routed, would land in `messages` after the flip and stand between the
// next assertion and the envelope it wants. So an interleaved client stays interleaved, and a case
// that needs the ordinary routing dials an ordinary client -- which is why the delivery case below
// does exactly that rather than asserting the `ready`-first ordering a second time.

func (c *client) pump() {
	for {
		messageType, raw, err := c.socket.Read(context.Background())
		if err != nil {
			c.closed <- websocket.CloseStatus(err)
			close(c.messages)
			close(c.events)
			return
		}
		if messageType != websocket.MessageText {
			continue
		}
		envelope, err := DecodeEnvelope(raw)
		if err != nil {
			continue
		}
		if pushedEventTypes[envelope.Type] && !c.interleaved.Load() {
			c.events <- envelope
			continue
		}
		c.messages <- envelope
	}
}

func (c *client) send(envelope Envelope) {
	c.t.Helper()
	encoded, err := EncodeEnvelope(envelope)
	if err != nil {
		c.t.Fatalf("cannot encode %+v: %v", envelope, err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := c.socket.Write(ctx, websocket.MessageText, encoded); err != nil {
		c.t.Fatalf("cannot send %+v: %v", envelope, err)
	}
}

// sendJSON sends one envelope. An empty `id` means *no* correlation id -- which is a different
// message from one carrying `""`, so the empty-id case below builds its envelope by hand.
func (c *client) sendJSON(envelopeType, id string, payload any) {
	c.t.Helper()
	data, err := json.Marshal(payload)
	if err != nil {
		c.t.Fatalf("cannot marshal %+v: %v", payload, err)
	}
	envelope := Envelope{Type: envelopeType, Data: data}
	if id != "" {
		envelope.ID = &id
	}
	c.send(envelope)
}

// next reads the next envelope, failing the test on a timeout or an early close.
func (c *client) next(timeout time.Duration) Envelope {
	c.t.Helper()
	select {
	case envelope, ok := <-c.messages:
		if !ok {
			// The close *code* rather than the bare fact, because the two ways this connection
			// can die want opposite fixes and read identically without it. `closeWith` sends a
			// coded close and means the relay refused something; `abort` sends nothing, is
			// reported as StatusAbnormalClosure, and means the outbound queue filled — the peer
			// was evicted for not reading, which on a *test* client usually means the test was
			// not draining rather than that the relay misbehaved.
			c.t.Fatalf("expected a message, the relay closed instead (close status %v)", c.closeStatus())
		}
		return envelope
	case <-time.After(timeout):
		c.t.Fatalf("expected a message, waited %s and got none", timeout)
		return Envelope{}
	}
}

// closeStatus reports the code the relay closed with, or -1 if the pump has not recorded one yet.
//
// Non-blocking on purpose: it is only ever called from a failure path, and a helper that could
// itself hang would turn a clear assertion failure into a suite timeout.
func (c *client) closeStatus() websocket.StatusCode {
	select {
	case status := <-c.closed:
		return status
	default:
		return -1
	}
}

// nextEvent reads the next relay-pushed event, failing the test on a timeout or an early close.
func (c *client) nextEvent(timeout time.Duration) Envelope {
	c.t.Helper()
	select {
	case envelope, ok := <-c.events:
		if !ok {
			c.t.Fatalf("expected an event, the relay closed instead")
		}
		return envelope
	case <-time.After(timeout):
		c.t.Fatalf("expected an event, waited %s and got none", timeout)
		return Envelope{}
	}
}

// expectEvent reads the next pushed event and asserts its type, so a test names the whole sequence
// it expects rather than fishing for the one it cares about.
func (c *client) expectEvent(timeout time.Duration, wantType string) Envelope {
	c.t.Helper()
	envelope := c.nextEvent(timeout)
	if envelope.Type != wantType {
		c.t.Fatalf("expected a %q event, got %+v", wantType, envelope)
	}
	return envelope
}

// expectNoEvent asserts that nothing was pushed for a moment.
func (c *client) expectNoEvent(window time.Duration) {
	c.t.Helper()
	select {
	case envelope, ok := <-c.events:
		if !ok {
			c.t.Fatalf("expected no event, the relay closed instead")
		}
		c.t.Fatalf("expected no event, got %+v", envelope)
	case <-time.After(window):
	}
}

// expectNothing asserts silence for a moment. The relay's drops are silent by design, so the
// only way to assert one is to wait and find nothing.
func (c *client) expectNothing(window time.Duration) {
	c.t.Helper()
	select {
	case envelope, ok := <-c.messages:
		if !ok {
			c.t.Fatalf("expected silence, the relay closed instead")
		}
		c.t.Fatalf("expected nothing, got %+v", envelope)
	case <-time.After(window):
	}
}

// closeCode waits for the relay to close and reports the code.
func (c *client) closeCode(timeout time.Duration) websocket.StatusCode {
	c.t.Helper()
	select {
	case code := <-c.closed:
		return code
	case <-time.After(timeout):
		c.t.Fatalf("the relay did not close within %s", timeout)
		return 0
	}
}

// hello performs the handshake and returns the principal from `ready`.
//
// It answers a `challenge` transparently, with the one machine key every token in this package is
// bound to (#153). Transparent because a machine handshake is a *precondition* of nearly every
// case in this file rather than the thing under test: the proof's own rules -- a wrong key, a
// replayed signature, a missing proof -- are asserted in pop_test.go, which drives the exchange by
// hand.
func (c *client) hello(token, id string) (kind, principalID string) {
	c.t.Helper()
	c.sendJSON("hello", id, map[string]string{"token": token})
	envelope := c.next(5 * time.Second)
	if envelope.Type == "challenge" {
		c.answerChallenge(envelope, subjectOf(c.t, token), id)
		envelope = c.next(5 * time.Second)
	}
	if envelope.Type != "ready" {
		c.t.Fatalf("expected ready, got %+v", envelope)
	}
	if envelope.ID == nil || *envelope.ID != id {
		c.t.Fatalf("ready echoed id %v, want %q", envelope.ID, id)
	}
	var payload struct {
		Principal struct {
			Kind string `json:"kind"`
			ID   string `json:"id"`
		} `json:"principal"`
	}
	if err := json.Unmarshal(envelope.Data, &payload); err != nil {
		c.t.Fatalf("cannot read the ready payload %s: %v", envelope.Data, err)
	}
	return payload.Principal.Kind, payload.Principal.ID
}

// answerChallenge signs the relay's nonce and sends the `proof` (§3, #153).
//
// The transcript is rebuilt here from the machine id and the nonce rather than taken from the
// relay, which is what a daemon does: it knows its own machine id, so nothing it signs is chosen
// by the peer beyond the random nonce.
func (c *client) answerChallenge(envelope Envelope, machineID, id string) {
	c.t.Helper()
	if envelope.ID == nil || *envelope.ID != id {
		c.t.Fatalf("challenge echoed id %v, want %q", envelope.ID, id)
	}
	var payload popChallenge
	if err := json.Unmarshal(envelope.Data, &payload); err != nil {
		c.t.Fatalf("cannot read the challenge payload %s: %v", envelope.Data, err)
	}
	publicKey, private := testMachineKeyPair()
	c.sendJSON("proof", id, map[string]string{
		"publicKey": publicKey,
		"signature": tokens.MachineKeyEncoding.EncodeToString(
			ed25519.Sign(private, popTranscript(machineID, payload.Nonce)),
		),
	})
}

// subjectOf reads a token's `sub` without verifying it -- the one thing a client legitimately
// knows about its own credential, and how the reference client here learns the machine id it must
// bind its proof to. A real daemon is configured with its machine id and needs no such helper.
func subjectOf(t *testing.T, token string) string {
	t.Helper()
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		t.Fatalf("a compact JWS has three segments, this has %d", len(parts))
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		t.Fatalf("the token payload is not base64url: %v", err)
	}
	var claims struct {
		Sub string `json:"sub"`
	}
	if err := json.Unmarshal(raw, &claims); err != nil {
		t.Fatalf("the token payload is not JSON: %v", err)
	}
	return claims.Sub
}

// room sends a correlated room request and returns the ack's verdict.
func (c *client) room(request any, id string) bool {
	c.t.Helper()
	c.sendJSON("room", id, request)

	// Wait for *this* ack, stepping over anything else that arrives first.
	//
	// Acks are correlated by id in the protocol precisely because they can interleave: a
	// `session.join` puts the connection in a room, and a frame already in flight to that room
	// may reach it before the server has written the ack. Reading exactly one envelope and
	// demanding it be the ack encodes an ordering the wire does not promise.
	//
	// Found by running the suite under `-race`, which slowed the fan-out enough to widen the
	// window: a watcher joining after a flood of session frames was handed a frame it was
	// entitled to, and the helper called that a failure. The server was right; the helper was
	// not. Bounded by one deadline across the whole wait, not one per message, so a peer that
	// never acks still fails rather than looping.
	deadline := time.Now().Add(5 * time.Second)
	var envelope Envelope
	for {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			c.t.Fatalf("no ack %q arrived within the deadline; last envelope was %+v", id, envelope)
		}
		envelope = c.next(remaining)
		if envelope.Type == "ack" && envelope.ID != nil && *envelope.ID == id {
			break
		}
		if envelope.Type == "ack" {
			c.t.Fatalf("expected ack %q, got a different ack %+v", id, envelope)
		}
	}
	var payload struct {
		OK bool `json:"ok"`
	}
	if err := json.Unmarshal(envelope.Data, &payload); err != nil {
		c.t.Fatalf("cannot read the ack payload %s: %v", envelope.Data, err)
	}
	return payload.OK
}

// awaitAttached blocks until this connection is in the rooms its own handshake entitles it to.
//
// **Belt-and-braces since issue #216.** `hello` returning now *is* that fact: Server.serve joins the
// principal room and runs attach before it writes `ready`, so a peer that has read `ready` is in
// every room its admission entitles it to, and a targeted frame another connection addresses at it
// the instant afterwards is delivered. TestAFrameTargetedAtAUserThatHasJustBecomeReadyIsDelivered
// asserts exactly that, with no barrier and no sleep, and
// TestReadyIsNotWrittenUntilAttachHasReturned is the deterministic falsifier of the ordering.
//
// This is kept anyway, and the callers below keep using it, for two reasons. It is a *second*
// oracle: a case whose subject is a key grant or machine presence should fail in its own assertion
// rather than in the admission ordering, and a barrier that is now a no-op costs one round trip.
// And it documents the window's history -- before #216 this socket really was admitted and in no
// room at all, which is what made issue #109's first failure ("expected a message, waited 5s and
// got none") reproduce 5/5 with a 200ms sleep injected before the join.
//
// The probe is a `session.leave` for a session nobody joined: acked `true` unconditionally,
// touching no store and changing nothing, and -- crucially -- dispatched from the read loop, which
// is reached only after attach has returned. Its ack is therefore proof, per connection and without
// the test having to know which rooms to expect. A user principal only: §5 answers a machine's
// `room` request `false` by design, so a machine's attachment has to be waited for some other way.
func (c *client) awaitAttached(id string) {
	c.t.Helper()
	if !c.room(map[string]string{"type": "session.leave", "sessionId": "probe-attach"}, id) {
		c.t.Fatalf("the attach probe %q was refused", id)
	}
}

// uplinkBarrier is a correlated round trip on a machine connection, and it establishes two facts
// this file needs: that attach has returned -- so the relay counts this uplink -- and that
// everything this connection sent earlier has already been dispatched.
//
// A machine's attachment cannot be probed with a `session.leave`, because §5 answers a machine's
// `room` request `false` on purpose. What still makes it a barrier is where the answer comes from:
// ackIfCorrelated is reached through dispatch, and the read loop reaches dispatch only after attach
// has run and strictly in the order this connection's messages arrived. The request body is never
// inspected on that path, which is why it names nothing real.
//
// **The verdict is deliberately ignored.** The contract here is sequencing, not authorization: what
// proves the point is that a correlated ack came back through dispatch, not what the ack said. It is
// `false` today by design, and asserting that would hard-code §5's answer as a precondition of
// tests about key grants and machine presence -- so a relay that legitimately admitted a machine to
// a room would fail them here, before they reached the behaviour they exist to check. Whoever
// changes §5 should be failing the case that tests §5. See TestAMachinePrincipalsRoomRequestIsDenied,
// which is that case.
func (c *client) uplinkBarrier(id string) {
	c.t.Helper()
	_ = c.room(map[string]string{"type": "machine.join", "machineId": "probe-attach"}, id)
}

func sessionFrame(ciphertext string) map[string]any {
	return map[string]any{
		"type": "relay.frame", "scope": "session", "machineId": testMachine,
		"sessionId": testSession, "nonce": "n", "ciphertext": ciphertext,
	}
}

// --- handshake -------------------------------------------------------------------------

func TestHandshakeAcceptsAMintedToken(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)

	user := h.dial(t)
	kind, id := user.hello(h.token(t, tokens.KindUser, testOwner), "h1")
	if kind != "user" || id != testOwner {
		t.Errorf("ready principal = %q/%q, want user/%s", kind, id, testOwner)
	}

	machine := h.dial(t)
	kind, id = machine.hello(h.token(t, tokens.KindMachine, testMachine), "h2")
	if kind != "machine" || id != testMachine {
		t.Errorf("ready principal = %q/%q, want machine/%s", kind, id, testMachine)
	}
}

func TestHandshakeRefusalsAllCloseWithOneVerdict(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)
	valid := h.token(t, tokens.KindUser, testOwner)

	cases := []struct {
		name  string
		token string
	}{
		{name: "garbage", token: "garbage"},
		// The signature is the last segment; replacing its tail keeps the shape and breaks
		// the signature, which is the tampering the parity suite uses.
		{name: "tampered", token: valid[:len(valid)-4] + "zzzz"},
		{name: "empty", token: ""},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			t.Parallel()
			c := h.dial(t)
			c.sendJSON("hello", "h", map[string]string{"token": testCase.token})
			if code := c.closeCode(5 * time.Second); code != CloseUnauthorized {
				t.Errorf("close code = %d, want %d", code, CloseUnauthorized)
			}
		})
	}
}

func TestFirstMessageMustBeAWellFormedHello(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)
	for _, name := range []string{"room", "frame", "not-a-type"} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			c := h.dial(t)
			c.send(Envelope{Type: name})
			if code := c.closeCode(5 * time.Second); code != CloseProtocol {
				t.Errorf("close code = %d, want %d", code, CloseProtocol)
			}
		})
	}
}

func TestBinaryMessagesAreRefused(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)

	t.Run("before the handshake", func(t *testing.T) {
		t.Parallel()
		c := h.dial(t)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := c.socket.Write(ctx, websocket.MessageBinary, []byte{0x01}); err != nil {
			t.Fatalf("cannot write: %v", err)
		}
		if code := c.closeCode(5 * time.Second); code != CloseProtocol {
			t.Errorf("close code = %d, want %d", code, CloseProtocol)
		}
	})

	t.Run("after the handshake", func(t *testing.T) {
		t.Parallel()
		c := h.dial(t)
		c.hello(h.token(t, tokens.KindUser, testOwner), "h")
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := c.socket.Write(ctx, websocket.MessageBinary, []byte{0x01}); err != nil {
			t.Fatalf("cannot write: %v", err)
		}
		if code := c.closeCode(5 * time.Second); code != CloseProtocol {
			t.Errorf("close code = %d, want %d", code, CloseProtocol)
		}
	})
}

func TestASilentConnectionIsClosedWithTheHandshakeTimeout(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), func(c *Config) { c.HandshakeTimeout = 100 * time.Millisecond })
	c := h.dial(t)
	if code := c.closeCode(5 * time.Second); code != CloseHandshakeTimeout {
		t.Errorf("close code = %d, want %d", code, CloseHandshakeTimeout)
	}
}

// §6: the ceiling is enforced by the WebSocket layer, which answers 1009 -- not by a protocol
// close code the relay chooses.
func TestAnOversizedMessageClosesWith1009(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), func(c *Config) { c.MaxMessageBytes = 512 })
	c := h.dial(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := c.socket.Write(ctx, websocket.MessageText, []byte(`{"type":"`+strings.Repeat("x", 600)+`"}`)); err != nil {
		t.Fatalf("cannot write: %v", err)
	}
	if code := c.closeCode(5 * time.Second); code != websocket.StatusMessageTooBig {
		t.Errorf("close code = %d, want %d", code, websocket.StatusMessageTooBig)
	}
}

// §2: after the handshake, a malformed envelope and an unknown type are *ignored*, never
// refused. A second hello is ignored too -- identity is fixed at the handshake.
func TestMalformedAndUnknownMessagesAreIgnoredAfterTheHandshake(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)
	c := h.dial(t)
	c.hello(h.token(t, tokens.KindUser, testOwner), "h")

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, raw := range []string{`not json`, `[1,2]`, `{"no":"type"}`, `{"type":"from-the-future"}`} {
		if err := c.socket.Write(ctx, websocket.MessageText, []byte(raw)); err != nil {
			t.Fatalf("cannot write %s: %v", raw, err)
		}
	}
	c.sendJSON("hello", "h2", map[string]string{"token": h.token(t, tokens.KindUser, testStranger)})

	// Still live, and still the principal it authenticated as.
	if !c.room(map[string]string{"type": "machine.join", "machineId": testMachine}, "r1") {
		t.Errorf("the connection stopped working, or its identity changed")
	}
}

// --- rooms -----------------------------------------------------------------------------

func TestRoomJoinAuthorization(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)

	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	if !owner.room(map[string]string{"type": "machine.join", "machineId": testMachine}, "r1") {
		t.Errorf("the owner was denied machine.join")
	}
	if !owner.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r2") {
		t.Errorf("the owner was denied session.join")
	}
	if owner.room(map[string]string{"type": "session.join", "sessionId": "nope"}, "r3") {
		t.Errorf("a session that does not exist was admitted")
	}
	if owner.room(map[string]string{"type": "bogus"}, "r4") {
		t.Errorf("an unrecognised room request was admitted; it must fail closed")
	}
	if !owner.room(map[string]string{"type": "session.leave", "sessionId": testSession}, "r5") {
		t.Errorf("session.leave was denied; it always succeeds")
	}

	stranger := h.dial(t)
	stranger.hello(h.token(t, tokens.KindUser, testStranger), "h")
	if stranger.room(map[string]string{"type": "machine.join", "machineId": testMachine}, "r1") {
		t.Errorf("a stranger was admitted to machine.join")
	}
	if stranger.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r2") {
		t.Errorf("a stranger was admitted to session.join")
	}
	// The uniform deny: a machine that does not exist reads exactly like one you may not see.
	if stranger.room(map[string]string{"type": "machine.join", "machineId": "no-such-machine"}, "r3") {
		t.Errorf("a machine that does not exist was admitted")
	}
}

// §5: a request with no correlation id is processed and not answered.
func TestARoomRequestWithoutACorrelationIDIsNotAnswered(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")

	owner.sendJSON("room", "", map[string]string{"type": "session.join", "sessionId": testSession})
	// The *next* thing on the wire is the ack for a correlated request, proving both that the
	// uncorrelated one produced nothing and that it was nevertheless processed -- the machine's
	// frame below only arrives if the join took effect.
	if !owner.room(map[string]string{"type": "machine.join", "machineId": testMachine}, "r1") {
		t.Fatalf("the correlated request was denied")
	}

	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	machine.sendJSON("frame", "", sessionFrame("ct"))
	if envelope := owner.next(5 * time.Second); envelope.Type != "frame" {
		t.Fatalf("expected the session frame the uncorrelated join entitles us to, got %+v", envelope)
	}
}

// §5's one deliberate divergence from socket.io.
func TestAMachinePrincipalsRoomRequestIsDenied(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	if machine.room(map[string]string{"type": "machine.join", "machineId": testMachine}, "r1") {
		t.Errorf("a machine principal was admitted to a room")
	}
}

// --- forwarding ------------------------------------------------------------------------

func TestAClientFrameReachesTheUplinkOnlyFromInsideTheRoom(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")

	owner.sendJSON("frame", "", sessionFrame("too-early"))
	machine.expectNothing(300 * time.Millisecond)

	if !owner.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1") {
		t.Fatalf("the owner was denied session.join")
	}
	frame := sessionFrame("ct")
	// Both fields are supplied by the client and neither may survive: the relay overwrites the
	// sender with the identity it authenticated, and strips the daemon-only target.
	frame["senderUserId"] = "u-someone-else"
	frame["targetUserId"] = "u-also-not"
	owner.sendJSON("frame", "", frame)

	envelope := machine.next(5 * time.Second)
	if envelope.Type != "frame" {
		t.Fatalf("expected a frame, got %+v", envelope)
	}
	var delivered RelayFrame
	if err := json.Unmarshal(envelope.Data, &delivered); err != nil {
		t.Fatalf("cannot read the frame %s: %v", envelope.Data, err)
	}
	if delivered.Ciphertext != "ct" {
		t.Errorf("ciphertext = %q, want %q", delivered.Ciphertext, "ct")
	}
	if delivered.SenderUserID == nil || *delivered.SenderUserID != testOwner {
		t.Errorf("senderUserId = %v, want the relay-verified %q", delivered.SenderUserID, testOwner)
	}
	if delivered.TargetUserID != nil {
		t.Errorf("targetUserId = %v, want it stripped", *delivered.TargetUserID)
	}
}

func TestAMachineFrameReachesTheRoomAndNobodyElse(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1")
	stranger := h.dial(t)
	stranger.hello(h.token(t, tokens.KindUser, testStranger), "h")

	machine.sendJSON("frame", "", sessionFrame("ct"))
	envelope := owner.next(5 * time.Second)
	if envelope.Type != "frame" {
		t.Fatalf("expected a frame, got %+v", envelope)
	}
	stranger.expectNothing(300 * time.Millisecond)
}

func TestAMachineFrameClaimingAnotherMachineIsDropped(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.room(map[string]string{"type": "machine.join", "machineId": testMachine}, "r1")

	machine.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "machine", "machineId": "someone-else",
		"nonce": "n", "ciphertext": "ct",
	})
	owner.expectNothing(300 * time.Millisecond)
}

func TestAMachineFrameWithATargetReachesThatUserAlone(t *testing.T) {
	t.Parallel()
	h := newHarness(t, granteeFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1")
	grantee := h.dial(t)
	grantee.hello(h.token(t, tokens.KindUser, testGrantee), "h")
	// Belt-and-braces since issue #216: `user:<id>` is now joined *before* `ready`, so `hello`
	// returning already establishes the membership this delivery needs -- which is what
	// TestAFrameTargetedAtAUserThatHasJustBecomeReadyIsDelivered asserts without any barrier. Kept
	// here so a failure of *this* case is about targeting rather than about admission ordering.
	grantee.awaitAttached("attach-grantee")

	// Addressed at the grantee, who is in no *explicit* room: `user:<id>` is joined at the
	// handshake, so a targeted frame reaches them without any join of their own.
	frame := sessionFrame("targeted")
	frame["targetUserId"] = testGrantee
	machine.sendJSON("frame", "", frame)

	// The bound that remains is a hang detector, not the thing being waited for: the membership
	// this delivery needs was established above as a condition, so a failure here is a relay that
	// did not forward rather than a test that got there first.
	if envelope := grantee.next(5 * time.Second); envelope.Type != "frame" {
		t.Fatalf("the addressed user did not receive the frame, got %+v", envelope)
	}
	owner.expectNothing(300 * time.Millisecond)
}

func TestAMalformedFrameIsDroppedWithoutDisturbingTheConnection(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1")

	for _, payload := range []map[string]any{
		{"not": "a frame"},
		// A session-scoped frame with no session id: the schema's refinement. Without it this
		// would route to the room named `session:`, which every such frame shares.
		{"type": "relay.frame", "scope": "session", "machineId": testMachine, "nonce": "n", "ciphertext": "c"},
		{"type": "relay.frame", "scope": "elsewhere", "machineId": testMachine, "nonce": "n", "ciphertext": "c"},
		{"type": "relay.frame", "scope": "session", "machineId": testMachine, "sessionId": testSession, "nonce": "", "ciphertext": "c"},
	} {
		owner.sendJSON("frame", "", payload)
	}
	machine.expectNothing(300 * time.Millisecond)

	owner.sendJSON("frame", "", sessionFrame("still-works"))
	if envelope := machine.next(5 * time.Second); envelope.Type != "frame" {
		t.Fatalf("the connection stopped forwarding after a malformed frame, got %+v", envelope)
	}
}

func TestSignalsAreForwardedInBothDirections(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	stranger := h.dial(t)
	stranger.hello(h.token(t, tokens.KindUser, testStranger), "h")

	offer := map[string]any{
		"type": "relay.signal", "machineId": testMachine, "peerId": "p-1",
		"body": map[string]any{"kind": "offer", "sdp": "v=0"},
	}
	owner.sendJSON("signal", "", offer)
	machine.expectNothing(300 * time.Millisecond) // not in the machine room yet

	owner.room(map[string]string{"type": "machine.join", "machineId": testMachine}, "r1")
	owner.sendJSON("signal", "", offer)
	envelope := machine.next(5 * time.Second)
	if envelope.Type != "signal" {
		t.Fatalf("expected a signal, got %+v", envelope)
	}
	var delivered SignalMessage
	if err := json.Unmarshal(envelope.Data, &delivered); err != nil {
		t.Fatalf("cannot read the signal %s: %v", envelope.Data, err)
	}
	if delivered.SenderUserID == nil || *delivered.SenderUserID != testOwner {
		t.Errorf("senderUserId = %v, want %q", delivered.SenderUserID, testOwner)
	}

	// The answer comes back addressed, and reaches nobody else.
	machine.sendJSON("signal", "", map[string]any{
		"type": "relay.signal", "machineId": testMachine, "peerId": "p-1", "targetUserId": testOwner,
		"body": map[string]any{"kind": "answer", "sdp": "v=0"},
	})
	if envelope := owner.next(5 * time.Second); envelope.Type != "signal" {
		t.Fatalf("the offerer did not get the answer, got %+v", envelope)
	}
	stranger.expectNothing(300 * time.Millisecond)

	// A machine signal with no target is dropped: machine signaling always replies to a
	// specific offerer, and a broadcast would hand one peer's SDP to another.
	machine.sendJSON("signal", "", map[string]any{
		"type": "relay.signal", "machineId": testMachine, "peerId": "p-1",
		"body": map[string]any{"kind": "answer", "sdp": "v=0"},
	})
	owner.expectNothing(300 * time.Millisecond)
}

// An `uplink` message this relay cannot parse is dropped, and dropping it must not disturb the
// connection -- the machine is still a working forwarding peer.
//
// The parseable ones are the subject of registry_test.go. What this pins is the *failure* path,
// which is the one a client can provoke: an uplink message that fails its schema must not take the
// socket down, because a daemon one version ahead of the relay would otherwise be unable to connect
// at all.
func TestAnUnparseableUplinkMessageDoesNotBreakTheConnection(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.expectEvent(time.Second, "registry") // registry.user.online, for itself
	owner.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1")
	owner.expectEvent(time.Second, "presence") // the join registered a viewer

	machine.sendJSON("uplink", "", map[string]any{"type": "uplink.from.a.newer.relay"})
	machine.sendJSON("uplink", "", map[string]any{"type": "uplink.session.upsert", "session": "not an object"})
	owner.expectNothing(300 * time.Millisecond)
	owner.expectNoEvent(100 * time.Millisecond)

	machine.sendJSON("frame", "", sessionFrame("after-uplink"))
	if envelope := owner.next(5 * time.Second); envelope.Type != "frame" {
		t.Fatalf("the uplink stopped forwarding after an uplink message, got %+v", envelope)
	}
}

// Leaving a session stops its frames, which is the observable half of `session.leave`.
func TestLeavingASessionStopsItsFrames(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1")
	owner.room(map[string]string{"type": "session.leave", "sessionId": testSession}, "r2")

	machine.sendJSON("frame", "", sessionFrame("after-leave"))
	owner.expectNothing(300 * time.Millisecond)
}

// A disconnect must empty the rooms it held, or a machine's frame is fanned out to a set that
// grows for the life of the process.
func TestADisconnectLeavesNoRoomMembership(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)
	fixtureStore := NewFixtureStore(testFixture())
	relay, err := NewServer(Config{Store: fixtureStore, Registry: fixtureStore.Registry(), Verifier: alwaysUser{}})
	if err != nil {
		t.Fatalf("cannot build a relay: %v", err)
	}
	// A health reporter with no probes: `postgres: "disabled"`, which is the truth about a fixture
	// relay and is what health_test.go asserts the mount with.
	server := httptest.NewServer(relay.Handler(NewHealthReporter(HealthConfig{}), nil, nil))
	defer server.Close()

	direct := &harness{server: server, issuer: h.issuer, url: "ws" + strings.TrimPrefix(server.URL, "http") + Path}
	c := direct.dial(t)
	c.hello("any", "h")
	c.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1")
	if got := relay.hub.membersOf("session:" + testSession); got != 1 {
		t.Fatalf("session room holds %d connections, want 1", got)
	}
	_ = c.socket.Close(websocket.StatusNormalClosure, "")

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if relay.hub.membersOf("session:"+testSession) == 0 && relay.hub.membersOf("user:"+testOwner) == 0 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("rooms still hold the closed connection: session=%d user=%d",
		relay.hub.membersOf("session:"+testSession), relay.hub.membersOf("user:"+testOwner))
}

// alwaysUser is the seam that lets the room-membership test above avoid minting a token: the
// verifier is an interface precisely so a test can inject a clock or a fixed principal.
type alwaysUser struct{}

func (alwaysUser) Verify(context.Context, string) (auth.Principal, error) {
	return auth.Principal{Kind: tokens.KindUser, ID: testOwner}, nil
}

// --- regressions from the independent review of the first slice ---------------------------

// An id that is present and empty is an id. The other implementation admits `""` and answers a
// `room` carrying it, so a client correlating on it waits forever against a relay that reads it
// as absent.
func TestAnEmptyCorrelationIDIsStillAcked(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")

	data, err := json.Marshal(map[string]string{"type": "machine.join", "machineId": testMachine})
	if err != nil {
		t.Fatalf("cannot marshal: %v", err)
	}
	owner.send(Envelope{Type: "room", ID: pointer(""), Data: data})

	envelope := owner.next(5 * time.Second)
	if envelope.Type != "ack" || envelope.ID == nil || *envelope.ID != "" {
		t.Fatalf("expected an ack correlated on the empty id, got %+v", envelope)
	}
}

// The delivery bug: `targetUserId:null` decoded to "no target" and broadcast the frame to the
// scope room. The TypeScript relay drops the payload outright, so nobody receives it.
func TestAMachineFrameWithANullTargetIsDroppedRatherThanBroadcast(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1")

	machine.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "session", "machineId": testMachine,
		"sessionId": testSession, "nonce": "n", "ciphertext": "ct", "targetUserId": nil,
	})
	owner.expectNothing(300 * time.Millisecond)

	// ...and the connection still works, because a dropped payload is not a protocol error.
	machine.sendJSON("frame", "", sessionFrame("still-works"))
	if envelope := owner.next(5 * time.Second); envelope.Type != "frame" {
		t.Fatalf("the uplink stopped forwarding after a dropped frame, got %+v", envelope)
	}
}

// A credential spelled in a case JavaScript would not read must not authenticate.
func TestACaseVariantHelloIsRefused(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)
	c := h.dial(t)
	c.sendJSON("hello", "h", map[string]string{"Token": h.token(t, tokens.KindUser, testOwner)})
	if code := c.closeCode(5 * time.Second); code != CloseUnauthorized {
		t.Errorf("close code = %d, want %d", code, CloseUnauthorized)
	}
}

// A room request spelled the same way must be denied rather than joined.
func TestACaseVariantRoomRequestIsDenied(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	if owner.room(map[string]string{"TYPE": "machine.join", "MACHINEID": testMachine}, "r1") {
		t.Errorf("a case-variant room request was admitted")
	}
}

// A peer that stops reading must not be able to hold a relay goroutine.
//
// The bound is exercised rather than the deadlock reproduced: filling the outbound queue closes
// the connection, and what this asserts is that the *sender* -- here the machine's uplink, whose
// goroutine is shared with every other viewer of that session -- keeps working afterwards. The
// deadlock this replaced was in the teardown path and is closed by WriteTimeout and
// CloseDrainTimeout, neither of which a test can observe in under ten seconds.
func TestAPeerThatStopsReadingDoesNotStallTheSender(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")

	stalled := h.dial(t)
	stalled.hello(h.token(t, tokens.KindUser, testOwner), "h")
	stalled.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1")
	// Stop reading, hard: the socket stays open and nothing drains it.
	_ = stalled.socket.CloseNow()

	// Far more than the queue depth. None of these may block the uplink's read loop.
	done := make(chan struct{})
	go func() {
		for index := 0; index < OutboundQueueDepth*4; index++ {
			machine.sendJSON("frame", "", sessionFrame("flood"))
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatalf("the uplink's sends blocked behind a peer that stopped reading")
	}

	// `done` says this client finished *writing*, which is not the same as the relay having
	// finished *dispatching* — the frames may still be queued in the socket. The barrier below
	// closes that gap: `dispatch` is called inline from the connection's read loop, so one
	// connection's messages are handled strictly in order, and an ack for a request sent after
	// the flood proves every flood frame has already been fanned out to whoever was in the room
	// at the time (nobody, since `stalled` is gone).
	//
	// Without it the watcher can join while frames are still being dispatched and be handed a
	// backlog it cannot drain: the relay queues OutboundQueueDepth (64) per connection and this
	// client buffers 32, against a flood of 256. Overflowing that is an `abort()` — the very
	// slow-consumer eviction this test asserts is correct, arriving at the one connection the
	// test needs alive.
	//
	// `room` from a machine principal is the cheapest correlated round trip available: §5 has it
	// answer `{"ok":false}` deliberately rather than ignoring it, so the ack is guaranteed and
	// the false is the documented behaviour rather than a failure.
	if ok := machine.room(map[string]string{"type": "session.join", "sessionId": testSession}, "drain"); ok {
		t.Fatalf("a machine principal must not be able to join a room")
	}

	// The uplink is still a working connection afterwards.
	watcher := h.dial(t)
	watcher.hello(h.token(t, tokens.KindUser, testOwner), "h2")
	// The verdict is checked rather than discarded, because it is this assertion's second
	// precondition and a denial is indistinguishable from a relay that stopped forwarding once the
	// wait below times out. onRoom joins the room before the ack is written, so a `true` here is the
	// membership -- the same proof awaitAttached leans on, already available on this path.
	if !watcher.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r2") {
		t.Fatalf("the watcher was denied session.join, so the wait below could not succeed")
	}
	machine.sendJSON("frame", "", sessionFrame("after-the-flood"))
	// Both preconditions are now waited for as conditions -- the flood is dispatched (the barrier
	// above) and the watcher is in the room (its ack) -- so what is left of this deadline is a hang
	// detector: a relay that stopped forwarding fails the test instead of blocking the package.
	if envelope := watcher.next(5 * time.Second); envelope.Type != "frame" {
		t.Fatalf("the uplink stopped forwarding, got %+v", envelope)
	}
}

// --- `ready` means attached (issue #216) -----------------------------------------------

// The four cases below are the decision recorded on issue #216, and they are deliberately of two
// kinds. Two assert what a client may now rely on -- a targeted frame lands on a socket that has
// only just read `ready`, and a user's own `registry.user.online` still arrives after it. One is the
// deterministic falsifier: it holds attach open inside a store read and asserts that `ready` has not
// been written yet, which fails on any relay that admits before it attaches, with no sleep and no
// dependence on how fast a map insert is. And one asserts the instrumentation: a targeted payload
// that reaches nobody is counted, a broadcast into an empty room is not -- both halves falsified by
// routing the broadcast through fanoutTargeted (the count went to 1) and the targeted paths back
// through fanout (it stayed at 0).
//
// The falsifier is separate for a measured reason. A *pure* revert of the reordering does **not**
// fail the delivery case -- 20 runs of it stayed green -- because the client round trip that carries
// the machine's frame is slower than the map insert the reorder moved. That is why issue #109's
// flake needed a 200 ms injected sleep to reproduce, and why the delivery case alone must not be
// described as proof of the ordering.

// gatedDisplayName is a Store that blocks inside FindUserIdentity until the test releases it.
//
// That read is Server.attach's, and it is the only store read on the attach path for a user
// principal -- so blocking it holds attach open at a point that is *inside* the admission and says
// nothing about the handshake's own reads. `entered` reports arrival, `release` lets it finish.
//
// It gated `FindUserDisplayName` until the avatar token joined the roster and the two reads became
// one; the name is kept because what the test asserts did not change, only which method carries the
// attach read.
type gatedDisplayName struct {
	Store
	entered chan string
	release chan struct{}
}

func newGatedDisplayName(t *testing.T, inner Store) *gatedDisplayName {
	t.Helper()
	gate := &gatedDisplayName{
		Store:   inner,
		entered: make(chan string, 8),
		release: make(chan struct{}),
	}
	// Released unconditionally at the end of the test, so a case that fails before releasing leaves
	// no goroutine parked in a store read for the rest of the package's run.
	t.Cleanup(gate.releaseOnce)
	return gate
}

func (g *gatedDisplayName) releaseOnce() {
	select {
	case <-g.release:
	default:
		close(g.release)
	}
}

func (g *gatedDisplayName) FindUserIdentity(ctx context.Context, userID string) (UserIdentity, error) {
	select {
	case g.entered <- userID:
	default:
	}
	select {
	case <-g.release:
	case <-ctx.Done():
		return UserIdentity{}, ctx.Err()
	}
	return g.Store.FindUserIdentity(ctx, userID)
}

// A frame targeted at a user who has just read `ready` is delivered -- the coverage #220 replaced
// with a barrier, restored as a test of the decision rather than a race against it.
//
// No barrier and no sleep, and the stranger has sent **nothing**: this is precisely the non-causal
// case the review pass on #109 raised, since `targetUserId` names a *user* and the action that
// produced this frame may have come from another tab, another device or a socket that has since
// closed.
//
// An ordinary client rather than an interleaved one, so the stranger's own `registry.user.online`
// goes to `events` and cannot stand between the frame and `next`. The `ready`-first ordering is not
// re-asserted here, and must not be: this frame is queued by the *machine's* goroutine while the
// online event is queued by the stranger's, so their relative order is genuinely not promised and a
// case that demanded one would be a flake wearing an assertion's clothes.
func TestAFrameTargetedAtAUserThatHasJustBecomeReadyIsDelivered(t *testing.T) {
	t.Parallel()
	h := newHarness(t, granteeFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")

	grantee := h.dial(t)
	grantee.hello(h.token(t, tokens.KindUser, testGrantee), "h")

	frame := sessionFrame("targeted-at-a-newcomer")
	frame["targetUserId"] = testGrantee
	machine.sendJSON("frame", "", frame)

	// A hang detector, not a wait for a membership: `ready` means attached, so a failure here is a
	// relay that did not forward.
	if envelope := grantee.next(5 * time.Second); envelope.Type != "frame" {
		t.Fatalf("a user that had just read `ready` did not receive a frame targeted at them, got %+v", envelope)
	}
}

// `ready` is not written until attach has returned. **This is the falsifier**: reverting the reorder
// in Server.serve fails it -- measured, on the case alone and on the whole package.
//
// What makes it the falsifier rather than a second race is where the margin is. The gate holds attach
// open for as long as the test likes, so under the old ordering the `ready` it must not see was
// already encoded, queued and written before the gate was even entered; the window below only has to
// be long enough for bytes that are *already on the wire* to be read, which is microseconds against
// 300 ms. It is not a proof -- a writer goroutine starved for the whole window would let it pass --
// but it is a thousandfold margin, where the delivery case's margin is a map insert against a network
// round trip, i.e. negative. That is the difference between this and issue #109's flake.
func TestReadyIsNotWrittenUntilAttachHasReturned(t *testing.T) {
	t.Parallel()
	var gate *gatedDisplayName
	h := newHarness(t, testFixture(), func(config *Config) {
		gate = newGatedDisplayName(t, config.Store)
		config.Store = gate
	})

	user := h.dial(t)
	user.sendJSON("hello", "h", map[string]string{"token": h.token(t, tokens.KindUser, testOwner)})

	// The handshake has authenticated and attach has begun: this read is inside it.
	select {
	case <-gate.entered:
	case <-time.After(5 * time.Second):
		t.Fatalf("attach never read the display name, so this case proves nothing about the ordering")
	}

	// The point of the whole change. Anything at all here -- and on a relay that admits before it
	// attaches it is `ready` -- fails.
	user.expectNothing(300 * time.Millisecond)

	gate.releaseOnce()
	if envelope := user.next(5 * time.Second); envelope.Type != "ready" {
		t.Fatalf("expected `ready` once attach returned, got %+v", envelope)
	}
}

// A targeted payload that reaches nobody is counted; a broadcast into an empty room is not.
//
// Each step is behind uplinkBarrier, which proves the frame before it has been dispatched -- the
// counter is read from the test's goroutine, so without that the assertion would race the relay's.
func TestATargetedPayloadThatReachesNobodyIsCountedAndABroadcastIsNot(t *testing.T) {
	t.Parallel()
	h := newHarness(t, granteeFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")

	// A session-scoped frame with nobody watching that session. Ordinary, and deliberately not
	// counted: instrumenting it would report every unobserved session as a fault.
	machine.sendJSON("frame", "", sessionFrame("nobody-is-watching"))
	machine.uplinkBarrier("drain-broadcast")
	if got := h.relay.targetedWithNoRecipient.Load(); got != 0 {
		t.Fatalf("a broadcast into an empty room was counted as undelivered: count = %d, want 0", got)
	}

	// Addressed at a user who is not connected at all.
	targeted := sessionFrame("targeted-at-nobody")
	targeted["targetUserId"] = testGrantee
	machine.sendJSON("frame", "", targeted)
	machine.uplinkBarrier("drain-frame")
	if got := h.relay.targetedWithNoRecipient.Load(); got != 1 {
		t.Fatalf("a targeted frame that reached nobody: count = %d, want 1", got)
	}

	machine.sendJSON("signal", "", map[string]any{
		"type": "relay.signal", "machineId": testMachine, "peerId": "p-1", "targetUserId": testGrantee,
		"body": map[string]any{"kind": "answer", "sdp": "v=0"},
	})
	machine.uplinkBarrier("drain-signal")
	if got := h.relay.targetedWithNoRecipient.Load(); got != 2 {
		t.Fatalf("a targeted signal that reached nobody: count = %d, want 2", got)
	}
}

// A user's own `registry.user.online` still arrives *after* `ready`.
//
// The one ordering the reorder would otherwise have inverted on a client's own socket, and the
// reason attach hands its arrival announcement back to serve instead of broadcasting it in place.
func TestReadyIsWrittenBeforeAUsersOwnOnlineEvent(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)

	user := h.dialInterleaved(t)
	user.sendJSON("hello", "h", map[string]string{"token": h.token(t, tokens.KindUser, testOwner)})

	if first := user.next(5 * time.Second); first.Type != "ready" {
		t.Fatalf("the first envelope on a user socket must be `ready`, got %+v", first)
	}
	second := user.next(5 * time.Second)
	if second.Type != "registry" {
		t.Fatalf("expected the user's own presence event after `ready`, got %+v", second)
	}
	var payload struct {
		Type   string `json:"type"`
		UserID string `json:"userId"`
	}
	if err := json.Unmarshal(second.Data, &payload); err != nil {
		t.Fatalf("cannot read the registry payload %s: %v", second.Data, err)
	}
	if payload.Type != "registry.user.online" || payload.UserID != testOwner {
		t.Fatalf("expected registry.user.online for %s, got %+v", testOwner, payload)
	}
}
