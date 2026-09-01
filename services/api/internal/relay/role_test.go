package relay

import (
	"context"
	"errors"
	"testing"
)

// The lattice's equivalence oracle.
//
// # What these cases are
//
// The first eight are `packages/relay/src/effective-role.test.ts`, case for case and name for
// name, because that suite is what the shipped TypeScript lattice is pinned by: if the Go port
// answers every question that suite asks the way it answers them, the two agree on the whole of
// the behaviour anyone has written down. The rest are the corners *neither* suite covers and
// that a port is most likely to get wrong -- a share shadowing the machine owner, a share role
// outside the vocabulary, an explicit workspace beating the machine's own.
//
// The room-path cases (owner joins, stranger denied, workspace viewer admitted, share without a
// workspace admitted) are asserted over the wire instead, by TypeScript clients driving the
// running Go server: `packages/relay/src/go-relay-conformance.test.ts`.
func TestEffectiveRoleMatchesTheTypeScriptLattice(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name    string
		fixture Fixture
		userID  string
		scope   RoleScope
		want    Role
	}{
		{
			name:   "returns none when the user is not a workspace member",
			userID: "u-1", scope: RoleScope{WorkspaceID: "ws-1"}, want: RoleNone,
		},
		{
			name: "returns the workspace member role",
			fixture: Fixture{WorkspaceMembers: []FixtureMember{
				{WorkspaceID: "ws-1", UserID: "u-1", Role: RoleMember},
			}},
			userID: "u-1", scope: RoleScope{WorkspaceID: "ws-1"}, want: RoleMember,
		},
		{
			name: "prefers project membership over workspace membership",
			fixture: Fixture{
				Projects:         []FixtureProject{{ID: "p-1", WorkspaceID: "ws-1"}},
				WorkspaceMembers: []FixtureMember{{WorkspaceID: "ws-1", UserID: "u-1", Role: RoleViewer}},
				ProjectMembers:   []FixtureMember{{ProjectID: "p-1", UserID: "u-1", Role: RoleAdmin}},
			},
			userID: "u-1", scope: RoleScope{ProjectID: "p-1"}, want: RoleAdmin,
		},
		{
			name: "uses project workspace membership when there is no project member row",
			fixture: Fixture{
				Projects:         []FixtureProject{{ID: "p-1", WorkspaceID: "ws-1"}},
				WorkspaceMembers: []FixtureMember{{WorkspaceID: "ws-1", UserID: "u-1", Role: RoleMember}},
			},
			userID: "u-1", scope: RoleScope{ProjectID: "p-1"}, want: RoleMember,
		},
		{
			// The union, in the direction that used to be a downgrade. An `observer` grant on a
			// workspace admin **no longer demotes them**: the two layers add, and a maximum can
			// only raise. Demoting one person is what `denied` is for -- the case below.
			name: "a grant unions with workspace membership instead of replacing it",
			fixture: Fixture{
				Machines:         []FixtureMachine{{ID: "m-1", OwnerUserID: "u-owner", WorkspaceID: "ws-1", Shared: true}},
				WorkspaceMembers: []FixtureMember{{WorkspaceID: "ws-1", UserID: "u-1", Role: RoleAdmin}},
				Shares:           []FixtureShare{{MachineID: "m-1", UserID: "u-1", Role: ShareObserver}},
			},
			userID: "u-1", scope: RoleScope{MachineID: "m-1"}, want: RoleAdmin,
		},
		{
			name: "a denied grant beats the workspace role outright",
			fixture: Fixture{
				Machines:         []FixtureMachine{{ID: "m-1", OwnerUserID: "u-owner", WorkspaceID: "ws-1", Shared: true}},
				WorkspaceMembers: []FixtureMember{{WorkspaceID: "ws-1", UserID: "u-1", Role: RoleAdmin}},
				Shares:           []FixtureShare{{MachineID: "m-1", UserID: "u-1", Role: ShareDenied}},
			},
			userID: "u-1", scope: RoleScope{MachineID: "m-1"}, want: RoleNone,
		},
		{
			// The grid's default, and the one place it differs from the mapping it replaces: a
			// plain workspace `member` used to hold write access on every machine in the
			// workspace. `viewer` is read, which `CanWrite` refuses.
			name: "the default grid makes a workspace member a viewer on a machine",
			fixture: Fixture{
				Machines:         []FixtureMachine{{ID: "m-1", OwnerUserID: "u-owner", WorkspaceID: "ws-1", Shared: true}},
				WorkspaceMembers: []FixtureMember{{WorkspaceID: "ws-1", UserID: "u-1", Role: RoleMember}},
			},
			userID: "u-1", scope: RoleScope{MachineID: "m-1"}, want: RoleViewer,
		},
		{
			// ...and a grant is how that member gets write back, which is the pane's whole point.
			name: "a collaborator grant raises a member the grid left at read",
			fixture: Fixture{
				Machines:         []FixtureMachine{{ID: "m-1", OwnerUserID: "u-owner", WorkspaceID: "ws-1", Shared: true}},
				WorkspaceMembers: []FixtureMember{{WorkspaceID: "ws-1", UserID: "u-1", Role: RoleMember}},
				Shares:           []FixtureShare{{MachineID: "m-1", UserID: "u-1", Role: ShareCollaborator}},
			},
			userID: "u-1", scope: RoleScope{MachineID: "m-1"}, want: RoleMember,
		},
		{
			name:    "returns owner for the machine owner",
			fixture: Fixture{Machines: []FixtureMachine{{ID: "m-1", OwnerUserID: "u-owner", WorkspaceID: "ws-1", Shared: true}}},
			userID:  "u-owner", scope: RoleScope{MachineID: "m-1"}, want: RoleOwner,
		},
		{
			name: "uses machine workspace membership when there is no machine share",
			fixture: Fixture{
				Machines:         []FixtureMachine{{ID: "m-1", OwnerUserID: "u-owner", WorkspaceID: "ws-1", Shared: true}},
				WorkspaceMembers: []FixtureMember{{WorkspaceID: "ws-1", UserID: "u-1", Role: RoleAdmin}},
			},
			userID: "u-1", scope: RoleScope{MachineID: "m-1"}, want: RoleAdmin,
		},

		// --- corners neither suite covers -------------------------------------------------
		{
			// This used to resolve to `viewer`: the share layer returned unconditionally and so
			// shadowed the owner check below it. Ownership is now read **first**, which is what
			// makes the next case survivable.
			name: "a share can no longer shadow the machine owner",
			fixture: Fixture{
				Machines: []FixtureMachine{{ID: "m-1", OwnerUserID: "u-owner", Shared: true}},
				Shares:   []FixtureShare{{MachineID: "m-1", UserID: "u-owner", Role: ShareObserver}},
			},
			userID: "u-owner", scope: RoleScope{MachineID: "m-1"}, want: RoleOwner,
		},
		{
			// No route can write this row -- both writes refuse an owner-targeted grant -- but
			// the column is reachable by other means, and resolving it before ownership would
			// lock an owner out of their own host with nothing able to let them back in.
			name: "a denied grant on the owner does not lock them out",
			fixture: Fixture{
				Machines: []FixtureMachine{{ID: "m-1", OwnerUserID: "u-owner", Shared: true}},
				Shares:   []FixtureShare{{MachineID: "m-1", UserID: "u-owner", Role: ShareDenied}},
			},
			userID: "u-owner", scope: RoleScope{MachineID: "m-1"}, want: RoleOwner,
		},
		{
			// `Share.role` is free text in the schema. Everything that is not `collaborator`
			// maps to viewer, so an unknown role grants read rather than nothing -- which is
			// the direction that matters, because the alternative would be a role string
			// change silently revoking access.
			name: "a share role outside the vocabulary is a viewer, not a denial",
			fixture: Fixture{
				Machines: []FixtureMachine{{ID: "m-1", OwnerUserID: "u-owner", Shared: true}},
				Shares:   []FixtureShare{{MachineID: "m-1", UserID: "u-1", Role: ShareRole("wat")}},
			},
			userID: "u-1", scope: RoleScope{MachineID: "m-1"}, want: RoleViewer,
		},
		{
			name: "a collaborator share is a member",
			fixture: Fixture{
				Machines: []FixtureMachine{{ID: "m-1", OwnerUserID: "u-owner", Shared: true}},
				Shares:   []FixtureShare{{MachineID: "m-1", UserID: "u-1", Role: ShareCollaborator}},
			},
			userID: "u-1", scope: RoleScope{MachineID: "m-1"}, want: RoleMember,
		},
		{
			// An explicit workspace in the scope is not overwritten by the machine's own, so
			// "may this user see this machine as part of *that* workspace" is answerable.
			name: "an explicit workspace in the scope beats the machine's own",
			fixture: Fixture{
				Machines: []FixtureMachine{{ID: "m-1", OwnerUserID: "u-owner", WorkspaceID: "ws-machine", Shared: true}},
				WorkspaceMembers: []FixtureMember{
					{WorkspaceID: "ws-machine", UserID: "u-1", Role: RoleAdmin},
					{WorkspaceID: "ws-asked", UserID: "u-1", Role: RoleViewer},
				},
			},
			userID: "u-1", scope: RoleScope{MachineID: "m-1", WorkspaceID: "ws-asked"}, want: RoleViewer,
		},
		{
			name:    "a machine in no workspace grants nothing to a non-owner",
			fixture: Fixture{Machines: []FixtureMachine{{ID: "m-1", OwnerUserID: "u-owner", Shared: true}}},
			userID:  "u-1", scope: RoleScope{MachineID: "m-1"}, want: RoleNone,
		},
		{
			name:   "a machine that does not exist grants nothing",
			userID: "u-1", scope: RoleScope{MachineID: "m-gone"}, want: RoleNone,
		},
		{
			// The session layer does not exist on the relay side: session-layer grants live on
			// the daemon. A session id in the scope therefore changes no answer, which is what
			// makes `session.join`'s verdict identical to `machine.join`'s for the session's
			// machine.
			name:    "a session id in the scope changes nothing",
			fixture: Fixture{Machines: []FixtureMachine{{ID: "m-1", OwnerUserID: "u-owner", Shared: true}}},
			userID:  "u-owner", scope: RoleScope{MachineID: "m-1", SessionID: "s-1"}, want: RoleOwner,
		},
		{
			name:   "an empty scope grants nothing",
			userID: "u-1", scope: RoleScope{}, want: RoleNone,
		},
	}

	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			t.Parallel()
			role, err := EffectiveRole(context.Background(), NewFixtureStore(testCase.fixture),
				testCase.userID, testCase.scope)
			if err != nil {
				t.Fatalf("EffectiveRole: unexpected error %v", err)
			}
			if role != testCase.want {
				t.Errorf("EffectiveRole = %q, want %q", role, testCase.want)
			}
		})
	}
}

