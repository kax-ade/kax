package dbtest

import (
	"testing"
)

// ArchiveDDL creates the three `public` tables §6's archive control plane owns.
//
// # Fidelity
//
// Same rules as the other fixtures here and transcribed from the same place: the migration files
// under `packages/relay/prisma/migrations`, not from `schema.prisma`'s models. That distinction
// matters on this table group more than on any other, because two of the columns Prisma *appears*
// to default are not defaulted in the database at all:
//
//   - `SessionArchive.id` is `@default(cuid())`, which Prisma generates in the client. The
//     migration emits a bare `TEXT NOT NULL`, so an INSERT that omits it fails.
//   - `SessionArchive.updatedAt` is `@updatedAt`, likewise client-side. Bare `TIMESTAMP(3) NOT
//     NULL`.
//
// A fixture that added defaults for either would let a store that forgot to mint them pass here and
// fail in production on the first archive ever created, so both are spelled exactly as the
// migration spells them.
//
// `Workspace` and `User` are **not** here -- RecoveryDDL and IdentityDDL create them, and both
// already carry the columns this plane reads (`archiveEnabled`, `orgRecoveryPublicKey`,
// `recoveryPublicKey`, `recoveryCodeWrap`). Call CreateIdentityTables, CreateRecoveryTables and
// CreateRelayTables before this: the foreign keys below reach `Workspace`, and the fence tests
// beside them reach `Machine`.
//
// `ArchiveKeyWrap`'s primary key carries `keyId`, and `ArchiveChunk`'s carries `index`, for the
// same reason `KeyGrant`'s carries `keyId` in RelayDDL: a rotation must *add* a wrap rather than
// replace one, and a fixture whose key omitted the epoch would let a store that silently drops it
// pass -- which is the bug that makes every chunk written before the last rotation unreadable.
const ArchiveDDL = `
CREATE TABLE "SessionArchive" (
  "id"              TEXT NOT NULL,
  "sessionId"       TEXT NOT NULL,
  "workspaceId"     TEXT NOT NULL,
  "ownerUserId"     TEXT NOT NULL,
  "machineId"       TEXT,
  "vendor"          TEXT NOT NULL,
  "status"          TEXT NOT NULL,
  "currentKeyId"    INTEGER NOT NULL DEFAULT 0,
  "lastRotationId"  TEXT,
  "chunkCount"      INTEGER NOT NULL DEFAULT 0,
  "totalBytes"      BIGINT NOT NULL DEFAULT 0,
  "parentSessionId" TEXT,
  "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"       TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SessionArchive_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "SessionArchive_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id")
    ON UPDATE CASCADE ON DELETE RESTRICT
);
CREATE UNIQUE INDEX "SessionArchive_sessionId_key" ON "SessionArchive"("sessionId");
CREATE INDEX "SessionArchive_workspaceId_idx" ON "SessionArchive"("workspaceId");
CREATE INDEX "SessionArchive_ownerUserId_idx" ON "SessionArchive"("ownerUserId");
CREATE INDEX "SessionArchive_machineId_idx" ON "SessionArchive"("machineId");

CREATE TABLE "ArchiveChunk" (
  "archiveId"   TEXT NOT NULL,
  "index"       INTEGER NOT NULL,
  "keyId"       INTEGER NOT NULL DEFAULT 0,
  "objectKey"   TEXT NOT NULL,
  "nonce"       TEXT NOT NULL DEFAULT '',
  "size"        INTEGER NOT NULL DEFAULT 0,
  "confirmed"   BOOLEAN NOT NULL DEFAULT false,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "confirmedAt" TIMESTAMP(3),
  CONSTRAINT "ArchiveChunk_pkey" PRIMARY KEY ("archiveId", "index"),
  CONSTRAINT "ArchiveChunk_archiveId_fkey" FOREIGN KEY ("archiveId") REFERENCES "SessionArchive"("id")
    ON UPDATE CASCADE ON DELETE CASCADE
);
CREATE INDEX "ArchiveChunk_archiveId_confirmed_idx" ON "ArchiveChunk"("archiveId", "confirmed");

CREATE TABLE "ArchiveKeyWrap" (
  "archiveId"       TEXT NOT NULL,
  "keyId"           INTEGER NOT NULL DEFAULT 0,
  "recipient"       TEXT NOT NULL,
  "boxed"           TEXT NOT NULL,
  "nonce"           TEXT NOT NULL,
  "senderPublicKey" TEXT NOT NULL,
  "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ArchiveKeyWrap_pkey" PRIMARY KEY ("archiveId", "keyId", "recipient"),
  CONSTRAINT "ArchiveKeyWrap_archiveId_fkey" FOREIGN KEY ("archiveId") REFERENCES "SessionArchive"("id")
    ON UPDATE CASCADE ON DELETE CASCADE
);
`

// CreateArchiveTables applies ArchiveDDL, or does nothing in real-schema mode (realschema.go).
func CreateArchiveTables(t *testing.T, dsn string) {
	t.Helper()
	createFixtureTables(t, dsn, ArchiveDDL, "create the archive fixture tables")
}

// EnableWorkspaceArchive turns on §6's archive setting, which is the state `cadre-api`'s settings
// route leaves behind and which four of the archive routes refuse without. An empty
// orgRecoveryPublicKey stores NULL.
func EnableWorkspaceArchive(t *testing.T, dsn, workspaceID, orgRecoveryPublicKey string) {
	t.Helper()
	execFixture(t, dsn,
		`UPDATE public."Workspace"
		    SET "archiveEnabled" = true, "orgRecoveryPublicKey" = $2
		  WHERE "id" = $1`,
		"enable archiving on a workspace", workspaceID, nullable(orgRecoveryPublicKey))
}

// SeedMachineFence writes one `MachineFence` row: the mark an uplink's `hello` would have claimed.
//
// Written directly rather than through ClaimMachineFence, because these tests need a *given* mark
// to decide against and the claim path is what several of them are contrasting with. An empty
// writerID stores NULL, which is the pre-F1 row shape -- and is deliberately reachable, because
// `verifyPresentedLease` treats it as "anyone at this epoch holds it".
func SeedMachineFence(t *testing.T, dsn, machineID string, fenceEpoch int, writerID string) {
	t.Helper()
	execFixture(t, dsn,
		`INSERT INTO public."MachineFence" ("machineId", "fenceEpoch", "fenceWriterId", "fenceClaimedAt")
		 VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
		 ON CONFLICT ("machineId") DO UPDATE SET
		   "fenceEpoch" = EXCLUDED."fenceEpoch",
		   "fenceWriterId" = EXCLUDED."fenceWriterId",
		   "fenceClaimedAt" = EXCLUDED."fenceClaimedAt"`,
		"seed a machine fence", machineID, fenceEpoch, nullable(writerID))
}

// SeedKeyGrant writes one boxed scope key, the row an uplink's `key.grant` leaves behind. `keyID`
// is part of the primary key, so seeding two epochs for one (machine, session, grantee) is what a
// rotation looks like on this table.
func SeedKeyGrant(t *testing.T, dsn, machineID, scope, sessionID, granteeUserID string, keyID int, boxed, nonce, senderPublicKey string) {
	t.Helper()
	execFixture(t, dsn,
		`INSERT INTO public."KeyGrant"
		   ("machineId", "scope", "sessionId", "granteeUserId", "granteeDeviceId", "keyId",
		    "boxedKey", "nonce", "senderPublicKey")
		 VALUES ($1, $2, $3, $4, '', $5, $6, $7, $8)`,
		"seed a key grant", machineID, scope, sessionID, granteeUserID, keyID, boxed, nonce, senderPublicKey)
}
