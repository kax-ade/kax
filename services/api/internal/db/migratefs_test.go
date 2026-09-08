package db

import (
	"context"
	"fmt"
	"os"
	"sort"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/dbtest"
	registrymigrations "github.com/AlayaCapybara/gear-cadre/services/api/migrations/registry"
)

// requireDatabaseURL fails -- it does not skip -- when there is no Postgres configured.
//
// dbtest.RequireDSN skips, deliberately, so that `go test ./...` passes on a machine with no
// database (dbtest.go's "Skipping" section). That posture is wrong for the tests below, and the
// difference is not stylistic: these assert DDL that was written in the same change as the test.
// A skip would report `ok` for a migration nobody ever applied, which is indistinguishable from a
// test that was never written -- the failure mode that has already cost this repo a bad merge.
//
// Called *before* dbtest.FreshDatabase so that its RequireDSN cannot reach the skip.
func requireDatabaseURL(t *testing.T) {
	t.Helper()
	if strings.TrimSpace(os.Getenv(dbtest.EnvDatabaseURL)) == "" {
		t.Fatalf("these tests must not skip -- they assert DDL added in the same change, and a skip "+
			"there reads exactly like a test that was never written. %s", dbtest.SkipMessage)
	}
}

// A two-file set with *unqualified* DDL, which is the shape every caller's set must have: the
// pool's search_path is the owned schema alone, so these land there and never in `public`.
func twoFileSet() fstest.MapFS {
	return fstest.MapFS{
		"00001_first.sql": &fstest.MapFile{Data: []byte(
			"-- +goose Up\nCREATE TABLE mapfs_first (id text PRIMARY KEY);\n" +
				"-- +goose Down\nDROP TABLE mapfs_first;\n")},
		"00002_second.sql": &fstest.MapFile{Data: []byte(
			"-- +goose Up\nCREATE TABLE mapfs_second (id text PRIMARY KEY);\n" +
				"-- +goose Down\nDROP TABLE mapfs_second;\n")},
	}
}

// openSchema opens a throwaway database with `schema` as the owned schema. Unlike openTestDB it
// does not assume "api", because the whole point of MigrateFS is a second service's schema.
func openSchema(t *testing.T, name, schemaName string) *DB {
	t.Helper()
	requireDatabaseURL(t)
	dsn := dbtest.FreshDatabase(t, name)
	database, err := Open(testContext(t), Config{URL: dsn, Schema: schemaName})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	return database
}

// The table name is a *parameter*, not a constant, and this is what says so.
const registryGooseTable = "goose_db_version_registry"

func TestMigrateFSAppliesACallersSetUnderTheGivenTableName(t *testing.T) {
	database := openSchema(t, "migratefs_apply", "registry")
	ctx := testContext(t)

	if err := database.MigrateFS(ctx, twoFileSet(), registryGooseTable); err != nil {
		t.Fatalf("MigrateFS: %v", err)
	}

	// Both migrations applied, in the owned schema.
	for _, table := range []string{"mapfs_first", "mapfs_second"} {
		if !tableExists(t, database, ctx, database.Schema(), table) {
			t.Errorf("%s.%s is missing; MigrateFS did not apply the caller's set", database.Schema(), table)
		}
	}

	// Recorded under the name it was *given*, and not under cadre-api's. Two assertions rather
	// than one: an implementation that ignored the parameter and used GooseTableName would still
	// have applied the migrations above, so only the absence of the default name catches it.
	if !tableExists(t, database, ctx, database.Schema(), registryGooseTable) {
		t.Errorf("%s.%s is missing; MigrateFS ignored the table name it was given",
			database.Schema(), registryGooseTable)
	}
	if tableExists(t, database, ctx, database.Schema(), GooseTableName) {
		t.Errorf("%s.%s exists; MigrateFS used cadre-api's table name instead of the caller's",
			database.Schema(), GooseTableName)
	}

	// A row count a skipped test could not have produced: goose records one row per applied
	// migration plus its initial version-0 row.
	if applied := countRows(t, database, ctx, registryGooseTable); applied != 3 {
		t.Errorf("%s holds %d rows, want 3 (version 0 plus the two migrations)",
			registryGooseTable, applied)
	}

	version, err := database.MigrationVersionFS(ctx, twoFileSet(), registryGooseTable)
	if err != nil {
		t.Fatalf("MigrationVersionFS: %v", err)
	}
	if version != 2 {
		t.Errorf("MigrationVersionFS reports %d, want 2", version)
	}
}

