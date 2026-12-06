package db

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
	"github.com/AlayaGear/gear-cadre/services/api/internal/org"
)

// beforeCheckoutPathUniqueness is the migration immediately before 00027.
const beforeCheckoutPathUniqueness int64 = 26

// TestMigration00027EnforcesUniquePathPerWorkspace verifies that on a fresh database migration
// 00027 creates `ProjectCheckout_machineId_path_workspaceId_key`, refuses duplicate
// `(machineId, path, workspaceId)` rows (even when `daemonProjectId` is NULL or differs), and
// continues to allow the same `(machineId, path)` in a second workspace (preserving 00008).
func TestMigration00027EnforcesUniquePathPerWorkspace(t *testing.T) {
	database, dsn := openTestDB(t, "checkout_path_unique_fresh")
	ctx := testContext(t)
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("opening connection: %v", err)
	}
	defer func() { _ = conn.Close() }()

	var def string
	if err := conn.QueryRowContext(ctx,
		`SELECT indexdef FROM pg_indexes
		  WHERE schemaname = 'public' AND tablename = 'ProjectCheckout'
		    AND indexname = 'ProjectCheckout_machineId_path_workspaceId_key'`).Scan(&def); err != nil {
		t.Fatalf("reading 00024 indexdef: %v", err)
	}
	const want = `CREATE UNIQUE INDEX "ProjectCheckout_machineId_path_workspaceId_key" ` +
		`ON public."ProjectCheckout" USING btree ("machineId", path, "workspaceId")`
	if def != want {
		t.Errorf("indexdef = %q,\nwant       %q", def, want)
	}

	dbtest.SeedUser(t, dsn, "u1", "One", "one@example.com")
	dbtest.SeedWorkspace(t, dsn, "w1", "Acme")
	dbtest.SeedWorkspace(t, dsn, "w2", "Personal")
	dbtest.SeedWorkspaceProject(t, dsn, "p1", "w1", "App")
	dbtest.SeedWorkspaceProject(t, dsn, "p2", "w1", "App Mirror")
	dbtest.SeedWorkspaceProject(t, dsn, "p3", "w2", "App Personal")
	dbtest.SeedMachine(t, dsn, "m1", "pk1", "Desk", "u1", "w1")
	dbtest.SeedCheckout(t, dsn, "c1", "p1", "m1", "/srv/app", "")

	// Duplicate `(machineId, path, workspaceId)` with NULL daemonProjectId is refused by the index.
	if _, err := conn.ExecContext(ctx,
		`INSERT INTO public."ProjectCheckout" ("id", "projectId", "machineId", "path", "workspaceId")
		 VALUES ('c_dup_null', 'p2', 'm1', '/srv/app', 'w1')`); err == nil {
		t.Fatal("duplicate (machineId, path, workspaceId) with NULL daemonProjectId was accepted")
	}

	// Duplicate `(machineId, path, workspaceId)` with a distinct daemonProjectId is also refused.
	if _, err := conn.ExecContext(ctx,
		`INSERT INTO public."ProjectCheckout" ("id", "projectId", "machineId", "path", "daemonProjectId", "workspaceId")
		 VALUES ('c_dup_dp', 'p2', 'm1', '/srv/app', 'dp-different', 'w1')`); err == nil {
		t.Fatal("duplicate (machineId, path, workspaceId) with distinct daemonProjectId was accepted")
	}

	// Same `(machineId, path)` in a SECOND workspace stays allowed (respecting migration 00008).
	if _, err := conn.ExecContext(ctx,
		`INSERT INTO public."ProjectCheckout" ("id", "projectId", "machineId", "path", "workspaceId")
		 VALUES ('c_other_ws', 'p3', 'm1', '/srv/app', 'w2')`); err != nil {
		t.Errorf("same (machineId, path) in a second workspace must remain allowed (00008): %v", err)
	}

	// Store layer returns a named *org.CheckoutHeldError rather than a raw SQL 23505.
	writer := org.NewWriter(database.Writer)
	createErr := writer.Do(ctx, func(ctx context.Context, s *org.Session) error {
		_, err := s.CreateCheckout(ctx, org.NewCheckout{
			ProjectID: "p2",
			MachineID: "m1",
			Path:      "/srv/app",
		})
		return err
	})
	var held *org.CheckoutHeldError
	if !errors.As(createErr, &held) {
		t.Fatalf("CreateCheckout duplicate path err = %v, want *org.CheckoutHeldError", createErr)
	}
	if held.CheckoutID != "c1" || held.ProjectID != "p1" || held.ProjectName != "App" {
		t.Errorf("CheckoutHeldError = %+v, want CheckoutID=c1 ProjectID=p1 ProjectName=App", held)
	}
}

