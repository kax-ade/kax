package org

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/cuid"
)

// Domain errors for addressed invitations and public-workspace join requests (#999 §1).
var (
	ErrAlreadyMember        = errors.New("org: user is already a member of that workspace")
	ErrDuplicateInvitation  = errors.New("org: user already has a pending invitation to that workspace")
	ErrDuplicateJoinRequest = errors.New("org: user already has a pending join request for that workspace")
	ErrJoinRequestCooldown  = errors.New("org: join request cooldown is still active")
	ErrWorkspaceNotPublic   = errors.New("org: workspace is not public")
)

// InvitationStatus is `public."WorkspaceInvitation".status`.
type InvitationStatus string

const (
	InvitationPending  InvitationStatus = "pending"
	InvitationAccepted InvitationStatus = "accepted"
	InvitationDeclined InvitationStatus = "declined"
	InvitationRevoked  InvitationStatus = "revoked"
)

// JoinRequestStatus is `public."WorkspaceJoinRequest".status`.
type JoinRequestStatus string

const (
	JoinRequestPending  JoinRequestStatus = "pending"
	JoinRequestApproved JoinRequestStatus = "approved"
	JoinRequestDenied   JoinRequestStatus = "denied"
)

// WorkspaceInvitation is an addressed invitation row joined with workspace and user display names.
type WorkspaceInvitation struct {
	ID                     string
	WorkspaceID            string
	WorkspaceName          string
	InvitedUserID          string
	InvitedUserDisplayName string
	Role                   Role
	InvitedByUserID        string
	InvitedByDisplayName   string
	Status                 InvitationStatus
	CreatedAt              time.Time
	DecidedAt              sql.NullTime
}

// NewWorkspaceInvitation is the input to CreateWorkspaceInvitation.
type NewWorkspaceInvitation struct {
	WorkspaceID     string
	InvitedUserID   string
	Role            Role
	InvitedByUserID string
}

// PublicWorkspaceSummary is one row of `GET /workspaces/public`.
//
// Deliberately narrow (#999 §1): existence, name, optional description, and member count only.
// Projects, members, and machines are never included.
type PublicWorkspaceSummary struct {
	WorkspaceID string
	Name        string
	Description sql.NullString
	MemberCount int
}

// WorkspaceJoinRequest is one row of `public."WorkspaceJoinRequest"` joined with the requester's
// display name.
type WorkspaceJoinRequest struct {
	ID              string
	WorkspaceID     string
	UserID          string
	DisplayName     string
	Status          JoinRequestStatus
	Message         sql.NullString
	CreatedAt       time.Time
	DecidedByUserID sql.NullString
	DecidedAt       sql.NullTime
}

// --- reads ----------------------------------------------------------------------------------

// ListPendingInvitationsForUser lists pending addressed invitations addressed to userID, newest first.
func (r *Repository) ListPendingInvitationsForUser(ctx context.Context, userID string) ([]WorkspaceInvitation, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT i."id", i."workspaceId", w."name", i."invitedUserId", invitee."displayName",
		        i."role", i."invitedByUserId", COALESCE(inviter."displayName", ''),
		        i."status", i."createdAt", i."decidedAt"
		   FROM public."WorkspaceInvitation" i
		   JOIN public."Workspace" w ON w."id" = i."workspaceId"
		   JOIN public."User" invitee ON invitee."id" = i."invitedUserId"
		   LEFT JOIN public."User" inviter ON inviter."id" = i."invitedByUserId"
		  WHERE i."invitedUserId" = $1 AND i."status" = 'pending'
		  ORDER BY i."createdAt" DESC`, userID)
	if err != nil {
		return nil, fmt.Errorf("org: listing pending invitations: %w", err)
	}
	return scanInvitations(rows, "listing pending invitations")
}

// ListWorkspaceInvitations lists pending addressed invitations sent for a workspace, newest first.
func (r *Repository) ListWorkspaceInvitations(ctx context.Context, workspaceID string) ([]WorkspaceInvitation, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT i."id", i."workspaceId", w."name", i."invitedUserId", invitee."displayName",
		        i."role", i."invitedByUserId", COALESCE(inviter."displayName", ''),
		        i."status", i."createdAt", i."decidedAt"
		   FROM public."WorkspaceInvitation" i
		   JOIN public."Workspace" w ON w."id" = i."workspaceId"
		   JOIN public."User" invitee ON invitee."id" = i."invitedUserId"
		   LEFT JOIN public."User" inviter ON inviter."id" = i."invitedByUserId"
		  WHERE i."workspaceId" = $1 AND i."status" = 'pending'
		  ORDER BY i."createdAt" DESC`, workspaceID)
	if err != nil {
		return nil, fmt.Errorf("org: listing workspace invitations: %w", err)
	}
	return scanInvitations(rows, "listing workspace invitations")
}

