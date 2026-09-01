package relay

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/tokens"
)

// The registry on the wire, driven by the Go client.
//
// The stronger oracle for all of this is `packages/relay/src/go-relay-conformance.test.ts`, which
// drives the same server with the TypeScript clients the *other* relay is known to satisfy. These
// cases are here for what that suite cannot reach cheaply -- a close code, a teardown, a machine
// that never says hello -- and as the fast loop.

const (
	testWorkspaceMachine = "m-2"
	testWorkspaceSession = "s-2"
	testViewer           = "u-viewer"
	// testWatcher shares a workspace with testViewer, which is what puts it in the room a user
	// presence transition is addressed to.
	testWatcher = "u-watcher"
)

// registryFixture is a lattice wide enough to tell "addressed to whoever may see it" from
// "broadcast": two machines in different visibility layers, and a user who can see exactly one.
func registryFixture() Fixture {
	return Fixture{
		Machines: []FixtureMachine{
			{ID: testMachine, OwnerUserID: testOwner, Name: "dev-box", LastSeenAt: "2026-08-15T10:00:00Z", Shared: true},
			{ID: testWorkspaceMachine, OwnerUserID: "u-other", WorkspaceID: "ws-1", Name: "ws-box", Shared: true},
		},
		Sessions: []FixtureSession{
			{ID: testSession, MachineID: testMachine},
			{ID: testWorkspaceSession, MachineID: testWorkspaceMachine},
		},
		WorkspaceMembers: []FixtureMember{
			{WorkspaceID: "ws-1", UserID: testViewer, Role: RoleViewer},
			{WorkspaceID: "ws-1", UserID: testWatcher, Role: RoleViewer},
		},
		Users: []FixtureUser{{ID: testOwner, DisplayName: "Owner"}},
	}
}

func registrySession(sessionID, machineID, updatedAt string) map[string]any {
	return map[string]any{
		"sessionId": sessionID, "machineId": machineID, "state": "alive",
		"status": "running", "encryptedMeta": "blob", "updatedAt": updatedAt,
	}
}

// decodeEvent reads a pushed event's payload into a map, failing the test if it will not.
func decodeEvent(t *testing.T, envelope Envelope) map[string]any {
	t.Helper()
	var payload map[string]any
	if err := json.Unmarshal(envelope.Data, &payload); err != nil {
		t.Fatalf("cannot read the %s payload %s: %v", envelope.Type, envelope.Data, err)
	}
	return payload
}

// expectRegistry reads the next `registry` event and asserts its domain type.
func expectRegistry(t *testing.T, c *client, wantType string) map[string]any {
	t.Helper()
	payload := decodeEvent(t, c.expectEvent(2*time.Second, "registry"))
	if payload["type"] != wantType {
		t.Fatalf("expected a %s event, got %v", wantType, payload["type"])
	}
	return payload
}

