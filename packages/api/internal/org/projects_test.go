package org

import (
	"context"
	"errors"
	"testing"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/dbtest"
)

// `relay/pgstore.go:155`'s FindProjectWorkspace answers with the workspace id alone, which is
// enough for the room lattice and not for `GET /projects/:id`. Spec §2.2 names it one of the two
// partial ports that must be widened before the routes move, so the whole row comes back here.
func TestFindWorkspaceProjectReturnsTheWholeRow(t *testing.T) {
	f := afterTheCutover(t, "proj_find")
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Acme")
	dbtest.SeedWorkspaceProject(t, f.dsn, "p1", "w1", "Website")

	project, err := f.repo.FindWorkspaceProject(f.ctx, "p1")
	if err != nil {
		t.Fatalf("FindWorkspaceProject: %v", err)
	}
	if project.ID != "p1" || project.WorkspaceID != "w1" || project.Name != "Website" {
		t.Errorf("project = %+v, want the whole row", project)
	}
	if project.CreatedAt.IsZero() {
		t.Error("createdAt is missing; `GET /projects/:id` serves it")
	}

	if _, err := f.repo.FindWorkspaceProject(f.ctx, "nope"); !errors.Is(err, ErrNotFound) {
		t.Errorf("error is %v, want ErrNotFound", err)
	}
}

func TestCreateAndListWorkspaceProjects(t *testing.T) {
	f := afterTheCutover(t, "proj_create")
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Acme")
	dbtest.SeedWorkspace(t, f.dsn, "w2", "Other")
	dbtest.SeedWorkspaceProject(t, f.dsn, "p_other", "w2", "Not mine")

	f.write(t, func(ctx context.Context, s *Session) error {
		first, err := s.CreateWorkspaceProject(ctx, "w1", "Website")
		if err != nil {
			return err
		}
		if first.ID == "" || first.WorkspaceID != "w1" {
			t.Errorf("created = %+v", first)
		}
		_, err = s.CreateWorkspaceProject(ctx, "w1", "API")
		return err
	})

	projects, err := f.repo.ListWorkspaceProjects(f.ctx, "w1")
	if err != nil {
		t.Fatalf("ListWorkspaceProjects: %v", err)
	}
	if len(projects) != 2 {
		t.Fatalf("%d projects, want 2", len(projects))
	}
	if projects[0].Name != "Website" || projects[1].Name != "API" {
		t.Errorf("projects came back as %q,%q; the list is ordered by createdAt ascending",
			projects[0].Name, projects[1].Name)
	}
	for _, project := range projects {
		if project.WorkspaceID != "w1" {
			t.Errorf("the list leaked project %q from workspace %q", project.ID, project.WorkspaceID)
		}
	}
}

// Deleting a project unlinks its sessions and deletes its checkouts and members. Same shape as
// the workspace cascade and the same reason: a `WorkspaceProjectMember` row surviving its project
// is an access grant nothing lists.
func TestDeleteWorkspaceProjectClearsEveryTableItTouches(t *testing.T) {
	f := afterTheCutover(t, "proj_delete")
	seedProjectWithEverything(t, f)

	f.write(t, func(ctx context.Context, s *Session) error {
		return s.DeleteWorkspaceProject(ctx, "p1")
	})

	for _, check := range []struct {
		what      string
		statement string
	}{
		{"project", `SELECT count(*) FROM public."WorkspaceProject" WHERE "id" = 'p1'`},
		{"project members", `SELECT count(*) FROM public."WorkspaceProjectMember" WHERE "projectId" = 'p1'`},
		{"checkouts", `SELECT count(*) FROM public."ProjectCheckout" WHERE "projectId" = 'p1'`},
		{"sessions still in the project", `SELECT count(*) FROM public."Session" WHERE "projectId" = 'p1'`},
	} {
		if n := countRows(t, f.dsn, check.statement); n != 0 {
			t.Errorf("%d %s survived the delete, want 0", n, check.what)
		}
	}
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."Session" WHERE "id" = 's1'`); n != 1 {
		t.Error("the session was deleted with its project; it must only be unlinked")
	}
	// The sibling project is untouched.
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."ProjectCheckout" WHERE "projectId" = 'p2'`); n != 1 {
		t.Errorf("the sibling project lost its checkout (%d rows, want 1)", n)
	}
}

