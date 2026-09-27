package relay

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// This file is the authorization half of the forwarding path: which machine and which session a
// routed frame is allowed to name.
//
// # What was wrong
//
// `onMachineFrame` checked that a frame's `machineId` was the sender's own, and then built the
// destination room from the frame's *session* id -- a value no rule compared against the machine it
// claims to run on. `onUserFrame` checked that the sender held `frame.Room(frame.MachineID)`, which
// is `machine:<machineId>` for a machine-scoped frame (a room no user socket ever joins) and
// `session:<sessionId>` for a session-scoped one, with `machineId` never consulted at all. And
// `UpsertSession`'s reparent refusal closes the only path by which the two could have been kept in
// step some other way, which is why the gap was reachable rather than theoretical.
//
// So two things are asserted here, one per direction:
//
//   - a machine may only address sessions that belong to *it*;
//   - a viewer may only address a machine it holds a grant on, on either scope.
//
// # Two kinds of case, and which is which
//
// An **exploit case** fails on the code before the fix and passes after. A **guard case** passes on
// both: it pins legitimate traffic the fix must not drop, or a direction that was already right, so
// that a later "simplification" of the rule is caught. Each case's comment says which it is. Every
// case asserts on the *outcome* -- what a socket did or did not receive -- rather than on a
// predicate, so a refactor that keeps the rule keeps the test.

// TestAMachineFrameCannotAddressAnotherMachinesSession is the cross-account session injection.
// Exploit case.
//
// Machine B is enrolled under a different account and names machine A's session in a session-scoped
// frame. The relay used to deliver it: `frame.Room(conn.principal.ID)` returns `session:<id>` for a
// session scope, and the session id came from the payload. Machine A's viewers -- everybody attached
// to that session -- therefore received a frame produced by a host they never attached to, in the
// room whose membership is the only thing telling them which machine is speaking.
func TestAMachineFrameCannotAddressAnotherMachinesSession(t *testing.T) {
	t.Parallel()
	h := newHarness(t, twoMachineFixture(), nil)

	victim := h.dial(t)
	victim.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	viewer := h.dial(t)
	viewer.hello(h.token(t, tokens.KindUser, testOwner), "h")
	if !viewer.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1") {
		t.Fatal("the owner was denied session.join")
	}

	attacker := h.dial(t)
	attacker.hello(h.token(t, tokens.KindMachine, testOtherMachine), "h")
	attacker.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "session", "machineId": testOtherMachine,
		"sessionId": testSession, "nonce": "n", "ciphertext": "injected",
	})

	// The legitimate frame that follows is what makes this an assertion rather than a timeout: a
	// relay that dropped the injection *and* stopped forwarding would pass a bare `expectNothing`.
	victim.sendJSON("frame", "", sessionFrame("genuine"))
	envelope := viewer.next(5 * time.Second)
	if envelope.Type != "frame" {
		t.Fatalf("expected the machine's own frame, got %+v", envelope)
	}
	var delivered RelayFrame
	if err := json.Unmarshal(envelope.Data, &delivered); err != nil {
		t.Fatalf("cannot read the frame %s: %v", envelope.Data, err)
	}
	if delivered.Ciphertext != "genuine" {
		t.Fatalf("the injected frame was delivered: ciphertext = %q", delivered.Ciphertext)
	}
	viewer.expectNothing(300 * time.Millisecond)
}

