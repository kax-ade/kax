package org

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/cuid"
)

// inviteLinkCodeLength is 16 symbols from the 32-symbol Crockford-ish alphabet (~80 bits of
// entropy), distinct in length from single-use 10-char WorkspaceInvite codes so the two bearer
// credential spaces cannot collide.
const inviteLinkCodeLength = 16

// InviteLinkRedemption records one user redeeming a multi-use workspace invite link (#999 §2).
type InviteLinkRedemption struct {
	UserID      string
	DisplayName string
	RedeemedAt  time.Time
}

// InviteLink is a row of `public."WorkspaceInviteLink"` with its redemption history.
type InviteLink struct {
	ID              string
	Code            string
	WorkspaceID     string
	Role            Role
	CreatedByUserID string
	MaxUses         int
	UseCount        int
	ExpiresAt       time.Time
	RevokedAt       sql.NullTime
	CreatedAt       time.Time
	Redemptions     []InviteLinkRedemption
}

// NewInviteLink is one multi-use workspace invite link to mint.
type NewInviteLink struct {
	WorkspaceID     string
	Role            Role
	CreatedByUserID string
	MaxUses         int
	ExpiresAt       time.Time
}

const inviteLinkColumns = `"id", "code", "workspaceId", "role", "createdByUserId", ` +
	`"maxUses", "useCount", "expiresAt", "revokedAt", "createdAt"`

func scanInviteLink(row interface{ Scan(...any) error }) (InviteLink, error) {
	var link InviteLink
	err := row.Scan(
		&link.ID, &link.Code, &link.WorkspaceID, &link.Role, &link.CreatedByUserID,
		&link.MaxUses, &link.UseCount, &link.ExpiresAt, &link.RevokedAt, &link.CreatedAt,
	)
	return link, err
}

func generateInviteLinkCode() (string, error) {
	raw := make([]byte, inviteLinkCodeLength)
	if _, err := rand.Read(raw); err != nil {
		return "", fmt.Errorf("org: reading randomness for an invite link code: %w", err)
	}
	code := make([]byte, inviteLinkCodeLength)
	for i, b := range raw {
		code[i] = inviteAlphabet[int(b)%len(inviteAlphabet)]
	}
	return string(code), nil
}

