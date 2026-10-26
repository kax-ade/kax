package relay

import (
	"context"
	"testing"
)

// The rooms are a *decomposition* of EffectiveRole, and this is what says so.
//
// `registry-rooms.test.ts` makes the same assertion on the TypeScript side and for the same reason:
// the room table in registry_rooms.go's header is a claim about an equivalence, and a claim in a
// comment drifts. So the equivalence is asserted by calling the real lattice --
// `CanRead(EffectiveRole(...))` -- over every (user, machine) pair of a fixture, and comparing it
// with whether the user's rooms intersect the machine's.
//
// If someone later adds a layer to EffectiveRole and forgets the room for it, this test fails
// rather than the relay quietly delivering registry events to fewer people than may see the
// subject -- or, far worse, to more.
func TestVisibilityRoomsAreEquivalentToTheLattice(t *testing.T) {
	t.Parallel()

	// Every shape the machine scope can take, each reachable by a different user: an owner, a
	// sharee with no workspace at all, a member of the machine's workspace, a member of a
	// *different* workspace, and a stranger. The last two are the ones a room bug shows up in.
	//
	// `m-unshared` is the sharing switch's entry, and it carries **both** derived relationships at
	// once -- a workspace whose member is `u-viewer`, and an explicit share to `u-sharee`. The gate
	// closes both, so the equivalence this test asserts is what keeps `machineAudience` from
	// broadcasting a machine's id, name and liveness to two people the lattice refuses every read
	// to. Nothing here had to be told about sharing: the assertion calls the real lattice.
	fixture := Fixture{
		Machines: []FixtureMachine{
			{ID: "m-personal", OwnerUserID: "u-owner", Shared: true},
			{ID: "m-ws", OwnerUserID: "u-owner", WorkspaceID: "ws-1", Shared: true},
			{ID: "m-other-ws", OwnerUserID: "u-other-owner", WorkspaceID: "ws-2", Shared: true},
			{ID: "m-unshared", OwnerUserID: "u-owner", WorkspaceID: "ws-1"},
			// Deny wins (issue #139): a workspace admin denied by name, and a workspace role the
			// grid sets to `none`. Both join `ws:ws-3` by membership, and `u-denied` joins
			// `share:m-deny` by holding a row -- so a room intersection would address both.
			{ID: "m-deny", OwnerUserID: "u-owner", WorkspaceID: "ws-3", Shared: true},
		},
		Shares: []FixtureShare{
			{MachineID: "m-personal", UserID: "u-sharee", Role: ShareCollaborator},
			// A share whose role is outside the vocabulary. The lattice keys on row *presence*, so
			// this still grants -- and the room must still be joined.
			{MachineID: "m-other-ws", UserID: "u-odd", Role: "something-else"},
			// A grant the switch overrules. See the note on `m-unshared` above.
			{MachineID: "m-unshared", UserID: "u-sharee", Role: ShareCollaborator},
			{MachineID: "m-deny", UserID: "u-denied", Role: ShareDenied},
		},
		WorkspaceMembers: []FixtureMember{
			{WorkspaceID: "ws-1", UserID: "u-viewer", Role: RoleViewer},
			{WorkspaceID: "ws-2", UserID: "u-other-member", Role: RoleMember},
			{WorkspaceID: "ws-3", UserID: "u-denied", Role: RoleAdmin},
			{WorkspaceID: "ws-3", UserID: "u-gridless", Role: RoleViewer},
			{WorkspaceID: "ws-3", UserID: "u-ws3-member", Role: RoleMember},
		},
	}
	store := NewFixtureStore(fixture)
	ctx := context.Background()
	if err := store.Registry().ReplaceMachineRoleGrid(ctx, "m-deny", map[Role]Permission{
		RoleOwner: PermissionWrite, RoleAdmin: PermissionWrite, RoleMember: PermissionRead, RoleViewer: PermissionNone,
	}); err != nil {
		t.Fatalf("ReplaceMachineRoleGrid: %v", err)
	}

	users := []string{"u-owner", "u-other-owner", "u-sharee", "u-viewer", "u-other-member", "u-odd", "u-nobody",
		"u-denied", "u-gridless", "u-ws3-member"}
	for _, userID := range users {
		visibility, err := readVisibility(ctx, store, userID)
		if err != nil {
			t.Fatalf("readVisibility(%s): %v", userID, err)
		}
		// The rooms a socket for this user holds: `user:<id>` from the handshake, plus its
		// visibility rooms. Exactly what Server.attach joins.
		held := map[string]bool{userRoom(userID): true}
		for _, room := range visibilityRooms(visibility) {
			held[room] = true
		}

		for _, fixtureMachine := range fixture.Machines {
			machine, err := store.FindMachine(ctx, fixtureMachine.ID)
			if err != nil {
				t.Fatalf("FindMachine(%s): %v", fixtureMachine.ID, err)
			}
			addressed := false
			audience, err := machineAudience(ctx, store, machine)
			if err != nil {
				t.Fatalf("machineAudience(%s): %v", machine.ID, err)
			}
			for _, room := range audience {
				if held[room] {
					addressed = true
					break
				}
			}

			role, err := EffectiveRole(ctx, store, userID, RoleScope{MachineID: machine.ID})
			if err != nil {
				t.Fatalf("EffectiveRole(%s, %s): %v", userID, machine.ID, err)
			}
			if entitled := CanRead(role); addressed != entitled {
				t.Errorf("machine %s: user %s is addressed=%v but the lattice says %v (role %q)",
					machine.ID, userID, addressed, entitled, role)
			}
		}
	}
}

// A machine whose row cannot be read is addressed **nowhere**.
//
// `share:<machineId>` is the tempting answer and it is wrong: a socket can still hold that room
// from a grant that no longer exists, so addressing it delivers precisely to the people whose
// entitlement can no longer be confirmed.
func TestAnUnreadableMachineHasNoAudience(t *testing.T) {
	t.Parallel()
	if rooms := machineRoomsUnknown("m-gone"); len(rooms) != 0 {
		t.Fatalf("an unreadable machine was addressed to %v, want nowhere", rooms)
	}
}

// A user's own online/offline transition reaches themselves and their workspaces -- and not the
// people they have shared a machine with.
//
// A `Share` grants sight of *a machine*, and the relay already reports a machine's liveness
// separately; it does not follow that a grantee should be told when the grantor opens a laptop.
func TestUserPresenceIsNotAddressedToSharees(t *testing.T) {
	t.Parallel()
	rooms := userPresenceRooms("u-owner", []string{"ws-1"})
	want := map[string]bool{"user:u-owner": true, "ws:ws-1": true}
	if len(rooms) != len(want) {
		t.Fatalf("userPresenceRooms = %v, want exactly %v", rooms, want)
	}
	for _, room := range rooms {
		if !want[room] {
			t.Errorf("userPresenceRooms included %q, which is not a room this transition may reach", room)
		}
	}
}
