package org

import (
	"context"
	"errors"
	"testing"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/dbtest"
)

// Creating a workspace is two rows or none: the workspace, and its creator as `owner`. A
// workspace with no owner is unreachable through every management route at once, since
// `canManage` is the guard on rename, delete, members, invites and auth keys.
func TestCreateWorkspaceMakesTheCreatorItsOwner(t *testing.T) {
	f := afterTheCutover(t, "ws_create")
	owner := dbtest.SeedUser(t, f.dsn, "u_owner", "Owner", "owner@example.com")

	var created Workspace
	f.write(t, func(ctx context.Context, s *Session) error {
		var err error
		created, err = s.CreateWorkspace(ctx, "Acme", owner)
		return err
	})

	if created.ID == "" {
		t.Fatal("CreateWorkspace returned no id; the column has no database default, so the id " +
			"is this package's to mint")
	}
	if created.Name != "Acme" {
		t.Errorf("name %q, want %q", created.Name, "Acme")
	}
	if created.CreatedAt.IsZero() {
		t.Error("createdAt was not read back from the column")
	}
	// The archive defaults are the column's, not Go's.
	if created.ArchiveEnabled || created.ArchiveRetentionDays != 0 || created.RecoveryMode != "none" {
		t.Errorf("archive defaults are %v/%d/%q, want false/0/\"none\"",
			created.ArchiveEnabled, created.ArchiveRetentionDays, created.RecoveryMode)
	}

	memberships, err := f.repo.ListWorkspacesForUser(f.ctx, owner)
	if err != nil {
		t.Fatalf("ListWorkspacesForUser: %v", err)
	}
	if len(memberships) != 1 || memberships[0].Role != RoleOwner {
		t.Fatalf("memberships = %+v, want one `owner` row", memberships)
	}
	if memberships[0].Workspace.ID != created.ID || memberships[0].Workspace.Name != "Acme" {
		t.Errorf("the membership carries workspace %+v, want the created row; "+
			"listWorkspacesForUser must return rows with roles, not ids",
			memberships[0].Workspace)
	}
}

