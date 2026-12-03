package org

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sort"

	"github.com/AlayaGear/gear-cadre/services/api/internal/lifecycle"
)

// # Deleting an account (#747)
//
// Every foreign key into `public."User"` is ON DELETE RESTRICT and about ten tables hold a user id
// with no foreign key at all, so an account cannot be deleted by deleting its row: the delete
// either fails or leaves rows naming a user that no longer exists. DeleteAccount removes, in one
// transaction, every row that belongs to the account, and bumps the authorization epoch of the
// user, each of its devices and each of its machines, so every token already issued to them stops
// verifying and the relay drops their sockets (internal/relay's revocation watcher).
//
// It lives here rather than in internal/accounts because most of what it touches is this
// package's -- workspaces, memberships, machines and their sessions -- and because it must reuse
// DeleteWorkspace's cascade inside the same transaction, which a second package's Session cannot
// share.
//
// # What happens to what the account shared with other people
//
//   - **Workspaces where it is the only member** are deleted with it, through DeleteWorkspace --
//     unless they hold something of somebody else's (a former member's machine, archive or org
//     recovery share), which blocks the deletion rather than being destroyed or orphaned.
//   - **Workspaces with other members and another owner** lose only this member.
//   - **Workspaces where it is the only owner and others are members** block the deletion.
//     Deleting the workspace would destroy other people's data and leaving it would strand them
//     with nobody able to manage it; there is no ownership-transfer route yet.
//   - **Machines it enrolled** are deleted, with their sessions, checkouts, shares, key grants,
//     fences and mentions. Other people lose access to them; that is what deleting the owner of a
//     machine means.
//   - **Its session archives** are deleted (chunks and key wraps cascade). The objects in the
//     bucket are not: nothing here talks to S3. They are unreadable without the deleted keys, and
//     `cadre-relay archive-audit` reports them as orphans.
//   - **Recovery material it held for others** -- social-recovery shares sealed to its devices and
//     organisation recovery shares held by them -- is deleted, because nothing can open it once
//     those devices are gone. That can leave another user's or a workspace's recovery below its
//     threshold; the report counts the rows so the caller can say so.
//   - **Rows that only mention it** in someone else's history are anonymised rather than deleted:
//     the invite it redeemed and the last sender of a mention.
//
// # What this cannot stop
//
// Share, KeyGrant, Mention, RecoveryShare and SessionArchive have no foreign key to the user or
// the machine, so the row locks taken here do not serialise a concurrent insert into them: a row
// written by another process in the same instant can survive. The deletion's notices (below) are
// what stop the daemons that would write such rows from continuing to.
//
// # Telling the rest of the system
//
// The deletion returns AccountNotices: which machines' daemons must drop the account from their
// share lists, and which workspaces' members must re-read their membership. The route sends them
// after the commit, as every other access-removing route does.

// ErrSoleOwner refuses a deletion that would orphan or destroy something other people use.
var ErrSoleOwner = errors.New("the account's deletion would orphan or destroy a workspace other people use")

// ErrAccountNotFound reports that there is no such account.
var ErrAccountNotFound = errors.New("no such account")

// SoleOwnerError names the workspaces that block a deletion. errors.Is(err, ErrSoleOwner) holds.
type SoleOwnerError struct {
	Workspaces []WorkspaceRef
}

// WorkspaceRef is a workspace named in a refusal or a report.
type WorkspaceRef struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	// Reason is set on a refusal: BlockedSoleOwner (other members, no other owner) or BlockedInUse
	// (only member, but it holds another person's machine, archive or recovery share).
	Reason string `json:"reason,omitempty"`
}

// The two refusal reasons.
const (
	BlockedSoleOwner = "sole owner"
	BlockedInUse     = "in use"
)

func (e *SoleOwnerError) Error() string {
	return fmt.Sprintf("%v (%d workspace(s))", ErrSoleOwner, len(e.Workspaces))
}

func (e *SoleOwnerError) Unwrap() error { return ErrSoleOwner }

