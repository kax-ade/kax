package relay

import (
	"context"
	"database/sql"
	"errors"
	"testing"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/db"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/dbtest"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/org"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/rolelattice"
)

/*
The differential test between the two EffectiveRole entry points.

# What this file exists to catch

`org.EffectiveRole` and `relay.EffectiveRole` answer authorization questions about the same
users, against the same rows, and are two call sites of one lattice (internal/rolelattice).
Sharing the *decision* stops the arithmetic drifting. It cannot stop the halves that are still
duplicated on purpose from drifting: each service does its own reads, through its own store
interface, with its own SQL, its own ErrNotFound sentinel and -- on the org write path -- its own
`FOR UPDATE`. A `WHERE` clause that gains a filter on one side only, a scan that starts treating
an absent row as an empty value, or a sentinel that stops being wrapped, all produce a privilege
difference between `cadre-api` and the relay that every other test in the repo reports as green.

So the assertion here is not "the lattice is correct" -- lattice_test.go and role_test.go each
pin that against their own store. It is that the two *agree*, on one seeded world, for every
scope kind, both precedence directions, and every read failure.

This file lives in package relay because internal/relay already imports internal/org
(pgstore.go, store.go, archive_gc.go); the reverse would be an import cycle. Nothing here adds a
dependency either binary did not already have.
*/

// agreementWorld is one database both services resolve against.
//
//	workspace w1: u_owner owner, u_admin admin, u_member member, u_viewer viewer
//	workspace w2: u_stranger admin  (the workspace an explicit scope names)
//	project  p1 in w1: u_member is a project `admin`, u_admin is a project `viewer`
//	machine  m_ws        in w1, owned by u_owner
//	machine  m_personal  in no workspace, owned by u_owner, `collaborator` share to u_stranger
//	machine  m_downgrade in w1, owned by u_owner, `observer` share to u_admin
//	machine  m_ownshare  in w1, owned by u_owner, `observer` share to u_owner
//	machine  m_odd       in w1, owned by u_owner, share role `Collaborator` to u_stranger
//	machine  m_empty     in w1, owned by u_owner, share role `` to u_viewer
func agreementWorld(t *testing.T, dsn string) {
	t.Helper()
	for _, id := range []string{"u_owner", "u_admin", "u_member", "u_viewer", "u_stranger"} {
		dbtest.SeedUser(t, dsn, id, id, id+"@example.test")
	}
	dbtest.SeedWorkspace(t, dsn, "w1", "Workspace One")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_owner", "owner")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_admin", "admin")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_member", "member")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_viewer", "viewer")
	dbtest.SeedWorkspace(t, dsn, "w2", "Workspace Two")
	dbtest.SeedWorkspaceMember(t, dsn, "w2", "u_stranger", "admin")
	dbtest.SeedWorkspaceProject(t, dsn, "p1", "w1", "Project One")
	dbtest.SeedProjectMember(t, dsn, "p1", "u_member", "admin")
	dbtest.SeedProjectMember(t, dsn, "p1", "u_admin", "viewer")

	// Every machine in this world is asked about by somebody other than its owner, so all six are
	// switched on: an unshared one answers None before the share and the grid are read, which
	// would make each case assert agreement about a read that never happened.
	dbtest.SeedSharedMachine(t, dsn, "m_ws", "pk-m-ws", "In A Workspace", "u_owner", "w1")
	dbtest.SeedSharedMachine(t, dsn, "m_personal", "pk-m-personal", "Personal", "u_owner", "")
	dbtest.SeedShare(t, dsn, "m_personal", "u_stranger", "collaborator")
	dbtest.SeedSharedMachine(t, dsn, "m_downgrade", "pk-m-downgrade", "Downgrade", "u_owner", "w1")
	dbtest.SeedShare(t, dsn, "m_downgrade", "u_admin", "observer")
	dbtest.SeedSharedMachine(t, dsn, "m_ownshare", "pk-m-ownshare", "Owner Shared", "u_owner", "w1")
	dbtest.SeedShare(t, dsn, "m_ownshare", "u_owner", "observer")
	dbtest.SeedSharedMachine(t, dsn, "m_odd", "pk-m-odd", "Odd Share", "u_owner", "w1")
	dbtest.SeedShare(t, dsn, "m_odd", "u_stranger", "Collaborator")
	dbtest.SeedSharedMachine(t, dsn, "m_empty", "pk-m-empty", "Empty Share", "u_owner", "w1")
	dbtest.SeedShare(t, dsn, "m_empty", "u_viewer", "")
}

// agreementQuestion is one question asked of both services.
//
// No `want`. A shared expectation would let both sides move together and still pass, which is
// the failure this file exists to see; what is asserted is equality between the three resolvers,
// and the values they produce are printed so a divergence names the roles rather than a boolean.
// The verdicts themselves are pinned by lattice_test.go and role_test.go.
type agreementQuestion struct {
	name   string
	userID string
	scope  RoleScope
}

