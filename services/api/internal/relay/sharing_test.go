package relay

import (
	"context"
	"errors"
	"net/http"
	"testing"
)

// The sharing switch, from the outside: the route that flips it, the surfaces that obey it, and the
// one caller it is reported to.
//
// The *rule* is pinned one layer down -- `TestTheSharingSwitchGatesTheMachineLayer` in role_test.go
// asserts the lattice, and `TestVisibilityRoomsAreEquivalentToTheLattice` asserts that the rooms are
// a decomposition of it, which covers the broadcast half without being told about sharing at all.
// What is left here is what those two cannot see: the HTTP surface, the daemon-facing roster, and
// the one route that authorizes against a workspace instead of a machine and so had to be gated by
// hand.

// ---- PUT /machines/{id}/sharing ---------------------------------------------------------------

// The owner may flip it, and the flip is visible to the very next read.
//
// Both directions in one case, deliberately: the interesting failure is a route that writes but
// whose read path caches, and a test that only turned sharing *on* would pass against a store that
// ignored `false`.
func TestTheOwnerMayFlipTheSharingSwitchBothWays(t *testing.T) {
	harness := newMachineHarness(t)

	for _, want := range []bool{false, true, false} {
		wrote := harness.call(t, http.MethodPut, "/machines/"+testMachine+"/sharing", testOwner,
			map[string]any{"shared": want})
		if wrote.Status != http.StatusOK {
			t.Fatalf("setting shared=%v answered %d: %s", want, wrote.Status, wrote.Body)
		}
		read := harness.call(t, http.MethodGet, "/machines/"+testMachine+"/permissions", testOwner, nil)
		if read.Status != http.StatusOK {
			t.Fatalf("reading the permissions back answered %d: %s", read.Status, read.Body)
		}
		var permissions struct {
			Shared bool `json:"shared"`
		}
		read.json(t, &permissions)
		if permissions.Shared != want {
			t.Errorf("after setting shared=%v the permissions read says %v", want, permissions.Shared)
		}
	}
}

// A body without `shared` is a **400**, not a silent `false`.
//
// This is the one route where a malformed request read as its zero value would be a *revocation*, so
// the distinction jsonx.RequiredBool draws is load-bearing rather than tidy. 400 rather than the
// concealed 401 for the reason the other bodies on this plane are: the caller sent it and learns
// nothing about this relay from being told it was rejected -- `ownerOnly` has already passed.
func TestTheSharingRouteRefusesABodyWithoutTheMember(t *testing.T) {
	harness := newMachineHarness(t)

	for _, body := range []any{
		map[string]any{},                 // absent
		map[string]any{"shared": nil},    // null
		map[string]any{"shared": "true"}, // a string, which `encoding/json` would not coerce
		map[string]any{"shared": 1},      // a number
		map[string]any{"sharing": true},  // the wrong member name
	} {
		answer := harness.call(t, http.MethodPut, "/machines/"+testMachine+"/sharing", testOwner, body)
		if answer.Status != http.StatusBadRequest {
			t.Errorf("the body %v answered %d, want 400: %s", body, answer.Status, answer.Body)
		}
	}

	// And the machine is untouched by every one of those. A route that refused the body *after*
	// writing would leave the switch off with a 400 on top of it.
	read := harness.call(t, http.MethodGet, "/machines/"+testMachine+"/permissions", testOwner, nil)
	var permissions struct {
		Shared bool `json:"shared"`
	}
	read.json(t, &permissions)
	if !permissions.Shared {
		t.Error("a refused body switched sharing off anyway")
	}
}

// A machine principal is refused its own switch.
//
// The route is behind the `user` gate, so a daemon cannot flip it even for the host it *is* -- which
// is narrower than the four routes with a self-machine bypass and is right for the same reason
// `/keys` refuses one: this is a person's decision about who may reach their host, and a daemon
// holding the machine's uplink token is not that person.
func TestAMachineCannotFlipItsOwnSharingSwitch(t *testing.T) {
	harness := newMachineHarness(t)
	answer := harness.call(t, http.MethodPut, "/machines/"+testMachine+"/sharing",
		"machine:"+testMachine, map[string]any{"shared": false})
	if answer.Status != http.StatusUnauthorized {
		t.Fatalf("a machine flipped its own switch with %d: %s", answer.Status, answer.Body)
	}
}

