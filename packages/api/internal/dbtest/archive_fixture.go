package dbtest

import (
	"testing"
)

// CreateArchiveTables brings the database to the migration head (migrate.go), which is where
// `public."SessionArchive"`, `"ArchiveChunk"` and `"ArchiveKeyWrap"` come from.
func CreateArchiveTables(t *testing.T, dsn string) {
	t.Helper()
	migrateToHead(t, dsn)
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
//
// `granteeDeviceId` is seeded as `""`, which is the *legacy* row: a grant from a daemon that
// predates per-device grants, and what every row written before issue #180 holds. It is not the
// only legal value any more -- a machine now seals one grant per live device of a grantee -- so a
// case that needs two devices' grants side by side writes them through
// `PostgresRegistryStore.UpsertKeyGrant` rather than here.
func SeedKeyGrant(t *testing.T, dsn, machineID, scope, sessionID, granteeUserID string, keyID int, boxed, nonce, senderPublicKey string) {
	t.Helper()
	execFixture(t, dsn,
		`INSERT INTO public."KeyGrant"
		   ("machineId", "scope", "sessionId", "granteeUserId", "granteeDeviceId", "keyId",
		    "boxedKey", "nonce", "senderPublicKey")
		 VALUES ($1, $2, $3, $4, '', $5, $6, $7, $8)`,
		"seed a key grant", machineID, scope, sessionID, granteeUserID, keyID, boxed, nonce, senderPublicKey)
}