// Boot applies migrations on every start, so a second call must be a no-op rather than an error
// -- the property TestMigrateIsIdempotent asserts for cadre-api's own set.
//
// This is also the test that falsifies a wrong table name: pointed at a different one, the second
// call finds an empty version table, re-applies 00001, and `CREATE TABLE mapfs_first` fails
// because the object is already there. Verified by doing exactly that.
func TestMigrateFSIsANoOpOnASecondCall(t *testing.T) {
	database := openSchema(t, "migratefs_idempotent", "registry")
	ctx := testContext(t)

	if err := database.MigrateFS(ctx, twoFileSet(), registryGooseTable); err != nil {
		t.Fatalf("first MigrateFS: %v", err)
	}
	firstRows := countRows(t, database, ctx, registryGooseTable)

	if err := database.MigrateFS(ctx, twoFileSet(), registryGooseTable); err != nil {
		t.Fatalf("second MigrateFS: %v", err)
	}
	if secondRows := countRows(t, database, ctx, registryGooseTable); secondRows != firstRows {
		t.Errorf("%s went from %d rows to %d on a second MigrateFS with no new migrations",
			registryGooseTable, firstRows, secondRows)
	}

	// Exactly one version table in the schema. A second call that used another name would leave
	// two, and the row-count check above would not see it.
	tables := gooseTablesIn(t, database, ctx)
	if len(tables) != 1 || tables[0] != registryGooseTable {
		t.Errorf("goose version tables in %s are %v, want exactly [%s]",
			database.Schema(), tables, registryGooseTable)
	}
}

// cadre-api's Migrate must keep meaning exactly what it meant before the extraction: its own
// embedded set, under its own table name, in its own schema.
func TestMigrateStillMeansCadreApisOwnSet(t *testing.T) {
	// openTestDB goes through dbtest.RequireDSN, which skips. This assertion is the one that
	// would go quiet if the extraction broke cadre-api's own meaning, so it fails instead.
	requireDatabaseURL(t)
	database, _ := openTestDB(t, "migratefs_api_unchanged")
	ctx := testContext(t)

	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	if !tableExists(t, database, ctx, database.Schema(), GooseTableName) {
		t.Errorf("%s.%s is missing after Migrate", database.Schema(), GooseTableName)
	}
	if tables := gooseTablesIn(t, database, ctx); len(tables) != 1 || tables[0] != GooseTableName {
		t.Errorf("goose version tables in %s are %v, want exactly [%s]",
			database.Schema(), tables, GooseTableName)
	}
	// The `public."User"` table migration 00003 takes over -- proof this is cadre-api's set and
	// not some other, and a count a skipped test could not produce.
	if !tableExists(t, database, ctx, "public", "User") {
		t.Error(`public."User" is missing after Migrate; that is cadre-api's own set, not a caller's`)
	}
}

// The fence, for a caller's set rather than cadre-api's.
//
// This is the same property TestUnqualifiedMigrationsCreateNothingInPublic states, and the reason
// it is worth restating here is that MigrateFS moves the *set* out of this package: nothing else
// checks that a set arriving through the new parameter still lands where cadre-api's does. The
// property, not the letter: that test stops at 00002 because 00003 writes to public on purpose,
// whereas a caller's set has no such exception, so this one runs the whole set.
func TestMigrateFSCreatesNothingInPublicForAnUnqualifiedSet(t *testing.T) {
	database := openSchema(t, "migratefs_public_clean", "registry")
	ctx := testContext(t)

	before := probePublic(t, database, ctx)
	if err := database.MigrateFS(ctx, twoFileSet(), registryGooseTable); err != nil {
		t.Fatalf("MigrateFS: %v", err)
	}
	assertPublicUnchanged(t, database, ctx, before, "the mapfs set")
}

// And the same fence over the registry's real baseline, which is the set that will actually run.
func TestRegistryMigrationsCreateNothingInPublic(t *testing.T) {
	database := openSchema(t, "registry_public_clean", "registry")
	ctx := testContext(t)

	before := probePublic(t, database, ctx)
	if err := database.MigrateFS(ctx, registrymigrations.FS, registryGooseTable); err != nil {
		t.Fatalf("MigrateFS(registry): %v", err)
	}
	assertPublicUnchanged(t, database, ctx, before, "the registry baseline")
}