// A hello seeds the registry, and every event it produces goes only to the rooms that may see the
// machine.
//
// The stranger is the assertion that matters. Before registry-rooms.ts, a user with no workspace,
// no share and a denied `machine.join` still received every `registry.session.upsert` in the
// deployment, carrying session ids in the clear. A Go relay that broadcast would pass every other
// case here and fail this one.
func TestAnUplinkHelloSeedsTheRegistryForWhoeverMaySeeTheMachine(t *testing.T) {
	t.Parallel()
	h := newHarness(t, registryFixture(), nil)

	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.expectEvent(2*time.Second, "registry") // registry.user.online, for itself

	stranger := h.dial(t)
	stranger.hello(h.token(t, tokens.KindUser, testStranger), "h")
	stranger.expectEvent(2*time.Second, "registry") // its own registry.user.online

	viewer := h.dial(t)
	viewer.hello(h.token(t, tokens.KindUser, testViewer), "h")
	viewer.expectEvent(2*time.Second, "registry")

	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	// The uplink connecting is already `online`: a machine is online because its uplink is up, not
	// because it has got around to describing itself.
	online := expectRegistry(t, owner, "registry.machine.online")
	info, _ := online["machine"].(map[string]any)
	if info["machineId"] != testMachine || info["name"] != "dev-box" || info["online"] != true {
		t.Fatalf("registry.machine.online carried %v", info)
	}
	if info["lastSeenAt"] != "2026-08-15T10:00:00.000Z" {
		t.Errorf("lastSeenAt = %v, want the row's own stamp", info["lastSeenAt"])
	}
	if _, advertised := info["adapters"]; advertised {
		t.Errorf("adapters was present before any hello advertised it: %v", info)
	}
	// Same rule for models, and it bites harder: a machine harvests its model lists from sessions
	// rather than probing for them, so a daemon that has just started genuinely has none and every
	// client must read the silence as "unknown" rather than as "runs nothing".
	if _, advertised := info["models"]; advertised {
		t.Errorf("models was present before any hello advertised it: %v", info)
	}

	machine.sendJSON("uplink", "", map[string]any{
		"type":         "uplink.hello",
		"sessions":     []any{registrySession("s-new", testMachine, "2026-08-15T11:00:00.000Z")},
		"capabilities": []string{"claude"},
		"adapters":     []any{map[string]string{"vendor": "claude", "mode": "pty"}},
		"models": []any{
			map[string]string{"vendor": "claude", "id": "opus", "label": "Opus", "source": "vendor"},
		},
		"fenceEpoch": 1,
		"writerId":   "w-a",
	})

	upsert := expectRegistry(t, owner, "registry.session.upsert")
	session, _ := upsert["session"].(map[string]any)
	if session["sessionId"] != "s-new" || session["state"] != "alive" {
		t.Fatalf("registry.session.upsert carried %v", session)
	}
	// The `updatedAt` a client sees is the string its daemon sent, byte for byte.
	if session["updatedAt"] != "2026-08-15T11:00:00.000Z" {
		t.Errorf("updatedAt = %v, want the daemon's own string", session["updatedAt"])
	}

	online = expectRegistry(t, owner, "registry.machine.online")
	info, _ = online["machine"].(map[string]any)
	capabilities, _ := info["capabilities"].([]any)
	if len(capabilities) != 1 || capabilities[0] != "claude" {
		t.Errorf("capabilities = %v after a hello that advertised claude", info["capabilities"])
	}
	adapters, _ := info["adapters"].([]any)
	if len(adapters) != 1 {
		t.Errorf("adapters = %v after a hello that advertised one", info["adapters"])
	}
	// The models the hello carried reach the client that may see the machine, verbatim: the relay
	// stores and forwards them and interprets none of it.
	models, _ := info["models"].([]any)
	if len(models) != 1 {
		t.Fatalf("models = %v after a hello that advertised one", info["models"])
	}
	model, _ := models[0].(map[string]any)
	if model["id"] != "opus" || model["label"] != "Opus" || model["source"] != "vendor" {
		t.Errorf("the model reached the client as %v", model)
	}

	// Nobody outside the machine's audience heard any of it.
	stranger.expectNoEvent(200 * time.Millisecond)
	viewer.expectNoEvent(200 * time.Millisecond)
}