func scanInvitations(rows *sql.Rows, what string) ([]WorkspaceInvitation, error) {
	var out []WorkspaceInvitation
	for rows.Next() {
		var inv WorkspaceInvitation
		if err := rows.Scan(
			&inv.ID, &inv.WorkspaceID, &inv.WorkspaceName,
			&inv.InvitedUserID, &inv.InvitedUserDisplayName,
			&inv.Role, &inv.InvitedByUserID, &inv.InvitedByDisplayName,
			&inv.Status, &inv.CreatedAt, &inv.DecidedAt,
		); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("org: reading an invitation: %w", err)
		}
		out = append(out, inv)
	}
	if err := closeRows(rows); err != nil {
		return nil, fmt.Errorf("org: %s: %w", what, err)
	}
	return out, nil
}

// ListPublicWorkspaces lists workspaces marked `visibility = 'public'` with their member counts.
func (r *Repository) ListPublicWorkspaces(ctx context.Context) ([]PublicWorkspaceSummary, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT w."id", w."name", w."description",
		        (SELECT COUNT(*) FROM public."WorkspaceMember" m WHERE m."workspaceId" = w."id")
		   FROM public."Workspace" w
		  WHERE w."visibility" = 'public'
		  ORDER BY w."name" ASC, w."createdAt" ASC`)
	if err != nil {
		return nil, fmt.Errorf("org: listing public workspaces: %w", err)
	}
	var out []PublicWorkspaceSummary
	for rows.Next() {
		var item PublicWorkspaceSummary
		if err := rows.Scan(&item.WorkspaceID, &item.Name, &item.Description, &item.MemberCount); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("org: reading a public workspace: %w", err)
		}
		out = append(out, item)
	}
	if err := closeRows(rows); err != nil {
		return nil, fmt.Errorf("org: listing public workspaces: %w", err)
	}
	return out, nil
}

// ListWorkspaceJoinRequests lists pending join requests for a workspace, oldest first.
func (r *Repository) ListWorkspaceJoinRequests(ctx context.Context, workspaceID string) ([]WorkspaceJoinRequest, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT jr."id", jr."workspaceId", jr."userId", u."displayName",
		        jr."status", jr."message", jr."createdAt", jr."decidedByUserId", jr."decidedAt"
		   FROM public."WorkspaceJoinRequest" jr
		   JOIN public."User" u ON u."id" = jr."userId"
		  WHERE jr."workspaceId" = $1 AND jr."status" = 'pending'
		  ORDER BY jr."createdAt" ASC`, workspaceID)
	if err != nil {
		return nil, fmt.Errorf("org: listing workspace join requests: %w", err)
	}
	var out []WorkspaceJoinRequest
	for rows.Next() {
		var req WorkspaceJoinRequest
		if err := rows.Scan(
			&req.ID, &req.WorkspaceID, &req.UserID, &req.DisplayName,
			&req.Status, &req.Message, &req.CreatedAt, &req.DecidedByUserID, &req.DecidedAt,
		); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("org: reading a workspace join request: %w", err)
		}
		out = append(out, req)
	}
	if err := closeRows(rows); err != nil {
		return nil, fmt.Errorf("org: listing workspace join requests: %w", err)
	}
	return out, nil
}

// --- writes ---------------------------------------------------------------------------------