// The registry baseline lands the four tables of spec §4.2 in the owned schema, with the indexes
// the routes need. Asserted rather than assumed: the DDL is unqualified, so a search_path
// accident would put it somewhere else and every `CREATE` would still report success.
func TestRegistryBaselineCreatesItsTables(t *testing.T) {
	database := openSchema(t, "registry_baseline", "registry")
	ctx := testContext(t)

	if err := database.MigrateFS(ctx, registrymigrations.FS, registryGooseTable); err != nil {
		t.Fatalf("MigrateFS(registry): %v", err)
	}

	for _, table := range []string{"publisher", "plugin", "plugin_version", "plugin_asset"} {
		if !tableExists(t, database, ctx, database.Schema(), table) {
			t.Errorf("%s.%s is missing", database.Schema(), table)
		}
	}
	for _, index := range []string{
		"publisher_name_lower_key",
		"plugin_publisher_name_idx",
		"plugin_version_published_at_idx",
		"plugin_version_sort_idx",
		"plugin_search_idx",
	} {
		if !indexExists(t, database, ctx, index) {
			t.Errorf("index %s.%s is missing", database.Schema(), index)
		}
	}
}

// A publisher name is the prefix of every plugin id it owns, so `Cadre` beside `cadre` would be
// two owners of one namespace. The rule lives only in the migration, so it needs a test here or
// it is a comment.
//
// Falsified by dropping the index: the second INSERT then succeeds and this goes red.
func TestPublisherNamesCollideCaseInsensitively(t *testing.T) {
	database := openSchema(t, "registry_publisher_case", "registry")
	ctx := testContext(t)

	if err := database.MigrateFS(ctx, registrymigrations.FS, registryGooseTable); err != nil {
		t.Fatalf("MigrateFS(registry): %v", err)
	}

	if _, err := database.Writer.ExecContext(ctx,
		`INSERT INTO publisher (name, owner_user_id) VALUES ('cadre', 'user_1')`); err != nil {
		t.Fatalf("inserting the first publisher: %v", err)
	}
	if _, err := database.Writer.ExecContext(ctx,
		`INSERT INTO publisher (name, owner_user_id) VALUES ('Cadre', 'user_2')`); err == nil {
		t.Error("'Cadre' was accepted beside 'cadre'; a publisher name is the prefix of every " +
			"plugin id it owns, so the two names are two owners of one namespace")
	}

	// One row, not two: the count a skipped test could not have produced.
	if rows := countRows(t, database, ctx, "publisher"); rows != 1 {
		t.Errorf("publisher holds %d rows, want 1", rows)
	}
}

// The sortable key is the whole reason `version_sort` exists: `1.0.10` must sort above `1.0.9`,
// and comparing the version *text* puts it below. Asserted against the column's own ordering, so
// the test fails if the column is dropped, loses its `C` collation, or the padding shape changes.
func TestVersionSortOrdersTenAboveNine(t *testing.T) {
	database := openSchema(t, "registry_version_sort", "registry")
	ctx := testContext(t)

	if err := database.MigrateFS(ctx, registrymigrations.FS, registryGooseTable); err != nil {
		t.Fatalf("MigrateFS(registry): %v", err)
	}

	seedPlugin(t, database, ctx)
	seedVersions(t, database, ctx,
		version{"1.0.9", "0000000001.0000000000.0000000009~"},
		version{"1.0.10", "0000000001.0000000000.0000000010~"},
		version{"1.0.10-rc.1", "0000000001.0000000000.0000000010-1rc,00000000001"},
	)

	var newest string
	if err := database.Writer.QueryRowContext(ctx,
		`SELECT version FROM plugin_version WHERE plugin_id = 'cadre.demo'
		 ORDER BY version_sort DESC LIMIT 1`).Scan(&newest); err != nil {
		t.Fatalf("ordering by version_sort: %v", err)
	}
	if newest != "1.0.10" {
		t.Errorf("newest by version_sort is %q, want \"1.0.10\"", newest)
	}

	// The failure mode the column exists to prevent, asserted directly so the comparison is on
	// the record rather than in a comment.
	var newestByText string
	if err := database.Writer.QueryRowContext(ctx,
		`SELECT version FROM plugin_version WHERE plugin_id = 'cadre.demo'
		 ORDER BY version COLLATE "C" DESC LIMIT 1`).Scan(&newestByText); err != nil {
		t.Fatalf("ordering by version text: %v", err)
	}
	if newestByText == "1.0.10" {
		t.Error(`ordering by the version text put 1.0.10 on top, so version_sort is answering a ` +
			`question that no longer needs asking -- check this test still means something`)
	}

	// A prerelease sorts below the release it precedes.
	var lowest string
	if err := database.Writer.QueryRowContext(ctx,
		`SELECT version FROM plugin_version WHERE plugin_id = 'cadre.demo'
		 ORDER BY version_sort ASC LIMIT 1`).Scan(&lowest); err != nil {
		t.Fatalf("ordering by version_sort ascending: %v", err)
	}
	if lowest != "1.0.9" {
		t.Errorf("lowest by version_sort is %q, want \"1.0.9\"", lowest)
	}
	if rows := countRows(t, database, ctx, "plugin_version"); rows != 3 {
		t.Errorf("plugin_version holds %d rows, want 3", rows)
	}
}

