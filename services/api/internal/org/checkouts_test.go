package org

import (
	"context"
	"errors"
	"testing"

	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

// seedCheckoutScope builds two workspaces, each with a project and a machine, so a test can ask
// for the cross-workspace pairing.
func seedCheckoutScope(t *testing.T, f *fixture) {
	t.Helper()
	dbtest.SeedUser(t, f.dsn, "u1", "One", "one@example.com")
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Acme")
	dbtest.SeedWorkspace(t, f.dsn, "w2", "Other")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w1", "u1", "owner")
	dbtest.SeedWorkspaceProject(t, f.dsn, "p1", "w1", "Website")
	dbtest.SeedWorkspaceProject(t, f.dsn, "p2", "w2", "Theirs")
	dbtest.SeedMachine(t, f.dsn, "m1", "pk1", "Mine", "u1", "w1")
	dbtest.SeedMachine(t, f.dsn, "m2", "pk2", "Theirs", "u1", "w2")
	// A machine in no workspace at all -- the common shape of a personal machine shared directly.
	dbtest.SeedMachine(t, f.dsn, "m_loose", "pk3", "Loose", "u1", "")
}

func TestCreateCheckoutStoresTheRow(t *testing.T) {
	f := newFixture(t, "co_create")
	seedCheckoutScope(t, f)

	var created Checkout
	f.write(t, func(ctx context.Context, s *Session) error {
		var err error
		created, err = s.CreateCheckout(ctx, NewCheckout{
			ProjectID: "p1", MachineID: "m1", Path: "/src/website",
		})
		return err
	})
	if created.ID == "" || created.ProjectID != "p1" || created.MachineID != "m1" ||
		created.Path != "/src/website" {
		t.Errorf("created = %+v", created)
	}
	if created.DaemonProjectID.Valid {
		t.Error("daemonProjectId must be NULL until the daemon reports one")
	}

	found, err := f.repo.FindCheckout(f.ctx, created.ID)
	if err != nil {
		t.Fatalf("FindCheckout: %v", err)
	}
	if found.Path != "/src/website" {
		t.Errorf("found = %+v", found)
	}
	if _, err := f.repo.FindCheckout(f.ctx, "nope"); !errors.Is(err, ErrNotFound) {
		t.Errorf("error is %v, want ErrNotFound", err)
	}
}

// **The containment test.** `createCheckout` (`store-prisma.ts:1848`) inserts whatever it is
// handed; the machine/project workspace agreement is a handler check at `app.ts:1253`, which the
// authorization matrix §B.3 "Twelfth" names as one of the three store methods that look complete
// and are not.
//
// Two shapes of wrong scope, and both must be refused: a machine in a *different* workspace, and a
// machine in *no* workspace. The second is the one a naive predicate loses -- `m."workspaceId" =
// p."workspaceId"` is NULL, not true, for an unassigned machine, and a port that compared them in
// Go with two nullable strings would make `null == null` a match and attach a loose machine to any
// project that asked.
func TestCreateCheckoutRefusesAMachineFromAnotherWorkspace(t *testing.T) {
	f := newFixture(t, "co_containment")
	seedCheckoutScope(t, f)

	for _, wrong := range []struct {
		what      string
		machineID string
	}{
		{"a machine in another workspace", "m2"},
		{"a machine in no workspace", "m_loose"},
		{"a machine that does not exist", "m_ghost"},
	} {
		err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
			_, err := s.CreateCheckout(ctx, NewCheckout{
				ProjectID: "p1", MachineID: wrong.machineID, Path: "/src/elsewhere",
			})
			return err
		})
		if !errors.Is(err, ErrScopeMismatch) {
			t.Errorf("creating a checkout with %s: error is %v, want ErrScopeMismatch",
				wrong.what, err)
		}
	}
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."ProjectCheckout"`); n != 0 {
		t.Errorf("%d checkout rows were written by a refused call", n)
	}

	// And a project that does not exist is refused for the same reason -- the pairing cannot be
	// proven, so nothing is written.
	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.CreateCheckout(ctx, NewCheckout{
			ProjectID: "p_ghost", MachineID: "m1", Path: "/src/ghost",
		})
		return err
	})
	if !errors.Is(err, ErrScopeMismatch) {
		t.Errorf("creating a checkout on a project that does not exist: error is %v, want ErrScopeMismatch", err)
	}
}

// **The one-folder-one-project test** (#368). Migration 00006's partial unique index is the only
// place the rule can be kept: the daemon keeps it per machine, and the client's check is a snapshot
// comparison two racing clients both pass.
//
// The refusal has to name the holder, because the client's answer is an offer to *move* the folder
// and it needs a project to name and a checkout to delete. Both are asserted, not just the sentinel.
func TestCreateCheckoutRefusesASecondCheckoutOfOneDaemonProject(t *testing.T) {
	f := newFixture(t, "co_one_folder")
	seedCheckoutScope(t, f)
	dbtest.SeedWorkspaceProject(t, f.dsn, "p1b", "w1", "Website (fork)")

	f.write(t, func(ctx context.Context, s *Session) error {
		_, err := s.CreateCheckout(ctx, NewCheckout{
			ProjectID: "p1", MachineID: "m1", Path: "/src/website", DaemonProjectID: "dp-1",
		})
		return err
	})

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.CreateCheckout(ctx, NewCheckout{
			ProjectID: "p1b", MachineID: "m1", Path: "/src/website", DaemonProjectID: "dp-1",
		})
		return err
	})
	if !errors.Is(err, ErrCheckoutFolderHeld) {
		t.Fatalf("filing one folder under a second project: error is %v, want ErrCheckoutFolderHeld", err)
	}
	var held *CheckoutHeldError
	if !errors.As(err, &held) {
		t.Fatalf("error %v does not carry a *CheckoutHeldError, so the client cannot offer the move", err)
	}
	if !held.Named() {
		t.Fatalf("the holder is in the caller's own workspace and was not named: %+v", held)
	}
	if held.ProjectID != "p1" || held.ProjectName != "Website" || held.DaemonProjectID != "dp-1" {
		t.Errorf("held = %+v, want the p1/Website holder of dp-1", held)
	}
	// The checkout id is what the move deletes, so it has to be the holder's own -- not the id the
	// refused insert minted for itself.
	var holderID string
	if err := fixtureConn(t, f.dsn).QueryRowContext(f.ctx,
		`SELECT "id" FROM public."ProjectCheckout" WHERE "daemonProjectId" = 'dp-1'`).Scan(&holderID); err != nil {
		t.Fatalf("reading the surviving checkout: %v", err)
	}
	if held.CheckoutID != holderID {
		t.Errorf("held.CheckoutID = %q, want the holding checkout %q", held.CheckoutID, holderID)
	}

	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."ProjectCheckout"`); n != 1 {
		t.Errorf("%d checkout rows, want 1 -- the refused insert must write nothing", n)
	}
}

