package db

import (
	"context"
	"database/sql"
	"sort"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/dbtest"
)

func testContext(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)
	return ctx
}

// openTestDB brings a freshly created database to migration head and returns the handle.
func openTestDB(t *testing.T, name string) (*DB, string) {
	t.Helper()
	dsn := dbtest.FreshDatabase(t, name)
	database, err := Open(testContext(t), Config{URL: dsn, Schema: "api"})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	return database, dsn
}

func TestMigrateBringsAnEmptyDatabaseToHead(t *testing.T) {
	database, _ := openTestDB(t, "migrate_head")
	ctx := testContext(t)

	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	version, err := database.MigrationVersion(ctx)
	if err != nil {
		t.Fatalf("MigrationVersion: %v", err)
	}
	if version < 1 {
		t.Errorf("version %d after migrating, want at least 1", version)
	}

	// The expected objects exist, in the owned schema.
	for _, expected := range []struct{ table, why string }{
		{"writer_generation", "the §10.1 writer-generation table"},
		{GooseTableName, "goose's own version table, which must not be in public"},
	} {
		var exists bool
		if err := database.Writer.QueryRowContext(ctx,
			`SELECT EXISTS (SELECT 1 FROM information_schema.tables
			                WHERE table_schema = $1 AND table_name = $2)`,
			database.Schema(), expected.table).Scan(&exists); err != nil {
			t.Fatalf("looking for %s: %v", expected.table, err)
		}
		if !exists {
			t.Errorf("api.%s is missing (%s)", expected.table, expected.why)
		}
	}

	// The seeded row: the relay holds the identity group at generation 1, which is what
	// "cadre-api deploys read-only" means in the database (§10.1).
	var generation int64
	var holder string
	if err := database.Writer.QueryRowContext(ctx,
		`SELECT generation, holder FROM writer_generation WHERE table_group = 'identity'`,
	).Scan(&generation, &holder); err != nil {
		t.Fatalf("reading the seeded identity generation: %v", err)
	}
	if generation != 1 || holder != "cadre-relay" {
		t.Errorf("identity group is generation %d held by %q, want 1 held by \"cadre-relay\": "+
			"cadre-api must ship holding no writer generation", generation, holder)
	}
}

