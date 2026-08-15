package db

import (
	"context"
	"database/sql"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/dbtest"
)

/*
The SELECT-only role is the capability boundary; these tests are what make that claim checkable.

`DB.Reader` already refuses writes two ways -- a repository with no write path, and
`default_transaction_read_only=on` -- and the doc on that field is explicit that neither is a
capability boundary: the first is protected by code review, the second is session state that the
session itself can turn off. deploy/sql/cadre-api-reader-role.sql is the boundary, and the tests
below connect *as the role* to prove it, rather than asserting on the file's text.

The distinction the assertions turn on is the SQLSTATE:

	25006  read_only_sql_transaction   -- the session GUC refused it (reversible)
	42501  insufficient_privilege      -- the *role* refused it (not reversible from inside)

A test that only checked "the write failed" would pass with the role doing nothing at all, since
the GUC would have caught it. So the writes below are attempted on a plain read-write connection
as the role, with no GUC in play, and 42501 is asserted by code.
*/

// readerRoleSQLPath is the operator script under test. Read from disk rather than embedded so
// there is exactly one copy: an embedded duplicate could pass these tests while the file an
// operator actually applies had drifted.
const readerRoleSQLPath = "../../../../deploy/sql/cadre-api-reader-role.sql"

// canonicalRoleName is the name the committed script grants to. The tests rewrite it to a
// unique per-run name before applying, because a role is a **cluster-global** object: a test
// that created and dropped `cadre_api_reader` would destroy the real one on a developer machine
// whose Postgres also hosts a configured deployment.
const canonicalRoleName = "cadre_api_reader"

// readerRoleFixture is a database with both `public` fixtures, the `api` schema migrated, and
// the role script applied under a unique name.
type readerRoleFixture struct {
	adminDSN string
	// readerDSN connects as a LOGIN role that is a member of the SELECT-only group role.
	readerDSN string
	roleName  string
	loginName string
	ctx       context.Context
}

