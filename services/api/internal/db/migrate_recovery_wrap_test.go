package db

import (
	"database/sql"
	"testing"

	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

func TestMigrationBackfillsMissingRecoveryCodeWraps(t *testing.T) {
	database, dsn := openTestDB(t, "backfill_recovery_wraps")
	ctx := testContext(t)
	if err := database.migrate(ctx, 24); err != nil {
		t.Fatalf("migrate to 24: %v", err)
	}
	for _, id := range []string{"missing", "existing", "unprovisioned", "empty"} {
		dbtest.SeedUser(t, dsn, id, id, id+"@example.test")
	}
	dbtest.SetUserRecoveryKey(t, dsn, "missing", "root-key", "legacy-code")
	dbtest.SetUserRecoveryKey(t, dsn, "existing", "root-key", "legacy-code")
	dbtest.SetUserRecoveryKey(t, dsn, "unprovisioned", "", "legacy-code")
	dbtest.SeedUserRootWrap(t, dsn, "missing", "password", "password-wrap")
	dbtest.SeedUserRootWrap(t, dsn, "existing", "code", "current-code")
	if _, err := database.Writer.ExecContext(ctx,
		`UPDATE public."User" SET "recoveryPublicKey" = 'root-key', "recoveryCodeWrap" = '' WHERE id = 'empty'`); err != nil {
		t.Fatal(err)
	}
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("migrate to head: %v", err)
	}
	for id, want := range map[string]string{"missing": "legacy-code", "existing": "current-code", "unprovisioned": "", "empty": ""} {
		var got string
		err := database.Writer.QueryRowContext(ctx,
			`SELECT wrap FROM public."UserRootWrap" WHERE "userId" = $1 AND kind = 'code'`, id).Scan(&got)
		if want == "" {
			if err != sql.ErrNoRows {
				t.Errorf("code wrap for %s = %q, %v, want no row", id, got, err)
			}
			continue
		}
		if err != nil || got != want {
			t.Errorf("code wrap for %s = %q, %v, want %q", id, got, err, want)
		}
	}
	var key, password string
	if err := database.Writer.QueryRowContext(ctx,
		`SELECT u."recoveryPublicKey", w.wrap FROM public."User" u
		  JOIN public."UserRootWrap" w ON w."userId" = u.id
		 WHERE u.id = 'missing' AND w.kind = 'password'`).Scan(&key, &password); err != nil {
		t.Fatal(err)
	}
	if key != "root-key" || password != "password-wrap" {
		t.Fatal("backfill changed the existing root key or password wrap")
	}
}
