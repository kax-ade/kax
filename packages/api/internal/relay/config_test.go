package relay

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// envMap turns a map into the reader LoadConfig takes, so a test never touches -- or depends
// on -- the environment of the process running it.
func envMap(values map[string]string) func(string) string {
	return func(name string) string { return values[name] }
}

func writeJWKS(t *testing.T, contents string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "jwks.json")
	if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
		t.Fatalf("cannot write the key set: %v", err)
	}
	return path
}

const oneKey = `{"keys":[{"crv":"Ed25519","kty":"OKP","x":"abc","kid":"k1"}]}`

func TestLoadConfigDefaultsWhatItCanAndRequiresWhatItCannot(t *testing.T) {
	t.Parallel()
	jwks := writeJWKS(t, oneKey)
	cfg, err := LoadConfig(envMap(map[string]string{
		EnvIssuer:      "cadre-api",
		EnvJWKSFile:    jwks,
		EnvDatabaseURL: "postgresql://user:pw@127.0.0.1:5432/cadre",
	}))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.Addr != DefaultAddr {
		t.Errorf("addr = %q, want the default %q", cfg.Addr, DefaultAddr)
	}
	if cfg.UserAudience != DefaultUserAudience || cfg.MachineAudience != DefaultMachineAudience {
		t.Errorf("audiences = %q/%q, want the defaults", cfg.UserAudience, cfg.MachineAudience)
	}
	if len(cfg.JWKS.Keys) != 1 || cfg.JWKS.Keys[0].Kid != "k1" {
		t.Errorf("jwks = %+v, want the one key from the file", cfg.JWKS)
	}
}

// Every problem is collected, not just the first: fixing a fresh .env should take one pass.
func TestLoadConfigReportsEveryProblemAtOnce(t *testing.T) {
	t.Parallel()
	_, err := LoadConfig(envMap(map[string]string{
		EnvAddr:            "not-an-address",
		EnvUserAudience:    "same",
		EnvMachineAudience: "same",
	}))
	var configError *ConfigError
	if !errors.As(err, &configError) {
		t.Fatalf("LoadConfig error = %v, want a *ConfigError", err)
	}
	// addr, issuer, equal audiences, jwks, store: five.
	if len(configError.Problems) != 5 {
		t.Errorf("problems = %d (%v), want 5", len(configError.Problems), configError.Problems)
	}
}

// A relay with two stores configured has two beliefs about what it authorizes against, and
// silently preferring one is how a fixture ends up serving production traffic.
func TestLoadConfigRefusesTwoStores(t *testing.T) {
	t.Parallel()
	_, err := LoadConfig(envMap(map[string]string{
		EnvIssuer:      "cadre-api",
		EnvJWKSFile:    writeJWKS(t, oneKey),
		EnvDatabaseURL: "postgresql://user:pw@127.0.0.1:5432/cadre",
		EnvFixture:     "fixture.json",
	}))
	if err == nil || !strings.Contains(err.Error(), "both set") {
		t.Fatalf("LoadConfig error = %v, want a refusal naming both stores", err)
	}
}

// Port 0 is accepted, because a test harness needs an arbitrary free port and racing another
// process for a fixed one is worse. internal/config refuses it for cadre-api; the divergence is
// deliberate and documented on validateAddr.
func TestLoadConfigAcceptsPortZeroForAHarness(t *testing.T) {
	t.Parallel()
	if _, err := LoadConfig(envMap(map[string]string{
		EnvIssuer:   "cadre-api",
		EnvJWKSFile: writeJWKS(t, oneKey),
		EnvFixture:  "fixture.json",
		EnvAddr:     "127.0.0.1:0",
	})); err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
}

// A fixture with a mistyped member would start a relay that denies everything, and "every join
// refused" is indistinguishable from the lattice working correctly against empty data.
func TestLoadFixtureStoreRefusesUnknownMembers(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "fixture.json")
	if err := os.WriteFile(path, []byte(`{"workspace_members":[]}`), 0o600); err != nil {
		t.Fatalf("cannot write the fixture: %v", err)
	}
	if _, err := LoadFixtureStore(path); err == nil {
		t.Fatalf("a fixture with an unknown member loaded, want it refused")
	}
}
