package org

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/cuid"
)

// Project is a row of `public."WorkspaceProject"`.
//
// The whole row, which is the point: `relay/pgstore.go:155`'s FindProjectWorkspace returns the
// `workspaceId` alone -- enough for the room lattice, which only asks "which workspace widens this
// scope", and not for `GET /projects/:id`, which serves the name and the timestamp. Spec §2.2
// names it one of the two partial ports blocking the route move.
type Project struct {
	ID          string
	WorkspaceID string
	Name        string
	CreatedAt   time.Time
}

const projectColumns = `"id", "workspaceId", "name", "createdAt"`

func scanProject(row interface{ Scan(...any) error }) (Project, error) {
	var project Project
	err := row.Scan(&project.ID, &project.WorkspaceID, &project.Name, &project.CreatedAt)
	return project, err
}

// ProjectMember is one row of `GET /projects/:id/members`: the membership joined to the user.
//
// No `createdAt`: `WorkspaceProjectMember` has no such column, unlike `WorkspaceMember`. That
// asymmetry is the schema's and is why this is a separate type rather than WorkspaceMember with a
// different id field -- a shared type would have to carry a timestamp that is always zero for half
// its rows, which is how a zero value starts being served as a date.
type ProjectMember struct {
	ProjectID   string
	UserID      string
	Role        Role
	DisplayName string
}

// --- reads ----------------------------------------------------------------------------------

// FindWorkspaceProject reads one project by id.
func (r *Repository) FindWorkspaceProject(ctx context.Context, projectID string) (Project, error) {
	project, err := scanProject(r.reader.QueryRowContext(ctx,
		`SELECT `+projectColumns+` FROM public."WorkspaceProject" WHERE "id" = $1`, projectID))
	if errors.Is(err, sql.ErrNoRows) {
		return Project{}, fmt.Errorf("%w: no project %q", ErrNotFound, projectID)
	}
	if err != nil {
		return Project{}, fmt.Errorf("org: reading a project: %w", err)
	}
	return project, nil
}

// ListWorkspaceProjects lists a workspace's projects, oldest first.
func (r *Repository) ListWorkspaceProjects(ctx context.Context, workspaceID string) ([]Project, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT `+projectColumns+` FROM public."WorkspaceProject"
		  WHERE "workspaceId" = $1 ORDER BY "createdAt" ASC`, workspaceID)
	if err != nil {
		return nil, fmt.Errorf("org: listing a workspace's projects: %w", err)
	}
	var out []Project
	for rows.Next() {
		project, err := scanProject(rows)
		if err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("org: reading a project: %w", err)
		}
		out = append(out, project)
	}
	if err := closeRows(rows); err != nil {
		return nil, fmt.Errorf("org: listing a workspace's projects: %w", err)
	}
	return out, nil
}

// ListProjectMembers lists a project's members with their display names, in **one** query.
//
// The second of the two N+1 reads spec §8 names: `app.ts:1321-1326` runs a `findUserById` per
// member and drops any whose user row is missing, which the INNER JOIN reproduces.
//
// # One choice the Prisma read does not make
//
// `store-prisma.ts:1955` has **no `orderBy`**, so its order is whatever Postgres returns -- stable
// in practice, unspecified in fact, and different after a row is updated. This orders by
// `userId`, because a list route whose order changes between two identical requests is a
// user-visible flicker nobody would file a bug about, and there is no `createdAt` on this table to
// order by instead. Observable only as stability; recorded because it is a divergence.
func (r *Repository) ListProjectMembers(ctx context.Context, projectID string) ([]ProjectMember, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT m."projectId", m."userId", m."role", u."displayName"
		   FROM public."WorkspaceProjectMember" m
		   JOIN public."User" u ON u."id" = m."userId"
		  WHERE m."projectId" = $1
		  ORDER BY m."userId" ASC`, projectID)
	if err != nil {
		return nil, fmt.Errorf("org: listing project members: %w", err)
	}
	var out []ProjectMember
	for rows.Next() {
		var member ProjectMember
		if err := rows.Scan(&member.ProjectID, &member.UserID, &member.Role, &member.DisplayName); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("org: reading a project member: %w", err)
		}
		out = append(out, member)
	}
	if err := closeRows(rows); err != nil {
		return nil, fmt.Errorf("org: listing project members: %w", err)
	}
	return out, nil
}

// --- writes ---------------------------------------------------------------------------------

// CreateWorkspaceProject inserts a project.
func (s *Session) CreateWorkspaceProject(ctx context.Context, workspaceID, name string) (Project, error) {
	id, err := cuid.New()
	if err != nil {
		return Project{}, fmt.Errorf("org: minting a project id: %w", err)
	}
	project, err := scanProject(s.tx.QueryRowContext(ctx,
		`INSERT INTO public."WorkspaceProject" ("id", "workspaceId", "name") VALUES ($1, $2, $3)
		 RETURNING `+projectColumns, id, workspaceID, name))
	if err != nil {
		return Project{}, fmt.Errorf("org: creating a project: %w", err)
	}
	return project, nil
}