// applyReaderRole builds that fixture, or skips when the Postgres user cannot create roles.
func applyReaderRole(t *testing.T, name string) *readerRoleFixture {
	t.Helper()

	script, err := os.ReadFile(filepath.Clean(readerRoleSQLPath))
	if err != nil {
		t.Fatalf("read %s: %v", readerRoleSQLPath, err)
	}
	if !strings.Contains(string(script), canonicalRoleName) {
		t.Fatalf("%s no longer mentions %q, so the rename below would silently do nothing and "+
			"these tests would be exercising a role the script never created",
			readerRoleSQLPath, canonicalRoleName)
	}

	// Unique names, so concurrent packages and a real deployment on the same cluster cannot
	// collide. Postgres identifiers cap at 63 bytes.
	suffix := fmt.Sprintf("%s_%d", sanitiseRoleName(name), time.Now().UnixNano()%1_000_000)
	roleName := "cadre_api_test_role_" + suffix
	loginName := "cadre_api_test_login_" + suffix
	const loginPassword = "throwaway-test-password"

	adminDSN := dbtest.RequireDSN(t)

	// Registered *before* FreshDatabase, and that ordering is load-bearing: t.Cleanup runs
	// LIFO, so the database is dropped first and the roles second. The other order fails --
	// Postgres refuses to drop a role while privileges reference it, and those privileges live
	// in the test database.
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		admin, err := sql.Open("pgx", adminDSN)
		if err != nil {
			t.Logf("leaked roles %s/%s: %v", roleName, loginName, err)
			return
		}
		defer func() { _ = admin.Close() }()
		for _, role := range []string{loginName, roleName} {
			if _, err := admin.ExecContext(cleanupCtx, `DROP ROLE IF EXISTS "`+role+`"`); err != nil {
				t.Logf("leaked role %s: %v", role, err)
			}
		}
	})

	dsn := dbtest.FreshDatabase(t, name)
	dbtest.CreateIdentityTables(t, dsn)
	dbtest.CreateRecoveryTables(t, dsn)
	// `Machine` lives here: `POST /auth/verify` resolves a public key that is not a device's
	// against it, so the reader role grants SELECT on it and this fixture has to have it.
	dbtest.CreateRelayTables(t, dsn)

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)

	// The `api` schema and its tables have to exist before the script grants on
	// `api.authorization_epoch`.
	database, err := Open(ctx, Config{URL: dsn, Schema: "api"})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	// Closed now rather than at cleanup: the fixture's remaining work is all on fresh
	// connections, and leaving a pool open would make the database drop fall back to FORCE.
	_ = database.Close()

	owner, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("open the owner connection: %v", err)
	}
	defer func() { _ = owner.Close() }()

	renamed := strings.ReplaceAll(string(script), canonicalRoleName, roleName)
	if _, err := owner.ExecContext(ctx, renamed); err != nil {
		if strings.Contains(err.Error(), "permission denied to create role") {
			t.Skipf("this Postgres user cannot CREATE ROLE, so the role boundary cannot be "+
				"exercised here: %v", err)
		}
		t.Fatalf("apply %s: %v", readerRoleSQLPath, err)
	}

	// The login role. Deliberately created here and not by the script: the script is committed,
	// and a committed file must not contain a password.
	if _, err := owner.ExecContext(ctx,
		`CREATE ROLE "`+loginName+`" LOGIN PASSWORD '`+loginPassword+`'`); err != nil {
		t.Fatalf("create the login role: %v", err)
	}
	if _, err := owner.ExecContext(ctx, `GRANT "`+roleName+`" TO "`+loginName+`"`); err != nil {
		t.Fatalf("grant membership: %v", err)
	}
	// CONNECT on the database itself; the script grants schema and table privileges only.
	current, err := currentDatabase(ctx, owner)
	if err != nil {
		t.Fatalf("current database: %v", err)
	}
	if _, err := owner.ExecContext(ctx,
		`GRANT CONNECT ON DATABASE "`+current+`" TO "`+loginName+`"`); err != nil {
		t.Fatalf("grant connect: %v", err)
	}

	return &readerRoleFixture{
		adminDSN:  dsn,
		readerDSN: withCredentials(t, dsn, loginName, loginPassword),
		roleName:  roleName,
		loginName: loginName,
		ctx:       ctx,
	}
}

