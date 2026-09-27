package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
	"github.com/AlayaGear/gear-cadre/services/api/internal/lifecycle"
	"github.com/AlayaGear/gear-cadre/services/api/internal/org"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

func (h *accountHarness) suspend(t *testing.T, userID string) {
	t.Helper()
	if err := org.NewWriter(h.database.Writer).Do(h.ctx, func(ctx context.Context, s *org.Session) error {
		_, _, err := s.SuspendAccount(ctx, lifecycle.NewStore(apiSchema), userID, "test", "")
		return err
	}); err != nil {
		t.Fatalf("suspend: %v", err)
	}
}

func (h *accountHarness) unsuspend(t *testing.T, userID string) {
	t.Helper()
	if err := org.NewWriter(h.database.Writer).Do(h.ctx, func(ctx context.Context, s *org.Session) error {
		_, err := s.UnsuspendAccount(ctx, lifecycle.NewStore(apiSchema), userID)
		return err
	}); err != nil {
		t.Fatalf("unsuspend: %v", err)
	}
}

// flooredVerifier is the relay's verifier with the epoch floor this harness's database holds -- the
// check a relay makes before it admits a socket -- so a bumped machine epoch is observable.
func (h *accountHarness) flooredVerifier(t *testing.T) *auth.Verifier {
	t.Helper()
	recorder := httptest.NewRecorder()
	h.handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/.well-known/jwks.json", nil))
	var published tokens.JWKS
	if err := json.Unmarshal(recorder.Body.Bytes(), &published); err != nil {
		t.Fatalf("jwks: %v", err)
	}
	keys, err := auth.NewKeySet(published)
	if err != nil {
		t.Fatal(err)
	}
	verifier, err := auth.NewVerifier(auth.VerifierConfig{
		Keys: keys, Issuer: testIssuer, UserAudience: testUserAud, MachineAudience: testMachineAud,
		Floor: auth.NewLifecycleFloor(lifecycle.NewStore(apiSchema), h.database.Reader),
	})
	if err != nil {
		t.Fatal(err)
	}
	return verifier
}

// verifiedToken runs the handshake and returns the token it mints.
func (h *accountHarness) verifiedToken(t *testing.T, publicKey string, sign func(string) string) string {
	t.Helper()
	issued := decode[struct {
		ChallengeID string `json:"challengeId"`
		Nonce       string `json:"nonce"`
	}](t, h.post(t, "/auth/challenge", "", map[string]any{"publicKey": publicKey}), http.StatusOK)
	return decode[struct {
		Token string `json:"token"`
	}](t, h.post(t, "/auth/verify", "", map[string]any{
		"challengeId": issued.ChallengeID, "signature": sign(issued.Nonce),
	}), http.StatusOK).Token
}

// verifyWith runs the challenge/verify handshake for a key and returns the status of the verify.
func (h *accountHarness) verifyWith(t *testing.T, publicKey string, sign func(string) string) int {
	t.Helper()
	issued := decode[struct {
		ChallengeID string `json:"challengeId"`
		Nonce       string `json:"nonce"`
	}](t, h.post(t, "/auth/challenge", "", map[string]any{"publicKey": publicKey}), http.StatusOK)
	return h.post(t, "/auth/verify", "", map[string]any{
		"challengeId": issued.ChallengeID, "signature": sign(issued.Nonce),
	}).Code
}