// DeleteWorkspaceProject removes a project, its checkouts and its members, and unlinks its
// sessions -- in one transaction.
//
// The same shape as DeleteWorkspace and for the same reasons: sessions outlive the project they
// were opened in, and a `WorkspaceProjectMember` row surviving its project is an access grant
// nothing lists and nothing can revoke.
//
// Reports ErrNotFound when there is no such project.
func (s *Session) DeleteWorkspaceProject(ctx context.Context, projectID string) error {
	// `FOR UPDATE` for the reason DeleteWorkspace gives: two concurrent deletes must not both run
	// the cascade.
	var found string
	err := s.tx.QueryRowContext(ctx,
		`SELECT "id" FROM public."WorkspaceProject" WHERE "id" = $1 FOR UPDATE`, projectID).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("%w: no project %q", ErrNotFound, projectID)
	}
	if err != nil {
		return fmt.Errorf("org: reading a project before deleting it: %w", err)
	}

	for _, step := range []struct {
		what      string
		statement string
	}{
		{"unlinking the project's sessions",
			`UPDATE public."Session" SET "projectId" = NULL WHERE "projectId" = $1`},
		{"deleting the project's checkouts",
			`DELETE FROM public."ProjectCheckout" WHERE "projectId" = $1`},
		{"deleting the project's members",
			`DELETE FROM public."WorkspaceProjectMember" WHERE "projectId" = $1`},
		{"deleting the project",
			`DELETE FROM public."WorkspaceProject" WHERE "id" = $1`},
	} {
		if _, err := s.tx.ExecContext(ctx, step.statement, projectID); err != nil {
			return fmt.Errorf("org: %s: %w", step.what, err)
		}
	}
	return nil
}

// UpsertProjectMember sets a user's role in a project, inserting the membership if absent.
//
// The route-level guards this does **not** enforce are the ones b2ea0d5 added: an `owner` target
// is refused 409 on all three verbs, and the target must already be a workspace member. Both are
// decisions about who may call and who may be named, and both need reads the handler already has.
// What this method guarantees instead is the other half of that invariant -- see
// RemoveWorkspaceMember, which deletes these rows when the workspace membership goes, so a
// route-side bound cannot be quietly broken from the other end.
func (s *Session) UpsertProjectMember(ctx context.Context, projectID, userID string, role Role) (ProjectMember, error) {
	var member ProjectMember
	err := s.tx.QueryRowContext(ctx,
		`INSERT INTO public."WorkspaceProjectMember" ("projectId", "userId", "role")
		 VALUES ($1, $2, $3)
		 ON CONFLICT ("projectId", "userId") DO UPDATE SET "role" = EXCLUDED."role"
		 RETURNING "projectId", "userId", "role"`, projectID, userID, role).
		Scan(&member.ProjectID, &member.UserID, &member.Role)
	if err != nil {
		return ProjectMember{}, fmt.Errorf("org: setting a project member's role: %w", err)
	}
	return member, nil
}

// RemoveProjectMember drops a project membership, reporting ErrNotFound when there was none.
func (s *Session) RemoveProjectMember(ctx context.Context, projectID, userID string) error {
	result, err := s.tx.ExecContext(ctx,
		`DELETE FROM public."WorkspaceProjectMember" WHERE "projectId" = $1 AND "userId" = $2`,
		projectID, userID)
	if err != nil {
		return fmt.Errorf("org: removing a project member: %w", err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return fmt.Errorf("org: removing a project member: %w", err)
	}
	if affected == 0 {
		return fmt.Errorf("%w: %q is not a member of project %q", ErrNotFound, userID, projectID)
	}
	return nil
}

// FindProjectMember reads a user's role in a project **on the write transaction**, for the same
// reason FindWorkspaceMember is there: it is a write's gate, and a rule read on another connection
// can be stale by the time the write lands.
func (s *Session) FindProjectMember(ctx context.Context, projectID, userID string) (Role, error) {
	var role Role
	err := s.tx.QueryRowContext(ctx,
		`SELECT "role" FROM public."WorkspaceProjectMember" WHERE "projectId" = $1 AND "userId" = $2`,
		projectID, userID).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		return RoleNone, fmt.Errorf("%w: %q is not a member of project %q", ErrNotFound, userID, projectID)
	}
	if err != nil {
		return RoleNone, fmt.Errorf("org: reading a project member: %w", err)
	}
	return role, nil
}

// FindWorkspaceProject reads one project **on the write transaction**.
//
// The authorization matrix §B.3 "Twelfth" records that every `canManageProject` call site takes
// its workspace argument from the fetched project row and never from the path. That is only sound
// if the row the guard read is the row the write will touch, which is what running the read here
// buys.
func (s *Session) FindWorkspaceProject(ctx context.Context, projectID string) (Project, error) {
	project, err := scanProject(s.tx.QueryRowContext(ctx,
		`SELECT `+projectColumns+` FROM public."WorkspaceProject" WHERE "id" = $1`, projectID))
	if errors.Is(err, sql.ErrNoRows) {
		return Project{}, fmt.Errorf("%w: no project %q", ErrNotFound, projectID)
	}
	if err != nil {
		return Project{}, fmt.Errorf("org: reading a project: %w", err)
	}
	return project, nil
}
