package org

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/cuid"
)

// Workspace is a row of `public."Workspace"`.
//
// The four archive columns are `NOT NULL` with defaults, so they are plain Go values rather than
// the optional fields `WorkspaceRow` carries -- TypeScript's `archiveEnabled?: boolean` is
// Prisma's serialiser omitting a false, not a nullable column. `orgRecoveryPublicKey` is the one
// that really is nullable, and the difference between "absent" and "empty" there is the
// difference between an org with recovery provisioned and one without.
type Workspace struct {
	ID                   string
	Name                 string
	CreatedAt            time.Time
	ArchiveEnabled       bool
	ArchiveMode          ArchiveMode
	ArchiveRetentionDays int
	ArchiveQuotaBytes    int64
	RecoveryMode         string
	OrgRecoveryPublicKey sql.NullString
	// TrustMode is who the workspace trusts with its sessions. Always TrustModeTrusted today: the
	// column's constraint (migration 00021) admits nothing else until private mode ships.
	TrustMode TrustMode
	// Visibility controls whether authenticated users can discover the workspace and request to
	// join it (#999 §1). Defaults to VisibilityPrivate.
	Visibility Visibility
	// Description is an optional human-readable summary shown in settings and public discovery.
	Description sql.NullString
}

// ArchiveMode is the storage axis inside relay mode (`raw` | `encrypted`, #169 §0).
type ArchiveMode string

const (
	ArchiveModeRaw       ArchiveMode = "raw"
	ArchiveModeEncrypted ArchiveMode = "encrypted"
)

// Visibility is `WorkspaceVisibility` (`packages/protocol/src/relay.ts`).
type Visibility string

const (
	VisibilityPrivate Visibility = "private"
	VisibilityPublic  Visibility = "public"
)

// WorkspaceUpdate is a partial update of a workspace's mutable properties (`PATCH /workspaces/{id}`).
// ClearDescription distinguishes omitting `description` from explicitly clearing it with `null`.
type WorkspaceUpdate struct {
	Name             *string
	Visibility       *Visibility
	Description      *string
	ClearDescription bool
}

// TrustMode is `WorkspaceTrustMode` (`packages/protocol/src/relay.ts`).
type TrustMode string

const (
	// TrustModeTrusted trusts the relay operator: TLS in transit, the relay's authorization between
	// members. Every workspace is one.
	TrustModeTrusted TrustMode = "trusted"
	// TrustModePrivate is the zero-trust, end-to-end encrypted mode -- the relay sees only
	// ciphertext and holds no machine or archive keys (DESIGN.md §10, issue #981).
	TrustModePrivate TrustMode = "private"
)

// workspaceColumns is the projection scanWorkspace reads, in Workspace's field order, so the two
// cannot disagree about what a workspace row is.
const workspaceColumns = `"id", "name", "createdAt", "archiveEnabled", "archiveMode", "archiveRetentionDays", ` +
	`"archiveQuotaBytes", "recoveryMode", "orgRecoveryPublicKey", "trustMode", "visibility", "description"`

func scanWorkspace(row interface{ Scan(...any) error }) (Workspace, error) {
	var w Workspace
	err := row.Scan(&w.ID, &w.Name, &w.CreatedAt, &w.ArchiveEnabled, &w.ArchiveMode, &w.ArchiveRetentionDays,
		&w.ArchiveQuotaBytes, &w.RecoveryMode, &w.OrgRecoveryPublicKey, &w.TrustMode, &w.Visibility, &w.Description)
	if w.ArchiveMode == "" {
		w.ArchiveMode = ArchiveModeEncrypted
	}
	return w, err
}

// Membership is one row of `GET /workspaces` and of `GET /org`: a workspace **and the caller's
// role in it**.
//
// This is the type `relay/pgstore.go:197`'s `ListWorkspacesForUser` could not return -- it
// answers with ids alone, which is enough for the room lattice ("which workspaces may this socket
// hear about") and not for the route ("what are they called, and what may I do in each"). Spec
// §2.2 names it one of the two partial ports that must be widened before the routes move.
type Membership struct {
	Workspace Workspace
	Role      Role
}

// WorkspaceMember is a row of `public."WorkspaceMember"`, and **only** that row.
//
// No display name. The list route needs one and the writes cannot supply one, and a single type
// spanning both would be returned half-populated by every write -- a struct that looks like a
// member and reports `DisplayName: ""` for a user called Alice. Found in review; the joined shape
// is WorkspaceMemberProfile.
type WorkspaceMember struct {
	WorkspaceID string
	UserID      string
	Role        Role
	CreatedAt   time.Time
}