// ---- what the flip announces ------------------------------------------------------------------

// Switching sharing off revokes every derived role at the daemon; switching it back on restores
// them.
//
// This is the property that makes the switch enforcement rather than concealment: the daemon's own
// authorizer keys on the roster it is told, so a relay that hid the machine from the roster but left
// the daemon's copy in place would refuse the REST reads and still accept a direct write over an
// established channel.
//
// Nothing in the sharing route computes the announcement. It reuses `announceDerivedSet`, which
// diffs `computeMachineShares` across the write -- so what a daemon is told here is byte for byte
// what its next reconnect and the next share sweep would tell it.
func TestSwitchingSharingOffRevokesTheWholeRosterAndBackOnRestoresIt(t *testing.T) {
	harness := newMachineHarness(t)

	off := harness.call(t, http.MethodPut, "/machines/"+testMachine+"/sharing", testOwner,
		map[string]any{"shared": false})
	if off.Status != http.StatusOK {
		t.Fatalf("switching sharing off answered %d: %s", off.Status, off.Body)
	}
	revoked := harness.announce.seen(machineRevokedEvent)
	// The workspace's admin and viewer both had access through the default grid; the keyless member
	// never reached the roster for want of a public key, so there is nothing to revoke for them.
	if len(revoked) != 2 {
		t.Fatalf("switching off announced %d revocations, want the two roles the grid granted: %+v",
			len(revoked), revoked)
	}
	// The owner is never named. A daemon seeds its owner grantee from `GET /machines/{id}/owner`
	// rather than from a share, so a revocation naming them is a frame it must refuse -- and one it
	// would be dangerous to honour.
	for _, frame := range revoked {
		payload, ok := frame.Payload.(ShareRevoked)
		if !ok {
			t.Fatalf("a revocation carried %T, want ShareRevoked", frame.Payload)
		}
		if payload.UserID == testOwner {
			t.Error("switching sharing off revoked the machine's owner")
		}
	}

	// The derived set is genuinely empty now, not merely diffed to nothing.
	shares, err := computeMachineShares(context.Background(), harness.store, testMachine)
	if err != nil {
		t.Fatalf("computeMachineShares: %v", err)
	}
	if len(shares) != 0 {
		t.Errorf("an unshared machine still derives a roster: %+v", shares)
	}

	harness.announce.forget()
	on := harness.call(t, http.MethodPut, "/machines/"+testMachine+"/sharing", testOwner,
		map[string]any{"shared": true})
	if on.Status != http.StatusOK {
		t.Fatalf("switching sharing back on answered %d: %s", on.Status, on.Body)
	}
	if granted := harness.announce.seen(machineShareEvent); len(granted) != 2 {
		t.Errorf("switching back on announced %d grants, want the two it revoked: %+v",
			len(granted), granted)
	}
}

// Writing the value it already has announces nothing.
//
// The uplink is shared with session traffic, and a settings page that re-sent the current state
// would otherwise emit a frame per member of the workspace. The route is still idempotent rather
// than a 409: there is no conflict for the caller to act on.
func TestSettingSharingToItsCurrentValueAnnouncesNothing(t *testing.T) {
	harness := newMachineHarness(t)
	answer := harness.call(t, http.MethodPut, "/machines/"+testMachine+"/sharing", testOwner,
		map[string]any{"shared": true})
	if answer.Status != http.StatusOK {
		t.Fatalf("a no-op write answered %d: %s", answer.Status, answer.Body)
	}
	if frames := harness.announce.all(); len(frames) != 0 {
		t.Errorf("a no-op write announced %d frames: %+v", len(frames), frames)
	}
}

// ---- GET /machines and GET /machines/access ---------------------------------------------------

