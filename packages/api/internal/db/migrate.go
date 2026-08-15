package db

import (
	"context"
	"fmt"
	"sync"

	"github.com/pressly/goose/v3"

	"github.com/AlayaCapybara/gear-cadre/packages/api/migrations"
)

// gooseMu serialises access to goose's process-global configuration (base FS, dialect, table
// name) together with the calls that read it. goose exposes these only as package-level
// setters, so this is the only way to use it correctly from more than one goroutine.
var gooseMu sync.Mutex

// GooseTableName is the unqualified name of goose's own version table.
//
// It is created inside the schema `cadre-api` owns, never in `public`. That is not tidiness:
// a `goose_db_version` table in `public` is a table Prisma's drift detection would see, and
// the `prisma migrate dev` at deploy/README.md:640 would offer to reset the database over it.
// The version table is the one object goose creates without being asked, so it is the one
// most easily left in the wrong schema.
const GooseTableName = "goose_db_version"

// Migrate applies every pending migration in the embedded set, in the owned schema.
//
// Ordering matters and is not obvious: the schema must exist before goose is invoked at all,
// because goose creates its version table before running the first migration. So
// EnsureSchema, then goose. This is why "the first migration creates the schema" is not how
// it works, and the migration file says so.
//
// Idempotent: goose applies only what its version table says is missing, so calling this on
// every boot is the intended usage -- the same posture as the relay's `prisma migrate deploy`
// on start (packages/relay/package.json).
func (d *DB) Migrate(ctx context.Context) error { return d.migrate(ctx, migrateAll) }

// migrateAll is the `upTo` that means "no ceiling", distinguishable from a real version.
const migrateAll int64 = -1

// migrate is Migrate with an optional ceiling, which exists for one test rather than for callers.
//
// The "goose creates nothing in public" fence (migrate_test.go) is a property of the migrations
// written with *unqualified* DDL -- 00001 and 00002, which rely on the pool's search_path to land
// in the owned schema. 00003 is the deliberate exception: it qualifies every identifier as
// `public."Name"` because it is the schema takeover from Prisma, so it lands in public *by
// design*. Asserting the fence against the whole set would either fail on 00003 or need an
// allow-list of its 23 tables and their indexes, which would then have to be maintained in step
// with the migration and would be green when both drifted together. Applying up to 00002 and
// checking public is untouched keeps the original property exactly, with nothing to maintain.
func (d *DB) migrate(ctx context.Context, upTo int64) error {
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

	goose.SetBaseFS(migrations.FS)
	if err := goose.SetDialect("postgres"); err != nil {
		return fmt.Errorf("goose dialect: %w", err)
	}
	// Unqualified, and correct *because* the pool's search_path is the owned schema alone
	// (see open). Qualifying it as `<schema>.goose_db_version` also works, but then the
	// version table's location and the migrations' location would be decided by two
	// different mechanisms, and only one of them would be tested by the "nothing in public"
	// assertion.
	goose.SetTableName(GooseTableName)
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

// MigrationVersion reports the applied version, for the startup log line.
func (d *DB) MigrationVersion(ctx context.Context) (int64, error) {
	// Same global state, same mutex. See Migrate.
	gooseMu.Lock()
	defer gooseMu.Unlock()

	goose.SetBaseFS(migrations.FS)
	if err := goose.SetDialect("postgres"); err != nil {
		return 0, fmt.Errorf("goose dialect: %w", err)
	}
	goose.SetTableName(GooseTableName)
	version, err := goose.GetDBVersionContext(ctx, d.Writer)
	if err != nil {
		return 0, redactError(err, "")
	}
	return version, nil
}
