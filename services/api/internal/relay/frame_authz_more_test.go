package relay

import (
	"context"
	"encoding/json"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// The second half of frame_authz_test.go: the legitimate traffic the route rules must keep
// delivering, and the edges of the per-connection caches. Split out so neither file is one long
// serial worker in CI.

// --- legitimate targeted traffic -------------------------------------------------------------

// expectCiphertext reads the next frame a client receives, skipping any non-frame event, and fails
// unless its ciphertext is want.
func expectCiphertext(t *testing.T, c *client, want string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		envelope := c.next(time.Until(deadline))
		if envelope.Type != "frame" {
			continue
		}
		var delivered RelayFrame
		if err := json.Unmarshal(envelope.Data, &delivered); err != nil {
			t.Fatalf("cannot read the frame %s: %v", envelope.Data, err)
		}
		if delivered.Ciphertext != want {
			t.Fatalf("received %q, want %q", delivered.Ciphertext, want)
		}
		return
	}
	t.Fatalf("never received %q", want)
}

// TestAnUnsharedMachinesOwnerStillGetsTargetedReplies is a guard case, and the hardest regression
// to see: every other fixture machine here is `shared`, and the sharing switch short-circuits the
// lattice for everybody *but* the owner. A recipient rule that read the switch before ownership
// would silence every reply a daemon sends its own owner -- which is every reply on a machine that
// has never been shared, i.e. the default state of every machine.
func TestAnUnsharedMachinesOwnerStillGetsTargetedReplies(t *testing.T) {
	t.Parallel()
	h := newHarness(t, Fixture{
		Machines: []FixtureMachine{{ID: testMachine, OwnerUserID: testOwner}},
		Sessions: []FixtureSession{{ID: testSession, MachineID: testMachine}},
	}, nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")

	reply := sessionFrame("to-the-owner")
	reply["targetUserId"] = testOwner
	machine.sendJSON("frame", "", reply)
	expectCiphertext(t, owner, "to-the-owner")

	machine.sendJSON("signal", "", map[string]any{
		"type": "relay.signal", "machineId": testMachine, "peerId": "p-1", "targetUserId": testOwner,
		"body": map[string]any{"kind": "answer", "sdp": "v=0"},
	})
	if envelope := owner.next(5 * time.Second); envelope.Type != "signal" {
		t.Fatalf("the owner of an unshared machine did not get its answer, got %+v", envelope)
	}
}

// TestAWorkspaceMemberReachesTheMachineThroughTheGrid is a guard case for the other lattice route a
// recipient can hold: no share, only a workspace membership that the machine's (default) role grid
// turns into read access.
func TestAWorkspaceMemberReachesTheMachineThroughTheGrid(t *testing.T) {
	t.Parallel()
	h := newHarness(t, Fixture{
		Machines:         []FixtureMachine{{ID: testMachine, OwnerUserID: testOwner, WorkspaceID: "ws-1", Shared: true}},
		Sessions:         []FixtureSession{{ID: testSession, MachineID: testMachine}},
		WorkspaceMembers: []FixtureMember{{WorkspaceID: "ws-1", UserID: testUnentitled, Role: RoleMember}},
	}, nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	member := h.dial(t)
	member.hello(h.token(t, tokens.KindUser, testUnentitled), "h")

	reply := sessionFrame("to-a-member")
	reply["targetUserId"] = testUnentitled
	machine.sendJSON("frame", "", reply)
	expectCiphertext(t, member, "to-a-member")
}

// TestARefusalNamingAnUnknownSessionStillReachesTheAsker is a guard case for the one shape of
// session-scoped frame that names a session with no row: the daemon's own "unknown session"
// refusal, which it seals under whatever id the client asked about and addresses to the asker. The
// broadcast of the same frame goes nowhere -- nobody can be in a room whose session has no row --
// and a frame naming *another machine's* session is refused whatever its target.
func TestARefusalNamingAnUnknownSessionStillReachesTheAsker(t *testing.T) {
	t.Parallel()
	h := newHarness(t, twoMachineFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")

	// Another machine's session, targeted at a user who can read *this* machine: refused.
	machine.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "session", "machineId": testMachine,
		"sessionId": testOtherSession, "targetUserId": testOwner, "nonce": "n", "ciphertext": "foreign",
	})
	// No row anywhere: delivered to the asker.
	machine.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "session", "machineId": testMachine,
		"sessionId": "s-never-existed", "targetUserId": testOwner, "nonce": "n", "ciphertext": "unknown-session",
	})
	expectCiphertext(t, owner, "unknown-session")
	owner.expectNothing(300 * time.Millisecond)
}