// ListWorkspaceInviteLinks lists a workspace's multi-use invite links newest first, along with
// each link's redemption log (in two queries total, no N+1).
func (r *Repository) ListWorkspaceInviteLinks(ctx context.Context, workspaceID string) ([]InviteLink, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT `+inviteLinkColumns+`
		   FROM public."WorkspaceInviteLink"
		  WHERE "workspaceId" = $1
		  ORDER BY "createdAt" DESC`, workspaceID)
	if err != nil {
		return nil, fmt.Errorf("org: listing workspace invite links: %w", err)
	}
	var links []InviteLink
	indexByID := map[string]int{}
	for rows.Next() {
		link, err := scanInviteLink(rows)
		if err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("org: reading a workspace invite link: %w", err)
		}
		link.Redemptions = []InviteLinkRedemption{}
		indexByID[link.ID] = len(links)
		links = append(links, link)
	}
	if err := closeRows(rows); err != nil {
		return nil, fmt.Errorf("org: listing workspace invite links: %w", err)
	}
	if len(links) == 0 {
		return links, nil
	}

	redRows, err := r.reader.QueryContext(ctx,
		`SELECT r."linkId", r."userId", u."displayName", r."redeemedAt"
		   FROM public."WorkspaceInviteLinkRedemption" r
		   JOIN public."WorkspaceInviteLink" l ON l."id" = r."linkId"
		   JOIN public."User" u ON u."id" = r."userId"
		  WHERE l."workspaceId" = $1
		  ORDER BY r."redeemedAt" ASC`, workspaceID)
	if err != nil {
		return nil, fmt.Errorf("org: listing invite link redemptions: %w", err)
	}
	for redRows.Next() {
		var linkID string
		var red InviteLinkRedemption
		if err := redRows.Scan(&linkID, &red.UserID, &red.DisplayName, &red.RedeemedAt); err != nil {
			_ = redRows.Close()
			return nil, fmt.Errorf("org: reading an invite link redemption: %w", err)
		}
		if idx, ok := indexByID[linkID]; ok {
			links[idx].Redemptions = append(links[idx].Redemptions, red)
		}
	}
	if err := closeRows(redRows); err != nil {
		return nil, fmt.Errorf("org: listing invite link redemptions: %w", err)
	}
	return links, nil
}

// CreateWorkspaceInviteLink mints a multi-use workspace invite link, retrying on a code collision.
func (s *Session) CreateWorkspaceInviteLink(ctx context.Context, input NewInviteLink) (InviteLink, error) {
	id, err := cuid.New()
	if err != nil {
		return InviteLink{}, fmt.Errorf("org: minting an invite link id: %w", err)
	}
	for attempt := 0; attempt < inviteCodeAttempts; attempt++ {
		code, err := generateInviteLinkCode()
		if err != nil {
			return InviteLink{}, err
		}
		created, err := scanInviteLink(s.tx.QueryRowContext(ctx,
			`INSERT INTO public."WorkspaceInviteLink"
			   ("id", "code", "workspaceId", "role", "createdByUserId", "maxUses", "expiresAt")
			 VALUES ($1, $2, $3, $4, $5, $6, $7)
			 ON CONFLICT ("code") DO NOTHING
			 RETURNING `+inviteLinkColumns,
			id, code, input.WorkspaceID, input.Role, input.CreatedByUserID, input.MaxUses, input.ExpiresAt.UTC()))
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return InviteLink{}, fmt.Errorf("org: creating a workspace invite link: %w", err)
		}
		created.Redemptions = []InviteLinkRedemption{}
		return created, nil
	}
	return InviteLink{}, fmt.Errorf("org: could not mint a unique invite link code in %d attempts", inviteCodeAttempts)
}

// RevokeWorkspaceInviteLink stamps `revokedAt` on a link belonging to workspaceID.
//
// Carries both workspaceID and linkID in the predicate (same containment pattern as RevokeAuthKey)
// so a manager of workspace A can never revoke workspace B's link.
func (s *Session) RevokeWorkspaceInviteLink(ctx context.Context, workspaceID, linkID string, at time.Time) error {
	result, err := s.tx.ExecContext(ctx,
		`UPDATE public."WorkspaceInviteLink" SET "revokedAt" = $3
		  WHERE "id" = $2 AND "workspaceId" = $1`,
		workspaceID, linkID, at.UTC())
	if err != nil {
		return fmt.Errorf("org: revoking a workspace invite link: %w", err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return fmt.Errorf("org: revoking a workspace invite link: %w", err)
	}
	if affected == 0 {
		return fmt.Errorf("%w: no invite link %q in workspace %q", ErrNotFound, linkID, workspaceID)
	}
	return nil
}

// ConsumeWorkspaceInviteLinkWithMember atomically claims one use of a multi-use invite link,
// records the redemption, and adds the user to the workspace if they are not already a member
// (never overwriting an existing role).
func (s *Session) ConsumeWorkspaceInviteLinkWithMember(ctx context.Context, code, userID string, now time.Time) (InviteLink, WorkspaceMember, bool, error) {
	var linkID string
	var role Role
	err := s.tx.QueryRowContext(ctx,
		`SELECT "id", "role" FROM public."WorkspaceInviteLink" WHERE "code" = $1 FOR UPDATE`, code).
		Scan(&linkID, &role)
	if errors.Is(err, sql.ErrNoRows) {
		return InviteLink{}, WorkspaceMember{}, false, fmt.Errorf("%w: no such invite link", ErrNotFound)
	}
	if err != nil {
		return InviteLink{}, WorkspaceMember{}, false, fmt.Errorf("org: reading a workspace invite link: %w", err)
	}
	if !IsRedeemable(role) {
		return InviteLink{}, WorkspaceMember{}, false, fmt.Errorf("%w: that invite link carries a role that may not be redeemed", ErrNotFound)
	}

	link, err := scanInviteLink(s.tx.QueryRowContext(ctx,
		`UPDATE public."WorkspaceInviteLink"
		    SET "useCount" = "useCount" + 1
		  WHERE "id" = $1
		    AND "revokedAt" IS NULL
		    AND "expiresAt" > $2
		    AND ("maxUses" = 0 OR "useCount" < "maxUses")
		 RETURNING `+inviteLinkColumns, linkID, now.UTC()))
	if errors.Is(err, sql.ErrNoRows) {
		return InviteLink{}, WorkspaceMember{}, false, fmt.Errorf("%w: that invite link is revoked, spent, or expired", ErrNotFound)
	}
	if err != nil {
		return InviteLink{}, WorkspaceMember{}, false, fmt.Errorf("org: claiming a workspace invite link: %w", err)
	}

	redemptionID, err := cuid.New()
	if err != nil {
		return InviteLink{}, WorkspaceMember{}, false, fmt.Errorf("org: minting a redemption id: %w", err)
	}
	if _, err := s.tx.ExecContext(ctx,
		`INSERT INTO public."WorkspaceInviteLinkRedemption" ("id", "linkId", "userId", "redeemedAt")
		 VALUES ($1, $2, $3, $4)`,
		redemptionID, link.ID, userID, now.UTC()); err != nil {
		return InviteLink{}, WorkspaceMember{}, false, fmt.Errorf("org: recording an invite link redemption: %w", err)
	}

	member, inserted, err := s.addWorkspaceMemberIfAbsent(ctx, link.WorkspaceID, userID, link.Role)
	if err != nil {
		return InviteLink{}, WorkspaceMember{}, false, err
	}
	return link, member, inserted, nil
}
