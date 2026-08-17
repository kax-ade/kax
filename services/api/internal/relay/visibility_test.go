package relay

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/tokens"
)

// mutableStore is a FixtureStore whose *visibility* answers can be changed while a relay is
// serving, and made to fail.
//
// The fixture document is read once from disk, which is the right shape for every other test here
// and useless for this one: what is under test is what happens when the answer changes underneath a
// live socket. Only the two visibility lookups are overridden -- everything else, including
// EffectiveRole's per-machine layers, still comes from the document, so a case cannot accidentally
// prove something about a lattice this store invented.
type mutableStore struct {
	*FixtureStore

	mu         sync.Mutex
	workspaces map[string][]string
	shares     map[string][]string
	// workspaceErr and shareErr are returned instead of an answer, per layer, so the fail-open
	// posture can be asserted one layer at a time.
	workspaceErr error
	shareErr     error
}

func newMutableStore(fixture Fixture) *mutableStore {
	return &mutableStore{
		FixtureStore: NewFixtureStore(fixture),
		workspaces:   map[string][]string{},
		shares:       map[string][]string{},
	}
}

func (s *mutableStore) setWorkspaces(userID string, ids ...string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.workspaces[userID] = ids
}

func (s *mutableStore) setShares(userID string, ids ...string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.shares[userID] = ids
}

func (s *mutableStore) failWorkspaces(err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.workspaceErr = err
}

func (s *mutableStore) failShares(err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.shareErr = err
}

func (s *mutableStore) ListWorkspacesForUser(_ context.Context, userID string) ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.workspaceErr != nil {
		return nil, s.workspaceErr
	}
	return append([]string{}, s.workspaces[userID]...), nil
}

func (s *mutableStore) ListSharedMachinesForUser(_ context.Context, userID string) ([]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.shareErr != nil {
		return nil, s.shareErr
	}
	return append([]string{}, s.shares[userID]...), nil
}

// visibilityHarness is a relay whose store can be mutated, with a watcher over it that a test
// drives by hand: Sweep is called explicitly rather than waited for, so nothing here depends on a
// timer and the assertions are about the *diff*, not about scheduling.
func visibilityHarness(t *testing.T, store *mutableStore) (*harness, *VisibilityWatcher) {
	t.Helper()
	relay := newHarness(t, Fixture{}, func(config *Config) {
		config.Store = store
		config.Registry = store.Registry()
	})
	watcher, err := NewVisibilityWatcher(VisibilityConfig{Server: relay.relay})
	if err != nil {
		t.Fatalf("cannot build a visibility watcher: %v", err)
	}
	return relay, watcher
}

// connectUser opens a socket for one user and waits until it is actually in its visibility rooms.
//
// Waiting for `ready` is not enough, and every case in this file depends on the difference.
// Server.serve sends `ready` from inside the handshake and calls attach -- which joins `ws:` and
// `share:` -- afterwards, on the connection's own goroutine. A test that connects and immediately
// sweeps can therefore observe a socket that holds `user:<id>` and none of its visibility rooms:
// the sweep then *adds* them and reports `Joined` where the case expected `Left`, or the case's own
// precondition assertion fails outright. It wins on an idle machine and loses under load, which is
// how a suite acquires a flake nobody can reproduce.
func connectUser(t *testing.T, h *harness, userID string) *client {
	t.Helper()
	c := h.dial(t)
	c.hello(h.token(t, tokens.KindUser, userID), "hello-"+userID)

	// The probe is a `session.leave` for a session nobody joined: always acked `true`, changes
	// nothing, and -- crucially -- is dispatched from the read loop, which reaches dispatch only
	// *after* attach has returned. So an ack for it is proof that this connection's rooms are
	// joined, per connection and without the test having to know which rooms to expect.
	if !c.room(map[string]string{"type": "session.leave", "sessionId": "probe-attach"}, "probe-"+userID) {
		t.Fatalf("the attach probe for %q was refused", userID)
	}
	return c
}

// connsFor is the connections one user holds, read out of the `user:<id>` room -- the same place
// the sweep finds them.
func connsFor(t *testing.T, h *harness, userID string) []*Conn {
	t.Helper()
	conns := h.relay.hub.membersIn(userRoom(userID))
	if len(conns) == 0 {
		t.Fatalf("no connection is held for %q", userID)
	}
	return conns
}

