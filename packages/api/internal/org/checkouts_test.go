package org

import (
	"context"
	"errors"
	"testing"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/dbtest"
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
	f := afterTheCutover(t, "co_create")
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
	f := afterTheCutover(t, "co_containment")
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

func TestListCheckoutsForProjectIsScopedToTheProject(t *testing.T) {
	f := afterTheCutover(t, "co_list_project")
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
	f := afterTheCutover(t, "co_list_user")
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
	f := afterTheCutover(t, "co_delete")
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
	f := afterTheCutover(t, "co_daemon_id")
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