// TestAMachineFrameCannotAddressAnotherMachinesMachineScope is the same question on a machine
// scope, with the frame's session id left off entirely. Guard case.
//
// Kept separate from the case above because the two arms of `RelayFrame.Room` are separate code
// paths and only one of them was ever the obvious hole. A session-scoped frame names the session
// room; a machine-scoped one names `machine:<the authenticated machine>` -- so this direction was
// *already* correct, and this case is the regression guard that says so.
func TestAMachineFrameCannotAddressAnotherMachinesMachineScope(t *testing.T) {
	t.Parallel()
	h := newHarness(t, twoMachineFixture(), nil)

	victim := h.dial(t)
	victim.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	viewer := h.dial(t)
	viewer.hello(h.token(t, tokens.KindUser, testOwner), "h")
	if !viewer.room(map[string]string{"type": "machine.join", "machineId": testMachine}, "r1") {
		t.Fatal("the owner was denied machine.join")
	}

	attacker := h.dial(t)
	attacker.hello(h.token(t, tokens.KindMachine, testOtherMachine), "h")
	// The frame names the *victim* machine while the connection authenticated as the other one, so
	// the existing `machineId != conn.principal.ID` rule is what has to drop it.
	attacker.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "machine", "machineId": testMachine,
		"nonce": "n", "ciphertext": "injected",
	})

	victim.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "machine", "machineId": testMachine,
		"nonce": "n", "ciphertext": "genuine",
	})
	envelope := viewer.next(5 * time.Second)
	var delivered RelayFrame
	if err := json.Unmarshal(envelope.Data, &delivered); err != nil {
		t.Fatalf("cannot read the frame %s: %v", envelope.Data, err)
	}
	if delivered.Ciphertext != "genuine" {
		t.Fatalf("a machine-scoped frame claiming another machine was delivered: %q", delivered.Ciphertext)
	}
	viewer.expectNothing(300 * time.Millisecond)
}

// TestAMachineFrameCannotReachAUserTheFrameWasNotGrantedFor is the targeted half. Exploit case.
//
// `targetUserId` bypasses every room: `fanoutTargeted` addresses `user:<id>`, which every user
// socket joins at the handshake. So a machine could seal a frame at any user id it could guess --
// including one enrolled under a different account, who holds no share, no membership and no
// session on this host. The recipient's client cannot check this for itself: the frame is sealed
// against a key that user may never have been given, and `senderUserId` is relay-stamped, so the
// delivery is indistinguishable from one the relay authorized.
func TestAMachineFrameCannotReachAUserTheFrameWasNotGrantedFor(t *testing.T) {
	t.Parallel()
	h := newHarness(t, twoMachineFixture(), nil)

	stranger := h.dial(t)
	stranger.hello(h.token(t, tokens.KindUser, testUnentitled), "h")

	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	machine.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "machine", "machineId": testMachine,
		"targetUserId": testUnentitled, "nonce": "n", "ciphertext": "unsolicited",
	})
	stranger.expectNothing(300 * time.Millisecond)

	// The entitled recipient still gets one, so this is a filter rather than a blanket refusal of
	// targeted delivery.
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	machine.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "machine", "machineId": testMachine,
		"targetUserId": testOwner, "nonce": "n", "ciphertext": "granted",
	})
	envelope := owner.next(5 * time.Second)
	var delivered RelayFrame
	if err := json.Unmarshal(envelope.Data, &delivered); err != nil {
		t.Fatalf("cannot read the frame %s: %v", envelope.Data, err)
	}
	if delivered.Ciphertext != "granted" {
		t.Fatalf("the entitled recipient did not receive its frame: %q", delivered.Ciphertext)
	}
}

// TestAMachineSignalCannotReachAUserTheSignalWasNotGrantedFor is the same rule for `signal`.
// Exploit case.
//
// Signals never broadcast -- a machine signal without a target is dropped -- so this is the only
// path a machine's signal has, and it is addressed the same way a targeted frame is.
func TestAMachineSignalCannotReachAUserTheSignalWasNotGrantedFor(t *testing.T) {
	t.Parallel()
	h := newHarness(t, twoMachineFixture(), nil)

	stranger := h.dial(t)
	stranger.hello(h.token(t, tokens.KindUser, testUnentitled), "h")

	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	machine.sendJSON("signal", "", map[string]any{
		"type": "relay.signal", "machineId": testMachine, "peerId": "p-1", "targetUserId": testUnentitled,
		"body": map[string]any{"kind": "answer", "sdp": "v=0"},
	})
	stranger.expectNothing(300 * time.Millisecond)

	// The entitled offerer still gets its answer.
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	machine.sendJSON("signal", "", map[string]any{
		"type": "relay.signal", "machineId": testMachine, "peerId": "p-1", "targetUserId": testOwner,
		"body": map[string]any{"kind": "answer", "sdp": "v=0"},
	})
	if envelope := owner.next(5 * time.Second); envelope.Type != "signal" {
		t.Fatalf("the entitled offerer did not get the answer, got %+v", envelope)
	}
}

