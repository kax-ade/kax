package org

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/cuid"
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

// ProjectMember is a row of `public."WorkspaceProjectMember"`, and only that row.
//
// No `createdAt`: the table has no such column, unlike `WorkspaceMember`. That asymmetry is the
// schema's and is why this is a separate type rather than WorkspaceMember with a different id
// field -- a shared type would have to carry a timestamp that is always zero for half its rows,
// which is how a zero value starts being served as a date.
type ProjectMember struct {
	ProjectID string
	UserID    string
	Role      Role
}

// ProjectMemberProfile is one row of `GET /projects/:id/members`: the membership joined to the
// user. Split from ProjectMember for the reason WorkspaceMemberProfile is: the writes cannot fill
// a display name, and a single type would be returned half-populated by all of them.
type ProjectMemberProfile struct {
	ProjectMember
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
func (r *Repository) ListProjectMembers(ctx context.Context, projectID string) ([]ProjectMemberProfile, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT m."projectId", m."userId", m."role", u."displayName"
		   FROM public."WorkspaceProjectMember" m
		   JOIN public."User" u ON u."id" = m."userId"
		  WHERE m."projectId" = $1
		  ORDER BY m."userId" ASC`, projectID)
	if err != nil {
		return nil, fmt.Errorf("org: listing project members: %w", err)
	}
	var out []ProjectMemberProfile
	for rows.Next() {
		var member ProjectMemberProfile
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

// RenameWorkspaceProject sets a project's name, reporting ErrNotFound when there is no such row.
//
// The twin of RenameWorkspace and deliberately the same shape: one UPDATE ... RETURNING, so the row
// the caller is handed back is the row that was written rather than a second read of it. `"name"` is
// the only column in the SET list -- `"workspaceId"` in particular is not, because a project does
// not move workspace and a statement that could write it is one typo away from doing so.
//
// **Nothing here trims or bounds the name.** That is the decoder's rule (`decodeNameRequest`, whose
// `valid()` is `WorkspaceUpdateRequest`'s `z.string().min(1)`), and it is stated here because the
// obvious "defensive" addition would put this route's accepted vocabulary out of step with the three
// other name routes that share that decoder.
func (s *Session) RenameWorkspaceProject(ctx context.Context, projectID, name string) (Project, error) {
	project, err := scanProject(s.tx.QueryRowContext(ctx,
		`UPDATE public."WorkspaceProject" SET "name" = $2 WHERE "id" = $1
		 RETURNING `+projectColumns, projectID, name))
	if errors.Is(err, sql.ErrNoRows) {
		return Project{}, fmt.Errorf("%w: no project %q", ErrNotFound, projectID)
	}
	if err != nil {
		return Project{}, fmt.Errorf("org: renaming a project: %w", err)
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

// UpsertProjectMember sets a user's role in a project, **refusing unless the user is already a
// member of the project's workspace**.
//
// # A fourth containment of the same class, found in review
//
// The authorization matrix §B.3 "Twelfth" lists three store methods whose only containment is a
// handler check. This is a fourth, added to the relay after the matrix was written: b2ea0d5's
// `USER_NOT_IN_WORKSPACE` guard at `app.ts:1386` is the whole of it, and `upsertProjectMember`
// (`store-prisma.ts:1935`) inserts whatever it is handed. The escalation it closes is #102's: a
// project-member row for someone who is in no workspace is a read/write grant that appears in no
// `GET /workspaces/:id/members` and in none of that user's own `GET /org`.
//
// Leaving it in the handler would have been the exact mistake this package exists to avoid --
// especially here, where RemoveWorkspaceMember already carries the *other* half of the invariant.
// A cascade that sweeps these rows up when a membership goes is worth little if the insert side
// can put back a row that never had one.
//
// # The membership row is locked, not merely read
//
// `FOR UPDATE` on the `WorkspaceMember` row, and RemoveWorkspaceMember takes the same lock before
// it deletes anything, so the two serialise. Without it the check is a read under READ COMMITTED
// and a concurrent removal produces precisely the orphan both guards exist to prevent.
//
// Returns ErrScopeMismatch when the user is not a member of the project's workspace, or when the
// project does not exist -- the route maps the first to its 400 `USER_NOT_IN_WORKSPACE`. The
// handler must still make its **own** owner-target check first: `app.ts:1381` deliberately answers
// the 409 before the 400, so that a row carrying `owner` reports the greater problem rather than
// the lesser one.
//
// The `owner`-target refusal itself is not enforced here. It is a decision about the *existing*
// row rather than about the pair of ids, it differs per verb, and it is 409 rather than 400 --
// three reasons it is not the same rule as this one.
func (s *Session) UpsertProjectMember(ctx context.Context, projectID, userID string, role Role) (ProjectMember, error) {
	var entitledBy string
	err := s.tx.QueryRowContext(ctx,
		`SELECT wm."userId"
		   FROM public."WorkspaceProject" p
		   JOIN public."WorkspaceMember" wm
		     ON wm."workspaceId" = p."workspaceId" AND wm."userId" = $2
		  WHERE p."id" = $1
		    FOR UPDATE OF wm`, projectID, userID).Scan(&entitledBy)
	if errors.Is(err, sql.ErrNoRows) {
		return ProjectMember{}, fmt.Errorf("%w: %q is not a member of project %q's workspace",
			ErrScopeMismatch, userID, projectID)
	}
	if err != nil {
		return ProjectMember{}, fmt.Errorf("org: checking a project member's workspace membership: %w", err)
	}

	var member ProjectMember
	err = s.tx.QueryRowContext(ctx,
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

// FindProjectMember reads and **locks** a user's role in a project, on the write transaction, for
// the same reasons FindWorkspaceMember does: it is a write's gate, a rule read on another
// connection can be stale by the time the write lands, and a plain read inside the transaction
// still lets a concurrent promotion slip an `owner` row past the 409 that exists to refuse it.
func (s *Session) FindProjectMember(ctx context.Context, projectID, userID string) (Role, error) {
	var role Role
	err := s.tx.QueryRowContext(ctx,
		`SELECT "role" FROM public."WorkspaceProjectMember"
		  WHERE "projectId" = $1 AND "userId" = $2 FOR UPDATE`,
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
	return s.findWorkspaceProject(ctx, projectID, "")
}

// LockWorkspaceProject serializes changes to project roles, including inserts of previously
// absent membership rows, with ownership transfers.
func (s *Session) LockWorkspaceProject(ctx context.Context, projectID string) (Project, error) {
	return s.findWorkspaceProject(ctx, projectID, " FOR UPDATE")
}

func (s *Session) findWorkspaceProject(ctx context.Context, projectID, lock string) (Project, error) {
	project, err := scanProject(s.tx.QueryRowContext(ctx,
		`SELECT `+projectColumns+` FROM public."WorkspaceProject" WHERE "id" = $1`+lock, projectID))
	if errors.Is(err, sql.ErrNoRows) {
		return Project{}, fmt.Errorf("%w: no project %q", ErrNotFound, projectID)
	}
	if err != nil {
		return Project{}, fmt.Errorf("org: reading a project: %w", err)
	}
	return project, nil
}

// TransferProjectOwnership grants ownership to another workspace member in the same transaction
// that clears the previous owner's project override. Without an explicit owner, a workspace
// owner may establish one; workspace-level roles are never modified here.
func (s *Session) TransferProjectOwnership(ctx context.Context, projectID, from, to string) (ProjectMember, error) {
	project, err := s.LockWorkspaceProject(ctx, projectID)
	if err != nil {
		return ProjectMember{}, err
	}
	sourceRole, err := s.FindWorkspaceMember(ctx, project.WorkspaceID, from)
	if err != nil {
		return ProjectMember{}, err
	}
	explicit, err := s.FindProjectMember(ctx, projectID, from)
	if err != nil && !errors.Is(err, ErrNotFound) {
		return ProjectMember{}, err
	}
	if explicit != RoleOwner {
		if sourceRole != RoleOwner {
			return ProjectMember{}, ErrNotFound
		}
		var hasOwner bool
		if err := s.tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM public."WorkspaceProjectMember"
			WHERE "projectId" = $1 AND "role" = 'owner')`, projectID).Scan(&hasOwner); err != nil {
			return ProjectMember{}, err
		}
		if hasOwner {
			return ProjectMember{}, ErrNotFound
		}
	}
	target, err := s.UpsertProjectMember(ctx, projectID, to, RoleOwner)
	if err != nil {
		return ProjectMember{}, err
	}
	if explicit == RoleOwner {
		if err := s.RemoveProjectMember(ctx, projectID, from); err != nil {
			return ProjectMember{}, err
		}
	}
	return target, nil
}