// FindUserByEmail reads one directory user by email (case-insensitive) on the write transaction.
func (s *Session) FindUserByEmail(ctx context.Context, email string) (DirectoryUser, error) {
	var user DirectoryUser
	var devices []byte
	err := s.tx.QueryRowContext(ctx,
		`SELECT `+directoryUserColumns+`
		   FROM public."User" u
		  WHERE LOWER(u."email") = LOWER($1)
		  ORDER BY (u."email" = $1) DESC, u."createdAt" ASC
		  LIMIT 1`, email).
		Scan(&user.ID, &user.DisplayName, &devices)
	if errors.Is(err, sql.ErrNoRows) {
		return DirectoryUser{}, fmt.Errorf("%w: no user with that email", ErrNotFound)
	}
	if err != nil {
		return DirectoryUser{}, fmt.Errorf("org: reading a user by email: %w", err)
	}
	if user.Devices, err = scanDeviceKeys(devices, user.ID); err != nil {
		return DirectoryUser{}, err
	}
	return user, nil
}

// CreateWorkspaceInvitation creates a pending addressed invitation for an existing user.
func (s *Session) CreateWorkspaceInvitation(ctx context.Context, input NewWorkspaceInvitation) (WorkspaceInvitation, error) {
	workspace, err := s.FindWorkspace(ctx, input.WorkspaceID)
	if err != nil {
		return WorkspaceInvitation{}, err
	}
	// Refuse inviting someone who is already a member.
	if _, err := s.FindWorkspaceMember(ctx, input.WorkspaceID, input.InvitedUserID); err == nil {
		return WorkspaceInvitation{}, ErrAlreadyMember
	} else if !errors.Is(err, ErrNotFound) {
		return WorkspaceInvitation{}, err
	}
	invitee, err := s.FindUserByID(ctx, input.InvitedUserID)
	if err != nil {
		return WorkspaceInvitation{}, err
	}
	inviterName := ""
	if inviter, err := s.FindUserByID(ctx, input.InvitedByUserID); err == nil {
		inviterName = inviter.DisplayName
	} else if !errors.Is(err, ErrNotFound) {
		return WorkspaceInvitation{}, err
	}

	id, err := cuid.New()
	if err != nil {
		return WorkspaceInvitation{}, fmt.Errorf("org: minting an invitation id: %w", err)
	}
	var inv WorkspaceInvitation
	err = s.tx.QueryRowContext(ctx,
		`INSERT INTO public."WorkspaceInvitation"
		   ("id", "workspaceId", "invitedUserId", "role", "invitedByUserId", "status")
		 VALUES ($1, $2, $3, $4, $5, 'pending')
		 RETURNING "id", "workspaceId", "invitedUserId", "role", "invitedByUserId", "status", "createdAt", "decidedAt"`,
		id, input.WorkspaceID, input.InvitedUserID, input.Role, input.InvitedByUserID).
		Scan(&inv.ID, &inv.WorkspaceID, &inv.InvitedUserID, &inv.Role,
			&inv.InvitedByUserID, &inv.Status, &inv.CreatedAt, &inv.DecidedAt)
	if isUniqueViolation(err, "WorkspaceInvitation_pending_unique") {
		return WorkspaceInvitation{}, ErrDuplicateInvitation
	}
	if err != nil {
		return WorkspaceInvitation{}, fmt.Errorf("org: creating a workspace invitation: %w", err)
	}
	inv.WorkspaceName = workspace.Name
	inv.InvitedUserDisplayName = invitee.DisplayName
	inv.InvitedByDisplayName = inviterName
	return inv, nil
}