func TestDeleteWorkspaceProjectReportsAMissingProjectAsNotFound(t *testing.T) {
	f := afterTheCutover(t, "proj_delete_missing")

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		return s.DeleteWorkspaceProject(ctx, "nope")
	})
	if !errors.Is(err, ErrNotFound) {
		t.Errorf("error is %v, want ErrNotFound", err)
	}
}

// The project cascade is one transaction too. The trigger fails the project delete, which runs
// last, so every earlier step has already committed if they are not one unit.
func TestAFailedProjectDeleteLeavesNothingBehind(t *testing.T) {
	f := afterTheCutover(t, "proj_delete_fails")
	seedProjectWithEverything(t, f)
	refuseDeletesOn(t, f.dsn, "WorkspaceProject")

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		return s.DeleteWorkspaceProject(ctx, "p1")
	})
	if err == nil {
		t.Fatal("the delete must fail; the trigger refuses it")
	}

	for _, check := range []struct {
		what      string
		statement string
	}{
		{"project member", `SELECT count(*) FROM public."WorkspaceProjectMember" WHERE "projectId" = 'p1'`},
		{"checkout", `SELECT count(*) FROM public."ProjectCheckout" WHERE "projectId" = 'p1'`},
		{"session link", `SELECT count(*) FROM public."Session" WHERE "projectId" = 'p1'`},
	} {
		if n := countRows(t, f.dsn, check.statement); n != 1 {
			t.Errorf("a failed delete left %d %s rows, want the 1 it started with: the cascade is "+
				"not one transaction", n, check.what)
		}
	}
}

// seedProjectWithEverything builds a project carrying a row in every table its delete touches,
// plus a sibling project whose rows must survive.
func seedProjectWithEverything(t *testing.T, f *fixture) {
	t.Helper()
	dbtest.SeedUser(t, f.dsn, "u1", "One", "one@example.com")
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Acme")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w1", "u1", "owner")
	dbtest.SeedWorkspaceProject(t, f.dsn, "p1", "w1", "Doomed")
	dbtest.SeedWorkspaceProject(t, f.dsn, "p2", "w1", "Sibling")
	dbtest.SeedProjectMember(t, f.dsn, "p1", "u1", "admin")
	dbtest.SeedMachine(t, f.dsn, "m1", "pk1", "Machine one", "u1", "w1")
	dbtest.SeedSession(t, f.dsn, "s1", "m1", "p1")
	dbtest.SeedCheckout(t, f.dsn, "c1", "p1", "m1", "/src/one", "")
	dbtest.SeedCheckout(t, f.dsn, "c2", "p2", "m1", "/src/two", "")
}

// --- project members --------------------------------------------------------------------

