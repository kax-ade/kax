package dbtest

// Real-schema mode: build the test database from the relay's **own migrations** instead of
// from the transcribed DDL beside this file.
//
// # The gap this closes
//
// The four `*_fixture.go` files create 18 tables from hand-written `CREATE TABLE` statements.
// They were transcribed carefully and they are checked column by column against the real thing
// by TestFixtureSchemaMatchesTheRelayMigrations -- but a fixture is still Go's idea of the
// relay's schema, and the failure mode is silent in the worst possible direction: a column a
// Prisma migration added that a fixture lacks passes every Go test and raises 42703 in
// production. §10.1 puts a "verify equivalence against the actual database" step between the
// read-only deploy and the writer transfer for exactly this reason, and this file is what
// discharges it.
//
// Turning this on rebuilds every `cadre_api_test_*` database from
// `packages/relay/prisma/migrations` via `prisma migrate deploy`, and makes the four
// `Create*Tables` helpers no-ops -- the migrations have already created those tables, and
// better. Every database-backed suite in this module then runs against the relay's real schema
// without a single test being rewritten.
//
// # Why it cannot be the default
//
// It needs Node, pnpm, an installed Prisma and the relay's `node_modules`. `go test ./...` must
// pass on a machine with none of those, and must pass with no Postgres at all, so this is opt-in
// and names what to set when it skips.
//
// # The two safety properties, because this drives a migration tool
//
//  1. **Prisma is only ever pointed at a `cadre_api_test_*` database**, checked in
//     requireDisposable below before the process is started. `packages/relay/.env` points
//     `DATABASE_URL` at the live `cadre` database and the Prisma CLI reads that file, so
//     "the environment we pass wins" is a property worth a fence rather than a comment.
//     (It does win -- dotenv does not overwrite an already-set variable -- and
//     assertMigrated re-checks the outcome rather than trusting it.)
//  2. **`migrate deploy` and nothing else.** It is forward-only: it applies pending migrations
//     and can neither reset nor rewrite. It is also the one subcommand
//     `packages/relay/scripts/guarded-prisma.mjs` deliberately does not gate, and it is invoked
//     *through* that guard here so that a future change of subcommand meets the guard rather
//     than going around it.

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

// EnvRealSchema switches the fixtures out for the relay's migrations.
const EnvRealSchema = "CADRE_API_REAL_SCHEMA"

// RealSchemaSkipMessage names what to set, and what it costs, because a skipped test whose
// reason is "not enabled" teaches nobody how to run it.
const RealSchemaSkipMessage = EnvRealSchema + " is not set, so the fixture DDL is used instead of " +
	"the relay's own migrations. Set it to 1, with pnpm and the relay's node_modules present, to " +
	"build every test database with `prisma migrate deploy`: " +
	EnvRealSchema + "=1 DATABASE_URL='postgresql://cadre:<pw>@127.0.0.1:15433/cadre' go test ./..."

// migrateTimeout bounds one `prisma migrate deploy`. Generous: it is a Node process start plus
// the relay's 22 migrations, measured at ~2.5s on this machine, and a bound that fires on a slow
// CI runner would be a flake rather than a finding.
const migrateTimeout = 5 * time.Minute

// RealSchemaEnabled reports whether the relay's migrations replace the fixture DDL.
//
// Anything but unset, "0" and "false" enables it. Erring towards on: a developer who exports the
// variable at all means to use it, and a typo that silently ran the *fixtures* would report a
// clean equivalence run that never happened.
func RealSchemaEnabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(EnvRealSchema))) {
	case "", "0", "false":
		return false
	default:
		return true
	}
}

// RequireRealSchema skips a test that is only meaningful against the relay's own migrations.
func RequireRealSchema(t *testing.T) {
	t.Helper()
	if !RealSchemaEnabled() {
		t.Skip(RealSchemaSkipMessage)
	}
}

