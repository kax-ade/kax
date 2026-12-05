package db

import (
	"database/sql"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

// Migration 00026, from the version before it: every pre-existing refresh token receives its own
// distinct opaque family id (never derived from tokenHash), an empty family id is rejected, and a
// rolling-deploy insert that omits familyId still succeeds via the column default.

const beforeRefreshTokenFamily int64 = 25

func TestMigration00026BackfillsDistinctFamiliesForExistingTokens(t *testing.T) {
	database, dsn := openTestDB(t, "refresh_family_backfill")
	ctx := testContext(t)
	if err := database.migrate(ctx, beforeRefreshTokenFamily); err != nil {
		t.Fatalf("migrate to %d: %v", beforeRefreshTokenFamily, err)
	}
	dbtest.SeedUser(t, dsn, "u1", "One", "one@example.com")

	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("opening a test connection: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })

	expires := time.Now().Add(time.Hour).UTC()
	for _, hash := range []string{"pre-existing-hash-1", "pre-existing-hash-2"} {
		if _, err := conn.ExecContext(ctx,
			`INSERT INTO public."RefreshToken" ("tokenHash", "userId", "expiresAt") VALUES ($1, 'u1', $2)`,
			hash, expires); err != nil {
			t.Fatalf("seeding pre-00026 token %q: %v", hash, err)
		}
	}

	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate to head over existing refresh tokens: %v", err)
	}

	families := map[string]string{}
	rows, err := conn.QueryContext(ctx,
		`SELECT "tokenHash", "familyId" FROM public."RefreshToken" ORDER BY "tokenHash"`)
	if err != nil {
		t.Fatalf("reading migrated refresh tokens: %v", err)
	}
	defer rows.Close()
	for rows.Next() {
		var hash, family string
		if err := rows.Scan(&hash, &family); err != nil {
			t.Fatalf("scanning refresh token: %v", err)
		}
		if family == "" {
			t.Errorf("token %q has empty familyId after migration", hash)
		}
		if strings.Contains(family, hash) {
			t.Errorf("token %q familyId %q embeds its tokenHash", hash, family)
		}
		families[hash] = family
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterating refresh tokens: %v", err)
	}
	if len(families) != 2 {
		t.Fatalf("read %d tokens, want 2", len(families))
	}
	if families["pre-existing-hash-1"] == families["pre-existing-hash-2"] {
		t.Errorf("pre-existing tokens collapsed into one family %q; each must get its own",
			families["pre-existing-hash-1"])
	}

	// Empty familyId must be refused by the CHECK constraint so a buggy caller can never collapse
	// unrelated tokens into one shared family.
	if _, err := conn.ExecContext(ctx,
		`INSERT INTO public."RefreshToken" ("tokenHash", "userId", "familyId", "expiresAt")
		 VALUES ('empty-family-hash', 'u1', '', $1)`, expires); err == nil {
		t.Fatal("an empty familyId was accepted; RefreshToken_familyId_nonempty should reject it")
	}

	// Rolling-deploy compatibility: an older replica whose INSERT omits "familyId" still succeeds
	// and gets a distinct non-empty family from the column default.
	if _, err := conn.ExecContext(ctx,
		`INSERT INTO public."RefreshToken" ("tokenHash", "userId", "expiresAt")
		 VALUES ('rolling-deploy-hash', 'u1', $1)`, expires); err != nil {
		t.Fatalf("INSERT omitting familyId failed: %v", err)
	}
	var rollingFamily string
	if err := conn.QueryRowContext(ctx,
		`SELECT "familyId" FROM public."RefreshToken" WHERE "tokenHash" = 'rolling-deploy-hash'`).
		Scan(&rollingFamily); err != nil {
		t.Fatalf("reading rolling-deploy token: %v", err)
	}
	if rollingFamily == "" || rollingFamily == families["pre-existing-hash-1"] || rollingFamily == families["pre-existing-hash-2"] {
		t.Errorf("rolling-deploy default familyId %q is empty or collided with existing families", rollingFamily)
	}
}