// connect opens a connection as the SELECT-only login role.
//
// Note what it does *not* set: no `default_transaction_read_only`. That is the point -- every
// refusal below has to come from the role, because there is no session setting in play to take
// the credit.
func (f *readerRoleFixture) connect(t *testing.T) *sql.DB {
	t.Helper()
	conn, err := sql.Open("pgx", f.readerDSN)
	if err != nil {
		t.Fatalf("open as the reader role: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	if err := conn.PingContext(f.ctx); err != nil {
		t.Fatalf("connect as the reader role: %v", err)
	}
	return conn
}

// TestReaderRoleCanReadEveryTableTheServiceReads is the other half of the boundary: a role that
// refused everything would pass every rejection test below and break the service. Every table
// `cadre-api` reads is listed, so a grant dropped from the script fails here.
func TestReaderRoleCanReadEveryTableTheServiceReads(t *testing.T) {
	fixture := applyReaderRole(t, "reader_role_reads")
	conn := fixture.connect(t)

	for _, relation := range []string{
		`public."User"`,
		`public."Device"`,
		`public."RefreshToken"`,
		// `POST /auth/device/poll` resolves a device code through this table, on the *write*
		// pool -- whose SELECT comes from this role, because the writer file grants none in
		// `public`.
		`public."DeviceAuthRequest"`,
		`public."UserRecoveryWrap"`,
		`public."RecoveryShare"`,
		`public."OrgRecoveryShare"`,
		`public."Workspace"`,
		`public."WorkspaceMember"`,
		// §4.3's floor, read on the same pool on every authenticated request.
		`api.authorization_epoch`,
	} {
		t.Run(relation, func(t *testing.T) {
			var count int
			if err := conn.QueryRowContext(fixture.ctx,
				`SELECT count(*) FROM `+relation).Scan(&count); err != nil {
				t.Errorf("the reader role cannot read %s, so the service cannot serve: %v", relation, err)
			}
		})
	}
}

// TestReaderRoleRefusesEveryWrite is the headline. Each statement is one of the mutating
// recovery or identity operations the relay still owns, and each must be refused by the
// *privilege system* -- SQLSTATE 42501 -- rather than by the reversible session setting.
func TestReaderRoleRefusesEveryWrite(t *testing.T) {
	fixture := applyReaderRole(t, "reader_role_writes")
	conn := fixture.connect(t)

	// Proven, not assumed: this connection is read-write as far as the session is concerned, so
	// nothing below can be attributed to the GUC.
	var readOnly string
	if err := conn.QueryRowContext(fixture.ctx,
		`SHOW default_transaction_read_only`).Scan(&readOnly); err != nil {
		t.Fatalf("SHOW default_transaction_read_only: %v", err)
	}
	if readOnly != "off" {
		t.Fatalf("this connection has default_transaction_read_only=%q; the role's refusals "+
			"would be indistinguishable from the session setting's", readOnly)
	}

	for _, tc := range []struct{ name, statement string }{
		{"provision a recovery key",
			`UPDATE public."User" SET "recoveryPublicKey" = 'x', "recoveryCodeWrap" = 'y'`},
		{"insert a user",
			`INSERT INTO public."User" ("id", "displayName") VALUES ('x', 'X')`},
		{"delete a device", `DELETE FROM public."Device"`},
		{"upsert a device wrap",
			`INSERT INTO public."UserRecoveryWrap" ("userId","deviceId","boxed","nonce","senderPublicKey")
			 VALUES ('u','d','b','n','s')`},
		{"replace guardian shares", `DELETE FROM public."RecoveryShare"`},
		{"clear org recovery shares", `DELETE FROM public."OrgRecoveryShare"`},
		{"grant yourself a workspace role",
			`INSERT INTO public."WorkspaceMember" ("workspaceId","userId","role") VALUES ('w','u','owner')`},
		{"bump an authorization epoch",
			`UPDATE api.authorization_epoch SET epoch = 1`},
		{"truncate", `TRUNCATE public."RecoveryShare"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := conn.ExecContext(fixture.ctx, tc.statement)
			if err == nil {
				t.Fatalf("the reader role executed %q", tc.statement)
			}
			assertPrivilegeError(t, err)
		})
	}
}

// TestReaderRoleCannotEscalate is what makes this a capability boundary rather than a setting.
//
// The `default_transaction_read_only` layer is undone by one statement, which is exactly why
// the DB.Reader doc refuses to call it a boundary. A role cannot grant itself privileges it
// does not hold, and the statements below prove that on the running database rather than by
// citing the manual.
func TestReaderRoleCannotEscalate(t *testing.T) {
	fixture := applyReaderRole(t, "reader_role_escalate")
	conn := fixture.connect(t)

	// Turning the session read-write is *allowed* -- and buys nothing, which is the point.
	if _, err := conn.ExecContext(fixture.ctx, `SET default_transaction_read_only = off`); err != nil {
		t.Fatalf("SET: %v", err)
	}
	_, err := conn.ExecContext(fixture.ctx,
		`INSERT INTO public."User" ("id", "displayName") VALUES ('escalated', 'E')`)
	if err == nil {
		t.Fatal("a write succeeded after clearing the session read-only setting; the role is not " +
			"the boundary it is documented to be")
	}
	assertPrivilegeError(t, err)

	for _, tc := range []struct{ name, statement string }{
		{"take ownership", `ALTER TABLE public."User" OWNER TO "` + fixture.loginName + `"`},
		{"become superuser", `ALTER ROLE "` + fixture.loginName + `" SUPERUSER`},
		{"create its own table in public", `CREATE TABLE public.escalation ("id" TEXT)`},
		{"create a schema", `CREATE SCHEMA escalation`},
		{"read a table it was not granted", `SELECT * FROM api.writer_generation`},
		{"read the outbox", `SELECT * FROM api.lifecycle_event`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := conn.ExecContext(fixture.ctx, tc.statement); err == nil {
				t.Errorf("the reader role executed %q", tc.statement)
			}
		})
	}

	// `GRANT` is checked by its *effect*, not by its return.
	//
	// Found by this test failing: Postgres does not raise an error when the grantor holds no
	// grant option. It raises a `WARNING: no privileges were granted for "User"` and reports
	// success, which `database/sql` surfaces as a nil error -- so asserting "the statement
	// failed" reported an escalation that had not happened, and would equally have reported
	// success for one that had. The only sound assertion is whether the privilege exists
	// afterwards.
	t.Run("grant itself write access", func(t *testing.T) {
		if _, err := conn.ExecContext(fixture.ctx,
			`GRANT INSERT ON public."User" TO "`+fixture.loginName+`"`); err != nil {
			t.Logf("the GRANT was rejected outright: %v", err)
		}
		if _, err := conn.ExecContext(fixture.ctx,
			`INSERT INTO public."User" ("id", "displayName") VALUES ('granted', 'G')`); err == nil {
			t.Fatal("the reader role granted itself INSERT and used it")
		} else {
			assertPrivilegeError(t, err)
		}
		// And the catalog agrees: no privilege beyond SELECT survived the attempt.
		var writable int
		if err := conn.QueryRowContext(fixture.ctx,
			`SELECT count(*) FROM information_schema.table_privileges
			  WHERE grantee = $1 AND privilege_type <> 'SELECT'`, fixture.roleName).Scan(&writable); err != nil {
			t.Fatalf("read the privileges back: %v", err)
		}
		if writable != 0 {
			t.Errorf("the role holds %d non-SELECT privileges after the attempt", writable)
		}
	})
}

// TestReaderRoleCannotReadATableTheRelayAddsLater answers the question the script's header
// raises: `GRANT SELECT` is on an explicit list rather than `ALL TABLES`, so a table the relay
// adds after this file was written is unreadable until someone updates and re-runs it.
//
// This is the intended behaviour, and the test exists so it is a decision rather than a
// surprise: the alternative -- `ALL TABLES`, or ALTER DEFAULT PRIVILEGES -- silently extends
// read access to `KeyGrant`, `SessionArchive` and everything else the relay ever creates.
func TestReaderRoleCannotReadATableTheRelayAddsLater(t *testing.T) {
	fixture := applyReaderRole(t, "reader_role_new_table")

	owner, err := sql.Open("pgx", fixture.adminDSN)
	if err != nil {
		t.Fatalf("open the owner connection: %v", err)
	}
	defer func() { _ = owner.Close() }()
	if _, err := owner.ExecContext(fixture.ctx,
		`CREATE TABLE public."SomethingTheRelayAddedLater" ("id" TEXT PRIMARY KEY)`); err != nil {
		t.Fatalf("create the new relay table: %v", err)
	}

	conn := fixture.connect(t)
	var count int
	err = conn.QueryRowContext(fixture.ctx,
		`SELECT count(*) FROM public."SomethingTheRelayAddedLater"`).Scan(&count)
	if err == nil {
		t.Fatal("the reader role could read a table nobody granted it; the grant list is not the " +
			"complete statement of what cadre-api may read")
	}
	assertPrivilegeError(t, err)
}

// TestGrantsDoNotSurviveTheRelayRecreatingATable is the evidence behind the script's "why this
// is not a goose migration" argument.
//
// A table's privileges are stored on the table, so dropping and recreating it -- which is what
// `prisma migrate reset` does -- takes the grant with it. A goose migration would be recorded as
// already applied and would never restore it, leaving `cadre-api` permanently unable to read
// its own dependency until an operator intervened. A re-runnable script converges instead.
func TestGrantsDoNotSurviveTheRelayRecreatingATable(t *testing.T) {
	fixture := applyReaderRole(t, "reader_role_reset")

	reader := fixture.connect(t)
	var count int
	if err := reader.QueryRowContext(fixture.ctx,
		`SELECT count(*) FROM public."RecoveryShare"`).Scan(&count); err != nil {
		t.Fatalf("the reader cannot read RecoveryShare before the reset: %v", err)
	}

	owner, err := sql.Open("pgx", fixture.adminDSN)
	if err != nil {
		t.Fatalf("open the owner connection: %v", err)
	}
	defer func() { _ = owner.Close() }()
	// What a Prisma reset does to this table, in miniature.
	if _, err := owner.ExecContext(fixture.ctx,
		`DROP TABLE public."RecoveryShare"; CREATE TABLE public."RecoveryShare" ("id" TEXT PRIMARY KEY)`); err != nil {
		t.Fatalf("recreate the table: %v", err)
	}

	if err := reader.QueryRowContext(fixture.ctx,
		`SELECT count(*) FROM public."RecoveryShare"`).Scan(&count); err == nil {
		t.Fatal("the grant survived the table being recreated. If that is genuinely true on this " +
			"Postgres version, the argument in deploy/sql/cadre-api-reader-role.sql for not " +
			"shipping this as a one-shot goose migration needs revisiting")
	}
}

// TestReaderRoleScriptIsIdempotent: an operator has to be able to re-run it after every relay
// reset, so a second application must converge rather than fail on an existing role or
// duplicate a grant.
func TestReaderRoleScriptIsIdempotent(t *testing.T) {
	fixture := applyReaderRole(t, "reader_role_idempotent")

	script, err := os.ReadFile(filepath.Clean(readerRoleSQLPath))
	if err != nil {
		t.Fatalf("read the script: %v", err)
	}
	owner, err := sql.Open("pgx", fixture.adminDSN)
	if err != nil {
		t.Fatalf("open the owner connection: %v", err)
	}
	defer func() { _ = owner.Close() }()

	renamed := strings.ReplaceAll(string(script), canonicalRoleName, fixture.roleName)
	for pass := 2; pass <= 3; pass++ {
		if _, err := owner.ExecContext(fixture.ctx, renamed); err != nil {
			t.Fatalf("pass %d failed, so the script cannot be re-run after a relay reset: %v", pass, err)
		}
	}

	// And the role still holds exactly SELECT afterwards -- re-running must not accumulate.
	assertOnlySelectPrivileges(t, owner, fixture)
}

// TestReaderRoleScriptNormalisesAnAlreadyDangerousRole is the convergence claim, tested against
// the worst starting state rather than a clean one.
//
// Both halves came out of an independent review and both were reproduced before being fixed:
//
//   - `CREATE ROLE ... NOLOGIN` inside `IF NOT EXISTS` never runs for a role that already
//     exists, so a `cadre_api_reader` left SUPERUSER (a restored dump, a hurried incident, a
//     name collision) kept it -- bypassing every privilege check while `information_schema`
//     still showed a tidy list of SELECTs. Memberships in write-capable roles survived the same
//     way, and are equally additive.
//   - The revocation pass named `public` only, so a stray grant on an `api` table -- the outbox,
//     the writer generation -- survived every re-run.
//
// A third finding from the same review, that column-level grants survive a table-level
// `REVOKE ALL ... ON ALL TABLES IN SCHEMA`, was **not** reproduced: they are revoked with it.
// The `UPDATE (b)` grant below is here so that stays measured rather than assumed.
func TestReaderRoleScriptNormalisesAnAlreadyDangerousRole(t *testing.T) {
	fixture := applyReaderRole(t, "reader_role_converges")

	owner, err := sql.Open("pgx", fixture.adminDSN)
	if err != nil {
		t.Fatalf("open the owner connection: %v", err)
	}
	defer func() { _ = owner.Close() }()

	// A role that write-capable membership would elevate.
	//
	// The cleanup opens its **own** connection rather than reusing `owner`, and reports a
	// failure rather than swallowing it. Both were learned the hard way: the first version
	// closed `owner` with a `defer`, which runs when the test function returns and therefore
	// *before* `t.Cleanup` -- so every DROP ran on a closed pool, and `_, _ =` hid it. Six roles
	// leaked onto the development cluster, which is exactly the kind of global object a test has
	// no business leaving behind.
	writeRole := fixture.roleName + "_writer"
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		conn, err := sql.Open("pgx", fixture.adminDSN)
		if err != nil {
			t.Errorf("leaked role %s: %v", writeRole, err)
			return
		}
		defer func() { _ = conn.Close() }()
		if _, err := conn.ExecContext(cleanupCtx, `DROP ROLE IF EXISTS "`+writeRole+`"`); err != nil {
			t.Errorf("leaked role %s: %v", writeRole, err)
		}
	})
	if _, err := owner.ExecContext(fixture.ctx, `CREATE ROLE "`+writeRole+`" NOLOGIN`); err != nil {
		t.Fatalf("create the write-capable role: %v", err)
	}

	// Corrupt the role every way the findings describe.
	for _, statement := range []string{
		`ALTER ROLE "` + fixture.roleName + `" SUPERUSER CREATEDB CREATEROLE LOGIN`,
		`GRANT "` + writeRole + `" TO "` + fixture.roleName + `"`,
		`GRANT INSERT, UPDATE, DELETE ON public."User" TO "` + fixture.roleName + `"`,
		`GRANT UPDATE (name) ON public."Workspace" TO "` + fixture.roleName + `"`,
		`GRANT SELECT, INSERT ON api.lifecycle_event TO "` + fixture.roleName + `"`,
		`GRANT SELECT ON api.writer_generation TO "` + fixture.roleName + `"`,
	} {
		if _, err := owner.ExecContext(fixture.ctx, statement); err != nil {
			t.Fatalf("corrupt the role with %q: %v", statement, err)
		}
	}

	// Re-apply. This is the operator's "run it again after a reset".
	script, err := os.ReadFile(filepath.Clean(readerRoleSQLPath))
	if err != nil {
		t.Fatalf("read the script: %v", err)
	}
	if _, err := owner.ExecContext(fixture.ctx,
		strings.ReplaceAll(string(script), canonicalRoleName, fixture.roleName)); err != nil {
		t.Fatalf("re-apply the script: %v", err)
	}

	// The attributes are back to a reader's.
	var isSuper, canLogin, canCreateDB, canCreateRole bool
	if err := owner.QueryRowContext(fixture.ctx,
		`SELECT rolsuper, rolcanlogin, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = $1`,
		fixture.roleName).Scan(&isSuper, &canLogin, &canCreateDB, &canCreateRole); err != nil {
		t.Fatalf("read the role attributes: %v", err)
	}
	if isSuper || canLogin || canCreateDB || canCreateRole {
		t.Errorf("after re-applying, the role is still super=%v login=%v createdb=%v createrole=%v; "+
			"a superuser bypasses every grant in the script", isSuper, canLogin, canCreateDB, canCreateRole)
	}

	// No memberships: one write-capable parent would undo the whole file.
	var memberships int
	if err := owner.QueryRowContext(fixture.ctx,
		`SELECT count(*) FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
		  WHERE r.rolname = $1`, fixture.roleName).Scan(&memberships); err != nil {
		t.Fatalf("read the memberships: %v", err)
	}
	if memberships != 0 {
		t.Errorf("the role still belongs to %d role(s); privileges are additive across membership",
			memberships)
	}

	// No table privilege anywhere beyond the script's SELECTs -- including in `api`, which the
	// earlier revocation pass never reached.
	assertOnlySelectPrivileges(t, owner, fixture)
	var strays int
	if err := owner.QueryRowContext(fixture.ctx,
		`SELECT count(*) FROM information_schema.table_privileges
		  WHERE grantee = $1 AND table_schema = 'api' AND table_name <> 'authorization_epoch'`,
		fixture.roleName).Scan(&strays); err != nil {
		t.Fatalf("read the api privileges: %v", err)
	}
	if strays != 0 {
		t.Errorf("the role holds %d privilege(s) on api tables it must not read (the outbox, the "+
			"writer generation); the revocation pass does not cover the api schema", strays)
	}

	// And the column-level grant is gone -- the finding that did not reproduce, kept measured.
	var columns int
	if err := owner.QueryRowContext(fixture.ctx,
		`SELECT count(*) FROM information_schema.column_privileges
		  WHERE grantee = $1 AND privilege_type <> 'SELECT'`, fixture.roleName).Scan(&columns); err != nil {
		t.Fatalf("read the column privileges: %v", err)
	}
	if columns != 0 {
		t.Errorf("the role holds %d non-SELECT column privilege(s); a table-level REVOKE ALL was "+
			"assumed to remove these", columns)
	}
}

// TestReaderRoleHoldsOnlySelect reads the privileges back from the catalog, which is the
// assertion that does not depend on having thought of the right write statement to try.
func TestReaderRoleHoldsOnlySelect(t *testing.T) {
	fixture := applyReaderRole(t, "reader_role_only_select")
	owner, err := sql.Open("pgx", fixture.adminDSN)
	if err != nil {
		t.Fatalf("open the owner connection: %v", err)
	}
	defer func() { _ = owner.Close() }()
	assertOnlySelectPrivileges(t, owner, fixture)
}

func assertOnlySelectPrivileges(t *testing.T, owner *sql.DB, fixture *readerRoleFixture) {
	t.Helper()
	rows, err := owner.QueryContext(fixture.ctx,
		`SELECT table_schema, table_name, privilege_type
		   FROM information_schema.table_privileges
		  WHERE grantee = $1
		  ORDER BY table_schema, table_name, privilege_type`, fixture.roleName)
	if err != nil {
		t.Fatalf("read the granted privileges: %v", err)
	}
	defer func() { _ = rows.Close() }()

	granted := 0
	for rows.Next() {
		var schema, table, privilege string
		if err := rows.Scan(&schema, &table, &privilege); err != nil {
			t.Fatalf("scan: %v", err)
		}
		granted++
		if privilege != "SELECT" {
			t.Errorf("the role holds %s on %s.%q; the script grants SELECT and nothing else",
				privilege, schema, table)
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("read the granted privileges: %v", err)
	}
	// Nine relations, one privilege each. Pinned as a lower bound rather than an exact count so
	// adding a table to the script is not a failing test, while a script that granted nothing
	// still is.
	if granted < 9 {
		t.Errorf("the role holds %d table privileges; the script grants SELECT on nine relations", granted)
	}
}

// assertPrivilegeError insists the refusal came from the privilege system.
//
// The message rather than the typed error, because internal/db's redaction flattens pgconn
// errors on some paths -- but the SQLSTATE name is in the text either way, and distinguishing
// 42501 from 25006 is the entire point of these tests.
func assertPrivilegeError(t *testing.T, err error) {
	t.Helper()
	message := strings.ToLower(err.Error())
	switch {
	case strings.Contains(message, "permission denied"):
		return // SQLSTATE 42501
	case strings.Contains(message, "read-only"):
		t.Errorf("refused by the session setting rather than by the role (%v); that layer is "+
			"reversible from inside the session, so this test would pass with no role at all", err)
	default:
		t.Errorf("refused for an unexpected reason: %v", err)
	}
}

func currentDatabase(ctx context.Context, conn *sql.DB) (string, error) {
	var name string
	err := conn.QueryRowContext(ctx, `SELECT current_database()`).Scan(&name)
	return name, err
}

// withCredentials rewrites a DSN's userinfo, keeping every other parameter.
func withCredentials(t *testing.T, dsn, user, password string) string {
	t.Helper()
	parsed, err := url.Parse(dsn)
	if err != nil {
		t.Fatalf("the DSN is not a URL: %v", err)
	}
	parsed.User = url.UserPassword(user, password)
	return parsed.String()
}

// sanitiseRoleName keeps a test name usable inside an identifier.
func sanitiseRoleName(name string) string {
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
