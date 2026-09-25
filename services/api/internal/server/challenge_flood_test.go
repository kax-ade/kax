package server

import (
	"net/http"
	"testing"
)

// #873: the review's PoC, at the route. The old store capped pending challenges at 10,000 and
// answered 503 past it, so a flood of `POST /auth/challenge` from ~100 addresses signed the whole
// fleet out. Issuance now holds nothing: past that count a real device still gets a challenge,
// and it still verifies.
func TestAChallengeFloodDoesNotSignAnybodyOut(t *testing.T) {
	h := newAccountHarness(t, "acct_challenge_flood", harnessOptions{})
	logged := h.registerAndLogin(t, "flooded@example.com")
	public, sign := testKeyPair(t)
	if got := h.post(t, "/auth/devices", logged.Token, map[string]any{
		"publicKey": public, "kind": "desktop", "name": "laptop",
	}); got.Code != http.StatusOK {
		t.Fatalf("registering the device answered %d: %s", got.Code, got.Body.String())
	}

	for i := range 10_001 {
		flood, _ := testKeyPair(t)
		if got := h.post(t, "/auth/challenge", "", map[string]any{"publicKey": flood}); got.Code != http.StatusOK {
			t.Fatalf("flood challenge %d answered %d", i, got.Code)
		}
	}
	if code := h.verifyWith(t, public, sign); code != http.StatusOK {
		t.Errorf("after 10,001 outstanding challenges a real device's sign-in answered %d, want 200", code)
	}
}