func TestBothEffectiveRolesAgreeOverOneDatabase(t *testing.T) {
	dsn := dbtest.FreshDatabase(t, "lattice_agreement")
	dbtest.CreateRelayTables(t, dsn)
	agreementWorld(t, dsn)

	ctx := relayTestContext(t)
	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: "api"})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	relayStore, _ := NewPostgresStores(database)
	orgRepository := org.NewRepository(database.Reader)
	orgWriter := org.NewWriter(database.Writer)

	questions := []agreementQuestion{
		// --- the workspace layer ---------------------------------------------------------
		{"a workspace owner", "u_owner", RoleScope{WorkspaceID: "w1"}},
		{"a workspace admin", "u_admin", RoleScope{WorkspaceID: "w1"}},
		{"a workspace member", "u_member", RoleScope{WorkspaceID: "w1"}},
		{"a workspace viewer", "u_viewer", RoleScope{WorkspaceID: "w1"}},
		{"a stranger to the workspace", "u_stranger", RoleScope{WorkspaceID: "w1"}},
		{"a workspace that does not exist", "u_owner", RoleScope{WorkspaceID: "nope"}},
		{"the workspace named by the empty string", "u_owner", RoleScope{WorkspaceID: ""}},

		// --- the project layer -----------------------------------------------------------
		{"a project member row promoting above the workspace", "u_member", RoleScope{ProjectID: "p1"}},
		{"a project member row demoting below the workspace", "u_admin", RoleScope{ProjectID: "p1"}},
		{"a project falling through to the workspace", "u_viewer", RoleScope{ProjectID: "p1"}},
		{"a project a stranger has nothing in", "u_stranger", RoleScope{ProjectID: "p1"}},
		{"a project that does not exist", "u_owner", RoleScope{ProjectID: "nope"}},
		{"a project asked about an explicit other workspace", "u_stranger",
			RoleScope{ProjectID: "p1", WorkspaceID: "w2"}},

		// --- the machine layer -----------------------------------------------------------
		{"a machine owner", "u_owner", RoleScope{MachineID: "m_ws"}},
		{"a machine widening to its workspace", "u_member", RoleScope{MachineID: "m_ws"}},
		{"a machine widening to a workspace the caller is a stranger to", "u_stranger",
			RoleScope{MachineID: "m_ws"}},
		{"a machine in no workspace, asked by a workspace member", "u_member",
			RoleScope{MachineID: "m_personal"}},
		{"a collaborator share on a machine in no workspace", "u_stranger",
			RoleScope{MachineID: "m_personal"}},
		{"a machine that does not exist", "u_owner", RoleScope{MachineID: "nope"}},
		{"a machine that does not exist, with a workspace named", "u_admin",
			RoleScope{MachineID: "nope", WorkspaceID: "w1"}},

		// --- precedence, both directions -------------------------------------------------
		{"an observer share downgrading a workspace admin", "u_admin",
			RoleScope{MachineID: "m_downgrade"}},
		{"the same admin's undowngraded workspace role", "u_admin", RoleScope{WorkspaceID: "w1"}},
		{"a share shadowing the machine owner", "u_owner", RoleScope{MachineID: "m_ownshare"}},
		{"a share role outside the vocabulary", "u_stranger", RoleScope{MachineID: "m_odd"}},
		{"a share role that is the empty string", "u_viewer", RoleScope{MachineID: "m_empty"}},
		{"an explicit workspace beating the machine's own", "u_stranger",
			RoleScope{MachineID: "m_ws", WorkspaceID: "w2"}},
		{"an explicit workspace the caller has nothing in", "u_member",
			RoleScope{MachineID: "m_ws", WorkspaceID: "w2"}},

		// --- every layer at once, and none of them ---------------------------------------
		{"all three ids together", "u_member", RoleScope{MachineID: "m_ws", ProjectID: "p1", WorkspaceID: "w1"}},
		{"a machine and a project", "u_admin", RoleScope{MachineID: "m_ws", ProjectID: "p1"}},
		{"an empty scope", "u_owner", RoleScope{}},
	}

	for _, question := range questions {
		t.Run(question.name, func(t *testing.T) {
			relayRole, err := EffectiveRole(ctx, relayStore, question.userID, question.scope)
			if err != nil {
				t.Fatalf("relay.EffectiveRole: %v", err)
			}

			orgScope := org.RoleScope{
				WorkspaceID: question.scope.WorkspaceID,
				ProjectID:   question.scope.ProjectID,
				MachineID:   question.scope.MachineID,
			}
			orgRole, err := org.EffectiveRole(ctx, orgRepository, question.userID, orgScope)
			if err != nil {
				t.Fatalf("org.EffectiveRole through the read pool: %v", err)
			}

			// The org write path is a third implementation of the same reads -- its own
			// transaction, and `FOR UPDATE` where the read pool has none -- so it is asked too.
			var orgTxRole org.Role
			if err := orgWriter.Do(ctx, func(ctx context.Context, session *org.Session) error {
				resolved, err := org.EffectiveRole(ctx, session, question.userID, orgScope)
				orgTxRole = resolved
				return err
			}); err != nil {
				t.Fatalf("org.EffectiveRole on a write transaction: %v", err)
			}

			if string(orgRole) != string(relayRole) {
				t.Errorf("the two services disagree for %q over %+v: cadre-api says %q, the relay says %q",
					question.userID, question.scope, orgRole, relayRole)
			}
			if orgTxRole != orgRole {
				t.Errorf("cadre-api's write path disagrees with its read path for %q over %+v: %q vs %q",
					question.userID, question.scope, orgTxRole, orgRole)
			}
		})
	}
}