// TestAViewerFrameCannotNameASessionItsMachineDoesNotOwn is the reverse direction. Exploit case.
//
// The rule on a client's frame is "the sender holds the room its scope names". For a session scope
// that room is `session:<sessionId>`, and the payload's `machineId` was never compared to the
// session's own machine -- so a viewer attached to session S on machine A could name machine B and
// the frame went to `uplink:B`. The session owner receives the frame. What machine B receives is a
// frame whose `senderUserId` is relay-stamped to a person with no share, no membership and no
// session on B at all: the sender identity that 3R exists to guarantee, pointing at somebody who
// never sent it.
func TestAViewerFrameCannotNameASessionItsMachineDoesNotOwn(t *testing.T) {
	t.Parallel()
	h := newHarness(t, twoMachineFixture(), nil)

	attackerMachine := h.dial(t)
	attackerMachine.hello(h.token(t, tokens.KindMachine, testOtherMachine), "h")
	sessionMachine := h.dial(t)
	sessionMachine.hello(h.token(t, tokens.KindMachine, testMachine), "h")

	viewer := h.dial(t)
	viewer.hello(h.token(t, tokens.KindUser, testOwner), "h")
	if !viewer.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1") {
		t.Fatal("the owner was denied session.join")
	}
	viewer.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "session", "machineId": testOtherMachine,
		"sessionId": testSession, "nonce": "n", "ciphertext": "cross-scoped",
	})
	attackerMachine.expectNothing(300 * time.Millisecond)

	// The honest frame, naming the session's own machine, still arrives -- and only there. It is
	// also the proof that the mismatched frame was dropped rather than re-addressed to the session's
	// machine: the first thing that machine receives must be this one.
	viewer.sendJSON("frame", "", sessionFrame("genuine"))
	envelope := sessionMachine.next(5 * time.Second)
	var delivered RelayFrame
	if err := json.Unmarshal(envelope.Data, &delivered); err != nil {
		t.Fatalf("cannot read the frame %s: %v", envelope.Data, err)
	}
	if delivered.Ciphertext != "genuine" || delivered.MachineID != testMachine {
		t.Fatalf("the session's machine received %q naming %q", delivered.Ciphertext, delivered.MachineID)
	}
	attackerMachine.expectNothing(300 * time.Millisecond)
}

// TestAStrangerCannotReachTheUplinkByClaimingAMachineScope is the same rule on the machine scope,
// where the check was already right and the reason is worth pinning. Guard case.
//
// A machine-scoped frame must hold `machine:<id>`, a room only a user socket that ran
// `machine.join` ever joins. `machine.join` and `session.join` are both `CanRead`, so this is not a
// weaker rule than a session attachment -- it is the same lattice verdict, asked about the machine
// instead of the session, and it is what makes a signal legal where a frame is not.
func TestAStrangerCannotReachTheUplinkByClaimingAMachineScope(t *testing.T) {
	t.Parallel()
	h := newHarness(t, twoMachineFixture(), nil)

	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	stranger := h.dial(t)
	stranger.hello(h.token(t, tokens.KindUser, testStranger), "h")

	stranger.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "machine", "machineId": testMachine,
		"nonce": "n", "ciphertext": "unsolicited",
	})
	stranger.sendJSON("signal", "", map[string]any{
		"type": "relay.signal", "machineId": testMachine, "peerId": "p-1",
		"body": map[string]any{"kind": "offer", "sdp": "v=0"},
	})
	machine.expectNothing(300 * time.Millisecond)
}