// AcceptWorkspaceInvitation accepts a pending invitation addressed to userID and adds the user to
// the workspace if they are not already a member (never overwriting an existing role).
func (s *Session) AcceptWorkspaceInvitation(ctx context.Context, invitationID, userID string, now time.Time) (WorkspaceInvitation, WorkspaceMember, bool, error) {
	var inv WorkspaceInvitation
	err := s.tx.QueryRowContext(ctx,
		`SELECT "id", "workspaceId", "invitedUserId", "role", "invitedByUserId", "status", "createdAt", "decidedAt"
		   FROM public."WorkspaceInvitation"
		  WHERE "id" = $1 FOR UPDATE`, invitationID).
		Scan(&inv.ID, &inv.WorkspaceID, &inv.InvitedUserID, &inv.Role,
			&inv.InvitedByUserID, &inv.Status, &inv.CreatedAt, &inv.DecidedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return WorkspaceInvitation{}, WorkspaceMember{}, false, fmt.Errorf("%w: no such invitation", ErrNotFound)
	}
	if err != nil {
		return WorkspaceInvitation{}, WorkspaceMember{}, false, fmt.Errorf("org: reading a workspace invitation: %w", err)
	}
	if inv.InvitedUserID != userID || inv.Status != InvitationPending {
		return WorkspaceInvitation{}, WorkspaceMember{}, false, fmt.Errorf("%w: invitation is not actionable", ErrNotFound)
	}
	if !IsRedeemable(inv.Role) {
		return WorkspaceInvitation{}, WorkspaceMember{}, false, fmt.Errorf("%w: invitation carries an unredeemable role", ErrNotFound)
	}

	err = s.tx.QueryRowContext(ctx,
		`UPDATE public."WorkspaceInvitation"
		    SET "status" = 'accepted', "decidedAt" = $2
		  WHERE "id" = $1 AND "status" = 'pending'
		  RETURNING "status", "decidedAt"`,
		invitationID, now.UTC()).Scan(&inv.Status, &inv.DecidedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return WorkspaceInvitation{}, WorkspaceMember{}, false, fmt.Errorf("%w: invitation is no longer pending", ErrNotFound)
	}
	if err != nil {
		return WorkspaceInvitation{}, WorkspaceMember{}, false, fmt.Errorf("org: accepting a workspace invitation: %w", err)
	}

	member, inserted, err := s.addWorkspaceMemberIfAbsent(ctx, inv.WorkspaceID, userID, inv.Role)
	if err != nil {
		return WorkspaceInvitation{}, WorkspaceMember{}, false, err
	}
	return inv, member, inserted, nil
}

// DeclineWorkspaceInvitation marks a pending invitation addressed to userID as declined.
func (s *Session) DeclineWorkspaceInvitation(ctx context.Context, invitationID, userID string, now time.Time) error {
	result, err := s.tx.ExecContext(ctx,
		`UPDATE public."WorkspaceInvitation"
		    SET "status" = 'declined', "decidedAt" = $3
		  WHERE "id" = $1 AND "invitedUserId" = $2 AND "status" = 'pending'`,
		invitationID, userID, now.UTC())
	if err != nil {
		return fmt.Errorf("org: declining a workspace invitation: %w", err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return fmt.Errorf("org: declining a workspace invitation: %w", err)
	}
	if affected == 0 {
		return fmt.Errorf("%w: no pending invitation %q for user %q", ErrNotFound, invitationID, userID)
	}
	return nil
}

// CreateJoinRequest files a pending join request for a public workspace, enforcing membership,
// duplicate-request, and post-denial cooldown guards.
func (s *Session) CreateJoinRequest(ctx context.Context, workspaceID, userID, message string, now time.Time, cooldown time.Duration) (WorkspaceJoinRequest, error) {
	workspace, err := s.FindWorkspace(ctx, workspaceID)
	if err != nil {
		return WorkspaceJoinRequest{}, err
	}
	if workspace.Visibility != VisibilityPublic {
		return WorkspaceJoinRequest{}, fmt.Errorf("%w: workspace %q is not public", ErrNotFound, workspaceID)
	}
	if _, err := s.FindWorkspaceMember(ctx, workspaceID, userID); err == nil {
		return WorkspaceJoinRequest{}, ErrAlreadyMember
	} else if !errors.Is(err, ErrNotFound) {
		return WorkspaceJoinRequest{}, err
	}

	if cooldown > 0 {
		var lastDenied sql.NullTime
		err := s.tx.QueryRowContext(ctx,
			`SELECT "decidedAt"
			   FROM public."WorkspaceJoinRequest"
			  WHERE "workspaceId" = $1 AND "userId" = $2 AND "status" = 'denied'
			  ORDER BY "decidedAt" DESC
			  LIMIT 1`, workspaceID, userID).Scan(&lastDenied)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return WorkspaceJoinRequest{}, fmt.Errorf("org: checking join request cooldown: %w", err)
		}
		if lastDenied.Valid && lastDenied.Time.Add(cooldown).After(now.UTC()) {
			return WorkspaceJoinRequest{}, ErrJoinRequestCooldown
		}
	}

	user, err := s.FindUserByID(ctx, userID)
	if err != nil {
		return WorkspaceJoinRequest{}, err
	}

	id, err := cuid.New()
	if err != nil {
		return WorkspaceJoinRequest{}, fmt.Errorf("org: minting a join request id: %w", err)
	}
	var msg any
	if message != "" {
		msg = message
	}
	var req WorkspaceJoinRequest
	err = s.tx.QueryRowContext(ctx,
		`INSERT INTO public."WorkspaceJoinRequest"
		   ("id", "workspaceId", "userId", "status", "message")
		 VALUES ($1, $2, $3, 'pending', $4)
		 RETURNING "id", "workspaceId", "userId", "status", "message", "createdAt", "decidedByUserId", "decidedAt"`,
		id, workspaceID, userID, msg).
		Scan(&req.ID, &req.WorkspaceID, &req.UserID, &req.Status, &req.Message,
			&req.CreatedAt, &req.DecidedByUserID, &req.DecidedAt)
	if isUniqueViolation(err, "WorkspaceJoinRequest_pending_unique") {
		return WorkspaceJoinRequest{}, ErrDuplicateJoinRequest
	}
	if err != nil {
		return WorkspaceJoinRequest{}, fmt.Errorf("org: creating a join request: %w", err)
	}
	req.DisplayName = user.DisplayName
	return req, nil
}