// --- revocation ------------------------------------------------------------------------------

// TestARevokedShareStopsAMachineAttachmentToo is the machine-scope twin of the session case in
// frame_authz_test.go, and goes through DeliverOrg's own resync worker rather than calling the
// resync directly -- so the `share.revoked` arm is what is under test, end to end. Exploit case.
func TestARevokedShareStopsAMachineAttachmentToo(t *testing.T) {
	t.Parallel()
	fixture := twoMachineFixture()
	fixture.Shares = []FixtureShare{{MachineID: testMachine, UserID: testUnentitled, Role: ShareObserver}}
	h := newHarness(t, fixture, nil)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go h.relay.runOrgResync(ctx)

	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	viewer := h.dial(t)
	viewer.hello(h.token(t, tokens.KindUser, testUnentitled), "h")
	if !viewer.room(map[string]string{"type": "machine.join", "machineId": testMachine}, "r1") {
		t.Fatal("machine.join was denied while shared")
	}

	if _, err := h.relay.registry.DeleteShare(context.Background(), testMachine, testUnentitled); err != nil {
		t.Fatalf("cannot delete the share: %v", err)
	}
	h.relay.DeliverOrg(OrgMessage{Kind: OrgKindShareRevoked, Revoked: &ShareRevoked{
		MachineID: testMachine, UserID: testUnentitled,
	}})
	// The daemon hears the revocation, which is also the barrier that DeliverOrg has run.
	awaitEvent(t, machine, "share.revoked")
	waitForNoRoom(t, h, connFor(t, h, testUnentitled), "machine:"+testMachine)

	viewer.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "machine", "machineId": testMachine, "nonce": "n", "ciphertext": "late",
	})
	viewer.sendJSON("signal", "", map[string]any{
		"type": "relay.signal", "machineId": testMachine, "peerId": "p-1",
		"body": map[string]any{"kind": "offer", "sdp": "v=0"},
	})
	machine.expectNothing(300 * time.Millisecond)
}

