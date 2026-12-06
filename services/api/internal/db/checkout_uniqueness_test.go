package db

import (
	"context"
	"database/sql"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

// Migration 00006, exercised the only way it can be: from the version before it.
//
// The de-duplication runs once, against whatever `public."ProjectCheckout"` held when the
// migration was applied, and a database at head has already had it run. So these tests migrate to
// 00005, put the duplicates in by hand -- the state a live database is in, and one the schema at
// head no longer permits -- and then migrate the rest of the way.
//
// A test that migrated to head first could only ever check that the index exists, which is the
// half that cannot fail silently. The half that can is *which* row it kept.

// beforeCheckoutUniqueness is the version immediately before 00006.
//
// A literal rather than `head - 1`: counting from the end is what made
// TestGooseBaselineDownDropsEverythingItCreated revert the wrong migration when 00004 landed, and
// naming the boundary means a migration added after this one cannot silently change what is being
// tested here.
const beforeCheckoutUniqueness int64 = 5

// seedCheckoutDuplicates brings a database to 00005 and fills it with the four shapes the
// de-duplication has to tell apart. Returns the open connection so a caller can keep reading.
func seedCheckoutDuplicates(t *testing.T, database *DB, ctx context.Context, dsn string) *sql.DB {
	t.Helper()
	if err := database.migrate(ctx, beforeCheckoutUniqueness); err != nil {
		t.Fatalf("migrate to %d: %v", beforeCheckoutUniqueness, err)
	}

	dbtest.SeedUser(t, dsn, "u1", "One", "one@example.com")
	dbtest.SeedWorkspace(t, dsn, "w1", "Acme")
	dbtest.SeedWorkspaceProject(t, dsn, "p1", "w1", "Website")
	dbtest.SeedWorkspaceProject(t, dsn, "p2", "w1", "Website (fork)")
	dbtest.SeedMachine(t, dsn, "m1", "pk1", "Mine", "u1", "w1")

	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("opening a seeding connection: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })

	base := time.Date(2026, 8, 1, 12, 0, 0, 0, time.UTC)
	rows := []struct {
		id, project, path, daemonProject string
		createdAt                        time.Time
	}{
		// Three checkouts of one folder, distinguishable by time. The oldest survives.
		{"c_dp1_oldest", "p1", "/src/website", "dp-1", base},
		{"c_dp1_middle", "p2", "/src/website", "dp-1", base.Add(time.Hour)},
		{"c_dp1_newest", "p2", "/src/website", "dp-1", base.Add(2 * time.Hour)},

		// Two with the **identical** timestamp, which is not a contrived case: `createdAt` is
		// `timestamp(3) DEFAULT CURRENT_TIMESTAMP`, `CURRENT_TIMESTAMP` is the transaction's start
		// time, and the column truncates to milliseconds. Only the primary key can break this, and
		// `c_dp2_a` < `c_dp2_b`, so `c_dp2_a` is the defined winner.
		{"c_dp2_b", "p2", "/src/api", "dp-2", base},
		{"c_dp2_a", "p1", "/src/api", "dp-2", base},

		// Not a duplicate: one row for its daemon project.
		{"c_dp3", "p1", "/src/docs", "dp-3", base},

		// Two checkouts with no daemon project. The index is partial, so neither is a duplicate of
		// the other -- and this pair is the reason the predicate exists.
		{"c_null_a", "p1", "/src/unregistered", "", base},
		{"c_null_b", "p2", "/src/unregistered", "", base},
	}
	for _, row := range rows {
		var daemonProject any
		if row.daemonProject != "" {
			daemonProject = row.daemonProject
		}
		if _, err := conn.ExecContext(ctx,
			`INSERT INTO public."ProjectCheckout"
			   ("id", "projectId", "machineId", "path", "daemonProjectId", "createdAt")
			 VALUES ($1, $2, 'm1', $3, $4, $5)`,
			row.id, row.project, row.path, daemonProject, row.createdAt); err != nil {
			t.Fatalf("seeding checkout %s: %v", row.id, err)
		}
	}

	// A session on one of the doomed rows. `Session_checkoutId_fkey` is ON DELETE SET NULL, so
	// this is what the owner's "drop the rest" decision costs, and it is asserted rather than
	// discovered later.
	dbtest.SeedSession(t, dsn, "s1", "m1", "p2")
	if _, err := conn.ExecContext(ctx,
		`UPDATE public."Session" SET "checkoutId" = 'c_dp1_newest' WHERE "id" = 's1'`); err != nil {
		t.Fatalf("pointing a session at a duplicate: %v", err)
	}
	return conn
}

func TestMigration00006KeepsTheOldestCheckoutOfEachDaemonProject(t *testing.T) {
	database, dsn := openTestDB(t, "checkout_dedup")
	ctx := testContext(t)
	conn := seedCheckoutDuplicates(t, database, ctx, dsn)

	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate to head over duplicates: %v\nA 23505 here is the de-duplication "+
			"failing to leave one row per daemonProjectId before the index is created.", err)
	}

	survivors := checkoutIDs(t, conn, ctx)
	want := []string{"c_dp1_oldest", "c_dp2_a", "c_dp3", "c_null_a", "c_null_b"}
	if len(survivors) != len(want) {
		t.Fatalf("survivors = %v, want %v", survivors, want)
	}
	for i, id := range want {
		if survivors[i] != id {
			t.Errorf("survivors = %v, want %v", survivors, want)
			break
		}
	}

	// The session survives its checkout, minus the pointer.
	var checkoutID sql.NullString
	var projectID sql.NullString
	if err := conn.QueryRowContext(ctx,
		`SELECT "checkoutId", "projectId" FROM public."Session" WHERE "id" = 's1'`,
	).Scan(&checkoutID, &projectID); err != nil {
		t.Fatalf("reading the session: %v", err)
	}
	if checkoutID.Valid {
		t.Errorf("Session.checkoutId = %q; the checkout it named was deleted and the foreign key "+
			"is ON DELETE SET NULL", checkoutID.String)
	}
	if projectID.String != "p2" {
		t.Errorf("Session.projectId = %+v, want p2 -- a separate column, and the migration must "+
			"not touch it", projectID)
	}
}

