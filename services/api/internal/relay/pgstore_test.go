package relay

import (
	"context"
	"database/sql"
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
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
	// Switched on: four of the five cases below are non-owners, and the sharing gate answers None
	// for all of them before the share and the grid are read. See dbtest.SeedSharedMachine, and
	// TestTheSharingSwitchGatesTheLatticeOverPostgres for the unshared half of the same world.
	dbtest.SeedSharedMachine(t, dsn, "m-1", "pk-m-1", "dev-box", "u-owner", "ws-1")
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

// The machine plane's SQL: five reads and two writes the fixture store cannot prove anything about.
//
// What is at stake in each is a *query*, not a rule. The rules -- share precedence, the owner
// exclusion, the keyless drop -- are proved over the fixture in shares_test.go and are the same code
// either way. These prove that the columns exist, that the joins reach the right rows, and that the
// two writes land on the composite primary key.

// execRelayFixture runs one statement against the throwaway database, for the state dbtest has no
// seeder for. Kept here rather than added to internal/dbtest because it exists for exactly one
// property -- device ordering -- and a seeder that took a timestamp would invite tests to fabricate
// histories.
func execRelayFixture(t *testing.T, dsn, statement string, args ...any) {
	t.Helper()
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("cannot open a fixture connection: %v", err)
	}
	defer func() { _ = conn.Close() }()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if _, err := conn.ExecContext(ctx, statement, args...); err != nil {
		t.Fatalf("fixture statement failed: %v", err)
	}
}

// FindUser's join is the one a daemon's ability to encrypt depends on: **every live** device.
//
// Three clauses are asserted, because each fails silently in its own way. Without
// `revokedAt IS NULL` a daemon is handed a retired credential; without the ordering, which key
// `publicKey` reports depends on the plan; and with the `LIMIT 1` this join used to carry, a user
// signed in on two machines has every grant sealed to the first one and the second can open
// nothing -- issue #180, whose whole symptom is silence.
func TestTheDirectoryJoinTakesEveryLiveDeviceKey(t *testing.T) {
	store, _, dsn, ctx := newTestPostgresStores(t, "directory_join")
	dbtest.SeedUser(t, dsn, "u-many", "Many", "")
	dbtest.SeedUser(t, dsn, "u-revoked", "Revoked", "")
	dbtest.SeedUser(t, dsn, "u-none", "None", "")

	dbtest.SeedDevice(t, dsn, "d-new", "u-many", "pk-new", "desktop", "new", false)
	dbtest.SeedDevice(t, dsn, "d-old", "u-many", "pk-old", "desktop", "old", false)
	dbtest.SeedDevice(t, dsn, "d-gone", "u-many", "pk-gone", "desktop", "gone", true)
	execRelayFixture(t, dsn,
		`UPDATE public."Device" SET "createdAt" = $2 WHERE "id" = $1`,
		"d-old", time.Now().UTC().Add(-time.Hour))
	dbtest.SeedDevice(t, dsn, "d-dead", "u-revoked", "pk-dead", "desktop", "dead", true)
	// A device row whose columns are empty. `NOT NULL` permits `''` on both, so this is a legal
	// row, and it must be filtered rather than served: before the device *set* existed the
	// COALESCE'd scalar made such a row read as "no key" and every caller dropped the user, and a
	// `len(Devices) > 0` test would otherwise publish a device nobody can encrypt for. Not
	// reachable through the routes, which is why it is seeded directly here.
	execRelayFixture(t, dsn,
		`INSERT INTO public."Device" ("id", "userId", "publicKey", "kind", "name")
		 VALUES ('', 'u-none', '', 'desktop', 'blank')`)

	many, err := store.FindUser(ctx, "u-many")
	if err != nil {
		t.Fatalf("FindUser: %v", err)
	}
	if !reflect.DeepEqual(many.Devices, []DeviceKey{
		{DeviceID: "d-old", PublicKey: "pk-old"},
		{DeviceID: "d-new", PublicKey: "pk-new"},
	}) {
		t.Errorf("devices = %+v, want both live ones oldest first and not the revoked one",
			many.Devices)
	}
	if many.PublicKey() != "pk-old" || many.DisplayName != "Many" {
		t.Errorf("user = %+v, want the oldest live device's key", many)
	}

	revoked, err := store.FindUser(ctx, "u-revoked")
	if err != nil {
		t.Fatalf("FindUser: %v", err)
	}
	if len(revoked.Devices) != 0 {
		t.Errorf("a revoked device was published: %+v", revoked.Devices)
	}

	none, err := store.FindUser(ctx, "u-none")
	if err != nil {
		t.Fatalf("FindUser: %v", err)
	}
	if len(none.Devices) != 0 || none.PublicKey() != "" {
		t.Errorf("a user with no device reported %+v", none.Devices)
	}

	if _, err := store.FindUser(ctx, "u-nobody"); !errors.Is(err, ErrNotFound) {
		t.Errorf("an unknown user gave %v, want ErrNotFound", err)
	}
}

