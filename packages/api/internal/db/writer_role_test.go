package db

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/dbtest"
)

/*
The other half of the role boundary: `deploy/sql/cadre-api-writer-role.sql`.

`cadre-api-reader-role.sql` grants SELECT and nothing else, which is correct until the §10.1
cutover and useless the moment after it -- with only that file applied, a bump makes `cadre-api`
the writer of record and Postgres refuses every statement it issues (42501). The writer file is
what closes that, and it is committed SQL that nothing executes in CI, so the claims in its
comments are exactly the kind that rot.

Three of those claims are load-bearing and are asserted here rather than believed:

 1. **The permitted statements are permitted.** A role that refused everything would pass every
    rejection test and break the service after the cutover.
 2. **Nothing else is.** Every grant on a relay table is column-level, so a service that may
    stamp `Device."revokedAt"` cannot rewrite `Device."publicKey"`, one that may insert an
    account cannot later flip its `isAdmin`, and one that may revoke a refresh token cannot
    extend its `expiresAt`. Each of those is a route's whole write surface stated as an ACL.
 3. **The relay can lock the generation row and cannot bump it.** This is the surprising one and
    the reason the file is shaped the way it is: a row-locking clause requires UPDATE privilege,
    so `SELECT ... FOR SHARE` is impossible for a role holding only SELECT -- and granting UPDATE
    on the *table* would hand the relay the ability to hand itself the tables back. `UPDATE
    (updated_at)` is the narrowest grant that buys the lock and nothing else.

Roles are cluster-global, so every name here is rewritten to a unique per-run one before the
script is applied -- the same defence, and the same reason, as reader_role_test.go's.
*/

const writerRoleSQLPath = "../../../../deploy/sql/cadre-api-writer-role.sql"

// The names the committed script uses. Rewritten before the script is applied; a rename that
// silently matched nothing would leave these tests exercising a role the script never created,
// which is why each is checked for presence first.
const (
	canonicalWriterRoleName = "cadre_api_writer"
	// The placeholder relay login role the file ships with, in its one editable line.
	canonicalRelayRoleName = "SET LOCAL cadre.relay_role = 'cadre';"
)

type writerRoleFixture struct {
	// writerDSN connects as a login role in both the reader and the writer group roles, which is
	// what `cadre-api` runs as after the cutover: its two pools share one credential.
	writerDSN string
	// relayDSN connects as the relay's own login role, holding only what the script grants it.
	relayDSN string
	ctx      context.Context
}

