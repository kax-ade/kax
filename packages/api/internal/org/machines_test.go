package org

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/dbtest"
)

func TestCreateMachineStoresTheRow(t *testing.T) {
	f := afterTheCutover(t, "mc_create")
	seedTwoWorkspaces(t, f)

	var created Machine
	f.write(t, func(ctx context.Context, s *Session) error {
		var err error
		created, err = s.CreateMachine(ctx, NewMachine{
			PublicKey: "pk-1", Name: "Laptop", OwnerUserID: "u1", WorkspaceID: "w1",
		})
		return err
	})
	if created.ID == "" || created.WorkspaceID.String != "w1" || created.Name != "Laptop" {
		t.Errorf("created = %+v", created)
	}
	if created.LastSeenAt.IsZero() {
		t.Error("lastSeenAt was not stamped; the relay stamps it at enrolment")
	}

	// A machine belonging to no workspace stores NULL, not "". That is the difference between a
	// personal machine shared directly and a machine in a workspace named "".
	f.write(t, func(ctx context.Context, s *Session) error {
		loose, err := s.CreateMachine(ctx, NewMachine{
			PublicKey: "pk-2", Name: "Personal", OwnerUserID: "u1",
		})
		if err != nil {
			return err
		}
		if loose.WorkspaceID.Valid {
			t.Errorf("workspaceId = %+v, want NULL", loose.WorkspaceID)
		}
		return nil
	})
}