// TestARevocationDropsACachedRecipientAtOnce is the recipient cache's invalidation. Exploit case
// for the cache: a "yes" is kept for recipientTTL, and without the epoch a revoked user would keep
// receiving targeted frames for that long after the relay had been told.
func TestARevocationDropsACachedRecipientAtOnce(t *testing.T) {
	t.Parallel()
	fixture := twoMachineFixture()
	fixture.Shares = []FixtureShare{{MachineID: testMachine, UserID: testUnentitled, Role: ShareObserver}}
	h := newHarness(t, fixture, nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	grantee := h.dial(t)
	grantee.hello(h.token(t, tokens.KindUser, testUnentitled), "h")

	targeted := func(ciphertext string) map[string]any {
		return map[string]any{
			"type": "relay.frame", "scope": "machine", "machineId": testMachine,
			"targetUserId": testUnentitled, "nonce": "n", "ciphertext": ciphertext,
		}
	}
	machine.sendJSON("frame", "", targeted("while-shared"))
	expectCiphertext(t, grantee, "while-shared")

	if _, err := h.relay.registry.DeleteShare(context.Background(), testMachine, testUnentitled); err != nil {
		t.Fatalf("cannot delete the share: %v", err)
	}
	h.relay.DeliverOrg(OrgMessage{Kind: OrgKindShareRevoked, Revoked: &ShareRevoked{
		MachineID: testMachine, UserID: testUnentitled,
	}})
	awaitEvent(t, machine, "share.revoked")
	machine.sendJSON("frame", "", targeted("after-revocation"))
	grantee.expectNothing(300 * time.Millisecond)
}

// TestAReusedSessionIDReachesNoneOfTheOldViewers is session-id reuse with a viewer still attached.
// Exploit case: the old owner's viewer was authorized against the old machine, and once another
// machine claims the id its frames must not reach them through the room they still held.
func TestAReusedSessionIDReachesNoneOfTheOldViewers(t *testing.T) {
	t.Parallel()
	h := newHarness(t, twoMachineFixture(), nil)
	first := h.dial(t)
	first.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	first.sendJSON("uplink", "", map[string]any{
		"type": "uplink.session.upsert", "session": registrySession("s-moving", testMachine, "2026-08-15T11:00:00.000Z"),
	})
	first.uplinkBarrier("announce")

	viewer := h.dial(t)
	viewer.hello(h.token(t, tokens.KindUser, testOwner), "h")
	if !viewer.room(map[string]string{"type": "session.join", "sessionId": "s-moving"}, "r1") {
		t.Fatal("the owner was denied session.join")
	}

	first.sendJSON("uplink", "", map[string]any{"type": "uplink.session.removed", "sessionId": "s-moving"})
	first.uplinkBarrier("remove")
	second := h.dial(t)
	second.hello(h.token(t, tokens.KindMachine, testOtherMachine), "h")
	second.sendJSON("uplink", "", map[string]any{
		"type": "uplink.session.upsert", "session": registrySession("s-moving", testOtherMachine, "2026-08-15T11:00:01.000Z"),
	})
	second.uplinkBarrier("claim")

	second.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "session", "machineId": testOtherMachine,
		"sessionId": "s-moving", "nonce": "n", "ciphertext": "new-owner",
	})
	deadline := time.Now().Add(300 * time.Millisecond)
	for time.Now().Before(deadline) {
		select {
		case envelope := <-viewer.messages:
			if envelope.Type == "frame" {
				t.Fatalf("the old owner's viewer received the new owner's frame: %s", envelope.Data)
			}
		case <-time.After(time.Until(deadline)):
		}
	}
}

// TestAReclaimedSessionIsInertForViewersWhoJoinedTheOldOwner is the same case where the removal
// happened somewhere this node could not evict from: the row is removed and re-claimed underneath a
// viewer who still holds the room. Exploit case. Delivery is scoped to the machine each viewer joined
// against, so the new owner's frames reach nobody who joined the old one -- with no re-check needed.
func TestAReclaimedSessionIsInertForViewersWhoJoinedTheOldOwner(t *testing.T) {
	t.Parallel()
	h := newHarness(t, twoMachineFixture(), nil)
	viewer := h.dial(t)
	viewer.hello(h.token(t, tokens.KindUser, testOwner), "h")
	if !viewer.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1") {
		t.Fatal("session.join was denied")
	}
	reclaim(t, h, testSession, testMachine, testOtherMachine)

	newOwner := h.dial(t)
	newOwner.hello(h.token(t, tokens.KindMachine, testOtherMachine), "h")
	newOwner.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "session", "machineId": testOtherMachine,
		"sessionId": testSession, "nonce": "n", "ciphertext": "new-owner",
	})
	viewer.expectNothing(300 * time.Millisecond)
}