// AccountDeletion is what DeleteAccount removed, for the route's answer and the admin CLI's.
type AccountDeletion struct {
	UserID             string         `json:"userId"`
	Devices            int            `json:"devices"`
	Machines           int            `json:"machines"`
	WorkspacesDeleted  []WorkspaceRef `json:"workspacesDeleted"`
	MembershipsRemoved int            `json:"membershipsRemoved"`
	// RecoverySharesHeld counts the social and organisation recovery shares its devices held for
	// other people, which are gone with them. See the section above.
	RecoverySharesHeld int `json:"recoverySharesHeld"`
	// Notices is what the caller must tell the rest of the system after the commit.
	Notices AccountNotices `json:"-"`
}

// AccountNotices is the fan-out a deletion owes.
type AccountNotices struct {
	// RevokedMachines are other people's machines the account could reach -- by a direct share or
	// through a workspace it was a member of. Each daemon must be told the account's share is
	// revoked, or it keeps the account in its share list.
	RevokedMachines []string
	// ChangedWorkspaces are the workspaces that lost the account as a member and survive, with the
	// members who remain -- the audience of a `member.changed`.
	ChangedWorkspaces []WorkspaceAudience
}

// WorkspaceAudience is one surviving workspace and who is still in it.
type WorkspaceAudience struct {
	WorkspaceID string
	UserIDs     []string
}

