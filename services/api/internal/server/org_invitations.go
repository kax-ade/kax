package server

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/org"
)

// DefaultJoinRequestCooldown is how long a denied requester must wait before submitting another
// join request for the same public workspace (#999 §1).
const DefaultJoinRequestCooldown = 24 * time.Hour

const (
	maxWorkspaceDescriptionLen = 500
	maxJoinRequestMessageLen   = 500
)

// --- response bodies ----------------------------------------------------------------------------

type workspaceInvitationResponse struct {
	ID                     string  `json:"id"`
	WorkspaceID            string  `json:"workspaceId"`
	WorkspaceName          string  `json:"workspaceName"`
	InvitedUserID          string  `json:"invitedUserId"`
	InvitedUserDisplayName string  `json:"invitedUserDisplayName"`
	Role                   string  `json:"role"`
	InvitedByUserID        string  `json:"invitedByUserId"`
	InvitedByDisplayName   string  `json:"invitedByDisplayName"`
	Status                 string  `json:"status"`
	CreatedAt              string  `json:"createdAt"`
	DecidedAt              *string `json:"decidedAt"`
}

func toWorkspaceInvitationInfo(inv org.WorkspaceInvitation) workspaceInvitationResponse {
	body := workspaceInvitationResponse{
		ID:                     inv.ID,
		WorkspaceID:            inv.WorkspaceID,
		WorkspaceName:          inv.WorkspaceName,
		InvitedUserID:          inv.InvitedUserID,
		InvitedUserDisplayName: inv.InvitedUserDisplayName,
		Role:                   string(inv.Role),
		InvitedByUserID:        inv.InvitedByUserID,
		InvitedByDisplayName:   inv.InvitedByDisplayName,
		Status:                 string(inv.Status),
		CreatedAt:              isoTimestamp(inv.CreatedAt),
	}
	if inv.DecidedAt.Valid {
		decided := isoTimestamp(inv.DecidedAt.Time)
		body.DecidedAt = &decided
	}
	return body
}

type publicWorkspaceSummaryResponse struct {
	WorkspaceID string  `json:"workspaceId"`
	Name        string  `json:"name"`
	Description *string `json:"description,omitempty"`
	MemberCount int     `json:"memberCount"`
}

func toPublicWorkspaceSummary(item org.PublicWorkspaceSummary) publicWorkspaceSummaryResponse {
	body := publicWorkspaceSummaryResponse{
		WorkspaceID: item.WorkspaceID,
		Name:        item.Name,
		MemberCount: item.MemberCount,
	}
	if item.Description.Valid && item.Description.String != "" {
		desc := item.Description.String
		body.Description = &desc
	}
	return body
}

type workspaceJoinRequestResponse struct {
	ID              string  `json:"id"`
	WorkspaceID     string  `json:"workspaceId"`
	UserID          string  `json:"userId"`
	DisplayName     string  `json:"displayName"`
	Status          string  `json:"status"`
	Message         *string `json:"message,omitempty"`
	CreatedAt       string  `json:"createdAt"`
	DecidedByUserID *string `json:"decidedByUserId,omitempty"`
	DecidedAt       *string `json:"decidedAt,omitempty"`
}

func toWorkspaceJoinRequestInfo(req org.WorkspaceJoinRequest) workspaceJoinRequestResponse {
	body := workspaceJoinRequestResponse{
		ID:          req.ID,
		WorkspaceID: req.WorkspaceID,
		UserID:      req.UserID,
		DisplayName: req.DisplayName,
		Status:      string(req.Status),
		CreatedAt:   isoTimestamp(req.CreatedAt),
	}
	if req.Message.Valid && req.Message.String != "" {
		msg := req.Message.String
		body.Message = &msg
	}
	if req.DecidedByUserID.Valid {
		decider := req.DecidedByUserID.String
		body.DecidedByUserID = &decider
	}
	if req.DecidedAt.Valid {
		decided := isoTimestamp(req.DecidedAt.Time)
		body.DecidedAt = &decided
	}
	return body
}

// --- request decoders ---------------------------------------------------------------------------

type workspaceUpdateRequest struct {
	Name             *string
	Visibility       *string
	Description      *string
	ClearDescription bool
}

func decodeWorkspaceUpdateRequest(raw []byte) (workspaceUpdateRequest, error) {
	return decodeObject(raw, func(r reader) workspaceUpdateRequest {
		body := workspaceUpdateRequest{
			Name:       r.optionalStr("name", 1),
			Visibility: r.optionalStr("visibility", 1),
		}
		body.Description, body.ClearDescription = r.nullableStr("description", 0)
		return body
	})
}