// realSchemaTemplate returns the name of a database at the relay's migration head, creating it
// once per test binary.
//
// # Why a template and not a migration run per test
//
// `FreshDatabase` is called 22 times across eight packages and more than that at runtime.
// `prisma migrate deploy` costs a Node process start plus the relay's 22 migrations -- ~2.5s --
// so running it per database turns an opt-in mode into one nobody switches on. `CREATE DATABASE ...
// TEMPLATE` is a file copy inside Postgres and costs a fraction of that.
//
// # Why the name carries a fingerprint of the migrations
//
// The template deliberately **survives the test run**: it is the cache, and rebuilding it on
// every `go test` would give back everything the template buys. That makes staleness the
// obvious risk -- an edited migration would leave a template describing the old schema, and the
// equivalence check would then compare fixtures against a schema nobody has any more. So the
// name is `cadre_api_test_schema_<12 hex of the migration set>`: change any migration and the
// next run builds a new template rather than trusting the old one.
//
// Old templates linger, prefixed and identifiable. Drop them with
// `DROP DATABASE "cadre_api_test_schema_<hex>"`, or list them with
// `\l cadre_api_test_schema_*`.
//
// # The rename, which is what makes concurrent packages safe
//
// `go test ./...` runs package binaries in parallel, so several of them reach this at once. A
// "create it, then migrate it" template would be visible to the others *half migrated*, and
// they would copy it. Instead each builder migrates a uniquely named staging database and then
// `ALTER DATABASE ... RENAME TO` the template name, which is atomic: the name either does not
// exist or names a fully migrated database. The loser of that race gets 42P04, drops its
// staging copy and uses the winner's.
func realSchemaTemplate(t *testing.T) string {
	t.Helper()
	adminDSN := RequireDSN(t)
	realSchemaOnce.Do(func() {
		realSchemaTemplateName, realSchemaTemplateErr = ensureRealSchemaTemplate(adminDSN)
	})
	if realSchemaTemplateErr != nil {
		t.Fatalf("cannot build the real-schema template database: %v", realSchemaTemplateErr)
	}
	return realSchemaTemplateName
}

var (
	realSchemaOnce         sync.Once
	realSchemaTemplateName string
	realSchemaTemplateErr  error
)

func ensureRealSchemaTemplate(adminDSN string) (string, error) {
	migrationsDir, err := relayMigrationsDir()
	if err != nil {
		return "", err
	}
	fingerprint, err := fingerprintMigrations(migrationsDir)
	if err != nil {
		return "", err
	}
	name := DatabasePrefix + "schema_" + fingerprint

	admin, err := sql.Open("pgx", adminDSN)
	if err != nil {
		return "", redact(err, adminDSN)
	}
	defer func() { _ = admin.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), migrateTimeout+time.Minute)
	defer cancel()

	exists, err := databaseExists(ctx, admin, name)
	if err != nil {
		return "", redact(err, adminDSN)
	}
	if exists {
		// Reused, but checked. The fingerprint says which migrations *should* be in it; nothing
		// says the database under that name was put there by this code, and a hand-made or
		// half-restored one would be copied into every test database in the run and quietly
		// verify equivalence against nothing. Raised in review. One query.
		reusedDSN, err := replaceDatabaseInDSN(adminDSN, name)
		if err != nil {
			return "", err
		}
		if err := assertMigrated(ctx, reusedDSN); err != nil {
			// Only advise dropping it when the database was *reached* and found wrong. A
			// connection failure here is a connection failure -- on Windows, most often
			// ephemeral-port exhaustion after a long run -- and telling an operator to drop the
			// template over one would destroy a good cache to fix a network hiccup.
			if errors.Is(err, errNotMigrated) {
				return "", fmt.Errorf("the cached template database %q is not the relay's schema: %w\n"+
					"Drop it and re-run: DROP DATABASE %q", name, err, name)
			}
			return "", fmt.Errorf("cannot check the cached template database %q: %w", name, err)
		}
		return name, nil
	}

	suffix := make([]byte, 4)
	if _, err := rand.Read(suffix); err != nil {
		return "", fmt.Errorf("cannot name a staging database: %w", err)
	}
	staging := name + "_staging_" + hex.EncodeToString(suffix)

	if _, err := admin.ExecContext(ctx, `CREATE DATABASE `+quoteIdent(staging)); err != nil {
		return "", redact(err, adminDSN)
	}
	stagingDSN, err := replaceDatabaseInDSN(adminDSN, staging)
	if err != nil {
		return "", err
	}
	dropStaging := func() {
		_, _ = admin.ExecContext(ctx, `DROP DATABASE IF EXISTS `+quoteIdent(staging)+` WITH (FORCE)`)
	}

	if err := prismaMigrateDeploy(ctx, stagingDSN); err != nil {
		dropStaging()
		return "", err
	}
	// Prisma reported success; check that it reported it about *this* database. The CLI reads
	// `packages/relay/.env`, and a version of it that preferred that file over the environment
	// would migrate the live `cadre` database and leave the staging one empty -- reported here
	// as a failure rather than discovered as an equivalence run against 0 tables.
	if err := assertMigrated(ctx, stagingDSN); err != nil {
		dropStaging()
		return "", err
	}

	if _, err := admin.ExecContext(ctx,
		`ALTER DATABASE `+quoteIdent(staging)+` RENAME TO `+quoteIdent(name)); err != nil {
		// Another package's binary published the template first. Its content is the same
		// migration set -- the fingerprint is in the name -- so drop ours and use theirs.
		exists, existsErr := databaseExists(ctx, admin, name)
		if existsErr == nil && exists {
			dropStaging()
			return name, nil
		}
		dropStaging()
		return "", redact(err, adminDSN)
	}
	return name, nil
}

