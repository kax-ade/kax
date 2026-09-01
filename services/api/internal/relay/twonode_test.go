package relay

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// Two relay nodes, one Redis, one lattice: the evidence that this relay is no longer single-node.
//
// Every case here connects clients to *different* nodes on purpose. A case that put both ends on
// one node would pass before this work existed, which is the whole point of writing them this way.
//
// All of them skip when there is no Redis; see requireRedis for the variable and the safety rule.

// twoNodeFixture is testFixture plus a workspace machine and a stranger, so the entitlement case
// has three different answers to give.
func twoNodeFixture() Fixture {
	return Fixture{
		Machines: []FixtureMachine{
			{ID: testMachine, OwnerUserID: testOwner, Name: "dev-box", Shared: true},
			{ID: "m-ws", OwnerUserID: testOwner, WorkspaceID: "ws-1", Name: "ws-box", Shared: true},
		},
		Sessions: []FixtureSession{
			{ID: testSession, MachineID: testMachine},
			{ID: "s-ws", MachineID: "m-ws"},
		},
		WorkspaceMembers: []FixtureMember{
			{WorkspaceID: "ws-1", UserID: "u-member", Role: RoleViewer},
			{WorkspaceID: "ws-1", UserID: "u-colleague", Role: RoleViewer},
		},
	}
}

// 1. A frame from an uplink on node A reaches a client on node B.
//
// The forwarding path, which is the one that was completely silent across nodes: the machine's
// uplink lands on A, the person watching lands on B, and before this the frame went into A's
// `session:<id>` room and stopped there.
func TestAFrameFromAnUplinkOnOneNodeReachesAClientOnTheOther(t *testing.T) {
	cluster := newClusterHarness(t, twoNodeFixture(), 2)
	nodeA, nodeB := cluster.node(0), cluster.node(1)

	machine := nodeA.dial(t)
	machine.hello(nodeA.token(t, "machine", testMachine), "hm")
	viewer := nodeB.dial(t)
	viewer.hello(nodeB.token(t, "user", testOwner), "hu")
	if !viewer.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1") {
		t.Fatal("the owner was denied its own session on node B")
	}

	machine.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "session", "machineId": testMachine,
		"sessionId": testSession, "nonce": "n", "ciphertext": "across-nodes",
	})

	envelope := viewer.next(5 * time.Second)
	if envelope.Type != "frame" {
		t.Fatalf("expected a frame on node B, got %+v", envelope)
	}
	frame, err := DecodeFrame(envelope.Data)
	if err != nil {
		t.Fatalf("cannot decode the crossed frame %s: %v", envelope.Data, err)
	}
	if frame.Ciphertext != "across-nodes" {
		t.Fatalf("the crossed frame carries %q, want across-nodes", frame.Ciphertext)
	}

	// And the reverse direction, which travels by a different room (`uplink:<id>`) and is the half
	// that decides whether a person on node B can type into a machine on node A at all.
	viewer.sendJSON("frame", "", map[string]any{
		"type": "relay.frame", "scope": "session", "machineId": testMachine,
		"sessionId": testSession, "nonce": "n", "ciphertext": "and-back",
	})
	back := machine.next(5 * time.Second)
	if back.Type != "frame" {
		t.Fatalf("expected the client's frame to reach the uplink on node A, got %+v", back)
	}
	returned, err := DecodeFrame(back.Data)
	if err != nil {
		t.Fatalf("cannot decode the returned frame: %v", err)
	}
	if returned.Ciphertext != "and-back" || returned.SenderUserID == nil || *returned.SenderUserID != testOwner {
		t.Fatalf("the returned frame is %+v, want ciphertext and-back stamped for %s", returned, testOwner)
	}
}

