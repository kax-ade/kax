package dbtest

import (
	"context"
	"database/sql"
	"testing"
	"time"
)

// CreateRecoveryTables brings the database to the migration head (migrate.go), which is where
// `public."UserRecoveryWrap"`, `"RecoveryShare"`, `"OrgRecoveryShare"`, `"Workspace"` and
// `"WorkspaceMember"` come from.
//
// Calling it after CreateIdentityTables is still the readable order and no longer load-bearing:
// one migration creates every table in dependency order, and a second call is a no-op.
func CreateRecoveryTables(t *testing.T, dsn string) {
	t.Helper()
	migrateToHead(t, dsn)
}

// SetUserRecoveryKey provisions a user's recovery key, the state
// `POST /auth/recovery/provision` leaves behind. Passing "" for either column stores NULL,
// which is the un-provisioned state the read path must distinguish.
func SetUserRecoveryKey(t *testing.T, dsn, userID, recoveryPublicKey, recoveryCodeWrap string) {
	t.Helper()
	execFixture(t, dsn,
		`UPDATE public."User" SET "recoveryPublicKey" = $2, "recoveryCodeWrap" = $3 WHERE "id" = $1`,
		"set the recovery key", userID, nullable(recoveryPublicKey), nullable(recoveryCodeWrap))
}

// SeedUserRootWrap inserts one row of `public."UserRootWrap"` directly.
//
// Deliberately *not* paired to `User."recoveryCodeWrap"`, unlike `Session.UpsertRootWrap`: the
// divergence between the table and the legacy column is exactly what the read-through's tie-break
// is about, and a fixture that kept them in step could not express it.
func SeedUserRootWrap(t *testing.T, dsn, userID, kind, wrap string) {
	t.Helper()
	execFixture(t, dsn,
		`INSERT INTO public."UserRootWrap" ("userId", kind, wrap) VALUES ($1, $2, $3)
		 ON CONFLICT ("userId", kind) DO UPDATE SET wrap = EXCLUDED.wrap`,
		"seed a root wrap", userID, kind, wrap)
}

// SeedUserRecoveryWrap inserts one device wrap.
func SeedUserRecoveryWrap(t *testing.T, dsn, userID, deviceID, boxed, nonce, senderPublicKey string) {
	t.Helper()
	execFixture(t, dsn,
		`INSERT INTO public."UserRecoveryWrap"
		   ("userId", "deviceId", "boxed", "nonce", "senderPublicKey") VALUES ($1, $2, $3, $4, $5)`,
		"seed a recovery wrap", userID, deviceID, boxed, nonce, senderPublicKey)
}

// SeedRecoveryShare inserts one guardian share.
//
// `createdAt` is a parameter rather than defaulted because the relay orders these by it, and a
// test that seeded three rows in one statement batch would otherwise be asserting on ties.
func SeedRecoveryShare(t *testing.T, dsn, id, userID, guardianDeviceID string,
	threshold, totalShares int, sealedShare, nonce, senderPublicKey string, createdAt time.Time,
) {
	t.Helper()
	execFixture(t, dsn,
		`INSERT INTO public."RecoveryShare"
		   ("id", "userId", "guardianDeviceId", "threshold", "totalShares",
		    "sealedShare", "nonce", "senderPublicKey", "createdAt")
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
		"seed a recovery share",
		id, userID, guardianDeviceID, threshold, totalShares, sealedShare, nonce, senderPublicKey, createdAt)
}

// SeedWorkspace inserts one workspace.
func SeedWorkspace(t *testing.T, dsn, id, name string) {
	t.Helper()
	execFixture(t, dsn,
		`INSERT INTO public."Workspace" ("id", "name") VALUES ($1, $2)`,
		"seed a workspace", id, name)
}

// SeedWorkspaceMember grants a user a role in a workspace. `role` is free text in the schema,
// so a test can seed one the vocabulary does not contain and check it is not treated as admin.
func SeedWorkspaceMember(t *testing.T, dsn, workspaceID, userID, role string) {
	t.Helper()
	execFixture(t, dsn,
		`INSERT INTO public."WorkspaceMember" ("workspaceId", "userId", "role") VALUES ($1, $2, $3)`,
		"seed a workspace member", workspaceID, userID, role)
}

// SeedOrgRecoveryShare inserts one org share. An empty orgRecoveryPublicKey stores NULL, which
// is what a row predating key generations looks like.
func SeedOrgRecoveryShare(t *testing.T, dsn, id, workspaceID, orgRecoveryPublicKey, adminDeviceID string,
	threshold, totalShares int, sealedShare, nonce, senderPublicKey string, createdAt time.Time,
) {
	t.Helper()
	execFixture(t, dsn,
		`INSERT INTO public."OrgRecoveryShare"
		   ("id", "workspaceId", "orgRecoveryPublicKey", "adminDeviceId", "threshold", "totalShares",
		    "sealedShare", "nonce", "senderPublicKey", "createdAt")
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
		"seed an org recovery share",
		id, workspaceID, nullable(orgRecoveryPublicKey), adminDeviceID, threshold, totalShares,
		sealedShare, nonce, senderPublicKey, createdAt)
}

// nullable turns "" into a SQL NULL, so a fixture can express the difference between an absent
// value and an empty one -- which for `recoveryPublicKey` is the difference between an
// un-provisioned account and a provisioned one.
func nullable(value string) any {
	if value == "" {
		return nil
	}
	return value
}

// execFixture runs one statement on its own read-write connection.
//
// Its own connection, rather than the service's pools, for the reason CreateIdentityTables
// states: the reader is read-only by construction and the writer's `search_path` excludes
// `public`, and both of those are properties under test elsewhere in this suite.
func execFixture(t *testing.T, dsn, statement, what string, args ...any) {
	t.Helper()
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("cannot open a fixture connection: %v", redact(err, dsn))
	}
	defer func() { _ = conn.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if _, err := conn.ExecContext(ctx, statement, args...); err != nil {
		t.Fatalf("cannot %s: %v", what, redact(err, dsn))
	}
}
