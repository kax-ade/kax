package relay

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
	"github.com/AlayaGear/gear-cadre/services/api/internal/lifecycle"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// §4.3, end to end: a token below the floor is refused *and* the socket it already holds is
// dropped.
//
// Everything with a `revocation` harness talks to Postgres and skips cleanly with DATABASE_URL
// unset (internal/dbtest). Nothing here writes to the database that variable names.

const revocationSchema = "api"

// settleTimeout is how long a test waits for a committed event to clear the commit-id
// watermark.
//
// Generous for the reason lifecycle's own tests are: the watermark is *cluster-wide*, so any
// open write transaction anywhere on the instance -- including another package's test, running
// in parallel -- withholds this test's event until it ends. A shorter bound would make this
// suite fail because of something it does not control.
const revocationSettleTimeout = 20 * time.Second

type revocationHarness struct {
	*harness
	database *db.DB
	store    *lifecycle.Store
	watcher  *RevocationWatcher
	ctx      context.Context
}

// newRevocationHarness builds the production wiring against a throwaway database: the lattice
// from a fixture, the floor from `authorization_epoch`, and a watcher over the same hub the
// connections join.
func newRevocationHarness(t *testing.T, name string) *revocationHarness {
	t.Helper()
	return buildRevocationHarness(t, name, true)
}

// newRevocationHarnessWithoutFloor leaves the *verifier* with no floor while still running a
// watcher. That is not a deployment shape -- cmd/cadre-relay wires both from one database -- it
// is how a test reaches the state a handshake is in when it has already read the floor and the
// floor has since risen. See the publish-race test.
func newRevocationHarnessWithoutFloor(t *testing.T, name string) *revocationHarness {
	t.Helper()
	return buildRevocationHarness(t, name, false)
}

func buildRevocationHarness(t *testing.T, name string, withFloor bool) *revocationHarness {
	t.Helper()
	dsn := dbtest.FreshDatabase(t, name)
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	t.Cleanup(cancel)

	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: revocationSchema})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	store := lifecycle.NewStore(revocationSchema)
	// The read-only pool, both for the floor and for the watcher: §10.1 gives the writer
	// generation for these tables to `cadre-api`, and this service is the read-only side.
	var floor auth.EpochFloor
	if withFloor {
		floor = auth.NewLifecycleFloor(store, database.Reader)
	}
	base := newHarnessWithFloor(t, testFixture(), floor, nil)

	watcher, err := NewRevocationWatcher(RevocationConfig{
		Server: base.relay, Store: store, Reader: database.Reader,
	})
	if err != nil {
		t.Fatalf("NewRevocationWatcher: %v", err)
	}
	return &revocationHarness{harness: base, database: database, store: store, watcher: watcher, ctx: ctx}
}