// TestAScopedFanoutFromAnotherNodeReachesOnlyMatchingViewers is the receiving half of the same rule
// across nodes, driven through deliverFanout directly so it runs without a Redis. Exploit case: a
// node that delivered a `session:` fan-out to the whole room would hand another node's reclaimed
// session to viewers who joined the old owner.
func TestAScopedFanoutFromAnotherNodeReachesOnlyMatchingViewers(t *testing.T) {
	t.Parallel()
	h := newHarness(t, twoMachineFixture(), func(config *Config) {
		config.Cluster = NewCluster(ClusterConfig{NodeID: "this-node"})
	})
	viewer := h.dial(t)
	viewer.hello(h.token(t, tokens.KindUser, testOwner), "h")
	if !viewer.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1") {
		t.Fatal("session.join was denied")
	}
	payload := func(ciphertext string) []byte {
		return event("frame", RelayFrame{
			Type: "relay.frame", Scope: ScopeSession, MachineID: testOtherMachine,
			SessionID: pointer(testSession), Nonce: "n", Ciphertext: ciphertext,
		})
	}
	h.relay.deliverFanout(FanoutMessage{
		Node: "other-node", Rooms: []string{"session:" + testSession},
		Payload: payload("from-the-new-owner"), Machine: testOtherMachine,
	})
	h.relay.deliverFanout(FanoutMessage{
		Node: "other-node", Rooms: []string{"session:" + testSession},
		Payload: payload("from-the-machine-it-joined"), Machine: testMachine,
	})
	expectCiphertext(t, viewer, "from-the-machine-it-joined")
}

// TestARevocationFromTheRelaysOwnRoutesReachesLiveAttachments covers the revocations that never go
// through DeliverOrg: the relay's own permission and sharing routes and its share sweep all revoke
// by announcing `share.revoked` to the daemon through emitToUplink. Exploit case: without the resync
// queued there, the revoked viewer's attachment kept working until the next visibility sweep.
func TestARevocationFromTheRelaysOwnRoutesReachesLiveAttachments(t *testing.T) {
	t.Parallel()
	fixture := twoMachineFixture()
	fixture.Shares = []FixtureShare{{MachineID: testMachine, UserID: testUnentitled, Role: ShareObserver}}
	h := newHarness(t, fixture, nil)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go h.relay.runOrgResync(ctx)

	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	viewer := h.dial(t)
	viewer.hello(h.token(t, tokens.KindUser, testUnentitled), "h")
	if !viewer.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1") {
		t.Fatal("session.join was denied while shared")
	}
	targeted := map[string]any{
		"type": "relay.frame", "scope": "machine", "machineId": testMachine,
		"targetUserId": testUnentitled, "nonce": "n", "ciphertext": "warm",
	}
	machine.sendJSON("frame", "", targeted)
	expectCiphertext(t, viewer, "warm")

	if _, err := h.relay.registry.DeleteShare(context.Background(), testMachine, testUnentitled); err != nil {
		t.Fatalf("cannot delete the share: %v", err)
	}
	h.relay.emitToUplink(testMachine, machineRevokedEvent, ShareRevoked{MachineID: testMachine, UserID: testUnentitled})
	awaitEvent(t, machine, "share.revoked")
	waitForNoRoom(t, h, connFor(t, h, testUnentitled), "session:"+testSession)

	targeted["ciphertext"] = "after"
	machine.sendJSON("frame", "", targeted)
	machine.sendJSON("frame", "", sessionFrame("broadcast-after"))
	viewer.expectNothing(300 * time.Millisecond)
}

// awaitEvent reads pushed events until one of wantType arrives, skipping presence and registry
// traffic that a case does not assert on.
func awaitEvent(t *testing.T, c *client, wantType string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if envelope := c.nextEvent(time.Until(deadline)); envelope.Type == wantType {
			return
		}
	}
	t.Fatalf("no %q event arrived", wantType)
}

// reclaim moves a session row from one machine to another the only way the store allows: removed by
// its owner, then written fresh by the other.
func reclaim(t *testing.T, h *harness, sessionID, from, to string) {
	t.Helper()
	ctx := context.Background()
	if removed, err := h.relay.registry.RemoveSession(ctx, sessionID, from); err != nil || !removed {
		t.Fatalf("cannot remove the session: %v %v", removed, err)
	}
	if written, err := h.relay.registry.UpsertSession(ctx, RegistrySession{
		SessionID: sessionID, MachineID: to, State: "alive", Status: "running",
		EncryptedMeta: "blob", UpdatedAt: "2026-08-15T11:00:00.000Z",
	}); err != nil || !written {
		t.Fatalf("cannot re-claim the session: %v %v", written, err)
	}
}