// 2. A registry event crossing a node boundary reaches an entitled client and **not** an
// unentitled one.
//
// The lattice is not widened by crossing: node B delivers to whoever is in `ws:`/`user:`/`share:`
// on node B, and a stranger is in none of them however the event arrived. This is the case that
// would go red if a future change ever put a recipient list on a fan-out message.
func TestARegistryEventCrossesToTheEntitledAndNotToTheStranger(t *testing.T) {
	cluster := newClusterHarness(t, twoNodeFixture(), 2)
	nodeA, nodeB := cluster.node(0), cluster.node(1)

	// Both on node B, both connected before anything happens on node A.
	member := nodeB.dial(t)
	member.hello(nodeB.token(t, "user", "u-member"), "h-member")
	member.expectEvent(5*time.Second, "registry") // their own registry.user.online

	stranger := nodeB.dial(t)
	stranger.hello(nodeB.token(t, "user", testStranger), "h-stranger")
	stranger.expectEvent(5*time.Second, "registry") // their own registry.user.online
	stranger.expectNoEvent(300 * time.Millisecond)

	// The workspace machine's uplink lands on node A.
	machine := nodeA.dial(t)
	machine.hello(nodeA.token(t, "machine", "m-ws"), "hm")

	// The workspace member is entitled through `ws:ws-1` and hears about it from the other node.
	online := decodeRegistry(t, member.expectEvent(5*time.Second, "registry"))
	if online["type"] != "registry.machine.online" {
		t.Fatalf("the workspace member got %v, want registry.machine.online", online["type"])
	}
	machineInfo, _ := online["machine"].(map[string]any)
	if machineInfo["machineId"] != "m-ws" || machineInfo["online"] != true {
		t.Fatalf("the crossed event carries %+v, want m-ws online", machineInfo)
	}

	// The stranger is in no workspace, holds no share and owns nothing. Crossing a node boundary
	// must not have changed that.
	stranger.expectNoEvent(time.Second)
}

// 3. A machine with an uplink on A shows online to a client on B, and offline when it drops.
//
// The offline half is the one that needs shared state rather than fan-out: node A has to know that
// its own last uplink was the *cluster's* last before it may announce a machine gone.
func TestAMachineOnOneNodeGoesOnlineAndOfflineForAClientOnTheOther(t *testing.T) {
	cluster := newClusterHarness(t, twoNodeFixture(), 2)
	nodeA, nodeB := cluster.node(0), cluster.node(1)

	owner := nodeB.dial(t)
	owner.hello(nodeB.token(t, "user", testOwner), "hu")
	owner.expectEvent(5*time.Second, "registry") // their own registry.user.online

	machine := nodeA.dial(t)
	machine.hello(nodeA.token(t, "machine", testMachine), "hm")

	online := decodeRegistry(t, owner.expectEvent(5*time.Second, "registry"))
	if online["type"] != "registry.machine.online" {
		t.Fatalf("expected registry.machine.online on the other node, got %v", online["type"])
	}

	machine.close()

	offline := waitForRegistryType(t, owner, "registry.machine.offline", 10*time.Second)
	if offline["machineId"] != testMachine {
		t.Fatalf("the offline event names %v, want %s", offline["machineId"], testMachine)
	}
}

// The other half of machine liveness, and the one a naive port gets wrong: a daemon whose reconnect
// lands on a *different* node must not be announced offline when the old uplink finally closes.
//
// A per-node count says "my last uplink went, announce offline". The shared membership set says
// "another node still holds one", which is the difference between a correct relay and a machine
// that flickers offline on every rolling deploy.
func TestAnUplinkThatMovesBetweenNodesIsNotAnnouncedOffline(t *testing.T) {
	cluster := newClusterHarness(t, twoNodeFixture(), 2)
	nodeA, nodeB := cluster.node(0), cluster.node(1)

	owner := nodeA.dial(t)
	owner.hello(nodeA.token(t, "user", testOwner), "hu")
	owner.expectEvent(5*time.Second, "registry")

	first := nodeA.dial(t)
	first.hello(nodeA.token(t, "machine", testMachine), "hm1")
	if online := decodeRegistry(t, owner.expectEvent(5*time.Second, "registry")); online["type"] != "registry.machine.online" {
		t.Fatalf("expected the machine online, got %v", online["type"])
	}

	// The reconnect lands on node B while the old uplink is still up.
	second := nodeB.dial(t)
	second.hello(nodeB.token(t, "machine", testMachine), "hm2")
	// No second `online`: the machine was already online across the cluster.
	owner.expectNoEvent(time.Second)

	// The old uplink goes. Node A holds no more uplinks for this machine, but node B does.
	first.close()
	owner.expectNoEvent(2 * time.Second)

	// And when the survivor goes too, the machine is announced offline exactly once.
	second.close()
	offline := waitForRegistryType(t, owner, "registry.machine.offline", 10*time.Second)
	if offline["machineId"] != testMachine {
		t.Fatalf("the offline event names %v, want %s", offline["machineId"], testMachine)
	}
}

