package server

import (
	"context"
	"errors"
	"log/slog"
	"net/http"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/org"
	"github.com/AlayaGear/gear-cadre/services/api/internal/password"
)

// `DELETE /auth/account` -- self-service account deletion (#747).
//
// The caller's own account, and nothing but it: the principal comes from the bearer token, never
// from the request. What is deleted, what is anonymised and what refuses the deletion is
// org.Session.DeleteAccount's to say; this handler adds the two things only a route can:
//
//   - **The password, again.** A bearer token is a five-minute credential that a compromised
//     machine, a leaked log or a shoulder-surfed CLI can hand to somebody else, and this is the one
//     route whose effect cannot be undone. So an account that has a password must present it:
//     `password required` (403) when it did not, `password incorrect` (403) when it was wrong --
//     403, not 401, because the token is fine and a 401 tells a client to discard it.
//   - **Not an administrator.** The only accounts with no password are bootstrap admins that sign
//     in by key, for whom the token would be the whole proof, and deleting the last admin is not
//     something a leaked token should be able to do. Administrators are refused (409) and deleted,
//     if at all, with `cadre-api admin delete`.
//   - **A refusal that says what to do.** A deletion that would orphan or destroy a workspace other
//     people use is answered 409 with the workspaces named and why, because "you cannot delete
//     your account" with no reason is a dead end.
//   - **The notices.** After the commit, the daemons of every machine the account could reach are
//     told its share is revoked, and the remaining members of every workspace it left are told the
//     membership changed -- exactly what removing a member sends, so no daemon keeps a deleted
//     account in its share list.
//
// The route is on the credential bucket (CredentialPaths): it runs argon2 on an attacker-supplied
// password, exactly as `/auth/login` does.

// AccountDeletionPath is the route.
const AccountDeletionPath = "/auth/account"

type deleteAccountRequest struct {
	Password string `json:"password"`
}

// registerAccountDeletion mounts the route. With no Erase writer it is still mounted, behind the
// same guard, and answers 501 -- the rule every write on this service follows.
func registerAccountDeletion(mux *http.ServeMux, routes *AccountRoutes) {
	pattern := http.MethodDelete + " " + AccountDeletionPath
	if routes.Erase == nil || routes.Lifecycle == nil {
		mux.Handle(pattern, routes.Verifier.RequireUser(http.HandlerFunc(notServedHere)))
		return
	}
	logger := routes.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	handler := &accountDeletionHandler{routes: routes, log: logger}
	mux.Handle(pattern, routes.Verifier.RequireUser(http.HandlerFunc(handler.serve)))
}

type accountDeletionHandler struct {
	routes *AccountRoutes
	log    *slog.Logger
}

var (
	errWrongPassword    = errors.New("password incorrect")
	errPasswordRequired = errors.New("password required")
	errAdminAccount     = errors.New("administrator accounts are deleted by an operator")
)

func (h *accountDeletionHandler) serve(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	// The house decoder rather than encoding/json, so `null`, a non-string password and an
	// oversized body are answered here exactly as they are on every other write.
	body, parseErr := decodeBody(r, decodeDeleteAccountRequest)

	var report org.AccountDeletion
	err := h.routes.Erase.Do(r.Context(), func(ctx context.Context, session *org.Session) error {
		if parseErr != nil {
			return errRouteBadRequest
		}
		hash, isAdmin, err := session.AccountCredential(ctx, principal.ID)
		if err != nil {
			return err
		}
		if isAdmin {
			return errAdminAccount
		}
		// A non-admin account always has a password; one without is a row something else wrote,
		// and is refused rather than deleted on the strength of a token alone.
		switch {
		case body.Password == "":
			return errPasswordRequired
		case !hash.Valid || !password.Verify(ctx, hash.String, body.Password):
			return errWrongPassword
		}
		report, err = session.DeleteAccount(ctx, h.routes.Lifecycle, principal.ID, principal.ID)
		return err
	})

	var sole *org.SoleOwnerError
	switch {
	case err == nil:
		NotifyAccountDeletion(r.Context(), h.routes.Events, principal.ID, report.Notices)
		// Logged without the email or display name: the account is gone, and the log line is the
		// only record that it existed. The id is what an operator correlates with.
		h.log.Info("account deleted by its owner", "userId", report.UserID,
			"devices", report.Devices, "machines", report.Machines,
			"workspacesDeleted", len(report.WorkspacesDeleted))
		writeJSON(w, http.StatusOK, report)
	case errors.Is(err, errRouteBadRequest):
		writeBadRequest(w)
	case errors.Is(err, errWrongPassword), errors.Is(err, errPasswordRequired):
		writeJSON(w, http.StatusForbidden, map[string]string{"error": err.Error()})
	case errors.Is(err, errAdminAccount):
		writeJSON(w, http.StatusConflict, map[string]string{"error": errAdminAccount.Error()})
	case errors.As(err, &sole):
		// There is no ownership transfer, so the actionable advice is the membership itself: a
		// workspace the account shares must lose its other members (or gain an owner through the
		// relay's operator), and one it holds alone must lose what others left in it.
		writeJSON(w, http.StatusConflict, map[string]any{
			"error": "workspace in use",
			"message": "Your account is the only owner of a workspace other people use, or the last " +
				"member of one that still holds another person's machine or archive. Remove the " +
				"other members and what they left, or ask the relay's operator.",
			"workspaces": sole.Workspaces,
		})
	case errors.Is(err, org.ErrAccountNotFound):
		// The token verified against a floor, so the account existed a moment ago: a concurrent
		// deletion won. Answered as the auth middleware answers a token for a deleted principal.
		writeUnauthorized(w)
	default:
		h.log.Error("account deletion failed", "userId", principal.ID, "error", err)
		writeInternalError(w)
	}
}

// NotifyAccountDeletion sends a deletion's fan-out, after the commit. See org.AccountNotices. The
// route and `cadre-api admin delete` both send it, so the two cannot differ in what a daemon hears.
// A nil sink sends nothing.
func NotifyAccountDeletion(ctx context.Context, events OrgEventSink, userID string, notices org.AccountNotices) {
	if events == nil {
		return
	}
	for _, workspace := range notices.ChangedWorkspaces {
		events.Org(ctx, OrgEvent{Change: orgMemberChanged, WorkspaceID: workspace.WorkspaceID}, workspace.UserIDs)
	}
	for _, machineID := range notices.RevokedMachines {
		events.ShareRevoked(ctx, machineID, userID)
	}
}

// decodeDeleteAccountRequest reads the body of a deletion: a password, and nothing else.
func decodeDeleteAccountRequest(raw []byte) (deleteAccountRequest, error) {
	body, err := decodeObject(raw, func(r reader) deleteAccountRequest {
		var request deleteAccountRequest
		// Optional at the parse, so its absence is `password required` (403) rather than a 400:
		// a client prompting for it needs to know that is what was missing.
		if password := r.optionalStr("password", 0); password != nil {
			request.Password = *password
		}
		return request
	})
	if err != nil {
		return deleteAccountRequest{}, err
	}
	return body, nil
}
