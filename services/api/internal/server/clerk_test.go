package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/accountexport"
	"github.com/AlayaGear/gear-cadre/services/api/internal/accounts"
	"github.com/AlayaGear/gear-cadre/services/api/internal/clerk"
)

func newClerkHarness(t *testing.T, name string, only bool, profile clerk.Profile) *accountHarness {
	t.Helper()
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/oauth/token":
			if r.FormValue("code") != "valid-code" {
				http.Error(w, "bad code", 400)
				return
			}
			_, _ = fmt.Fprint(w, `{"access_token":"provider-secret","token_type":"Bearer"}`)
		case "/oauth/userinfo":
			if r.Header.Get("Authorization") != "Bearer provider-secret" {
				http.Error(w, "bad token", http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(profile)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(provider.Close)
	client, err := clerk.New(clerk.Config{Issuer: provider.URL, ClientID: "cadre-web", ClientSecret: "secret", CookieKey: make([]byte, 32)})
	if err != nil {
		t.Fatal(err)
	}
	return newAccountHarness(t, name, harnessOptions{clerk: client, clerkOnly: only})
}

func (h *accountHarness) clerkBegin(t *testing.T, next string) (*http.Cookie, string) {
	t.Helper()
	response := get(t, h.handler, "/auth/clerk/start?next="+url.QueryEscape(next))
	if response.Code != 302 {
		t.Fatalf("start: %d %s", response.Code, response.Body.String())
	}
	authorize, err := url.Parse(response.Header().Get("Location"))
	if err != nil {
		t.Fatal(err)
	}
	if authorize.Query().Get("code_challenge_method") != "S256" || authorize.Query().Get("client_id") != "cadre-web" {
		t.Fatal("no client-bound PKCE request")
	}
	for _, cookie := range response.Result().Cookies() {
		if cookie.Name == "__Host-"+clerkStateCookie {
			if !cookie.HttpOnly || !cookie.Secure || cookie.Path != "/" || cookie.Domain != "" || cookie.SameSite != http.SameSiteLaxMode {
				t.Fatalf("insecure state cookie: %+v", cookie)
			}
			return cookie, authorize.Query().Get("state")
		}
	}
	t.Fatal("missing state cookie")
	return nil, ""
}

func (h *accountHarness) clerkFinish(t *testing.T, next string) (*httptest.ResponseRecorder, clerkHandoff) {
	t.Helper()
	cookie, state := h.clerkBegin(t, next)
	request := httptest.NewRequest(http.MethodGet, "/auth/clerk/callback?code=valid-code&state="+state, nil)
	request.AddCookie(cookie)
	response := httptest.NewRecorder()
	h.handler.ServeHTTP(response, request)
	if response.Header().Get("Location") != "/login/clerk" {
		t.Fatalf("callback: %d %s", response.Code, response.Header().Get("Location"))
	}
	request = httptest.NewRequest(http.MethodPost, "/auth/clerk/session", nil)
	request.Header.Set("Origin", testWebBaseURL)
	for _, c := range response.Result().Cookies() {
		if c.Name == clerkCookieName(testWebBaseURL, clerkSessionCookie) {
			request.AddCookie(c)
		}
	}
	handoffResponse := httptest.NewRecorder()
	h.handler.ServeHTTP(handoffResponse, request)
	return response, decode[clerkHandoff](t, handoffResponse, http.StatusOK)
}

func TestClerkOnlyRefusesEveryLocalAcquisitionRoute(t *testing.T) {
	h := newClerkHarness(t, "clerk_only", true, clerk.Profile{Subject: "user_one"})
	for _, path := range []string{"/auth/login", "/auth/register", "/auth/reclaim", "/auth/reclaim/confirm"} {
		if r := h.post(t, path, "", map[string]any{}); r.Code != 403 {
			t.Errorf("%s: %d", path, r.Code)
		}
	}
	for _, path := range []string{"/auth/verify?token=old", "/auth/altcha/challenge"} {
		if r := get(t, h.handler, path); r.Code != 403 {
			t.Errorf("%s: %d", path, r.Code)
		}
	}
	cfg := decode[authConfigResponse](t, get(t, h.handler, "/auth/config"), 200)
	if cfg.LocalLoginEnabled || !cfg.ClerkEnabled {
		t.Fatalf("wrong policy: %+v", cfg)
	}
	if r := h.post(t, "/auth/device/start", "", map[string]any{"deviceKind": "cli"}); r.Code != 200 {
		t.Fatalf("device start withdrawn: %s", r.Body.String())
	}
}

func TestClerkSignInApprovesADeviceAndRetainsItsIdentity(t *testing.T) {
	h := newClerkHarness(t, "clerk_device", true, clerk.Profile{Subject: "user_one", Email: "owner@example.com", EmailVerified: true, Name: "Owner"})
	_, login := h.clerkFinish(t, "/device?user_code=ABCD-1234")
	if login.Next != "/device?user_code=ABCD-1234" {
		t.Fatalf("lost device destination: %s", login.Next)
	}
	principal, err := h.flooredVerifier(t).Verify(h.ctx, login.Token)
	if err != nil || !principal.IsUser() {
		t.Fatalf("not a CADRE user token: %v", err)
	}
	started := decode[deviceStartResponse](t, h.post(t, "/auth/device/start", "", map[string]any{"deviceKind": "cli"}), 200)
	if r := h.post(t, "/auth/device/approve", login.Token, map[string]any{"userCode": started.UserCode}); r.Code != 200 {
		t.Fatalf("approval: %s", r.Body.String())
	}
	_, again := h.clerkFinish(t, "//evil.example")
	p2, err := h.flooredVerifier(t).Verify(h.ctx, again.Token)
	if err != nil || p2.ID != principal.ID || again.Next != "/" {
		t.Fatalf("identity or redirect changed: %+v %v", p2, err)
	}
	h.suspend(t, principal.ID)
	cookie, state := h.clerkBegin(t, "/")
	request := httptest.NewRequest("GET", "/auth/clerk/callback?code=valid-code&state="+state, nil)
	request.AddCookie(cookie)
	r := httptest.NewRecorder()
	h.handler.ServeHTTP(r, request)
	if !strings.Contains(r.Header().Get("Location"), "clerk_suspended") {
		t.Fatalf("suspended account signed in: %s", r.Header().Get("Location"))
	}
}

func TestClerkCallbackRejectsMissingForgedExpiredOrMismatchedState(t *testing.T) {
	h := newClerkHarness(t, "clerk_state", true, clerk.Profile{Subject: "user_one"})
	cookie, state := h.clerkBegin(t, "/")
	expired, _ := h.routes.Clerk.Seal(clerkStateCookie, clerkAttempt{State: state, Verifier: "verifier"}, -time.Minute)
	for _, tc := range []struct {
		cookie string
		state  string
	}{{"", state}, {"forged", state}, {cookie.Value, "wrong"}, {expired, state}} {
		req := httptest.NewRequest("GET", "/auth/clerk/callback?code=valid-code&state="+tc.state, nil)
		if tc.cookie != "" {
			req.AddCookie(&http.Cookie{Name: clerkCookieName(testWebBaseURL, clerkStateCookie), Value: tc.cookie})
		}
		r := httptest.NewRecorder()
		h.handler.ServeHTTP(r, req)
		if !strings.Contains(r.Header().Get("Location"), "clerk_failed") {
			t.Fatalf("state accepted: %s", r.Header().Get("Location"))
		}
	}
	var count int
	if err := h.database.Reader.QueryRowContext(h.ctx, `SELECT count(*) FROM public."ClerkIdentity"`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("rejected callbacks wrote identity: %d %v", count, err)
	}
}

func TestClerkNeverLinksAnExistingAccountByEmail(t *testing.T) {
	h := newClerkHarness(t, "clerk_conflict", false, clerk.Profile{Subject: "user_owner", Email: "existing@example.com", EmailVerified: true})
	old := h.registerAndLogin(t, "existing@example.com")
	cookie, state := h.clerkBegin(t, "/")
	req := httptest.NewRequest("GET", "/auth/clerk/callback?code=valid-code&state="+state, nil)
	req.AddCookie(cookie)
	r := httptest.NewRecorder()
	h.handler.ServeHTTP(r, req)
	if !strings.Contains(r.Header().Get("Location"), "clerk_conflict") {
		t.Fatalf("email account silently adopted: %s", r.Header().Get("Location"))
	}
	if err := h.routes.Writes.Do(h.ctx, func(ctx context.Context, s *accounts.Session) error {
		return s.LinkClerk(ctx, old.UserID, h.routes.Clerk.Config.Issuer, "user_owner")
	}); err != nil {
		t.Fatal(err)
	}
	_, linked := h.clerkFinish(t, "/")
	p, err := h.flooredVerifier(t).Verify(h.ctx, linked.Token)
	if err != nil || p.ID != old.UserID {
		t.Fatalf("explicit link lost account: %v", err)
	}
}

func TestConcurrentClerkResolutionCreatesOnePasswordlessAccount(t *testing.T) {
	h := newClerkHarness(t, "clerk_concurrent", true, clerk.Profile{Subject: "phone_only"})
	var wg sync.WaitGroup
	ids := make(chan string, 6)
	for range 6 {
		wg.Go(func() {
			err := h.routes.Writes.Do(h.ctx, func(ctx context.Context, s *accounts.Session) error {
				u, err := s.ResolveClerk(ctx, h.routes.Clerk.Config.Issuer, clerk.Profile{Subject: "phone_only", Email: "untrusted@example.com"})
				if err == nil {
					ids <- u.ID
				}
				return err
			})
			if err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	close(ids)
	var id string
	for got := range ids {
		if id != "" && id != got {
			t.Fatal("concurrent duplicate accounts")
		}
		id = got
	}
	var passwordless bool
	if err := h.database.Reader.QueryRowContext(h.ctx, `SELECT "passwordHash" IS NULL AND email IS NULL FROM public."User" WHERE id=$1`, id).Scan(&passwordless); err != nil || !passwordless {
		t.Fatalf("unverified email or password persisted: %v", err)
	}
}

func TestClerkHandoffRefusesCrossOriginRequests(t *testing.T) {
	h := newClerkHarness(t, "clerk_handoff", true, clerk.Profile{Subject: "user_one"})
	value, _ := h.routes.Clerk.Seal(clerkSessionCookie, clerkHandoff{Token: "secret"}, time.Minute)
	for _, origin := range []string{"", "https://evil.example"} {
		req := httptest.NewRequest("POST", "/auth/clerk/session", nil)
		req.Header.Set("Origin", origin)
		req.AddCookie(&http.Cookie{Name: clerkCookieName(testWebBaseURL, clerkSessionCookie), Value: value})
		r := httptest.NewRecorder()
		h.handler.ServeHTTP(r, req)
		if r.Code != 401 || strings.Contains(r.Body.String(), "secret") {
			t.Fatalf("cross-origin handoff: %d %s", r.Code, r.Body.String())
		}
	}
}

func (h *accountHarness) clerkDeletionAttempt(t *testing.T, token string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/auth/clerk/confirm-deletion", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Origin", testWebBaseURL)
	response := httptest.NewRecorder()
	h.handler.ServeHTTP(response, req)
	body := decode[struct {
		URL string `json:"url"`
	}](t, response, http.StatusOK)
	authorize, err := url.Parse(body.URL)
	if err != nil {
		t.Fatal(err)
	}
	callback := httptest.NewRequest(http.MethodGet, "/auth/clerk/callback?code=valid-code&state="+authorize.Query().Get("state"), nil)
	for _, cookie := range response.Result().Cookies() {
		if cookie.Name == clerkCookieName(testWebBaseURL, clerkStateCookie) {
			callback.AddCookie(cookie)
		}
	}
	result := httptest.NewRecorder()
	h.handler.ServeHTTP(result, callback)
	return result
}

func TestClerkDeletionRequiresRecentSameAccountBrowserConfirmation(t *testing.T) {
	h := newClerkHarness(t, "clerk_delete", true, clerk.Profile{Subject: "user_delete"})
	callback, login := h.clerkFinish(t, "/account")
	for _, cookie := range callback.Result().Cookies() {
		if cookie.Name == clerkCookieName(testWebBaseURL, clerkDeletionCookie) && cookie.MaxAge >= 0 {
			t.Fatal("ordinary login granted deletion proof")
		}
	}
	callback = h.clerkDeletionAttempt(t, login.Token)
	if callback.Header().Get("Location") != "/account" {
		t.Fatal(callback.Header().Get("Location"))
	}
	principal, err := h.flooredVerifier(t).Verify(h.ctx, login.Token)
	if err != nil {
		t.Fatal(err)
	}
	var proof *http.Cookie
	for _, cookie := range callback.Result().Cookies() {
		if cookie.Name == clerkCookieName(testWebBaseURL, clerkSessionCookie) {
			t.Fatal("confirmation replaced browser login")
		}
		if cookie.Name == clerkCookieName(testWebBaseURL, clerkDeletionCookie) {
			proof = cookie
		}
	}
	if proof == nil {
		t.Fatal("missing browser confirmation")
	}
	expired, _ := h.routes.Clerk.Seal(clerkDeletionCookie, principal.ID, -time.Minute)
	foreign, _ := h.routes.Clerk.Seal(clerkDeletionCookie, "another-account", time.Minute)
	for _, tc := range []struct{ value, origin string }{
		{"", testWebBaseURL}, {expired, testWebBaseURL}, {foreign, testWebBaseURL},
		{proof.Value, "https://evil.example"}, {proof.Value, ""},
	} {
		req := httptest.NewRequest(http.MethodDelete, AccountDeletionPath, strings.NewReader("{}"))
		req.Header.Set("Authorization", "Bearer "+login.Token)
		req.Header.Set("Origin", tc.origin)
		req.AddCookie(&http.Cookie{Name: clerkCookieName(testWebBaseURL, clerkDeletionCookie), Value: tc.value})
		response := httptest.NewRecorder()
		h.handler.ServeHTTP(response, req)
		if response.Code != http.StatusForbidden {
			t.Fatalf("unconfirmed deletion: %d %s", response.Code, response.Body.String())
		}
	}
	req := httptest.NewRequest(http.MethodDelete, AccountDeletionPath, strings.NewReader("{}"))
	req.Header.Set("Authorization", "Bearer "+login.Token)
	req.Header.Set("Origin", testWebBaseURL)
	req.AddCookie(proof)
	response := httptest.NewRecorder()
	h.handler.ServeHTTP(response, req)
	if response.Code != http.StatusOK {
		t.Fatalf("confirmed deletion: %d %s", response.Code, response.Body.String())
	}
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."ClerkIdentity" WHERE "userId"=$1`, principal.ID); n != 0 {
		t.Fatal("deleted account retained its Clerk identity")
	}
	if _, err := h.flooredVerifier(t).Verify(h.ctx, login.Token); err == nil {
		t.Fatal("deleted account token still works")
	}
}

func TestClerkDeletionRejectsAnotherAccountWithoutCreatingIt(t *testing.T) {
	h := newClerkHarness(t, "clerk_delete_mismatch", false, clerk.Profile{Subject: "different_clerk_user"})
	owner := h.registerAndLogin(t, "original@example.com")
	response := h.clerkDeletionAttempt(t, owner.Token)
	if response.Header().Get("Location") != "/account?authError=clerk_account_mismatch" {
		t.Fatalf("accepted another account: %s", response.Header().Get("Location"))
	}
	for _, cookie := range response.Result().Cookies() {
		if cookie.Name == clerkCookieName(testWebBaseURL, clerkDeletionCookie) || cookie.Name == clerkCookieName(testWebBaseURL, clerkSessionCookie) {
			t.Fatalf("mismatch minted a credential: %s", cookie.Name)
		}
	}
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."ClerkIdentity"`); n != 0 {
		t.Fatal("mismatch created identity")
	}
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."User"`); n != 1 {
		t.Fatal("mismatch created account")
	}
	if _, err := h.flooredVerifier(t).Verify(h.ctx, owner.Token); err != nil {
		t.Fatal(err)
	}
}

func TestClerkCookiesIgnoreSiblingInjectableNames(t *testing.T) {
	h := newClerkHarness(t, "clerk_cookie_injection", true, clerk.Profile{Subject: "attacker"})
	cookie, state := h.clerkBegin(t, "/")
	req := httptest.NewRequest(http.MethodGet, "/auth/clerk/callback?code=valid-code&state="+state, nil)
	req.AddCookie(&http.Cookie{Name: clerkStateCookie, Value: cookie.Value})
	response := httptest.NewRecorder()
	h.handler.ServeHTTP(response, req)
	if !strings.Contains(response.Header().Get("Location"), "clerk_failed") {
		t.Fatal("accepted unprefixed OAuth cookie")
	}
	value, _ := h.routes.Clerk.Seal(clerkSessionCookie, clerkHandoff{Token: "attacker-token"}, time.Minute)
	req = httptest.NewRequest(http.MethodPost, "/auth/clerk/session", nil)
	req.Header.Set("Origin", testWebBaseURL)
	req.AddCookie(&http.Cookie{Name: clerkSessionCookie, Value: value})
	response = httptest.NewRecorder()
	h.handler.ServeHTTP(response, req)
	if response.Code != http.StatusUnauthorized {
		t.Fatal("accepted unprefixed handoff cookie")
	}
}

func TestClerkExportIncludesOnlyTheCallersIdentity(t *testing.T) {
	h := newClerkHarness(t, "clerk_export", true, clerk.Profile{Subject: "user_export"})
	_, login := h.clerkFinish(t, "/account")
	principal, err := h.flooredVerifier(t).Verify(h.ctx, login.Token)
	if err != nil {
		t.Fatal(err)
	}
	if err := h.routes.Writes.Do(h.ctx, func(ctx context.Context, s *accounts.Session) error {
		_, err := s.ResolveClerk(ctx, h.routes.Clerk.Config.Issuer, clerk.Profile{Subject: "OTHER-SECRET"})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	response := h.request(t, http.MethodGet, AccountExportPath, login.Token, nil)
	body := decode[accountexport.Document](t, response, http.StatusOK)
	if len(body.ClerkIdentities) != 1 || body.ClerkIdentities[0].Subject != "user_export" || body.UserID != principal.ID || strings.Contains(response.Body.String(), "OTHER-SECRET") {
		t.Fatalf("incorrect export: %s", response.Body.String())
	}
}

func TestClerkLinkedAccountCannotExpireOrBeReclaimed(t *testing.T) {
	h := newAccountHarness(t, "clerk_link_retention", harnessOptions{requireEmailVerification: true})
	user := h.register(t, "linked@example.com")
	if user == nil {
		t.Fatal("registration failed")
	}
	if err := h.routes.Writes.Do(h.ctx, func(ctx context.Context, s *accounts.Session) error {
		return s.LinkClerk(ctx, user.UserID, "https://clerk.alayalab.ai", "user_linked")
	}); err != nil {
		t.Fatal(err)
	}
	expire(t, h, user.UserID)
	if err := h.routes.Writes.Do(h.ctx, func(ctx context.Context, s *accounts.Session) error {
		reclaimable, err := s.ReclaimableAddress(ctx, "linked@example.com", time.Now())
		if err != nil {
			return err
		}
		if reclaimable {
			t.Error("Clerk-linked account can be reclaimed")
		}
		gone, err := s.DeleteExpiredUnverified(ctx, user.UserID, time.Now())
		if gone {
			t.Error("Clerk-linked account expired as a local signup")
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
}
