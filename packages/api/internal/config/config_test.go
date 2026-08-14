package config

import (
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A valid 32-byte seed, base64. Derived here rather than hard-coded so the file contains no
// blob that looks like a key.
var validKey = base64.StdEncoding.EncodeToString(make32(0x2a))

func make32(fill byte) []byte {
	seed := make([]byte, 32)
	for i := range seed {
		seed[i] = fill
	}
	return seed
}

// envOf turns a map into an Env, so no test reads or mutates the process environment - which
// would make the suite order-dependent and, run under `go test ./...`, racy.
func envOf(pairs map[string]string) Env {
	return func(name string) string { return pairs[name] }
}

func minimalEnv() map[string]string {
	return map[string]string{EnvIssuer: "cadre-api", EnvSigningKey: validKey}
}

func TestLoadAcceptsAMinimalEnvironmentAndDefaultsTheRest(t *testing.T) {
	cfg, err := Load(envOf(minimalEnv()))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.Addr != DefaultAddr {
		t.Errorf("addr %q, want the loopback default %q", cfg.Addr, DefaultAddr)
	}
	if cfg.UserAudience != DefaultUserAudience || cfg.MachineAudience != DefaultMachineAudience {
		t.Errorf("audiences %q/%q, want the relay's defaults", cfg.UserAudience, cfg.MachineAudience)
	}
	// §4.3: 300s, not the relay's 3600s. A default that silently kept the old TTL would make
	// the epoch floor mostly decorative.
	if cfg.AccessTokenTTL != 300*time.Second {
		t.Errorf("ttl %s, want 300s per §4.3", cfg.AccessTokenTTL)
	}
	if len(cfg.SigningKeySeed) != 32 {
		t.Errorf("seed is %d bytes, want 32", len(cfg.SigningKeySeed))
	}
}

// The headline behaviour, and the reason this file is not a series of `if os.Getenv` reads:
// a fresh .env with four mistakes is fixed in one pass rather than one restart per typo.
func TestLoadReportsEveryProblemAtOnce(t *testing.T) {
	_, err := Load(envOf(map[string]string{
		EnvAddr:            "not-an-address",
		EnvAccessTokenTTL:  "five minutes",
		EnvUserAudience:    "same",
		EnvMachineAudience: "same",
		// EnvIssuer and the signing key are both absent.
	}))
	var configErr *Error
	if !errors.As(err, &configErr) {
		t.Fatalf("error is %T, want *config.Error", err)
	}
	if len(configErr.Problems) != 5 {
		t.Errorf("reported %d problems, want 5: %v", len(configErr.Problems), configErr.Problems)
	}
	for _, expected := range []string{EnvAddr, EnvAccessTokenTTL, EnvMachineAudience, EnvIssuer, EnvSigningKey} {
		if !strings.Contains(configErr.Error(), expected) {
			t.Errorf("the message never names %s:\n%s", expected, configErr.Error())
		}
	}
}

func TestLoadRejectsAnUnusableListenAddress(t *testing.T) {
	for _, addr := range []string{
		"not-an-address",  // no port at all
		"127.0.0.1",       // host only
		":http",           // named port: depends on /etc/services
		"127.0.0.1:99999", // out of range
		"127.0.0.1:0",     // "any free port" - a service nothing can reach
		"127.0.0.1:-1",
	} {
		env := minimalEnv()
		env[EnvAddr] = addr
		if _, err := Load(envOf(env)); err == nil {
			t.Errorf("accepted CADRE_API_ADDR=%q", addr)
		}
	}
	// Controls, including the two legitimate ways to say "every interface".
	for _, addr := range []string{"127.0.0.1:8788", ":8788", "0.0.0.0:8788", "[::1]:8788"} {
		env := minimalEnv()
		env[EnvAddr] = addr
		if _, err := Load(envOf(env)); err != nil {
			t.Errorf("rejected CADRE_API_ADDR=%q: %v", addr, err)
		}
	}
}

// No default issuer, on purpose: the relay pins this exact string, so a default here would
// let a staging deployment mint tokens a production relay accepts.
func TestLoadRequiresAnIssuer(t *testing.T) {
	env := minimalEnv()
	delete(env, EnvIssuer)
	if _, err := Load(envOf(env)); err == nil {
		t.Fatal("accepted a configuration with no issuer")
	}
	// Compose expands an unset ${VAR} to "", so an empty value has to read as absent rather
	// than as an issuer named "".
	for _, value := range []string{"", "   ", "\t\n"} {
		env[EnvIssuer] = value
		if _, err := Load(envOf(env)); err == nil {
			t.Errorf("accepted an issuer of %q", value)
		}
	}
}

func TestLoadRefusesEqualAudiences(t *testing.T) {
	env := minimalEnv()
	env[EnvUserAudience] = "cadre-relay"
	env[EnvMachineAudience] = "cadre-relay"
	if _, err := Load(envOf(env)); err == nil {
		t.Fatal("accepted one audience for both kinds; a machine credential would pass every user route")
	}
	// Setting only one still has to differ from the *default* of the other, which is the
	// mistake that actually happens.
	env = minimalEnv()
	env[EnvMachineAudience] = DefaultUserAudience
	if _, err := Load(envOf(env)); err == nil {
		t.Error("accepted a machine audience equal to the default user audience")
	}
}

func TestLoadValidatesTheAccessTokenTtl(t *testing.T) {
	for _, raw := range []string{
		"0", "-1", "abc", "5m", "300.5", "86401",
		// The ceiling has to be checked in seconds, before the multiplication into a
		// nanosecond int64. 18446744074 seconds wraps to 290.448384ms - positive, and far
		// under a 24h ceiling - so a bound applied after the conversion would accept it as a
		// sub-second TTL. Measured; see the comment at the parse.
		"18446744074",
		"9223372036854775807",
	} {
		env := minimalEnv()
		env[EnvAccessTokenTTL] = raw
		if _, err := Load(envOf(env)); err == nil {
			t.Errorf("accepted %s=%q", EnvAccessTokenTTL, raw)
		}
	}
	env := minimalEnv()
	env[EnvAccessTokenTTL] = "900"
	cfg, err := Load(envOf(env))
	if err != nil {
		t.Fatalf("rejected a 900s ttl: %v", err)
	}
	if cfg.AccessTokenTTL != 15*time.Minute {
		t.Errorf("ttl %s, want 15m - the value is seconds, matching the relay's ACCESS_TOKEN_TTL", cfg.AccessTokenTTL)
	}
}

// There is deliberately no ephemeral-key fallback: replicas each signing with their own key
// while publishing only their own JWKS would make tokens verify or not depending on which pod
// answered the key fetch. Refusing to start is the better failure.
func TestLoadRequiresASigningKeyWithNoFallback(t *testing.T) {
	env := minimalEnv()
	delete(env, EnvSigningKey)
	_, err := Load(envOf(env))
	if err == nil {
		t.Fatal("started with no signing key")
	}
	if !strings.Contains(err.Error(), "openssl rand -base64 32") {
		t.Errorf("the message does not say how to produce one:\n%s", err)
	}
}

func TestLoadRejectsAMalformedSigningKey(t *testing.T) {
	for name, value := range map[string]string{
		"not base64":           "!!!!not base64!!!!",
		"too short":            base64.StdEncoding.EncodeToString(make32(1)[:16]),
		"expanded private key": base64.StdEncoding.EncodeToString(make([]byte, 64)),
		"line-wrapped paste":   base64.StdEncoding.EncodeToString(make32(3))[:20] + "\n" + base64.StdEncoding.EncodeToString(make32(3))[20:],
		"placeholder left in":  "replace-me",
	} {
		env := minimalEnv()
		env[EnvSigningKey] = value
		err := errorFrom(Load(envOf(env)))
		if err == nil {
			t.Errorf("accepted a signing key that is %s", name)
			continue
		}
		// The rejected value must not be echoed: a bad key is still a key, and the message
		// goes to a log. (Every other message in this file quotes its input; this one must not.)
		if strings.Contains(err.Error(), value) {
			t.Errorf("the error for %s echoes the key material:\n%s", name, err)
		}
	}
}

// All four base64 spellings a keygen one-liner might produce decode to the same key.
// "Which base64" is not something an operator should have to get right.
func TestLoadAcceptsEveryBase64Spelling(t *testing.T) {
	seed := make32(0x5c)
	seed[0], seed[1] = 0xfb, 0xff // bytes whose std and url encodings differ ("+/" vs "-_")
	var seen []string
	for _, encoding := range []*base64.Encoding{
		base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding, base64.RawURLEncoding,
	} {
		env := minimalEnv()
		encoded := encoding.EncodeToString(seed)
		env[EnvSigningKey] = encoded
		cfg, err := Load(envOf(env))
		if err != nil {
			t.Fatalf("rejected %q: %v", encoded, err)
		}
		if string(cfg.SigningKeySeed) != string(seed) {
			t.Errorf("%q decoded to the wrong bytes", encoded)
		}
		seen = append(seen, encoded)
	}
	if seen[0] == seen[2] {
		t.Skip("the chosen seed does not distinguish the std and url alphabets; the test proves less than intended")
	}
}

func TestLoadReadsTheSigningKeyFromAFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "signing.key")
	// With the trailing newline `openssl rand -base64 32 > key` and every editor add.
	if err := os.WriteFile(path, []byte(validKey+"\n"), 0o600); err != nil {
		t.Fatalf("write key: %v", err)
	}
	env := map[string]string{EnvIssuer: "cadre-api", EnvSigningKeyFile: path}
	cfg, err := Load(envOf(env))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if len(cfg.SigningKeySeed) != 32 {
		t.Errorf("seed is %d bytes, want 32", len(cfg.SigningKeySeed))
	}

	t.Run("missing file", func(t *testing.T) {
		env := map[string]string{EnvIssuer: "cadre-api", EnvSigningKeyFile: filepath.Join(dir, "absent")}
		if _, err := Load(envOf(env)); err == nil {
			t.Error("accepted a key file that does not exist")
		}
	})

	t.Run("empty file", func(t *testing.T) {
		empty := filepath.Join(dir, "empty.key")
		if err := os.WriteFile(empty, []byte("\n"), 0o600); err != nil {
			t.Fatalf("write: %v", err)
		}
		env := map[string]string{EnvIssuer: "cadre-api", EnvSigningKeyFile: empty}
		if _, err := Load(envOf(env)); err == nil {
			t.Error("accepted an empty key file")
		}
	})

	// Both sources set is two beliefs about which key is live. Silently preferring one is how
	// a rotation appears to have happened.
	t.Run("both sources", func(t *testing.T) {
		env := map[string]string{EnvIssuer: "cadre-api", EnvSigningKey: validKey, EnvSigningKeyFile: path}
		if _, err := Load(envOf(env)); err == nil {
			t.Error("accepted both an inline key and a key file")
		}
	})
}

func errorFrom(_ *Config, err error) error { return err }
