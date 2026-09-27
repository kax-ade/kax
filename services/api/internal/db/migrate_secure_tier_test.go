package db

import (
	"testing"
)

// Migration 00018 (#872) marks every provisioned account with no password wrap as having chosen
// secure tier -- the direction that never weakens an account -- and leaves normal-tier and
// unprovisioned accounts unmarked.
func TestMigrationMarksEverySecureAccountAsHavingChosenIt(t *testing.T) {
	database, _ := openTestDB(t, "migrate_secure_tier")
	ctx := testContext(t)
	if err := database.migrate(ctx, 17); err != nil {
		t.Fatalf("migrate to 17: %v", err)
	}
	for _, statement := range []string{
		`INSERT INTO public."User" ("id", "email", "displayName", "recoveryPublicKey", "recoveryCodeWrap") VALUES
		   ('u-secure', 's@example.com', 'S', 'UPK-S', 'CODE-S'),
		   ('u-normal', 'n@example.com', 'N', 'UPK-N', 'CODE-N')`,
		`INSERT INTO public."User" ("id", "email", "displayName") VALUES ('u-none', 'x@example.com', 'X')`,
		`INSERT INTO public."UserRootWrap" ("userId", kind, wrap) VALUES
		   ('u-secure', 'code', 'CODE-S'), ('u-normal', 'code', 'CODE-N'), ('u-normal', 'password', 'PW-N')`,
	} {
		if _, err := database.Writer.ExecContext(ctx, statement); err != nil {
			t.Fatalf("seed: %v\n%s", err, statement)
		}
	}
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	for user, want := range map[string]bool{"u-secure": true, "u-normal": false, "u-none": false} {
		var chosen bool
		if err := database.Writer.QueryRowContext(ctx,
			`SELECT "secureTierChosenAt" IS NOT NULL FROM public."User" WHERE "id" = $1`, user).Scan(&chosen); err != nil {
			t.Fatalf("read %s: %v", user, err)
		}
		if chosen != want {
			t.Errorf("%s: secure tier chosen=%v, want %v", user, chosen, want)
		}
	}
}