// prismaMigrateDeploy runs the relay's migrations into one database.
//
// Through `pnpm --filter cadre-relay prisma`, which is the guarded wrapper
// (`scripts/guarded-prisma.mjs`) rather than the bare CLI. `migrate deploy` is not one of the
// subcommands that guard refuses, so today the two are the same call -- routing through it is
// what makes a future change to a destructive subcommand meet the guard instead of bypassing it.
func prismaMigrateDeploy(ctx context.Context, dsn string) error {
	if err := requireDisposable(dsn); err != nil {
		return err
	}
	root, err := repoRoot()
	if err != nil {
		return err
	}

	runCtx, cancel := context.WithTimeout(ctx, migrateTimeout)
	defer cancel()

	command := exec.CommandContext(runCtx, "pnpm", "--filter", "cadre-relay", "prisma", "migrate", "deploy")
	command.Dir = root
	command.Env = append(os.Environ(), "DATABASE_URL="+dsn)
	output, err := command.CombinedOutput()
	if err != nil {
		// The DSN is in the environment this command was given, and Prisma prints the host it
		// connected to on failure. Redacted for the reason internal/db states: a failing
		// migration is exactly when somebody pastes the error into a chat.
		return fmt.Errorf("`pnpm --filter cadre-relay prisma migrate deploy` failed: %w\n%s\n\n"+
			"Real-schema mode needs Node, pnpm and the relay's node_modules (`pnpm install`). "+
			"Unset %s to fall back to the transcribed fixture DDL.",
			redact(err, dsn), redact(fmt.Errorf("%s", output), dsn), EnvRealSchema)
	}
	return nil
}

// requireDisposable refuses to point a migration tool at anything but a database this package
// created.
//
// The whole of the safety argument for driving Prisma from a Go test. `DatabasePrefix` is the
// same fence `FreshDatabase` applies to `DROP DATABASE`, applied here to the one other thing in
// this package that can change a database it did not create.
func requireDisposable(dsn string) error {
	parsed, err := url.Parse(dsn)
	if err != nil {
		return fmt.Errorf("%s is not a URL (value not shown): %w", EnvDatabaseURL, err)
	}
	name := strings.TrimPrefix(parsed.Path, "/")
	if !strings.HasPrefix(name, DatabasePrefix) {
		return fmt.Errorf("refusing to run prisma against database %q: real-schema mode only ever "+
			"migrates databases named %s*, which this package creates and drops", name, DatabasePrefix)
	}
	return nil
}