// Two devices enrolled in the same millisecond come back in a fixed order.
//
// `Device.createdAt` is `timestamp(3)`, so two `cadre login`s in one millisecond is a real
// collision rather than a theoretical one, and with `ORDER BY "createdAt" ASC` alone the plan
// chooses. That is not merely untidy: `publicKey` reports element zero, so an older daemon would be
// told a different key on different reads, and the share sweep diffs the whole value, so the fleet
// would be re-announced on every tick forever. The case above cannot catch it -- its two devices
// have deliberately different timestamps -- which is why this one exists. Raised by an independent
// review.
func TestTheDirectoryJoinOrdersDevicesTotally(t *testing.T) {
	store, _, dsn, ctx := newTestPostgresStores(t, "directory_order")
	dbtest.SeedUser(t, dsn, "u-tied", "Tied", "")
	// Seeded in the order that makes an unstable plan most likely to disagree with the answer:
	// the id that must come *second* is inserted first.
	dbtest.SeedDevice(t, dsn, "d-2", "u-tied", "pk-2", "desktop", "second", false)
	dbtest.SeedDevice(t, dsn, "d-1", "u-tied", "pk-1", "desktop", "first", false)
	sameInstant := time.Now().UTC().Truncate(time.Millisecond)
	execRelayFixture(t, dsn,
		`UPDATE public."Device" SET "createdAt" = $1 WHERE "userId" = 'u-tied'`, sameInstant)

	for attempt := range 5 {
		user, err := store.FindUser(ctx, "u-tied")
		if err != nil {
			t.Fatalf("FindUser: %v", err)
		}
		if !reflect.DeepEqual(user.Devices, []DeviceKey{
			{DeviceID: "d-1", PublicKey: "pk-1"},
			{DeviceID: "d-2", PublicKey: "pk-2"},
		}) {
			t.Fatalf("read %d returned %+v, want the id tiebreak to order two devices enrolled in "+
				"the same millisecond", attempt, user.Devices)
		}
	}
}

func TestTheMachineSurfaceReadsItsTables(t *testing.T) {
	store, _, dsn, ctx := newTestPostgresStores(t, "machine_reads")
	dbtest.SeedUser(t, dsn, "u-owner", "Owner", "")
	dbtest.SeedUser(t, dsn, "u-member", "Member", "")
	dbtest.SeedUser(t, dsn, "u-sharee", "Sharee", "")
	dbtest.SeedUser(t, dsn, "u-stranger", "Stranger", "")
	dbtest.SeedWorkspace(t, dsn, "ws-1", "Core")
	dbtest.SeedWorkspaceMember(t, dsn, "ws-1", "u-owner", "owner")
	dbtest.SeedWorkspaceMember(t, dsn, "ws-1", "u-member", "member")
	// Both switched on: this case asks which machines a *member* and a *sharee* can see, and an
	// unshared machine is invisible to both however the shares read. See dbtest.SeedSharedMachine.
	dbtest.SeedSharedMachine(t, dsn, "m-1", "pk-m-1", "dev-box", "u-owner", "ws-1")
	dbtest.SeedSharedMachine(t, dsn, "m-personal", "pk-m-2", "laptop", "u-owner", "")
	dbtest.SeedShare(t, dsn, "m-personal", "u-sharee", "observer")

	shares, err := store.ListShares(ctx, "m-personal")
	if err != nil {
		t.Fatalf("ListShares: %v", err)
	}
	if len(shares) != 1 || shares[0].UserID != "u-sharee" || shares[0].Role != ShareObserver {
		t.Errorf("shares = %+v", shares)
	}
	// Empty rather than ErrNotFound: "who is this shared with" has the answer "nobody".
	if none, err := store.ListShares(ctx, "m-1"); err != nil || len(none) != 0 {
		t.Errorf("ListShares on an unshared machine = %v, %v", none, err)
	}

	members, err := store.ListWorkspaceMembers(ctx, "ws-1")
	if err != nil {
		t.Fatalf("ListWorkspaceMembers: %v", err)
	}
	if len(members) != 2 {
		t.Fatalf("members = %+v, want two", members)
	}

	// The three relationships, one caller each. The disjunction *is* `GET /machines`' authorization,
	// so a machine appearing for the wrong caller here is a disclosure rather than a wrong list.
	for _, testCase := range []struct {
		userID string
		want   []string
	}{
		{"u-owner", []string{"m-1", "m-personal"}},
		{"u-member", []string{"m-1"}},
		{"u-sharee", []string{"m-personal"}},
		{"u-stranger", nil},
	} {
		machines, err := store.ListMachinesForUser(ctx, testCase.userID)
		if err != nil {
			t.Fatalf("ListMachinesForUser(%s): %v", testCase.userID, err)
		}
		ids := []string{}
		for _, machine := range machines {
			ids = append(ids, machine.ID)
		}
		if len(ids) != len(testCase.want) {
			t.Errorf("%s sees %v, want %v", testCase.userID, ids, testCase.want)
			continue
		}
		for i, id := range ids {
			if id != testCase.want[i] {
				t.Errorf("%s sees %v, want %v", testCase.userID, ids, testCase.want)
				break
			}
		}
	}

	// A machine in no workspace must arrive with an *absent* workspace rather than "", or the
	// lattice would ask `WorkspaceMember` about the workspace named "" -- where a row can exist.
	personal, err := store.ListMachinesForUser(ctx, "u-sharee")
	if err != nil {
		t.Fatalf("ListMachinesForUser: %v", err)
	}
	if personal[0].WorkspaceID != "" || personal[0].Name != "laptop" {
		t.Errorf("the personal machine is %+v", personal[0])
	}
}