// The `C` collation on version_sort, asserted against the catalogue rather than through an
// ORDER BY -- because an ORDER BY cannot see it.
//
// The scheme depends on byte order (`'-' < '~'`, and a prefix below its extension), and this
// development server's own collation already gives that, so dropping `COLLATE "C"` from the
// column leaves every ordering assertion above perfectly green. Measured, not assumed: the
// mutation was run. A database created with a linguistic collation would order punctuation
// differently and break the prerelease rule, and the only thing standing between that and a
// wrong "latest version" is the pin -- so the pin is what is checked.
func TestVersionSortPinsTheCollation(t *testing.T) {
	database := openSchema(t, "registry_version_sort_collation", "registry")
	ctx := testContext(t)

	if err := database.MigrateFS(ctx, registrymigrations.FS, registryGooseTable); err != nil {
		t.Fatalf("MigrateFS(registry): %v", err)
	}

	var collation string
	if err := database.Writer.QueryRowContext(ctx,
		`SELECT coalesce(c.collname, '<database default>')
		 FROM pg_attribute a
		 JOIN pg_class t ON t.oid = a.attrelid
		 JOIN pg_namespace n ON n.oid = t.relnamespace
		 LEFT JOIN pg_collation c ON c.oid = a.attcollation
		 WHERE n.nspname = $1 AND t.relname = 'plugin_version' AND a.attname = 'version_sort'`,
		database.Schema()).Scan(&collation); err != nil {
		t.Fatalf("reading version_sort's collation: %v", err)
	}
	if collation != "C" {
		t.Errorf("version_sort's collation is %q, want \"C\"; the sort key encodes semver in byte "+
			"order, and a linguistic collation may ignore the punctuation that separates a "+
			"prerelease from the release it precedes", collation)
	}
}

// An identifier containing `-`, which is what makes the field separator `,` and not `.`.
//
// semver §11.4 compares the first differing identifier lexically, so `1.0.0-a.b` (first
// identifier `a`) precedes `1.0.0-a-b` (first identifier `a-b`, of which `a` is a prefix). `.` is
// byte 46 and `-` is byte 45, so joining with `.` encodes those as `1a.1b` and `1a-b` and puts
// them in the *opposite* order. Measured -- `SELECT '1a.1b' < '1a-b' COLLATE "C"` is false -- and
// the reason the separator is a comma. An independent review pass asserted the opposite, that
// hyphens inside identifiers preserve the ordering; this is the counterexample.
func TestVersionSortOrdersAHyphenatedIdentifier(t *testing.T) {
	database := openSchema(t, "registry_version_sort_hyphen", "registry")
	ctx := testContext(t)

	if err := database.MigrateFS(ctx, registrymigrations.FS, registryGooseTable); err != nil {
		t.Fatalf("MigrateFS(registry): %v", err)
	}
	seedPlugin(t, database, ctx)
	seedVersions(t, database, ctx,
		version{"1.0.0-a.b", "0000000001.0000000000.0000000000-1a,1b"},
		version{"1.0.0-a-b", "0000000001.0000000000.0000000000-1a-b"},
	)

	var first string
	if err := database.Writer.QueryRowContext(ctx,
		`SELECT version FROM plugin_version WHERE plugin_id = 'cadre.demo'
		 ORDER BY version_sort ASC LIMIT 1`).Scan(&first); err != nil {
		t.Fatalf("ordering by version_sort: %v", err)
	}
	if first != "1.0.0-a.b" {
		t.Errorf("lowest by version_sort is %q, want \"1.0.0-a.b\": semver compares the first "+
			"differing identifier lexically, and `a` is a prefix of `a-b`", first)
	}
}