// `Machine_publicKey_key` is what stops a second host claiming an identity. The enrolment route
// checks for it first and answers 409, and the constraint is the backstop for the concurrent case.
func TestCreateMachineRefusesADuplicatePublicKey(t *testing.T) {
	f := afterTheCutover(t, "mc_duplicate")
	seedTwoWorkspaces(t, f)
	dbtest.SeedMachine(t, f.dsn, "m1", "pk-1", "First", "u1", "w1")

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.CreateMachine(ctx, NewMachine{
			PublicKey: "pk-1", Name: "Impostor", OwnerUserID: "u1", WorkspaceID: "w1",
		})
		return err
	})
	if !errors.Is(err, ErrPublicKeyInUse) {
		t.Fatalf("error is %v, want ErrPublicKeyInUse", err)
	}
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."Machine"`); n != 1 {
		t.Errorf("%d machines, want 1", n)
	}
}

func TestListMachinesAndListMachinesInWorkspace(t *testing.T) {
	f := afterTheCutover(t, "mc_list")
	seedTwoWorkspaces(t, f)
	dbtest.SeedMachine(t, f.dsn, "m1", "pk1", "One", "u1", "w1")
	dbtest.SeedMachine(t, f.dsn, "m2", "pk2", "Two", "u1", "w2")
	dbtest.SeedMachine(t, f.dsn, "m3", "pk3", "Loose", "u1", "")

	all, err := f.repo.ListMachines(f.ctx)
	if err != nil {
		t.Fatalf("ListMachines: %v", err)
	}
	if len(all) != 3 {
		t.Fatalf("%d machines, want 3", len(all))
	}

	inW1, err := f.repo.ListMachinesInWorkspace(f.ctx, "w1")
	if err != nil {
		t.Fatalf("ListMachinesInWorkspace: %v", err)
	}
	if len(inW1) != 1 || inW1[0].ID != "m1" {
		t.Fatalf("machines in w1 = %+v, want only m1", inW1)
	}
}

func TestSetMachineWorkspaceAndTouchMachine(t *testing.T) {
	f := afterTheCutover(t, "mc_update")
	seedTwoWorkspaces(t, f)
	dbtest.SeedMachine(t, f.dsn, "m1", "pk1", "One", "u1", "")

	f.write(t, func(ctx context.Context, s *Session) error {
		moved, err := s.SetMachineWorkspace(ctx, "m1", "w1")
		if err != nil {
			return err
		}
		if moved.WorkspaceID.String != "w1" {
			t.Errorf("workspaceId = %+v, want w1", moved.WorkspaceID)
		}
		return nil
	})

	when := time.Now().Add(-time.Minute).Truncate(time.Millisecond)
	f.write(t, func(ctx context.Context, s *Session) error {
		return s.TouchMachine(ctx, "m1", when)
	})
	var lastSeen time.Time
	if err := fixtureConn(t, f.dsn).QueryRowContext(f.ctx,
		`SELECT "lastSeenAt" FROM public."Machine" WHERE "id" = 'm1'`).Scan(&lastSeen); err != nil {
		t.Fatalf("reading lastSeenAt: %v", err)
	}
	if !lastSeen.Equal(when.UTC()) {
		t.Errorf("lastSeenAt = %v, want %v (the column holds UTC, so the value must be converted "+
			"before it is bound)", lastSeen, when.UTC())
	}

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.SetMachineWorkspace(ctx, "nope", "w1")
		return err
	})
	if !errors.Is(err, ErrNotFound) {
		t.Errorf("error is %v, want ErrNotFound", err)
	}

	// `touchMachine` is a liveness stamp on a machine that may have been deleted mid-flight, and
	// the relay's `updateMany` reports nothing. Matching that here rather than inventing a 404 for
	// an uplink heartbeat.
	if err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		return s.TouchMachine(ctx, "nope", time.Now())
	}); err != nil {
		t.Errorf("touching a machine that does not exist: %v, want no error", err)
	}
}

// `GET /machines` evaluates `effectiveRole` per machine (`app.ts:1596`), which spec §8 names as an
// N+1 the port must not inherit. The three inputs the lattice needs -- ownership, an explicit
// share, and workspace membership -- come back joined, so the collapse happens in memory.
func TestListMachinesForUserIsOneQueryAndCarriesTheRoleInputs(t *testing.T) {
	f := afterTheCutover(t, "mc_for_user")
	seedTwoWorkspaces(t, f)
	dbtest.SeedUser(t, f.dsn, "u2", "Two", "two@example.com")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w1", "u2", "admin")
	// Owned by u2, in no workspace.
	dbtest.SeedMachine(t, f.dsn, "m_owned", "pk1", "Owned", "u2", "")
	// In u2's workspace, owned by somebody else.
	dbtest.SeedMachine(t, f.dsn, "m_workspace", "pk2", "Workspace", "u1", "w1")
	// Shared with u2 explicitly, owned by somebody else, in no workspace.
	dbtest.SeedMachine(t, f.dsn, "m_shared", "pk3", "Shared", "u1", "")
	dbtest.SeedShare(t, f.dsn, "m_shared", "u2", "observer")
	// Nothing to do with u2.
	dbtest.SeedMachine(t, f.dsn, "m_other", "pk4", "Other", "u1", "w2")

	counter := &countingQueryer{inner: f.repo.reader}
	counted := &Repository{reader: counter}

	machines, err := counted.ListMachinesForUser(f.ctx, "u2")
	if err != nil {
		t.Fatalf("ListMachinesForUser: %v", err)
	}
	if counter.queries != 1 {
		t.Errorf("%d queries for 4 machines, want 1: the read is N+1 again", counter.queries)
	}

	byID := map[string]MachineForUser{}
	for _, machine := range machines {
		byID[machine.Machine.ID] = machine
	}
	if len(byID) != 3 {
		t.Fatalf("%d machines visible to u2, want 3 (owned, workspace, shared); got %+v", len(byID), byID)
	}
	if _, leaked := byID["m_other"]; leaked {
		t.Error("a machine u2 has no relationship with was listed")
	}
	if !byID["m_owned"].Owned {
		t.Error("the ownership input is missing on the machine u2 owns")
	}
	if byID["m_shared"].ShareRole.String != "observer" {
		t.Errorf("the share input is %+v, want observer", byID["m_shared"].ShareRole)
	}
	if byID["m_workspace"].WorkspaceRole.String != "admin" {
		t.Errorf("the workspace-role input is %+v, want admin", byID["m_workspace"].WorkspaceRole)
	}
	// A share is the most specific layer and shadows everything, including ownership -- so the
	// caller needs the share input even for a machine it owns, or it will resolve the wrong role.
	if byID["m_owned"].ShareRole.Valid {
		t.Errorf("the unshared machine reported a share: %+v", byID["m_owned"].ShareRole)
	}
}

func TestListUsersIsTheWholeDirectoryOldestFirst(t *testing.T) {
	f := afterTheCutover(t, "users_list")
	dbtest.SeedUser(t, f.dsn, "u1", "One", "one@example.com")
	dbtest.SeedUser(t, f.dsn, "u2", "Two", "two@example.com")

	users, err := f.repo.ListUsers(f.ctx)
	if err != nil {
		t.Fatalf("ListUsers: %v", err)
	}
	if len(users) != 2 {
		t.Fatalf("%d users, want 2", len(users))
	}
	if users[0].ID != "u1" || users[0].DisplayName != "One" {
		t.Errorf("users[0] = %+v", users[0])
	}
}
