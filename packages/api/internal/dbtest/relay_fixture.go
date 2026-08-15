package dbtest

import (
	"testing"
)

// RelayDDL creates the `public` tables the Go relay's authorization lattice reads.
//
// # Fidelity
//
// Same rules as IdentityDDL and RecoveryDDL, and transcribed the same way: from
// `packages/relay/prisma/schema.prisma`. PascalCase tables, camelCase columns, `text` for
// strings, `integer` for counts, `timestamp(3) without time zone` for every DateTime -- Prisma's
// default mapping, *not* timestamptz.
//
// `Workspace` and `WorkspaceMember` are **not** here: RecoveryDDL already creates them, and two
// fixtures declaring one table would make the order they are applied in a silent failure. Call
// CreateRecoveryTables before this.
//
// # What is deliberately thin
//
// `Machine` carries the identity columns and the F1 lease columns, because a `SELECT *` is not
// what the store issues but a missing column would let a query that names one pass here and
// fail in production. The lease columns on `Machine` are the *superseded* copies (§10.1.2's
// expand/contract split): `MachineFence` beside it is the one the fence reads and writes, and both
// are here so a query naming the wrong one fails against this fixture rather than in production. `Session` carries the routing columns and the three nullable foreign keys
// -- `projectId` and `checkoutId` are the `ON DELETE SET NULL` pair the constraint inventory
// calls the dangerous ones (§10.1.2), so a fixture that omitted them would hide the shape.
// `KeyGrant` carries its whole six-column primary key, for the reason spelled out beside it.
//
// `ProjectCheckout` is *not* created, and `Session.checkoutId` therefore carries no foreign
// key here. The relay's lattice never reads a checkout, and adding the table to satisfy a
// constraint no query exercises would be fixture for its own sake.
//
// If the relay's schema drifts from this, these tests keep passing while the real query breaks.
// That is a limitation of any fixture and the reason §10.1 puts a "verify equivalence" step
// against the actual database between the read-only deploy and the writer transfer.
const RelayDDL = `
CREATE TABLE "Machine" (
  "id"                 TEXT NOT NULL,
  "publicKey"          TEXT NOT NULL,
  "name"               TEXT NOT NULL,
  "ownerUserId"        TEXT NOT NULL,
  "workspaceId"        TEXT,
  "createdAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "fenceEpoch"         INTEGER NOT NULL DEFAULT 0,
  "fenceWriterId"      TEXT,
  "fenceClaimedAt"     TIMESTAMP(3),
  "fenceConflictCount" INTEGER NOT NULL DEFAULT 0,
  "fenceConflictAt"    TIMESTAMP(3),
  CONSTRAINT "Machine_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Machine_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "User"("id")
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT "Machine_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id")
    ON UPDATE CASCADE ON DELETE SET NULL
);
CREATE UNIQUE INDEX "Machine_publicKey_key" ON "Machine"("publicKey");

CREATE TABLE "MachineFence" (
  "machineId"          TEXT NOT NULL,
  "fenceEpoch"         INTEGER NOT NULL DEFAULT 0,
  "fenceWriterId"      TEXT,
  "fenceClaimedAt"     TIMESTAMP(3),
  "fenceConflictCount" INTEGER NOT NULL DEFAULT 0,
  "fenceConflictAt"    TIMESTAMP(3),
  CONSTRAINT "MachineFence_pkey" PRIMARY KEY ("machineId"),
  CONSTRAINT "MachineFence_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "Machine"("id")
    ON UPDATE CASCADE ON DELETE RESTRICT
);

CREATE TABLE "WorkspaceProject" (
  "id"          TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "name"        TEXT NOT NULL,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "WorkspaceProject_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "WorkspaceProject_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id")
    ON UPDATE CASCADE ON DELETE RESTRICT
);

CREATE TABLE "WorkspaceProjectMember" (
  "projectId" TEXT NOT NULL,
  "userId"    TEXT NOT NULL,
  "role"      TEXT NOT NULL,
  CONSTRAINT "WorkspaceProjectMember_pkey" PRIMARY KEY ("projectId", "userId"),
  CONSTRAINT "WorkspaceProjectMember_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "WorkspaceProject"("id")
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT "WorkspaceProjectMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id")
    ON UPDATE CASCADE ON DELETE RESTRICT
);

CREATE TABLE "Share" (
  "machineId" TEXT NOT NULL,
  "userId"    TEXT NOT NULL,
  "role"      TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Share_pkey" PRIMARY KEY ("machineId", "userId")
);

CREATE TABLE "KeyGrant" (
  "machineId"       TEXT NOT NULL,
  "scope"           TEXT NOT NULL,
  "sessionId"       TEXT NOT NULL DEFAULT '',
  "granteeUserId"   TEXT NOT NULL,
  "granteeDeviceId" TEXT NOT NULL DEFAULT '',
  -- The archive key epoch, and part of the primary key: a rotation adds a grant rather than
  -- replacing one. A fixture that left it out of the key would let a store that silently drops an
  -- epoch pass, which is the exact bug that would revoke a grantee's access to older chunks.
  "keyId"           INTEGER NOT NULL DEFAULT 0,
  "boxedKey"        TEXT NOT NULL,
  "nonce"           TEXT NOT NULL,
  "senderPublicKey" TEXT NOT NULL,
  CONSTRAINT "KeyGrant_pkey" PRIMARY KEY
    ("machineId", "scope", "sessionId", "granteeUserId", "granteeDeviceId", "keyId")
);
CREATE INDEX "KeyGrant_machineId_granteeUserId_idx" ON "KeyGrant"("machineId", "granteeUserId");

CREATE TABLE "Session" (
  "id"            TEXT NOT NULL,
  "machineId"     TEXT NOT NULL,
  "projectId"     TEXT,
  "checkoutId"    TEXT,
  "state"         TEXT NOT NULL DEFAULT 'occupied',
  "status"        TEXT NOT NULL,
  "encryptedMeta" TEXT NOT NULL,
  "updatedAt"     TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Session_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Session_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "Machine"("id")
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT "Session_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "WorkspaceProject"("id")
    ON UPDATE CASCADE ON DELETE SET NULL
);
`

