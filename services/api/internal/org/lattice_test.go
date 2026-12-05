package org

import (
	"context"
	"errors"
	"reflect"
	"testing"

	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

/*
The role lattice, and the reads it is built from.

`packages/relay/src/effective-role.test.ts` pins two precedence facts and this file pins the same
two against a real database: an `observer` share downgrades a workspace `admin` to `viewer`, and a
share row on the owner would downgrade the owner too. Both are quoted in the authorization matrix
§0 as "two precedence facts the port must reproduce exactly".

Every case runs twice -- once through Repository (the read pool, which the GET routes use) and once
through Session (the write transaction, which the write routes use) -- because the two are separate
implementations of the same interface and a divergence between them is an authorization difference
between a read and the write that follows it.
*/

// latticeWorld is the fixture every case here resolves against.
//
//	workspace w1: owner u_owner, admin u_admin, member u_member, viewer u_viewer
//	project  p1 in w1: u_member is a project `admin`, u_admin is a project `viewer`
//	machine  m1 in w1, owned by u_owner
//	machine  m2 in no workspace, owned by u_owner, shared `collaborator` with u_stranger
func latticeWorld(t *testing.T, f *fixture) {
	t.Helper()
	for _, id := range []string{"u_owner", "u_admin", "u_member", "u_viewer", "u_stranger"} {
		dbtest.SeedUser(t, f.dsn, id, id, id+"@example.test")
	}
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Workspace One")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w1", "u_owner", "owner")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w1", "u_admin", "admin")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w1", "u_member", "member")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w1", "u_viewer", "viewer")
	dbtest.SeedWorkspaceProject(t, f.dsn, "p1", "w1", "Project One")
	dbtest.SeedProjectMember(t, f.dsn, "p1", "u_member", "admin")
	dbtest.SeedProjectMember(t, f.dsn, "p1", "u_admin", "viewer")
	// Both switched on: every machine case in this file asks what somebody *other* than the owner
	// resolves to, and an unshared machine answers None for all of them before the grid, the share
	// or the membership is read. See dbtest.SeedSharedMachine.
	dbtest.SeedSharedMachine(t, f.dsn, "m1", "pk-m1", "Machine One", "u_owner", "w1")
	dbtest.SeedSharedMachine(t, f.dsn, "m2", "pk-m2", "Machine Two", "u_owner", "")
	dbtest.SeedShare(t, f.dsn, "m2", "u_stranger", "collaborator")
}

func TestEffectiveRoleResolvesMostSpecificFirst(t *testing.T) {
	f := newFixture(t, "org_lattice")
	latticeWorld(t, f)

	cases := []struct {
		name   string
		userID string
		scope  RoleScope
		want   Role
	}{
		{"a workspace member gets their workspace role", "u_admin", RoleScope{WorkspaceID: "w1"}, RoleAdmin},
		{"a stranger gets nothing from a workspace", "u_stranger", RoleScope{WorkspaceID: "w1"}, RoleNone},
		{"a nonexistent workspace grants nothing", "u_owner", RoleScope{WorkspaceID: "nope"}, RoleNone},
		{"a project-member row wins over the workspace role", "u_admin", RoleScope{ProjectID: "p1"}, RoleViewer},
		{"a project falls through to the workspace when there is no row", "u_viewer", RoleScope{ProjectID: "p1"}, RoleViewer},
		{"a project-member row promotes above the workspace role", "u_member", RoleScope{ProjectID: "p1"}, RoleAdmin},
		{"a nonexistent project grants nothing", "u_owner", RoleScope{ProjectID: "nope"}, RoleNone},
		{"a machine owner is owner on their machine", "u_owner", RoleScope{MachineID: "m1"}, RoleOwner},
		// `viewer`, not `member`: the default role grid gives a plain workspace member `read` on a
		// machine. This is the one place the grid differs from the mapping it replaced, and the
		// reason it exists -- a member used to hold write access on every machine in the workspace.
		{"a machine widens to its workspace at the grid's permission", "u_member",
			RoleScope{MachineID: "m1"}, RoleViewer},
		{"a machine in no workspace grants nothing to a workspace member", "u_member", RoleScope{MachineID: "m2"}, RoleNone},
		{"a collaborator share reads as member", "u_stranger", RoleScope{MachineID: "m2"}, RoleMember},
		{"a nonexistent machine grants nothing", "u_owner", RoleScope{MachineID: "nope"}, RoleNone},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			assertRoleBothWays(t, f, c.userID, c.scope, c.want)
		})
	}
}

