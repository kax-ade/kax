package org

import (
	"context"
	"database/sql"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

/*
Shared scaffolding for the org suite.

Three gate tests used to live here, and what they proved is recorded in
internal/accounts/writer_test.go rather than repeated: until the TypeScript relay was deleted,
every write asserted a writer generation inside its own transaction, and the sharpest of the
three raced a cutover against an in-flight write to prove the assertion held the row's lock for
the whole transaction rather than merely running before it. There is one writer now, so there is
nothing for a generation to fence and nothing left for those tests to assert.
*/

const orgTestSchema = "api"

func testContext(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)
	return ctx
}

// fixture is one migrated database with both halves of this package built over it.
type fixture struct {
	dsn      string
	ctx      context.Context
	database *db.DB
	writer   *Writer
	repo     *Repository
}

// newFixture builds a database at migration head, a Repository over the reader, and a Writer
// over the writer.
func newFixture(t *testing.T, name string) *fixture {
	t.Helper()
	dsn := dbtest.FreshDatabase(t, name)
	dbtest.CreateRelayTables(t, dsn)

	ctx := testContext(t)
	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: orgTestSchema})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	return &fixture{
		dsn:      dsn,
		ctx:      ctx,
		database: database,
		writer:   NewWriter(database.Writer),
		repo:     NewRepository(database.Reader),
	}
}

// write runs one write transaction and fails the test if it does not commit.
func (f *fixture) write(t *testing.T, fn func(context.Context, *Session) error) {
	t.Helper()
	if err := f.writer.Do(f.ctx, fn); err != nil {
		t.Fatalf("write transaction: %v", err)
	}
}