// WorkspaceMemberProfile is one row of `GET /workspaces/:id/members`: the membership **joined to
// the user**.
//
// The join is the point. `app.ts:1016-1021` runs a `findUserById` per member -- the N+1 spec §8
// forbids inheriting -- and then *drops* any member whose user row is missing. Both halves are
// reproduced by an INNER JOIN, which is the same filter expressed as a query rather than as a loop
// that silently skips.
type WorkspaceMemberProfile struct {
	WorkspaceMember
	// DisplayName comes from `public."User"`. Present because the route needs it and absent from
	// the table, which is the whole reason the read was N+1.
	DisplayName string
}

// ArchiveSettings is a partial update of a workspace's archive and recovery configuration.
//
// Pointers rather than values because every field is genuinely optional on the wire
// (`PUT /workspaces/:id/archive-settings` sends only what changed), and a zero `int` is a real
// setting -- `archiveRetentionDays: 0` means "keep forever", so "unset" and "zero" cannot be the
// same value.
//
// ClearOrgRecoveryPublicKey is separate from the pointer because that field is the only tri-state
// of the four: `orgRecoveryPublicKey?: string | null` distinguishes *omitted* (leave it),
// *null* (clear it) and *a string* (set it). A single `*string` could only express two of the
// three, and the one it would lose is the one that turns org recovery off.
type ArchiveSettings struct {
	ArchiveEnabled            *bool
	ArchiveMode               *ArchiveMode
	ArchiveRetentionDays      *int
	ArchiveQuotaBytes         *int64
	RecoveryMode              *string
	OrgRecoveryPublicKey      *string
	ClearOrgRecoveryPublicKey bool
}

// --- reads ----------------------------------------------------------------------------------

// FindWorkspace reads one workspace by id.
func (r *Repository) FindWorkspace(ctx context.Context, workspaceID string) (Workspace, error) {
	workspace, err := scanWorkspace(r.reader.QueryRowContext(ctx,
		`SELECT `+workspaceColumns+` FROM public."Workspace" WHERE "id" = $1`, workspaceID))
	if errors.Is(err, sql.ErrNoRows) {
		return Workspace{}, fmt.Errorf("%w: no workspace %q", ErrNotFound, workspaceID)
	}
	if err != nil {
		return Workspace{}, fmt.Errorf("org: reading a workspace: %w", err)
	}
	return workspace, nil
}

// ListWorkspacesForUser lists the workspaces a user belongs to, with the role they hold in each.
//
// Ordered by the **membership's** `createdAt`, not the workspace's, matching
// `store-prisma.ts:1711`: the list is "the workspaces you joined, in the order you joined them",
// and for a user invited to an old workspace last week the two orders differ.
func (r *Repository) ListWorkspacesForUser(ctx context.Context, userID string) ([]Membership, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT `+prefixed("w", workspaceColumns)+`, m."role"
		   FROM public."WorkspaceMember" m
		   JOIN public."Workspace" w ON w."id" = m."workspaceId"
		  WHERE m."userId" = $1
		  ORDER BY m."createdAt" ASC`, userID)
	if err != nil {
		return nil, fmt.Errorf("org: listing a user's workspaces: %w", err)
	}
	var out []Membership
	for rows.Next() {
		var membership Membership
		if err := rows.Scan(&membership.Workspace.ID, &membership.Workspace.Name,
			&membership.Workspace.CreatedAt, &membership.Workspace.ArchiveEnabled,
			&membership.Workspace.ArchiveMode, &membership.Workspace.ArchiveRetentionDays,
			&membership.Workspace.ArchiveQuotaBytes, &membership.Workspace.RecoveryMode,
			&membership.Workspace.OrgRecoveryPublicKey, &membership.Workspace.TrustMode,
			&membership.Workspace.Visibility, &membership.Workspace.Description,
			&membership.Role); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("org: reading a workspace membership: %w", err)
		}
		if membership.Workspace.ArchiveMode == "" {
			membership.Workspace.ArchiveMode = ArchiveModeEncrypted
		}
		out = append(out, membership)
	}
	if err := closeRows(rows); err != nil {
		return nil, fmt.Errorf("org: listing a user's workspaces: %w", err)
	}
	return out, nil
}

// ListWorkspacesWithArchiveRetention is the retention sweep's input: the workspaces that set a
// **finite** retention.
//
// `> 0`, not `>= 0`. Zero is the column default and means "keep forever"; a sweep that read it as
// a cutoff would delete every archive in every workspace that never configured one.
func (r *Repository) ListWorkspacesWithArchiveRetention(ctx context.Context) ([]Workspace, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT `+workspaceColumns+` FROM public."Workspace"
		  WHERE "archiveRetentionDays" > 0 ORDER BY "createdAt" ASC`)
	if err != nil {
		return nil, fmt.Errorf("org: listing workspaces with archive retention: %w", err)
	}
	var out []Workspace
	for rows.Next() {
		workspace, err := scanWorkspace(rows)
		if err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("org: reading a workspace: %w", err)
		}
		out = append(out, workspace)
	}
	if err := closeRows(rows); err != nil {
		return nil, fmt.Errorf("org: listing workspaces with archive retention: %w", err)
	}
	return out, nil
}