// A session an uplink announced is one a client can then join, which is what proves the write
// landed rather than only the event.
func TestASessionAnnouncedByAnUplinkBecomesJoinable(t *testing.T) {
	t.Parallel()
	h := newHarness(t, registryFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")

	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.expectEvent(2*time.Second, "registry")

	if owner.room(map[string]string{"type": "session.join", "sessionId": "s-fresh"}, "r0") {
		t.Fatalf("a session nothing has announced was joinable")
	}

	machine.sendJSON("uplink", "", map[string]any{
		"type": "uplink.session.upsert", "session": registrySession("s-fresh", testMachine, "2026-08-15T11:00:00.000Z"),
	})
	expectRegistry(t, owner, "registry.session.upsert")

	if !owner.room(map[string]string{"type": "session.join", "sessionId": "s-fresh"}, "r1") {
		t.Fatalf("a session the uplink announced was not joinable")
	}
	owner.expectEvent(2*time.Second, "presence")

	machine.sendJSON("uplink", "", map[string]any{"type": "uplink.session.removed", "sessionId": "s-fresh"})
	removed := expectRegistry(t, owner, "registry.session.removed")
	if removed["sessionId"] != "s-fresh" {
		t.Fatalf("registry.session.removed carried %v", removed)
	}
	if owner.room(map[string]string{"type": "session.join", "sessionId": "s-fresh"}, "r2") {
		t.Fatalf("a removed session was still joinable")
	}
}

// A machine may not write into another machine's registry, and may not remove from it.
//
// The same rule `onMachineFrame` enforces on the forwarding path, and it has to hold here too: an
// enrolled machine that could upsert sessions under someone else's id could plant rows a client
// would then be authorized to join.
func TestAnUplinkCannotWriteAnotherMachinesSessions(t *testing.T) {
	t.Parallel()
	h := newHarness(t, registryFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")

	viewer := h.dial(t)
	viewer.hello(h.token(t, tokens.KindUser, testViewer), "h")
	viewer.expectEvent(2*time.Second, "registry") // its own user.online

	machine.sendJSON("uplink", "", map[string]any{
		"type":    "uplink.session.upsert",
		"session": registrySession("s-planted", testWorkspaceMachine, "2026-08-15T11:00:00.000Z"),
	})
	machine.sendJSON("uplink", "", map[string]any{
		"type": "uplink.session.removed", "sessionId": testWorkspaceSession,
	})
	viewer.expectNoEvent(300 * time.Millisecond)

	// The planted row is the assertion that matters, and it is a *join* rather than an event: the
	// upsert is announced to the uplink's own machine rooms, so a relay that wrote the row without
	// checking would emit nothing the workspace viewer could see -- and would still have put a
	// session on m-2 that this viewer is then authorized to attach to.
	if viewer.room(map[string]string{"type": "session.join", "sessionId": "s-planted"}, "r1") {
		t.Fatalf("an uplink planted a session on a machine it does not own")
	}
	// ...and the other machine's session is still there.
	if !viewer.room(map[string]string{"type": "session.join", "sessionId": testWorkspaceSession}, "r2") {
		t.Fatalf("another machine's uplink removed a session it does not own")
	}
}

// A machine cannot take over a session id that already belongs to another machine.
//
// The ownership check on the uplink message is satisfied by a thief simply declaring itself the
// owner -- `sessionId` and `machineId` both come from the daemon -- so the refusal has to be in the
// write. Without it the row is reparented and `session.join` then authorizes against the *thief's*
// machine: this owner, who cannot see m-2 at all, would be able to attach to a session on it.
func TestAnUplinkCannotTakeOverAnotherMachinesSessionID(t *testing.T) {
	t.Parallel()
	h := newHarness(t, registryFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")

	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	// Its own registry.user.online. The machine came online before this socket joined any room, so
	// there is no machine event to consume here.
	owner.expectEvent(2*time.Second, "registry")

	// The workspace machine's session, claimed for this machine.
	machine.sendJSON("uplink", "", map[string]any{
		"type":    "uplink.session.upsert",
		"session": registrySession(testWorkspaceSession, testMachine, "2026-08-15T11:00:00.000Z"),
	})
	owner.expectNoEvent(300 * time.Millisecond)

	if owner.room(map[string]string{"type": "session.join", "sessionId": testWorkspaceSession}, "r1") {
		t.Fatalf("a machine took over another machine's session id, and its audience can now attach to it")
	}
	viewer := h.dial(t)
	viewer.hello(h.token(t, tokens.KindUser, testViewer), "h")
	if !viewer.room(map[string]string{"type": "session.join", "sessionId": testWorkspaceSession}, "r2") {
		t.Fatalf("the session's real audience lost access to it")
	}
}

// A connection a terminal path has already claimed stops being served.
//
// The path that matters is F1: `fenceOtherUplinks` claims the loser from the *winner's* goroutine
// and defers the close, so for a moment the loser's read loop is still running with whatever its
// daemon pipelined still in the socket. Serving those is the duplicate-writer state the fence
// exists to prevent.
//
// The claim is made directly here rather than by racing two uplinks, because the window this closes
// is exactly the one a wire test cannot hold open: it is the gap between a claim and a close.
func TestAnUplinkStopsBeingServedOnceItsTerminalIsClaimed(t *testing.T) {
	t.Parallel()
	h := newHarness(t, registryFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")

	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.expectEvent(2*time.Second, "registry") // its own registry.user.online

	uplinks := h.relay.hub.membersIn("uplink:" + testMachine)
	if len(uplinks) != 1 {
		t.Fatalf("expected one uplink connection, found %d", len(uplinks))
	}
	if !uplinks[0].claimTerminal() {
		t.Fatalf("something had already claimed this connection")
	}

	machine.sendJSON("uplink", "", map[string]any{
		"type": "uplink.session.upsert", "session": registrySession("s-after-fence", testMachine, "2026-08-15T11:00:00.000Z"),
	})
	owner.expectNoEvent(300 * time.Millisecond)
	if owner.room(map[string]string{"type": "session.join", "sessionId": "s-after-fence"}, "r1") {
		t.Fatalf("a connection whose terminal was claimed still wrote to the registry")
	}
}

// F1: a superseded uplink is told why, closed, and does not repopulate the registry.
func TestASupersededUplinkIsFencedAndCannotRepopulateTheRegistry(t *testing.T) {
	t.Parallel()
	h := newHarness(t, registryFixture(), nil)

	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.expectEvent(2*time.Second, "registry")

	first := h.dial(t)
	first.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	expectRegistry(t, owner, "registry.machine.online")
	first.sendJSON("uplink", "", map[string]any{
		"type": "uplink.hello", "sessions": []any{}, "fenceEpoch": 1, "writerId": "w-a",
	})
	expectRegistry(t, owner, "registry.machine.online")

	// A second host, same identity, a higher epoch: it takes the lease and the first is fenced.
	second := h.dial(t)
	second.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	second.sendJSON("uplink", "", map[string]any{
		"type": "uplink.hello", "sessions": []any{}, "fenceEpoch": 2, "writerId": "w-b",
	})

	fenced := decodeEvent(t, first.expectEvent(2*time.Second, "fenced"))
	if fenced["type"] != "machine.fenced" || fenced["reason"] != "identity-fenced" {
		t.Fatalf("the fenced event carried %v", fenced)
	}
	if fenced["fenceEpoch"] != float64(2) {
		t.Errorf("fenceEpoch = %v, want the epoch that now holds the lease", fenced["fenceEpoch"])
	}
	if code := first.closeCode(2 * time.Second); code == 0 {
		t.Fatalf("a fenced uplink was not closed")
	}

	// Now the loser reconnects with its old epoch. It is fenced *before* anything it said is
	// applied: a superseded writer describing sessions is describing the other host's machine.
	loser := h.dial(t)
	loser.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	loser.sendJSON("uplink", "", map[string]any{
		"type":       "uplink.hello",
		"sessions":   []any{registrySession("s-from-the-loser", testMachine, "2026-08-15T12:00:00.000Z")},
		"fenceEpoch": 1, "writerId": "w-a",
	})
	loser.expectEvent(2*time.Second, "fenced")
	loser.closeCode(2 * time.Second)

	if owner.room(map[string]string{"type": "session.join", "sessionId": "s-from-the-loser"}, "r1") {
		t.Fatalf("a fenced uplink's hello repopulated the registry")
	}
}

// An uplink that presents no lease at all is served: an older daemon, or one with no state dir
// counter, must still be able to describe itself.
func TestAnUplinkWithNoLeaseIsStillServed(t *testing.T) {
	t.Parallel()
	h := newHarness(t, registryFixture(), nil)
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.expectEvent(2*time.Second, "registry")

	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	expectRegistry(t, owner, "registry.machine.online")
	machine.sendJSON("uplink", "", map[string]any{
		"type": "uplink.hello", "sessions": []any{registrySession("s-no-lease", testMachine, "2026-08-15T11:00:00.000Z")},
	})
	expectRegistry(t, owner, "registry.session.upsert")
	machine.expectNothing(200 * time.Millisecond)
}

// Presence: a daemon's local viewers merge in unverified, a relay attach is verified, and the
// machine hears both.
func TestPresenceMergesTheDaemonsViewersWithTheRelaysOwn(t *testing.T) {
	t.Parallel()
	h := newHarness(t, registryFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")

	machine.sendJSON("uplink", "", map[string]any{
		"type": "uplink.presence", "sessionId": testSession,
		"viewers": []any{map[string]string{"userId": "u-local", "name": "At the keyboard"}},
	})
	presence := decodeEvent(t, machine.expectEvent(2*time.Second, "presence"))
	viewers, _ := presence["viewers"].([]any)
	if len(viewers) != 1 {
		t.Fatalf("presence carried %v", presence)
	}
	local, _ := viewers[0].(map[string]any)
	if local["userId"] != "u-local" || local["verified"] != false {
		t.Fatalf("a daemon-local viewer was reported as %v, want verified:false", local)
	}

	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.expectEvent(2*time.Second, "registry")
	owner.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1")

	presence = decodeEvent(t, owner.expectEvent(2*time.Second, "presence"))
	viewers, _ = presence["viewers"].([]any)
	if len(viewers) != 2 {
		t.Fatalf("presence after a relay attach carried %v", presence)
	}
	// Sorted by user id: u-local, then u-owner.
	relayViewer, _ := viewers[1].(map[string]any)
	if relayViewer["userId"] != testOwner || relayViewer["verified"] != true || relayViewer["name"] != "Owner" {
		t.Fatalf("the relay viewer was reported as %v, want the display name and verified:true", relayViewer)
	}
	// The machine was told too -- presence is emitted to the session room *and* the uplink.
	machine.expectEvent(2*time.Second, "presence")

	// Leaving retires the viewer and tells the machine, which is the only party that can close its
	// own `relay:<machineId>:<userId>` attachment.
	owner.room(map[string]string{"type": "session.leave", "sessionId": testSession}, "r2")
	left := decodeEvent(t, machine.expectEvent(2*time.Second, "viewer.left"))
	if left["type"] != "relay.viewer.left" || left["userId"] != testOwner || left["sessionId"] != testSession {
		t.Fatalf("viewer.left carried %v", left)
	}
}

// A machine's last uplink going away is announced, and its daemon-local viewers are cleared.
func TestAMachineGoingAwayIsAnnouncedToItsAudience(t *testing.T) {
	t.Parallel()
	h := newHarness(t, registryFixture(), nil)
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.expectEvent(2*time.Second, "registry")

	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	expectRegistry(t, owner, "registry.machine.online")

	// A second uplink for the same machine: the first closing must not report it offline.
	second := h.dial(t)
	second.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	// "There are two uplinks" is this case's precondition, and `ready` does not establish it: attach
	// registers the uplink *after* the handshake, on this connection's own goroutine, so a first
	// uplink whose teardown wins that race counts one uplink and announces the machine offline --
	// exactly the event the assertion below forbids. Waited for rather than assumed; see
	// uplinkBarrier.
	second.uplinkBarrier("attach-second")

	_ = machine.socket.CloseNow()
	owner.expectNoEvent(300 * time.Millisecond)

	_ = second.socket.CloseNow()
	offline := expectRegistry(t, owner, "registry.machine.offline")
	if offline["machineId"] != testMachine {
		t.Fatalf("registry.machine.offline carried %v", offline)
	}
}

// The daemon-local viewers an uplink reported are cleared when the machine's *last* uplink goes,
// including the ones reported by an earlier, overlapping connection.
//
// `live-core.ts` keeps that set per connection and drops it on the floor when a non-last uplink
// leaves, so a daemon that reconnects -- two uplinks live at once, which every reconnect produces --
// leaves the sessions its old process reported viewers for named in every presence list until the
// relay restarts. Keeping the set per machine is what makes the survivor able to clear them.
func TestPresenceReportedByAReplacedUplinkIsStillCleared(t *testing.T) {
	t.Parallel()
	h := newHarness(t, registryFixture(), nil)

	first := h.dial(t)
	first.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	first.sendJSON("uplink", "", map[string]any{
		"type": "uplink.presence", "sessionId": testSession,
		"viewers": []any{map[string]string{"userId": "u-local", "name": "At the keyboard"}},
	})
	first.expectEvent(2*time.Second, "presence")

	// The reconnect: two uplinks live at once, then the old one goes.
	second := h.dial(t)
	second.hello(h.token(t, tokens.KindMachine, testMachine), "h")

	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.expectEvent(2*time.Second, "registry")
	owner.room(map[string]string{"type": "session.join", "sessionId": testSession}, "r1")
	owner.expectEvent(2*time.Second, "presence")

	_ = first.socket.CloseNow()
	_ = second.socket.CloseNow()

	// The last uplink leaving clears every session *any* of this machine's uplinks reported.
	for {
		envelope := owner.nextEvent(2 * time.Second)
		if envelope.Type != "presence" {
			continue
		}
		payload := decodeEvent(t, envelope)
		viewers, _ := payload["viewers"].([]any)
		for _, entry := range viewers {
			viewer, _ := entry.(map[string]any)
			if viewer["userId"] == "u-local" {
				t.Fatalf("a replaced uplink's daemon-local viewers survived the machine going away: %v", payload)
			}
		}
		return
	}
}

// A user going offline is announced once, on the last of their connections.
func TestAUserIsAnnouncedOnlineOnceAndOfflineOnce(t *testing.T) {
	t.Parallel()
	h := newHarness(t, registryFixture(), nil)

	watcher := h.dial(t)
	watcher.hello(h.token(t, tokens.KindUser, testWatcher), "h")
	watcher.expectEvent(2*time.Second, "registry") // its own

	first := h.dial(t)
	first.hello(h.token(t, tokens.KindUser, testViewer), "h")
	online := expectRegistry(t, watcher, "registry.user.online")
	if online["userId"] != testViewer {
		t.Fatalf("registry.user.online carried %v", online)
	}

	second := h.dial(t)
	second.hello(h.token(t, tokens.KindUser, testViewer), "h")
	watcher.expectNoEvent(200 * time.Millisecond) // already online: no second announcement

	_ = first.socket.CloseNow()
	watcher.expectNoEvent(200 * time.Millisecond) // still connected elsewhere

	_ = second.socket.CloseNow()
	offline := expectRegistry(t, watcher, "registry.user.offline")
	if offline["userId"] != testViewer {
		t.Fatalf("registry.user.offline carried %v", offline)
	}
}

// `uplink.key.grant` is served: the grant is stored and handed to the grantee, and the uplink keeps
// working afterwards.
//
// The behaviour itself has its own file (keygrant_test.go); what this case holds is the *sequence*,
// since a grant arrives interleaved with the registry traffic a live uplink is already producing.
// The old version of this test asserted the opposite -- that a grant was refused with a log line --
// which is what it cost to leave `KeyGrant` unserved: a grantee unable to decrypt an archive with
// nothing on the client to say why.
func TestAKeyGrantIsServedBetweenRegistryEvents(t *testing.T) {
	t.Parallel()
	h := newHarness(t, registryFixture(), nil)
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.expectEvent(2*time.Second, "registry")

	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	expectRegistry(t, owner, "registry.machine.online")

	machine.sendJSON("uplink", "", map[string]any{
		"type": "uplink.key.grant",
		"grant": map[string]any{
			"machineId": testMachine, "scope": "machine", "granteeUserId": testOwner,
			"boxedKey": "k", "nonce": "n", "senderPublicKey": "p",
		},
	})
	if envelope := owner.next(2 * time.Second); envelope.Type != "key.grant" {
		t.Fatalf("expected key.grant, got %+v", envelope)
	}
	// A grant is not a registry event and must not appear as one: it goes to the grantee's own
	// room, while every `registry.*` event goes to whoever may see the machine.
	owner.expectNoEvent(200 * time.Millisecond)
	machine.expectNothing(100 * time.Millisecond)

	// The connection still works.
	machine.sendJSON("uplink", "", map[string]any{
		"type": "uplink.session.upsert", "session": registrySession("s-after-grant", testMachine, "2026-08-15T11:00:00.000Z"),
	})
	expectRegistry(t, owner, "registry.session.upsert")
}

// The path style crosses the relay, and an unrecognised one is erased rather than fatal.
//
// This is the Go half of what `packages/relay/src/live.test.ts` asserted before that file was
// deleted with the TypeScript relay, and it is here because the port had dropped the field
// outright: `MachineInfo` carried `capabilities` and `adapters` and nothing else, so a client on
// the far side of a Go relay learned nothing about how its machine spells paths and fell back to
// guessing from its own platform -- issue #33, which #78 fixed and which the cutover would
// otherwise have quietly reopened.
//
// The third case is the one worth having. `PathStyleField` is `.catch(undefined)`, so a style a
// newer daemon names must degrade to "did not say" instead of failing the whole hello; a relay
// that refused it would take the machine's entire row down over a forward-compatible hint.
func TestTheHelloPathStyleCrossesTheRelayAndAnUnknownOneIsErased(t *testing.T) {
	t.Parallel()
	h := newHarness(t, registryFixture(), nil)

	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.expectEvent(2*time.Second, "registry") // registry.user.online, for itself

	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	online := expectRegistry(t, owner, "registry.machine.online")
	info, _ := online["machine"].(map[string]any)
	if _, present := info["pathStyle"]; present {
		t.Errorf("pathStyle was present before any hello stated it: %v", info)
	}

	// Stated, and carried through verbatim.
	machine.sendJSON("uplink", "", map[string]any{
		"type": "uplink.hello", "sessions": []any{}, "capabilities": []string{"claude"},
		"pathStyle": "windows",
	})
	online = expectRegistry(t, owner, "registry.machine.online")
	info, _ = online["machine"].(map[string]any)
	if info["pathStyle"] != "windows" {
		t.Errorf("pathStyle = %v after a hello that said windows", info["pathStyle"])
	}

	// Not stated: absent again, never defaulted to posix.
	machine.sendJSON("uplink", "", map[string]any{
		"type": "uplink.hello", "sessions": []any{}, "capabilities": []string{"claude"},
	})
	online = expectRegistry(t, owner, "registry.machine.online")
	info, _ = online["machine"].(map[string]any)
	if _, present := info["pathStyle"]; present {
		t.Errorf("pathStyle = %v after a hello that said nothing", info["pathStyle"])
	}

	// Named by a newer peer: the hello still applies, and the field reads as "did not say".
	machine.sendJSON("uplink", "", map[string]any{
		"type": "uplink.hello", "sessions": []any{}, "capabilities": []string{"claude"},
		"pathStyle": "plan9",
	})
	online = expectRegistry(t, owner, "registry.machine.online")
	info, _ = online["machine"].(map[string]any)
	if _, present := info["pathStyle"]; present {
		t.Errorf("an unrecognised pathStyle was forwarded as %v", info["pathStyle"])
	}
	if capabilities, _ := info["capabilities"].([]any); len(capabilities) != 1 {
		t.Errorf("the hello carrying an unknown pathStyle was not applied: %v", info)
	}

	// A wrong *type* is dropped too, not refused, because `.catch()` swallows every failure and
	// not merely an unknown member. Measured against the TypeScript this replaces:
	// `PathStyleField.parse` answers `undefined` for 123, null, {}, [] and true alike, and
	// `UplinkHello.safeParse` still succeeds. Refusing here would make the Go relay stricter than
	// the one it replaces and drop a machine's whole row over a member no reader needs.
	for _, wrong := range []any{123, nil, map[string]any{}, []any{}, true} {
		machine.sendJSON("uplink", "", map[string]any{
			"type": "uplink.hello", "sessions": []any{}, "capabilities": []string{"claude"},
			"pathStyle": wrong,
		})
		online = expectRegistry(t, owner, "registry.machine.online")
		info, _ = online["machine"].(map[string]any)
		if _, present := info["pathStyle"]; present {
			t.Errorf("pathStyle %v was forwarded as %v", wrong, info["pathStyle"])
		}
		if capabilities, _ := info["capabilities"].([]any); len(capabilities) != 1 {
			t.Errorf("a hello carrying pathStyle %v was refused outright: %v", wrong, info)
		}
	}
}