// 4. Presence merges viewers from both nodes.
//
// The daemon's "is anyone watching?" question is answered from this list, and before shared presence
// it was answered with only the viewers that happened to land on the node holding the uplink -- so
// a machine could be watched by three people and believe it was alone.
//
// The second half is the subtler one: the same person watching from both nodes is **one** viewer,
// and closing one of their tabs must not tell the daemon they left. The daemon knows a relay viewer
// by one connection id per user and retires the attachment -- releasing whatever turn it held -- on
// `viewer.left`, so a node-local answer here takes a turn away from someone still typing.
func TestPresenceMergesViewersHeldByBothNodes(t *testing.T) {
	cluster := newClusterHarness(t, twoNodeFixture(), 2)
	nodeA, nodeB := cluster.node(0), cluster.node(1)

	// The workspace machine, so two different users are entitled to the same session: its owner,
	// and a viewer of the workspace it belongs to.
	machine := nodeA.dial(t)
	machine.hello(nodeA.token(t, "machine", "m-ws"), "hm")

	ownerOnA := nodeA.dial(t)
	ownerOnA.hello(nodeA.token(t, "user", testOwner), "h-owner-a")
	if !ownerOnA.room(map[string]string{"type": "session.join", "sessionId": "s-ws"}, "r1") {
		t.Fatal("the owner was denied its own session on node A")
	}
	viewers := waitForViewers(t, machine, "s-ws", 1, 5*time.Second)
	if viewers[0].UserID != testOwner {
		t.Fatalf("the uplink sees %+v, want just the owner", viewers)
	}

	memberOnB := nodeB.dial(t)
	memberOnB.hello(nodeB.token(t, "user", "u-member"), "h-member-b")
	if !memberOnB.room(map[string]string{"type": "session.join", "sessionId": "s-ws"}, "r2") {
		t.Fatal("the workspace member was denied the workspace session on node B")
	}

	// The merge across nodes: the uplink on node A now sees the viewer that joined on node B.
	viewers = waitForViewers(t, machine, "s-ws", 2, 5*time.Second)
	seen := map[string]bool{}
	for _, viewer := range viewers {
		seen[viewer.UserID] = true
		if viewer.Verified == nil || !*viewer.Verified {
			t.Fatalf("%s joined through the relay and is not reported verified: %+v", viewer.UserID, viewer)
		}
	}
	if !seen[testOwner] || !seen["u-member"] {
		t.Fatalf("the merged list is %+v, want both %s and u-member", viewers, testOwner)
	}

	// The same person, a second tab, on the other node. Still one entry for them.
	ownerOnB := nodeB.dial(t)
	ownerOnB.hello(nodeB.token(t, "user", testOwner), "h-owner-b")
	ownerOnB.room(map[string]string{"type": "session.join", "sessionId": "s-ws"}, "r3")
	viewers = waitForViewers(t, machine, "s-ws", 2, 5*time.Second)
	for _, viewer := range viewers {
		if viewer.UserID != testOwner && viewer.UserID != "u-member" {
			t.Fatalf("an unexpected viewer appeared: %+v", viewers)
		}
	}

	// One of the owner's tabs closes. They are still watching from the other node, so the daemon
	// must not be told they left -- and the merged list must still name them.
	//
	// Both facts are read out of one collection window rather than two assertions in sequence: the
	// departure produces a `presence` *and* possibly a `viewer.left`, and an assertion that consumed
	// events looking for one would swallow the other.
	ownerOnA.close()
	events := collectEvents(machine, 3*time.Second)
	if left := viewerLeftFor(t, events, "s-ws", testOwner); left {
		t.Fatal("closing one of two tabs told the daemon the viewer left; their other node still holds them")
	}
	viewers = lastPresenceFor(t, events, "s-ws")
	if len(viewers) != 2 {
		t.Fatalf("after one of two tabs closed, the uplink sees %+v, want both viewers", viewers)
	}

	// Their last tab anywhere closes, and only now is the attachment retired.
	ownerOnB.close()
	waitForViewerLeft(t, machine, "s-ws", testOwner, 10*time.Second)
}