// An unshared machine leaves **both** lists for everybody but its owner, and the two agree.
//
// They have to be checked together: `GET /machines/access` documents that its row set is byte for
// byte `GET /machines`', so a client can join them by id. A gate applied to one and not the other
// produces a machine drawn with no permission or a permission with no machine, and each of those is
// a blank pane somebody has to debug.
func TestAnUnsharedMachineLeavesBothMachineListsForEverybodyButItsOwner(t *testing.T) {
	harness := newMachineHarness(t)
	if answer := harness.call(t, http.MethodPut, "/machines/"+testMachine+"/sharing", testOwner,
		map[string]any{"shared": false}); answer.Status != http.StatusOK {
		t.Fatalf("switching sharing off answered %d: %s", answer.Status, answer.Body)
	}

	listed := func(who string) map[string]bool {
		t.Helper()
		var machines []MachineInfo
		harness.call(t, http.MethodGet, "/machines", who, nil).json(t, &machines)
		var access []MachineAccess
		harness.call(t, http.MethodGet, "/machines/access", who, nil).json(t, &access)

		ids := map[string]bool{}
		for _, machine := range machines {
			ids[machine.MachineID] = true
		}
		accessIDs := map[string]bool{}
		for _, row := range access {
			accessIDs[row.MachineID] = true
		}
		if len(ids) != len(accessIDs) {
			t.Fatalf("%s sees %v in /machines and %v in /machines/access; the two must agree",
				who, ids, accessIDs)
		}
		for id := range ids {
			if !accessIDs[id] {
				t.Fatalf("%s sees %q in /machines and not in /machines/access", who, id)
			}
		}
		return ids
	}

	// The owner keeps it. They are the only person who can switch it back on, so hiding it from
	// them would be a one-way door.
	if owner := listed(testOwner); !owner[testMachine] {
		t.Errorf("the owner lost their own unshared machine: %v", owner)
	}
	// The workspace admin loses it, and keeps nothing else: the personal machine was never theirs.
	if admin := listed(testAdmin); admin[testMachine] || len(admin) != 0 {
		t.Errorf("a workspace admin still sees %v of an unshared machine's workspace", admin)
	}
}

// The switch is reported to its owner and to nobody else.
//
// `null` rather than `false` for a non-owner is the whole of the field's contract, and it is what
// the client keys on to decide whether to draw the toggle or the permission glyph. A `false` there
// would be a claim about every machine somebody else owns -- and, worse, would put a switch on the
// row of a machine the reader cannot change.
func TestTheSharingSwitchIsReportedToItsOwnerAlone(t *testing.T) {
	harness := newMachineHarness(t)

	sharedFor := func(who string) map[string]*bool {
		t.Helper()
		var access []MachineAccess
		harness.call(t, http.MethodGet, "/machines/access", who, nil).json(t, &access)
		out := map[string]*bool{}
		for _, row := range access {
			out[row.MachineID] = row.Shared
		}
		return out
	}

	owner := sharedFor(testOwner)
	if owner[testMachine] == nil || !*owner[testMachine] {
		t.Errorf("the owner was not told their machine is shared: %+v", owner[testMachine])
	}
	if admin := sharedFor(testAdmin); admin[testMachine] != nil {
		t.Errorf("a workspace admin was told the switch reads %v; it is not theirs to see",
			*admin[testMachine])
	}

	// And it follows the switch rather than being a constant.
	harness.call(t, http.MethodPut, "/machines/"+testPersonalMachine+"/sharing", testOwner,
		map[string]any{"shared": false})
	after := sharedFor(testOwner)
	if after[testPersonalMachine] == nil || *after[testPersonalMachine] {
		t.Errorf("after switching off, the owner reads %+v", after[testPersonalMachine])
	}

	// A machine principal's synthetic self-row carries null: a host is not a person and owns nothing.
	var own []MachineAccess
	harness.call(t, http.MethodGet, "/machines/access", "machine:"+testMachine, nil).json(t, &own)
	if len(own) != 1 || own[0].Shared != nil {
		t.Errorf("a machine principal's own row is %+v, want one row with a null switch", own)
	}
}

