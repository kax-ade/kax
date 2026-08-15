package dbtest

import (
	"context"
	"database/sql"
	"testing"
	"time"
)

// RecoveryDDL creates the `public` recovery and workspace tables `cadre-api` reads.
//
// # Fidelity
//
// Same rules as IdentityDDL, and transcribed the same way: from
// `packages/relay/prisma/schema.prisma`, then verified column by column against the live
// `cadre` database with `\d` on 2026-08-15. PascalCase tables, camelCase columns, `text` for
// strings, `integer` for the two counts, `timestamp(3) without time zone` for every DateTime.
//
// # Two things worth noticing in the shapes below
//
//  1. **`RecoveryShare` and `OrgRecoveryShare` declare no foreign keys at all.** Not an
//     omission here -- the live database has none either. `RecoveryShare.userId`,
//     `guardianDeviceId` and `OrgRecoveryShare.adminDeviceId`/`workspaceId` are plain indexed
//     columns, so a share can outlive the device it was sealed to and nothing objects. That is
//     the same class of unenforced cross-row reference the constraint inventory found for
//     `KeyGrant` and `SessionArchive`, and it is why the guardian route's authorization has to
//     be a *filter* over the caller's live devices rather than a join the database guarantees.
//  2. **`OrgRecoveryShare.orgRecoveryPublicKey` is nullable**, and rows predating key
//     generations carry NULL. The relay omits the field entirely in that case rather than
//     sending null, which the read path here reproduces.
//
// The indexes are omitted for the same reason IdentityDDL omits them: an index changes a plan,
// not a result.
const RecoveryDDL = `
CREATE TABLE "UserRecoveryWrap" (
  "userId"          TEXT NOT NULL,
  "deviceId"        TEXT NOT NULL,
  "boxed"           TEXT NOT NULL,
  "nonce"           TEXT NOT NULL,
  "senderPublicKey" TEXT NOT NULL,
  "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "UserRecoveryWrap_pkey" PRIMARY KEY ("userId", "deviceId"),
  CONSTRAINT "UserRecoveryWrap_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id")
    ON UPDATE CASCADE ON DELETE RESTRICT
);

CREATE TABLE "RecoveryShare" (
  "id"               TEXT NOT NULL,
  "userId"           TEXT NOT NULL,
  "guardianDeviceId" TEXT NOT NULL,
  "threshold"        INTEGER NOT NULL,
  "totalShares"      INTEGER NOT NULL,
  "sealedShare"      TEXT NOT NULL,
  "nonce"            TEXT NOT NULL,
  "senderPublicKey"  TEXT NOT NULL,
  "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RecoveryShare_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Workspace" (
  "id"                   TEXT NOT NULL,
  "name"                 TEXT NOT NULL,
  "createdAt"            TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "archiveEnabled"       BOOLEAN NOT NULL DEFAULT false,
  "archiveRetentionDays" INTEGER NOT NULL DEFAULT 0,
  "orgRecoveryPublicKey" TEXT,
  "recoveryMode"         TEXT NOT NULL DEFAULT 'none',
  CONSTRAINT "Workspace_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "WorkspaceMember" (
  "workspaceId" TEXT NOT NULL,
  "userId"      TEXT NOT NULL,
  "role"        TEXT NOT NULL,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "WorkspaceMember_pkey" PRIMARY KEY ("workspaceId", "userId"),
  CONSTRAINT "WorkspaceMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id")
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT "WorkspaceMember_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id")
    ON UPDATE CASCADE ON DELETE RESTRICT
);

CREATE TABLE "OrgRecoveryShare" (
  "id"                   TEXT NOT NULL,
  "workspaceId"          TEXT NOT NULL,
  "orgRecoveryPublicKey" TEXT,
  "adminDeviceId"        TEXT NOT NULL,
  "threshold"            INTEGER NOT NULL,
  "totalShares"          INTEGER NOT NULL,
  "sealedShare"          TEXT NOT NULL,
  "nonce"                TEXT NOT NULL,
  "senderPublicKey"      TEXT NOT NULL,
  "createdAt"            TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OrgRecoveryShare_pkey" PRIMARY KEY ("id")
);
`

// CreateRecoveryTables applies RecoveryDDL, or does nothing in real-schema mode
// (realschema.go). Call after CreateIdentityTables: two of the tables below carry a foreign key
// into `public."User"`.
func CreateRecoveryTables(t *testing.T, dsn string) {
	t.Helper()
	createFixtureTables(t, dsn, RecoveryDDL, "create the recovery fixture tables")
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
