package db

import (
	"context"
	"fmt"
	"io/fs"
	"sync"

	"github.com/pressly/goose/v3"
)

// gooseMu serialises access to goose's process-global configuration (base FS, dialect, table
// name) together with the calls that read it. goose exposes these only as package-level
// setters, so this is the only way to use it correctly from more than one goroutine.
//
// With two services applying two different sets through this package, the mutex stopped being
// theoretical: `cadre-api`'s set and the registry's differ in *both* globals goose keeps, so an
// interleaving does not merely race -- it applies one caller's migrations under the other's
// version table.
var gooseMu sync.Mutex

// MigrateFS applies every pending migration in `set`, recording them in `table`, inside the
// schema this DB owns.
//
// The two parameters exist because goose's configuration is process-global and `cadre-api` is no
// longer the only service migrating through this package: `cadre-registry` carries its own
// embedded set (`migrations/registry`) and its own version table, in its own schema. Migrate is
// this function with `cadre-api`'s two values filled in, so there is one code path rather than
// two that can drift.
//
// `table` is the caller's, and must differ per set: two sets sharing one version table would each
// read the other's applied versions as their own, so the second to run would skip its own
// migrations and report success. Nothing here can check that, because a version table is
// indistinguishable from a correct one until the wrong migrations have already been skipped --
// the discipline is one table name per set, spelled at the call site.
//
// Idempotent, so calling it on every boot is the intended usage.
func (d *DB) MigrateFS(ctx context.Context, set fs.FS, table string) error {
	return d.migrateFS(ctx, set, table, migrateAll)
}

// migrateAll is the `upTo` that means "no ceiling", distinguishable from a real version.
const migrateAll int64 = -1

// migrateFS is MigrateFS with an optional ceiling, which exists for one test rather than for
// callers -- see migrate.go's `migrate` for what that test is and why it needs one.
func (d *DB) migrateFS(ctx context.Context, set fs.FS, table string, upTo int64) error {
	// Ordering matters and is not obvious: the schema must exist before goose is invoked at all,
	// because goose creates its version table before running the first migration. So
	// EnsureSchema, then goose. This is why "the first migration creates the schema" is not how
	// it works, and migration 00001 says so.
	if err := d.EnsureSchema(ctx); err != nil {
		return err
	}

	// goose's configuration is process-global, and setting it "immediately before use" does
	// **not** make that safe -- an earlier comment here claimed it did, which review corrected.
	// Nothing stops another goroutine's setters interleaving between these calls and
	// UpContext, which would apply this migration set under another caller's table name, and
	// is a genuine Go data race on goose's package variables besides. The mutex is what makes
	// it safe; it is held across the setters *and* the call that reads them.
	gooseMu.Lock()
	defer gooseMu.Unlock()

	goose.SetBaseFS(set)
	if err := goose.SetDialect("postgres"); err != nil {
		return fmt.Errorf("goose dialect: %w", err)
	}
	// Unqualified, and correct *because* the pool's search_path is the owned schema alone
	// (see open). Qualifying it as `<schema>.goose_db_version` also works, but then the
	// version table's location and the migrations' location would be decided by two
	// different mechanisms, and only one of them would be tested by the "nothing in public"
	// assertion.
	goose.SetTableName(table)
	// Left at goose's default logging, which prints one line per applied migration and a
	// closing version line. That is wanted at boot -- it is the deploy log's record of which
	// DDL ran against which database -- and it names migrations and timings only, never the
	// DSN. Note it goes to goose's own logger (stdout), not the service's stderr logger;
	// unifying them would mean plumbing a logger through this package for one line per
	// deploy, which is not worth the coupling. `SetVerbose` is deliberately not called: it
	// controls *additional* diagnostics, not these lines, so setting it false would suppress
	// nothing and imply otherwise.

	var err error
	if upTo == migrateAll {
		err = goose.UpContext(ctx, d.Writer, ".")
	} else {
		err = goose.UpToContext(ctx, d.Writer, ".", upTo)
	}
	if err != nil {
		// goose errors carry SQL text and migration names, never the DSN; redacted anyway,
		// because a failing migration is exactly when someone pastes the error into a chat.
		return fmt.Errorf("applying migrations to schema %q: %w", d.schema, redactError(err, ""))
	}
	return nil
}

// MigrationVersionFS reports the applied version of `set` as recorded in `table`, for a service's
// startup log line.
//
// Takes the set as well as the table name even though goose reads the version from the database
// and not from the files: `SetBaseFS` is one of the globals this call reads, so leaving it
// pointing at whatever ran last is exactly the interleaving gooseMu exists to prevent. Passing
// both keeps the pair that must agree in one call rather than in two.
func (d *DB) MigrationVersionFS(ctx context.Context, set fs.FS, table string) (int64, error) {
	// Same global state, same mutex. See MigrateFS.
	gooseMu.Lock()
	defer gooseMu.Unlock()

	goose.SetBaseFS(set)
	if err := goose.SetDialect("postgres"); err != nil {
		return 0, fmt.Errorf("goose dialect: %w", err)
	}
	goose.SetTableName(table)
	version, err := goose.GetDBVersionContext(ctx, d.Writer)
	if err != nil {
		return 0, redactError(err, "")
	}
	return version, nil
}
