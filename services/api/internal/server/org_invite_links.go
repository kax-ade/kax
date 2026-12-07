package server

import (
	"context"
	"errors"
	"math"
	"net/http"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/org"
)

// InviteLinkMaxTTL and DefaultInviteLinkTTL bound multi-use workspace invite links (#999 §2).
const (
	InviteLinkMaxTTL     = 30 * 24 * time.Hour
	DefaultInviteLinkTTL = 7 * 24 * time.Hour
)

type inviteLinkRedemptionResponse struct {
	UserID      string `json:"userId"`
	DisplayName string `json:"displayName"`
	RedeemedAt  string `json:"redeemedAt"`
}

type workspaceInviteLinkResponse struct {
	ID              string                         `json:"id"`
	Code            string                         `json:"code"`
	WorkspaceID     string                         `json:"workspaceId"`
	Role            string                         `json:"role"`
	CreatedByUserID string                         `json:"createdByUserId"`
	MaxUses         int                            `json:"maxUses"`
	UseCount        int                            `json:"useCount"`
	ExpiresAt       string                         `json:"expiresAt"`
	RevokedAt       *string                        `json:"revokedAt"`
	CreatedAt       string                         `json:"createdAt"`
	Redemptions     []inviteLinkRedemptionResponse `json:"redemptions"`
}

func toWorkspaceInviteLinkInfo(link org.InviteLink) workspaceInviteLinkResponse {
	redemptions := make([]inviteLinkRedemptionResponse, 0, len(link.Redemptions))
	for _, r := range link.Redemptions {
		redemptions = append(redemptions, inviteLinkRedemptionResponse{
			UserID:      r.UserID,
			DisplayName: r.DisplayName,
			RedeemedAt:  isoTimestamp(r.RedeemedAt),
		})
	}
	body := workspaceInviteLinkResponse{
		ID:              link.ID,
		Code:            link.Code,
		WorkspaceID:     link.WorkspaceID,
		Role:            string(link.Role),
		CreatedByUserID: link.CreatedByUserID,
		MaxUses:         link.MaxUses,
		UseCount:        link.UseCount,
		ExpiresAt:       isoTimestamp(link.ExpiresAt),
		CreatedAt:       isoTimestamp(link.CreatedAt),
		Redemptions:     redemptions,
	}
	if link.RevokedAt.Valid {
		revoked := isoTimestamp(link.RevokedAt.Time)
		body.RevokedAt = &revoked
	}
	return body
}

type inviteLinkCreateRequest struct {
	Role       string
	MaxUses    int
	TTLSeconds *jsonInt
}

func decodeInviteLinkCreateRequest(raw []byte) (inviteLinkCreateRequest, error) {
	return decodeObject(raw, func(r reader) inviteLinkCreateRequest {
		body := inviteLinkCreateRequest{
			Role:    string(org.RoleMember),
			MaxUses: 0,
		}
		if role := r.optionalStr("role", 1); role != nil {
			body.Role = *role
		}
		if maxUses := r.optionalInteger("maxUses"); maxUses != nil {
			body.MaxUses = int(*maxUses)
		}
		body.TTLSeconds = r.optionalInteger("ttlSeconds")
		return body
	})
}

func (b inviteLinkCreateRequest) valid() bool {
	if !isRedeemableRole(b.Role) || b.MaxUses < 0 || b.MaxUses > math.MaxInt32 {
		return false
	}
	if b.TTLSeconds != nil {
		seconds := int64(*b.TTLSeconds)
		if seconds <= 0 || seconds > int64(InviteLinkMaxTTL/time.Second) {
			return false
		}
	}
	return true
}

// listInviteLinks serves `GET /workspaces/{id}/invite-links`: `canManage`, concealed.
func (h *orgHandlers) listInviteLinks(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID := r.PathValue("id")

	role, err := org.EffectiveRole(r.Context(), h.routes.Org, principal.ID, org.RoleScope{WorkspaceID: workspaceID})
	if err != nil {
		writeInternalError(w)
		return
	}
	if !org.CanManage(role) {
		conceal(w)
		return
	}
	links, err := h.routes.Org.ListWorkspaceInviteLinks(r.Context(), workspaceID)
	if err != nil {
		writeInternalError(w)
		return
	}
	body := make([]workspaceInviteLinkResponse, 0, len(links))
	for _, link := range links {
		body = append(body, toWorkspaceInviteLinkInfo(link))
	}
	writeJSON(w, http.StatusOK, body)
}

// createInviteLink serves `POST /workspaces/{id}/invite-links`: `canManage`, concealed.
func (h *orgWriteHandlers) createInviteLink(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID := r.PathValue("id")
	body, parseErr := decodeBody(r, decodeInviteLinkCreateRequest)

	var response workspaceInviteLinkResponse
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		if parseErr != nil || !body.valid() {
			return errOrgBadRequest
		}
		if _, err := requireManage(ctx, session, principal.ID, org.RoleScope{WorkspaceID: workspaceID}); err != nil {
			return err
		}
		ttl := DefaultInviteLinkTTL
		if body.TTLSeconds != nil {
			ttl = time.Duration(*body.TTLSeconds) * time.Second
		}
		if ttl > InviteLinkMaxTTL {
			ttl = InviteLinkMaxTTL
		}
		link, err := session.CreateWorkspaceInviteLink(ctx, org.NewInviteLink{
			WorkspaceID:     workspaceID,
			Role:            org.Role(body.Role),
			CreatedByUserID: principal.ID,
			MaxUses:         body.MaxUses,
			ExpiresAt:       h.now().Add(ttl),
		})
		if err != nil {
			return err
		}
		response = toWorkspaceInviteLinkInfo(link)
		return nil
	}, func() { writeJSON(w, http.StatusOK, response) })
}

// revokeInviteLink serves `DELETE /workspaces/{id}/invite-links/{linkId}`: `canManage`, concealed.
func (h *orgWriteHandlers) revokeInviteLink(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID, linkID := r.PathValue("id"), r.PathValue("linkId")

	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		if _, err := requireManage(ctx, session, principal.ID, org.RoleScope{WorkspaceID: workspaceID}); err != nil {
			return err
		}
		if err := session.RevokeWorkspaceInviteLink(ctx, workspaceID, linkID, h.now()); errors.Is(err, org.ErrNotFound) {
			return errOrgConceal
		} else if err != nil {
			return err
		}
		return nil
	}, func() { writeOK(w) })
}