// A user online on two nodes is announced online once and offline once.
//
// Per-node counting announces `online` twice and `offline` on the *first* departure, so a client
// keeping a set of online users shows a person offline while they are still connected -- the second
// of the three costs presence.go used to list.
func TestAUserConnectedToBothNodesIsAnnouncedOnlineOnce(t *testing.T) {
	cluster := newClusterHarness(t, twoNodeFixture(), 2)
	nodeA, nodeB := cluster.node(0), cluster.node(1)

	// A second member of ws-1, which is where `registry.user.*` for u-member is addressed.
	colleague := nodeA.dial(t)
	colleague.hello(nodeA.token(t, "user", "u-colleague"), "h-colleague")
	colleague.expectEvent(5*time.Second, "registry") // their own online

	firstTab := nodeA.dial(t)
	firstTab.hello(nodeA.token(t, "user", "u-member"), "h-member-a")
	arrival := decodeRegistry(t, colleague.expectEvent(5*time.Second, "registry"))
	if arrival["type"] != "registry.user.online" || arrival["userId"] != "u-member" {
		t.Fatalf("expected u-member announced online, got %+v", arrival)
	}

	// A second tab on the other node. Already online across the cluster, so nothing is announced.
	secondTab := nodeB.dial(t)
	secondTab.hello(nodeB.token(t, "user", "u-member"), "h-member-b")
	colleague.expectNoEvent(2 * time.Second)

	// The first tab closes. Still connected on node B, so still nothing.
	firstTab.close()
	colleague.expectNoEvent(2 * time.Second)

	// The last one closes, and the transition is announced exactly once.
	secondTab.close()
	departure := waitForRegistryType(t, colleague, "registry.user.offline", 10*time.Second)
	if departure["userId"] != "u-member" {
		t.Fatalf("the offline event names %v, want u-member", departure["userId"])
	}
	colleague.expectNoEvent(time.Second)
}

// --- helpers ------------------------------------------------------------------------------

func decodeRegistry(t *testing.T, envelope Envelope) map[string]any {
	t.Helper()
	var payload map[string]any
	if err := json.Unmarshal(envelope.Data, &payload); err != nil {
		t.Fatalf("cannot decode a registry event %s: %v", envelope.Data, err)
	}
	return payload
}

// waitForRegistryType reads registry events until one has the wanted `type`, so a case that is
// about `offline` is not made flaky by an unrelated `online` arriving first.
func waitForRegistryType(t *testing.T, c *client, wantType string, timeout time.Duration) map[string]any {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		select {
		case envelope, ok := <-c.events:
			if !ok {
				t.Fatalf("waiting for %s: the relay closed", wantType)
			}
			if envelope.Type != "registry" {
				continue
			}
			payload := decodeRegistry(t, envelope)
			if payload["type"] == wantType {
				return payload
			}
		case <-time.After(200 * time.Millisecond):
		}
	}
	t.Fatalf("no %s event within %s", wantType, timeout)
	return nil
}

