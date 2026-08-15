package org

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
)

// The workspace-membership writes.
//
// Two upserts that differ by four characters of SQL and by everything else. UpsertWorkspaceMember
// is the manager's route (`PATCH /workspaces/:id/members/:userId`) and may change a role;
// AddWorkspaceMemberIfAbsent is the redemption paths' (`POST /enroll/machine`,
// `POST /invites/workspace/consume`) and may not. See the interface doc at
// `packages/relay/src/store.ts` for the escalations the second one closes.

// memberColumns is the row both upserts return.
const memberColumns = `"workspaceId", "userId", "role", "createdAt"`

// scanMember reads a bare membership -- no display name, because the writes have no reason to
// join `User` and a caller that wants one is doing a read.
func scanMember(row interface{ Scan(...any) error }) (WorkspaceMember, error) {
	var member WorkspaceMember
	err := row.Scan(&member.WorkspaceID, &member.UserID, &member.Role, &member.CreatedAt)
	return member, err
}

// UpsertWorkspaceMember sets a user's role in a workspace, inserting the membership if absent.
//
// This is the only method here that may *change* a role, and the routes that reach it are the ones
// a manager calls. The `owner`-target refusal and the `role: "owner"` body refusal (matrix class 6)
// are route-level rules and are not enforced here -- they are decisions about who may call, not
// about what the row may contain, and the schema clamp that bounds the body is a Zod refusal on the
// way in (class 13).
func (s *Session) UpsertWorkspaceMember(ctx context.Context, workspaceID, userID string, role Role) (WorkspaceMember, error) {
	member, err := scanMember(s.tx.QueryRowContext(ctx,
		`INSERT INTO public."WorkspaceMember" ("workspaceId", "userId", "role")
		 VALUES ($1, $2, $3)
		 ON CONFLICT ("workspaceId", "userId") DO UPDATE SET "role" = EXCLUDED."role"
		 RETURNING `+memberColumns, workspaceID, userID, role))
	if err != nil {
		return WorkspaceMember{}, fmt.Errorf("org: setting a workspace member's role: %w", err)
	}
	return member, nil
}

// AddWorkspaceMemberIfAbsent adds a membership only when the user has none, and returns the role
// they hold either way.
//
// `DO UPDATE SET "userId" = EXCLUDED."userId"` rather than `DO NOTHING`, and the difference is the
// return value: `DO NOTHING` returns no row on conflict, so the method would have to re-read to
// answer "what role do they already hold" and would then be a read-then-write on a row another
// transaction can change in between. Setting a column to itself makes the conflict path an UPDATE,
// which `RETURNING` can see, and leaves `role` untouched -- which is the rule.
//
// That rule is not bookkeeping. Upserting the role here let a stale `admin` credential re-promote
// a demoted user, and let a `viewer` credential handed to the workspace owner demote them: role
// changes performed by whoever holds a bearer secret rather than by a manager calling the route
// that is allowed to do it.
func (s *Session) AddWorkspaceMemberIfAbsent(ctx context.Context, workspaceID, userID string, role Role) (WorkspaceMember, error) {
	member, err := scanMember(s.tx.QueryRowContext(ctx,
		`INSERT INTO public."WorkspaceMember" ("workspaceId", "userId", "role")
		 VALUES ($1, $2, $3)
		 ON CONFLICT ("workspaceId", "userId") DO UPDATE SET "userId" = EXCLUDED."userId"
		 RETURNING `+memberColumns, workspaceID, userID, role))
	if err != nil {
		return WorkspaceMember{}, fmt.Errorf("org: adding a workspace member: %w", err)
	}
	return member, nil
}

// RemoveWorkspaceMember removes a membership **and** every project-member row the user holds in
// that workspace, in one transaction.
//
// # Why the project rows go too
//
// A project-member row is an *override* of a workspace role, not a grant that stands on its own:
// `effectiveRole` returns it verbatim. A row left behind by a departing member keeps handing them
// read and write access to the project while they are absent from `GET /workspaces/:id/members`
// and from their own `GET /org` -- the escalation of issue #102 reached by leaving instead of by
// joining. The relay learned this in b2ea0d5 and put the cascade in the store rather than in the
// one handler that happens to call it, because the route-side bound (`POST`/`PATCH
// /projects/:id/members` refusing a non-member target) is only half an invariant if the other end
// can quietly break it.
//
// # The order, and why the project rows go first
//
// If these were two transactions, failing after the first would leave a workspace member who has
// silently lost their project role -- and failing after the second would leave the escalation. One
// transaction makes both unreachable. TestAFailedMemberRemovalLeavesTheProjectRowsBehind injects a
// failure between them to prove it.
//
// The project-member delete is scoped through `WorkspaceProject`: `WorkspaceProjectMember` carries
// no workspace column, so "their rows in *this* workspace" is a subquery, and getting that wrong
// in the widening direction would delete the user's project roles everywhere on the relay.
//
// Reports ErrNotFound when there was no membership, which is `false` on the TypeScript side.
func (s *Session) RemoveWorkspaceMember(ctx context.Context, workspaceID, userID string) error {
	if _, err := s.tx.ExecContext(ctx,
		`DELETE FROM public."WorkspaceProjectMember"
		  WHERE "userId" = $2
		    AND "projectId" IN (SELECT "id" FROM public."WorkspaceProject" WHERE "workspaceId" = $1)`,
		workspaceID, userID); err != nil {
		return fmt.Errorf("org: dropping a leaver's project memberships: %w", err)
	}

	result, err := s.tx.ExecContext(ctx,
		`DELETE FROM public."WorkspaceMember" WHERE "workspaceId" = $1 AND "userId" = $2`,
		workspaceID, userID)
	if err != nil {
		return fmt.Errorf("org: removing a workspace member: %w", err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return fmt.Errorf("org: removing a workspace member: %w", err)
	}
	if affected == 0 {
		return fmt.Errorf("%w: %q is not a member of workspace %q", ErrNotFound, userID, workspaceID)
	}
	return nil
}

// FindWorkspaceMember reads a user's role in a workspace **on the write transaction**.
//
// On the write transaction rather than through Repository because every caller is a write's gate:
// the owner-target refusal, the non-member refusal on the project-member routes. A rule read on
// another connection can be stale by the time the write lands, and each of these decides whether
// the write happens at all.
//
// Returns ErrNotFound rather than RoleNone for a missing membership: the difference between "no
// row" and "a row whose role is the empty string" is real -- the column is free text with no CHECK
// -- and a caller that must refuse a non-member has to be able to tell them apart.
func (s *Session) FindWorkspaceMember(ctx context.Context, workspaceID, userID string) (Role, error) {
	var role Role
	err := s.tx.QueryRowContext(ctx,
		`SELECT "role" FROM public."WorkspaceMember" WHERE "workspaceId" = $1 AND "userId" = $2`,
		workspaceID, userID).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		return RoleNone, fmt.Errorf("%w: %q is not a member of workspace %q", ErrNotFound, userID, workspaceID)
	}
	if err != nil {
		return RoleNone, fmt.Errorf("org: reading a workspace member: %w", err)
	}
	return role, nil
}