func (b workspaceUpdateRequest) valid() bool {
	if b.Name == nil && b.Visibility == nil && b.Description == nil && !b.ClearDescription {
		return false
	}
	if b.Visibility != nil {
		switch org.Visibility(*b.Visibility) {
		case org.VisibilityPrivate, org.VisibilityPublic:
		default:
			return false
		}
	}
	if b.Description != nil && len(*b.Description) > maxWorkspaceDescriptionLen {
		return false
	}
	return true
}

func (b workspaceUpdateRequest) wantsPublic() bool {
	return b.Visibility != nil && org.Visibility(*b.Visibility) == org.VisibilityPublic
}

type invitationCreateRequest struct {
	UserID *string
	Email  *string
	Role   string
}

func decodeInvitationCreateRequest(raw []byte) (invitationCreateRequest, error) {
	return decodeObject(raw, func(r reader) invitationCreateRequest {
		body := invitationCreateRequest{
			UserID: r.optionalStr("userId", 1),
			Email:  r.optionalStr("email", 1),
			Role:   string(org.RoleMember),
		}
		if role := r.optionalStr("role", 1); role != nil {
			body.Role = *role
		}
		return body
	})
}

func (b invitationCreateRequest) valid() bool {
	hasUser := b.UserID != nil && strings.TrimSpace(*b.UserID) != ""
	hasEmail := b.Email != nil && strings.TrimSpace(*b.Email) != ""
	if hasUser == hasEmail {
		// Require exactly one of userId or email.
		return false
	}
	return isRedeemableRole(b.Role)
}

type joinRequestCreateRequest struct {
	Message *string
}

func decodeJoinRequestCreateRequest(raw []byte) (joinRequestCreateRequest, error) {
	return decodeObject(raw, func(r reader) joinRequestCreateRequest {
		return joinRequestCreateRequest{
			Message: r.optionalStr("message", 0),
		}
	})
}

func (b joinRequestCreateRequest) valid() bool {
	return b.Message == nil || len(*b.Message) <= maxJoinRequestMessageLen
}

type joinRequestDecisionRequest struct {
	Decision string
}

func decodeJoinRequestDecisionRequest(raw []byte) (joinRequestDecisionRequest, error) {
	return decodeObject(raw, func(r reader) joinRequestDecisionRequest {
		return joinRequestDecisionRequest{Decision: r.str("decision")}
	})
}

func (b joinRequestDecisionRequest) valid() bool {
	return b.Decision == "approve" || b.Decision == "deny"
}

// --- read handlers ------------------------------------------------------------------------------

// listMyInvitations serves `GET /invitations`: pending addressed invitations for the caller.
func (h *orgHandlers) listMyInvitations(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	invitations, err := h.routes.Org.ListPendingInvitationsForUser(r.Context(), principal.ID)
	if err != nil {
		writeInternalError(w)
		return
	}
	body := make([]workspaceInvitationResponse, 0, len(invitations))
	for _, inv := range invitations {
		body = append(body, toWorkspaceInvitationInfo(inv))
	}
	writeJSON(w, http.StatusOK, body)
}

// listWorkspaceInvitations serves `GET /workspaces/{id}/invitations`: `canManage`, concealed.
func (h *orgHandlers) listWorkspaceInvitations(w http.ResponseWriter, r *http.Request) {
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
	invitations, err := h.routes.Org.ListWorkspaceInvitations(r.Context(), workspaceID)
	if err != nil {
		writeInternalError(w)
		return
	}
	body := make([]workspaceInvitationResponse, 0, len(invitations))
	for _, inv := range invitations {
		body = append(body, toWorkspaceInvitationInfo(inv))
	}
	writeJSON(w, http.StatusOK, body)
}

// listPublicWorkspaces serves `GET /workspaces/public` behind RequireUser (#999 §1 decision 2).
//
// Returns an empty slice when public workspaces are disabled on this deployment. Never includes
// projects, member lists, or machines.
func (h *orgHandlers) listPublicWorkspaces(w http.ResponseWriter, r *http.Request) {
	if !h.routes.AllowPublicWorkspaces {
		writeJSON(w, http.StatusOK, []publicWorkspaceSummaryResponse{})
		return
	}
	items, err := h.routes.Org.ListPublicWorkspaces(r.Context())
	if err != nil {
		writeInternalError(w)
		return
	}
	body := make([]publicWorkspaceSummaryResponse, 0, len(items))
	for _, item := range items {
		body = append(body, toPublicWorkspaceSummary(item))
	}
	writeJSON(w, http.StatusOK, body)
}