// waitForViewers reads `presence` events until one carries the wanted number of viewers.
func waitForViewers(t *testing.T, c *client, sessionID string, want int, timeout time.Duration) []PresenceViewer {
	t.Helper()
	deadline := time.Now().Add(timeout)
	var last []PresenceViewer
	for time.Now().Before(deadline) {
		select {
		case envelope, ok := <-c.events:
			if !ok {
				t.Fatalf("waiting for %d viewers: the relay closed", want)
			}
			if envelope.Type != "presence" {
				continue
			}
			var payload presenceEvent
			if err := json.Unmarshal(envelope.Data, &payload); err != nil {
				t.Fatalf("cannot decode a presence event %s: %v", envelope.Data, err)
			}
			if payload.SessionID != sessionID {
				continue
			}
			last = payload.Viewers
			if len(payload.Viewers) == want {
				return payload.Viewers
			}
		case <-time.After(200 * time.Millisecond):
		}
	}
	t.Fatalf("no presence event for %s carrying %d viewers within %s; last was %+v",
		sessionID, want, timeout, last)
	return nil
}

// waitForViewerLeft reads until the machine is told a viewer is gone.
func waitForViewerLeft(t *testing.T, c *client, sessionID, userID string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		select {
		case envelope, ok := <-c.events:
			if !ok {
				t.Fatalf("waiting for viewer.left: the relay closed")
			}
			if envelope.Type != "viewer.left" {
				continue
			}
			var payload relayViewerLeft
			if err := json.Unmarshal(envelope.Data, &payload); err != nil {
				t.Fatalf("cannot decode a viewer.left %s: %v", envelope.Data, err)
			}
			if payload.SessionID == sessionID && payload.UserID == userID {
				return
			}
		case <-time.After(200 * time.Millisecond):
		}
	}
	t.Fatalf("the machine was never told %s left %s, within %s", userID, sessionID, timeout)
}

// collectEvents drains everything pushed during a window.
//
// One window, read once, so a case can assert about two *different* event types produced by one
// action. Reading with two sequential assertions cannot: each consumes from the same channel, so the
// first swallows whatever the second was going to look for -- which is a test that passes for the
// wrong reason as easily as it fails.
func collectEvents(c *client, window time.Duration) []Envelope {
	var collected []Envelope
	deadline := time.Now().Add(window)
	for time.Now().Before(deadline) {
		select {
		case envelope, ok := <-c.events:
			if !ok {
				return collected
			}
			collected = append(collected, envelope)
		case <-time.After(50 * time.Millisecond):
		}
	}
	return collected
}

// viewerLeftFor reports whether the collection contains a `viewer.left` for one viewer.
func viewerLeftFor(t *testing.T, events []Envelope, sessionID, userID string) bool {
	t.Helper()
	for _, envelope := range events {
		if envelope.Type != "viewer.left" {
			continue
		}
		var payload relayViewerLeft
		if err := json.Unmarshal(envelope.Data, &payload); err != nil {
			t.Fatalf("cannot decode a viewer.left %s: %v", envelope.Data, err)
		}
		if payload.SessionID == sessionID && payload.UserID == userID {
			return true
		}
	}
	return false
}

// lastPresenceFor is the most recent viewer list in the collection, which is the one that is true
// now: presence events are whole-list replacements rather than deltas.
func lastPresenceFor(t *testing.T, events []Envelope, sessionID string) []PresenceViewer {
	t.Helper()
	var viewers []PresenceViewer
	found := false
	for _, envelope := range events {
		if envelope.Type != "presence" {
			continue
		}
		var payload presenceEvent
		if err := json.Unmarshal(envelope.Data, &payload); err != nil {
			t.Fatalf("cannot decode a presence event %s: %v", envelope.Data, err)
		}
		if payload.SessionID != sessionID {
			continue
		}
		viewers = payload.Viewers
		found = true
	}
	if !found {
		t.Fatalf("no presence event for %s in the collected window", sessionID)
	}
	return viewers
}

