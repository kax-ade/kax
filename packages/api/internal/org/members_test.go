package org

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/dbtest"
)

// `upsertWorkspaceMember` is the manager's route: it may change a role that already exists. That
// is exactly what makes it the wrong method for a redeemed credential, which is why
// AddWorkspaceMemberIfAbsent exists beside it.
func TestUpsertWorkspaceMemberRewritesAnExistingRole(t *testing.T) {
	f := afterTheCutover(t, "wm_upsert")
	dbtest.SeedUser(t, f.dsn, "u1", "One", "one@example.com")
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Acme")

	f.write(t, func(ctx context.Context, s *Session) error {
		member, err := s.UpsertWorkspaceMember(ctx, "w1", "u1", RoleViewer)
		if err != nil {
			return err
		}
		if member.Role != RoleViewer {
			t.Errorf("role %q, want %q", member.Role, RoleViewer)
		}
		return nil
	})
	f.write(t, func(ctx context.Context, s *Session) error {
		member, err := s.UpsertWorkspaceMember(ctx, "w1", "u1", RoleAdmin)
		if err != nil {
			return err
		}
		if member.Role != RoleAdmin {
			t.Errorf("role %q, want %q: this is the route that is allowed to change a role", member.Role, RoleAdmin)
		}
		return nil
	})
}

// The redemption paths' method. A bearer credential must never *rewrite* a role: upserting let a
// stale `admin` key re-promote someone who had been demoted, and let a `viewer` key handed to the
// workspace owner demote them. One statement, so two concurrent redemptions cannot race either.
func TestAddWorkspaceMemberIfAbsentNeverRewritesARole(t *testing.T) {
	f := afterTheCutover(t, "wm_if_absent")
	dbtest.SeedUser(t, f.dsn, "u1", "One", "one@example.com")
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Acme")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w1", "u1", "owner")

	f.write(t, func(ctx context.Context, s *Session) error {
		member, err := s.AddWorkspaceMemberIfAbsent(ctx, "w1", "u1", RoleViewer)
		if err != nil {
			return err
		}
		if member.Role != RoleOwner {
			t.Errorf("role %q, want the role they already held (%q): a redeemed credential may "+
				"not demote the workspace owner", member.Role, RoleOwner)
		}
		return nil
	})

	// And it does insert when there is nothing there.
	dbtest.SeedUser(t, f.dsn, "u2", "Two", "two@example.com")
	f.write(t, func(ctx context.Context, s *Session) error {
		member, err := s.AddWorkspaceMemberIfAbsent(ctx, "w1", "u2", RoleMember)
		if err != nil {
			return err
		}
		if member.Role != RoleMember {
			t.Errorf("role %q, want %q", member.Role, RoleMember)
		}
		return nil
	})
}

// Removing a workspace member drops their project-member rows in that workspace too (#102, added
// to the relay in b2ea0d5). A project-member row is an override of a workspace role, not a grant
// that stands on its own: one left behind keeps handing a departed user read and write on the
// project while they are absent from every member list that could show it.
func TestRemoveWorkspaceMemberAlsoDropsTheirProjectRows(t *testing.T) {
	f := afterTheCutover(t, "wm_remove")
	dbtest.SeedUser(t, f.dsn, "u1", "One", "one@example.com")
	dbtest.SeedUser(t, f.dsn, "u2", "Two", "two@example.com")
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Acme")
	dbtest.SeedWorkspace(t, f.dsn, "w2", "Other")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w1", "u1", "member")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w2", "u1", "member")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w1", "u2", "member")
	dbtest.SeedWorkspaceProject(t, f.dsn, "p1", "w1", "Here")
	dbtest.SeedWorkspaceProject(t, f.dsn, "p2", "w2", "Elsewhere")
	dbtest.SeedProjectMember(t, f.dsn, "p1", "u1", "admin")
	dbtest.SeedProjectMember(t, f.dsn, "p2", "u1", "admin")
	dbtest.SeedProjectMember(t, f.dsn, "p1", "u2", "admin")

	f.write(t, func(ctx context.Context, s *Session) error {
		removed, err := s.RemoveWorkspaceMember(ctx, "w1", "u1")
		if err != nil {
			return err
		}
		if !removed {
			t.Error("removed = false for a member who was there")
		}
		return nil
	})

	if n := countRows(t, f.dsn,
		`SELECT count(*) FROM public."WorkspaceMember" WHERE "workspaceId" = 'w1' AND "userId" = 'u1'`); n != 0 {
		t.Errorf("the membership survived (%d rows)", n)
	}
	if n := countRows(t, f.dsn,
		`SELECT count(*) FROM public."WorkspaceProjectMember" WHERE "projectId" = 'p1' AND "userId" = 'u1'`); n != 0 {
		t.Errorf("the leaver kept a project-member row in the workspace they left (%d rows): "+
			"that is the #102 escalation reached by leaving instead of by joining", n)
	}
	// Scoped to the workspace: their membership of another workspace's project is untouched.
	if n := countRows(t, f.dsn,
		`SELECT count(*) FROM public."WorkspaceProjectMember" WHERE "projectId" = 'p2' AND "userId" = 'u1'`); n != 1 {
		t.Errorf("removing a member from one workspace deleted their project rows in another (%d rows, want 1)", n)
	}
	// And scoped to the user.
	if n := countRows(t, f.dsn,
		`SELECT count(*) FROM public."WorkspaceProjectMember" WHERE "projectId" = 'p1' AND "userId" = 'u2'`); n != 1 {
		t.Errorf("removing one member deleted another member's project row (%d rows, want 1)", n)
	}
}