// TestARevokedShareStopsTheAttachmentItAuthorized is Phase 3R's enforcement, on the attachment path.
// Exploit case.
//
// # What the wall was
//
// `resyncRooms` deliberately refuses `session:` and `machine:`, and that is right: those rooms are
// joined by an explicit `room` request that already ran EffectiveRole, and a sweep that tore one
// down would disconnect a viewer on grounds it never examined. What followed from it was not made
// explicit anywhere: **nothing** re-examined those rooms either. `DeliverOrg`'s `share.revoked` arm
// re-derives the user's *visibility* rooms, whose prefixes are `ws:` and `share:` -- so a share
// revoked while a viewer was attached left the viewer attached, receiving the machine's frames and
// still entitled to send frames up to it.
//
// # Why the entitlement, and not the delivery path
//
// The frames are sealed end-to-end, so this is not "a revoked viewer can read plaintext". It is that
// the relay's own authorization verdict -- the one a client trusts because it cannot check it
// itself -- stayed `CanRead` long after the lattice said otherwise, and `share.revoked` is exactly
// the event that is supposed to say so. The daemon's role enforcement is the other half and is not
// this relay's; the socket half is.
func TestARevokedShareStopsTheAttachmentItAuthorized(t *testing.T) {
	t.Parallel()

	fixture := twoMachineFixture()
	fixture.Shares = []FixtureShare{
		{MachineID: testMachine, UserID: testUnentitled, Role: ShareObserver},
	}
	h := newHarness(t, fixture, nil)

	viewer := h.dial(t)
	viewer.hello(h.token(t, tokens.KindUser, testUnentitled), "h")
	if !viewer.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1") {
		t.Fatal("the observer was denied session.join while shared")
	}
	conn := connFor(t, h, testUnentitled)
	if !h.relay.hub.in(conn, "session:"+testSession) {
		t.Fatal("the observer is not in the session room")
	}

	// The share goes away. resyncVisibility is the one function both the org bus's `share.revoked`
	// arm and the periodic sweep go through, so driving it directly covers both without a Redis.
	revokeAndResync(t, h, testMachine, testUnentitled)
	if h.relay.hub.in(conn, "session:"+testSession) {
		t.Fatal("the revoked observer is still in the session room")
	}

	// And the machine's frames stop reaching them, which is the observable half.
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	machine.sendJSON("frame", "", sessionFrame("after-revocation"))
	viewer.expectNothing(300 * time.Millisecond)
}

// TestAReSharedMachineGetsTheAttachmentBack is the other side of the same rule, and the reason the
// re-check must not be a one-way teardown. Exploit case for its first half; guard for its second.
//
// A user who is removed and re-added is the ordinary repair path: once re-granted, a `session.join`
// -- the client's own attach retry, driven here by hand -- must be admitted and work. Asserted so a
// fix that barred the room for the process's lifetime rather than for the grant's is caught: a
// revocation is a state, not a strike.
func TestAReSharedMachineGetsTheAttachmentBack(t *testing.T) {
	t.Parallel()

	fixture := twoMachineFixture()
	fixture.Shares = []FixtureShare{
		{MachineID: testMachine, UserID: testUnentitled, Role: ShareObserver},
	}
	h := newHarness(t, fixture, nil)

	viewer := h.dial(t)
	viewer.hello(h.token(t, tokens.KindUser, testUnentitled), "h")
	if !viewer.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1") {
		t.Fatal("the observer was denied session.join while shared")
	}

	revokeAndResync(t, h, testMachine, testUnentitled)
	if h.relay.hub.in(connFor(t, h, testUnentitled), "session:"+testSession) {
		t.Fatal("the revoked observer is still in the session room")
	}

	// Re-granted. The client's own attach retry loop is a `session.join`, so that is what is driven
	// here rather than the visibility sweep.
	if err := h.relay.registry.UpsertShare(context.Background(), testMachine, testUnentitled, ShareObserver); err != nil {
		t.Fatalf("cannot re-share: %v", err)
	}
	if !viewer.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r2") {
		t.Fatal("the re-shared observer was denied session.join")
	}
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	machine.sendJSON("frame", "", sessionFrame("after-regrant"))
	envelope := viewer.next(5 * time.Second)
	var delivered RelayFrame
	if err := json.Unmarshal(envelope.Data, &delivered); err != nil {
		t.Fatalf("cannot read the frame %s: %v", envelope.Data, err)
	}
	if delivered.Ciphertext != "after-regrant" {
		t.Fatalf("the re-shared viewer received %q", delivered.Ciphertext)
	}
}