// The fence for the schema separation, scoped to the migrations it is a property of.
//
// If a migration written with *unqualified* DDL creates an object in `public`, Prisma's drift
// detection sees it and the `prisma migrate dev` at deploy/README.md:640 offers to reset the
// database. That is the failure the schema-separation approach exists to prevent, so it is
// asserted directly rather than inferred from the migrations being written correctly.
//
// # Why this stops at version 2
//
// 00001 and 00002 name every object unqualified and rely on the pool's `search_path` to land
// them in the owned schema; a forgotten qualification is exactly the accident this catches.
// 00003 is the deliberate opposite -- the takeover of `public` from Prisma, qualifying every
// identifier as `public."Name"` -- so it lands 23 tables, 57 indexes and `pgcrypto` here on
// purpose.
//
// Running the fence over the whole set would therefore need an allow-list of everything 00003
// creates. That list would have to be maintained in step with the migration, and would be green
// in the one case that matters: the migration and the list drifting together. Scoping to the
// migrations that can leak keeps the original property with nothing to maintain, and 00003's
// contents are checked where they belong -- against the committed Prisma reference, in
// dbtest/baseline_test.go.
//
// The complementary half, that no migration *removes* anything from public, still applies to
// the whole set and lives in TestMigrateRemovesNothingFromPublic below.
//
// # Before and after, not "public is empty"
//
// The assertion is the *difference* the migrations make, which is what the paragraph above
// claims and what an earlier version did not measure: it listed `public` after migrating and
// required the list to be empty. That is the same test only while the test database starts
// empty, which is a property of *this* test rather than of the harness -- a suite that called
// dbtest.Create*Tables first would start at the migration head, with 23 tables, their indexes
// and `pgcrypto`'s 30-odd routines already in public, and the emptiness form would fail on
// objects goose never touched here. Snapshotting first and diffing states the property exactly:
// *goose* created nothing in public below 00003, whoever else did.
func TestUnqualifiedMigrationsCreateNothingInPublic(t *testing.T) {
	database, _ := openTestDB(t, "migrate_public_clean")
	ctx := testContext(t)

	probes := []struct {
		what  string
		query string
	}{
		// pg_class, not information_schema.tables. The information_schema view omits
		// materialized views entirely, so `CREATE MATERIALIZED VIEW public.leak` would have
		// passed this fence while sitting squarely in Prisma's schema -- found in review.
		// Querying pg_class by relkind covers every relation kind there is: r(table),
		// v(view), m(materialized view), i(index), S(sequence), f(foreign table),
		// p(partitioned table), I(partitioned index), c(composite type), t(TOAST).
		// relkind is Postgres's `"char"` type, which has no unambiguous `||` against text --
		// hence the explicit cast.
		{"relations of any kind", `
			SELECT c.relname || ' (relkind=' || c.relkind::text || ')'
			FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = 'public'`},
		{"routines", `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
		              WHERE n.nspname = 'public'`},
		// A type, domain or enum in public would be just as much drift as a table. Types
		// implicitly created for a relation are excluded, or every table would be reported
		// twice -- but no relation should exist here anyway, so the first probe still catches
		// that case.
		{"types and domains", `SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
		           WHERE n.nspname = 'public' AND t.typtype IN ('c','d','e','r')
		             AND (t.typrelid = 0 OR EXISTS (
		                   SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c'))`},
		{"extensions", `SELECT e.extname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
		                WHERE n.nspname = 'public'`},
	}

	before := make([]map[string]int, len(probes))
	for i, probe := range probes {
		before[i] = countObjectsInPublic(t, database, ctx, probe.what, probe.query)
	}

	// Up to 00002 only -- the migrations that name objects unqualified. See the doc comment.
	if err := database.migrate(ctx, lastUnqualifiedMigration); err != nil {
		t.Fatalf("migrate to %d: %v", lastUnqualifiedMigration, err)
	}

	for i, probe := range probes {
		after := countObjectsInPublic(t, database, ctx, probe.what, probe.query)
		var added, removed []string
		for name, count := range after {
			// Counted rather than set-membership: `pgcrypto` installs several overloads under
			// one `proname`, so a name already present can still gain an entry.
			for n := before[i][name]; n < count; n++ {
				added = append(added, name)
			}
		}
		// Both directions, added in review. `after - before` alone says nothing about a
		// migration that *drops* something in public, and that is the more damaging half: on a
		// database already at the head, a goose migration that dropped `public."User"` would
		// leave an added-only test perfectly green.
		for name, count := range before[i] {
			for n := after[name]; n < count; n++ {
				removed = append(removed, name)
			}
		}
		if len(added) > 0 {
			sort.Strings(added)
			t.Errorf("migrations created %s in public: %v\n"+
				"Everything cadre-api owns must live in the %q schema. An object in public is "+
				"Prisma drift, and `prisma migrate dev` offers to reset the database over it.",
				probe.what, added, database.Schema())
		}
		if len(removed) > 0 {
			sort.Strings(removed)
			t.Errorf("migrations removed %s from public: %v\n"+
				"`public` is the relay's schema. A cadre-api migration that drops something in it "+
				"is not drift, it is data loss in another service's tables.", probe.what, removed)
		}
	}
}

// lastUnqualifiedMigration is the newest migration that names its objects unqualified and so
// depends on `search_path` to land them in the owned schema. 00003 qualifies everything as
// `public."Name"` deliberately. Raise this when a new unqualified migration is added -- and if a
// new migration writes to public on purpose, it belongs above this line, not below it.
const lastUnqualifiedMigration int64 = 2