// --- the caches' own edges -------------------------------------------------------------------

// TestARecheckDoesNotUndoAJoinThatHappenedSinceItsRead is the re-check's race, at the hub where
// it is decided: the re-check reads the store with the lock released, and a `session.join` that
// re-authorized the room in between must survive a verdict about the join before it.
func TestARecheckDoesNotUndoAJoinThatHappenedSinceItsRead(t *testing.T) {
	t.Parallel()
	hub := NewHub()
	conn := &Conn{rooms: map[string]struct{}{}}

	// A join whose read predates the re-check's is judged by it -- even when it is *applied* after
	// the re-check started, which is the attach retry that read before a revocation.
	early := hub.ticket()
	cutoff := hub.ticket()
	hub.joinAttachment(conn, "session:s-1", "m-1", early)
	if !hub.leaveAttachment(conn, "session:s-1", "m-1", cutoff) {
		t.Fatal("a join authorized before the re-check's read survived it")
	}

	// A join whose read came after the re-check's carries the fresher verdict and must survive.
	cutoff = hub.ticket()
	hub.joinAttachment(conn, "session:s-1", "m-1", hub.ticket())
	if hub.leaveAttachment(conn, "session:s-1", "m-1", cutoff) {
		t.Fatal("a stale verdict undid a newer join")
	}
	if !hub.in(conn, "session:s-1") {
		t.Fatal("the re-joined room is gone")
	}
	// And a verdict about another machine never leaves it.
	if hub.leaveAttachment(conn, "session:s-1", "m-2", hub.ticket()) {
		t.Fatal("a verdict about another machine left the room")
	}
}

// TestAFloodOfUnknownSessionsDoesNotStarveTheMachinesOwnTraffic is the miss budget's other side.
// Guard case: a reader can make a daemon name arbitrary session ids, and spending the whole budget
// must not cost the machine its own sessions' frames or its targeted replies.
func TestAFloodOfUnknownSessionsDoesNotStarveTheMachinesOwnTraffic(t *testing.T) {
	t.Parallel()
	h := newHarness(t, granteeFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	grantee := h.dial(t)
	grantee.hello(h.token(t, tokens.KindUser, testGrantee), "h")

	for i := 0; i < 2*int(missBurst); i++ {
		machine.sendJSON("frame", "", map[string]any{
			"type": "relay.frame", "scope": "session", "machineId": testMachine,
			"sessionId": fmt.Sprintf("s-flood-%d", i), "nonce": "n", "ciphertext": "x",
		})
	}
	machine.uplinkBarrier("drain-the-flood")

	// A session this machine announces now: recorded on the upsert, no read needed.
	machine.sendJSON("uplink", "", map[string]any{
		"type": "uplink.session.upsert", "session": registrySession("s-after-flood", testMachine, "2026-08-15T11:00:00.000Z"),
	})
	machine.uplinkBarrier("announce")
	if !owner.room(map[string]string{"type": "session.join", "sessionId": "s-after-flood"}, "r1") {
		t.Fatal("the announced session was not joinable")
	}
	machine.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "session", "machineId": testMachine,
		"sessionId": "s-after-flood", "nonce": "n", "ciphertext": "own-session",
	})
	expectCiphertext(t, owner, "own-session")

	// A recipient it has never addressed: a separate budget, still full.
	machine.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "machine", "machineId": testMachine,
		"targetUserId": testGrantee, "nonce": "n", "ciphertext": "reply",
	})
	expectCiphertext(t, grantee, "reply")
}

// countingStore counts the per-frame reads the route cache is meant to make rare.
type countingStore struct {
	*FixtureStore
	sessionReads atomic.Int64
}

func (c *countingStore) FindSession(ctx context.Context, sessionID string) (Session, error) {
	c.sessionReads.Add(1)
	return c.FixtureStore.FindSession(ctx, sessionID)
}