// TestAMachineAndSessionAttachmentSurviveAResyncThatStillGrantsThem is a guard case on the other
// side of the revocation re-check: a resync that finds the grant intact must leave the attachment
// exactly where it was. Without it a re-check that dropped every scoped room on every sweep would
// pass the revocation case above and disconnect every viewer every thirty seconds.
func TestAMachineAndSessionAttachmentSurviveAResyncThatStillGrantsThem(t *testing.T) {
	t.Parallel()
	fixture := twoMachineFixture()
	fixture.Shares = []FixtureShare{
		{MachineID: testMachine, UserID: testUnentitled, Role: ShareObserver},
	}
	h := newHarness(t, fixture, nil)

	viewer := h.dial(t)
	viewer.hello(h.token(t, tokens.KindUser, testUnentitled), "h")
	if !viewer.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1") {
		t.Fatal("session.join was denied")
	}
	if !viewer.room(map[string]string{"type": "machine.join", "machineId": testMachine}, "r2") {
		t.Fatal("machine.join was denied")
	}
	conn := connFor(t, h, testUnentitled)
	if _, _, err := h.relay.resyncVisibility(context.Background(), testUnentitled, []*Conn{conn}); err != nil {
		t.Fatalf("resync failed: %v", err)
	}
	for _, room := range []string{"session:" + testSession, "machine:" + testMachine} {
		if !h.relay.hub.in(conn, room) {
			t.Errorf("a resync that still grants the machine dropped %q", room)
		}
	}
}