// drainRegistry swallows whatever is already queued, for a case that only cares about what comes
// next.
func drainRegistry(c *client, window time.Duration) {
	deadline := time.Now().Add(window)
	for time.Now().Before(deadline) {
		select {
		case _, ok := <-c.events:
			if !ok {
				return
			}
		case <-time.After(50 * time.Millisecond):
		}
	}
}

// close hangs up from the client's side, which is what a person closing a tab does.
func (c *client) close() {
	_ = c.socket.Close(1000, "")
}

// 5a. The writer fence, across nodes, without a broadcast.
//
// The winner's `uplink.hello` lands on node B; the loser's uplink is on node A, where
// `fenceOtherUplinks` cannot see it. Node A's own FenceGuard re-reads the lease it wrote and closes
// its own superseded writer -- durable enforcement over Postgres rather than a pub/sub message that
// a reconnecting subscriber would miss forever. See fenceguard.go.
//
// Note what this case does *not* do: it never touches Redis for the fence. The cluster is here only
// so the two nodes are the two nodes of the other cases; the enforcement below would work with the
// bus switched off entirely, which is the property being demonstrated.
func TestAnUplinkSupersededOnAnotherNodeIsFencedByItsOwnNode(t *testing.T) {
	cluster := newClusterHarness(t, twoNodeFixture(), 2)
	nodeA, nodeB := cluster.node(0), cluster.node(1)

	guard, err := NewFenceGuard(FenceConfig{Server: nodeA.relay})
	if err != nil {
		t.Fatalf("NewFenceGuard: %v", err)
	}

	loser := nodeA.dial(t)
	loser.hello(nodeA.token(t, "machine", testMachine), "h-loser")
	loser.sendJSON("uplink", "", map[string]any{
		"type": "uplink.hello", "sessions": []any{}, "fenceEpoch": 1, "writerId": "w-a",
	})

	// The lease is claimed synchronously in the hello, and the sweep must see it before the winner
	// arrives -- otherwise this would prove nothing about node A knowing what its own uplink holds.
	waitFor(t, 5*time.Second, "node A to record its uplink's lease", func() bool {
		sweep := guard.Sweep(t.Context())
		return sweep.Uplinks == 1 && sweep.Fenced == 0
	})

	// A second host with the same state dir, one epoch newer, balanced onto the other node.
	winner := nodeB.dial(t)
	winner.hello(nodeB.token(t, "machine", testMachine), "h-winner")
	winner.sendJSON("uplink", "", map[string]any{
		"type": "uplink.hello", "sessions": []any{}, "fenceEpoch": 2, "writerId": "w-b",
	})
	// Node B has nothing to fence in its own room, and says so by leaving the loser alone.
	loser.expectNoEvent(500 * time.Millisecond)

	// Node A's sweep is what closes it.
	waitFor(t, 5*time.Second, "node A to fence its superseded uplink", func() bool {
		return guard.Sweep(t.Context()).Fenced == 1
	})

	fenced := decodeRegistry(t, loser.expectEvent(5*time.Second, "fenced"))
	if fenced["type"] != "machine.fenced" || fenced["reason"] != "identity-fenced" {
		t.Fatalf("the loser was closed with %+v, want machine.fenced/identity-fenced", fenced)
	}
	if code := loser.closeCode(5 * time.Second); code != websocket.StatusCode(CloseRevoked) {
		t.Fatalf("the loser was closed with %d, want %d", code, CloseRevoked)
	}

	// The winner keeps its lease: a sweep must not close the uplink that holds the row it reads.
	if sweep := guard.Sweep(t.Context()); sweep.Fenced != 0 {
		t.Fatalf("a second sweep fenced %d more uplinks", sweep.Fenced)
	}
	winner.expectNoEvent(500 * time.Millisecond)
}

// waitFor polls a condition, so a case that depends on a sweep says what it is waiting for.
func waitFor(t *testing.T, timeout time.Duration, what string, done func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if done() {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("timed out after %s waiting for %s", timeout, what)
}