// CreateRelayTables applies RelayDDL, or does nothing in real-schema mode (realschema.go). Call
// after CreateIdentityTables and CreateRecoveryTables: `Machine` references both `User` and
// `Workspace`.
func CreateRelayTables(t *testing.T, dsn string) {
	t.Helper()
	createFixtureTables(t, dsn, RelayDDL, "create the relay fixture tables")
}

// SeedMachine inserts one machine. An empty workspaceID stores NULL, which is what a personal
// machine shared directly looks like -- and which the lattice must not confuse with membership
// of a workspace named "".
func SeedMachine(t *testing.T, dsn, id, publicKey, name, ownerUserID, workspaceID string) {
	t.Helper()
	execFixture(t, dsn,
		`INSERT INTO public."Machine" ("id", "publicKey", "name", "ownerUserId", "workspaceId")
		 VALUES ($1, $2, $3, $4, $5)`,
		"seed a machine", id, publicKey, name, ownerUserID, nullable(workspaceID))
}

// SeedShare grants a user an explicit share on a machine. `role` is free text in the schema, so
// a test can seed one the vocabulary does not contain.
func SeedShare(t *testing.T, dsn, machineID, userID, role string) {
	t.Helper()
	execFixture(t, dsn,
		`INSERT INTO public."Share" ("machineId", "userId", "role") VALUES ($1, $2, $3)`,
		"seed a share", machineID, userID, role)
}

// SeedSession inserts one session. An empty projectID stores NULL.
func SeedSession(t *testing.T, dsn, id, machineID, projectID string) {
	t.Helper()
	execFixture(t, dsn,
		`INSERT INTO public."Session" ("id", "machineId", "projectId", "status", "encryptedMeta", "updatedAt")
		 VALUES ($1, $2, $3, 'running', 'blob', CURRENT_TIMESTAMP)`,
		"seed a session", id, machineID, nullable(projectID))
}

// SeedWorkspaceProject inserts one project.
func SeedWorkspaceProject(t *testing.T, dsn, id, workspaceID, name string) {
	t.Helper()
	execFixture(t, dsn,
		`INSERT INTO public."WorkspaceProject" ("id", "workspaceId", "name") VALUES ($1, $2, $3)`,
		"seed a workspace project", id, workspaceID, name)
}

// SeedProjectMember grants a user a role in a project.
func SeedProjectMember(t *testing.T, dsn, projectID, userID, role string) {
	t.Helper()
	execFixture(t, dsn,
		`INSERT INTO public."WorkspaceProjectMember" ("projectId", "userId", "role") VALUES ($1, $2, $3)`,
		"seed a project member", projectID, userID, role)
}