// ---- POST /machines/{id}/key-grants -----------------------------------------------------------

// The key-grant deposit obeys the switch, which it had to be told about by hand.
//
// Every other route on this plane resolves a **machine** scope and is gated by the lattice. This one
// asks about the machine's *workspace* instead -- its authorization is `CanWrite` there plus
// "grantee or manager" -- so the lattice never sees the machine id. Without the explicit check, a
// workspace member could keep depositing scope keys on a host whose owner had switched sharing off,
// which is the one write this plane has.
func TestAKeyGrantIsRefusedOnAnUnsharedMachine(t *testing.T) {
	harness := newMachineHarness(t)
	if answer := harness.call(t, http.MethodPut, "/machines/"+testMachine+"/sharing", testOwner,
		map[string]any{"shared": false}); answer.Status != http.StatusOK {
		t.Fatalf("switching sharing off answered %d: %s", answer.Status, answer.Body)
	}

	deposit := func(caller, grantee string) response {
		t.Helper()
		return harness.call(t, http.MethodPost, "/machines/"+testMachine+"/key-grants", caller,
			map[string]any{
				"machineId": testMachine, "scope": "session", "sessionId": testSession,
				"granteeUserId": grantee, "keyId": 1, "boxedKey": "boxed", "nonce": "nonce",
				"senderPublicKey": "pk-sender",
			})
	}

	// The workspace admin held `CanWrite` on the workspace and was a manager, so this is exactly the
	// caller the workspace-scoped ladder would have admitted.
	if refused := deposit(testAdmin, testAdmin); refused.Status != http.StatusUnauthorized {
		t.Errorf("a workspace admin deposited a grant on an unshared machine: %d %s",
			refused.Status, refused.Body)
	}
	// The owner, sealing to somebody else, is refused too: a credential for a person whose roster
	// entry is gone is a credential nobody can use and one the switch was flipped to prevent.
	if refused := deposit(testOwner, testAdmin); refused.Status != http.StatusUnauthorized {
		t.Errorf("the owner sealed a grant to a third party on an unshared machine: %d %s",
			refused.Status, refused.Body)
	}
	// The owner sealing to themselves still works. They keep full access to their own host, and the
	// archive read path needs their own unwrap material.
	if accepted := deposit(testOwner, testOwner); accepted.Status != http.StatusOK {
		t.Errorf("the owner could not seal a grant to themselves: %d %s",
			accepted.Status, accepted.Body)
	}
}

// ---- POST /archives/{sessionId}/fork ----------------------------------------------------------

// A fork must not land a session on an unshared machine.
//
// The second route that authorizes against a machine's **workspace** rather than the machine, and so
// the second the lattice's gate cannot reach. It is the loudest of the two: a fork ends in a
// `session.fork` frame on the target's uplink, which is a request to *run something there* -- so a
// workspace member could have made a host whose owner had just switched sharing off resume a
// conversation on it.
//
// `testAdmin` is the caller because they hold workspace `admin`, which is exactly the `CanWrite` the
// route asks for: this case fails on the switch and on nothing else. The refusal shares its 403 with
// the role failure, deliberately, so which of the two stopped the caller is not measurable.
func TestAForkIsRefusedOntoAnUnsharedMachine(t *testing.T) {
	harness := newArchiveHarness(t, true)
	harness.createArchive(t, pointer(testMachine))
	if err := harness.store.Registry().SetMachineShared(context.Background(), testMachine, false); err != nil {
		t.Fatalf("SetMachineShared: %v", err)
	}

	fork := func(who, newSessionID string) int {
		t.Helper()
		status, _ := harness.call(t, http.MethodPost, "/archives/"+testSession+"/fork", who,
			map[string]any{"targetMachineId": testMachine, "newSessionId": newSessionID, "cwd": "/repo"})
		return status
	}

	if status := fork(testAdmin, "s-fork-admin"); status != http.StatusForbidden {
		t.Errorf("a workspace admin forked onto an unshared machine: %d", status)
	}
	// The owner still may. They are the only person who can switch it back on, and refusing them
	// would make the switch a one-way door out of their own archives.
	if status := fork(testOwner, "s-fork-owner"); status != http.StatusOK {
		t.Errorf("the machine's owner could not fork onto their own unshared machine: %d", status)
	}
	if forks := harness.emitter.seen("session.fork"); len(forks) != 1 {
		t.Errorf("%d fork frames reached the uplink, want only the owner's: %+v", len(forks), forks)
	}
}