// TestASessionsFirstFramesAreNotLostToACachedDenial guards the routing cache's one ordering hazard.
// Guard case: it fails only if the upsert stops replacing a cached verdict, not on the pre-fix code.
//
// A daemon may send a session's first frame a moment before its `uplink.session.upsert` lands --
// or, as here, a frame for an id it has not announced at all -- and that verdict is cached. The
// upsert must replace it with "owned", or the cache would answer from a verdict about a row that no
// longer describes the session.
func TestASessionsFirstFramesAreNotLostToACachedDenial(t *testing.T) {
	t.Parallel()
	h := newHarness(t, testFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")

	early := map[string]any{
		"type": "relay.frame", "scope": "session", "machineId": testMachine,
		"sessionId": "s-fresh", "nonce": "n", "ciphertext": "before-announce",
	}
	machine.sendJSON("frame", "", early)
	machine.uplinkBarrier("cache-the-denial")

	machine.sendJSON("uplink", "", map[string]any{
		"type": "uplink.session.upsert", "session": registrySession("s-fresh", testMachine, "2026-08-15T11:00:00.000Z"),
	})
	machine.uplinkBarrier("apply-the-upsert")
	if !owner.room(map[string]string{"type": "session.join", "sessionId": "s-fresh"}, "r1") {
		t.Fatal("the announced session was not joinable")
	}

	early["ciphertext"] = "after-announce"
	machine.sendJSON("frame", "", early)
	deadline := time.After(time.Second) // well inside deniedTTL, so a stale "no" would still be live
	for {
		select {
		case <-deadline:
			t.Fatal("the announced session's frame was dropped by a cached denial")
		default:
		}
		envelope := owner.next(time.Second)
		if envelope.Type != "frame" {
			continue // presence and registry events share the stream
		}
		var delivered RelayFrame
		if err := json.Unmarshal(envelope.Data, &delivered); err != nil {
			t.Fatalf("cannot read the frame %s: %v", envelope.Data, err)
		}
		if delivered.Ciphertext != "after-announce" {
			t.Fatalf("received %q", delivered.Ciphertext)
		}
		return
	}
}

// TestARemovedSessionIDIsReReadBeforeRouting pins the eviction on the other end of a session's life.
// Exploit case.
// Once a machine removes a session the id is free and another machine may claim it; the machine
// that removed it must not keep a cached "yes" that lets it keep addressing the new owner's room.
func TestARemovedSessionIDIsReReadBeforeRouting(t *testing.T) {
	t.Parallel()
	h := newHarness(t, twoMachineFixture(), nil)
	first := h.dial(t)
	first.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	first.sendJSON("uplink", "", map[string]any{
		"type": "uplink.session.upsert", "session": registrySession("s-moving", testMachine, "2026-08-15T11:00:00.000Z"),
	})
	first.uplinkBarrier("announce")
	// Routed once, so the "yes" is cached.
	first.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "session", "machineId": testMachine,
		"sessionId": "s-moving", "nonce": "n", "ciphertext": "warm-the-cache",
	})
	first.sendJSON("uplink", "", map[string]any{"type": "uplink.session.removed", "sessionId": "s-moving"})
	first.uplinkBarrier("remove")

	second := h.dial(t)
	second.hello(h.token(t, tokens.KindMachine, testOtherMachine), "h")
	second.sendJSON("uplink", "", map[string]any{
		"type": "uplink.session.upsert", "session": registrySession("s-moving", testOtherMachine, "2026-08-15T11:00:01.000Z"),
	})
	second.uplinkBarrier("claim")

	viewer := h.dial(t)
	viewer.hello(h.token(t, tokens.KindUser, testOtherOwner), "h")
	if !viewer.room(map[string]string{"type": "session.join", "sessionId": "s-moving"}, "r1") {
		t.Fatal("the new owner was denied session.join")
	}
	first.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "session", "machineId": testMachine,
		"sessionId": "s-moving", "nonce": "n", "ciphertext": "stale-owner",
	})
	viewer.expectNothing(300 * time.Millisecond)
}

// --- helpers ---------------------------------------------------------------------------

const (
	// testOtherMachine is a second machine, enrolled under a different account from testMachine.
	testOtherMachine = "m-2"
	testOtherOwner   = "u-other-owner"
	testOtherSession = "s-2"
	// testUnentitled is a user with nothing on testMachine unless a case grants it.
	testUnentitled = "u-unentitled"
)

// twoMachineFixture is testFixture plus a second, unrelated account's machine and session.
func twoMachineFixture() Fixture {
	return Fixture{
		Machines: []FixtureMachine{
			{ID: testMachine, OwnerUserID: testOwner, Shared: true},
			{ID: testOtherMachine, OwnerUserID: testOtherOwner, Shared: true},
		},
		Sessions: []FixtureSession{
			{ID: testSession, MachineID: testMachine},
			{ID: testOtherSession, MachineID: testOtherMachine},
		},
	}
}

// revokeAndResync deletes one share and re-derives that user's rooms on every socket they hold.
func revokeAndResync(t *testing.T, h *harness, machineID, userID string) {
	t.Helper()
	if _, err := h.relay.registry.DeleteShare(context.Background(), machineID, userID); err != nil {
		t.Fatalf("cannot delete the share: %v", err)
	}
	if _, _, err := h.relay.resyncVisibility(context.Background(), userID, connsFor(t, h, userID)); err != nil {
		t.Fatalf("resync failed: %v", err)
	}
}
