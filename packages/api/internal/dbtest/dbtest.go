// Package dbtest gives the database-backed tests a throwaway database and a clean skip when
// there is no Postgres to talk to.
//
// # Two rules, both about not damaging a real database
//
//  1. **Every test gets its own freshly created database, always.** No test writes to the one
//     named in DATABASE_URL. That variable is only ever used to reach the *server* and issue
//     `CREATE DATABASE`; the returned DSN points at a new database whose name carries a fixed
//     prefix. This matters concretely on the development machine, where DATABASE_URL commonly
//     points at the live `cadre` database the relay is using.
//  2. **Names are prefixed and dropped.** Every created database is named
//     `cadre_api_test_<something>`, so a leaked one is identifiable, and it is dropped in a
//     Cleanup even when the test fails.
//
// # Skipping
//
// With DATABASE_URL unset, `go test ./...` must still pass: a machine without Postgres should
// be able to run the unit suite. RequireDSN skips with a message naming the variable and what
// it needs, rather than failing -- and the pure-logic tests (writergen's decision table) do
// not come through here at all, so they run everywhere.
package dbtest

import (
	"context"
	"database/sql"
	"fmt"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib" // database/sql driver "pgx"
)

// EnvDatabaseURL is the variable the tests read. Same name the service uses, so a developer
// configures one thing.
const EnvDatabaseURL = "DATABASE_URL"

// DatabasePrefix is the fixed prefix of every database this package creates. A database
// without it is never created, connected to for DDL, or dropped by this package.
const DatabasePrefix = "cadre_api_test_"

// SkipMessage explains what to set, and is written out in full because a skipped test whose
// reason is "no DATABASE_URL" teaches nobody how to run it.
const SkipMessage = EnvDatabaseURL + " is not set, so the Postgres-backed tests are skipped. " +
	"Set it to a server where this user may CREATE DATABASE; the tests never write to the " +
	"database it names, only to freshly created " + DatabasePrefix + "* ones. e.g. " +
	`DATABASE_URL='postgresql://cadre:<pw>@127.0.0.1:15433/cadre' go test ./...`

// RequireDSN returns the configured DSN, or skips the test.
func RequireDSN(t *testing.T) string {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv(EnvDatabaseURL))
	if dsn == "" {
		t.Skip(SkipMessage)
	}
	return dsn
}

// FreshDatabase creates an empty database and returns a DSN pointing at it.
//
// The database is dropped when the test finishes. `name` is a short suffix identifying the
// test; it is sanitised and prefixed, so a caller cannot direct this at an existing database.
//
// **Empty, unless real-schema mode is on** (realschema.go): with CADRE_API_REAL_SCHEMA set the
// database is copied from a template at the relay's migration head, so every caller of this
// function tests against the relay's own schema instead of the transcribed DDL beside this file.
// The four Create*Tables helpers become no-ops in that mode, which is what lets the switch be one
// environment variable rather than a rewrite of eight packages' tests.
func FreshDatabase(t *testing.T, name string) string {
	t.Helper()
	template := ""
	if RealSchemaEnabled() {
		template = realSchemaTemplate(t)
	}
	return freshDatabaseFrom(t, name, template)
}

// freshDatabaseFrom is FreshDatabase with the source database named explicitly. An empty
// `template` means Postgres's default (`template1`), i.e. an empty database.
func freshDatabaseFrom(t *testing.T, name, template string) string {
	t.Helper()
	adminDSN := RequireDSN(t)

	dbName := DatabasePrefix + sanitise(name)
	if len(dbName) > 63 { // Postgres identifier limit
		dbName = dbName[:63]
	}

	admin, err := sql.Open("pgx", adminDSN)
	if err != nil {
		t.Fatalf("cannot open the admin connection (DSN not shown): %v", redact(err, adminDSN))
	}
	defer func() { _ = admin.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	// A leftover from a previous crashed run would otherwise fail the create. Safe because
	// the name is prefix-constrained above.
	if _, err := admin.ExecContext(ctx, `DROP DATABASE IF EXISTS `+quoteIdent(dbName)); err != nil {
		t.Fatalf("cannot drop the stale test database %s: %v", dbName, redact(err, adminDSN))
	}
	create := `CREATE DATABASE ` + quoteIdent(dbName)
	if template != "" {
		// A template copy, not a migration run: see realSchemaTemplate for why the migrations
		// are applied once per fingerprint rather than once per test database.
		create += ` TEMPLATE ` + quoteIdent(template)
	}
	if _, err := admin.ExecContext(ctx, create); err != nil {
		t.Fatalf("cannot create the test database %s (does this user have CREATEDB?): %v",
			dbName, redact(err, adminDSN))
	}

	t.Cleanup(func() {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cleanupCancel()
		cleanupAdmin, err := sql.Open("pgx", adminDSN)
		if err != nil {
			t.Logf("leaked test database %s: %v", dbName, redact(err, adminDSN))
			return
		}
		defer func() { _ = cleanupAdmin.Close() }()
		// WITH (FORCE) terminates any connection the test left open. Without it a pool that
		// was not closed keeps the database alive and the drop fails, leaking it.
		if _, err := cleanupAdmin.ExecContext(cleanupCtx,
			`DROP DATABASE IF EXISTS `+quoteIdent(dbName)+` WITH (FORCE)`); err != nil {
			t.Logf("leaked test database %s: %v", dbName, redact(err, adminDSN))
		}
	})

	return replaceDatabase(t, adminDSN, dbName)
}

// replaceDatabase rewrites a DSN's database path, keeping every other parameter.
func replaceDatabase(t *testing.T, dsn, dbName string) string {
	t.Helper()
	rewritten, err := replaceDatabaseInDSN(dsn, dbName)
	if err != nil {
		t.Fatalf("%v", err)
	}
	return rewritten
}

// replaceDatabaseInDSN is replaceDatabase without a *testing.T, for the template provisioning in
// realschema.go, which runs inside a sync.Once and has to report rather than fail.
func replaceDatabaseInDSN(dsn, dbName string) (string, error) {
	parsed, err := url.Parse(dsn)
	if err != nil {
		return "", fmt.Errorf("%s is not a URL (value not shown): %w", EnvDatabaseURL, err)
	}
	parsed.Path = "/" + dbName
	return parsed.String(), nil
}

// createFixtureTables applies one fixture's DDL, **unless the real schema is already there**.
//
// The single seam that makes real-schema mode a switch rather than a rewrite: with
// CADRE_API_REAL_SCHEMA set, FreshDatabase has already built the database from the relay's
// migrations, so the transcribed DDL would collide with tables that exist and are more
// authoritative than it is. Returning early is what leaves every calling test unchanged.
func createFixtureTables(t *testing.T, dsn, ddl, what string) {
	t.Helper()
	if RealSchemaEnabled() {
		return
	}
	execFixture(t, dsn, ddl, what)
}

// sanitise reduces a test name to characters safe in an identifier.
func sanitise(name string) string {
	var out strings.Builder
	for _, r := range strings.ToLower(name) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			out.WriteRune(r)
		default:
			out.WriteByte('_')
		}
	}
	return out.String()
}

// quoteIdent double-quotes an identifier. The names reaching it are already
// prefix-constrained and sanitised; this is the second layer.
func quoteIdent(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}

// redact keeps a test failure from printing the DSN into CI output.
func redact(err error, dsn string) error {
	if err == nil {
		return nil
	}
	return fmt.Errorf("%s", strings.ReplaceAll(err.Error(), dsn, "[dsn redacted]"))
}