// The replacement for `TestAnObserverShareDowngradesAWorkspaceAdmin`
// (`effective-role.test.ts:53-63`), asserting the opposite.
//
// The share used to be consulted *before* workspace membership, which made an explicit grant a
// ceiling as well as a floor. The two layers now union, so an `observer` grant can no longer take
// write access away from a workspace admin -- a maximum only raises. What takes access away is a
// `denied` row, which is the second half of this test, and the grid, which is the third.
func TestAGrantUnionsWithTheWorkspaceRoleAndADenialFloorsIt(t *testing.T) {
	f := newFixture(t, "org_lattice_union")
	latticeWorld(t, f)
	dbtest.SeedShare(t, f.dsn, "m1", "u_admin", "observer")

	assertRoleBothWays(t, f, "u_admin", RoleScope{WorkspaceID: "w1"}, RoleAdmin)
	assertRoleBothWays(t, f, "u_admin", RoleScope{MachineID: "m1"}, RoleAdmin)

	dbtest.SeedShare(t, f.dsn, "m1", "u_admin", "denied")
	assertRoleBothWays(t, f, "u_admin", RoleScope{MachineID: "m1"}, RoleNone)
	// The denial is per machine: it must not follow them to the workspace.
	assertRoleBothWays(t, f, "u_admin", RoleScope{WorkspaceID: "w1"}, RoleAdmin)
}

// The replacement for `TestAShareShadowsTheMachineOwner`, asserting the opposite.
//
// The owner check used to run *after* the share lookup, so a share row naming the owner downgraded
// them. It now runs first. That order is what makes a `denied` row on an owner survivable: no route
// can write one -- both writes refuse an owner-targeted grant -- but the column is reachable by
// other means, and resolving it before ownership would lock an owner out of their own host with
// nothing able to let them back in.
func TestAShareCannotShadowTheMachineOwner(t *testing.T) {
	f := newFixture(t, "org_lattice_owner_share")
	latticeWorld(t, f)
	dbtest.SeedShare(t, f.dsn, "m1", "u_owner", "observer")
	assertRoleBothWays(t, f, "u_owner", RoleScope{MachineID: "m1"}, RoleOwner)

	dbtest.SeedShare(t, f.dsn, "m1", "u_owner", "denied")
	assertRoleBothWays(t, f, "u_owner", RoleScope{MachineID: "m1"}, RoleOwner)
}

// The grid is what a machine's owner sets, and `none` for a role removes every member holding it.
func TestTheRoleGridDecidesWhatAWorkspaceRoleEarns(t *testing.T) {
	f := newFixture(t, "org_lattice_grid")
	latticeWorld(t, f)

	// Raise the member the default grid left at read...
	dbtest.SeedMachineRolePolicy(t, f.dsn, "m1", "member", "write")
	assertRoleBothWays(t, f, "u_member", RoleScope{MachineID: "m1"}, RoleMember)

	// ...and take an admin's access away entirely, which the grant layer cannot do.
	dbtest.SeedMachineRolePolicy(t, f.dsn, "m1", "admin", "none")
	assertRoleBothWays(t, f, "u_admin", RoleScope{MachineID: "m1"}, RoleNone)

	// A grant is how that admin comes back, which is the pane's whole point.
	dbtest.SeedShare(t, f.dsn, "m1", "u_admin", "collaborator")
	assertRoleBothWays(t, f, "u_admin", RoleScope{MachineID: "m1"}, RoleMember)
}

// TestAnUnrecognisedShareRoleReadsAsViewer pins the two-value mapping.
//
// `Share.role` is free `text` with no CHECK, so a row carrying anything at all is reachable, and
// `shareToWorkspaceRole` maps everything that is not `collaborator` to `viewer`. A port using a
// three-way switch with a default of "no grant" would deny where the relay admits.
func TestAnUnrecognisedShareRoleReadsAsViewer(t *testing.T) {
	f := newFixture(t, "org_lattice_share_vocab")
	latticeWorld(t, f)
	dbtest.SeedShare(t, f.dsn, "m1", "u_stranger", "Collaborator")

	assertRoleBothWays(t, f, "u_stranger", RoleScope{MachineID: "m1"}, RoleViewer)
}