// bump raises a principal's epoch exactly as `cadre-api` does -- the counter and the outbox
// event in one transaction -- and returns the epoch it reached.
func (h *revocationHarness) bump(t *testing.T, kind lifecycle.Kind, id string, reason lifecycle.Reason) int64 {
	t.Helper()
	tx, err := h.database.Writer.BeginTx(h.ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()
	appended, err := h.store.BumpEpoch(h.ctx, tx, lifecycle.Subject{Kind: kind, ID: id}, reason, lifecycle.Detail{})
	if err != nil {
		t.Fatalf("BumpEpoch: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("Commit: %v", err)
	}
	return appended.Epoch
}

// pollUntilDropped polls until the watcher has dropped at least `want` connections.
//
// Polling rather than polling once: the event is withheld until it clears the commit watermark,
// which is a property of the whole Postgres instance rather than of this test. A timeout still
// fails, so a stream that genuinely never delivers is still caught.
func (h *revocationHarness) pollUntilDropped(t *testing.T, want int) int {
	t.Helper()
	deadline := time.Now().Add(revocationSettleTimeout)
	total := 0
	for {
		dropped, err := h.watcher.Poll(h.ctx)
		if err != nil {
			t.Fatalf("Poll: %v", err)
		}
		total += dropped
		if total >= want {
			return total
		}
		if time.Now().After(deadline) {
			t.Fatalf("the watcher dropped %d connection(s) in %s, want %d. Cursor %s. A stalled "+
				"commit watermark looks exactly like an idle stream; check for a backend idle in "+
				"transaction on this instance", total, revocationSettleTimeout, want,
				h.watcher.Status().Cursor)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// primeAtHead places the cursor where the production binary does: the head of the settled
// stream, before the listener admits anything.
func (h *revocationHarness) primeAtHead(t *testing.T) {
	t.Helper()
	if err := h.watcher.Prime(h.ctx); err != nil {
		t.Fatalf("Prime: %v", err)
	}
}

func revokedPayload(t *testing.T, envelope Envelope) RevokedEvent {
	t.Helper()
	if envelope.Type != "revoked" {
		t.Fatalf("expected a revoked event, got %+v", envelope)
	}
	var payload RevokedEvent
	if err := json.Unmarshal(envelope.Data, &payload); err != nil {
		t.Fatalf("cannot read the revoked payload %s: %v", envelope.Data, err)
	}
	return payload
}

// --- the headline ---------------------------------------------------------------------------

// TestRustClientStopsAfterLifecycleRevocation uses the real relay handler and lifecycle watcher
// over WebSocket and Postgres. Build its Rust client from the repository root:
//
//	CADRE_RUST_RELAY_TEST_BIN=$(cargo test --manifest-path crates/Cargo.toml --locked \
//	  -p cadre-relay-client --test live_relay --no-run --message-format=json | \
//	  jq -r 'select(.target.name == "live_relay" and .executable != null) | .executable')
//	export CADRE_RUST_RELAY_TEST_BIN
//	(cd services/api && go test ./internal/relay -run '^TestRustClientStopsAfterLifecycleRevocation$' -count=1 -v)
//
// Set DATABASE_URL for the usual disposable-database fixture.
func TestRustClientStopsAfterLifecycleRevocation(t *testing.T) {
	binary := os.Getenv("CADRE_RUST_RELAY_TEST_BIN")
	if binary == "" {
		t.Skip("set CADRE_RUST_RELAY_TEST_BIN to the compiled Rust live_relay test")
	}
	if strings.TrimSpace(os.Getenv(dbtest.EnvDatabaseURL)) == "" {
		t.Fatalf("CADRE_RUST_RELAY_TEST_BIN is set and %s must point at a Postgres test instance", dbtest.EnvDatabaseURL)
	}
	h := newRevocationHarness(t, "relay_rust_revoked")
	h.primeAtHead(t)

	ctx, cancel := context.WithTimeout(h.ctx, 50*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binary, "lifecycle_revocation_is_terminal", "--exact", "--ignored", "--nocapture")
	cmd.Env = append(cmd.Environ(),
		"CADRE_RELAY_TEST_URL="+h.url,
		"CADRE_RELAY_TEST_TOKEN="+h.token(t, tokens.KindUser, testOwner),
	)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatalf("Rust test output: %v", err)
	}
	cmd.Stderr = cmd.Stdout
	if err := cmd.Start(); err != nil {
		t.Fatalf("start Rust test: %v", err)
	}
	defer func() {
		if cmd.ProcessState == nil {
			cancel()
			_ = cmd.Wait()
		}
	}()

	reader := bufio.NewReader(stdout)
	var output strings.Builder
	ready := false
	for {
		line, err := reader.ReadString('\n')
		output.WriteString(line)
		if strings.TrimRight(line, "\r\n") == "cadre revocation client ready" && !ready {
			ready = true
			h.bump(t, lifecycle.KindUser, testOwner, lifecycle.ReasonShareRevoked)
			h.pollUntilDropped(t, 1)
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("read Rust test output: %v\n%s", err, output.String())
		}
	}
	if err := cmd.Wait(); err != nil {
		t.Fatalf("Rust test: %v\n%s", err, output.String())
	}
	if !ready {
		t.Fatalf("Rust test never joined the session\n%s", output.String())
	}
	t.Log(output.String())
}

// The whole of §4.3 in one case, link by link: a connection admitted at epoch N is dropped when
// the principal reaches N+1, the token it used stops working, and a client that comes back with
// a token at N+1 is admitted and is **not** swept.
//
// The last link is the one that makes this a revocation rather than a boot: the new connection
// is in the same room as the one being dropped, so a sweep addressed at the room would take out
// the session it had just authorized.
func TestARevokedPrincipalLosesItsSocketAndCannotReconnect(t *testing.T) {
	h := newRevocationHarness(t, "relay_revoked")
	h.primeAtHead(t)

	// 1. Admitted at epoch 0 -- no bump has happened, so `authorization_epoch` has no row and
	//    the token carries no `aze`, which is what `cadre-api` mints for such a principal.
	before := h.token(t, tokens.KindUser, testOwner)
	live := h.dial(t)
	if kind, id := live.hello(before, "h1"); kind != "user" || id != testOwner {
		t.Fatalf("handshake returned %s:%s", kind, id)
	}

	// 2. The epoch is bumped, and the event lands in the outbox in the same transaction.
	epoch := h.bump(t, lifecycle.KindUser, testOwner, lifecycle.ReasonShareRevoked)
	if epoch != 1 {
		t.Fatalf("the first bump reached epoch %d, want 1", epoch)
	}

	// 3. That connection is dropped, with the terminal event before the close so the client can
	//    say why.
	if dropped := h.pollUntilDropped(t, 1); dropped != 1 {
		t.Fatalf("the watcher dropped %d connections, want 1", dropped)
	}
	payload := revokedPayload(t, live.next(5*time.Second))
	if payload.Type != "authorization.revoked" || payload.PrincipalKind != "user" ||
		payload.PrincipalID != testOwner || payload.Epoch != 1 ||
		payload.Reason != string(lifecycle.ReasonShareRevoked) {
		t.Errorf("revoked payload is %+v", payload)
	}
	if code := live.closeCode(5 * time.Second); code != websocket.StatusCode(CloseRevoked) {
		t.Errorf("the relay closed with %d, want %d", code, CloseRevoked)
	}

	// 4. ...and the same token no longer opens a new one.
	refused := h.dial(t)
	refused.sendJSON("hello", "h2", map[string]string{"token": before})
	if code := refused.closeCode(5 * time.Second); code != websocket.StatusCode(CloseUnauthorized) {
		t.Errorf("a token below the floor was closed with %d, want %d", code, CloseUnauthorized)
	}

	// 5. A token minted after the bump is admitted, and survives the redelivery of the very
	//    event that dropped its predecessor.
	after := h.tokenAt(t, tokens.KindUser, testOwner, epoch)
	reconnected := h.dial(t)
	if kind, _ := reconnected.hello(after, "h3"); kind != "user" {
		t.Fatalf("the reconnect at epoch %d was refused", epoch)
	}

	replay := h.replayFromStart(t)
	if dropped, err := replay.Poll(h.ctx); err != nil || dropped != 0 {
		t.Errorf("replaying the stream dropped %d connection(s) (err %v); a redelivered bump must "+
			"be indistinguishable from a single delivery, and must never drop a client that has "+
			"already reconnected at the new epoch", dropped, err)
	}
	reconnected.expectNothing(250 * time.Millisecond)
}

// replayFromStart builds a second watcher over the same server, positioned at the beginning of
// the stream. That is at-least-once delivery made concrete: every event this relay has ever seen
// is delivered again, to the same hub.
func (h *revocationHarness) replayFromStart(t *testing.T) *RevocationWatcher {
	t.Helper()
	watcher, err := NewRevocationWatcher(RevocationConfig{
		Server: h.relay, Store: h.store, Reader: h.database.Reader,
	})
	if err != nil {
		t.Fatalf("NewRevocationWatcher: %v", err)
	}
	return watcher
}

// --- the filter -----------------------------------------------------------------------------

// The sweep is per connection, judged on the `aze` each one authenticated with, and it never
// reaches another principal.
//
// Dropping the room instead would be simpler and wrong twice over: it would take out the
// client that has already re-authenticated at the new epoch, and -- with a machine's room named
// from the same id space -- nothing about the room name alone distinguishes `user:x` from an
// unrelated `uplink:x`.
func TestTheSweepDropsOnlyTheConnectionsBelowTheFloor(t *testing.T) {
	h := newRevocationHarness(t, "relay_revoke_filter")
	h.primeAtHead(t)

	// One bump, then two connections that are both legitimate at the time they are made: one
	// carrying the epoch the principal is at, and one carrying the epoch it is *about* to reach
	// -- which is what a client gets when `cadre-api` mints it a token from the same transaction
	// as the next bump. Then the second bump, which separates them.
	first := h.bump(t, lifecycle.KindUser, testOwner, lifecycle.ReasonMembershipChanged)

	stale := h.dial(t)
	stale.hello(h.tokenAt(t, tokens.KindUser, testOwner, first), "h-stale")
	current := h.dial(t)
	current.hello(h.tokenAt(t, tokens.KindUser, testOwner, first+1), "h-current")
	other := h.dial(t)
	other.hello(h.token(t, tokens.KindUser, testStranger), "h-other")
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h-machine")

	floor := h.bump(t, lifecycle.KindUser, testOwner, lifecycle.ReasonShareRevoked)
	if floor != first+1 {
		t.Fatalf("the second bump reached epoch %d, want %d", floor, first+1)
	}

	if dropped := h.pollUntilDropped(t, 1); dropped != 1 {
		t.Fatalf("the sweep dropped %d connections, want exactly the one below the floor", dropped)
	}
	if payload := revokedPayload(t, stale.next(5*time.Second)); payload.Epoch != floor {
		t.Errorf("the revoked event names epoch %d, want the floor %d", payload.Epoch, floor)
	}
	if code := stale.closeCode(5 * time.Second); code != websocket.StatusCode(CloseRevoked) {
		t.Errorf("the stale connection closed with %d, want %d", code, CloseRevoked)
	}
	// The other three are untouched: one is at the floor, one is a different user, and one is a
	// machine whose id happens to be in a different namespace entirely.
	current.expectNothing(250 * time.Millisecond)
	other.expectNothing(250 * time.Millisecond)
	machine.expectNothing(250 * time.Millisecond)
}

// A machine principal is revoked in its own room, and its epoch is compared the same way. The
// two kinds share an id space, which is why the room is chosen by kind rather than by id.
func TestAMachineUplinkIsRevokedInItsOwnRoom(t *testing.T) {
	h := newRevocationHarness(t, "relay_revoke_uplink")
	h.primeAtHead(t)

	uplink := h.dial(t)
	uplink.hello(h.token(t, tokens.KindMachine, testMachine), "h-uplink")
	// A *user* whose id is the machine's id. Nothing stops one existing, and a sweep that
	// addressed `user:<subject.id>` for a machine bump would drop it.
	lookalike := h.dial(t)
	lookalike.hello(h.token(t, tokens.KindUser, testMachine), "h-lookalike")

	h.bump(t, lifecycle.KindMachine, testMachine, lifecycle.ReasonOwnershipTransferred)
	if dropped := h.pollUntilDropped(t, 1); dropped != 1 {
		t.Fatalf("the sweep dropped %d connections, want 1", dropped)
	}
	if payload := revokedPayload(t, uplink.next(5*time.Second)); payload.PrincipalKind != "machine" {
		t.Errorf("the revoked event names principal kind %q, want machine", payload.PrincipalKind)
	}
	lookalike.expectNothing(250 * time.Millisecond)
}

// deviceToken mints what `cadre-api` mints for a signed-in device (#869): a user token naming the
// device and carrying its epoch.
func (h *revocationHarness) deviceToken(t *testing.T, userID, deviceID string, dze int64) string {
	t.Helper()
	token, err := h.issuer.IssueAccessToken(tokens.Principal{
		Kind: tokens.KindUser, ID: userID, DeviceID: deviceID, DeviceAze: &dze,
	})
	if err != nil {
		t.Fatalf("cannot issue a device token: %v", err)
	}
	return token
}

// #869: revoking a device drops that device's live socket and refuses its token, and touches
// neither the same account's other device nor a connection that names no device.
func TestARevokedDeviceLosesItsSocketAndOnlyItsSocket(t *testing.T) {
	h := newRevocationHarness(t, "relay_revoke_device_socket")
	h.primeAtHead(t)

	stolenToken := h.deviceToken(t, testOwner, "dev-stolen", 0)
	stolen := h.dial(t)
	if kind, _ := stolen.hello(stolenToken, "h-stolen"); kind != "user" {
		t.Fatalf("the device token was refused before any revocation")
	}
	kept := h.dial(t)
	kept.hello(h.deviceToken(t, testOwner, "dev-kept", 0), "h-kept")
	unbound := h.dial(t)
	unbound.hello(h.token(t, tokens.KindUser, testOwner), "h-unbound")

	if epoch := h.bump(t, lifecycle.KindDevice, "dev-stolen", lifecycle.ReasonDeviceRevoked); epoch != 1 {
		t.Fatalf("the device bump reached %d, want 1", epoch)
	}
	if dropped := h.pollUntilDropped(t, 1); dropped != 1 {
		t.Fatalf("the sweep dropped %d connections, want only the revoked device's", dropped)
	}
	payload := revokedPayload(t, stolen.next(5*time.Second))
	if payload.PrincipalKind != "device" || payload.PrincipalID != "dev-stolen" {
		t.Errorf("revoked payload is %+v", payload)
	}
	if code := stolen.closeCode(5 * time.Second); code != websocket.StatusCode(CloseRevoked) {
		t.Errorf("the revoked device closed with %d, want %d", code, CloseRevoked)
	}
	kept.expectNothing(250 * time.Millisecond)
	unbound.expectNothing(250 * time.Millisecond)

	// ...and the same token does not open a new one.
	refused := h.dial(t)
	refused.sendJSON("hello", "h-again", map[string]string{"token": stolenToken})
	if code := refused.closeCode(5 * time.Second); code != websocket.StatusCode(CloseUnauthorized) {
		t.Errorf("a revoked device's token was closed with %d, want %d", code, CloseUnauthorized)
	}
}

// A device bump reaches only connections that name that device. The id spaces overlap, so the
// failure this guards against is a device bump dropping the *user* of the same id.
func TestABumpForAKindTheRelayDoesNotSeatDropsNothing(t *testing.T) {
	h := newRevocationHarness(t, "relay_revoke_device")
	h.primeAtHead(t)

	user := h.dial(t)
	user.hello(h.token(t, tokens.KindUser, testOwner), "h-user")

	h.bump(t, lifecycle.KindDevice, testOwner, lifecycle.ReasonCredentialRotated)
	// Poll until the event has certainly been consumed, then assert nothing happened.
	deadline := time.Now().Add(revocationSettleTimeout)
	for h.watcher.Status().Cursor == lifecycle.Start || time.Now().Before(deadline) {
		dropped, err := h.watcher.Poll(h.ctx)
		if err != nil {
			t.Fatalf("Poll: %v", err)
		}
		if dropped != 0 {
			t.Fatalf("a device bump dropped %d connection(s)", dropped)
		}
		if h.watcher.Status().Cursor != lifecycle.Start {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	user.expectNothing(250 * time.Millisecond)
}

// --- where the cursor starts ------------------------------------------------------------------

// A restart must not replay the stream, and must not need to: the floor is read from
// `authorization_epoch` per handshake, so a revocation that happened while this process was down
// is enforced by the token check rather than by the event.
//
// This is the argument for having no durable cursor, made executable.
func TestAFreshWatcherEnforcesARevocationItNeverSaw(t *testing.T) {
	h := newRevocationHarness(t, "relay_revoke_restart")

	// The bump happens *before* the watcher exists, exactly as it would while the relay is down.
	epoch := h.bump(t, lifecycle.KindUser, testOwner, lifecycle.ReasonSuspended)
	h.primeAtHead(t)

	// The floor bites at the handshake without the watcher having consumed anything.
	refused := h.dial(t)
	refused.sendJSON("hello", "h1", map[string]string{"token": h.token(t, tokens.KindUser, testOwner)})
	if code := refused.closeCode(5 * time.Second); code != websocket.StatusCode(CloseUnauthorized) {
		t.Errorf("a token minted before the bump was closed with %d, want %d", code, CloseUnauthorized)
	}

	admitted := h.dial(t)
	admitted.hello(h.tokenAt(t, tokens.KindUser, testOwner, epoch), "h2")

	// ...and the watcher, primed at the head, has nothing to do with the event behind it.
	dropped, err := h.watcher.Poll(h.ctx)
	if err != nil {
		t.Fatalf("Poll: %v", err)
	}
	if dropped != 0 {
		t.Errorf("a watcher primed at the head replayed %d disconnect(s) from before it started", dropped)
	}
	admitted.expectNothing(250 * time.Millisecond)
}

// --- the publish race ---------------------------------------------------------------------

// A connection that authenticated against a floor read *before* it was in any room must still be
// dropped, even though the sweep that applied that floor passed over an empty room.
//
// That interleaving is a real one -- the token check and the room join are two steps with a
// database round trip between them -- and nothing re-reads a consumed event, so the socket would
// otherwise live on below the floor for as long as it liked. It is also hard to schedule on
// purpose, so the mechanism is tested rather than the race: the verifier is given **no** floor,
// which is exactly what a verifier that read the old value behaves like, and the connection is
// made after the sweep has already run against an empty room.
//
// Found by an independent review, not by the suite.
func TestAConnectionThatAuthenticatedIntoARevocationIsDroppedAfterJoining(t *testing.T) {
	h := newRevocationHarnessWithoutFloor(t, "relay_revoke_race")
	h.primeAtHead(t)

	epoch := h.bump(t, lifecycle.KindUser, testOwner, lifecycle.ReasonSuspended)

	// The sweep runs while the principal holds no connection: the room is empty, and this is the
	// moment a handshake would be in flight between its floor read and its join.
	deadline := time.Now().Add(revocationSettleTimeout)
	for h.watcher.Status().Cursor == lifecycle.Start {
		if _, err := h.watcher.Poll(h.ctx); err != nil {
			t.Fatalf("Poll: %v", err)
		}
		if time.Now().After(deadline) {
			t.Fatalf("the bump never became readable; cursor %s", h.watcher.Status().Cursor)
		}
		time.Sleep(20 * time.Millisecond)
	}

	// Admitted by a verifier that knows nothing of the floor -- and dropped anyway, by the
	// re-check that runs after the join.
	late := h.dial(t)
	late.hello(h.token(t, tokens.KindUser, testOwner), "h-late")
	if payload := revokedPayload(t, late.next(5*time.Second)); payload.Epoch != epoch {
		t.Errorf("the revoked event names epoch %d, want %d", payload.Epoch, epoch)
	}
	if code := late.closeCode(5 * time.Second); code != websocket.StatusCode(CloseRevoked) {
		t.Errorf("the late connection closed with %d, want %d", code, CloseRevoked)
	}

	// ...and a connection that clears the floor is not touched by the same re-check.
	current := h.dial(t)
	current.hello(h.tokenAt(t, tokens.KindUser, testOwner, epoch), "h-current")
	current.expectNothing(250 * time.Millisecond)
}

// --- failure modes ------------------------------------------------------------------------

// A poll that cannot read the outbox must fail **open**: the cursor stays put, the connections
// already open stay open, the failure is visible in Status, and the next successful poll still
// delivers the event. Failing closed here would trade a database blip for a relay outage, and
// would buy nothing -- the floor is read per handshake, so tokens are refused throughout.
func TestAFailedPollLeavesTheCursorAndRetries(t *testing.T) {
	h := newRevocationHarness(t, "relay_revoke_pollfail")

	failing := &flakyQuerier{Querier: h.database.Reader}
	watcher, err := NewRevocationWatcher(RevocationConfig{
		Server: h.relay, Store: h.store, Reader: failing,
	})
	if err != nil {
		t.Fatalf("NewRevocationWatcher: %v", err)
	}
	if err := watcher.Prime(h.ctx); err != nil {
		t.Fatalf("Prime: %v", err)
	}
	before := watcher.Status().Cursor

	live := h.dial(t)
	live.hello(h.token(t, tokens.KindUser, testOwner), "h1")
	h.bump(t, lifecycle.KindUser, testOwner, lifecycle.ReasonDeleted)

	failing.fail(errors.New("connection reset by peer"))
	if _, err := watcher.Poll(h.ctx); err == nil {
		t.Fatal("a poll against a broken database reported success")
	}
	status := watcher.Status()
	if status.LastError == nil {
		t.Error("a failed poll is not visible in Status, so a stopped stream would be silent")
	}
	if status.Cursor != before {
		t.Errorf("a failed poll moved the cursor from %s to %s", before, status.Cursor)
	}
	live.expectNothing(250 * time.Millisecond)

	// The event is not lost. Once the database answers again, the same poll loop delivers it.
	failing.recover()
	deadline := time.Now().Add(revocationSettleTimeout)
	for {
		dropped, err := watcher.Poll(h.ctx)
		if err != nil {
			t.Fatalf("Poll after recovery: %v", err)
		}
		if dropped > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the event never arrived after the database recovered; cursor %s", watcher.Status().Cursor)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if status := watcher.Status(); status.LastError != nil {
		t.Errorf("Status still reports %v after a successful poll", status.LastError)
	}
	if code := live.closeCode(5 * time.Second); code != websocket.StatusCode(CloseRevoked) {
		t.Errorf("the connection closed with %d, want %d", code, CloseRevoked)
	}
}

// A bump event with no row behind it must not wedge the stream.
//
// The schema's CHECKs make it unreachable through `lifecycle.BumpEpoch`, which writes the counter
// and the event in one transaction -- but this relay does not own that database, and a restore or
// an incident repair can produce a row nothing in Go validated. Refusing to advance the cursor
// past it would be a poison pill: every *later* revocation would stop reaching live sockets,
// permanently, to enforce a revocation `authorization_epoch` does not claim.
func TestAnEpochEventWithNoEpochRowDoesNotWedgeTheStream(t *testing.T) {
	h := newRevocationHarness(t, "relay_revoke_orphan")
	h.primeAtHead(t)

	live := h.dial(t)
	live.hello(h.token(t, tokens.KindUser, testOwner), "h1")

	// The orphan, written straight into the outbox with no counter behind it. A principal that
	// has no `authorization_epoch` row at all, so the sweep reads a floor of zero -- "nothing has
	// been revoked" -- for an event that claims a revocation.
	if _, err := h.database.Writer.ExecContext(h.ctx,
		`INSERT INTO `+revocationSchema+`.lifecycle_event
		        (event_type, subject_kind, subject_id, reason, epoch)
		 VALUES ('authorization.epoch.bumped', 'user', 'u-orphan', 'deleted', 9)`); err != nil {
		t.Fatalf("writing the orphan event: %v", err)
	}
	// ...then a real bump, behind it in the stream. This is the one that must still land.
	epoch := h.bump(t, lifecycle.KindUser, testOwner, lifecycle.ReasonShareRevoked)

	if dropped := h.pollUntilDropped(t, 1); dropped != 1 {
		t.Fatalf("the watcher dropped %d connection(s), want 1; a stalled cursor would report 0", dropped)
	}
	if payload := revokedPayload(t, live.next(5*time.Second)); payload.Epoch != epoch {
		t.Errorf("the revoked event names epoch %d, want the real floor %d -- the orphan's epoch "+
			"column must never be what is swept against", payload.Epoch, epoch)
	}
}

// flakyQuerier is a lifecycle.Querier that can be made to fail on demand, so the fail-open path
// is exercised against a real database rather than a stub of one.
type flakyQuerier struct {
	lifecycle.Querier
	mu  sync.Mutex
	err error
}

func (q *flakyQuerier) fail(err error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.err = err
}

func (q *flakyQuerier) recover() {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.err = nil
}

func (q *flakyQuerier) failure() error {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.err
}

func (q *flakyQuerier) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	if err := q.failure(); err != nil {
		return nil, err
	}
	return q.Querier.QueryContext(ctx, query, args...)
}

func (q *flakyQuerier) QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row {
	return q.Querier.QueryRowContext(ctx, query, args...)
}

// --- wiring that needs no database ------------------------------------------------------------

// The room a connection joins at the handshake and the room a bump is swept in are one fact.
// They are written in two places -- one keyed by a token kind, one by an outbox subject kind --
// and if they ever disagree the sweep addresses a room nobody is in and revocation silently
// stops working, with every test that checks only the *floor* still green.
func TestTheHandshakeRoomAndTheSweepRoomAgree(t *testing.T) {
	cases := []struct {
		token   tokens.Kind
		subject lifecycle.Kind
		id      string
	}{
		{tokens.KindUser, lifecycle.KindUser, "u-1"},
		{tokens.KindMachine, lifecycle.KindMachine, "m-1"},
	}
	for _, c := range cases {
		joined, ok := principalRoom(c.token, c.id)
		if !ok {
			t.Fatalf("%s principals join no room", c.token)
		}
		swept, ok := roomForSubject(lifecycle.Subject{Kind: c.subject, ID: c.id})
		if !ok {
			t.Fatalf("%s subjects are swept in no room", c.subject)
		}
		if joined != swept {
			t.Errorf("a %s joins %q and is swept in %q", c.token, joined, swept)
		}
	}

	// #869: a device-bound connection joins deviceRoom, and a device bump sweeps the same room --
	// one that no user or machine id can collide with.
	if swept, ok := roomForSubject(lifecycle.Subject{Kind: lifecycle.KindDevice, ID: "d-1"}); !ok || swept != deviceRoom("d-1") {
		t.Errorf("a device subject is swept in %q (ok=%v); its connections join %q", swept, ok, deviceRoom("d-1"))
	}

	for _, kind := range []lifecycle.Kind{
		lifecycle.KindWorkspace, lifecycle.KindWorkspaceProject,
	} {
		if room, ok := roomForSubject(lifecycle.Subject{Kind: kind, ID: "x"}); ok {
			t.Errorf("a %s subject is swept in %q; the relay seats no such principal, and the id "+
				"spaces overlap", kind, room)
		}
	}
}

// A watcher must not be constructible without the three things it cannot invent. Every plausible
// default is a revocation that silently does nothing.
func TestARevocationWatcherRefusesAnIncompleteConfiguration(t *testing.T) {
	fixtureStore := NewFixtureStore(testFixture())
	server, err := NewServer(Config{Store: fixtureStore, Registry: fixtureStore.Registry(), Verifier: stubVerifier{}})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	store := lifecycle.NewStore(revocationSchema)
	for _, config := range []RevocationConfig{
		{Store: store, Reader: stubQuerier{}},
		{Server: server, Reader: stubQuerier{}},
		{Server: server, Store: store},
	} {
		if _, err := NewRevocationWatcher(config); err == nil {
			t.Errorf("NewRevocationWatcher accepted %+v", config)
		}
	}
}

type stubVerifier struct{}

func (stubVerifier) Verify(context.Context, string) (auth.Principal, error) {
	return auth.Principal{}, errors.New("no")
}

type stubQuerier struct{}

func (stubQuerier) QueryContext(context.Context, string, ...any) (*sql.Rows, error) {
	return nil, errors.New("no")
}
func (stubQuerier) QueryRowContext(context.Context, string, ...any) *sql.Row { return nil }