// listWorkspaceJoinRequests serves `GET /workspaces/{id}/join-requests`: `canManage`, concealed.
func (h *orgHandlers) listWorkspaceJoinRequests(w http.ResponseWriter, r *http.Request) {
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
	requests, err := h.routes.Org.ListWorkspaceJoinRequests(r.Context(), workspaceID)
	if err != nil {
		writeInternalError(w)
		return
	}
	body := make([]workspaceJoinRequestResponse, 0, len(requests))
	for _, req := range requests {
		body = append(body, toWorkspaceJoinRequestInfo(req))
	}
	writeJSON(w, http.StatusOK, body)
}

// --- write handlers -----------------------------------------------------------------------------

func (h *orgWriteHandlers) joinRequestCooldown() time.Duration {
	if h.routes.JoinRequestCooldown <= 0 {
		return DefaultJoinRequestCooldown
	}
	return h.routes.JoinRequestCooldown
}

// createInvitation serves `POST /workspaces/{id}/invitations`: `canManage`, concealed.
func (h *orgWriteHandlers) createInvitation(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID := r.PathValue("id")
	body, parseErr := decodeBody(r, decodeInvitationCreateRequest)

	var response workspaceInvitationResponse
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		if parseErr != nil || !body.valid() {
			return errOrgBadRequest
		}
		if _, err := requireManage(ctx, session, principal.ID, org.RoleScope{WorkspaceID: workspaceID}); err != nil {
			return err
		}

		var target org.DirectoryUser
		var err error
		if body.UserID != nil {
			target, err = session.FindUserByID(ctx, strings.TrimSpace(*body.UserID))
		} else {
			target, err = session.FindUserByEmail(ctx, strings.TrimSpace(*body.Email))
		}
		if errors.Is(err, org.ErrNotFound) {
			return errOrgBadRequest
		}
		if err != nil {
			return err
		}

		inv, err := session.CreateWorkspaceInvitation(ctx, org.NewWorkspaceInvitation{
			WorkspaceID:     workspaceID,
			InvitedUserID:   target.ID,
			Role:            org.Role(body.Role),
			InvitedByUserID: principal.ID,
		})
		switch {
		case errors.Is(err, org.ErrNotFound):
			return errOrgConceal
		case errors.Is(err, org.ErrAlreadyMember):
			return errOrgAlreadyMember
		case errors.Is(err, org.ErrDuplicateInvitation):
			return errOrgDuplicateInvitation
		case err != nil:
			return err
		}
		response = toWorkspaceInvitationInfo(inv)
		return nil
	}, func() { writeJSON(w, http.StatusOK, response) })
}

// acceptInvitation serves `POST /invitations/{id}/accept`.
//
// Only the addressed invitee may accept. Unknown, already-decided, or other-user invitation ids
// all answer the same concealed 401 so invitation ids cannot be enumerated.
func (h *orgWriteHandlers) acceptInvitation(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	invitationID := r.PathValue("id")

	var response workspaceInfoResponse
	var fanout memberFanout
	var membershipAdded bool
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		inv, member, inserted, err := session.AcceptWorkspaceInvitation(ctx, invitationID, principal.ID, h.now())
		if errors.Is(err, org.ErrNotFound) {
			return errOrgConceal
		}
		if err != nil {
			return err
		}
		workspace, err := session.FindWorkspace(ctx, inv.WorkspaceID)
		if errors.Is(err, org.ErrNotFound) {
			return errOrgConceal
		}
		if err != nil {
			return err
		}
		response = toWorkspaceInfo(workspace, member.Role)
		membershipAdded = inserted
		if !inserted {
			return nil
		}
		fanout, err = computeNewMemberFanout(ctx, session, inv.WorkspaceID, principal.ID)
		return err
	}, func() {
		if membershipAdded {
			h.emitMemberChange(r.Context(), response.WorkspaceID, principal.ID, fanout)
		}
		writeJSON(w, http.StatusOK, response)
	})
}

// declineInvitation serves `POST /invitations/{id}/decline`.
func (h *orgWriteHandlers) declineInvitation(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	invitationID := r.PathValue("id")

	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		err := session.DeclineWorkspaceInvitation(ctx, invitationID, principal.ID, h.now())
		if errors.Is(err, org.ErrNotFound) {
			return errOrgConceal
		}
		return err
	}, func() { writeOK(w) })
}

