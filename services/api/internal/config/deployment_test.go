package config

import (
	"errors"
	"strings"
	"testing"
)

// publicEnv is a minimal environment with every guard a public deployment needs. The host is a
// made-up TLD rather than an RFC 2606 name, because those are refused as placeholders.
func publicEnv() map[string]string {
	env := minimalEnv()
	env[EnvDeployment] = DeploymentPublic
	// A generated key (`openssl rand -hex 32`, truncated to the floor): a repeated character is refused
	// by internal/secrets as degenerate, which is the point of that check (#748).
	env[EnvAltchaHMACKey] = "3f9c2a7be41d0856c3b9e27f10a4d6c85b2e9f7a1c3d0e4b6a8f2c5d7e9b1a30"[:minAltchaKeyLen]
	env[EnvRequireEmailVerification] = "true"
	env[EnvEmailTransport] = EmailTransportSMTP
	env[EnvSMTPURL] = "smtps://user:pw@mail.relay.zz:465"
	env[EnvEmailFrom] = "CADRE <no-reply@relay.zz>"
	env[EnvWebBaseURL] = "https://relay.zz"
	return env
}

func TestTheDeploymentIsPrivateByDefault(t *testing.T) {
	cfg, err := Load(envOf(minimalEnv()))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.Deployment != DeploymentPrivate {
		t.Fatalf("deployment %q by default, want %q: a laptop's first boot needs no mail server", cfg.Deployment, DeploymentPrivate)
	}
}

func TestAGuardedPublicDeploymentStarts(t *testing.T) {
	cfg, err := Load(envOf(publicEnv()))
	if err != nil {
		t.Fatalf("a fully guarded public deployment was refused: %v", err)
	}
	if cfg.Deployment != DeploymentPublic {
		t.Fatalf("deployment %q, want public", cfg.Deployment)
	}
}

// TestAPublicDeploymentRefusesToStartWithAnyGuardMissing is #747's "its .env values are checked at
// boot": each guard on open registration, removed alone, is a named boot failure.
func TestAPublicDeploymentRefusesToStartWithAnyGuardMissing(t *testing.T) {
	for name, tc := range map[string]struct {
		change func(map[string]string)
		names  string
	}{
		"no ALTCHA key":              {func(e map[string]string) { delete(e, EnvAltchaHMACKey) }, EnvAltchaHMACKey},
		"verification off":           {func(e map[string]string) { e[EnvRequireEmailVerification] = "false" }, EnvRequireEmailVerification},
		"verification unset":         {func(e map[string]string) { delete(e, EnvRequireEmailVerification) }, EnvRequireEmailVerification},
		"console mail":               {func(e map[string]string) { e[EnvEmailTransport] = EmailTransportConsole }, EnvEmailTransport},
		"an uppercase SMTP":          {func(e map[string]string) { e[EnvEmailTransport] = "SMTP" }, EnvEmailTransport},
		"an http verification link":  {func(e map[string]string) { e[EnvWebBaseURL] = "http://relay.zz" }, EnvWebBaseURL},
		"no WEB_BASE_URL":            {func(e map[string]string) { delete(e, EnvWebBaseURL) }, EnvWebBaseURL},
		"a placeholder WEB_BASE_URL": {func(e map[string]string) { e[EnvWebBaseURL] = "https://relay.example.com" }, EnvWebBaseURL},
		"a .example WEB_BASE_URL":    {func(e map[string]string) { e[EnvWebBaseURL] = "https://relay.example" }, EnvWebBaseURL},
		"a localhost WEB_BASE_URL":   {func(e map[string]string) { e[EnvWebBaseURL] = "https://localhost:8788" }, EnvWebBaseURL},
		"no SMTP server":             {func(e map[string]string) { delete(e, EnvSMTPURL) }, EnvSMTPURL},
		"no from address":            {func(e map[string]string) { delete(e, EnvEmailFrom) }, EnvEmailFrom},
	} {
		t.Run(name, func(t *testing.T) {
			env := publicEnv()
			tc.change(env)
			_, err := Load(envOf(env))
			if err == nil {
				t.Fatal("a public deployment with an unguarded registration route started")
			}
			if !strings.Contains(err.Error(), tc.names) {
				t.Fatalf("the refusal does not name %s:\n%v", tc.names, err)
			}
		})
	}
}

func TestAnUnknownDeploymentIsRefused(t *testing.T) {
	env := minimalEnv()
	env[EnvDeployment] = "hosted"
	if _, err := Load(envOf(env)); err == nil || !strings.Contains(err.Error(), EnvDeployment) {
		t.Fatalf("CADRE_API_DEPLOYMENT=hosted was not refused by name: %v", err)
	}
}

// Case and surrounding whitespace are accepted, so a stray space in a .env is not a silent
// downgrade to `private`.
func TestTheDeploymentSwitchToleratesCaseAndWhitespace(t *testing.T) {
	for _, raw := range []string{"public", "PUBLIC", "Public", " public ", "\tPublic\n"} {
		env := publicEnv()
		env[EnvDeployment] = raw
		cfg, err := Load(envOf(env))
		if err != nil {
			t.Fatalf("%q was refused: %v", raw, err)
		}
		if cfg.Deployment != DeploymentPublic {
			t.Fatalf("%q resolved to %q, want public: anything else is a silent downgrade", raw, cfg.Deployment)
		}
	}
}

func TestTheVerificationLinkSchemeIsCaseInsensitive(t *testing.T) {
	env := publicEnv()
	env[EnvWebBaseURL] = "HTTPS://relay.zz"
	if _, err := Load(envOf(env)); err != nil {
		t.Fatalf("HTTPS:// was refused: %v", err)
	}
}

// Nothing about the guards applies to a private deployment.
func TestAPrivateDeploymentNeedsNoGuards(t *testing.T) {
	env := minimalEnv()
	env[EnvDeployment] = DeploymentPrivate
	env[EnvWebBaseURL] = "http://localhost:8788"
	cfg, err := Load(envOf(env))
	if err != nil {
		t.Fatalf("a private deployment with no guards was refused: %v", err)
	}
	if cfg.Deployment != DeploymentPrivate {
		t.Fatalf("deployment %q, want private", cfg.Deployment)
	}
}

// A public deployment with nothing configured reports every missing guard at once -- a fresh copy
// of a template is exactly this case, and one restart per missing value is the loop the collected
// problem list exists to avoid.
func TestAPublicDeploymentReportsEveryMissingGuardAtOnce(t *testing.T) {
	env := minimalEnv()
	env[EnvDeployment] = DeploymentPublic
	_, err := Load(envOf(env))
	var configErr *Error
	if !errors.As(err, &configErr) {
		t.Fatalf("a bare public deployment gave %v, want a config error", err)
	}
	text := err.Error()
	for _, name := range []string{EnvAltchaHMACKey, EnvRequireEmailVerification, EnvEmailTransport} {
		if !strings.Contains(text, name) {
			t.Errorf("the refusal does not name %s:\n%s", name, text)
		}
	}
	if len(configErr.Problems) < 3 {
		t.Errorf("%d problems reported, want every guard named at once:\n%s", len(configErr.Problems), text)
	}
}