// A failed creation leaves neither row. The membership insert is the one that can fail (a
// creator id with no `User` row), and a workspace surviving it would be the unmanageable
// workspace above.
func TestCreateWorkspaceIsAllOrNothing(t *testing.T) {
	f := afterTheCutover(t, "ws_create_atomic")

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.CreateWorkspace(ctx, "Orphan", "u_does_not_exist")
		return err
	})
	if err == nil {
		t.Fatal("creating a workspace owned by a user that does not exist must fail; " +
			"`WorkspaceMember_userId_fkey` says so")
	}
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."Workspace"`); n != 0 {
		t.Errorf("%d workspace rows survived a failed creation, want 0", n)
	}
}

func TestFindWorkspaceReportsAMissingWorkspaceAsNotFound(t *testing.T) {
	f := afterTheCutover(t, "ws_find")
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Acme")

	found, err := f.repo.FindWorkspace(f.ctx, "w1")
	if err != nil {
		t.Fatalf("FindWorkspace: %v", err)
	}
	if found.Name != "Acme" {
		t.Errorf("name %q, want %q", found.Name, "Acme")
	}

	if _, err := f.repo.FindWorkspace(f.ctx, "nope"); !errors.Is(err, ErrNotFound) {
		t.Errorf("error is %v, want ErrNotFound", err)
	}
}

// `renameWorkspace` answers null for a workspace that does not exist, which is the route's 401.
// A blind UPDATE that reported success either way would turn that into a 200 for a workspace the
// caller cannot see.
func TestRenameWorkspaceRefusesAMissingWorkspace(t *testing.T) {
	f := afterTheCutover(t, "ws_rename")
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Acme")

	f.write(t, func(ctx context.Context, s *Session) error {
		renamed, err := s.RenameWorkspace(ctx, "w1", "Acme Corp")
		if err != nil {
			return err
		}
		if renamed.Name != "Acme Corp" {
			t.Errorf("name %q, want %q", renamed.Name, "Acme Corp")
		}
		return nil
	})

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.RenameWorkspace(ctx, "nope", "Ghost")
		return err
	})
	if !errors.Is(err, ErrNotFound) {
		t.Errorf("error is %v, want ErrNotFound", err)
	}
}

// --- the delete cascade ------------------------------------------------------------------

// seedWorkspaceWithEverything builds one workspace carrying a row in every table the delete
// cascade touches, plus a second workspace whose rows must survive it.
func seedWorkspaceWithEverything(t *testing.T, f *fixture) {
	t.Helper()
	dbtest.SeedUser(t, f.dsn, "u1", "One", "one@example.com")
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Doomed")
	dbtest.SeedWorkspace(t, f.dsn, "w2", "Bystander")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w1", "u1", "owner")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w2", "u1", "owner")
	dbtest.SeedWorkspaceProject(t, f.dsn, "p1", "w1", "Doomed project")
	dbtest.SeedWorkspaceProject(t, f.dsn, "p2", "w2", "Bystander project")
	dbtest.SeedProjectMember(t, f.dsn, "p1", "u1", "admin")
	dbtest.SeedProjectMember(t, f.dsn, "p2", "u1", "admin")
	dbtest.SeedMachine(t, f.dsn, "m1", "pk1", "Machine one", "u1", "w1")
	dbtest.SeedMachine(t, f.dsn, "m2", "pk2", "Machine two", "u1", "w2")
	dbtest.SeedSession(t, f.dsn, "s1", "m1", "p1")
	dbtest.SeedSession(t, f.dsn, "s2", "m2", "p2")
	dbtest.SeedCheckout(t, f.dsn, "c1", "p1", "m1", "/src/one", "")
	dbtest.SeedCheckout(t, f.dsn, "c2", "p2", "m2", "/src/two", "")
	dbtest.SeedWorkspaceInvite(t, f.dsn, "CODE1", "w1", "member", "u1", futureTime(), "")
	dbtest.SeedWorkspaceInvite(t, f.dsn, "CODE2", "w2", "member", "u1", futureTime(), "")
	// The table the relay's cascade omits. `AuthKey_workspaceId_fkey` is ON DELETE RESTRICT, so
	// without a step for it the *whole delete* fails with 23503 -- and no test had an auth key in
	// the workspace it deleted, which is how that survived on both sides.
	dbtest.SeedAuthKey(t, f.dsn, "k1", "hash1", "w1", "u1", "member", "Key one", 5, 0, futureTime(), nil)
	dbtest.SeedAuthKey(t, f.dsn, "k2", "hash2", "w2", "u1", "member", "Key two", 5, 0, futureTime(), nil)
}

// The cascade spans eight tables and every one of them is checked, because the failure mode of a
// missing step is silent: a `WorkspaceProjectMember` row left behind by a deleted workspace is an
// access grant nothing lists and nothing can revoke.
func TestDeleteWorkspaceClearsEveryTableItTouches(t *testing.T) {
	f := afterTheCutover(t, "ws_delete")
	seedWorkspaceWithEverything(t, f)

	f.write(t, func(ctx context.Context, s *Session) error { return s.DeleteWorkspace(ctx, "w1") })

	for _, check := range []struct {
		what      string
		statement string
	}{
		{"workspace", `SELECT count(*) FROM public."Workspace" WHERE "id" = 'w1'`},
		{"members", `SELECT count(*) FROM public."WorkspaceMember" WHERE "workspaceId" = 'w1'`},
		{"projects", `SELECT count(*) FROM public."WorkspaceProject" WHERE "workspaceId" = 'w1'`},
		{"project members", `SELECT count(*) FROM public."WorkspaceProjectMember" WHERE "projectId" = 'p1'`},
		{"checkouts", `SELECT count(*) FROM public."ProjectCheckout" WHERE "projectId" = 'p1'`},
		{"invites", `SELECT count(*) FROM public."WorkspaceInvite" WHERE "workspaceId" = 'w1'`},
		{"auth keys", `SELECT count(*) FROM public."AuthKey" WHERE "workspaceId" = 'w1'`},
		{"machines still in the workspace", `SELECT count(*) FROM public."Machine" WHERE "workspaceId" = 'w1'`},
		{"sessions still in the project", `SELECT count(*) FROM public."Session" WHERE "projectId" = 'p1'`},
	} {
		if n := countRows(t, f.dsn, check.statement); n != 0 {
			t.Errorf("%d %s survived the delete, want 0", n, check.what)
		}
	}

	// Unlinked, not deleted: a machine outlives the workspace it belonged to, and so does a
	// session. Deleting either would destroy a host's enrolment because somebody tidied an org.
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."Machine" WHERE "id" = 'm1'`); n != 1 {
		t.Errorf("the machine was deleted with its workspace; it must only be unlinked")
	}
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."Session" WHERE "id" = 's1'`); n != 1 {
		t.Errorf("the session was deleted with its project; it must only be unlinked")
	}

	// And the bystander workspace is untouched in every one of those tables.
	for _, check := range []struct {
		what      string
		statement string
	}{
		{"workspace", `SELECT count(*) FROM public."Workspace" WHERE "id" = 'w2'`},
		{"member", `SELECT count(*) FROM public."WorkspaceMember" WHERE "workspaceId" = 'w2'`},
		{"project", `SELECT count(*) FROM public."WorkspaceProject" WHERE "workspaceId" = 'w2'`},
		{"project member", `SELECT count(*) FROM public."WorkspaceProjectMember" WHERE "projectId" = 'p2'`},
		{"checkout", `SELECT count(*) FROM public."ProjectCheckout" WHERE "projectId" = 'p2'`},
		{"invite", `SELECT count(*) FROM public."WorkspaceInvite" WHERE "workspaceId" = 'w2'`},
		{"auth key", `SELECT count(*) FROM public."AuthKey" WHERE "workspaceId" = 'w2'`},
		{"machine link", `SELECT count(*) FROM public."Machine" WHERE "workspaceId" = 'w2'`},
		{"session link", `SELECT count(*) FROM public."Session" WHERE "projectId" = 'p2'`},
	} {
		if n := countRows(t, f.dsn, check.statement); n != 1 {
			t.Errorf("the bystander workspace lost its %s (%d rows, want 1)", check.what, n)
		}
	}
}

func TestDeleteWorkspaceReportsAMissingWorkspaceAsNotFound(t *testing.T) {
	f := afterTheCutover(t, "ws_delete_missing")

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		return s.DeleteWorkspace(ctx, "nope")
	})
	if !errors.Is(err, ErrNotFound) {
		t.Errorf("error is %v, want ErrNotFound", err)
	}
}

// A cascade that fails part-way must leave nothing behind.
//
// The failure is injected where it is hardest to survive: a trigger on `WorkspaceProject`, which
// the cascade deletes *after* it has already unlinked the machines, unlinked the sessions and
// deleted the checkouts and project members. If those eight statements were eight transactions,
// the workspace would still exist and its machines would already have been evicted from it.
func TestAFailedWorkspaceDeleteLeavesNothingBehind(t *testing.T) {
	f := afterTheCutover(t, "ws_delete_fails")
	seedWorkspaceWithEverything(t, f)
	refuseDeletesOn(t, f.dsn, "WorkspaceProject")

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		return s.DeleteWorkspace(ctx, "w1")
	})
	if err == nil {
		t.Fatal("the delete must fail; the trigger refuses it")
	}

	for _, check := range []struct {
		what      string
		statement string
	}{
		{"workspace", `SELECT count(*) FROM public."Workspace" WHERE "id" = 'w1'`},
		{"member", `SELECT count(*) FROM public."WorkspaceMember" WHERE "workspaceId" = 'w1'`},
		{"project", `SELECT count(*) FROM public."WorkspaceProject" WHERE "workspaceId" = 'w1'`},
		{"project member", `SELECT count(*) FROM public."WorkspaceProjectMember" WHERE "projectId" = 'p1'`},
		{"checkout", `SELECT count(*) FROM public."ProjectCheckout" WHERE "projectId" = 'p1'`},
		{"invite", `SELECT count(*) FROM public."WorkspaceInvite" WHERE "workspaceId" = 'w1'`},
		{"machine link", `SELECT count(*) FROM public."Machine" WHERE "workspaceId" = 'w1'`},
		{"session link", `SELECT count(*) FROM public."Session" WHERE "projectId" = 'p1'`},
	} {
		if n := countRows(t, f.dsn, check.statement); n != 1 {
			t.Errorf("a failed delete left %d %s rows, want the 1 it started with: the cascade "+
				"is not one transaction", n, check.what)
		}
	}
}

// --- archive settings --------------------------------------------------------------------

// The update is partial in three directions at once: a field left alone, a field set, and
// `orgRecoveryPublicKey` **cleared**, which is the only tri-state of the four. A port using
// COALESCE for all four would make clearing impossible and would silently keep an org recovery
// key alive after the mode that used it was turned off.
func TestUpdateWorkspaceArchiveSettingsIsPartialAndCanClearTheOrgKey(t *testing.T) {
	f := afterTheCutover(t, "ws_archive")
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Acme")

	enabled := true
	days := 30
	mode := "org-key"
	key := "PUBLIC-KEY"
	f.write(t, func(ctx context.Context, s *Session) error {
		updated, err := s.UpdateWorkspaceArchiveSettings(ctx, "w1", ArchiveSettings{
			ArchiveEnabled:       &enabled,
			ArchiveRetentionDays: &days,
			RecoveryMode:         &mode,
			OrgRecoveryPublicKey: &key,
		})
		if err != nil {
			return err
		}
		if !updated.ArchiveEnabled || updated.ArchiveRetentionDays != 30 ||
			updated.RecoveryMode != "org-key" || updated.OrgRecoveryPublicKey.String != "PUBLIC-KEY" {
			t.Errorf("after the full update: %+v", updated)
		}
		return nil
	})

	// Only the retention moves. Everything else must survive an update that does not name it.
	moreDays := 7
	f.write(t, func(ctx context.Context, s *Session) error {
		updated, err := s.UpdateWorkspaceArchiveSettings(ctx, "w1", ArchiveSettings{
			ArchiveRetentionDays: &moreDays,
		})
		if err != nil {
			return err
		}
		if updated.ArchiveRetentionDays != 7 {
			t.Errorf("retention %d, want 7", updated.ArchiveRetentionDays)
		}
		if !updated.ArchiveEnabled || updated.RecoveryMode != "org-key" ||
			updated.OrgRecoveryPublicKey.String != "PUBLIC-KEY" {
			t.Errorf("a partial update overwrote a field it did not name: %+v", updated)
		}
		return nil
	})

	// Clearing is `orgRecoveryPublicKey: null` on the TypeScript side, and is not the same request
	// as omitting it.
	f.write(t, func(ctx context.Context, s *Session) error {
		updated, err := s.UpdateWorkspaceArchiveSettings(ctx, "w1", ArchiveSettings{
			ClearOrgRecoveryPublicKey: true,
		})
		if err != nil {
			return err
		}
		if updated.OrgRecoveryPublicKey.Valid {
			t.Errorf("orgRecoveryPublicKey is %q, want NULL", updated.OrgRecoveryPublicKey.String)
		}
		return nil
	})
}

func TestUpdateWorkspaceArchiveSettingsReportsAMissingWorkspaceAsNotFound(t *testing.T) {
	f := afterTheCutover(t, "ws_archive_missing")
	enabled := true

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.UpdateWorkspaceArchiveSettings(ctx, "nope", ArchiveSettings{ArchiveEnabled: &enabled})
		return err
	})
	if !errors.Is(err, ErrNotFound) {
		t.Errorf("error is %v, want ErrNotFound", err)
	}
}

// The retention sweep's input: `archiveRetentionDays > 0`. Zero means "keep forever" and a sweep
// that read it as "delete everything older than now" would be the most destructive possible
// off-by-one.
func TestListWorkspacesWithArchiveRetentionSkipsTheUnboundedOnes(t *testing.T) {
	f := afterTheCutover(t, "ws_retention")
	dbtest.SeedWorkspace(t, f.dsn, "w_none", "Keeps forever")
	dbtest.SeedWorkspace(t, f.dsn, "w_30", "Thirty days")
	days := 30
	f.write(t, func(ctx context.Context, s *Session) error {
		_, err := s.UpdateWorkspaceArchiveSettings(ctx, "w_30", ArchiveSettings{ArchiveRetentionDays: &days})
		return err
	})

	rows, err := f.repo.ListWorkspacesWithArchiveRetention(f.ctx)
	if err != nil {
		t.Fatalf("ListWorkspacesWithArchiveRetention: %v", err)
	}
	if len(rows) != 1 || rows[0].ID != "w_30" {
		t.Fatalf("rows = %+v, want only the workspace with a finite retention", rows)
	}
}

// The other half of the relay's missing cascade, and the half that must NOT become a cascade.
//
// `SessionArchive` and `OrgRecoveryShare` are also ON DELETE RESTRICT, so the relay cannot delete a
// workspace holding either -- same 23503, same unhandled 500. But they are not credentials scoped
// to the workspace the way an auth key is: they are transcripts and the shares that decrypt them.
// Deleting them to satisfy a DELETE would be silent data loss, so the delete is refused instead,
// as ErrWorkspaceInUse, which is the 409 the route already answers for a workspace with machines.
func TestDeleteWorkspaceRefusesWhileRowsWorthKeepingReferenceIt(t *testing.T) {
	f := afterTheCutover(t, "ws_delete_in_use")
	dbtest.SeedUser(t, f.dsn, "u1", "One", "one@example.com")
	dbtest.SeedDevice(t, f.dsn, "d1", "u1", "devpk1", "desktop", "Admin device", false)
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Holds a recovery share")
	dbtest.SeedOrgRecoveryShare(t, f.dsn, "ors1", "w1", "orgpk", "d1", 2, 3, "sealed", "nonce", "sender", futureTime())

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		return s.DeleteWorkspace(ctx, "w1")
	})
	if !errors.Is(err, ErrWorkspaceInUse) {
		t.Fatalf("error is %v, want ErrWorkspaceInUse: the route needs to answer 409, and without "+
			"this check the caller gets a 23503 from the last statement of the cascade -- a 500 "+
			"naming a constraint", err)
	}

	// Refused *before* anything was deleted, not rolled back after six successful statements.
	// Both are correct outcomes, but only one gives the caller a sentence rather than a driver
	// error, and the difference is invisible unless the workspace is checked afterwards.
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."Workspace" WHERE "id" = 'w1'`); n != 1 {
		t.Errorf("the workspace is gone (%d rows, want 1); a refusal must leave it intact", n)
	}
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."OrgRecoveryShare" WHERE "workspaceId" = 'w1'`); n != 1 {
		t.Errorf("the recovery share is gone (%d rows, want 1); refusing to delete the workspace "+
			"must not delete the very rows it refused for", n)
	}
}