// TestBothRoleVocabulariesAreTheResolvers is the other half of sharing the decision.
//
// rolelattice.Resolve returns plain strings and each service converts them to its own Role, which
// is what keeps the resolver out of both public surfaces. The conversion is only sound while the
// spellings match: a package that renamed its own `RoleOwner` to `"Owner"` would go on compiling,
// and EffectiveRole would start returning a Role none of that package's own predicates recognise
// -- `CanWrite` would be false for a machine owner. No other test can see that, because both
// sides of every existing assertion would move together.
func TestBothRoleVocabulariesAreTheResolvers(t *testing.T) {
	t.Parallel()
	pairs := []struct {
		what          string
		relay, orgOne string
		resolver      string
	}{
		{"no grant", string(RoleNone), string(org.RoleNone), rolelattice.None},
		{"owner", string(RoleOwner), string(org.RoleOwner), rolelattice.Owner},
		{"member", string(RoleMember), string(org.RoleMember), rolelattice.Member},
		{"viewer", string(RoleViewer), string(org.RoleViewer), rolelattice.Viewer},
		{"a collaborator share", string(ShareCollaborator), string(org.ShareCollaborator),
			rolelattice.Collaborator},
	}
	for _, pair := range pairs {
		if pair.relay != pair.resolver {
			t.Errorf("the relay spells %s %q, the resolver %q", pair.what, pair.relay, pair.resolver)
		}
		if pair.orgOne != pair.resolver {
			t.Errorf("cadre-api spells %s %q, the resolver %q", pair.what, pair.orgOne, pair.resolver)
		}
	}
}

// --- read failures ---------------------------------------------------------------------------

// A read that fails must deny *as an error* on both sides. Failing open on one and closed on the
// other is the worst shape this duplication could take, and it is invisible to a database-backed
// test because a healthy Postgres never produces it.
//
// The five reads are driven one at a time, each through the scope that reaches it: the share and
// the machine from a machine id, the project member and the project's workspace from a project
// id, and the workspace member from a workspace id.
func TestBothEffectiveRolesTurnAReadFailureIntoAnError(t *testing.T) {
	t.Parallel()
	boom := errors.New("the database is on fire")

	// The machine layer reads its rows in order -- machine, then share, then grid -- and stops at
	// the first one that answers the question, so a scope pointing at a machine that does not exist
	// never reaches the reads below it. That is corner 4 working, and it means this fixture has to
	// carry the machine (owned by somebody else, so ownership does not short-circuit either) and a
	// membership, or four of these cases would pass by never performing the read they name.
	present := Fixture{
		Machines:         []FixtureMachine{{ID: "m-1", OwnerUserID: "u-owner", WorkspaceID: "ws-1", Shared: true}},
		WorkspaceMembers: []FixtureMember{{WorkspaceID: "ws-1", UserID: "u-1", Role: RoleMember}},
	}

	cases := []struct {
		read  string
		scope RoleScope
	}{
		{"share", RoleScope{MachineID: "m-1"}},
		{"machine", RoleScope{MachineID: "m-1"}},
		{"role grid", RoleScope{MachineID: "m-1"}},
		{"project member", RoleScope{ProjectID: "p-1"}},
		{"project workspace", RoleScope{ProjectID: "p-1"}},
		{"workspace member", RoleScope{WorkspaceID: "ws-1"}},
	}
	for _, testCase := range cases {
		t.Run(testCase.read, func(t *testing.T) {
			t.Parallel()

			relayRole, relayErr := EffectiveRole(context.Background(),
				brokenAt{Store: NewFixtureStore(present), read: testCase.read, err: boom},
				"u-1", testCase.scope)
			orgRole, orgErr := org.EffectiveRole(context.Background(),
				brokenOrgReader{read: testCase.read, err: boom}, "u-1", org.RoleScope{
					WorkspaceID: testCase.scope.WorkspaceID,
					ProjectID:   testCase.scope.ProjectID,
					MachineID:   testCase.scope.MachineID,
				})

			if !errors.Is(relayErr, boom) {
				t.Errorf("the relay returned %v for a failing %s read, want the failure", relayErr, testCase.read)
			}
			if !errors.Is(orgErr, boom) {
				t.Errorf("cadre-api returned %v for a failing %s read, want the failure", orgErr, testCase.read)
			}
			if relayRole != RoleNone || orgRole != org.RoleNone {
				t.Errorf("a failing %s read produced roles (%q, %q), want no role on either side",
					testCase.read, orgRole, relayRole)
			}
		})
	}
}