// DecideJoinRequest approves or denies a pending join request.
//
// An approved join request ALWAYS lands the requester at `RoleViewer` (#999 §1 decision 4) and
// never overwrites an existing membership role.
func (s *Session) DecideJoinRequest(ctx context.Context, workspaceID, userID, decidedByUserID string, approve bool, now time.Time) (WorkspaceJoinRequest, WorkspaceMember, bool, error) {
	if approve {
		// Lock the workspace row so a concurrent switch to private cannot race past the
		// public-workspace composition guard (#999 §1). Denying a stale request stays allowed so
		// managers can clear the queue after making a workspace private.
		workspace, err := s.FindWorkspace(ctx, workspaceID)
		if err != nil {
			return WorkspaceJoinRequest{}, WorkspaceMember{}, false, err
		}
		if workspace.Visibility != VisibilityPublic {
			return WorkspaceJoinRequest{}, WorkspaceMember{}, false, ErrWorkspaceNotPublic
		}
	}
	nextStatus := JoinRequestDenied
	if approve {
		nextStatus = JoinRequestApproved
	}
	var req WorkspaceJoinRequest
	err := s.tx.QueryRowContext(ctx,
		`UPDATE public."WorkspaceJoinRequest"
		    SET "status" = $3, "decidedByUserId" = $4, "decidedAt" = $5
		  WHERE "workspaceId" = $1 AND "userId" = $2 AND "status" = 'pending'
		  RETURNING "id", "workspaceId", "userId", "status", "message", "createdAt", "decidedByUserId", "decidedAt"`,
		workspaceID, userID, string(nextStatus), decidedByUserID, now.UTC()).
		Scan(&req.ID, &req.WorkspaceID, &req.UserID, &req.Status, &req.Message,
			&req.CreatedAt, &req.DecidedByUserID, &req.DecidedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return WorkspaceJoinRequest{}, WorkspaceMember{}, false, fmt.Errorf("%w: no pending join request", ErrNotFound)
	}
	if err != nil {
		return WorkspaceJoinRequest{}, WorkspaceMember{}, false, fmt.Errorf("org: deciding a join request: %w", err)
	}
	if user, err := s.FindUserByID(ctx, userID); err == nil {
		req.DisplayName = user.DisplayName
	} else if !errors.Is(err, ErrNotFound) {
		return WorkspaceJoinRequest{}, WorkspaceMember{}, false, err
	}

	if !approve {
		return req, WorkspaceMember{}, false, nil
	}
	// Decision 4 (#999 §1): public-workspace joiners always land at `viewer`.
	member, inserted, err := s.addWorkspaceMemberIfAbsent(ctx, workspaceID, userID, RoleViewer)
	if err != nil {
		return WorkspaceJoinRequest{}, WorkspaceMember{}, false, err
	}
	return req, member, inserted, nil
}