// The two writes, on the composite primary key.
func TestTheShareWritesLandOnTheCompositeKey(t *testing.T) {
	store, registry, dsn, ctx := newTestPostgresStores(t, "share_writes")
	dbtest.SeedUser(t, dsn, "u-owner", "Owner", "")
	dbtest.SeedUser(t, dsn, "u-sharee", "Sharee", "")
	dbtest.SeedMachine(t, dsn, "m-1", "pk-m-1", "dev-box", "u-owner", "")

	if err := registry.UpsertShare(ctx, "m-1", "u-sharee", ShareCollaborator); err != nil {
		t.Fatalf("UpsertShare: %v", err)
	}
	// The second write must *move* the row, not add one: `(machineId, userId)` is the primary key,
	// and a second row would make the lattice's answer depend on which one it read.
	if err := registry.UpsertShare(ctx, "m-1", "u-sharee", ShareObserver); err != nil {
		t.Fatalf("UpsertShare (demote): %v", err)
	}
	shares, err := store.ListShares(ctx, "m-1")
	if err != nil {
		t.Fatalf("ListShares: %v", err)
	}
	if len(shares) != 1 || shares[0].Role != ShareObserver {
		t.Fatalf("after a demotion the shares are %+v", shares)
	}

	removed, err := registry.DeleteShare(ctx, "m-1", "u-sharee")
	if err != nil || !removed {
		t.Fatalf("DeleteShare = %v, %v; want true", removed, err)
	}
	// Deleting nothing is not an error and *is* distinguishable, because the route decides whether
	// to announce a revocation from exactly this answer.
	again, err := registry.DeleteShare(ctx, "m-1", "u-sharee")
	if err != nil || again {
		t.Fatalf("a second DeleteShare = %v, %v; want false, nil", again, err)
	}
	if _, err := store.FindShare(ctx, "m-1", "u-sharee"); !errors.Is(err, ErrNotFound) {
		t.Errorf("the share survived the delete: %v", err)
	}
}

// Relay-held keys (issue #980) hinge on one column read through a join: the machine's workspace
// trust mode. A trusted workspace reads as trusted; a machine in no workspace does not; and a
// workspace that is not `trusted` does not either. The last needs the trusted-only constraint
// dropped in this throwaway database, because no real row can hold `private` yet (#981) -- which is
// exactly why it must be tested here rather than assumed.
func TestFindMachineReadsWhetherItsWorkspaceIsTrusted(t *testing.T) {
	store, _, dsn, ctx := newTestPostgresStores(t, "workspace_trust")
	dbtest.SeedUser(t, dsn, "u-owner", "Owner", "")
	dbtest.SeedWorkspace(t, dsn, "ws-trusted", "Trusted")
	dbtest.SeedWorkspace(t, dsn, "ws-private", "Private")
	dbtest.SeedMachine(t, dsn, "m-trusted", "pk-trusted", "a", "u-owner", "ws-trusted")
	dbtest.SeedMachine(t, dsn, "m-private", "pk-private", "b", "u-owner", "ws-private")
	dbtest.SeedMachine(t, dsn, "m-none", "pk-none", "c", "u-owner", "")
	dbtest.Exec(t, dsn, `ALTER TABLE public."Workspace" DROP CONSTRAINT "Workspace_trustMode_trusted_only"`)
	dbtest.Exec(t, dsn, `UPDATE public."Workspace" SET "trustMode" = 'private' WHERE "id" = 'ws-private'`)

	for id, want := range map[string]bool{"m-trusted": true, "m-private": false, "m-none": false} {
		machine, err := store.FindMachine(ctx, id)
		if err != nil {
			t.Fatalf("FindMachine(%s): %v", id, err)
		}
		if machine.WorkspaceTrusted != want {
			t.Errorf("%s: WorkspaceTrusted = %v, want %v", id, machine.WorkspaceTrusted, want)
		}
	}
}