// assertMigrated checks that the database really did receive the relay's schema.
func assertMigrated(ctx context.Context, dsn string) error {
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		return redact(err, dsn)
	}
	defer func() { _ = conn.Close() }()

	var tables int
	if err := conn.QueryRowContext(ctx,
		`SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		  WHERE n.nspname = 'public' AND c.relkind = 'r'`).Scan(&tables); err != nil {
		return redact(err, dsn)
	}
	// A migrated relay schema is 26 tables plus `_prisma_migrations`. The bound is loose on
	// purpose -- this is checking that the migrations landed *here* and not somewhere else, not
	// counting them.
	if tables < 10 {
		return fmt.Errorf("%w: the database has %d tables in public. Either prisma reported "+
			"success about a *different* database -- check that DATABASE_URL reaches this "+
			"package's database rather than packages/relay/.env's -- or this one was not built "+
			"by these migrations at all", errNotMigrated, tables)
	}
	return nil
}

// errNotMigrated distinguishes "reached it, and it is not the relay's schema" from "could not
// reach it". The two want opposite advice, and conflating them told an operator to drop a
// perfectly good template cache over a transient connection failure.
var errNotMigrated = errors.New("not the relay's migrated schema")

func databaseExists(ctx context.Context, admin *sql.DB, name string) (bool, error) {
	var one int
	err := admin.QueryRowContext(ctx, `SELECT 1 FROM pg_database WHERE datname = $1`, name).Scan(&one)
	if err == sql.ErrNoRows {
		return false, nil
	}
	return err == nil, err
}

// fingerprintMigrations hashes the relay's migration set: every file's path and its bytes.
//
// Paths as well as contents, so adding an empty migration or renaming one changes the
// fingerprint. Sorted, because directory order is not guaranteed and a fingerprint that depended
// on it would rebuild the template at random.
func fingerprintMigrations(dir string) (string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return "", fmt.Errorf("cannot read the relay's migrations at %s: %w", dir, err)
	}
	var paths []string
	for _, entry := range entries {
		if entry.IsDir() {
			paths = append(paths, filepath.Join(entry.Name(), "migration.sql"))
			continue
		}
		paths = append(paths, entry.Name())
	}
	sort.Strings(paths)

	digest := sha256.New()
	for _, path := range paths {
		contents, err := os.ReadFile(filepath.Join(dir, path))
		if err != nil {
			return "", fmt.Errorf("cannot read migration %s: %w", path, err)
		}
		// The separator keeps "ab"+"c" and "a"+"bc" apart. Slashes are normalised so a
		// fingerprint computed on Windows matches one computed on Linux.
		digest.Write([]byte(filepath.ToSlash(path)))
		digest.Write([]byte{0})
		digest.Write(contents)
		digest.Write([]byte{0})
	}
	return hex.EncodeToString(digest.Sum(nil))[:12], nil
}

// repoRoot locates the workspace root from this source file's compiled-in path.
//
// `runtime.Caller` rather than the test's working directory, because that directory is the
// package under test -- which is a different number of levels down for every caller of this
// package.
func repoRoot() (string, error) {
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		return "", fmt.Errorf("cannot locate the repository root: no caller information")
	}
	// .../packages/api/internal/dbtest/realschema.go -> .../
	root := filepath.Clean(filepath.Join(filepath.Dir(file), "..", "..", "..", ".."))
	if _, err := os.Stat(filepath.Join(root, "pnpm-workspace.yaml")); err != nil {
		return "", fmt.Errorf("cannot locate the repository root: %s has no pnpm-workspace.yaml: %w", root, err)
	}
	return root, nil
}

func relayMigrationsDir() (string, error) {
	root, err := repoRoot()
	if err != nil {
		return "", err
	}
	dir := filepath.Join(root, "packages", "relay", "prisma", "migrations")
	if _, err := os.Stat(dir); err != nil {
		return "", fmt.Errorf("cannot find the relay's migrations at %s: %w", dir, err)
	}
	return dir, nil
}