// waitForRoom blocks until a connection holds a room, and fails if it never does.
//
// A poll rather than a read, because `ready` is written **before** the visibility rooms are joined:
// Server.serve completes the handshake, sends `ready`, and only then calls attach. A test that
// asserts membership the instant `hello` returns is therefore racing the connection's own read-loop
// goroutine -- reliably winning on an idle machine and not on a loaded one, which is the worst kind
// of flake to inherit. The bound is generous because what is being waited for is a few map writes.
func waitForRoom(t *testing.T, h *harness, conn *Conn, room string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if h.relay.hub.in(conn, room) {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("the connection never joined %q", room)
}

// connFor is connsFor for a user with exactly one socket.
func connFor(t *testing.T, h *harness, userID string) *Conn {
	t.Helper()
	conns := connsFor(t, h, userID)
	if len(conns) != 1 {
		t.Fatalf("user %q holds %d connections, want 1", userID, len(conns))
	}
	return conns[0]
}

// The headline case, in Go: a membership removed underneath a live socket is *left*, without the
// socket reconnecting.
//
// The room membership is read from the hub rather than inferred from a missing event, because
// "no event arrived" is also what a broken emitter looks like. The conformance suite makes the
// same assertion from the other end, as a client that stops hearing about a machine.
func TestVisibilitySweepLeavesARevokedWorkspace(t *testing.T) {
	t.Parallel()

	store := newMutableStore(Fixture{})
	store.setWorkspaces("u-member", "ws-1")
	store.setWorkspaces("u-stayer", "ws-1")
	relay, watcher := visibilityHarness(t, store)

	connectUser(t, relay, "u-member")
	connectUser(t, relay, "u-stayer")
	member := connFor(t, relay, "u-member")
	if got := relay.relay.hub.membersOf(workspaceRoom("ws-1")); got != 2 {
		t.Fatalf("after connecting, ws-1 holds %d connections, want 2", got)
	}

	// The `WorkspaceMember` row goes.
	store.setWorkspaces("u-member")

	sweep := watcher.Sweep(context.Background())
	if sweep.Left != 1 || sweep.Joined != 0 {
		t.Errorf("sweep = %+v, want exactly one room left and none joined", sweep)
	}
	if sweep.Failed != 0 {
		t.Errorf("sweep reported %d failures, want none", sweep.Failed)
	}
	// The removed member is out and the remaining member is untouched. Both halves matter: a
	// sweep that emptied the room would be a different bug with the same first assertion.
	if got := relay.relay.hub.membersOf(workspaceRoom("ws-1")); got != 1 {
		t.Fatalf("after the sweep, ws-1 holds %d connections, want 1", got)
	}
	if relay.relay.hub.in(member, workspaceRoom("ws-1")) {
		t.Error("the removed member is still in ws-1")
	}

	// And the addition half: put them back, and the same sweep re-joins them.
	store.setWorkspaces("u-member", "ws-1")
	sweep = watcher.Sweep(context.Background())
	if sweep.Joined != 1 || sweep.Left != 0 {
		t.Errorf("sweep = %+v, want exactly one room joined and none left", sweep)
	}
	if got := relay.relay.hub.membersOf(workspaceRoom("ws-1")); got != 2 {
		t.Fatalf("after re-adding, ws-1 holds %d connections, want 2", got)
	}
}

// A share revoked underneath a live socket is left too.
//
// There is no route in either relay that deletes a `Share` today -- `upsertShare` is the only store
// method, and there is no `DELETE /machines/:id/shares` -- so this cannot yet be reached through
// the product. It is asserted anyway, because "the mechanism happens to cover it" and "the
// mechanism is known to cover it" are different claims, and the route is the kind of thing that
// arrives without anyone re-reading this file.
func TestVisibilitySweepLeavesARevokedShare(t *testing.T) {
	t.Parallel()

	store := newMutableStore(Fixture{})
	store.setShares("u-sharee", "m-1")
	relay, watcher := visibilityHarness(t, store)

	connectUser(t, relay, "u-sharee")
	sharee := connFor(t, relay, "u-sharee")
	waitForRoom(t, relay, sharee, shareRoom("m-1"))

	store.setShares("u-sharee")
	if sweep := watcher.Sweep(context.Background()); sweep.Left != 1 {
		t.Errorf("sweep = %+v, want one room left", sweep)
	}
	if relay.relay.hub.in(sharee, shareRoom("m-1")) {
		t.Error("the sharee is still in share:m-1 after the share was revoked")
	}
}

// Every socket a user holds is corrected, not just one.
//
// The sweep groups by user and applies to each connection, so a second tab cannot be the socket
// that keeps receiving a workspace's registry events after the first was fixed.
func TestVisibilitySweepCorrectsEverySocketOfOneUser(t *testing.T) {
	t.Parallel()

	store := newMutableStore(Fixture{})
	store.setWorkspaces("u-member", "ws-1")
	relay, watcher := visibilityHarness(t, store)

	connectUser(t, relay, "u-member")
	connectUser(t, relay, "u-member")
	if got := relay.relay.hub.membersOf(workspaceRoom("ws-1")); got != 2 {
		t.Fatalf("ws-1 holds %d connections, want 2", got)
	}

	store.setWorkspaces("u-member")
	sweep := watcher.Sweep(context.Background())
	if sweep.Users != 1 || sweep.Connections != 2 {
		t.Errorf("sweep = %+v, want one user over two connections", sweep)
	}
	if got := relay.relay.hub.membersOf(workspaceRoom("ws-1")); got != 0 {
		t.Errorf("ws-1 still holds %d connections, want 0", got)
	}
}

// A sweep must not touch `session:` or `machine:`.
//
// Those are joined by an explicit `room` request that ran its own EffectiveRole check, and a
// visibility resync that tore one down would disconnect a viewer from a session on grounds it never
// examined. `user:<id>` is identity rather than visibility and is likewise out -- and losing it
// would silently stop every targeted frame a machine sends this user.
func TestVisibilitySweepLeavesAttachmentRoomsAlone(t *testing.T) {
	t.Parallel()

	fixture := Fixture{
		Machines: []FixtureMachine{{ID: "m-1", OwnerUserID: "u-owner"}},
		Sessions: []FixtureSession{{ID: "s-1", MachineID: "m-1"}},
	}
	store := newMutableStore(fixture)
	store.setWorkspaces("u-owner", "ws-1")
	relay, watcher := visibilityHarness(t, store)

	owner := connectUser(t, relay, "u-owner")
	if !owner.room(map[string]string{"type": "machine.join", "machineId": "m-1"}, "join-machine") {
		t.Fatal("machine.join was denied")
	}
	if !owner.room(map[string]string{"type": "session.join", "sessionId": "s-1"}, "join-session") {
		t.Fatal("session.join was denied")
	}

	// Everything the user is entitled to is withdrawn. The visibility rooms go; nothing else may.
	store.setWorkspaces("u-owner")
	watcher.Sweep(context.Background())

	conn := connFor(t, relay, "u-owner")
	for _, room := range []string{"machine:m-1", "session:s-1", userRoom("u-owner")} {
		if !relay.relay.hub.in(conn, room) {
			t.Errorf("the sweep dropped %q, which it does not own", room)
		}
	}
	if relay.relay.hub.in(conn, workspaceRoom("ws-1")) {
		t.Error("the sweep did not drop ws:ws-1, which it does own")
	}
}

// A lookup that fails leaves that layer's rooms exactly as they were: fail **open**.
//
// The alternative -- treating an unreachable database as "this user belongs to nothing" -- would
// blind every connected client for the duration of a blip, and would look from the outside exactly
// like an idle deployment. See visibility.go's header for why this is the opposite of the epoch
// floor's posture at the handshake.
func TestVisibilitySweepFailsOpen(t *testing.T) {
	t.Parallel()

	store := newMutableStore(Fixture{})
	store.setWorkspaces("u-member", "ws-1")
	relay, watcher := visibilityHarness(t, store)
	connectUser(t, relay, "u-member")

	store.failWorkspaces(errors.New("connection refused"))
	sweep := watcher.Sweep(context.Background())
	if sweep.Failed != 1 {
		t.Errorf("sweep = %+v, want one failed user", sweep)
	}
	if sweep.Left != 0 {
		t.Errorf("sweep left %d rooms on a failed read; a failure must not be read as a revocation", sweep.Left)
	}
	if got := relay.relay.hub.membersOf(workspaceRoom("ws-1")); got != 1 {
		t.Errorf("ws-1 holds %d connections after a failed sweep, want the 1 it had", got)
	}
	// And the status says so, which is what `/health` turns into `visibility: "stale"`.
	if watcher.Status().LastError == nil {
		t.Error("a failed sweep did not record an error")
	}

	// Recovery is the next tick, with no reconnect.
	store.failWorkspaces(nil)
	store.setWorkspaces("u-member")
	if sweep := watcher.Sweep(context.Background()); sweep.Left != 1 {
		t.Errorf("sweep after recovery = %+v, want the removal applied", sweep)
	}
	if watcher.Status().LastError != nil {
		t.Error("a successful sweep did not clear the recorded error")
	}
}

// One layer's failure must not postpone the other layer's removals.
//
// This is where the removal/addition asymmetry is actually spent: `ws:` and `share:` have separate
// queries and separate authorities, so a share lookup that times out is no reason to keep serving a
// workspace whose membership has just been proved gone.
func TestVisibilitySweepAppliesTheLayerThatAnswered(t *testing.T) {
	t.Parallel()

	store := newMutableStore(Fixture{})
	store.setWorkspaces("u-both", "ws-1")
	store.setShares("u-both", "m-1")
	relay, watcher := visibilityHarness(t, store)
	connectUser(t, relay, "u-both")
	conn := connFor(t, relay, "u-both")

	store.setWorkspaces("u-both")
	store.failShares(errors.New("statement timeout"))
	sweep := watcher.Sweep(context.Background())
	if sweep.Left != 1 || sweep.Failed != 1 {
		t.Errorf("sweep = %+v, want the workspace removal applied and the share layer reported failed", sweep)
	}
	if relay.relay.hub.in(conn, workspaceRoom("ws-1")) {
		t.Error("the workspace removal was suppressed by the other layer's failure")
	}
	if !relay.relay.hub.in(conn, shareRoom("m-1")) {
		t.Error("the share room was dropped on a failed read")
	}
}

// A departure is announced to the workspaces the connection holds **now**.
//
// Before re-derivation the connect-time set and the current set were the same, so nothing
// distinguished them. They are no longer the same, and the connect-time set is the wrong one: a
// `registry.user.offline` addressed to a workspace this user was removed from would hand a presence
// transition to people the sweep had just spent two queries taking it away from.
func TestOfflineIsAnnouncedToTheRoomsHeldAtDeparture(t *testing.T) {
	t.Parallel()

	store := newMutableStore(Fixture{})
	store.setWorkspaces("u-mover", "ws-1")
	store.setWorkspaces("u-watcher", "ws-1")
	relay, watcher := visibilityHarness(t, store)

	watching := connectUser(t, relay, "u-watcher")
	watching.expectEvent(time.Second, "registry") // its own registry.user.online
	mover := connectUser(t, relay, "u-mover")
	watching.expectEvent(time.Second, "registry") // registry.user.online for u-mover

	store.setWorkspaces("u-mover")
	watcher.Sweep(context.Background())

	_ = mover.socket.CloseNow()
	// Nothing at all: the mover left ws-1 before disconnecting, so ws-1 is not told they went
	// offline. A relay reading the connect-time list would emit here.
	watching.expectNoEvent(300 * time.Millisecond)
}

// The layer table in visibility.go must produce exactly the rooms registry_rooms.go's handshake
// path produces.
//
// A layer added to Visibility without a matching entry in visibilityLayers is a room that is joined
// at the handshake and never re-derived -- the original defect, reintroduced for one prefix and
// invisible everywhere else. Asserted by running both over the same fixture rather than by reading
// the two lists side by side.
func TestVisibilityLayersCoverEveryVisibilityRoom(t *testing.T) {
	t.Parallel()

	fixture := Fixture{
		Shares: []FixtureShare{
			{MachineID: "m-1", UserID: "u-1", Role: ShareCollaborator},
			{MachineID: "m-2", UserID: "u-1", Role: ShareObserver},
		},
		WorkspaceMembers: []FixtureMember{
			{WorkspaceID: "ws-1", UserID: "u-1", Role: RoleViewer},
			{WorkspaceID: "ws-2", UserID: "u-1", Role: RoleAdmin},
		},
	}
	store := NewFixtureStore(fixture)
	ctx := context.Background()

	visibility, err := readVisibility(ctx, store, "u-1")
	if err != nil {
		t.Fatalf("readVisibility: %v", err)
	}
	atHandshake := map[string]bool{}
	for _, room := range visibilityRooms(visibility) {
		atHandshake[room] = true
	}

	fromLayers := map[string]bool{}
	for _, layer := range visibilityLayers {
		ids, err := layer.list(ctx, store, "u-1")
		if err != nil {
			t.Fatalf("layer %q: %v", layer.prefix, err)
		}
		for _, id := range ids {
			room := layer.room(id)
			if !strings.HasPrefix(room, layer.prefix) {
				t.Errorf("layer %q builds room %q, which it would not reconcile", layer.prefix, room)
			}
			fromLayers[room] = true
		}
	}

	if len(atHandshake) == 0 {
		t.Fatal("the fixture produced no visibility rooms, so this proves nothing")
	}
	for room := range atHandshake {
		if !fromLayers[room] {
			t.Errorf("room %q is joined at the handshake and no layer re-derives it", room)
		}
	}
	for room := range fromLayers {
		if !atHandshake[room] {
			t.Errorf("layer produces room %q, which the handshake never joins", room)
		}
	}
}

// A watcher with no server is refused rather than built and left to panic on its first tick.
func TestVisibilityWatcherNeedsAServer(t *testing.T) {
	t.Parallel()
	if _, err := NewVisibilityWatcher(VisibilityConfig{}); err == nil {
		t.Fatal("a watcher with no server was accepted")
	}
}

// Run sweeps on its interval, and stops when the context is cancelled.
//
// The one case that exercises the timer at all; everything above calls Sweep directly so the
// assertions are about the diff rather than about scheduling.
func TestVisibilityWatcherRunSweepsOnItsInterval(t *testing.T) {
	t.Parallel()

	store := newMutableStore(Fixture{})
	store.setWorkspaces("u-member", "ws-1")
	relay, _ := visibilityHarness(t, store)
	watcher, err := NewVisibilityWatcher(VisibilityConfig{Server: relay.relay, Interval: 20 * time.Millisecond})
	if err != nil {
		t.Fatalf("cannot build a watcher: %v", err)
	}
	connectUser(t, relay, "u-member")

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go watcher.Run(ctx)

	store.setWorkspaces("u-member")
	deadline := time.Now().Add(3 * time.Second)
	for relay.relay.hub.membersOf(workspaceRoom("ws-1")) != 0 {
		if time.Now().After(deadline) {
			t.Fatal("the running watcher never applied the removal")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// A sweep must not put a torn-down connection back into a room.
//
// The sweep snapshots connections, reads the database -- bounded, but not instant -- and then
// joins. A teardown that completes in that window would otherwise be undone by the join, and
// nothing would ever undo it again: the teardown runs once, and the only place a later sweep looks
// for connections is `user:<id>`, which the teardown cleared. The result is a dead connection
// wedged in a room map for the life of the process, and a member count no operator can use.
//
// Found by an independent review of this change, not by a test that existed.
func TestVisibilitySweepDoesNotResurrectATornDownConnection(t *testing.T) {
	t.Parallel()

	store := newMutableStore(Fixture{})
	store.setWorkspaces("u-going", "ws-1")
	relay, watcher := visibilityHarness(t, store)
	connectUser(t, relay, "u-going")
	conn := connFor(t, relay, "u-going")

	// The teardown, in full, exactly as the read loop's deferred remove runs it. The sweep below
	// still holds the pointer it snapshotted before this.
	relay.relay.hub.remove(conn)
	if got := relay.relay.hub.membersOf(workspaceRoom("ws-1")); got != 0 {
		t.Fatalf("the teardown left %d connections in ws-1", got)
	}

	// A sweep driven with the stale snapshot: the store still says this user belongs to ws-1, so a
	// hub that re-joined unconditionally would put the dead connection back.
	left, joined, err := watcher.sweepUser(context.Background(), "u-going", []*Conn{conn})
	if err != nil {
		t.Fatalf("sweepUser: %v", err)
	}
	if joined != 0 || left != 0 {
		t.Errorf("sweeping a removed connection changed %d joins and %d leaves, want none", joined, left)
	}
	if got := relay.relay.hub.membersOf(workspaceRoom("ws-1")); got != 0 {
		t.Fatalf("the sweep put a torn-down connection back into ws-1 (%d members)", got)
	}
}
