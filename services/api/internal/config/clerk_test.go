package config

import (
	"strings"
	"testing"
)

func clerkEnv() map[string]string {
	e := minimalEnv()
	e[EnvWebBaseURL] = "https://relay.zz"
	e[EnvClerkIssuer] = "https://clerk.alayalab.ai"
	e[EnvClerkClientID] = "cadre-web"
	e[EnvClerkClientSecret] = "test-secret-do-not-log"
	return e
}

func TestClerkIsOptionalOnSelfHostedRelays(t *testing.T) {
	cfg, err := Load(envOf(minimalEnv()))
	if err != nil || cfg.AuthMode != AuthLocal || cfg.Clerk != nil {
		t.Fatalf("default: %#v, %v", cfg, err)
	}
	cfg, err = Load(envOf(clerkEnv()))
	if err != nil || cfg.AuthMode != AuthMixed || cfg.Clerk == nil {
		t.Fatalf("opt in: %v", err)
	}
}

func TestOfficialDeploymentRequiresClerkAndClosesLocalLogin(t *testing.T) {
	e := clerkEnv()
	e[EnvDeployment] = DeploymentOfficial
	cfg, err := Load(envOf(e))
	if err != nil || cfg.AuthMode != AuthClerk || cfg.Deployment != DeploymentOfficial {
		t.Fatalf("official: %v", err)
	}
	for _, mode := range []string{AuthLocal, AuthMixed} {
		e[EnvAuthMode] = mode
		if _, err := Load(envOf(e)); err == nil || !strings.Contains(err.Error(), EnvAuthMode) {
			t.Fatalf("official accepted mode %s: %v", mode, err)
		}
	}
	delete(e, EnvAuthMode)
	delete(e, EnvClerkClientSecret)
	if _, err := Load(envOf(e)); err == nil || !strings.Contains(err.Error(), EnvClerkClientSecret) {
		t.Fatalf("official accepted missing Clerk credentials: %v", err)
	}
}

func TestClerkConfigurationFailsClosed(t *testing.T) {
	for _, key := range []string{EnvClerkIssuer, EnvClerkClientID, EnvClerkClientSecret, EnvWebBaseURL} {
		t.Run(key, func(t *testing.T) {
			e := clerkEnv()
			delete(e, key)
			_, err := Load(envOf(e))
			if err == nil || !strings.Contains(err.Error(), key) || strings.Contains(err.Error(), "test-secret-do-not-log") {
				t.Fatalf("missing %s: %v", key, err)
			}
		})
	}
	for _, origin := range []string{"http://remote.zz", "https://user:pw@clerk.zz", "https://clerk.zz/path", "https://clerk.zz?x=1"} {
		e := clerkEnv()
		e[EnvClerkIssuer] = origin
		if _, err := Load(envOf(e)); err == nil {
			t.Fatalf("insecure issuer accepted: %s", origin)
		}
	}
}