// DeleteAccount deletes an account and everything that belongs to it. See the section above for
// what that is and what happens to what it shared. actorUserID is who asked (the account itself,
// or empty for an operator) and is recorded on the epoch events.
func (s *Session) DeleteAccount(ctx context.Context, store *lifecycle.Store, userID, actorUserID string) (AccountDeletion, error) {
	report := AccountDeletion{UserID: userID, WorkspacesDeleted: []WorkspaceRef{}}
	if store == nil {
		return report, errors.New("org: DeleteAccount needs the lifecycle store to revoke the account's tokens")
	}
	if err := lifecycle.LockPublishingOwner(ctx, s.tx, userID, true); err != nil {
		return report, err
	}

	// The user row first, then its machines, then its workspaces, each in id order: one lock
	// order for every deletion, so two of them cannot deadlock on each other's rows.
	var found string
	var email sql.NullString
	err := s.tx.QueryRowContext(ctx,
		`SELECT "id", "email" FROM public."User" WHERE "id" = $1 FOR UPDATE`, userID).Scan(&found, &email)
	if errors.Is(err, sql.ErrNoRows) {
		return report, fmt.Errorf("%w: %q", ErrAccountNotFound, userID)
	}
	if err != nil {
		return report, fmt.Errorf("org: locking the account to delete: %w", err)
	}

	devices, err := s.idList(ctx,
		`SELECT "id" FROM public."Device" WHERE "userId" = $1 ORDER BY "id"`, userID)
	if err != nil {
		return report, err
	}
	machines, err := s.idList(ctx,
		`SELECT "id" FROM public."Machine" WHERE "ownerUserId" = $1 ORDER BY "id" FOR UPDATE`, userID)
	if err != nil {
		return report, err
	}

	// Workspaces before anything is deleted, because a refusal must leave everything as it was.
	plan, err := s.planWorkspaces(ctx, userID, devices)
	if err != nil {
		return report, err
	}
	if len(plan.blocked) > 0 {
		return report, &SoleOwnerError{Workspaces: plan.blocked}
	}

	// Who must be told, read before the rows that say so are gone.
	revoked, err := s.reachableMachines(ctx, userID, machines)
	if err != nil {
		return report, err
	}
	report.Notices.RevokedMachines = revoked
	report.Notices.ChangedWorkspaces = plan.changed

	if err := s.tx.QueryRowContext(ctx,
		`SELECT count(*) FROM public."WorkspaceMember" WHERE "userId" = $1`, userID).Scan(&report.MembershipsRemoved); err != nil {
		return report, fmt.Errorf("org: counting the account's memberships: %w", err)
	}
	if err := s.tx.QueryRowContext(ctx, `
		SELECT (SELECT count(*) FROM public."RecoveryShare" WHERE "guardianDeviceId" = ANY($1::text[]))
		     + (SELECT count(*) FROM public."OrgRecoveryShare" WHERE "adminDeviceId" = ANY($1::text[]))`,
		devices).Scan(&report.RecoverySharesHeld); err != nil {
		return report, fmt.Errorf("org: counting the recovery shares the account held: %w", err)
	}

	// What the account holds or is named in, across everybody's resources.
	u, d, m := userID, devices, machines
	deleteSteps := make([]step, 0, 12)
	if email.Valid && email.String != "" {
		deleteSteps = append(deleteSteps, step{
			"reclaim links for its email address",
			`DELETE FROM public."EmailReclaim" WHERE lower("email") = lower($1)`,
			[]any{email.String},
		})
	}
	deleteSteps = append(deleteSteps, []step{
		{"its session archives", `DELETE FROM public."SessionArchive" WHERE "ownerUserId" = $1`, []any{u}},
		{"key grants to it, its devices and its machines",
			`DELETE FROM public."KeyGrant"
			  WHERE "granteeUserId" = $1 OR "granteeDeviceId" = ANY($2::text[]) OR "machineId" = ANY($3::text[])`,
			[]any{u, d, m}},
		{"shares to it and of its machines",
			`DELETE FROM public."Share" WHERE "userId" = $1 OR "machineId" = ANY($2::text[])`, []any{u, m}},
		{"mentions awaiting it", `DELETE FROM public."Mention" WHERE "userId" = $1`, []any{u}},
		{"anonymising the mentions it sent",
			`UPDATE public."Mention" SET "lastFromUserId" = NULL WHERE "lastFromUserId" = $1`, []any{u}},
		{"recovery shares of it and held by its devices",
			`DELETE FROM public."RecoveryShare" WHERE "userId" = $1 OR "guardianDeviceId" = ANY($2::text[])`,
			[]any{u, d}},
		{"organisation recovery shares held by its devices",
			`DELETE FROM public."OrgRecoveryShare" WHERE "adminDeviceId" = ANY($1::text[])`, []any{d}},
		{"its recovery wraps",
			`DELETE FROM public."UserRecoveryWrap" WHERE "userId" = $1 OR "deviceId" = ANY($2::text[])`,
			[]any{u, d}},
		{"invites it created", `DELETE FROM public."WorkspaceInvite" WHERE "createdByUserId" = $1`, []any{u}},
		{"anonymising the invites it redeemed",
			`UPDATE public."WorkspaceInvite" SET "usedByUserId" = NULL WHERE "usedByUserId" = $1`, []any{u}},
		{"auth keys it created", `DELETE FROM public."AuthKey" WHERE "createdByUserId" = $1`, []any{u}},
		{"its project memberships", `DELETE FROM public."WorkspaceProjectMember" WHERE "userId" = $1`, []any{u}},
	}...)
	if err := s.steps(ctx, deleteSteps); err != nil {
		return report, err
	}

	for _, workspace := range plan.deleted {
		if err := s.DeleteWorkspace(ctx, workspace.ID); err != nil {
			// planWorkspaces already refused every workspace holding somebody else's rows, so this
			// is a row written since -- surfaced as the same refusal rather than a bare failure.
			if errors.Is(err, ErrWorkspaceInUse) {
				workspace.Reason = BlockedInUse
				return report, &SoleOwnerError{Workspaces: []WorkspaceRef{workspace}}
			}
			return report, fmt.Errorf("org: deleting workspace %q, which only this account used: %w", workspace.ID, err)
		}
		report.WorkspacesDeleted = append(report.WorkspacesDeleted, workspace)
	}

	if err := s.steps(ctx, []step{
		{"its remaining workspace memberships", `DELETE FROM public."WorkspaceMember" WHERE "userId" = $1`, []any{u}},
	}); err != nil {
		return report, err
	}
	if err := s.deleteMachineRows(ctx, m); err != nil {
		return report, err
	}
	if err := s.steps(ctx, []step{
		// Its credentials.
		{"its device sign-in requests", `DELETE FROM public."DeviceAuthRequest" WHERE "userId" = $1`, []any{u}},
		{"its email verifications", `DELETE FROM public."EmailVerification" WHERE "userId" = $1`, []any{u}},
		{"its refresh tokens",
			`DELETE FROM public."RefreshToken" WHERE "userId" = $1 OR "deviceId" = ANY($2::text[])`, []any{u, d}},
		{"its devices", `DELETE FROM public."Device" WHERE "userId" = $1`, []any{u}},
		// And the account. UserRootWrap cascades; the avatar is on the row.
		{"the account", `DELETE FROM public."User" WHERE "id" = $1`, []any{u}},
	}); err != nil {
		return report, err
	}

	// A suspension of the account goes with it: nothing is left for it to suspend, and the
	// operator's free-text reason is not something to keep about an account that asked to be
	// erased.
	if _, err := store.Unsuspend(ctx, s.tx, userID); err != nil {
		return report, err
	}

	// Revocation last, in the same transaction: a committed deletion always revokes, and a rolled
	// back one never does. The epoch table has no foreign key, so these outlive the rows -- which
	// is what makes a token issued before the deletion fail against something.
	detail := lifecycle.Detail{ActorUserID: actorUserID}
	subjects := []lifecycle.Subject{{Kind: lifecycle.KindUser, ID: userID}}
	for _, id := range devices {
		subjects = append(subjects, lifecycle.Subject{Kind: lifecycle.KindDevice, ID: id})
	}
	for _, id := range machines {
		subjects = append(subjects, lifecycle.Subject{Kind: lifecycle.KindMachine, ID: id})
	}
	for _, subject := range subjects {
		if _, err := store.BumpEpoch(ctx, s.tx, subject, lifecycle.ReasonDeleted, detail); err != nil {
			return report, fmt.Errorf("org: revoking %s: %w", subject, err)
		}
	}

	report.Devices, report.Machines = len(devices), len(machines)
	return report, nil
}