// The partial predicate, which is the whole reason the index is on `daemonProjectId` rather than a
// total unique index: a checkout the relay knows and the machine has not registered yet carries
// NULL, and two of those are an ordinary state rather than a collision.
//
// `addFolder.ts` depends on it directly -- it treats a checkout with `daemonProjectId === null` as
// "add the daemon side", not as a conflict -- so an index that refused the second NULL would break
// the ordinary case in the name of the rare one.
func TestCreateCheckoutAllowsManyCheckoutsWithNoDaemonProject(t *testing.T) {
	f := newFixture(t, "co_null_daemon")
	seedCheckoutScope(t, f)
	dbtest.SeedWorkspaceProject(t, f.dsn, "p1b", "w1", "Website (fork)")

	for _, target := range []struct{ project, path string }{
		{"p1", "/src/one"},
		{"p1b", "/src/two"},
		{"p1b", "/src/three"}, // distinct unregistered folders with NULL daemonProjectId still coexist
	} {
		f.write(t, func(ctx context.Context, s *Session) error {
			_, err := s.CreateCheckout(ctx, NewCheckout{
				ProjectID: target.project, MachineID: "m1", Path: target.path,
			})
			return err
		})
	}
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."ProjectCheckout"`); n != 3 {
		t.Errorf("%d checkout rows, want 3 -- a NULL daemonProjectId must not collide on distinct paths", n)
	}
	// The same (machineId, path, workspaceId) is refused even with NULL daemonProjectId (#203 §C).
	dupErr := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.CreateCheckout(ctx, NewCheckout{
			ProjectID: "p1b", MachineID: "m1", Path: "/src/one",
		})
		return err
	})
	if !errors.Is(dupErr, ErrCheckoutFolderHeld) {
		t.Errorf("duplicate (machineId, path, workspaceId) with NULL daemonProjectId = %v, want ErrCheckoutFolderHeld", dupErr)
	}
}

/*
One folder can be filed in two workspaces, and this is the case that made it necessary.

A machine can change workspace, and nothing rewrites the checkouts written before the move -- so
the same daemon project is legitimately named by a checkout in the old workspace and wanted by a
project in the new one. 00006's global index refused the second, which meant a machine that moved
could not file its own folders again; it refused *without naming the holder*, because naming a
project in another workspace is the enumeration §C-8's uniform refusals exist to prevent.

00008 scopes the index to a workspace, so the second checkout is simply allowed. Both rows stand,
and the enumeration risk is gone structurally rather than by withholding: there is no refusal left
on this path to leak a name through.
*/
func TestCreateCheckoutAllowsOneFolderInTwoWorkspaces(t *testing.T) {
	f := newFixture(t, "co_two_workspaces")
	seedCheckoutScope(t, f)

	// m1 files a folder under p1 in w1, then moves to w2, where p2 lives.
	f.write(t, func(ctx context.Context, s *Session) error {
		_, err := s.CreateCheckout(ctx, NewCheckout{
			ProjectID: "p1", MachineID: "m1", Path: "/src/website", DaemonProjectID: "dp-1",
		})
		return err
	})
	f.write(t, func(ctx context.Context, s *Session) error {
		_, err := s.SetMachineWorkspace(ctx, "m1", "w2")
		return err
	})

	if err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.CreateCheckout(ctx, NewCheckout{
			ProjectID: "p2", MachineID: "m1", Path: "/src/website", DaemonProjectID: "dp-1",
		})
		return err
	}); err != nil {
		t.Fatalf("filing one folder in a second workspace: %v", err)
	}

	if n := countRows(t, f.dsn,
		`SELECT count(*) FROM public."ProjectCheckout" WHERE "daemonProjectId" = 'dp-1'`); n != 2 {
		t.Errorf("%d checkouts name dp-1, want 2 -- one per workspace", n)
	}
	// And each row carries the workspace of the project it was filed under, which is what the index
	// is keyed on and what the composite foreign key guarantees.
	if n := countRows(t, f.dsn,
		`SELECT count(DISTINCT "workspaceId") FROM public."ProjectCheckout" WHERE "daemonProjectId" = 'dp-1'`,
	); n != 2 {
		t.Errorf("dp-1's checkouts span %d workspaces, want 2 -- each row carries its project's own", n)
	}
}

// The refusals must stay distinguishable. A conflict that reported ErrScopeMismatch would answer
// 400 `machine not in this workspace` for a machine that is very much in it, and the client would
// never offer the move.
func TestCreateCheckoutStillReportsAScopeMismatchWithADaemonProjectID(t *testing.T) {
	f := newFixture(t, "co_scope_vs_held")
	seedCheckoutScope(t, f)

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.CreateCheckout(ctx, NewCheckout{
			ProjectID: "p1", MachineID: "m2", Path: "/src/elsewhere", DaemonProjectID: "dp-unheld",
		})
		return err
	})
	if !errors.Is(err, ErrScopeMismatch) {
		t.Errorf("error is %v, want ErrScopeMismatch -- nothing holds dp-unheld", err)
	}
	if errors.Is(err, ErrCheckoutFolderHeld) {
		t.Errorf("error is %v, which also reads as a folder collision", err)
	}
}

func TestListCheckoutsForProjectIsScopedToTheProject(t *testing.T) {
	f := newFixture(t, "co_list_project")
	seedCheckoutScope(t, f)
	dbtest.SeedCheckout(t, f.dsn, "c1", "p1", "m1", "/one", "")
	dbtest.SeedCheckout(t, f.dsn, "c2", "p1", "m1", "/two", "dp2")
	dbtest.SeedCheckout(t, f.dsn, "c3", "p2", "m2", "/three", "")

	checkouts, err := f.repo.ListCheckoutsForProject(f.ctx, "p1")
	if err != nil {
		t.Fatalf("ListCheckoutsForProject: %v", err)
	}
	if len(checkouts) != 2 {
		t.Fatalf("%d checkouts, want 2", len(checkouts))
	}
	if checkouts[1].DaemonProjectID.String != "dp2" {
		t.Errorf("daemonProjectId = %+v, want dp2", checkouts[1].DaemonProjectID)
	}
}

// `GET /checkouts` is "every checkout in every workspace I belong to", and the membership test is
// the authorization: a checkout in a workspace the caller has left must not appear.
func TestListCheckoutsForUserFollowsWorkspaceMembership(t *testing.T) {
	f := newFixture(t, "co_list_user")
	seedCheckoutScope(t, f)
	dbtest.SeedCheckout(t, f.dsn, "c1", "p1", "m1", "/mine", "")
	dbtest.SeedCheckout(t, f.dsn, "c2", "p2", "m2", "/theirs", "")

	rows, err := f.repo.ListCheckoutsForUser(f.ctx, "u1")
	if err != nil {
		t.Fatalf("ListCheckoutsForUser: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("%d checkouts, want 1 -- u1 belongs to w1 only", len(rows))
	}
	if rows[0].Checkout.ID != "c1" || rows[0].ProjectName != "Website" || rows[0].WorkspaceID != "w1" {
		t.Errorf("row = %+v, want the w1 checkout carrying its project name and workspace", rows[0])
	}

	// A user who belongs to nothing sees nothing.
	dbtest.SeedUser(t, f.dsn, "u_outsider", "Outsider", "out@example.com")
	rows, err = f.repo.ListCheckoutsForUser(f.ctx, "u_outsider")
	if err != nil {
		t.Fatalf("ListCheckoutsForUser: %v", err)
	}
	if len(rows) != 0 {
		t.Errorf("a non-member saw %d checkouts, want 0", len(rows))
	}
}

func TestDeleteCheckoutReturnsTheRowItDeleted(t *testing.T) {
	f := newFixture(t, "co_delete")
	seedCheckoutScope(t, f)
	dbtest.SeedCheckout(t, f.dsn, "c1", "p1", "m1", "/mine", "")

	f.write(t, func(ctx context.Context, s *Session) error {
		deleted, err := s.DeleteCheckout(ctx, "c1")
		if err != nil {
			return err
		}
		// The route emits an `org` event naming the project, and reads it off this row: the
		// checkout is gone by the time the event is built, so a delete that returned only `ok`
		// would leave the handler with nothing to name.
		if deleted.ProjectID != "p1" || deleted.Path != "/mine" {
			t.Errorf("deleted = %+v, want the row as it was", deleted)
		}
		return nil
	})
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."ProjectCheckout"`); n != 0 {
		t.Errorf("%d checkout rows survived", n)
	}

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.DeleteCheckout(ctx, "c1")
		return err
	})
	if !errors.Is(err, ErrNotFound) {
		t.Errorf("deleting it twice: error is %v, want ErrNotFound", err)
	}
}