func TestAnExplicitWorkspaceMustMatchTheMachine(t *testing.T) {
	f := newFixture(t, "org_lattice_scope_widening")
	latticeWorld(t, f)
	dbtest.SeedWorkspace(t, f.dsn, "w2", "Workspace Two")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w2", "u_stranger", "admin")

	assertRoleBothWays(t, f, "u_stranger", RoleScope{MachineID: "m1", WorkspaceID: "w2"}, RoleNone)
	assertRoleBothWays(t, f, "u_owner", RoleScope{MachineID: "m1", WorkspaceID: "w2"}, RoleNone)
	assertRoleBothWays(t, f, "u_admin", RoleScope{MachineID: "m1", WorkspaceID: "w1"}, RoleAdmin)
}

func TestCapabilityPredicates(t *testing.T) {
	cases := []struct {
		role                Role
		read, write, manage bool
		description         string
	}{
		{RoleOwner, true, true, true, "owner"},
		{RoleAdmin, true, true, true, "admin"},
		{RoleMember, true, true, false, "member"},
		{RoleViewer, true, false, false, "viewer"},
		{RoleNone, false, false, false, "no grant"},
		{Role("Owner"), true, false, false, "a role outside the vocabulary reads as a grant but not a capability"},
	}
	for _, c := range cases {
		if got := CanRead(c.role); got != c.read {
			t.Errorf("CanRead(%q) = %v, want %v (%s)", c.role, got, c.read, c.description)
		}
		if got := CanWrite(c.role); got != c.write {
			t.Errorf("CanWrite(%q) = %v, want %v (%s)", c.role, got, c.write, c.description)
		}
		if got := CanManage(c.role); got != c.manage {
			t.Errorf("CanManage(%q) = %v, want %v (%s)", c.role, got, c.manage, c.description)
		}
	}
}

// Issue #139: ToDaemonShareRole must fail closed to `observer`, matching CanWrite and
// rolelattice.ShareToRole. Previously anything other than exact `viewer` fell through to
// `collaborator`, so `RoleNone` or a corrupt/mismatched-case role string escalated to write.
func TestToDaemonShareRoleFailsClosedOnNonWriteAndUnknownRoles(t *testing.T) {
	cases := []struct {
		role Role
		want ShareRole
	}{
		{RoleOwner, ShareCollaborator},
		{RoleAdmin, ShareCollaborator},
		{RoleMember, ShareCollaborator},
		{RoleViewer, ShareObserver},
		{RoleNone, ShareObserver},
		{Role("Owner"), ShareObserver},
		{Role("Viewer"), ShareObserver},
		{Role("wat"), ShareObserver},
	}
	for _, c := range cases {
		got := ToDaemonShareRole(c.role)
		if got != c.want {
			t.Errorf("ToDaemonShareRole(%q) = %q, want %q", c.role, got, c.want)
		}
		if (got == ShareCollaborator) != CanWrite(c.role) {
			t.Errorf("ToDaemonShareRole(%q) = %q disagrees with CanWrite = %v", c.role, got, CanWrite(c.role))
		}
	}
}

// TestFindShareReportsNotFoundForAnAbsentRow keeps the sentinel distinct from a row whose role is
// the empty string, which the free-text column permits.
func TestFindShareReportsNotFoundForAnAbsentRow(t *testing.T) {
	f := newFixture(t, "org_lattice_findshare")
	latticeWorld(t, f)

	if _, err := f.repo.FindShare(f.ctx, "m1", "u_stranger"); !errors.Is(err, ErrNotFound) {
		t.Errorf("FindShare on an unshared machine returned %v, want ErrNotFound", err)
	}
	role, err := f.repo.FindShare(f.ctx, "m2", "u_stranger")
	if err != nil || role != ShareCollaborator {
		t.Errorf("FindShare returned (%q, %v), want (collaborator, nil)", role, err)
	}
}

// TestListUsersVisibleToIsScopedToSharedWorkspaces is the tenancy filter `listUsersVisibleTo`
// (`store-prisma.ts:728`) applies, and the whole of `GET /users`'s authorization.
//
// §C-6 of the authorization matrix described the unscoped `listUsers`; the relay has since narrowed
// it, and porting the *old* behaviour would republish the whole directory.
func TestListUsersVisibleToIsScopedToSharedWorkspaces(t *testing.T) {
	f := newFixture(t, "org_users_visible")
	latticeWorld(t, f)

	visible, err := f.repo.ListUsersVisibleTo(f.ctx, "u_admin")
	if err != nil {
		t.Fatalf("ListUsersVisibleTo: %v", err)
	}
	got := make([]string, 0, len(visible))
	for _, user := range visible {
		got = append(got, user.ID)
	}
	want := []string{"u_owner", "u_admin", "u_member", "u_viewer"}
	if len(got) != len(want) {
		t.Fatalf("a workspace member sees %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("a workspace member sees %v, want %v (ordered by createdAt)", got, want)
		}
	}

	// A user in no shared workspace sees only themselves -- never the four above.
	alone, err := f.repo.ListUsersVisibleTo(f.ctx, "u_stranger")
	if err != nil {
		t.Fatalf("ListUsersVisibleTo: %v", err)
	}
	if len(alone) != 1 || alone[0].ID != "u_stranger" {
		t.Fatalf("a user with no shared workspace sees %+v, want only themselves", alone)
	}
}

