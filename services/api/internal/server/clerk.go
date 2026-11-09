package server

import (
	"context"
	"crypto/subtle"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/accounts"
	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/clerk"
)

const clerkStateCookie = "cadre_clerk_state"
const clerkSessionCookie = "cadre_clerk_handoff"
const clerkDeletionCookie = "cadre_clerk_deletion"

type clerkAttempt struct {
	State          string
	Verifier       string
	Next           string
	ExpectedUserID string
}

var errClerkAccountMismatch = errors.New("clerk: confirmation belongs to another account")

type clerkHandoff struct {
	Token string `json:"token"`
	Next  string `json:"next"`
}

func registerClerk(mux *http.ServeMux, routes *AccountRoutes) {
	if routes.Clerk == nil || routes.Writes == nil {
		return
	}
	logger := routes.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	h := &accountWriteHandlers{routes: routes, log: logger}
	mux.HandleFunc("GET /auth/clerk/start", h.clerkStart)
	mux.Handle("POST /auth/clerk/confirm-deletion", routes.Verifier.RequireUser(http.HandlerFunc(h.clerkConfirmDeletion)))
	mux.HandleFunc("GET /auth/clerk/callback", h.clerkCallback)
	mux.HandleFunc("POST /auth/clerk/session", h.clerkSession)
}

func safeClerkNext(raw string) string {
	if len(raw) > 1024 || !strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, "//") || strings.ContainsAny(raw, "\\\r\n\t") {
		return "/"
	}
	for _, ch := range raw {
		if ch < 32 || ch == 127 {
			return "/"
		}
	}
	return raw
}

// HTTPS cookies use the browser-enforced host prefix: a sibling subdomain cannot
// plant an otherwise valid OAuth cookie with Domain or a more specific Path.
func clerkCookieName(baseURL, name string) string {
	if strings.HasPrefix(baseURL, "https://") {
		return "__Host-" + name
	}
	return name // loopback HTTP development only
}

func (h *accountWriteHandlers) clerkCookie(w http.ResponseWriter, name, value string, maxAge int) {
	http.SetCookie(w, &http.Cookie{Name: clerkCookieName(h.routes.WebBaseURL, name), Value: value, Path: "/", MaxAge: maxAge,
		Secure: strings.HasPrefix(h.routes.WebBaseURL, "https://"), HttpOnly: true, SameSite: http.SameSiteLaxMode})
}

func (h *accountWriteHandlers) clerkStart(w http.ResponseWriter, r *http.Request) {
	h.clerkBegin(w, r, "")
}

func (h *accountWriteHandlers) clerkConfirmDeletion(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Origin") != h.routes.WebBaseURL {
		writeUnauthorized(w)
		return
	}
	principal, _ := auth.PrincipalFrom(r.Context())
	h.clerkBegin(w, r, principal.ID)
}

func (h *accountWriteHandlers) clerkBegin(w http.ResponseWriter, r *http.Request, expectedUserID string) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	state, err := clerk.Random()
	if err != nil {
		writeInternalError(w)
		return
	}
	verifier, err := clerk.Random()
	if err != nil {
		writeInternalError(w)
		return
	}
	attempt := clerkAttempt{State: state, Verifier: verifier, Next: safeClerkNext(r.URL.Query().Get("next")), ExpectedUserID: expectedUserID}
	cookie, err := h.routes.Clerk.Seal(clerkStateCookie, attempt, clerk.Lifetime)
	if err != nil {
		writeInternalError(w)
		return
	}
	h.clerkCookie(w, clerkStateCookie, cookie, int(clerk.Lifetime.Seconds()))
	// A previous interrupted handoff must not survive a new sign-in attempt.
	h.clerkCookie(w, clerkSessionCookie, "", -1)
	h.clerkCookie(w, clerkDeletionCookie, "", -1)
	authorize := h.routes.Clerk.Authorize(state, verifier, h.routes.WebBaseURL+"/auth/clerk/callback")
	if expectedUserID != "" {
		writeJSON(w, http.StatusOK, map[string]string{"url": authorize})
		return
	}
	http.Redirect(w, r, authorize, http.StatusFound)
}

func (h *accountWriteHandlers) clerkFailure(w http.ResponseWriter, r *http.Request, next, code string) {
	http.Redirect(w, r, "/login?"+url.Values{"next": {safeClerkNext(next)}, "authError": {code}}.Encode(), http.StatusSeeOther)
}

