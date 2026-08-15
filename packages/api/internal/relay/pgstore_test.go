package relay

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/db"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/dbtest"
)

// The SQL half of the port, against a real Postgres.
//
// The rest of this package's tests run the lattice over FixtureStore, which proves the *rules*
// and nothing about the queries. These prove the queries: that PascalCase tables and camelCase
// columns are reachable at all (without quoting, Postgres folds them and every read fails),
// that a nullable `workspaceId` arrives as absent rather than as "", and that
// `EffectiveRole` gives the same answers over SQL as it does over the fixture.
//
// Skipped, not failed, with no DATABASE_URL -- and every database these create is a throwaway
// named `cadre_api_test_*`. See internal/dbtest for the rule and for why it exists.

func relayTestContext(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)
	return ctx
}

// newTestPostgresStores builds a throwaway database with the three fixtures applied and a store over
// the read-only pool -- the same wiring cmd/cadre-relay uses.
func newTestPostgresStores(t *testing.T, name string) (*PostgresStore, *PostgresRegistryStore, string, context.Context) {
	t.Helper()
	dsn := dbtest.FreshDatabase(t, name)
	dbtest.CreateIdentityTables(t, dsn)
	dbtest.CreateRecoveryTables(t, dsn) // Workspace and WorkspaceMember live here
	dbtest.CreateRelayTables(t, dsn)

	ctx := relayTestContext(t)
	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: "api"})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })

	identity, registry := NewPostgresStores(database)
	return identity, registry, dsn, ctx
}

func TestPostgresStoreReadsThePrismaTables(t *testing.T) {
	store, _, dsn, ctx := newTestPostgresStores(t, "reads")
	dbtest.SeedUser(t, dsn, "u-owner", "Owner", "")
	dbtest.SeedUser(t, dsn, "u-member", "Member", "")
	dbtest.SeedWorkspace(t, dsn, "ws-1", "Core")
	dbtest.SeedWorkspaceMember(t, dsn, "ws-1", "u-member", "viewer")
	dbtest.SeedMachine(t, dsn, "m-1", "pk-m-1", "dev-box", "u-owner", "ws-1")
	dbtest.SeedSession(t, dsn, "s-1", "m-1", "")
	dbtest.SeedShare(t, dsn, "m-1", "u-member", "collaborator")
	dbtest.SeedWorkspaceProject(t, dsn, "p-1", "ws-1", "App")
	dbtest.SeedProjectMember(t, dsn, "p-1", "u-member", "admin")

	machine, err := store.FindMachine(ctx, "m-1")
	if err != nil {
		t.Fatalf("FindMachine: %v", err)
	}
	// camelCase columns: unquoted, these would have failed as "owneruserid"/"workspaceid".
	if machine.OwnerUserID != "u-owner" || machine.WorkspaceID != "ws-1" {
		t.Errorf("machine = %+v, want owner u-owner in ws-1", machine)
	}

	session, err := store.FindSession(ctx, "s-1")
	if err != nil {
		t.Fatalf("FindSession: %v", err)
	}
	if session.MachineID != "m-1" {
		t.Errorf("session machine = %q, want m-1", session.MachineID)
	}

	role, err := store.FindShare(ctx, "m-1", "u-member")
	if err != nil {
		t.Fatalf("FindShare: %v", err)
	}
	if role != ShareCollaborator {
		t.Errorf("share role = %q, want collaborator", role)
	}

	workspaceRole, err := store.FindWorkspaceMember(ctx, "ws-1", "u-member")
	if err != nil {
		t.Fatalf("FindWorkspaceMember: %v", err)
	}
	if workspaceRole != RoleViewer {
		t.Errorf("workspace role = %q, want viewer", workspaceRole)
	}

	projectRole, err := store.FindProjectMember(ctx, "p-1", "u-member")
	if err != nil {
		t.Fatalf("FindProjectMember: %v", err)
	}
	if projectRole != RoleAdmin {
		t.Errorf("project role = %q, want admin", projectRole)
	}

	workspaceID, err := store.FindProjectWorkspace(ctx, "p-1")
	if err != nil {
		t.Fatalf("FindProjectWorkspace: %v", err)
	}
	if workspaceID != "ws-1" {
		t.Errorf("project workspace = %q, want ws-1", workspaceID)
	}
}

// A missing row is ErrNotFound and not a query failure. The lattice branches on the
// difference: ErrNotFound means "try the next layer", anything else aborts and is logged as an
// outage.
func TestPostgresStoreReportsMissingRowsAsNotFound(t *testing.T) {
	store, _, _, ctx := newTestPostgresStores(t, "not_found")

	if _, err := store.FindMachine(ctx, "nope"); !errors.Is(err, ErrNotFound) {
		t.Errorf("FindMachine error = %v, want ErrNotFound", err)
	}
	if _, err := store.FindSession(ctx, "nope"); !errors.Is(err, ErrNotFound) {
		t.Errorf("FindSession error = %v, want ErrNotFound", err)
	}
	if _, err := store.FindShare(ctx, "nope", "nobody"); !errors.Is(err, ErrNotFound) {
		t.Errorf("FindShare error = %v, want ErrNotFound", err)
	}
	if _, err := store.FindWorkspaceMember(ctx, "nope", "nobody"); !errors.Is(err, ErrNotFound) {
		t.Errorf("FindWorkspaceMember error = %v, want ErrNotFound", err)
	}
	if _, err := store.FindProjectMember(ctx, "nope", "nobody"); !errors.Is(err, ErrNotFound) {
		t.Errorf("FindProjectMember error = %v, want ErrNotFound", err)
	}
	if _, err := store.FindProjectWorkspace(ctx, "nope"); !errors.Is(err, ErrNotFound) {
		t.Errorf("FindProjectWorkspace error = %v, want ErrNotFound", err)
	}
}

