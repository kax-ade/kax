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
		"no ALTCHA key":                {func(e map[string]string) { delete(e, EnvAltchaHMACKey) }, EnvAltchaHMACKey},
		"verification off with SMTP":   {func(e map[string]string) { e[EnvRequireEmailVerification] = "false" }, EnvRequireEmailVerification},
		"verification unset with SMTP": {func(e map[string]string) { delete(e, EnvRequireEmailVerification) }, EnvRequireEmailVerification},
		"console mail":                 {func(e map[string]string) { e[EnvEmailTransport] = EmailTransportConsole }, EnvEmailTransport},
		"an uppercase SMTP":            {func(e map[string]string) { e[EnvEmailTransport] = "SMTP" }, EnvEmailTransport},
		"an http verification link":    {func(e map[string]string) { e[EnvWebBaseURL] = "http://relay.zz" }, EnvWebBaseURL},
		"no WEB_BASE_URL":              {func(e map[string]string) { delete(e, EnvWebBaseURL) }, EnvWebBaseURL},
		"a placeholder WEB_BASE_URL":   {func(e map[string]string) { e[EnvWebBaseURL] = "https://relay.example.com" }, EnvWebBaseURL},
		"a .example WEB_BASE_URL":      {func(e map[string]string) { e[EnvWebBaseURL] = "https://relay.example" }, EnvWebBaseURL},
		"a localhost WEB_BASE_URL":     {func(e map[string]string) { e[EnvWebBaseURL] = "https://localhost:8788" }, EnvWebBaseURL},
		"no SMTP server":               {func(e map[string]string) { delete(e, EnvSMTPURL) }, EnvSMTPURL},
		"no from address":              {func(e map[string]string) { delete(e, EnvEmailFrom) }, EnvEmailFrom},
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
	for _, name := range []string{EnvAltchaHMACKey, EnvWebBaseURL} {
		if !strings.Contains(text, name) {
			t.Errorf("the refusal does not name %s:\n%s", name, text)
		}
	}
	if len(configErr.Problems) < 2 {
		t.Errorf("%d problems reported, want every guard named at once:\n%s", len(configErr.Problems), text)
	}
}

// publicNoMailEnv is publicEnv with every mail setting removed: the hosted alpha's shape before it
// has an SMTP server (owner decision, 2026-09-26).
func publicNoMailEnv() map[string]string {
	env := publicEnv()
	delete(env, EnvRequireEmailVerification)
	delete(env, EnvEmailTransport)
	delete(env, EnvSMTPURL)
	delete(env, EnvEmailFrom)
	return env
}

// With no mail configured at all, a public deployment starts with verification off -- stated or
// unstated flag alike -- rather than refusing to boot.
func TestAPublicDeploymentWithNoMailStartsWithVerificationOff(t *testing.T) {
	for name, flag := range map[string]string{"flag unset": "", "flag false": "false"} {
		t.Run(name, func(t *testing.T) {
			env := publicNoMailEnv()
			if flag != "" {
				env[EnvRequireEmailVerification] = flag
			}
			cfg, err := Load(envOf(env))
			if err != nil {
				t.Fatalf("a public deployment with no mail configured was refused: %v", err)
			}
			if cfg.Deployment != DeploymentPublic {
				t.Fatalf("deployment %q, want public", cfg.Deployment)
			}
			if cfg.RequireEmailVerification {
				t.Fatal("verification is on with no mail server to deliver the link")
			}
		})
	}
}

// With SMTP configured, a public deployment still requires verification.
func TestAPublicDeploymentWithSMTPRequiresVerification(t *testing.T) {
	cfg, err := Load(envOf(publicEnv()))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if !cfg.RequireEmailVerification || cfg.EmailTransport != EmailTransportSMTP {
		t.Fatalf("verification=%v transport=%q, want true over smtp", cfg.RequireEmailVerification, cfg.EmailTransport)
	}
}

// Everything short of "nothing configured" or "a complete SMTP server" is refused: removing the
// guard silently is the failure a half-configured mail server must not become.
func TestAPublicDeploymentWithNoMailStillRefusesTheRest(t *testing.T) {
	for name, tc := range map[string]struct {
		change func(map[string]string)
		names  string
	}{
		"smtp without SMTP_URL": {func(e map[string]string) {
			e[EnvEmailTransport] = EmailTransportSMTP
			e[EnvEmailFrom] = "no-reply@relay.zz"
		}, EnvSMTPURL},
		"smtp without EMAIL_FROM": {func(e map[string]string) {
			e[EnvEmailTransport] = EmailTransportSMTP
			e[EnvSMTPURL] = "smtps://user:pw@mail.relay.zz:465"
		}, EnvEmailFrom},
		"SMTP_URL without the transport":   {func(e map[string]string) { e[EnvSMTPURL] = "smtps://user:pw@mail.relay.zz:465" }, EnvEmailTransport},
		"EMAIL_FROM without the transport": {func(e map[string]string) { e[EnvEmailFrom] = "no-reply@relay.zz" }, EnvEmailTransport},
		"verification true without mail":   {func(e map[string]string) { e[EnvRequireEmailVerification] = "true" }, EnvEmailTransport},
		"console mail":                     {func(e map[string]string) { e[EnvEmailTransport] = EmailTransportConsole }, EnvEmailTransport},
		"console mail, verification off": {func(e map[string]string) {
			e[EnvEmailTransport] = EmailTransportConsole
			e[EnvRequireEmailVerification] = "false"
		}, EnvEmailTransport},
		"no ALTCHA key":              {func(e map[string]string) { delete(e, EnvAltchaHMACKey) }, EnvAltchaHMACKey},
		"no WEB_BASE_URL":            {func(e map[string]string) { delete(e, EnvWebBaseURL) }, EnvWebBaseURL},
		"an http WEB_BASE_URL":       {func(e map[string]string) { e[EnvWebBaseURL] = "http://relay.zz" }, EnvWebBaseURL},
		"a placeholder WEB_BASE_URL": {func(e map[string]string) { e[EnvWebBaseURL] = "https://relay.example.com" }, EnvWebBaseURL},
	} {
		t.Run(name, func(t *testing.T) {
			env := publicNoMailEnv()
			tc.change(env)
			_, err := Load(envOf(env))
			if err == nil {
				t.Fatal("started, want a refusal")
			}
			if !strings.Contains(err.Error(), tc.names) {
				t.Fatalf("the refusal does not name %s:\n%v", tc.names, err)
			}
		})
	}
}

// The no-mail allowance is a public-mode rule; a private deployment keeps its old freedoms, console
// included.
func TestAPrivateDeploymentMayStillUseConsoleMail(t *testing.T) {
	env := minimalEnv()
	env[EnvRequireEmailVerification] = "true"
	env[EnvEmailTransport] = EmailTransportConsole
	env[EnvWebBaseURL] = "http://localhost:8788"
	if _, err := Load(envOf(env)); err != nil {
		t.Fatalf("private + console verification was refused: %v", err)
	}
}

// A missing WEB_BASE_URL is reported as missing, not as "must be https": with verification off,
// nothing else requires it, so this rule is the only one that names it.
func TestAPublicDeploymentWithNoMailNamesAMissingWebBaseURL(t *testing.T) {
	env := publicNoMailEnv()
	delete(env, EnvWebBaseURL)
	_, err := Load(envOf(env))
	if err == nil || !strings.Contains(err.Error(), EnvWebBaseURL+" is required") {
		t.Fatalf("want %s named as required, got %v", EnvWebBaseURL, err)
	}
}