// fixtureConn opens a plain read-write connection for the assertions a test makes *about* the
// database, rather than through the code under test. Its own connection for the reason
// dbtest.CreateIdentityTables gives: the service's reader is read-only and its writer's
// `search_path` excludes `public`, and both are properties under test elsewhere.
func fixtureConn(t *testing.T, dsn string) *sql.DB {
	t.Helper()
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("cannot open a fixture connection: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

// countRows answers "how many rows match" for the cascade assertions.
func countRows(t *testing.T, dsn, statement string, args ...any) int {
	t.Helper()
	var n int
	if err := fixtureConn(t, dsn).QueryRowContext(context.Background(), statement, args...).Scan(&n); err != nil {
		t.Fatalf("counting rows (%s): %v", statement, err)
	}
	return n
}

// countingQueryer counts the statements a read makes.
//
// This is the fence spec §8 asks for on the two member lists: "the port must not inherit the N+1"
// is a claim, and a claim about statement counts can only be checked by counting statements. It
// wraps the same unexported interface Repository holds, so what it counts is every query the
// method actually issues -- not a number the method reports about itself.
type countingQueryer struct {
	inner   queryer
	queries int
}

func (c *countingQueryer) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	c.queries++
	return c.inner.QueryContext(ctx, query, args...)
}

func (c *countingQueryer) QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row {
	c.queries++
	return c.inner.QueryRowContext(ctx, query, args...)
}

// futureTime is "not expired", for the credentials whose whole rule is an expiry comparison.
func futureTime() time.Time { return time.Now().Add(time.Hour) }

// pastTime is "expired".
func pastTime() time.Time { return time.Now().Add(-time.Hour) }

// refuseDeletesOn installs a trigger that raises on any DELETE from one `public` table.
//
// This is how the cascade tests get a **deterministic mid-cascade failure**. A cascade is only
// one transaction if a failure at step six undoes steps one to five, and the only honest way to
// see that is to fail step six on purpose. Cancelling a context races; a foreign key fires at the
// wrong moment or not at all; a trigger fires exactly where it is put.
func refuseDeletesOn(t *testing.T, dsn, table string) {
	t.Helper()
	conn := fixtureConn(t, dsn)
	ctx := context.Background()
	if _, err := conn.ExecContext(ctx,
		`CREATE OR REPLACE FUNCTION public.refuse_delete() RETURNS trigger AS $$
		 BEGIN RAISE EXCEPTION 'refused by the cascade test'; END; $$ LANGUAGE plpgsql`); err != nil {
		t.Fatalf("creating the refusing trigger function: %v", err)
	}
	if _, err := conn.ExecContext(ctx,
		`CREATE TRIGGER refuse_delete_trigger BEFORE DELETE ON public."`+table+
			`" FOR EACH ROW EXECUTE FUNCTION public.refuse_delete()`); err != nil {
		t.Fatalf("creating the refusing trigger on %q: %v", table, err)
	}
}

// --- the read/write boundary ---------------------------------------------------------------

// Repository is read-only by construction. The list is exhaustive rather than a prefix rule
// because a prefix rule cannot see a method named `TouchMachine`.
func TestRepositoryExposesNoWriteMethods(t *testing.T) {
	repositoryType := reflect.TypeOf(&Repository{})

	readMethods := map[string]bool{
		"FindWorkspace":                      true,
		"ListWorkspacesForUser":              true,
		"ListWorkspacesWithArchiveRetention": true,
		"ListWorkspaceMembers":               true,
		"FindWorkspaceProject":               true,
		"ListWorkspaceProjects":              true,
		"ListProjectMembers":                 true,
		"FindCheckout":                       true,
		"ListCheckoutsForProject":            true,
		"ListCheckoutsForUser":               true,
		"CheckoutPathCollisions":             true,
		"ListAuthKeys":                       true,
		"ListMachines":                       true,
		"ListMachinesInWorkspace":            true,
		"ListMachinesForUser":                true,
		// No unscoped `ListUsers`: `GET /users` reads ListUsersVisibleTo, and #104 item 1 decided
		// the whole-relay directory read should not exist here. Its absence from this list does
		// not *prove* no unscoped read can return -- this test cannot see scope -- but it makes
		// one impossible to add without a diff a reviewer sees. See machines.go.
		// The lattice's own reads (lattice.go). Each is a role or a row the resolver needs, and
		// each has a Session twin that takes `FOR UPDATE`; these are the non-locking halves.
		"FindShare":           true,
		"FindMachineRoleGrid": true,
		"FindMachine":         true,
		"FindWorkspaceMember": true,
		"FindProjectMember":   true,
		"ListUsersVisibleTo":  true,
		// One person's profile picture, by id (avatar.go). A read, and a deliberately unscoped one:
		// the doc comment there argues why an id the caller already holds is not a disclosure the
		// tenancy boundary was protecting, which is the opposite call from `ListUsers` above and is
		// made for a different reason -- this cannot enumerate.
		"UserAvatar": true,
		// Addressed invitations, public workspace discovery, and join requests (#999 §1).
		"ListPendingInvitationsForUser": true,
		"ListWorkspaceInvitations":      true,
		"ListPublicWorkspaces":          true,
		"ListWorkspaceJoinRequests":     true,
		// Multi-use workspace invite links (#999 §2).
		"ListWorkspaceInviteLinks": true,
		// Per-user roaming scope selection memory (#2064).
		"GetUserSelectionMemory": true,
		// Archive storage health contradiction check (#169 §D Q6).
		"CountWorkspacesWithArchivesEnabled": true,
	}
	forbiddenPrefixes := []string{
		"Insert", "Create", "Update", "Delete", "Upsert", "Save", "Set", "Write",
		"Revoke", "Exec", "Begin", "Tx", "Consume", "Remove", "Rename", "Touch", "Add",
		"Increment", "Claim",
	}

	for i := 0; i < repositoryType.NumMethod(); i++ {
		name := repositoryType.Method(i).Name
		if !readMethods[name] {
			t.Errorf("Repository has an undeclared exported method %q. This type is built over "+
				"the read-only pool: if %q reads, add it to readMethods; if it writes, it belongs "+
				"on Session, behind the generation assertion.", name, name)
			continue
		}
		for _, prefix := range forbiddenPrefixes {
			if strings.HasPrefix(name, prefix) {
				t.Errorf("method %q looks like a write (prefix %q)", name, prefix)
			}
		}
	}

	for i := 0; i < repositoryType.NumMethod(); i++ {
		method := repositoryType.Method(i)
		for out := 0; out < method.Type.NumOut(); out++ {
			if method.Type.Out(out).String() == "*sql.DB" {
				t.Errorf("method %q hands out the *sql.DB, so a caller can write through it", method.Name)
			}
		}
	}
}

// --- the redeemable-role rule ----------------------------------------------------------------

// `RedeemableRole` is a closed enum minus `owner`, not "anything that is not owner". Both halves
// are load-bearing: the columns are free text with no CHECK, so a role outside the vocabulary is
// reachable, and a `role != owner` implementation would redeem it.
func TestOnlyTheThreeNonOwnerRolesAreRedeemable(t *testing.T) {
	for _, role := range []Role{RoleAdmin, RoleMember, RoleViewer} {
		if !IsRedeemable(role) {
			t.Errorf("role %q must be redeemable", role)
		}
	}
	for _, role := range []Role{RoleOwner, RoleNone, "Owner", "admin ", "superuser"} {
		if IsRedeemable(role) {
			t.Errorf("role %q must not be redeemable: RedeemableRole is a closed enum minus "+
				"`owner`, so an unrecognised role is refused rather than admitted", role)
		}
	}
}