func TestUpsertAndRemoveProjectMember(t *testing.T) {
	f := afterTheCutover(t, "pm_upsert")
	dbtest.SeedUser(t, f.dsn, "u1", "One", "one@example.com")
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Acme")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w1", "u1", "member")
	dbtest.SeedWorkspaceProject(t, f.dsn, "p1", "w1", "Website")

	f.write(t, func(ctx context.Context, s *Session) error {
		member, err := s.UpsertProjectMember(ctx, "p1", "u1", RoleViewer)
		if err != nil {
			return err
		}
		if member.Role != RoleViewer {
			t.Errorf("role %q, want %q", member.Role, RoleViewer)
		}
		member, err = s.UpsertProjectMember(ctx, "p1", "u1", RoleAdmin)
		if err != nil {
			return err
		}
		if member.Role != RoleAdmin {
			t.Errorf("role %q after the second upsert, want %q", member.Role, RoleAdmin)
		}
		return nil
	})

	f.write(t, func(ctx context.Context, s *Session) error {
		return s.RemoveProjectMember(ctx, "p1", "u1")
	})
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."WorkspaceProjectMember"`); n != 0 {
		t.Errorf("%d project-member rows survived the removal", n)
	}

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		return s.RemoveProjectMember(ctx, "p1", "u1")
	})
	if !errors.Is(err, ErrNotFound) {
		t.Errorf("removing an absent project member: error is %v, want ErrNotFound", err)
	}
}

// **A containment test, and a fourth member of §B.3 "Twelfth" that the matrix does not list**
// because b2ea0d5 added the guard after it was written: `USER_NOT_IN_WORKSPACE` at `app.ts:1386`
// is the only thing stopping a project admin granting project read/write to a user who belongs to
// no workspace at all, and `upsertProjectMember` inserts whatever it is handed.
//
// That grant is #102's escalation: the user holds `canRead`/`canWrite` on the project while being
// invisible in `GET /workspaces/:id/members` and absent from their own `GET /org`. Leaving the
// guard in the handler is worth little when RemoveWorkspaceMember already carries the other half
// of the same invariant -- a cascade that sweeps these rows up is undone by an insert side that
// can put back a row which never had a membership.
func TestUpsertProjectMemberRefusesAUserOutsideTheProjectsWorkspace(t *testing.T) {
	f := afterTheCutover(t, "pm_containment")
	dbtest.SeedUser(t, f.dsn, "u_member", "Member", "m@example.com")
	dbtest.SeedUser(t, f.dsn, "u_outsider", "Outsider", "o@example.com")
	dbtest.SeedUser(t, f.dsn, "u_elsewhere", "Elsewhere", "e@example.com")
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Acme")
	dbtest.SeedWorkspace(t, f.dsn, "w2", "Other")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w1", "u_member", "member")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w2", "u_elsewhere", "admin")
	dbtest.SeedWorkspaceProject(t, f.dsn, "p1", "w1", "Website")

	for _, refused := range []struct {
		what   string
		userID string
	}{
		{"a user in no workspace at all", "u_outsider"},
		{"a user who belongs to another workspace", "u_elsewhere"},
		{"a user that does not exist", "u_ghost"},
	} {
		err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
			_, err := s.UpsertProjectMember(ctx, "p1", refused.userID, RoleAdmin)
			return err
		})
		if !errors.Is(err, ErrScopeMismatch) {
			t.Errorf("granting a project role to %s: error is %v, want ErrScopeMismatch",
				refused.what, err)
		}
	}
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."WorkspaceProjectMember"`); n != 0 {
		t.Errorf("%d project-member rows were written by a refused call", n)
	}

	// A project that does not exist is refused for the same reason: the pairing cannot be proven.
	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.UpsertProjectMember(ctx, "p_ghost", "u_member", RoleAdmin)
		return err
	})
	if !errors.Is(err, ErrScopeMismatch) {
		t.Errorf("granting a role on a project that does not exist: error is %v, want ErrScopeMismatch", err)
	}

	// The workspace member is admitted, so the refusals above are containment and not an
	// unconditional failure.
	f.write(t, func(ctx context.Context, s *Session) error {
		_, err := s.UpsertProjectMember(ctx, "p1", "u_member", RoleAdmin)
		return err
	})
}

// The second of the two N+1 reads spec §8 names (`app.ts:1321-1326`).
func TestListProjectMembersIsOneQuery(t *testing.T) {
	f := afterTheCutover(t, "pm_n_plus_one")
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Acme")
	dbtest.SeedWorkspaceProject(t, f.dsn, "p1", "w1", "Website")
	for _, id := range []string{"u1", "u2", "u3"} {
		dbtest.SeedUser(t, f.dsn, id, "User "+id, id+"@example.com")
		dbtest.SeedProjectMember(t, f.dsn, "p1", id, "member")
	}

	counter := &countingQueryer{inner: f.repo.reader}
	counted := &Repository{reader: counter}

	members, err := counted.ListProjectMembers(f.ctx, "p1")
	if err != nil {
		t.Fatalf("ListProjectMembers: %v", err)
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