// CountWorkspacesWithArchivesEnabled reports how many workspaces currently have relay archiving on.
// Used by `/health` to surface "enabled with nowhere to write" (#169 §D Q6).
func (r *Repository) CountWorkspacesWithArchivesEnabled(ctx context.Context) (int, error) {
	var count int
	if err := r.reader.QueryRowContext(ctx,
		`SELECT count(*) FROM public."Workspace" WHERE "archiveEnabled" = true`).Scan(&count); err != nil {
		return 0, fmt.Errorf("org: counting workspaces with archives enabled: %w", err)
	}
	return count, nil
}

// WorkspaceHasSealedArchives reports whether the workspace already holds any sealed archive chunks
// or sealed archive projections. Used to enforce the `encrypted -> raw` 409 policy even across a
// `distributed` round trip (#169 §4.2).
func (s *Session) WorkspaceHasSealedArchives(ctx context.Context, workspaceID string) (bool, error) {
	var exists bool
	err := s.tx.QueryRowContext(ctx,
		`SELECT EXISTS (
		   SELECT 1
		     FROM public."ArchiveChunk" c
		     JOIN public."SessionArchive" a ON a."id" = c."archiveId"
		    WHERE a."workspaceId" = $1 AND c."encoding" = 'sealed'
		 ) OR EXISTS (
		   SELECT 1
		     FROM public."ArchiveProjection" p
		     JOIN public."SessionArchive" a ON a."id" = p."archiveId"
		    WHERE a."workspaceId" = $1 AND p."encoding" = 'sealed'
		 )`, workspaceID).Scan(&exists)
	if err != nil {
		return false, fmt.Errorf("org: checking for sealed archives in workspace %q: %w", workspaceID, err)
	}
	return exists, nil
}

