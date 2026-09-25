package server

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// #872 at the routes: after the switch to secure tier, status says so, a password-wrap PUT without
// `chooseNormalTier` -- what a client's automatic adoption on a password sign-in sends -- is
// refused with 409, and the explicit switch back is accepted.
func TestASecureTierAccountStaysSecureAcrossAPasswordSignIn(t *testing.T) {
	h := newWritableHarness(t, "recovery_secure_tier_choice")
	dbtest.SeedUser(t, h.dsn, "u-1", "One", "")
	dbtest.SetUserRecoveryKey(t, h.dsn, "u-1", "UPK", "CODE-WRAP")
	dbtest.SeedUserRootWrap(t, h.dsn, "u-1", "code", "CODE-WRAP")
	dbtest.SeedUserRootWrap(t, h.dsn, "u-1", "password", "PW-WRAP")
	token := h.token(t, tokens.KindUser, "u-1")

	status := func() (secure, chosen bool) {
		t.Helper()
		got := h.get(t, "/auth/recovery/status", token)
		var body struct {
			Secure           bool `json:"secure"`
			SecureTierChosen bool `json:"secureTierChosen"`
		}
		if err := json.Unmarshal(got.Body.Bytes(), &body); err != nil || got.Code != http.StatusOK {
			t.Fatalf("status answered %d %s", got.Code, got.Body.String())
		}
		return body.Secure, body.SecureTierChosen
	}
	if secure, chosen := status(); secure || chosen {
		t.Fatalf("a normal-tier account reads secure=%v chosen=%v", secure, chosen)
	}

	if got := h.send(t, http.MethodDelete, "/auth/recovery/root-wrap/password", token, nil); got.Code != http.StatusNoContent {
		t.Fatalf("switching to secure tier answered %d %s", got.Code, got.Body.String())
	}
	if secure, chosen := status(); !secure || !chosen {
		t.Fatalf("after the switch the account reads secure=%v chosen=%v, want both", secure, chosen)
	}

	got := h.send(t, http.MethodPut, "/auth/recovery/root-wrap/password", token, map[string]any{"wrap": "PW-AUTO"})
	if got.Code != http.StatusConflict || !strings.Contains(got.Body.String(), "secure tier chosen") {
		t.Errorf("an automatic password wrap answered %d %s, want 409 secure tier chosen", got.Code, got.Body.String())
	}
	if secure, _ := status(); !secure {
		t.Fatal("the automatic password wrap moved the account out of secure tier")
	}

	got = h.send(t, http.MethodPut, "/auth/recovery/root-wrap/password", token,
		map[string]any{"wrap": "PW-CHOSEN", "chooseNormalTier": true})
	if got.Code != http.StatusNoContent {
		t.Fatalf("the explicit switch to normal tier answered %d %s", got.Code, got.Body.String())
	}
	if secure, chosen := status(); secure || chosen {
		t.Errorf("after switching back the account reads secure=%v chosen=%v", secure, chosen)
	}
}