// The CHECK on version_sort: the service writes the key, so the database is what stops it writing
// one that does not sort.
//
// The **canonical** grammar, not a loose shape. A first version admitted any `-[0-9A-Za-z.-]+`
// tail, so `-01` and `-00000000001` -- two spellings of the numeric identifier `1` that sort a
// page apart -- were both accepted. An independent review pass found that; the refusals below are
// the regression.
func TestVersionSortRefusesANonCanonicalKey(t *testing.T) {
	database := openSchema(t, "registry_version_sort_shape", "registry")
	ctx := testContext(t)

	if err := database.MigrateFS(ctx, registrymigrations.FS, registryGooseTable); err != nil {
		t.Fatalf("MigrateFS(registry): %v", err)
	}
	seedPlugin(t, database, ctx)

	const head = "0000000001.0000000000.0000000000"
	cases := []struct {
		key, why string
		accepted bool
	}{
		{head + "~", "a release, no prerelease", true},
		{head + "-1rc,00000000001", "`-rc.1`: an alphanumeric then a numeric identifier", true},
		{head + "-00000000001", "a bare numeric identifier, `-1`", true},
		{head + "-1-", "`-` is itself a legal alphanumeric identifier", true},
		{head + "-10a", "an alphanumeric identifier that starts with a digit, `-0a`", true},

		{"1.0.10", "the version text, which is what an unnormalised service writes", false},
		{head, "no tail at all: release and prerelease would be indistinguishable", false},
		{head + "-01", "a numeric identifier padded to two digits, not eleven", false},
		{head + "-0000000001", "ten characters where the numeric form needs eleven", false},
		{head + "-1a,,1b", "an empty identifier", false},
		{head + "-1a.1b", "the old `.` separator, which inverts a hyphenated identifier", false},
		{head + "-2rc", "an identifier prefix that is neither `0` nor `1`", false},
	}

	wantRows := 0
	for i, c := range cases {
		_, err := database.Writer.ExecContext(ctx,
			`INSERT INTO plugin_version (plugin_id, version, version_sort, manifest, engines_cadre, published_by)
			 VALUES ('cadre.demo', $1, $2, '{}'::jsonb, '*', 'user_1')`, fmt.Sprintf("0.0.%d", i), c.key)
		switch {
		case c.accepted && err != nil:
			t.Errorf("version_sort %q was refused (%s): %v", c.key, c.why, err)
		case !c.accepted && err == nil:
			t.Errorf("version_sort %q was accepted (%s); the CHECK is what keeps the column sortable",
				c.key, c.why)
		}
		if c.accepted {
			wantRows++
		}
	}

	// The count a skipped test could not have produced, and the one a CHECK that refused
	// everything would fail: five accepted, seven refused.
	if rows := countRows(t, database, ctx, "plugin_version"); rows != wantRows {
		t.Errorf("plugin_version holds %d rows, want %d", rows, wantRows)
	}
}

// version is one plugin_version row's two ordering-relevant columns.
type version struct{ text, sort string }

// seedPlugin inserts the one publisher and plugin the version tests hang rows off.
func seedPlugin(t *testing.T, database *DB, ctx context.Context) {
	t.Helper()
	if _, err := database.Writer.ExecContext(ctx,
		`INSERT INTO publisher (name, owner_user_id) VALUES ('cadre', 'user_1')`); err != nil {
		t.Fatalf("seeding the publisher: %v", err)
	}
	if _, err := database.Writer.ExecContext(ctx,
		`INSERT INTO plugin (id, publisher_name, display_name) VALUES ('cadre.demo', 'cadre', 'Demo')`); err != nil {
		t.Fatalf("seeding the plugin: %v", err)
	}
}

// seedVersions inserts rows that the CHECK must accept; a refusal is a test failure, not a case.
func seedVersions(t *testing.T, database *DB, ctx context.Context, rows ...version) {
	t.Helper()
	for _, row := range rows {
		if _, err := database.Writer.ExecContext(ctx,
			`INSERT INTO plugin_version (plugin_id, version, version_sort, manifest, engines_cadre, published_by)
			 VALUES ('cadre.demo', $1, $2, '{}'::jsonb, '*', 'user_1')`, row.text, row.sort); err != nil {
			t.Fatalf("seeding version %s with sort key %q: %v", row.text, row.sort, err)
		}
	}
}

