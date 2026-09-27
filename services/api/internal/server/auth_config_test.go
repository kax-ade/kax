package server

import (
	"encoding/json"
	"net/http"
	"testing"
)

// `GET /auth/config` reports whether the deployment verifies email, unauthenticated, so a sign-in
// page can decide before registering whether to offer the flows that need mail.
func TestAuthConfigReportsWhetherEmailIsVerified(t *testing.T) {
	for name, verifying := range map[string]bool{"auth_config_on": true, "auth_config_off": false} {
		t.Run(name, func(t *testing.T) {
			h := newAccountHarness(t, name, harnessOptions{requireEmailVerification: verifying})
			response := get(t, h.handler, "/auth/config")
			if response.Code != http.StatusOK {
				t.Fatalf("GET /auth/config: status %d, want 200", response.Code)
			}
			var body map[string]any
			if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
				t.Fatalf("body %q: %v", response.Body.String(), err)
			}
			if got, ok := body["emailVerificationRequired"].(bool); !ok || got != verifying {
				t.Fatalf("emailVerificationRequired %v in %s, want %v", body["emailVerificationRequired"], response.Body.String(), verifying)
			}
		})
	}
}

// The public deployment with no mail server (owner decision, 2026-09-26): proof of work on, email
// verification off. A registration is one solved challenge and one request, and the account can
// sign in straight away -- there is no mail to wait for, so a verification step would be a dead end.
func TestAPublicDeploymentWithoutMailRegistersAndSignsInWithNoVerificationStep(t *testing.T) {
	h := newAccountHarness(t, "public_no_mail", harnessOptions{altchaKey: testAltchaKey})

	if config := decode[authConfigResponse](t, get(t, h.handler, "/auth/config"), http.StatusOK); config.EmailVerificationRequired {
		t.Fatal("GET /auth/config reports verification on")
	}
	solved := solveAltcha(t, fetchAltchaChallenge(t, h))
	registered := decode[registerResponse](t, h.post(t, "/auth/register", "", registerWithProof("open@example.com", solved)), http.StatusOK)
	if registered.EmailVerificationRequired {
		t.Fatal("register asked for a verification step with no mail to deliver it")
	}
	logged := decode[loginBody](t, h.post(t, "/auth/login", "", map[string]any{
		"email": "open@example.com", "password": "correct-horse",
	}), http.StatusOK)
	if logged.UserID != registered.UserID {
		t.Fatalf("signed in as %q, registered %q", logged.UserID, registered.UserID)
	}
}