func TestRolePredicates(t *testing.T) {
	t.Parallel()
	roles := []Role{RoleOwner, RoleAdmin, RoleMember, RoleViewer, RoleNone}
	wantManage := []bool{true, true, false, false, false}
	wantWrite := []bool{true, true, true, false, false}
	wantRead := []bool{true, true, true, true, false}
	for index, role := range roles {
		if got := CanManage(role); got != wantManage[index] {
			t.Errorf("CanManage(%q) = %v, want %v", role, got, wantManage[index])
		}
		if got := CanWrite(role); got != wantWrite[index] {
			t.Errorf("CanWrite(%q) = %v, want %v", role, got, wantWrite[index])
		}
		if got := CanRead(role); got != wantRead[index] {
			t.Errorf("CanRead(%q) = %v, want %v", role, got, wantRead[index])
		}
	}
}

// failingStore is a store whose reads fail, for the one behaviour the fixture cannot express.
type failingStore struct {
	Store
	err error
}

func (s failingStore) FindShare(context.Context, string, string) (ShareRole, error) {
	return "", s.err
}

// A store failure denies, and it denies *as an error* rather than as RoleNone. The wire cannot
// tell the two apart -- both are `{"ok":false}` -- but the log must, or an outage looks exactly
// like a user asking about a machine they cannot see.
func TestEffectiveRoleReportsAStoreFailureRatherThanDenyingQuietly(t *testing.T) {
	t.Parallel()
	boom := errors.New("the database is on fire")
	// The machine row has to be present, or the layer short-circuits on corner 4 and the share read
	// this test is about never happens.
	present := Fixture{Machines: []FixtureMachine{{ID: "m-1", OwnerUserID: "u-owner", Shared: true}}}
	role, err := EffectiveRole(context.Background(),
		failingStore{Store: NewFixtureStore(present), err: boom}, "u-1", RoleScope{MachineID: "m-1"})
	if !errors.Is(err, boom) {
		t.Fatalf("EffectiveRole error = %v, want it to wrap the store failure", err)
	}
	if role != RoleNone {
		t.Errorf("EffectiveRole = %q, want no role alongside the error", role)
	}
}