// TestMigration00027DuplicateBearingRolloutAndPreflight exercises migrating a database that ALREADY
// contains duplicate `(machineId, path, workspaceId)` rows (#203 §C): migration succeeds without
// deleting rows, excludes the colliding IDs while guarding non-colliding paths, reports the exact
// duplicates through `org.Repository.CheckoutPathCollisions`, and refuses creating a third
// duplicate through `org.Session.CreateCheckout`.
func TestMigration00027DuplicateBearingRolloutAndPreflight(t *testing.T) {
	database, dsn := openTestDB(t, "checkout_path_rollout")
	ctx := testContext(t)
	if err := database.migrate(ctx, beforeCheckoutPathUniqueness); err != nil {
		t.Fatalf("migrate to %d: %v", beforeCheckoutPathUniqueness, err)
	}

	dbtest.SeedUser(t, dsn, "u1", "One", "one@example.com")
	dbtest.SeedWorkspace(t, dsn, "w1", "Acme")
	dbtest.SeedWorkspaceProject(t, dsn, "p1", "w1", "Alpha")
	dbtest.SeedWorkspaceProject(t, dsn, "p2", "w1", "Beta")
	dbtest.SeedWorkspaceProject(t, dsn, "p3", "w1", "Gamma")
	dbtest.SeedMachine(t, dsn, "m1", "pk1", "Desk", "u1", "w1")

	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("opening seeding connection: %v", err)
	}
	defer func() { _ = conn.Close() }()

	base := time.Date(2026, 10, 1, 12, 0, 0, 0, time.UTC)
	for _, row := range []struct {
		id, project, path string
		createdAt         time.Time
	}{
		{"c_dup_1", "p1", "/srv/shared", base},
		{"c_dup_2", "p2", "/srv/shared", base.Add(time.Minute)},
		{"c_clean", "p1", "/srv/clean", base},
	} {
		if _, err := conn.ExecContext(ctx,
			`INSERT INTO public."ProjectCheckout" ("id", "projectId", "machineId", "path", "workspaceId", "createdAt")
			 VALUES ($1, $2, 'm1', $3, 'w1', $4)`,
			row.id, row.project, row.path, row.createdAt); err != nil {
			t.Fatalf("seeding %s: %v", row.id, err)
		}
	}

	// Migrating to head must NOT fail on the pre-existing duplicate pair.
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate over pre-existing duplicates failed: %v", err)
	}

	// Both pre-existing rows survive intact for operator decision, and the index excludes them.
	var def string
	if err := conn.QueryRowContext(ctx,
		`SELECT indexdef FROM pg_indexes
		  WHERE schemaname = 'public' AND tablename = 'ProjectCheckout'
		    AND indexname = 'ProjectCheckout_machineId_path_workspaceId_key'`).Scan(&def); err != nil {
		t.Fatalf("reading indexdef: %v", err)
	}
	if !strings.Contains(def, "WHERE") {
		t.Errorf("expected exclusion predicate in indexdef for duplicate-bearing rollout, got %q", def)
	}

	// Preflight reports the exact colliding group in deterministic order.
	repo := org.NewRepository(database.Reader)
	collisions, err := repo.CheckoutPathCollisions(ctx)
	if err != nil {
		t.Fatalf("CheckoutPathCollisions: %v", err)
	}
	if len(collisions) != 1 {
		t.Fatalf("collisions = %+v, want 1 group", collisions)
	}
	got := collisions[0]
	if got.WorkspaceID != "w1" || got.MachineID != "m1" || got.Path != "/srv/shared" ||
		len(got.CheckoutIDs) != 2 || got.CheckoutIDs[0] != "c_dup_1" || got.CheckoutIDs[1] != "c_dup_2" {
		t.Errorf("collision = %+v, want w1/m1 /srv/shared [c_dup_1 c_dup_2]", got)
	}

	// Non-colliding paths are immediately protected by the unique index.
	if _, err := conn.ExecContext(ctx,
		`INSERT INTO public."ProjectCheckout" ("id", "projectId", "machineId", "path", "workspaceId")
		 VALUES ('c_clean_dup', 'p2', 'm1', '/srv/clean', 'w1')`); err == nil {
		t.Error("non-colliding path /srv/clean was allowed to duplicate after 00027")
	}

	// Even a raw SQL insert of a third row on the pre-existing colliding path is refused by
	// Postgres itself because the oldest row (`c_dup_1`) stays inside the unique index.
	if _, err := conn.ExecContext(ctx,
		`INSERT INTO public."ProjectCheckout" ("id", "projectId", "machineId", "path", "workspaceId")
		 VALUES ('c_dup_3_raw', 'p3', 'm1', '/srv/shared', 'w1')`); err == nil {
		t.Error("raw SQL insert of a 3rd duplicate on colliding path /srv/shared must be refused by the unique index")
	}

	// Service-layer CreateCheckout refuses adding a third checkout onto the colliding path too.
	writer := org.NewWriter(database.Writer)
	thirdErr := writer.Do(ctx, func(ctx context.Context, s *org.Session) error {
		_, err := s.CreateCheckout(ctx, org.NewCheckout{
			ProjectID: "p3",
			MachineID: "m1",
			Path:      "/srv/shared",
		})
		return err
	})
	if !errors.Is(thirdErr, org.ErrCheckoutFolderHeld) {
		t.Errorf("CreateCheckout on colliding path = %v, want ErrCheckoutFolderHeld", thirdErr)
	}
}
