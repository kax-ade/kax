package org

import (
	"context"
	"database/sql"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/db"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/dbtest"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/writergen"
)

/*
Shared scaffolding for the org suite, and the gate tests.

The gate half is internal/accounts' and internal/recovery's, and the one that matters most is the
same one: the generation is asserted *inside the write's own transaction*, proven by racing a
cutover against an in-flight write rather than by reading the code. A pre-check -- read the
generation, then open a transaction and write -- passes every behavioural test in this package.
TestAnOrgWriteHoldsTheGenerationForItsWholeTransaction is the one it fails.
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
	gen      *writergen.Store
	writer   *Writer
	repo     *Repository
}

// newFixture builds a database at migration head, a Repository over the reader, and a Writer
// claiming `generation`. The generation is **not** bumped: a caller that wants writes to succeed
// calls afterTheCutover.
func newFixture(t *testing.T, name string, generation int64) *fixture {
	t.Helper()
	dsn := dbtest.FreshDatabase(t, name)
	dbtest.CreateRelayTables(t, dsn)

	ctx := testContext(t)
	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: orgTestSchema})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	// Migration 00001 seeds `identity` at generation 1, held by `cadre-relay`.
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	gen := writergen.NewStore(orgTestSchema)
	return &fixture{
		dsn:      dsn,
		ctx:      ctx,
		database: database,
		gen:      gen,
		writer:   NewWriter(database.Writer, gen, generation),
		repo:     NewRepository(database.Reader),
	}
}

// afterTheCutover is the state spec §5 step 8 leaves behind: the group bumped to `cadre-api`,
// with a Writer that was configured for it beforehand and never rebuilt.
func afterTheCutover(t *testing.T, name string) *fixture {
	t.Helper()
	f := newFixture(t, name, 2)
	state, err := f.gen.Bump(f.ctx, f.database.Writer, writergen.GroupIdentity, writergen.ServiceAPI)
	if err != nil {
		t.Fatalf("Bump: %v", err)
	}
	if state.Generation != 2 || state.Holder != writergen.ServiceAPI {
		t.Fatalf("the cutover left generation %d held by %q, want 2 held by %q",
			state.Generation, state.Holder, writergen.ServiceAPI)
	}
	return f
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

// --- the gate ------------------------------------------------------------------------------

// The default state of the world: the relay holds the generation, so every org write is refused
// -- and refused *before the callback runs at all*, which is what keeps a request this service
// will not serve from reaching a containment check or a row.
func TestEveryOrgWriteIsRefusedWhileTheRelayHoldsTheGeneration(t *testing.T) {
	f := newFixture(t, "org_refused", 2)

	called := false
	err := f.writer.Do(f.ctx, func(context.Context, *Session) error {
		called = true
		return nil
	})
	if !errors.Is(err, ErrNotWriter) {
		t.Fatalf("error is %v, want one wrapping ErrNotWriter", err)
	}
	if called {
		t.Error("the callback ran before the generation was asserted; a refused request must " +
			"not reach a rule, a read or a row")
	}

	var refusal *writergen.Refusal
	if !errors.As(err, &refusal) {
		t.Fatalf("the refusal itself is not reachable from the error: %v", err)
	}
	if refusal.Verdict != writergen.VerdictAhead {
		t.Errorf("verdict %q, want %q", refusal.Verdict, writergen.VerdictAhead)
	}
}

func TestAStaleOrgWriterIsRefused(t *testing.T) {
	f := newFixture(t, "org_stale", 2)
	if _, err := f.gen.Bump(f.ctx, f.database.Writer, writergen.GroupIdentity, writergen.ServiceAPI); err != nil {
		t.Fatalf("Bump to cadre-api: %v", err)
	}
	// A second bump to the same holder, which §10.1 documents as the way to fence every in-flight
	// writer of a service. A process still claiming 2 is now stale.
	if _, err := f.gen.Bump(f.ctx, f.database.Writer, writergen.GroupIdentity, writergen.ServiceAPI); err != nil {
		t.Fatalf("second Bump: %v", err)
	}

	err := f.writer.Do(f.ctx, func(context.Context, *Session) error { return nil })
	var refusal *writergen.Refusal
	if !errors.As(err, &refusal) || refusal.Verdict != writergen.VerdictStale {
		t.Fatalf("error is %v, want a `stale` refusal", err)
	}
	if refusal.Retryable() {
		t.Error("a stale writer must not retry; retrying is how it becomes a hot loop")
	}
}

// The whole mechanism, measured: a cutover that lands while a write is in flight must make that
// write fail rather than race it.
//
// The write holds the generation row's share lock from its first statement, so the bump's
// exclusive lock waits for the transaction to finish. That is the property; a check performed
// before the transaction, or on the pool, satisfies "the generation was checked" and not this.
func TestAnOrgWriteHoldsTheGenerationForItsWholeTransaction(t *testing.T) {
	f := afterTheCutover(t, "org_race")
	owner := dbtest.SeedUser(t, f.dsn, "u_race", "Race", "race@example.com")

	inside := make(chan struct{})
	release := make(chan struct{})
	writeErr := make(chan error, 1)
	go func() {
		writeErr <- f.writer.Do(f.ctx, func(ctx context.Context, session *Session) error {
			if _, err := session.CreateWorkspace(ctx, "Racing", owner); err != nil {
				return err
			}
			close(inside)
			<-release
			return nil
		})
	}()

	<-inside
	bumped := make(chan error, 1)
	go func() {
		_, err := f.gen.Bump(f.ctx, f.database.Writer, writergen.GroupIdentity, writergen.ServiceAPI)
		bumped <- err
	}()
	// The bump must not have completed while the write is open. Nothing here can prove a negative
	// in bounded time, so this asserts the observable consequence instead: the write commits, and
	// the bump lands after it.
	select {
	case err := <-bumped:
		t.Fatalf("the cutover completed while a write was in flight (err=%v); the write does not "+
			"hold the generation row for its whole transaction", err)
	case <-time.After(250 * time.Millisecond):
	}

	close(release)
	if err := <-writeErr; err != nil {
		t.Fatalf("the in-flight write failed: %v", err)
	}
	if err := <-bumped; err != nil {
		t.Fatalf("the cutover failed once the write finished: %v", err)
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
		"ListAuthKeys":                       true,
		"ListMachines":                       true,
		"ListMachinesInWorkspace":            true,
		"ListMachinesForUser":                true,
		"ListUsers":                          true,
		// The lattice's own reads (lattice.go). Each is a role or a row the resolver needs, and
		// each has a Session twin that takes `FOR UPDATE`; these are the non-locking halves.
		"FindShare":           true,
		"FindMachine":         true,
		"FindWorkspaceMember": true,
		"FindProjectMember":   true,
		"ListUsersVisibleTo":  true,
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
