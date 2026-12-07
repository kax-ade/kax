package db

import (
	"database/sql"
	"testing"

	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

// Migration 00021, from the version before it: every workspace that already exists becomes a
// trusted-relay workspace, and none can be private afterwards.

// beforeTrustMode is the version immediately before 00021. A literal, for the reason
// beforeCheckoutUniqueness gives.
const beforeTrustMode int64 = 20

func TestMigration00021MakesEveryExistingWorkspaceTrusted(t *testing.T) {
	database, dsn := openTestDB(t, "trust_mode_backfill")
	ctx := testContext(t)
	if err := database.migrate(ctx, beforeTrustMode); err != nil {
		t.Fatalf("migrate to %d: %v", beforeTrustMode, err)
	}
	dbtest.SeedWorkspace(t, dsn, "w1", "Acme")
	dbtest.SeedWorkspace(t, dsn, "w2", "Globex")

	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate to head over existing workspaces: %v", err)
	}

	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("opening a reading connection: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })

	rows, err := conn.QueryContext(ctx, `SELECT "id", "trustMode" FROM public."Workspace" ORDER BY "id"`)
	if err != nil {
		t.Fatalf("reading workspaces: %v", err)
	}
	defer rows.Close()
	seen := 0
	for rows.Next() {
		var id, mode string
		if err := rows.Scan(&id, &mode); err != nil {
			t.Fatalf("scanning a workspace: %v", err)
		}
		if mode != "trusted" {
			t.Errorf("workspace %s has trustMode %q after the migration, want trusted", id, mode)
		}
		seen++
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("reading workspaces: %v", err)
	}
	if seen != 2 {
		t.Fatalf("read %d workspaces, want the 2 seeded before the migration", seen)
	}

	if _, err := conn.ExecContext(ctx,
		`UPDATE public."Workspace" SET "trustMode" = 'private' WHERE "id" = 'w1'`); err == nil {
		t.Fatal("a migrated workspace could be switched to private")
	}

	// Migration 00032 (#981): new private workspaces are allowed, immutable on UPDATE, and cannot
	// be public.
	if _, err := conn.ExecContext(ctx,
		`INSERT INTO public."Workspace" ("id", "name", "trustMode") VALUES ('w_priv', 'Secret', 'private')`); err != nil {
		t.Fatalf("inserting a private workspace failed after migration 00032: %v", err)
	}
	if _, err := conn.ExecContext(ctx,
		`UPDATE public."Workspace" SET "trustMode" = 'trusted' WHERE "id" = 'w_priv'`); err == nil {
		t.Fatal("a private workspace could be downgraded to trusted")
	}
	if _, err := conn.ExecContext(ctx,
		`UPDATE public."Workspace" SET "visibility" = 'public' WHERE "id" = 'w_priv'`); err == nil {
		t.Fatal("a private workspace could be made public")
	}
	if _, err := conn.ExecContext(ctx,
		`INSERT INTO public."Workspace" ("id", "name", "trustMode", "visibility") VALUES ('w_bad', 'Bad', 'private', 'public')`); err == nil {
		t.Fatal("a private + public workspace insert succeeded")
	}
}