// AccountCredential reads what a route needs before an irreversible change to an account: its
// password hash (Invalid when it has none -- a bootstrap admin that signs in by key) and whether it
// is an administrator. On the write transaction. ErrAccountNotFound when there is no such account.
func (s *Session) AccountCredential(ctx context.Context, userID string) (hash sql.NullString, isAdmin bool, err error) {
	err = s.tx.QueryRowContext(ctx,
		`SELECT "passwordHash", "isAdmin" FROM public."User" WHERE "id" = $1`, userID).Scan(&hash, &isAdmin)
	if errors.Is(err, sql.ErrNoRows) {
		return hash, false, fmt.Errorf("%w: %q", ErrAccountNotFound, userID)
	}
	if err != nil {
		return hash, false, fmt.Errorf("org: reading the account's credential: %w", err)
	}
	return hash, isAdmin, nil
}

// deleteMachineRows deletes machines and every row that is RESTRICT on them, children first.
// Mentions and role policies cascade from Session and Machine. Key grants and shares of the
// machines are the caller's to have removed (DeleteAccount does it with the account's own; a lone
// machine removal does it itself).
func (s *Session) deleteMachineRows(ctx context.Context, machines []string) error {
	return s.steps(ctx, []step{
		{"the machines' checkouts", `DELETE FROM public."ProjectCheckout" WHERE "machineId" = ANY($1::text[])`, []any{machines}},
		{"the machines' sessions", `DELETE FROM public."Session" WHERE "machineId" = ANY($1::text[])`, []any{machines}},
		{"the machines' fences", `DELETE FROM public."MachineFence" WHERE "machineId" = ANY($1::text[])`, []any{machines}},
		{"the machines", `DELETE FROM public."Machine" WHERE "id" = ANY($1::text[])`, []any{machines}},
	})
}

// step is one statement of a deletion, with exactly the arguments it references: an argument a
// statement does not use has no inferable type, and Postgres refuses to prepare it.
type step struct {
	what      string
	statement string
	args      []any
}

func (s *Session) steps(ctx context.Context, steps []step) error {
	for _, step := range steps {
		if _, err := s.tx.ExecContext(ctx, step.statement, step.args...); err != nil {
			return fmt.Errorf("org: deleting an account, %s: %w", step.what, err)
		}
	}
	return nil
}

