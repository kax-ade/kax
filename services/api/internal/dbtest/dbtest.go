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
// it needs, rather than failing -- and the pure-logic tests (the lifecycle decision tables, the
// role lattice) do not come through here at all, so they run everywhere.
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

// EnvRequireDatabase makes RequireDSNWhereRequired fail instead of skip. The database-backed CI
// job sets it, which is where "these tests ran" has to be a guarantee rather than a hope.
const EnvRequireDatabase = "CADRE_REQUIRE_DATABASE"

// RequireDSNWhereRequired is RequireDSN for tests whose SQL was written in the same change, where
// a skip would read exactly like a test that was never written: with EnvRequireDatabase set it
// *fails* when DATABASE_URL is missing, and otherwise it skips like RequireDSN. The skip keeps the
// package rule above -- `go test ./...` passes on a machine with no Postgres -- and the failure is
// what stops the job that is meant to have one from reporting `ok` without it.
func RequireDSNWhereRequired(t *testing.T) string {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv(EnvDatabaseURL))
	if dsn == "" && strings.TrimSpace(os.Getenv(EnvRequireDatabase)) != "" {
		t.Fatalf("%s is set, so these tests must not skip, but %s", EnvRequireDatabase, SkipMessage)
	}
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
// **Empty**, deliberately: the callers that want a schema ask for one, either through the
// Create*Tables helpers (migrate.go) or by calling `db.Migrate` themselves. The migration tests
// in internal/db depend on the emptiness -- they measure what the migrations add to `public`,
// which needs a before as well as an after.
func FreshDatabase(t *testing.T, name string) string {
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
	if _, err := admin.ExecContext(ctx, `CREATE DATABASE `+quoteIdent(dbName)); err != nil {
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
	parsed, err := url.Parse(dsn)
	if err != nil {
		t.Fatalf("%s is not a URL (value not shown): %v", EnvDatabaseURL, err)
	}
	parsed.Path = "/" + dbName
	return parsed.String()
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