// ---- the @-mention filter ---------------------------------------------------------------------

// The mention filter obeys the switch, and it is the one place that had to be told twice.
//
// `entitledRecipients` walks the grid and the explicit share **by hand** rather than asking
// `EffectiveRole` -- its own doc says so, deliberately -- so the gate in the lattice does not reach
// it. Without the check there, an @-mention on an unshared machine is persisted for a workspace
// member and announced into their `user:<id>` room carrying this machine's id and the session's,
// which is the leak the switch exists to close arriving through the one door that does not ask.
//
// This case is what makes that duplication survivable: it fails if the second copy of the rule is
// ever dropped, and it is why the comment there names itself as a second derivation.
func TestTheMentionFilterObeysTheSharingSwitch(t *testing.T) {
	t.Parallel()

	// The workspace's admin holds `write` through the default grid, so on a shared machine they are
	// a legitimate recipient -- which is what makes the unshared answer a *change* rather than a
	// machine nobody could reach anyway.
	pending := map[string]int{testOwner: 1, testAdmin: 2}

	for _, testCase := range []struct {
		shared bool
		want   map[string]int
	}{
		{shared: true, want: map[string]int{testOwner: 1, testAdmin: 2}},
		// The owner keeps their own badge: they are working on their own host, and the arm that
		// admits them sits above the gate.
		{shared: false, want: map[string]int{testOwner: 1}},
	} {
		fixture := machineFixture()
		fixture.Machines[0].Shared = testCase.shared
		harness := newHarness(t, fixture, nil)

		allowed := harness.relay.entitledRecipients(context.Background(), testMachine, pending)
		if len(allowed) != len(testCase.want) {
			t.Fatalf("with shared=%v the filter allowed %v, want %v",
				testCase.shared, allowed, testCase.want)
		}
		for userID, count := range testCase.want {
			if allowed[userID] != count {
				t.Errorf("with shared=%v, %s got %d mentions, want %d",
					testCase.shared, userID, allowed[userID], count)
			}
		}
	}
}

// An unshared machine's owner keeps their badges **even when the role grid cannot be read**.
//
// The gate returns before the grid read, which is what makes this true, and it is worth its own case
// because the failure it prevents is silent and inverted: a `MachineRoleGrid` error returns the empty
// `allowed` map, and an empty map is a *clear* rather than a no-op. So a table the owner's own
// entitlement does not depend on could wipe their badges during an unrelated outage.
//
// Raised by an independent review of the fix above, which is the sort of thing a second pass is for:
// the first version of that fix filtered inside the loop, below the grid read, and had this bug.
func TestAnUnsharedMachinesOwnerKeepsMentionsThroughAGridFailure(t *testing.T) {
	t.Parallel()

	fixture := machineFixture()
	fixture.Machines[0].Shared = false
	harness := newHarness(t, fixture, nil)
	// The store the server resolves against, with only the grid read broken.
	harness.relay.store = brokenGridStore{Store: harness.relay.store}

	allowed := harness.relay.entitledRecipients(context.Background(), testMachine,
		map[string]int{testOwner: 3, testAdmin: 1})
	if allowed[testOwner] != 3 {
		t.Errorf("the owner's badge was cleared by a grid read failure: %v", allowed)
	}
	if _, leaked := allowed[testAdmin]; leaked {
		t.Errorf("a workspace admin survived on an unshared machine: %v", allowed)
	}
}

// brokenGridStore fails only `MachineRoleGrid`, so a case can assert what does not depend on it.
type brokenGridStore struct{ Store }

func (brokenGridStore) MachineRoleGrid(context.Context, string) (map[string]string, error) {
	return nil, errors.New("the role policy table is unreadable")
}