// idList reads one column of ids.
func (s *Session) idList(ctx context.Context, query string, args ...any) ([]string, error) {
	rows, err := s.tx.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("org: reading ids: %w", err)
	}
	defer func() { _ = rows.Close() }()
	ids := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("org: reading ids: %w", err)
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// workspacePlan is what a deletion does to each workspace the account is a member of.
type workspacePlan struct {
	deleted []WorkspaceRef      // only member, nothing of anybody else's: deleted with it
	blocked []WorkspaceRef      // refuses the deletion
	changed []WorkspaceAudience // survives without it: its remaining members are told
}

// planWorkspaces sorts every workspace the account is a member of.
//
// Two statements, not one, and the split is the point: the workspaces are locked first (in id
// order), and the counts are read by a second statement, which under READ COMMITTED takes a fresh
// snapshot *after* the locks are held. Counting in the locking statement itself would read the
// snapshot from before a concurrent invite redemption that the lock then waited on, and delete a
// workspace with a member who had just joined.
func (s *Session) planWorkspaces(ctx context.Context, userID string, devices []string) (workspacePlan, error) {
	var plan workspacePlan
	locked, err := s.idList(ctx, `
		SELECT w."id" FROM public."Workspace" w
		  JOIN public."WorkspaceMember" m ON m."workspaceId" = w."id"
		 WHERE m."userId" = $1
		 ORDER BY w."id"
		   FOR UPDATE OF w`, userID)
	if err != nil || len(locked) == 0 {
		return plan, err
	}

	rows, err := s.tx.QueryContext(ctx, `
		SELECT w."id", w."name", me."role",
		       array_to_json(ARRAY(SELECT o."userId" FROM public."WorkspaceMember" o
		              WHERE o."workspaceId" = w."id" AND o."userId" <> $1 ORDER BY o."userId"))::text,
		       EXISTS (SELECT 1 FROM public."WorkspaceMember" o
		                WHERE o."workspaceId" = w."id" AND o."userId" <> $1 AND o."role" = $3),
		       EXISTS (SELECT 1 FROM public."Machine" mc
		                WHERE mc."workspaceId" = w."id" AND mc."ownerUserId" <> $1)
		    OR EXISTS (SELECT 1 FROM public."SessionArchive" a
		                WHERE a."workspaceId" = w."id" AND a."ownerUserId" <> $1)
		    OR EXISTS (SELECT 1 FROM public."OrgRecoveryShare" r
		                WHERE r."workspaceId" = w."id" AND r."adminDeviceId" <> ALL($4::text[]))
		  FROM public."Workspace" w
		  JOIN public."WorkspaceMember" me ON me."workspaceId" = w."id" AND me."userId" = $1
		 WHERE w."id" = ANY($2::text[])
		 ORDER BY w."name", w."id"`, userID, locked, string(RoleOwner), devices)
	if err != nil {
		return plan, fmt.Errorf("org: reading the account's workspaces: %w", err)
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var ref WorkspaceRef
		var role, othersJSON string
		var others []string
		var otherOwner, foreign bool
		if err := rows.Scan(&ref.ID, &ref.Name, &role, &othersJSON, &otherOwner, &foreign); err != nil {
			return plan, fmt.Errorf("org: reading the account's workspaces: %w", err)
		}
		// JSON rather than a Postgres array: database/sql through pgx's stdlib shim cannot scan an
		// array into a slice, and a separator-joined string would be one id containing it away
		// from splitting wrong.
		if err := json.Unmarshal([]byte(othersJSON), &others); err != nil {
			return plan, fmt.Errorf("org: reading a workspace's other members: %w", err)
		}
		switch {
		case len(others) == 0 && foreign:
			ref.Reason = BlockedInUse
			plan.blocked = append(plan.blocked, ref)
		case len(others) == 0:
			plan.deleted = append(plan.deleted, ref)
		case role == string(RoleOwner) && !otherOwner:
			ref.Reason = BlockedSoleOwner
			plan.blocked = append(plan.blocked, ref)
		default:
			plan.changed = append(plan.changed, WorkspaceAudience{WorkspaceID: ref.ID, UserIDs: others})
		}
	}
	if err := rows.Err(); err != nil {
		return plan, fmt.Errorf("org: reading the account's workspaces: %w", err)
	}
	sort.Slice(plan.blocked, func(i, j int) bool { return plan.blocked[i].Name < plan.blocked[j].Name })
	return plan, nil
}