// The sharing switch, over the whole machine layer at once.
//
// One table rather than five entries in the case list above, because what these share is a
// *negative*: each one is a world where some layer would grant access and the switch takes it away
// before that layer is read. Asserting them together is what makes the exception -- the owner --
// visible as the exception rather than as another row.
//
// The `denied` case is here for the ordering, not for the verdict: a deny short-circuits inside the
// machine layer too, so a gate placed after it would still answer None and this test would pass on
// an implementation with the precedence wrong. What pins the ordering is the **owner** case:
// ownership is checked before the gate, so an owner keeps `owner` on a machine nobody has switched
// on -- which is every machine, immediately after `00011_machine_sharing.sql`.
func TestTheSharingSwitchGatesTheMachineLayer(t *testing.T) {
	t.Parallel()

	// One world, twice: identical but for the switch.
	world := func(shared bool) Fixture {
		return Fixture{
			Machines: []FixtureMachine{
				{ID: "m-1", OwnerUserID: "u-owner", WorkspaceID: "ws-1", Shared: shared},
			},
			WorkspaceMembers: []FixtureMember{
				{WorkspaceID: "ws-1", UserID: "u-admin", Role: RoleAdmin},
				{WorkspaceID: "ws-1", UserID: "u-member", Role: RoleMember},
			},
			Shares: []FixtureShare{
				{MachineID: "m-1", UserID: "u-collab", Role: ShareCollaborator},
				{MachineID: "m-1", UserID: "u-denied", Role: ShareDenied},
			},
		}
	}

	cases := []struct {
		who          string
		userID       string
		whenShared   Role
		whenUnshared Role
	}{
		// The owner is the whole exception, and it is checked before the gate.
		{"the machine's owner", "u-owner", RoleOwner, RoleOwner},
		{"a workspace admin", "u-admin", RoleAdmin, RoleNone},
		{"a workspace member", "u-member", RoleViewer, RoleNone},
		{"an explicit collaborator", "u-collab", RoleMember, RoleNone},
		// Already None while shared; here so the gate cannot be read as *granting* anything.
		{"a denied user", "u-denied", RoleNone, RoleNone},
		{"a stranger", "u-stranger", RoleNone, RoleNone},
	}
	for _, testCase := range cases {
		t.Run(testCase.who, func(t *testing.T) {
			t.Parallel()
			for _, shared := range []bool{true, false} {
				want := testCase.whenUnshared
				if shared {
					want = testCase.whenShared
				}
				role, err := EffectiveRole(context.Background(), NewFixtureStore(world(shared)),
					testCase.userID, RoleScope{MachineID: "m-1"})
				if err != nil {
					t.Fatalf("EffectiveRole(shared=%v): %v", shared, err)
				}
				if role != want {
					t.Errorf("with shared=%v, %s resolved to %q, want %q",
						shared, testCase.who, role, want)
				}
			}
		})
	}
}