// The other half of the fence, which does apply to every migration.
//
// `public` was the relay's schema and is becoming this service's, and through the whole
// transition a cadre-api migration that *drops* something there is not drift -- it is data loss
// in tables another process is still writing. The "created nothing" half above cannot see this:
// a migration that dropped `public."User"` would leave it perfectly green.
//
// Kept separate from the creation fence rather than folded in, because their scopes now differ:
// creation is checked up to 00002, removal across the whole set.
func TestMigrateRemovesNothingFromPublic(t *testing.T) {
	database, dsn := openTestDB(t, "migrate_public_keeps")
	ctx := testContext(t)

	// Give public something to lose. Without this the test passes on an empty schema no matter
	// what the migrations do, which is the shape of a test that has never failed.
	seeded, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("opening a seeding connection: %v", err)
	}
	defer func() { _ = seeded.Close() }()
	if _, err := seeded.ExecContext(ctx,
		`CREATE TABLE public.canary (id text PRIMARY KEY)`); err != nil {
		t.Fatalf("seeding public.canary: %v", err)
	}

	probes := []struct{ what, query string }{
		{"relations of any kind", `
			SELECT c.relname || ' (relkind=' || c.relkind::text || ')'
			FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE n.nspname = 'public'`},
	}
	before := make([]map[string]int, len(probes))
	for i, probe := range probes {
		before[i] = countObjectsInPublic(t, database, ctx, probe.what, probe.query)
	}

	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	for i, probe := range probes {
		after := countObjectsInPublic(t, database, ctx, probe.what, probe.query)
		var removed []string
		for name, count := range before[i] {
			for n := after[name]; n < count; n++ {
				removed = append(removed, name)
			}
		}
		if len(removed) > 0 {
			sort.Strings(removed)
			t.Errorf("migrations removed %s from public: %v\n"+
				"A cadre-api migration that drops something in public is not drift, it is data "+
				"loss in tables another service may still be writing.", probe.what, removed)
		}
	}
}

// countObjectsInPublic runs one catalogue probe and tallies the names it returns.
func countObjectsInPublic(t *testing.T, database *DB, ctx context.Context, what, query string) map[string]int {
	t.Helper()
	rows, err := database.Writer.QueryContext(ctx, query)
	if err != nil {
		t.Fatalf("listing %s in public: %v", what, err)
	}
	defer func() { _ = rows.Close() }()

	found := map[string]int{}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatalf("scanning %s: %v", what, err)
		}
		found[name]++
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterating %s: %v", what, err)
	}
	return found
}

// Boot applies migrations on every start, so running twice must be a no-op rather than an
// error -- the same property `prisma migrate deploy` has for the relay.
func TestMigrateIsIdempotent(t *testing.T) {
	database, _ := openTestDB(t, "migrate_idempotent")
	ctx := testContext(t)

	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("first Migrate: %v", err)
	}
	first, err := database.MigrationVersion(ctx)
	if err != nil {
		t.Fatalf("MigrationVersion: %v", err)
	}
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("second Migrate: %v", err)
	}
	second, err := database.MigrationVersion(ctx)
	if err != nil {
		t.Fatalf("MigrationVersion: %v", err)
	}
	if first != second {
		t.Errorf("version moved from %d to %d on a second Migrate with no new migrations", first, second)
	}

	// And the seed did not double-insert, which an `INSERT` in a re-run migration would do.
	var rows int
	if err := database.Writer.QueryRowContext(ctx,
		`SELECT count(*) FROM writer_generation WHERE table_group = 'identity'`).Scan(&rows); err != nil {
		t.Fatalf("counting identity rows: %v", err)
	}
	if rows != 1 {
		t.Errorf("%d identity rows after migrating twice, want 1", rows)
	}
}

// The writer pool's search_path excludes `public` (see open). That is what makes an
// unqualified CREATE in a migration land in the owned schema and never in Prisma's, so it is
// asserted rather than assumed.
func TestWriterSearchPathExcludesPublic(t *testing.T) {
	database, _ := openTestDB(t, "searchpath")
	ctx := testContext(t)

	var searchPath string
	if err := database.Writer.QueryRowContext(ctx, `SHOW search_path`).Scan(&searchPath); err != nil {
		t.Fatalf("SHOW search_path: %v", err)
	}
	if searchPath != database.Schema() {
		t.Errorf("writer search_path is %q, want exactly %q; with public on the path an "+
			"unqualified CREATE could land in the schema Prisma diffs",
			searchPath, database.Schema())
	}
}