// TestAMachineCannotTurnFramesIntoStoreReads bounds what a peer-chosen key costs. A machine naming a
// fresh session id on every frame used to cost nothing (nothing was checked); a naive check would
// make it one store read per frame. The cache plus the miss budget keep it to the budget.
func TestAMachineCannotTurnFramesIntoStoreReads(t *testing.T) {
	t.Parallel()
	fixture := testFixture()
	store := &countingStore{FixtureStore: NewFixtureStore(fixture)}
	h := newHarness(t, fixture, func(config *Config) {
		config.Store = store
		config.Registry = store.Registry()
	})
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")

	const frames = 1000
	for i := 0; i < frames; i++ {
		machine.sendJSON("frame", "", map[string]any{
			"type": "relay.frame", "scope": "session", "machineId": testMachine,
			"sessionId": fmt.Sprintf("s-random-%d", i), "nonce": "n", "ciphertext": "x",
		})
	}
	// Its own session, over and over: one read, then cached.
	for i := 0; i < frames; i++ {
		machine.sendJSON("frame", "", sessionFrame("x"))
	}
	machine.uplinkBarrier("drain")
	// The burst, plus whatever the refill granted while the frames were being read -- generously,
	// since a loaded CI host can take a while over a thousand frames.
	if got := store.sessionReads.Load(); got > int64(missBurst)+int64(missRate)*5 {
		t.Fatalf("%d frames cost %d session reads; the miss budget is not holding", 2*frames, got)
	}
}

// TestABroadcastToARemovedSessionReachesNoLeftoverViewer is the reason a broadcast naming a session
// with no row can be allowed. Exploit case. After a removal on another node, this node's viewers keep
// the room -- and any machine can name the now-free id, because "no row" has no owner to compare
// against. Delivery scoped to the machine each viewer joined against is what keeps it empty.
func TestABroadcastToARemovedSessionReachesNoLeftoverViewer(t *testing.T) {
	t.Parallel()
	h := newHarness(t, twoMachineFixture(), nil)
	viewer := h.dial(t)
	viewer.hello(h.token(t, tokens.KindUser, testOwner), "h")
	if !viewer.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1") {
		t.Fatal("session.join was denied")
	}
	// Removed underneath the room, as another node's uplink would: no local eviction runs here.
	if removed, err := h.relay.registry.RemoveSession(context.Background(), testSession, testMachine); err != nil || !removed {
		t.Fatalf("cannot remove the session: %v %v", removed, err)
	}
	other := h.dial(t)
	other.hello(h.token(t, tokens.KindMachine, testOtherMachine), "h")
	other.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "session", "machineId": testOtherMachine,
		"sessionId": testSession, "nonce": "n", "ciphertext": "into-a-leftover-room",
	})
	viewer.expectNothing(300 * time.Millisecond)
}

// TestAReclaimedSessionIsInertAcrossNodes is the two-node form of the reclaim case: the viewer is on
// node B, joined under the old owner, and the new owner's frame is published from node A. Exploit
// case; needs CADRE_RELAY_TEST_REDIS_URL and is skipped without it, like every two-node case.
func TestAReclaimedSessionIsInertAcrossNodes(t *testing.T) {
	cluster := newClusterHarness(t, twoMachineFixture(), 2)
	nodeA, nodeB := cluster.node(0), cluster.node(1)

	viewer := nodeB.dial(t)
	viewer.hello(nodeB.token(t, "user", testOwner), "hu")
	if !viewer.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1") {
		t.Fatal("session.join was denied on node B")
	}
	reclaim(t, nodeA, testSession, testMachine, testOtherMachine)

	newOwner := nodeA.dial(t)
	newOwner.hello(nodeA.token(t, "machine", testOtherMachine), "hm")
	// A viewer of the new owner, also on node B, is the proof that the bus is carrying the frame and
	// that the old owner's viewer's silence is scoping rather than a dead link.
	current := nodeB.dial(t)
	current.hello(nodeB.token(t, "user", testOtherOwner), "hc")
	if !current.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r2") {
		t.Fatal("the new owner was denied session.join on node B")
	}
	newOwner.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "session", "machineId": testOtherMachine,
		"sessionId": testSession, "nonce": "n", "ciphertext": "new-owner",
	})
	expectCiphertext(t, current, "new-owner")
	viewer.expectNothing(300 * time.Millisecond)
}