// createJoinRequest serves `POST /workspaces/{id}/join-requests`.
func (h *orgWriteHandlers) createJoinRequest(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID := r.PathValue("id")
	body, parseErr := decodeBody(r, decodeJoinRequestCreateRequest)

	var response workspaceJoinRequestResponse
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		if parseErr != nil || !body.valid() {
			return errOrgBadRequest
		}
		if !h.routes.AllowPublicWorkspaces {
			return errOrgPublicWorkspacesDisabled
		}
		message := ""
		if body.Message != nil {
			message = strings.TrimSpace(*body.Message)
		}
		req, err := session.CreateJoinRequest(ctx, workspaceID, principal.ID, message, h.now(), h.joinRequestCooldown())
		switch {
		case errors.Is(err, org.ErrNotFound):
			return errOrgConceal
		case errors.Is(err, org.ErrAlreadyMember):
			return errOrgAlreadyMember
		case errors.Is(err, org.ErrDuplicateJoinRequest):
			return errOrgDuplicateJoinRequest
		case errors.Is(err, org.ErrJoinRequestCooldown):
			return errOrgJoinRequestCooldown
		case err != nil:
			return err
		}
		response = toWorkspaceJoinRequestInfo(req)
		return nil
	}, func() { writeJSON(w, http.StatusOK, response) })
}

// decideJoinRequest serves `PATCH /workspaces/{id}/join-requests/{userId}`: `canManage`, concealed.
//
// Approving a join request always lands the requester at `viewer`, and the machine share fan-out
// runs through `org.EffectiveRole` (which enforces the public-workspace composition guard in
// `rolelattice.EffectiveGridPermission`), guaranteeing no daemon receives a `collaborator` grant
// from a public-workspace join.
func (h *orgWriteHandlers) decideJoinRequest(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID, targetUserID := r.PathValue("id"), r.PathValue("userId")
	body, parseErr := decodeBody(r, decodeJoinRequestDecisionRequest)

	var response workspaceJoinRequestResponse
	var fanout memberFanout
	var membershipAdded bool
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		if parseErr != nil || !body.valid() {
			return errOrgBadRequest
		}
		if _, err := requireManage(ctx, session, principal.ID, org.RoleScope{WorkspaceID: workspaceID}); err != nil {
			return err
		}
		approve := body.Decision == "approve"
		if approve && !h.routes.AllowPublicWorkspaces {
			return errOrgPublicWorkspacesDisabled
		}
		req, _, inserted, err := session.DecideJoinRequest(ctx, workspaceID, targetUserID, principal.ID, approve, h.now())
		if errors.Is(err, org.ErrNotFound) {
			return errOrgConceal
		}
		if errors.Is(err, org.ErrWorkspaceNotPublic) {
			return errOrgWorkspaceNotPublic
		}
		if err != nil {
			return err
		}
		response = toWorkspaceJoinRequestInfo(req)
		membershipAdded = approve && inserted
		if !membershipAdded {
			return nil
		}
		fanout, err = computeNewMemberFanout(ctx, session, workspaceID, targetUserID)
		return err
	}, func() {
		if membershipAdded {
			h.emitMemberChange(r.Context(), workspaceID, targetUserID, fanout)
		}
		writeJSON(w, http.StatusOK, response)
	})
}

func computeNewMemberFanout(ctx context.Context, session *org.Session, workspaceID, userID string) (memberFanout, error) {
	var fanout memberFanout
	machines, err := session.ListMachinesInWorkspace(ctx, workspaceID)
	if err != nil {
		return fanout, err
	}
	target, err := session.FindUserByID(ctx, userID)
	if err != nil {
		return fanout, err
	}
	if len(target.Devices) == 0 {
		return fanout, nil
	}
	for _, machine := range machines {
		if machine.OwnerUserID == userID {
			continue
		}
		role, err := org.EffectiveRole(ctx, session, userID, org.RoleScope{MachineID: machine.ID})
		if err != nil {
			return memberFanout{}, err
		}
		if org.CanRead(role) {
			fanout.shares = append(fanout.shares, MachineShare{
				MachineID:   machine.ID,
				UserID:      userID,
				Role:        string(org.ToDaemonShareRole(role)),
				PublicKey:   target.PublicKey(),
				Devices:     target.Devices,
				DisplayName: target.DisplayName,
			})
		}
	}
	return fanout, nil
}