func applyWriterRole(t *testing.T, name string) *writerRoleFixture {
	t.Helper()

	readerScript, err := os.ReadFile(filepath.Clean(readerRoleSQLPath))
	if err != nil {
		t.Fatalf("read %s: %v", readerRoleSQLPath, err)
	}
	writerScript, err := os.ReadFile(filepath.Clean(writerRoleSQLPath))
	if err != nil {
		t.Fatalf("read %s: %v", writerRoleSQLPath, err)
	}
	for path, pair := range map[string][2]string{
		readerRoleSQLPath: {string(readerScript), canonicalRoleName},
		writerRoleSQLPath: {string(writerScript), canonicalWriterRoleName},
	} {
		if !strings.Contains(pair[0], pair[1]) {
			t.Fatalf("%s no longer contains %q, so the rewrite below would do nothing and these "+
				"tests would exercise roles the scripts never created", path, pair[1])
		}
	}
	if !strings.Contains(string(writerScript), canonicalRelayRoleName) {
		t.Fatalf("%s no longer contains the editable line %q, so the relay half of these tests "+
			"would be granted against whatever role the file now names",
			writerRoleSQLPath, canonicalRelayRoleName)
	}

	suffix := fmt.Sprintf("%s_%d", sanitiseRoleName(name), time.Now().UnixNano()%1_000_000)
	readerRole := "cadre_api_test_reader_" + suffix
	writerRole := "cadre_api_test_writer_" + suffix
	apiLogin := "cadre_api_test_svc_" + suffix
	relayLogin := "cadre_relay_test_svc_" + suffix
	const loginPassword = "throwaway-test-password"

	adminDSN := dbtest.RequireDSN(t)

	// Before FreshDatabase, so cleanup runs in the order Postgres requires: the database is
	// dropped first (LIFO) and the roles second, because a role cannot be dropped while
	// privileges in a live database still reference it.
	t.Cleanup(func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		admin, err := sql.Open("pgx", adminDSN)
		if err != nil {
			t.Logf("leaked roles for %s: %v", suffix, err)
			return
		}
		defer func() { _ = admin.Close() }()
		for _, role := range []string{apiLogin, relayLogin, writerRole, readerRole} {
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

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	t.Cleanup(cancel)

	// The `api` schema and `writer_generation` have to exist before either script grants on them.
	database, err := Open(ctx, Config{URL: dsn, Schema: "api"})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	_ = database.Close()

	owner, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("open the owner connection: %v", err)
	}
	defer func() { _ = owner.Close() }()

	// The relay's login role must exist before the writer script runs: the script refuses a role
	// name that names nothing, deliberately, so that a typo cannot silently grant nothing.
	for _, role := range []string{apiLogin, relayLogin} {
		if _, err := owner.ExecContext(ctx,
			`CREATE ROLE "`+role+`" LOGIN PASSWORD '`+loginPassword+`'`); err != nil {
			if strings.Contains(err.Error(), "permission denied to create role") {
				t.Skipf("this Postgres user cannot CREATE ROLE, so the role boundary cannot be "+
					"exercised here: %v", err)
			}
			t.Fatalf("create %s: %v", role, err)
		}
	}

	apply := func(path, script string) {
		if _, err := owner.ExecContext(ctx, script); err != nil {
			if strings.Contains(err.Error(), "permission denied to create role") {
				t.Skipf("this Postgres user cannot CREATE ROLE: %v", err)
			}
			t.Fatalf("apply %s: %v", path, err)
		}
	}
	apply(readerRoleSQLPath, strings.ReplaceAll(string(readerScript), canonicalRoleName, readerRole))
	apply(writerRoleSQLPath, strings.NewReplacer(
		canonicalWriterRoleName, writerRole,
		canonicalRelayRoleName, `SET LOCAL cadre.relay_role = '`+relayLogin+`';`,
	).Replace(string(writerScript)))

	// `cadre-api` runs as one credential holding both group roles -- db.Open builds Reader and
	// Writer from a single DSN, so the boundary is the union and has to be tested as the union.
	for _, group := range []string{readerRole, writerRole} {
		if _, err := owner.ExecContext(ctx, `GRANT "`+group+`" TO "`+apiLogin+`"`); err != nil {
			t.Fatalf("grant %s: %v", group, err)
		}
	}
	current, err := currentDatabase(ctx, owner)
	if err != nil {
		t.Fatalf("current database: %v", err)
	}
	for _, role := range []string{apiLogin, relayLogin} {
		if _, err := owner.ExecContext(ctx,
			`GRANT CONNECT ON DATABASE "`+current+`" TO "`+role+`"`); err != nil {
			t.Fatalf("grant connect to %s: %v", role, err)
		}
	}

	return &writerRoleFixture{
		writerDSN: withCredentials(t, dsn, apiLogin, loginPassword),
		relayDSN:  withCredentials(t, dsn, relayLogin, loginPassword),
		ctx:       ctx,
	}
}

func (f *writerRoleFixture) open(t *testing.T, dsn string) *sql.DB {
	t.Helper()
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	if err := conn.PingContext(f.ctx); err != nil {
		t.Fatalf("connect: %v", err)
	}
	return conn
}

// insufficientPrivilege is SQLSTATE 42501, the only refusal these tests accept. A statement that
// failed for any other reason -- a missing table, a constraint -- would otherwise read as
// "correctly forbidden" and hide a grant that is wide open.
func insufficientPrivilege(t *testing.T, conn *sql.DB, ctx context.Context, statement, why string) {
	t.Helper()
	_, err := conn.ExecContext(ctx, statement)
	if err == nil {
		t.Errorf("%s\n  statement: %s\n  It succeeded. %s", "the role may do something the script does not grant", statement, why)
		return
	}
	if !strings.Contains(err.Error(), "SQLSTATE 42501") && !strings.Contains(err.Error(), "permission denied") {
		t.Errorf("statement %q failed for the wrong reason: %v\n  Only 42501 proves the privilege "+
			"boundary refused it; anything else means this case is not testing what it names.",
			statement, err)
	}
}

// Every statement `internal/recovery`'s write path issues, on a credential holding both group
// roles. A grant dropped from the script fails here rather than at an operator's cutover.
func TestTheWriterRolePermitsEveryWriteTheRecoveryPathIssues(t *testing.T) {
	fixture := applyWriterRole(t, "writer_role_permits")
	conn := fixture.open(t, fixture.writerDSN)
	ctx := fixture.ctx

	// Every statement is written so it matches no rows: what is under test is the *privilege*,
	// and a statement that also had to find a fixture would fail for two possible reasons.
	for _, statement := range []string{
		`UPDATE public."User" SET "recoveryPublicKey" = 'k', "recoveryCodeWrap" = 'w' WHERE "id" = 'nobody'`,
		`INSERT INTO public."UserRecoveryWrap" ("userId","deviceId","boxed","nonce","senderPublicKey")
		 SELECT 'u','d','b','n','s' WHERE false`,
		`DELETE FROM public."RecoveryShare" WHERE "userId" = 'nobody'`,
		`INSERT INTO public."RecoveryShare" ("id","userId","guardianDeviceId","threshold","totalShares","sealedShare","nonce","senderPublicKey")
		 SELECT 'i','u','g',2,2,'s','n','k' WHERE false`,
		`UPDATE public."Workspace" SET "recoveryMode" = 'none', "orgRecoveryPublicKey" = NULL WHERE "id" = 'nobody'`,
		`DELETE FROM public."OrgRecoveryShare" WHERE "workspaceId" = 'nobody'`,
		`INSERT INTO public."OrgRecoveryShare" ("id","workspaceId","adminDeviceId","threshold","totalShares","sealedShare","nonce","senderPublicKey")
		 SELECT 'i','w','a',2,2,'s','n','k' WHERE false`,
	} {
		if _, err := conn.ExecContext(ctx, statement); err != nil {
			t.Errorf("the writer role cannot issue a statement the recovery write path issues:\n"+
				"  %s\n  %v\n  Add the grant to deploy/sql/cadre-api-writer-role.sql.", statement, err)
		}
	}

	// The row lock `Session.HasRecoveryKey` takes, which is the whole reason `User` is granted
	// UPDATE at all rather than nothing.
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("begin: %v", err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `SELECT "id" FROM public."User" WHERE "id" = 'nobody' FOR UPDATE`); err != nil {
		t.Errorf("the writer role cannot take the row lock Session.HasRecoveryKey needs: %v\n"+
			"  A locking clause requires UPDATE on at least one column of the table.", err)
	}
}

// Every statement `internal/accounts`'s write path issues -- the account half of the identity
// group, which moved in a later slice than the recovery half.
//
// Separate from the recovery test above rather than folded into it, because the two are granted
// by different paragraphs of the script for different routes: a failure here names the account
// routes and a failure there names the recovery ones.
func TestTheWriterRolePermitsEveryWriteTheAccountPathIssues(t *testing.T) {
	fixture := applyWriterRole(t, "writer_role_accounts")
	conn := fixture.open(t, fixture.writerDSN)
	ctx := fixture.ctx

	// `WHERE false` on the INSERTs so the privilege is what is under test and no fixture row is
	// needed; the UPDATEs match nothing for the same reason.
	for _, statement := range []string{
		// accounts.Session.CreateUser -- POST /auth/register.
		`INSERT INTO public."User" ("id","email","passwordHash","displayName","isAdmin","emailVerifiedAt")
		 SELECT 'i','e','h','d',false,NULL WHERE false`,
		// accounts.Session.CreateDevice -- POST /auth/devices. RETURNING exercises the reader
		// role's SELECT in the same statement, which is how the two group roles are used.
		`INSERT INTO public."Device" ("id","userId","publicKey","kind","name")
		 SELECT 'i','u','p','desktop','n' WHERE false
		 RETURNING "id","userId","publicKey","kind","name","createdAt","lastSeenAt","revokedAt"`,
		// accounts.Session.RevokeDevice -- DELETE /auth/devices/:id.
		`UPDATE public."Device" SET "revokedAt" = now() WHERE "id" = 'nobody'`,
		// accounts.Session.CreateRefreshToken -- POST /auth/login and /auth/refresh.
		`INSERT INTO public."RefreshToken" ("tokenHash","userId","deviceId","expiresAt")
		 SELECT 'h','u',NULL,now() WHERE false`,
		// accounts.Session.RevokeRefreshTokenOnce -- POST /auth/refresh and /auth/logout.
		`UPDATE public."RefreshToken" SET "revokedAt" = now()
		  WHERE "tokenHash" = 'nobody' AND "revokedAt" IS NULL`,
		// accounts.Session.ConsumeDeviceAuthRequest -- POST /auth/device/poll. The one write
		// this service makes to a table the relay goes on writing after the bump.
		`UPDATE public."DeviceAuthRequest" SET "status" = 'consumed'
		  WHERE "id" = 'nobody' AND "status" = 'approved' AND "expiresAt" > now()`,
		// accounts.Session.BootstrapAdmin -- CADRE_BOOTSTRAP_ADMIN_PUBKEY, on the boot path.
		//
		// The interesting one is `isAdmin = true`: this is the *only* statement in the service
		// that sets it, and `TestTheWriterRoleCannotWriteAnythingElse` asserts the matching
		// UPDATE is refused. Insert-only admin creation is exactly the shape wanted -- an
		// account can be born an admin on an empty database, and no route can promote one
		// afterwards.
		`INSERT INTO public."User" ("id","displayName","isAdmin") SELECT 'i','admin',true WHERE false`,
		`INSERT INTO public."Device" ("id","userId","publicKey","kind","name")
		 SELECT 'i','u','p','desktop','legacy' WHERE false`,
		// ... and the count that decides whether it writes at all, which comes from the *reader*
		// group role: the writer file grants no SELECT on `public`.
		`SELECT count(*) FROM public."User"`,
		// accounts.Session.CreateEmailVerification -- POST /auth/register in a verifying
		// deployment.
		`INSERT INTO public."EmailVerification" ("tokenHash","userId","expiresAt")
		 SELECT 'h','u',now() WHERE false`,
		// accounts.Session.ConsumeEmailVerification -- GET /auth/verify?token=. The whole
		// statement, because its WHERE and its RETURNING both need SELECT (from the reader role)
		// while the SET needs the single-column UPDATE granted in the writer file. A version of
		// this test that only exercised the SET would pass with the read privileges missing.
		`UPDATE public."EmailVerification" SET "consumedAt" = now()
		  WHERE "tokenHash" = 'nobody' AND "consumedAt" IS NULL AND "expiresAt" > now()
		 RETURNING "userId"`,
		// accounts.Session.SetUserEmailVerified -- the stamp that lets the account log in.
		`UPDATE public."User" SET "emailVerifiedAt" = now() WHERE "id" = 'nobody'`,
	} {
		if _, err := conn.ExecContext(ctx, statement); err != nil {
			t.Errorf("the writer role cannot issue a statement the account write path issues:\n"+
				"  %s\n  %v\n  Add the grant to deploy/sql/cadre-api-writer-role.sql.", statement, err)
		}
	}

	// The two row locks the account routes take. Each needs UPDATE on at least one column of its
	// table, which is what the `revokedAt` grants buy beyond the revocation itself -- and without
	// them rotation is not single-use and device enrolment races the unique index.
	for _, locking := range []string{
		`SELECT "id" FROM public."Device" WHERE "id" = 'nobody' FOR UPDATE`,
		`SELECT "userId" FROM public."RefreshToken" WHERE "tokenHash" = 'nobody' FOR UPDATE`,
		// The poll's lock, which is what makes read-decide-consume one atomic decision. It is
		// bought by the single-column `status` grant, and without it two simultaneous polls of
		// one device code could both read `approved`.
		`SELECT "id" FROM public."DeviceAuthRequest" WHERE "deviceCodeHash" = 'nobody' FOR UPDATE`,
	} {
		tx, err := conn.BeginTx(ctx, nil)
		if err != nil {
			t.Fatalf("begin: %v", err)
		}
		if _, err := tx.ExecContext(ctx, locking); err != nil {
			t.Errorf("the writer role cannot take a row lock the account path needs:\n  %s\n  %v",
				locking, err)
		}
		_ = tx.Rollback()
	}
}

// The other direction, and the one a grant of `INSERT, UPDATE, DELETE ON ALL TABLES` would fail.
func TestTheWriterRoleCannotWriteAnythingElse(t *testing.T) {
	fixture := applyWriterRole(t, "writer_role_refuses")
	conn := fixture.open(t, fixture.writerDSN)
	ctx := fixture.ctx

	for statement, why := range map[string]string{
		// Column-level grants on `User`: the recovery blobs and nothing else. A table-level
		// UPDATE here would be an account-takeover surface.
		`UPDATE public."User" SET "email" = 'attacker@example.com'`: "email is not part of the recovery write path",
		`UPDATE public."User" SET "passwordHash" = 'x'`:             "a password is not recovery material",
		`UPDATE public."User" SET "isAdmin" = true`:                 "privilege escalation through a recovery route",
		// The confirmation route may stamp `emailVerifiedAt` and may not touch the address it is
		// confirming. Without the column-level split, a verification link would be an
		// account-takeover primitive: confirm a token, rewrite the account's email, own it.
		`UPDATE public."User" SET "email" = 'attacker@example.com' WHERE "emailVerifiedAt" IS NULL`: "confirming an address is not permission to change one",
		// `EmailVerification`'s grants are column-level for the same reason. Extending a token's
		// life or pointing it at another account are the two writes that would turn a spent link
		// back into a live credential, or into somebody else's.
		`UPDATE public."EmailVerification" SET "expiresAt" = now() + interval '1 day'`: "consuming a token is not permission to extend one",
		`UPDATE public."EmailVerification" SET "userId" = 'somebody-else'`:             "a confirmation token is bound to the account it was issued for",
		`DELETE FROM public."EmailVerification"`:                                       "a spent token's row is retained, so a second click is answered from a row rather than an absence",
		// `POST /auth/register` creates accounts now, so the INSERT case is no longer "no
		// accounts" -- it is "not these columns". `recoveryPublicKey` is the one that matters:
		// an account inserted with recovery material already set is an account whose recovery
		// key was chosen by whoever created it.
		`INSERT INTO public."User" ("id","displayName","recoveryPublicKey") VALUES ('x','x','k')`: "registration does not set recovery material",
		`DELETE FROM public."User"`: "cadre-api deletes no accounts",
		// Same shape on `Workspace`.
		`UPDATE public."Workspace" SET "name" = 'renamed'`:       "renaming a workspace is not a recovery write",
		`UPDATE public."Workspace" SET "archiveEnabled" = false`: "archive settings are a different route on a different service",
		// The account grants are column-level too, and these are the columns whose absence is the
		// point: a route that may stamp `revokedAt` must not be able to rewrite the credential
		// the row exists to carry.
		`UPDATE public."Device" SET "publicKey" = 'attacker-key'`:     "revoking a device is not permission to rewrite its key",
		`UPDATE public."Device" SET "userId" = 'somebody-else'`:       "revoking a device is not permission to move it between accounts",
		`UPDATE public."Device" SET "name" = 'renamed'`:               "cadre-api serves no device-rename route",
		`DELETE FROM public."Device"`:                                 "a revoked device's row is retained, not removed",
		`UPDATE public."RefreshToken" SET "expiresAt" = now()`:        "rotation must not be able to extend a token's life",
		`UPDATE public."RefreshToken" SET "userId" = 'somebody-else'`: "rotation must not be able to move a token between accounts",
		`DELETE FROM public."RefreshToken"`:                           "revocation is a stamp, not a removal; the row is the replay evidence",
		// `DeviceAuthRequest` is the one table **both services write after the bump**, so the
		// column-level grant is not tidiness here -- it is the whole reason two writers on one
		// table is tolerable. `cadre-api` may move an approved request to `consumed` and may do
		// nothing else to it.
		`INSERT INTO public."DeviceAuthRequest" ("id","deviceCodeHash","userCode","status","deviceKind","expiresAt")
		 VALUES ('d','h','u','pending','cli',now())`: "cadre-api mints no device codes; /auth/device/start is the relay's",
		`UPDATE public."DeviceAuthRequest" SET "userId" = 'somebody'`:                  "approving a device code is the relay's route, and this would be approving one",
		`UPDATE public."DeviceAuthRequest" SET "expiresAt" = now() + interval '1 day'`: "consuming a grant is not permission to extend one",
		`UPDATE public."DeviceAuthRequest" SET "devicePublicKey" = 'attacker-key'`:     "the key a grant enrols is fixed when the grant is created",
		`DELETE FROM public."DeviceAuthRequest"`:                                       "a spent grant is stamped consumed, not removed; the row is what makes a second poll answer authorization_pending",
		// `Machine` is the newest table the *reader* role names -- `POST /auth/verify` resolves a
		// machine's public key through it -- and is the current best case for "a table this
		// service reads and must not write", since a grant widened to follow the reader file is
		// exactly how a read-only lookup becomes a machine-enrolment surface.
		`UPDATE public."Machine" SET "publicKey" = 'attacker-key'`:                                      "resolving a machine is not permission to re-key one",
		`INSERT INTO public."Machine" ("id","publicKey","name","ownerUserId") VALUES ('m','p','n','u')`: "cadre-api enrols no machines",
		// A table `cadre-api` genuinely reads -- `WorkspaceMember` is the whole of the org
		// routes' authorization gate -- and must still not write. This is the case a grant of
		// "INSERT, UPDATE, DELETE ON ALL TABLES" would open, since the reader file already has
		// to name this table.
		`UPDATE public."WorkspaceMember" SET "role" = 'owner'`: "reading a role is not permission to award one",
		`DELETE FROM public."WorkspaceMember"`:                 "reading a membership is not permission to end one",
	} {
		insufficientPrivilege(t, conn, ctx, statement, why)
	}
}

// The relay's half, and the measurement the file is built around.
func TestTheRelayCanLockTheGenerationRowAndCannotBumpIt(t *testing.T) {
	fixture := applyWriterRole(t, "writer_role_relay")
	conn := fixture.open(t, fixture.relayDSN)
	ctx := fixture.ctx

	// The assertion itself: a locking read, which needs UPDATE on at least one column. With
	// SELECT alone this fails 42501 -- which is why the script grants `UPDATE (updated_at)`.
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("begin: %v", err)
	}
	defer func() { _ = tx.Rollback() }()
	var generation int64
	var holder string
	if err := tx.QueryRowContext(ctx,
		`SELECT generation, holder FROM api.writer_generation WHERE table_group = 'identity' FOR SHARE`,
	).Scan(&generation, &holder); err != nil {
		t.Fatalf("the relay cannot take the share lock its assertion depends on: %v\n"+
			"  Without it every identity write fails closed from the moment cadre-api creates "+
			"its schema. See deploy/sql/cadre-api-writer-role.sql.", err)
	}
	if generation != 1 || holder != "cadre-relay" {
		t.Errorf("read generation %d held by %q, want 1 held by cadre-relay (migration 00001's seed)",
			generation, holder)
	}
	_ = tx.Rollback()

	// And the thing that grant must not buy. A relay that can raise its own generation, or hand
	// the group to itself after a cutover, is a fence with a handle on the inside.
	for statement, why := range map[string]string{
		`UPDATE api.writer_generation SET generation = 99`:        "the relay could fence cadre-api out",
		`UPDATE api.writer_generation SET holder = 'cadre-relay'`: "the relay could hand itself the tables back",
		`DELETE FROM api.writer_generation`:                       "an absent row must not be something a writer can arrange",
		`INSERT INTO api.writer_generation VALUES ('x', 1, 'x')`:  "table groups are not the relay's to create",
	} {
		insufficientPrivilege(t, conn, ctx, statement, why)
	}
}