func (h *accountWriteHandlers) clerkAttemptFailure(w http.ResponseWriter, r *http.Request, attempt clerkAttempt, code string) {
	if attempt.ExpectedUserID != "" {
		http.Redirect(w, r, "/account?"+url.Values{"authError": {code}}.Encode(), http.StatusSeeOther)
		return
	}
	h.clerkFailure(w, r, attempt.Next, code)
}

func (h *accountWriteHandlers) clerkCallback(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	cookie, err := r.Cookie(clerkCookieName(h.routes.WebBaseURL, clerkStateCookie))
	h.clerkCookie(w, clerkStateCookie, "", -1)
	var attempt clerkAttempt
	if err != nil || h.routes.Clerk.Open(clerkStateCookie, cookie.Value, &attempt) != nil || attempt.State == "" ||
		subtle.ConstantTimeCompare([]byte(attempt.State), []byte(r.URL.Query().Get("state"))) != 1 {
		h.clerkFailure(w, r, "/", "clerk_failed")
		return
	}
	code := r.URL.Query().Get("code")
	if r.URL.Query().Get("error") != "" || code == "" || len(code) > 4096 {
		h.clerkAttemptFailure(w, r, attempt, "clerk_failed")
		return
	}
	// Network calls precede the database transaction. No Clerk token is persisted.
	profile, err := h.routes.Clerk.Exchange(r.Context(), code, attempt.Verifier, h.routes.WebBaseURL+"/auth/clerk/callback")
	if err != nil {
		failure := "clerk_failed"
		if errors.Is(err, clerk.ErrUnavailable) {
			failure = "clerk_unavailable"
		}
		h.clerkAttemptFailure(w, r, attempt, failure)
		return
	}
	var handoff, deletionProof string
	err = h.routes.Writes.Do(r.Context(), func(ctx context.Context, session *accounts.Session) error {
		user, err := session.ResolveClerk(ctx, h.routes.Clerk.Config.Issuer, profile)
		if err != nil {
			return err
		}
		if attempt.ExpectedUserID != "" && user.ID != attempt.ExpectedUserID {
			return errClerkAccountMismatch
		}
		token, err := h.mint(ctx, session, user.ID, "")
		if err != nil {
			return err
		}
		if attempt.ExpectedUserID != "" {
			deletionProof, err = h.routes.Clerk.Seal(clerkDeletionCookie, user.ID, clerk.Lifetime)
			return err
		}
		handoff, err = h.routes.Clerk.Seal(clerkSessionCookie, clerkHandoff{Token: token, Next: attempt.Next}, time.Minute)
		return err
	})
	if err != nil {
		failure := "clerk_unavailable"
		switch {
		case errors.Is(err, errClerkAccountMismatch):
			failure = "clerk_account_mismatch"
		case errors.Is(err, accounts.ErrClerkConflict):
			failure = "clerk_conflict"
		case errors.Is(err, errRouteSuspended):
			failure = "clerk_suspended"
		}
		h.clerkAttemptFailure(w, r, attempt, failure)
		return
	}
	if attempt.ExpectedUserID != "" {
		h.clerkCookie(w, clerkDeletionCookie, deletionProof, int(clerk.Lifetime.Seconds()))
		http.Redirect(w, r, "/account", http.StatusSeeOther)
		return
	}
	h.clerkCookie(w, clerkSessionCookie, handoff, 60)
	http.Redirect(w, r, "/login/clerk", http.StatusSeeOther)
}

// The callback hands an access token to this browser only, through an HttpOnly
// cookie and a same-origin POST. No relay token travels in a URL or provider page.
func (h *accountWriteHandlers) clerkSession(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Header.Get("Origin") != h.routes.WebBaseURL {
		writeUnauthorized(w)
		return
	}
	cookie, err := r.Cookie(clerkCookieName(h.routes.WebBaseURL, clerkSessionCookie))
	h.clerkCookie(w, clerkSessionCookie, "", -1)
	var handoff clerkHandoff
	if err != nil || h.routes.Clerk.Open(clerkSessionCookie, cookie.Value, &handoff) != nil {
		writeUnauthorized(w)
		return
	}
	writeJSON(w, http.StatusOK, handoff)
}

func localLoginDisabled(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusForbidden, map[string]string{"error": "local login disabled"})
}

func (h *accountDeletionHandler) clerkConfirmed(r *http.Request, userID string) bool {
	if h.routes.Clerk == nil || r.Header.Get("Origin") != h.routes.WebBaseURL {
		return false
	}
	cookie, err := r.Cookie(clerkCookieName(h.routes.WebBaseURL, clerkDeletionCookie))
	if err != nil {
		return false
	}
	var confirmed string
	return h.routes.Clerk.Open(clerkDeletionCookie, cookie.Value, &confirmed) == nil && confirmed == userID
}