// The index itself: unique, partial, and on the column the rule is expressed in.
//
// Read from `pg_indexes` rather than inferred from the migration text, because "the migration ran"
// and "the constraint exists in the shape the store leans on" are different claims -- a
// non-unique index would let every duplicate back in while leaving `goose status` perfectly happy.
func TestMigration00006CreatesAPartialUniqueIndex(t *testing.T) {
	database, dsn := openTestDB(t, "checkout_unique_index")
	ctx := testContext(t)
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("opening a connection: %v", err)
	}
	defer func() { _ = conn.Close() }()

	var definition string
	if err := conn.QueryRowContext(ctx,
		`SELECT indexdef FROM pg_indexes
		  WHERE schemaname = 'public' AND tablename = 'ProjectCheckout'
		    AND indexname = 'ProjectCheckout_daemonProjectId_workspaceId_key'`).Scan(&definition); err != nil {
		t.Fatalf("reading the index definition: %v\nMigration 00008 is what creates it, replacing "+
			"the global index 00006 added.", err)
	}
	const want = `CREATE UNIQUE INDEX "ProjectCheckout_daemonProjectId_workspaceId_key" ` +
		`ON public."ProjectCheckout" USING btree ("daemonProjectId", "workspaceId") ` +
		`WHERE ("daemonProjectId" IS NOT NULL)`
	if definition != want {
		t.Errorf("indexdef = %q,\nwant           %q\n"+
			"UNIQUE is what makes the rule an invariant, the WHERE is what keeps a checkout the "+
			"machine has not registered yet legal, and `workspaceId` is what scopes the rule to one "+
			"workspace instead of the whole relay.", definition, want)
	}
}

// And the behaviour the index buys, at the level of the table: a second row naming one daemon
// project is refused, and any number of rows naming none are not.
//
// Asserted here as well as in internal/org because the two answer different questions. This one is
// "the database refuses it"; the store's is "the refusal arrives as an answer the route can use".
// The first still holds if the store is rewritten.
func TestMigration00006RefusesASecondCheckoutOfOneDaemonProject(t *testing.T) {
	database, dsn := openTestDB(t, "checkout_unique_behaviour")
	ctx := testContext(t)
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	dbtest.SeedUser(t, dsn, "u1", "One", "one@example.com")
	dbtest.SeedWorkspace(t, dsn, "w1", "Acme")
	dbtest.SeedWorkspaceProject(t, dsn, "p1", "w1", "Website")
	dbtest.SeedWorkspaceProject(t, dsn, "p2", "w1", "Website (fork)")
	dbtest.SeedMachine(t, dsn, "m1", "pk1", "Mine", "u1", "w1")
	dbtest.SeedCheckout(t, dsn, "c1", "p1", "m1", "/src/website", "dp-1")
	dbtest.SeedCheckout(t, dsn, "c_null_a", "p1", "m1", "/src/unregistered", "")

	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("opening a connection: %v", err)
	}
	defer func() { _ = conn.Close() }()

	if _, err := conn.ExecContext(ctx,
		`INSERT INTO public."ProjectCheckout" ("id", "projectId", "machineId", "path", "daemonProjectId", "workspaceId")
		 SELECT 'c2', 'p2', 'm1', '/src/website', 'dp-1', p."workspaceId"
		   FROM public."WorkspaceProject" p WHERE p."id" = 'p2'`); err == nil {
		t.Error("a second checkout of daemon project dp-1 in the same workspace was accepted; one " +
			"folder is back to belonging to two projects inside one workspace")
	}

	// The same insert with no daemon project is legal for distinct paths, twice over.
	// (Duplicate (machineId, path, workspaceId) is now refused by migration 00027.)
	if _, err := conn.ExecContext(ctx,
		`INSERT INTO public."ProjectCheckout" ("id", "projectId", "machineId", "path", "workspaceId")
		 SELECT 'c_null_b', 'p2', 'm1', '/src/unregistered-2', p."workspaceId"
		   FROM public."WorkspaceProject" p WHERE p."id" = 'p2'`); err != nil {
		t.Errorf("a second checkout with no daemonProjectId was refused: %v\nThe index must be "+
			"partial: a checkout the machine has not registered yet is an ordinary state.", err)
	}
}

// checkoutIDs lists the surviving checkout ids in a stable order.
func checkoutIDs(t *testing.T, conn *sql.DB, ctx context.Context) []string {
	t.Helper()
	rows, err := conn.QueryContext(ctx,
		`SELECT "id" FROM public."ProjectCheckout" ORDER BY "id"`)
	if err != nil {
		t.Fatalf("listing checkouts: %v", err)
	}
	defer func() { _ = rows.Close() }()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			t.Fatalf("scanning a checkout id: %v", err)
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterating checkouts: %v", err)
	}
	return ids
}