func TestSetCheckoutDaemonProjectID(t *testing.T) {
	f := newFixture(t, "co_daemon_id")
	seedCheckoutScope(t, f)
	dbtest.SeedCheckout(t, f.dsn, "c1", "p1", "m1", "/mine", "")

	f.write(t, func(ctx context.Context, s *Session) error {
		updated, err := s.SetCheckoutDaemonProjectID(ctx, "c1", "daemon-project-7")
		if err != nil {
			return err
		}
		if updated.DaemonProjectID.String != "daemon-project-7" {
			t.Errorf("daemonProjectId = %+v", updated.DaemonProjectID)
		}
		return nil
	})

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.SetCheckoutDaemonProjectID(ctx, "nope", "x")
		return err
	})
	if !errors.Is(err, ErrNotFound) {
		t.Errorf("error is %v, want ErrNotFound", err)
	}
}

// The second writer of `daemonProjectId` breaches the same index, and must report the same
// outcome. No route reaches this method today; the point is that whichever route does reaches a
// method that already answers, rather than one that 500s on a rule the neighbour enforces.
func TestSetCheckoutDaemonProjectIDRefusesADaemonProjectAnotherCheckoutHolds(t *testing.T) {
	f := newFixture(t, "co_daemon_id_held")
	seedCheckoutScope(t, f)
	dbtest.SeedCheckout(t, f.dsn, "c1", "p1", "m1", "/one", "dp-1")
	dbtest.SeedCheckout(t, f.dsn, "c2", "p1", "m1", "/two", "")

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.SetCheckoutDaemonProjectID(ctx, "c2", "dp-1")
		return err
	})
	if !errors.Is(err, ErrCheckoutFolderHeld) {
		t.Fatalf("error is %v, want ErrCheckoutFolderHeld", err)
	}
	if n := countRows(t, f.dsn,
		`SELECT count(*) FROM public."ProjectCheckout" WHERE "daemonProjectId" = 'dp-1'`); n != 1 {
		t.Errorf("%d checkouts name dp-1, want 1", n)
	}
}