// TestATargetedFrameNamingAReclaimedSessionIsRefused pins the one place a stale ownership verdict
// would still matter: a targeted frame is addressed to a user room, which no session scoping filters.
// Exploit case. The machine that removed a session must not keep naming it once another claims it.
func TestATargetedFrameNamingAReclaimedSessionIsRefused(t *testing.T) {
	t.Parallel()
	h := newHarness(t, twoMachineFixture(), nil)
	first := h.dial(t)
	first.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	first.sendJSON("uplink", "", map[string]any{
		"type": "uplink.session.upsert", "session": registrySession("s-moving", testMachine, "2026-08-15T11:00:00.000Z"),
	})
	first.uplinkBarrier("announce") // "owned" is now cached, without a read
	first.sendJSON("uplink", "", map[string]any{"type": "uplink.session.removed", "sessionId": "s-moving"})
	first.uplinkBarrier("remove")
	if written, err := h.relay.registry.UpsertSession(context.Background(), RegistrySession{
		SessionID: "s-moving", MachineID: testOtherMachine, State: "alive", Status: "running",
		EncryptedMeta: "blob", UpdatedAt: "2026-08-15T11:00:01.000Z",
	}); err != nil || !written {
		t.Fatalf("cannot re-claim the session: %v %v", written, err)
	}
	first.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "session", "machineId": testMachine, "sessionId": "s-moving",
		"targetUserId": testOwner, "nonce": "n", "ciphertext": "stale-owner",
	})
	deadline := time.Now().Add(300 * time.Millisecond)
	for time.Now().Before(deadline) {
		select {
		case envelope := <-owner.messages:
			if envelope.Type == "frame" {
				t.Fatalf("a targeted frame naming a reclaimed session was delivered: %s", envelope.Data)
			}
		case <-time.After(time.Until(deadline)):
		}
	}
}

// --- round three: the join race, other nodes, mixed versions --------------------------------

// racingShareStore answers one share read and then lets a revocation land, exactly between a join's
// authorizing read and the join itself.
type racingShareStore struct {
	*FixtureStore
	onRead func()
	once   atomic.Bool
}

func (r *racingShareStore) FindShare(ctx context.Context, machineID, userID string) (ShareRole, error) {
	role, err := r.FixtureStore.FindShare(ctx, machineID, userID)
	if r.onRead != nil && r.once.CompareAndSwap(false, true) {
		r.onRead()
	}
	return role, err
}

// TestAJoinThatRacesARevocationIsRefused is the in-flight join. Exploit case: the join read "shared",
// the revocation committed and was announced, and only then was the join applied -- after any re-check
// could have seen it. It must answer `false` and hold nothing.
func TestAJoinThatRacesARevocationIsRefused(t *testing.T) {
	t.Parallel()
	fixture := twoMachineFixture()
	fixture.Shares = []FixtureShare{{MachineID: testMachine, UserID: testUnentitled, Role: ShareObserver}}
	store := &racingShareStore{FixtureStore: NewFixtureStore(fixture)}
	h := newHarness(t, fixture, func(config *Config) {
		config.Store = store
		config.Registry = store.Registry()
	})
	store.onRead = func() {
		_, _ = h.relay.registry.DeleteShare(context.Background(), testMachine, testUnentitled)
		h.relay.entitlementsMayHaveNarrowed(testUnentitled)
	}

	viewer := h.dial(t)
	viewer.hello(h.token(t, tokens.KindUser, testUnentitled), "h")
	if viewer.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1") {
		t.Fatal("a join authorized across a revocation was admitted")
	}
	if h.relay.hub.in(connFor(t, h, testUnentitled), "session:"+testSession) {
		t.Fatal("the refused join still holds the room")
	}
}