// An **explicit workspace in the scope does not route around the switch.**
//
// Corner 3 says a named workspace wins over the machine's own, which is a widening of *which*
// workspace the membership is read from -- not a way to reach a machine the gate has closed. The
// gate returns before that widening happens, and this is the test that says so: without it, a caller
// asking "may this user see this machine as part of that workspace" could be answered from the
// workspace layer with the machine's own switch never consulted.
func TestAnExplicitWorkspaceDoesNotBypassTheSharingSwitch(t *testing.T) {
	t.Parallel()
	fixture := Fixture{
		Machines: []FixtureMachine{{ID: "m-1", OwnerUserID: "u-owner", WorkspaceID: "ws-machine"}},
		WorkspaceMembers: []FixtureMember{
			{WorkspaceID: "ws-named", UserID: "u-1", Role: RoleAdmin},
			{WorkspaceID: "ws-machine", UserID: "u-1", Role: RoleViewer},
		},
	}
	role, err := EffectiveRole(context.Background(), NewFixtureStore(fixture), "u-1",
		RoleScope{MachineID: "m-1", WorkspaceID: "ws-named"})
	if err != nil {
		t.Fatalf("EffectiveRole: %v", err)
	}
	if role != RoleNone {
		t.Errorf("an explicit workspace resolved to %q on an unshared machine, want none", role)
	}
}