// brokenAt fails exactly one of the relay store's five lattice reads.
type brokenAt struct {
	Store
	read string
	err  error
}

func (s brokenAt) FindShare(ctx context.Context, machineID, userID string) (ShareRole, error) {
	if s.read == "share" {
		return "", s.err
	}
	return s.Store.FindShare(ctx, machineID, userID)
}

func (s brokenAt) FindMachine(ctx context.Context, machineID string) (Machine, error) {
	if s.read == "machine" {
		return Machine{}, s.err
	}
	return s.Store.FindMachine(ctx, machineID)
}

func (s brokenAt) MachineRoleGrid(ctx context.Context, machineID string) (map[string]string, error) {
	if s.read == "role grid" {
		return nil, s.err
	}
	return s.Store.MachineRoleGrid(ctx, machineID)
}

func (s brokenAt) FindProjectMember(ctx context.Context, projectID, userID string) (Role, error) {
	if s.read == "project member" {
		return RoleNone, s.err
	}
	return s.Store.FindProjectMember(ctx, projectID, userID)
}

func (s brokenAt) FindProjectWorkspace(ctx context.Context, projectID string) (string, error) {
	if s.read == "project workspace" {
		return "", s.err
	}
	return s.Store.FindProjectWorkspace(ctx, projectID)
}

func (s brokenAt) FindWorkspaceMember(ctx context.Context, workspaceID, userID string) (Role, error) {
	if s.read == "workspace member" {
		return RoleNone, s.err
	}
	return s.Store.FindWorkspaceMember(ctx, workspaceID, userID)
}

// brokenOrgReader is the same injury on the org side: one read fails, and every other row is
// absent. org.RoleReader is five methods, so there is nothing to embed and nothing to fall back
// to -- which is the point of its narrowness.
type brokenOrgReader struct {
	read string
	err  error
}

func (r brokenOrgReader) fail(read string) error {
	if r.read == read {
		return r.err
	}
	return org.ErrNotFound
}

func (r brokenOrgReader) FindShare(context.Context, string, string) (org.ShareRole, error) {
	return "", r.fail("share")
}

// FindWorkspaceMember answers with a membership unless it is the read under test, for FindMachine's
// reason: the grid is only consulted for somebody who *is* a member, so an absent row here would
// make the "role grid" case assert that a read which never happened did not fail.
func (r brokenOrgReader) FindWorkspaceMember(context.Context, string, string) (org.Role, error) {
	if r.read == "workspace member" {
		return org.RoleNone, r.err
	}
	return org.RoleMember, nil
}

// FindMachine answers with a real row unless it is the read under test, mirroring the relay
// fixture: the layers below it are unreachable for a machine that does not exist, so an absent row
// here would make four of the cases assert nothing.
//
// `Shared: true` for the same reason, one gate further in. The sharing switch returns None *before*
// the share and the grid are read, so a row left at the column's default would make the "share" and
// "role grid" cases assert that a read which never happened did not fail -- which is exactly how
// they failed when the gate landed.
func (r brokenOrgReader) FindMachine(context.Context, string) (org.Machine, error) {
	if r.read == "machine" {
		return org.Machine{}, r.err
	}
	return org.Machine{
		ID:          "m-1",
		OwnerUserID: "u-owner",
		WorkspaceID: sql.NullString{String: "ws-1", Valid: true},
		Shared:      true,
	}, nil
}

func (r brokenOrgReader) FindMachineRoleGrid(context.Context, string) (map[string]string, error) {
	if r.read == "role grid" {
		return nil, r.err
	}
	return map[string]string{}, nil
}

func (r brokenOrgReader) FindProjectMember(context.Context, string, string) (org.Role, error) {
	return org.RoleNone, r.fail("project member")
}

func (r brokenOrgReader) FindWorkspaceProject(context.Context, string) (org.Project, error) {
	return org.Project{}, r.fail("project workspace")
}
