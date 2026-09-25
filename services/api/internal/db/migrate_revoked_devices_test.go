package db

import (
	"testing"
)

// Migration 00016 (#869) revokes the refresh tokens that device revocations before the fix left
// live: those bound to a revoked device, and every unbound token of an account with a revoked
// device -- including one issued after the revocation, because before the fix a revoked device
// could keep rotating its token into fresh rows. Everything else is left alone.
func TestMigrationRevokesWhatAnEarlierDeviceRevocationLeftLive(t *testing.T) {
	database, _ := openTestDB(t, "migrate_revoked_devices")
	ctx := testContext(t)
	if err := database.migrate(ctx, 15); err != nil {
		t.Fatalf("migrate to 15: %v", err)
	}
	for _, statement := range []string{
		`INSERT INTO public."User" ("id", "email", "displayName") VALUES ('u-1', 'one@example.com', 'One'), ('u-2', 'two@example.com', 'Two')`,
		`INSERT INTO public."Device" ("id", "userId", "publicKey", "kind", "name", "revokedAt") VALUES
		   ('d-revoked', 'u-1', 'pk-1', 'cli', 'gone', '2026-09-01'),
		   ('d-live', 'u-1', 'pk-2', 'cli', 'kept', NULL),
		   ('d-other', 'u-2', 'pk-3', 'cli', 'theirs', NULL)`,
		`INSERT INTO public."RefreshToken" ("tokenHash", "userId", "deviceId", "expiresAt", "createdAt") VALUES
		   ('bound-to-revoked', 'u-1', 'd-revoked', '2027-01-01', '2026-08-01'),
		   ('bound-to-live', 'u-1', 'd-live', '2027-01-01', '2026-08-01'),
		   ('unbound-before', 'u-1', NULL, '2027-01-01', '2026-08-01'),
		   ('unbound-after', 'u-1', NULL, '2027-01-01', '2026-09-02'),
		   ('other-account', 'u-2', NULL, '2027-01-01', '2026-08-01')`,
	} {
		if _, err := database.Writer.ExecContext(ctx, statement); err != nil {
			t.Fatalf("seed: %v\n%s", err, statement)
		}
	}
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	want := map[string]bool{
		"bound-to-revoked": true, "unbound-before": true, "unbound-after": true,
		"bound-to-live": false, "other-account": false,
	}
	for hash, revoked := range want {
		var isRevoked bool
		if err := database.Writer.QueryRowContext(ctx,
			`SELECT "revokedAt" IS NOT NULL FROM public."RefreshToken" WHERE "tokenHash" = $1`, hash).Scan(&isRevoked); err != nil {
			t.Fatalf("read %s: %v", hash, err)
		}
		if isRevoked != revoked {
			t.Errorf("%s: revoked=%v, want %v", hash, isRevoked, revoked)
		}
	}
}