// TestFindUserByIDCarriesEveryLiveDevicesKey is what the `share` fan-out needs.
//
// `findUserById` joins the user's live devices, and the workspace-member routes skip the fan-out
// entirely for a user with none. Three things fail here, each silently in its own way: reporting no
// key for a user who has one stops telling daemons about them, reporting a revoked device's key
// hands a daemon a retired credential, and reporting only the *first* live device is issue #180 --
// a member signed in on two machines gets sealed to one of them.
func TestFindUserByIDCarriesEveryLiveDevicesKey(t *testing.T) {
	f := newFixture(t, "org_finduser")
	latticeWorld(t, f)
	dbtest.SeedDevice(t, f.dsn, "d_revoked", "u_admin", "pk-revoked", "cli", "old", true)
	dbtest.SeedDevice(t, f.dsn, "d_live", "u_admin", "pk-live", "cli", "laptop", false)
	dbtest.SeedDevice(t, f.dsn, "d_second", "u_admin", "pk-second", "cli", "desktop", false)

	f.write(t, func(ctx context.Context, session *Session) error {
		user, err := session.FindUserByID(ctx, "u_admin")
		if err != nil {
			return err
		}
		if !reflect.DeepEqual(user.Devices, []DeviceKey{
			{DeviceID: "d_live", PublicKey: "pk-live"},
			{DeviceID: "d_second", PublicKey: "pk-second"},
		}) {
			t.Errorf("the user's devices are %+v, want both live ones and not the revoked one",
				user.Devices)
		}
		if user.PublicKey() != "pk-live" {
			t.Errorf("the user's public key is %q, want the oldest live device's pk-live",
				user.PublicKey())
		}
		if user.DisplayName != "u_admin" {
			t.Errorf("the display name is %q, want u_admin", user.DisplayName)
		}
		keyless, err := session.FindUserByID(ctx, "u_viewer")
		if err != nil {
			return err
		}
		if len(keyless.Devices) != 0 || keyless.PublicKey() != "" {
			t.Errorf("a user with no device reported %+v, want none", keyless.Devices)
		}
		if _, err := session.FindUserByID(ctx, "nobody"); !errors.Is(err, ErrNotFound) {
			t.Errorf("an unknown user returned %v, want ErrNotFound", err)
		}
		return nil
	})
}

// assertRoleBothWays resolves one question through the read pool and through a write transaction.
func assertRoleBothWays(t *testing.T, f *fixture, userID string, scope RoleScope, want Role) {
	t.Helper()
	got, err := EffectiveRole(f.ctx, f.repo, userID, scope)
	if err != nil {
		t.Fatalf("EffectiveRole through the repository: %v", err)
	}
	if got != want {
		t.Errorf("EffectiveRole(%q, %+v) through the repository = %q, want %q", userID, scope, got, want)
	}
	// The write path resolves the same question on its own transaction, and the two must agree:
	// the read decides whether a GET answers and the write decides whether a POST does.
	inTx, err := roleOnAWriteTransaction(t, f, userID, scope)
	if err != nil {
		t.Fatalf("EffectiveRole on a write transaction: %v", err)
	}
	if inTx != want {
		t.Errorf("EffectiveRole(%q, %+v) on a write transaction = %q, want %q", userID, scope, inTx, want)
	}
}

// roleOnAWriteTransaction resolves the same question through Session.
func roleOnAWriteTransaction(t *testing.T, f *fixture, userID string, scope RoleScope) (Role, error) {
	t.Helper()
	var role Role
	err := f.writer.Do(f.ctx, func(ctx context.Context, session *Session) error {
		resolved, err := EffectiveRole(ctx, session, userID, scope)
		role = resolved
		return err
	})
	return role, err
}