// TestARevocationAnnouncedByAnotherNodeReachesThisOne is the cross-node half of the relay's own
// routes: they announce `share.revoked` to the daemon's uplink room and nothing else, so this node
// sees only that frame arriving over the bus. Exploit case.
func TestARevocationAnnouncedByAnotherNodeReachesThisOne(t *testing.T) {
	t.Parallel()
	fixture := twoMachineFixture()
	fixture.Shares = []FixtureShare{{MachineID: testMachine, UserID: testUnentitled, Role: ShareObserver}}
	h := newHarness(t, fixture, func(config *Config) {
		config.Cluster = NewCluster(ClusterConfig{NodeID: "this-node"})
	})
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go h.relay.runOrgResync(ctx)

	viewer := h.dial(t)
	viewer.hello(h.token(t, tokens.KindUser, testUnentitled), "h")
	if !viewer.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1") {
		t.Fatal("session.join was denied while shared")
	}
	if _, err := h.relay.registry.DeleteShare(context.Background(), testMachine, testUnentitled); err != nil {
		t.Fatalf("cannot delete the share: %v", err)
	}
	before := h.relay.routeEpochs.load(testUnentitled)
	h.relay.deliverFanout(FanoutMessage{
		Node: "other-node", Rooms: []string{uplinkRoom(testMachine)},
		Payload: event(machineRevokedEvent, ShareRevoked{MachineID: testMachine, UserID: testUnentitled}),
	})
	waitForNoRoom(t, h, connFor(t, h, testUnentitled), "session:"+testSession)
	if h.relay.routeEpochs.load(testUnentitled) == before {
		t.Fatal("the recipient cache was not voided for the revoked user")
	}
}

// TestASessionFrameFromAnOlderNodeIsStillScoped is the rolling-deploy case: a node that predates
// FanoutMessage.Machine publishes session frames without it. Exploit case for the window in which
// both versions run: the frame's own machineId scopes it.
func TestASessionFrameFromAnOlderNodeIsStillScoped(t *testing.T) {
	t.Parallel()
	h := newHarness(t, twoMachineFixture(), func(config *Config) {
		config.Cluster = NewCluster(ClusterConfig{NodeID: "this-node"})
	})
	viewer := h.dial(t)
	viewer.hello(h.token(t, tokens.KindUser, testOwner), "h")
	if !viewer.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1") {
		t.Fatal("session.join was denied")
	}
	frame := func(machineID, ciphertext string) []byte {
		return event("frame", RelayFrame{
			Type: "relay.frame", Scope: ScopeSession, MachineID: machineID,
			SessionID: pointer(testSession), Nonce: "n", Ciphertext: ciphertext,
		})
	}
	for _, payload := range [][]byte{frame(testOtherMachine, "old-node-foreign"), frame(testMachine, "old-node-own")} {
		h.relay.deliverFanout(FanoutMessage{Node: "old-node", Rooms: []string{"session:" + testSession}, Payload: payload})
	}
	expectCiphertext(t, viewer, "old-node-own")
}

// TestARejoinAfterAReclaimMovesTheViewerToTheNewMachine is the bookkeeping half of a reclaim. Guard
// case: a viewer who can read both machines re-joins the id under its new owner, and the old owner
// must be told the viewer left -- otherwise it keeps a ghost attachment and the new one never hears
// of the arrival.
func TestARejoinAfterAReclaimMovesTheViewerToTheNewMachine(t *testing.T) {
	t.Parallel()
	fixture := twoMachineFixture()
	fixture.Shares = []FixtureShare{{MachineID: testOtherMachine, UserID: testOwner, Role: ShareObserver}}
	h := newHarness(t, fixture, nil)
	oldOwner := h.dial(t)
	oldOwner.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	viewer := h.dial(t)
	viewer.hello(h.token(t, tokens.KindUser, testOwner), "h")
	if !viewer.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1") {
		t.Fatal("session.join was denied")
	}
	reclaim(t, h, testSession, testMachine, testOtherMachine)
	if !viewer.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r2") {
		t.Fatal("the re-join under the new owner was denied")
	}
	awaitEvent(t, oldOwner, "viewer.left")
}