// A missing membership is `false`, not an error -- and the difference is load-bearing rather than
// stylistic. An orphaned project-member row (the #102 escalation state: a project grant whose
// workspace membership has already gone) is swept up by this call, and it is the *only* call that
// can sweep it up. An ErrNotFound would make Writer.Do roll that cleanup back, so the one method
// able to remove an invisible grant would be the one guaranteed not to.
func TestRemoveWorkspaceMemberCleansOrphanProjectRowsWithNoMembershipToRemove(t *testing.T) {
	f := afterTheCutover(t, "wm_remove_orphan")
	dbtest.SeedUser(t, f.dsn, "u1", "One", "one@example.com")
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Acme")
	dbtest.SeedWorkspaceProject(t, f.dsn, "p1", "w1", "Here")
	// A project grant with no workspace membership behind it.
	dbtest.SeedProjectMember(t, f.dsn, "p1", "u1", "admin")

	f.write(t, func(ctx context.Context, s *Session) error {
		removed, err := s.RemoveWorkspaceMember(ctx, "w1", "u1")
		if err != nil {
			return err
		}
		if removed {
			t.Error("removed = true, but there was no membership to remove")
		}
		return nil
	})
	if n := countRows(t, f.dsn,
		`SELECT count(*) FROM public."WorkspaceProjectMember" WHERE "projectId" = 'p1' AND "userId" = 'u1'`); n != 0 {
		t.Errorf("the orphan project grant survived (%d rows): the cleanup was rolled back with "+
			"the absent membership", n)
	}
}

// Removing a member and granting them a project role must not interleave into the state both
// guards exist to prevent.
//
// Without a lock: the removal deletes the project rows; the grant reads the membership, which is
// still there because nothing has committed; the grant inserts a project role; both commit; and
// the user holds a project grant with no workspace membership -- an access grant no workspace-level
// view would ever show. Found in review.
//
// The lock makes the two serialise: the grant blocks on the membership row, and when it is released
// re-reads a row that is gone.
func TestAGrantRacingAMemberRemovalCannotLeaveAnOrphanProjectRow(t *testing.T) {
	f := afterTheCutover(t, "wm_race_grant")
	dbtest.SeedUser(t, f.dsn, "u1", "One", "one@example.com")
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Acme")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w1", "u1", "member")
	dbtest.SeedWorkspaceProject(t, f.dsn, "p1", "w1", "Here")

	removing := make(chan struct{})
	release := make(chan struct{})
	removeErr := make(chan error, 1)
	grantErr := make(chan error, 1)

	go func() {
		removeErr <- f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
			if _, err := s.RemoveWorkspaceMember(ctx, "w1", "u1"); err != nil {
				return err
			}
			close(removing)
			<-release
			return nil
		})
	}()
	<-removing

	go func() {
		grantErr <- f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
			_, err := s.UpsertProjectMember(ctx, "p1", "u1", RoleAdmin)
			return err
		})
	}()
	// Long enough for the grant to reach the membership row and block on it.
	time.Sleep(300 * time.Millisecond)
	close(release)

	if err := <-removeErr; err != nil {
		t.Fatalf("the removal failed: %v", err)
	}
	if err := <-grantErr; !errors.Is(err, ErrScopeMismatch) {
		t.Errorf("the racing grant returned %v, want ErrScopeMismatch", err)
	}
	if n := countRows(t, f.dsn,
		`SELECT count(*) FROM public."WorkspaceProjectMember" WHERE "projectId" = 'p1' AND "userId" = 'u1'`); n != 0 {
		t.Errorf("%d project-member rows survived a removal they raced: the membership row is not "+
			"locked, so both transactions decided against a state neither committed", n)
	}
}

