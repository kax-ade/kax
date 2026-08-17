package dbtest

// What the four `Create*Tables` helpers actually do: bring the test database to goose's
// migration head.
//
// # Why there is no fixture DDL any more
//
// Until `migrations/00003_public_baseline.sql` landed, the `*_fixture.go` files carried
// hand-transcribed `CREATE TABLE` statements for the 18 `public` tables this module reads,
// because `public` belonged to Prisma and Go had no way to build it. That is over: migration
// 00003 *is* the `public` schema, owned by this repository and checked against the frozen
// Prisma dump by baseline_test.go. A second, hand-written copy of a schema this module now
// creates itself would only be a way to be wrong -- the exact failure the fixtures always had,
// where a column the real schema requires and the fixture lacks passes every Go test and raises
// 23502 in production.
//
// So the seam that used to apply one fixture's DDL applies the migrations instead. Every test
// calling `CreateIdentityTables` and friends is unchanged and now runs against the real schema.
//
// # Two properties this has to hold
//
//  1. **Idempotent, including across helpers.** Most suites call two or three `Create*Tables` on
//     one database, and several then call `db.Migrate` themselves. goose's version table is what
//     makes the second and third calls no-ops, which is why this runs goose rather than executing
//     the migration SQL directly: an `Exec` of 00003 would leave no record, and the caller's
//     `db.Migrate` would re-run it into 42P07.
//  2. **The same schema `db.Migrate` would use.** The version table and the unqualified
//     migrations land in `api`, so a later `db.Migrate` finds its own bookkeeping where it left
//     it. `internal/db`'s default schema is hard-coded here rather than imported: `internal/db`'s
//     own tests import this package, so depending on it would be an import cycle.

import (
	"context"
	"database/sql"
	"net/url"
	"sync"
	"testing"
	"time"

	"github.com/pressly/goose/v3"

	"github.com/AlayaCapybara/gear-cadre/services/api/migrations"
)

// ownedSchema is the schema `cadre-api` owns: where migrations 00001 and 00002 land, and where
// goose keeps its version table. Every DB-backed test in this module opens `db.Config{Schema:
// "api"}` -- writerTestSchema, apiSchema, testSchema and revocationSchema are all that literal.
//
// **Unfenced, unlike GooseVersionTable below**, and deliberately: `internal/db` has no default
// schema to compare against, because the schema is required configuration rather than a
// constant, so there is nothing an assertion could read. What a new test writing
// `db.Config{Schema: "something_else"}` after a Create*Tables call gets instead is 42P07 on
// `public."User"` from its own `db.Migrate` -- goose finds no history in `something_else` and
// re-runs 00003. That is loud and immediate rather than silent, and this comment is what the
// error should lead back to.
const ownedSchema = "api"

// GooseVersionTable is internal/db.GooseTableName, duplicated for the same import-cycle reason as
// ownedSchema. A mismatch would make `db.Migrate` re-run migrations this package already applied,
// so it is asserted rather than trusted -- which is why it is exported: the assertion lives in
// the external test package goose_agreement_test.go, the only place that can see both packages.
const GooseVersionTable = "goose_db_version"

// gooseMu serialises this package's use of goose's process-global configuration, the way
// internal/db.gooseMu does for its own. It is held across the setters *and* the call that reads
// them, because setting them "immediately before use" does not stop another goroutine
// interleaving.
//
// It cannot be internal/db's mutex -- that would be the import cycle again -- so the two
// packages guard the same globals with different locks. What makes that sound is that no
// DB-backed test in this module calls t.Parallel: within one test binary the goose calls are
// sequential, so the locks never have to co-operate. If a DB-backed test ever does go parallel,
// this comment is the reason it will need more than a `t.Parallel()` line.
var gooseMu sync.Mutex

// migrateToHead applies every embedded migration to the database, the way internal/db.Migrate
// does it in production: the owned schema created first, `search_path` set to it alone, then the
// whole set.
//
// Running the whole set rather than 00003 alone is deliberate, and is what gives baseline_test.go
// its qualification check: 00001 and 00002 name their objects unqualified and must land in `api`,
// while 00003 says `public."Name"` on every object and must land in `public`.
//
// Calling it repeatedly is free of effect: goose applies what its version table says is missing,
// which on the second call is nothing.
func migrateToHead(t *testing.T, dsn string) {
	t.Helper()
	migrateDSN := withSearchPath(t, dsn, ownedSchema)

	conn, err := sql.Open("pgx", migrateDSN)
	if err != nil {
		t.Fatalf("cannot open the migrating connection: %v", redact(err, migrateDSN))
	}
	defer func() { _ = conn.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	// internal/db.EnsureSchema's job. goose creates its version table before the first migration
	// runs, so the schema has to exist before goose is invoked at all.
	if _, err := conn.ExecContext(ctx,
		`CREATE SCHEMA IF NOT EXISTS `+quoteIdent(ownedSchema)); err != nil {
		t.Fatalf("cannot create the %q schema: %v", ownedSchema, redact(err, migrateDSN))
	}

	// Asserted rather than assumed: if the DSN parameter did not take effect, the unqualified
	// migrations would land in `public` alongside the baseline's tables, and the first symptom
	// would be a role-grant test failing on a table nobody expected to be there.
	var searchPath string
	if err := conn.QueryRowContext(ctx, `SHOW search_path`).Scan(&searchPath); err != nil {
		t.Fatalf("cannot read search_path: %v", redact(err, migrateDSN))
	}
	if searchPath != ownedSchema {
		t.Fatalf("search_path is %q, want exactly %q: the migrating connection must not have "+
			"public on its path, or migrations 00001 and 00002 land in the schema the tests "+
			"read", searchPath, ownedSchema)
	}

	gooseMu.Lock()
	defer gooseMu.Unlock()

	goose.SetBaseFS(migrations.FS)
	if err := goose.SetDialect("postgres"); err != nil {
		t.Fatalf("goose dialect: %v", err)
	}
	goose.SetTableName(GooseVersionTable)
	// Silent, unlike internal/db.Migrate: at boot the per-migration lines are the deploy log's
	// record of what ran, and in a test suite that builds a database per test they are noise.
	goose.SetLogger(goose.NopLogger())
	if err := goose.UpContext(ctx, conn, "."); err != nil {
		t.Fatalf("applying the goose migrations: %v", redact(err, migrateDSN))
	}
}

// withSearchPath adds `search_path` to a DSN as a libpq runtime parameter, which pgx passes
// through at connection setup -- so every connection the pool opens carries it, unlike a `SET`
// that would apply to whichever connection happened to run it.
func withSearchPath(t *testing.T, dsn, schema string) string {
	t.Helper()
	parsed, err := url.Parse(dsn)
	if err != nil {
		t.Fatalf("%s is not a URL (value not shown): %v", EnvDatabaseURL, err)
	}
	query := parsed.Query()
	query.Set("search_path", schema)
	parsed.RawQuery = query.Encode()
	return parsed.String()
}