// TestASuspendedAccountIsIssuedNothingAndLosesWhatItHeld is #747's "disable an abusive account":
// every way to get a token is refused, the token it already holds stops working at once (not at
// its expiry), and lifting the suspension lets it sign in again.
func TestASuspendedAccountIsIssuedNothingAndLosesWhatItHeld(t *testing.T) {
	h := newAccountHarness(t, "acct_suspend", harnessOptions{})
	logged := h.registerAndLogin(t, "abuser@example.com")
	devicePublic, deviceSign := testKeyPair(t)
	machinePublic, machineSign := testKeyPair(t)
	dbtest.SeedWorkspace(t, h.dsn, "w-1", "Core")
	dbtest.SeedDevice(t, h.dsn, "d-1", logged.UserID, devicePublic, "cli", "laptop", false)
	dbtest.SeedMachine(t, h.dsn, "m-1", machinePublic, "box", logged.UserID, "w-1")
	if h.verifyWith(t, devicePublic, deviceSign) != http.StatusOK {
		t.Fatal("the device cannot sign in before the suspension; the test would prove nothing")
	}
	machineToken := h.verifiedToken(t, machinePublic, machineSign)
	dbtest.SeedAuthKey(t, h.dsn, "ak-abuser", "akh-abuser", "w-1", logged.UserID, "member", "k", 5, 0,
		time.Now().Add(time.Hour), nil)

	h.suspend(t, logged.UserID)

	login := h.post(t, "/auth/login", "", map[string]any{"email": "abuser@example.com", "password": "hunter2-Long-enough"})
	if login.Code != http.StatusForbidden || !strings.Contains(login.Body.String(), "account suspended") {
		t.Errorf("login: %d %s, want 403 account suspended", login.Code, login.Body.String())
	}
	// 401, not 403: the suspension revoked the refresh token itself, so it is not a suspended
	// account's token but no token at all -- and it stays that way after an unsuspend.
	if code := h.post(t, "/auth/refresh", "", map[string]any{"refreshToken": logged.RefreshToken}).Code; code != http.StatusUnauthorized {
		t.Errorf("refresh: %d, want 401", code)
	}
	if code := h.verifyWith(t, devicePublic, deviceSign); code != http.StatusForbidden {
		t.Errorf("a device key of the suspended account: %d, want 403", code)
	}
	if code := h.verifyWith(t, machinePublic, machineSign); code != http.StatusForbidden {
		t.Errorf("a machine owned by the suspended account: %d, want 403", code)
	}
	if code := h.request(t, http.MethodGet, "/auth/devices", logged.Token, nil).Code; code != http.StatusUnauthorized {
		t.Errorf("the token held before the suspension still authenticates (%d); the epoch was not bumped", code)
	}
	if _, err := h.flooredVerifier(t).Verify(h.ctx, machineToken); err == nil {
		t.Errorf("the machine's token from before the suspension still verifies; the machine epoch was not bumped")
	}
	if n := h.rowsWhere(t, `SELECT count(*) FROM public."AuthKey" WHERE "id" = 'ak-abuser' AND "revokedAt" IS NOT NULL`); n != 1 {
		t.Errorf("the suspended account's auth key was not revoked; another account could still enrol with it")
	}
	// A wrong password is still 401, not 403: the refusal must not tell a guesser which accounts
	// are suspended.
	if code := h.post(t, "/auth/login", "", map[string]any{"email": "abuser@example.com", "password": "wrong-password-here"}).Code; code != http.StatusUnauthorized {
		t.Errorf("a wrong password for a suspended account: %d, want 401", code)
	}

	h.unsuspend(t, logged.UserID)
	if code := h.post(t, "/auth/login", "", map[string]any{"email": "abuser@example.com", "password": "hunter2-Long-enough"}).Code; code != http.StatusOK {
		t.Errorf("login after the suspension was lifted: %d, want 200", code)
	}
	if code := h.verifyWith(t, machinePublic, machineSign); code != http.StatusOK {
		t.Errorf("the machine after the suspension was lifted: %d, want 200", code)
	}
	// What was issued before stays dead: unsuspending does not un-bump an epoch or un-revoke a
	// refresh token.
	if code := h.request(t, http.MethodGet, "/auth/devices", logged.Token, nil).Code; code != http.StatusUnauthorized {
		t.Errorf("a pre-suspension token came back to life after unsuspend (%d)", code)
	}
	if code := h.post(t, "/auth/refresh", "", map[string]any{"refreshToken": logged.RefreshToken}).Code; code != http.StatusUnauthorized {
		t.Errorf("a pre-suspension refresh token works again after unsuspend (%d), want 401", code)
	}
}