// The cascade is one transaction. The failure is injected on the membership delete, which runs
// *after* the project rows have already gone -- so two statements in two transactions would leave
// the user a workspace member who has silently lost their project role, which is the opposite of
// the escalation and just as wrong.
func TestAFailedMemberRemovalLeavesTheProjectRowsBehind(t *testing.T) {
	f := afterTheCutover(t, "wm_remove_fails")
	dbtest.SeedUser(t, f.dsn, "u1", "One", "one@example.com")
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Acme")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w1", "u1", "member")
	dbtest.SeedWorkspaceProject(t, f.dsn, "p1", "w1", "Here")
	dbtest.SeedProjectMember(t, f.dsn, "p1", "u1", "admin")
	refuseDeletesOn(t, f.dsn, "WorkspaceMember")

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.RemoveWorkspaceMember(ctx, "w1", "u1")
		return err
	})
	if err == nil {
		t.Fatal("the removal must fail; the trigger refuses it")
	}
	if n := countRows(t, f.dsn,
		`SELECT count(*) FROM public."WorkspaceProjectMember" WHERE "projectId" = 'p1' AND "userId" = 'u1'`); n != 1 {
		t.Errorf("a failed removal already deleted the project row (%d rows, want 1): the cascade "+
			"is not one transaction", n)
	}
}

// --- the N+1 fence ---------------------------------------------------------------------------

// `GET /workspaces/:id/members` is a `findUserById` per member today (`app.ts:1016-1021`). Spec §8
// says the port must not inherit it, and "must not inherit it" is only a claim unless something
// counts. Three members, one query -- and the count is asserted rather than the shape, because a
// join written as three queries still returns the right answer.
func TestListWorkspaceMembersIsOneQuery(t *testing.T) {
	f := afterTheCutover(t, "wm_n_plus_one")
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Acme")
	for _, id := range []string{"u1", "u2", "u3"} {
		dbtest.SeedUser(t, f.dsn, id, "User "+id, id+"@example.com")
		dbtest.SeedWorkspaceMember(t, f.dsn, "w1", id, "member")
	}

	counter := &countingQueryer{inner: f.repo.reader}
	counted := &Repository{reader: counter}

	members, err := counted.ListWorkspaceMembers(f.ctx, "w1")
	if err != nil {
		t.Fatalf("ListWorkspaceMembers: %v", err)
	}
	if len(members) != 3 {
		t.Fatalf("%d members, want 3", len(members))
	}
	if members[0].DisplayName == "" {
		t.Error("the display name did not come back; the join is what removes the per-member read")
	}
	if counter.queries != 1 {
		t.Errorf("%d queries for 3 members, want 1: the read is N+1 again", counter.queries)
	}
}

// A membership naming a user row that does not exist is omitted, reproducing the relay's
// `if (user)` filter. The INNER JOIN is what does it; a LEFT JOIN would return the member with a
// blank name, which is a different response body.
//
// **The state is unreachable while the schema stands**, and that is worth recording rather than
// asserting around: `WorkspaceMember_userId_fkey` is `ON DELETE RESTRICT`, so a user cannot be
// deleted out from under a membership and a membership cannot name a user that was never there.
// The relay's `if (user)` is therefore dead code. The test drops the constraint on its own
// throwaway database to reach the branch anyway, because "equivalent to a filter that never fires"
// is only true until somebody relaxes the constraint.
func TestListWorkspaceMembersOmitsAMemberWithNoUserRow(t *testing.T) {
	f := afterTheCutover(t, "wm_orphan")
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Acme")
	dbtest.SeedUser(t, f.dsn, "u1", "One", "one@example.com")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w1", "u1", "member")

	if _, err := fixtureConn(t, f.dsn).ExecContext(f.ctx,
		`ALTER TABLE public."WorkspaceMember" DROP CONSTRAINT "WorkspaceMember_userId_fkey"`); err != nil {
		t.Fatalf("dropping the foreign key: %v", err)
	}
	dbtest.SeedWorkspaceMember(t, f.dsn, "w1", "u_ghost", "admin")

	members, err := f.repo.ListWorkspaceMembers(f.ctx, "w1")
	if err != nil {
		t.Fatalf("ListWorkspaceMembers: %v", err)
	}
	if len(members) != 1 || members[0].UserID != "u1" {
		t.Fatalf("members = %+v, want only the one with a user row", members)
	}
}
