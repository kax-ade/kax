package relay

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// Issue #870: a revocation that reaches a live `session:` attachment must take the relay viewer with
// it. Before the fix the re-check left the room and stopped the frames, but the roster entry and the
// daemon's `relay.viewer` attachment stayed until the revoked socket chose to leave or disconnect --
// so a removed person kept showing as a verified watcher, and kept whatever turn they held.

// awaitViewerLeft reads the machine's events until a `viewer.left` naming userID arrives.
func awaitViewerLeft(t *testing.T, machine *client, userID string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		envelope := machine.nextEvent(time.Until(deadline))
		if envelope.Type != "viewer.left" {
			continue
		}
		var left relayViewerLeft
		if err := json.Unmarshal(envelope.Data, &left); err != nil {
			t.Fatalf("cannot read viewer.left %s: %v", envelope.Data, err)
		}
		if left.UserID == userID && left.SessionID == testSession {
			return
		}
	}
	t.Fatalf("the machine was never told that %s left", userID)
}

// TestARevokedViewerLeavesPresenceAndTheMachineIsTold is the exploit case. Red before the fix: the
// machine never hears `viewer.left`, and the roster still lists the revoked user.
func TestARevokedViewerLeavesPresenceAndTheMachineIsTold(t *testing.T) {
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
	if !hasViewer(h, testUnentitled) {
		t.Fatal("the join did not register a relay viewer")
	}

	if _, err := h.relay.registry.DeleteShare(context.Background(), testMachine, testUnentitled); err != nil {
		t.Fatalf("cannot delete the share: %v", err)
	}
	h.relay.emitToUplink(testMachine, machineRevokedEvent, ShareRevoked{MachineID: testMachine, UserID: testUnentitled})

	awaitViewerLeft(t, machine, testUnentitled)
	if hasViewer(h, testUnentitled) {
		t.Fatal("the revoked user is still in the session's presence roster")
	}

	// The read loop's own later leave must not retire the viewer a second time: the eviction took
	// the entry. A second `viewer.left` here would be a departure for somebody already gone.
	viewer.room(map[string]string{"type": "session.leave", "sessionId": testSession}, "r2")
	deadline := time.Now().Add(300 * time.Millisecond)
	for time.Now().Before(deadline) {
		select {
		case envelope := <-machine.messages:
			if envelope.Type == "viewer.left" {
				t.Fatalf("the viewer was retired twice: %s", envelope.Data)
			}
		case <-time.After(time.Until(deadline)):
		}
	}
}

// TestAViewerStillEntitledKeepsPresenceAcrossARecheck is the guard case: a re-check that finds the
// grant intact must leave the roster alone.
func TestAViewerStillEntitledKeepsPresenceAcrossARecheck(t *testing.T) {
	t.Parallel()
	fixture := twoMachineFixture()
	fixture.Shares = []FixtureShare{{MachineID: testMachine, UserID: testUnentitled, Role: ShareObserver}}
	h := newHarness(t, fixture, nil)
	viewer := h.dial(t)
	viewer.hello(h.token(t, tokens.KindUser, testUnentitled), "h")
	if !viewer.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1") {
		t.Fatal("session.join was denied while shared")
	}
	conn := connFor(t, h, testUnentitled)
	if _, _, err := h.relay.resyncVisibility(context.Background(), testUnentitled, []*Conn{conn}); err != nil {
		t.Fatalf("resync failed: %v", err)
	}
	if !hasViewer(h, testUnentitled) {
		t.Fatal("a re-check that found the grant intact retired the viewer")
	}
}

func hasViewer(h *harness, userID string) bool {
	for _, viewer := range h.relay.presence.ListViewers(testSession) {
		if viewer.UserID == userID {
			return true
		}
	}
	return false
}