// tableExists reports whether a relation of any kind exists at schema.table.
func tableExists(t *testing.T, database *DB, ctx context.Context, schemaName, table string) bool {
	t.Helper()
	var exists bool
	if err := database.Writer.QueryRowContext(ctx,
		`SELECT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		                WHERE n.nspname = $1 AND c.relname = $2)`,
		schemaName, table).Scan(&exists); err != nil {
		t.Fatalf("looking for %s.%s: %v", schemaName, table, err)
	}
	return exists
}

func indexExists(t *testing.T, database *DB, ctx context.Context, index string) bool {
	t.Helper()
	var exists bool
	if err := database.Writer.QueryRowContext(ctx,
		`SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname = $2)`,
		database.Schema(), index).Scan(&exists); err != nil {
		t.Fatalf("looking for index %s: %v", index, err)
	}
	return exists
}

// countRows counts an unqualified table in the owned schema. The name is interpolated, which is
// safe because every caller passes a literal.
func countRows(t *testing.T, database *DB, ctx context.Context, table string) int {
	t.Helper()
	var count int
	if err := database.Writer.QueryRowContext(ctx, `SELECT count(*) FROM `+table).Scan(&count); err != nil {
		t.Fatalf("counting %s: %v", table, err)
	}
	return count
}

// gooseTablesIn lists every goose version table in the owned schema, sorted.
func gooseTablesIn(t *testing.T, database *DB, ctx context.Context) []string {
	t.Helper()
	rows, err := database.Writer.QueryContext(ctx,
		`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		 WHERE n.nspname = $1 AND c.relkind = 'r' AND c.relname LIKE 'goose_db_version%'`,
		database.Schema())
	if err != nil {
		t.Fatalf("listing goose tables: %v", err)
	}
	defer func() { _ = rows.Close() }()
	var found []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatalf("scanning a goose table name: %v", err)
		}
		found = append(found, name)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterating goose tables: %v", err)
	}
	sort.Strings(found)
	return found
}

// publicProbes are the catalogue probes TestUnqualifiedMigrationsCreateNothingInPublic explains
// at length. Shared here rather than copied, so the two fences cannot drift.
var publicProbes = []struct{ what, query string }{
	{"relations of any kind", `
		SELECT c.relname || ' (relkind=' || c.relkind::text || ')'
		FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = 'public'`},
	{"routines", `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
	              WHERE n.nspname = 'public'`},
	{"types and domains", `SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
	           WHERE n.nspname = 'public' AND t.typtype IN ('c','d','e','r')
	             AND (t.typrelid = 0 OR EXISTS (
	                   SELECT 1 FROM pg_class c WHERE c.oid = t.typrelid AND c.relkind = 'c'))`},
	{"extensions", `SELECT e.extname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
	                WHERE n.nspname = 'public'`},
}

func probePublic(t *testing.T, database *DB, ctx context.Context) []map[string]int {
	t.Helper()
	snapshot := make([]map[string]int, len(publicProbes))
	for i, probe := range publicProbes {
		snapshot[i] = countObjectsInPublic(t, database, ctx, probe.what, probe.query)
	}
	return snapshot
}

// assertPublicUnchanged diffs `public` both ways -- created and removed -- as the cadre-api fence
// does, because an added-only check is green for a migration that drops another service's table.
func assertPublicUnchanged(t *testing.T, database *DB, ctx context.Context, before []map[string]int, what string) {
	t.Helper()
	for i, probe := range publicProbes {
		after := countObjectsInPublic(t, database, ctx, probe.what, probe.query)
		var added, removed []string
		for name, count := range after {
			for n := before[i][name]; n < count; n++ {
				added = append(added, name)
			}
		}
		for name, count := range before[i] {
			for n := after[name]; n < count; n++ {
				removed = append(removed, name)
			}
		}
		if len(added) > 0 {
			sort.Strings(added)
			t.Errorf("%s created %s in public: %v\nA caller's set must land in the %q schema; an "+
				"object in public is Prisma drift, and `prisma migrate dev` offers to reset the "+
				"database over it.", what, probe.what, added, database.Schema())
		}
		if len(removed) > 0 {
			sort.Strings(removed)
			t.Errorf("%s removed %s from public: %v\nThat is not drift, it is data loss in another "+
				"service's tables.", what, probe.what, removed)
		}
	}
}