// ListWorkspaceMembers lists a workspace's members with their display names, in **one** query.
//
// See WorkspaceMemberProfile for why the join is the point. The INNER JOIN also reproduces the
// relay's `if (user)` filter: a membership naming a user row that no longer exists is omitted
// rather than returned with a blank name.
func (r *Repository) ListWorkspaceMembers(ctx context.Context, workspaceID string) ([]WorkspaceMemberProfile, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT m."workspaceId", m."userId", m."role", m."createdAt", u."displayName"
		   FROM public."WorkspaceMember" m
		   JOIN public."User" u ON u."id" = m."userId"
		  WHERE m."workspaceId" = $1
		  ORDER BY m."createdAt" ASC`, workspaceID)
	if err != nil {
		return nil, fmt.Errorf("org: listing workspace members: %w", err)
	}
	var out []WorkspaceMemberProfile
	for rows.Next() {
		var member WorkspaceMemberProfile
		if err := rows.Scan(&member.WorkspaceID, &member.UserID, &member.Role,
			&member.CreatedAt, &member.DisplayName); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("org: reading a workspace member: %w", err)
		}
		out = append(out, member)
	}
	if err := closeRows(rows); err != nil {
		return nil, fmt.Errorf("org: listing workspace members: %w", err)
	}
	return out, nil
}

// --- writes ---------------------------------------------------------------------------------

// CreateWorkspace inserts a workspace and its creator's `owner` membership.
//
// Two statements on one transaction, matching `store-prisma.ts:1683`'s `$transaction`. The
// atomicity is not bookkeeping: `canManage` is the guard on rename, delete, members, invites and
// auth keys, so a workspace whose owner row failed to land is a workspace nobody can manage,
// rename or delete through any route.
func (s *Session) CreateWorkspace(ctx context.Context, name, ownerUserID string) (Workspace, error) {
	return s.CreateWorkspaceWithTrustMode(ctx, name, ownerUserID, TrustModeTrusted)
}

// CreateWorkspaceWithTrustMode inserts a workspace with the given trust mode (`trusted` or
// `private`) and its creator's `owner` membership in one transaction (issue #981).
func (s *Session) CreateWorkspaceWithTrustMode(ctx context.Context, name, ownerUserID string, trustMode TrustMode) (Workspace, error) {
	if trustMode == "" {
		trustMode = TrustModeTrusted
	}
	id, err := cuid.New()
	if err != nil {
		return Workspace{}, fmt.Errorf("org: minting a workspace id: %w", err)
	}
	workspace, err := scanWorkspace(s.tx.QueryRowContext(ctx,
		`INSERT INTO public."Workspace" ("id", "name", "trustMode") VALUES ($1, $2, $3)
		 RETURNING `+workspaceColumns, id, name, string(trustMode)))
	if err != nil {
		return Workspace{}, fmt.Errorf("org: creating a workspace: %w", err)
	}
	if _, err := s.tx.ExecContext(ctx,
		`INSERT INTO public."WorkspaceMember" ("workspaceId", "userId", "role")
		 VALUES ($1, $2, $3)`, workspace.ID, ownerUserID, RoleOwner); err != nil {
		return Workspace{}, fmt.Errorf("org: making the creator the workspace owner: %w", err)
	}
	return workspace, nil
}

// RenameWorkspace sets a workspace's name, reporting ErrNotFound when there is no such workspace.
//
// The `RETURNING` makes the update and the read-back one statement, where `store-prisma.ts:1723`
// is an `updateMany` followed by a `findUnique`. Same answer, one round trip, and no window in
// which the row can be deleted between the two -- which over there turns a successful rename into
// a `null` and so into the route's 401.
func (s *Session) RenameWorkspace(ctx context.Context, workspaceID, name string) (Workspace, error) {
	return s.UpdateWorkspace(ctx, workspaceID, WorkspaceUpdate{Name: &name})
}

// UpdateWorkspace applies a partial update to a workspace's name, visibility, and description.
func (s *Session) UpdateWorkspace(ctx context.Context, workspaceID string, update WorkspaceUpdate) (Workspace, error) {
	var visibility any
	if update.Visibility != nil {
		visibility = string(*update.Visibility)
	}
	var description any
	setDescription := update.ClearDescription || update.Description != nil
	if update.Description != nil && !update.ClearDescription {
		description = *update.Description
	}
	workspace, err := scanWorkspace(s.tx.QueryRowContext(ctx,
		`UPDATE public."Workspace" SET
		   "name"        = COALESCE($2, "name"),
		   "visibility"  = COALESCE($3, "visibility"),
		   "description" = CASE WHEN $4 THEN $5 ELSE "description" END
		 WHERE "id" = $1
		 RETURNING `+workspaceColumns,
		workspaceID, update.Name, visibility, setDescription, description))
	if errors.Is(err, sql.ErrNoRows) {
		return Workspace{}, fmt.Errorf("%w: no workspace %q", ErrNotFound, workspaceID)
	}
	if err != nil {
		return Workspace{}, fmt.Errorf("org: updating a workspace: %w", err)
	}
	return workspace, nil
}

// UpdateWorkspaceArchiveSettings applies a partial update, reporting ErrNotFound when there is no
// such workspace.
//
// One statement rather than a built-up SET list. Every column not named by the caller is written
// back to itself, so the update is partial without the SQL being assembled from strings -- and
// `orgRecoveryPublicKey`'s three cases are a `CASE` rather than a COALESCE, because COALESCE
// cannot express "set this to NULL on purpose". Reproducing the relay's empty-update case
// matters too: `updateWorkspaceArchiveSettings({workspaceId})` with no fields returns the row
// there, and returns it here.
func (s *Session) UpdateWorkspaceArchiveSettings(ctx context.Context, workspaceID string, settings ArchiveSettings) (Workspace, error) {
	var orgKey any
	setOrgKey := settings.ClearOrgRecoveryPublicKey || settings.OrgRecoveryPublicKey != nil
	if settings.OrgRecoveryPublicKey != nil && !settings.ClearOrgRecoveryPublicKey {
		orgKey = *settings.OrgRecoveryPublicKey
	}
	var archiveMode any
	if settings.ArchiveMode != nil {
		archiveMode = string(*settings.ArchiveMode)
	}
	workspace, err := scanWorkspace(s.tx.QueryRowContext(ctx,
		`UPDATE public."Workspace" SET
		   "archiveEnabled"       = COALESCE($2, "archiveEnabled"),
		   "archiveMode"          = COALESCE($3, "archiveMode"),
		   "archiveRetentionDays" = COALESCE($4, "archiveRetentionDays"),
		   "archiveQuotaBytes"    = COALESCE($5, "archiveQuotaBytes"),
		   "recoveryMode"         = COALESCE($6, "recoveryMode"),
		   "orgRecoveryPublicKey" = CASE WHEN $7 THEN $8 ELSE "orgRecoveryPublicKey" END
		 WHERE "id" = $1
		 RETURNING `+workspaceColumns,
		workspaceID, settings.ArchiveEnabled, archiveMode, settings.ArchiveRetentionDays,
		settings.ArchiveQuotaBytes, settings.RecoveryMode, setOrgKey, orgKey))
	if errors.Is(err, sql.ErrNoRows) {
		return Workspace{}, fmt.Errorf("%w: no workspace %q", ErrNotFound, workspaceID)
	}
	if err != nil {
		return Workspace{}, fmt.Errorf("org: updating workspace archive settings: %w", err)
	}
	return workspace, nil
}

// DeleteWorkspace removes a workspace and everything that hangs off it, in one transaction.
//
// # Eight tables, and which of them lose rows
//
// Ported statement for statement from `store-prisma.ts:1732`, with the project-id round trip
// folded into subqueries:
//
//  1. `Machine`  -- **unlinked**, not deleted. A host outlives the org it was enrolled into.
//  2. `Session`  -- **unlinked**, not deleted, for the same reason.
//  3. `ProjectCheckout`, `WorkspaceProjectMember` -- deleted, for every project in the workspace.
//  4. `WorkspaceInvite`, `WorkspaceMember`, `WorkspaceProject`, `Workspace` -- deleted.
//
// The order is not arbitrary: the child rows go before the parents so that no statement depends on
// a foreign key having been left dangling, and the machine and session unlinks come first so that
// a failure anywhere after them is still one rollback rather than a half-evicted fleet.
//
// # The three tables the relay's cascade omits, and what actually happens
//
// An earlier version of this comment said `AuthKey` rows *survive* their workspace, and that a
// bearer key for a deleted workspace would still pass `FindAuthKeyByHash`. That is wrong, and
// measuring it is what showed why: `AuthKey_workspaceId_fkey` is `ON DELETE RESTRICT`, so the key
// cannot outlive anything --
//
//	ERROR:  update or delete on table "Workspace" violates foreign key constraint
//	        "AuthKey_workspaceId_fkey" on table "AuthKey"
//
// The real defect is the opposite shape: **a workspace that has ever issued an auth key cannot be
// deleted at all**, and the caller gets a raw 23503 -- a 500 -- from a route that takes care to
// answer a clean 409 when machines exist. `SessionArchive` and `OrgRecoveryShare` share the
// constraint and therefore the failure.
//
// The two halves are treated differently because the rows are:
//
//   - **`AuthKey` is deleted with the workspace.** It is a credential *scoped to* the workspace and
//     meaningless without it; there is nothing for a caller to preserve, and no way to revoke it
//     afterwards, since every route that reaches it is workspace-scoped.
//   - **`SessionArchive` and `OrgRecoveryShare` refuse the delete**, as ErrWorkspaceInUse, so the
//     route can answer 409 the way it already does for machines. These hold data a person may want
//     -- transcripts, and the shares that decrypt them -- and a cascade that destroyed them to
//     satisfy a DELETE would be the kind of silent data loss no status code excuses.
//
// A deliberate divergence from the relay rather than a faithful port, on the grounds that the
// behaviour diverged from is an unhandled 500.
//
// Reports ErrNotFound when there is no such workspace, which is `false` on the TypeScript side and
// the route's 401.
func (s *Session) DeleteWorkspace(ctx context.Context, workspaceID string) error {
	// `FOR UPDATE`, which the relay's existence check does not take: it is what stops two
	// concurrent deletes from both seeing the row and both running the cascade, where the second
	// one's statements are all no-ops except the final delete, which fails.
	var found string
	err := s.tx.QueryRowContext(ctx,
		`SELECT "id" FROM public."Workspace" WHERE "id" = $1 FOR UPDATE`, workspaceID).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("%w: no workspace %q", ErrNotFound, workspaceID)
	}
	if err != nil {
		return fmt.Errorf("org: reading a workspace before deleting it: %w", err)
	}

	// Refuse before deleting anything, rather than letting the final statement raise 23503 after
	// six successful ones. The rollback would make that harmless, but the caller would receive a
	// driver error naming a constraint instead of a sentence naming what to do.
	for _, holder := range []struct{ table, what string }{
		{"SessionArchive", "session archives"},
		{"OrgRecoveryShare", "organisation recovery shares"},
	} {
		var exists bool
		if err := s.tx.QueryRowContext(ctx,
			`SELECT EXISTS (SELECT 1 FROM public."`+holder.table+`" WHERE "workspaceId" = $1)`,
			workspaceID).Scan(&exists); err != nil {
			return fmt.Errorf("org: checking for %s before deleting a workspace: %w", holder.what, err)
		}
		if exists {
			return fmt.Errorf("%w: it still has %s", ErrWorkspaceInUse, holder.what)
		}
	}

	const projectsOfWorkspace = `SELECT "id" FROM public."WorkspaceProject" WHERE "workspaceId" = $1`
	for _, step := range []struct {
		what      string
		statement string
	}{
		{"unlinking the workspace's machines",
			`UPDATE public."Machine" SET "workspaceId" = NULL WHERE "workspaceId" = $1`},
		{"unlinking the projects' sessions",
			`UPDATE public."Session" SET "projectId" = NULL
			  WHERE "projectId" IN (` + projectsOfWorkspace + `)`},
		{"deleting the projects' checkouts",
			`DELETE FROM public."ProjectCheckout"
			  WHERE "projectId" IN (` + projectsOfWorkspace + `)`},
		{"deleting the projects' members",
			`DELETE FROM public."WorkspaceProjectMember"
			  WHERE "projectId" IN (` + projectsOfWorkspace + `)`},
		{"deleting the workspace's invites",
			`DELETE FROM public."WorkspaceInvite" WHERE "workspaceId" = $1`},
		{"deleting the workspace's multi-use invite links",
			`DELETE FROM public."WorkspaceInviteLink" WHERE "workspaceId" = $1`},
		{"deleting the workspace's addressed invitations",
			`DELETE FROM public."WorkspaceInvitation" WHERE "workspaceId" = $1`},
		{"deleting the workspace's join requests",
			`DELETE FROM public."WorkspaceJoinRequest" WHERE "workspaceId" = $1`},
		// Not in the relay's cascade, which is exactly why the relay cannot delete a workspace
		// that has ever issued one. See the doc comment.
		{"deleting the workspace's auth keys",
			`DELETE FROM public."AuthKey" WHERE "workspaceId" = $1`},
		{"deleting the workspace's members",
			`DELETE FROM public."WorkspaceMember" WHERE "workspaceId" = $1`},
		{"deleting the workspace's projects",
			`DELETE FROM public."WorkspaceProject" WHERE "workspaceId" = $1`},
		{"deleting the workspace",
			`DELETE FROM public."Workspace" WHERE "id" = $1`},
	} {
		if _, err := s.tx.ExecContext(ctx, step.statement, workspaceID); err != nil {
			return fmt.Errorf("org: %s: %w", step.what, err)
		}
	}
	return nil
}

// prefixed qualifies a column list with a table alias, so a joined read can reuse the projection
// its scanner is written against instead of spelling it a second time -- which is how the two
// drift.
func prefixed(alias, columns string) string {
	var out []byte
	for i := 0; i < len(columns); i++ {
		if columns[i] == '"' {
			out = append(out, alias...)
			out = append(out, '.')
			// Copy the quoted identifier whole.
			j := i + 1
			for j < len(columns) && columns[j] != '"' {
				j++
			}
			out = append(out, columns[i:j+1]...)
			i = j
			continue
		}
		out = append(out, columns[i])
	}
	return string(out)
}