// A machine in no workspace must read as *absent*, not as the workspace named "".
//
// Not a theoretical distinction: with a bare string scan the column would arrive as "", the
// lattice would set `scope.WorkspaceID = ""`, and it would then ask WorkspaceMember about a
// workspace id an attacker can create a row for.
func TestANullWorkspaceIsAbsentRatherThanEmpty(t *testing.T) {
	store, _, dsn, ctx := newTestPostgresStores(t, "null_workspace")
	dbtest.SeedUser(t, dsn, "u-owner", "Owner", "")
	dbtest.SeedMachine(t, dsn, "m-personal", "pk-m-personal", "laptop", "u-owner", "")

	machine, err := store.FindMachine(ctx, "m-personal")
	if err != nil {
		t.Fatalf("FindMachine: %v", err)
	}
	if machine.WorkspaceID != "" {
		t.Fatalf("workspaceId = %q, want the empty string standing for NULL", machine.WorkspaceID)
	}

	role, err := EffectiveRole(ctx, store, "u-stranger", RoleScope{MachineID: "m-personal"})
	if err != nil {
		t.Fatalf("EffectiveRole: %v", err)
	}
	if role != RoleNone {
		t.Errorf("a stranger resolved %q on a workspace-less machine, want none", role)
	}
}

// The lattice over SQL answers what it answers over the fixture. Same cases as the two the
// room path actually exercises, so a divergence between the two stores is a failure here rather
// than a surprise in production.
func TestEffectiveRoleOverPostgres(t *testing.T) {
	store, _, dsn, ctx := newTestPostgresStores(t, "lattice")
	dbtest.SeedUser(t, dsn, "u-owner", "Owner", "")
	dbtest.SeedUser(t, dsn, "u-viewer", "Viewer", "")
	dbtest.SeedUser(t, dsn, "u-sharee", "Sharee", "")
	dbtest.SeedUser(t, dsn, "u-stranger", "Stranger", "")
	dbtest.SeedWorkspace(t, dsn, "ws-1", "Core")
	dbtest.SeedWorkspaceMember(t, dsn, "ws-1", "u-viewer", "viewer")
	dbtest.SeedMachine(t, dsn, "m-1", "pk-m-1", "dev-box", "u-owner", "ws-1")
	dbtest.SeedShare(t, dsn, "m-1", "u-sharee", "collaborator")
	// A role the vocabulary does not contain: legal in the schema, and it must grant read.
	dbtest.SeedUser(t, dsn, "u-odd", "Odd", "")
	dbtest.SeedShare(t, dsn, "m-1", "u-odd", "wat")

	cases := []struct {
		userID string
		want   Role
	}{
		{userID: "u-owner", want: RoleOwner},
		{userID: "u-viewer", want: RoleViewer},
		{userID: "u-sharee", want: RoleMember},
		{userID: "u-odd", want: RoleViewer},
		{userID: "u-stranger", want: RoleNone},
	}
	for _, testCase := range cases {
		role, err := EffectiveRole(ctx, store, testCase.userID, RoleScope{MachineID: "m-1"})
		if err != nil {
			t.Fatalf("EffectiveRole(%s): %v", testCase.userID, err)
		}
		if role != testCase.want {
			t.Errorf("EffectiveRole(%s) = %q, want %q", testCase.userID, role, testCase.want)
		}
	}
}

// The pool behind the identity handle refuses a write, asserted rather than assumed.
//
// This used to run through `store.reader.ExecContext`, and it no longer compiles that way: since
// the registry write side arrived, IdentityReader exposes no Exec at all. That is the stronger
// layer and it needs no test -- a test cannot express the call. What still needs one is the layer
// *underneath*: that NewPostgresStores really paired the identity store with the read-only pool
// rather than the writer, which nothing about the types can say.
func TestTheIdentityPoolRefusesAWrite(t *testing.T) {
	dsn := dbtest.FreshDatabase(t, "read_only")
	dbtest.CreateIdentityTables(t, dsn)
	dbtest.CreateRecoveryTables(t, dsn)
	dbtest.CreateRelayTables(t, dsn)

	ctx := relayTestContext(t)
	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: "api"})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })

	identity, registry := NewPostgresStores(database)
	// The handle the identity store holds is the read-only pool: the same `*sql.DB`, which is what
	// this comparison pins. Without it the split would be a naming convention.
	if identity.reader.pool != database.Reader {
		t.Fatalf("the identity store was not paired with the read-only pool")
	}
	if registry.writer.pool != database.Writer {
		t.Fatalf("the registry store was not paired with the read-write pool")
	}
	if _, err := database.Reader.ExecContext(ctx,
		`INSERT INTO public."Share" ("machineId", "userId", "role") VALUES ('m', 'u', 'observer')`,
	); err == nil {
		t.Fatalf("the identity pool accepted a write; default_transaction_read_only is not in effect")
	}
}
