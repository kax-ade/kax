package relay

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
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

// §4.3's floor must be on by default in every production shape. Setting DATABASE_URL is setting
// it: a deployment that never heard of CADRE_RELAY_EPOCH_URL still enforces revocation, which is
// the opposite of the state this binary shipped in.
func TestTheEpochFloorDefaultsToTheStoreDatabase(t *testing.T) {
	t.Parallel()
	const dsn = "postgresql://user:pw@127.0.0.1:5432/cadre"
	cfg, err := LoadConfig(envMap(map[string]string{
		EnvIssuer:      "cadre-api",
		EnvJWKSFile:    writeJWKS(t, oneKey),
		EnvDatabaseURL: dsn,
	}))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.EpochURL != dsn {
		t.Errorf("epoch url = %q, want the store's DSN; a relay with no floor enforces no revocation", cfg.EpochURL)
	}
	if cfg.Schema != DefaultSchema {
		t.Errorf("schema = %q, want the default %q", cfg.Schema, DefaultSchema)
	}
}

// A fixture lattice with a real floor is the shape the conformance suite runs, and it must not
// be refused the way two *stores* are: they are different databases answering different
// questions, and only one of them decides what this relay authorizes against.
func TestAFixtureStoreMayStillHaveARealEpochFloor(t *testing.T) {
	t.Parallel()
	const dsn = "postgresql://user:pw@127.0.0.1:5432/cadre_api_test_x"
	cfg, err := LoadConfig(envMap(map[string]string{
		EnvIssuer:   "cadre-api",
		EnvJWKSFile: writeJWKS(t, oneKey),
		EnvFixture:  "fixture.json",
		EnvEpochURL: dsn,
		EnvSchema:   "api_other",
	}))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.EpochURL != dsn || cfg.Schema != "api_other" {
		t.Errorf("epoch url = %q schema = %q, want %q / %q", cfg.EpochURL, cfg.Schema, dsn, "api_other")
	}
}

// The schema name is interpolated into every query against `cadre-api`'s tables, so it is
// validated at the point of configuration as well as at the point of use -- and `public` is
// refused, because a floor read from Prisma's schema would find no table and answer "nothing has
// been revoked" for every principal.
func TestLoadConfigRefusesAnUnusableSchema(t *testing.T) {
	t.Parallel()
	for _, name := range []string{"public", "not a schema", "api;drop"} {
		_, err := LoadConfig(envMap(map[string]string{
			EnvIssuer:   "cadre-api",
			EnvJWKSFile: writeJWKS(t, oneKey),
			EnvFixture:  "fixture.json",
			EnvSchema:   name,
		}))
		if err == nil || !strings.Contains(err.Error(), EnvSchema) {
			t.Errorf("schema %q loaded (%v), want a refusal naming %s", name, err, EnvSchema)
		}
	}
}

// The visibility interval defaults, is parsed when set, and is refused when it is not a positive
// duration -- including `0s`, which reads as "switch re-derivation off" and is exactly the state
// the watcher exists to end.
func TestLoadConfigValidatesTheVisibilityInterval(t *testing.T) {
	t.Parallel()
	jwks := writeJWKS(t, oneKey)
	base := map[string]string{
		EnvIssuer:      "cadre-api",
		EnvJWKSFile:    jwks,
		EnvDatabaseURL: "postgresql://user:pw@127.0.0.1:5432/cadre",
	}

	cfg, err := LoadConfig(envMap(base))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.VisibilityInterval != DefaultVisibilityInterval {
		t.Errorf("interval = %s, want the default %s", cfg.VisibilityInterval, DefaultVisibilityInterval)
	}

	withValue := map[string]string{}
	for name, value := range base {
		withValue[name] = value
	}
	withValue[EnvVisibilityInterval] = "5s"
	cfg, err = LoadConfig(envMap(withValue))
	if err != nil {
		t.Fatalf("LoadConfig with an interval: %v", err)
	}
	if cfg.VisibilityInterval != 5*time.Second {
		t.Errorf("interval = %s, want 5s", cfg.VisibilityInterval)
	}

	for _, bad := range []string{"soon", "0s", "-1m"} {
		broken := map[string]string{}
		for name, value := range base {
			broken[name] = value
		}
		broken[EnvVisibilityInterval] = bad
		if _, err := LoadConfig(envMap(broken)); err == nil {
			t.Errorf("%s=%q was accepted", EnvVisibilityInterval, bad)
		}
	}
}

// --- the rate limiter -------------------------------------------------------------------

func rateLimitEnv(t *testing.T) map[string]string {
	t.Helper()
	return map[string]string{
		EnvIssuer:      "cadre-api",
		EnvJWKSFile:    writeJWKS(t, oneKey),
		EnvDatabaseURL: "postgresql://user:pw@127.0.0.1:5432/cadre",
	}
}

// A relay that configures nothing gets the TypeScript relay's policy rather than an unbounded
// REST surface, and trusts no proxy. Both halves matter: the second is what stops a caller
// naming its own bucket through X-Forwarded-For.
func TestLoadConfigDefaultsTheRateLimitToTheTypeScriptRelaysPolicy(t *testing.T) {
	t.Parallel()
	cfg, err := LoadConfig(envMap(rateLimitEnv(t)))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.RateLimit.Max != ratelimit.DefaultMax || cfg.RateLimit.Window != ratelimit.DefaultWindow {
		t.Errorf("rate limit %d/%s, want 100/1m", cfg.RateLimit.Max, cfg.RateLimit.Window)
	}
	if cfg.TrustProxy != ratelimit.TrustNoProxy {
		t.Errorf("TrustProxy=%d by default, want TrustNoProxy", cfg.TrustProxy)
	}
}

func TestLoadConfigReadsTheRateLimitPolicy(t *testing.T) {
	t.Parallel()
	env := rateLimitEnv(t)
	env[EnvRateLimitMax] = "600"
	env[EnvRateLimitWindow] = "10s"
	env[EnvTrustProxy] = "true"
	cfg, err := LoadConfig(envMap(env))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.RateLimit.Max != 600 || cfg.RateLimit.Window != 10*time.Second {
		t.Errorf("rate limit %d/%s, want 600/10s", cfg.RateLimit.Max, cfg.RateLimit.Window)
	}
	if cfg.TrustProxy != ratelimit.TrustEveryProxy {
		t.Errorf("TrustProxy=%d, want TrustEveryProxy", cfg.TrustProxy)
	}
}

func TestLoadConfigRefusesAnUnusableRateLimit(t *testing.T) {
	t.Parallel()
	for name, pair := range map[string][2]string{
		"a zero max":      {EnvRateLimitMax, "0"},
		"a word":          {EnvRateLimitMax, "many"},
		"a zero window":   {EnvRateLimitWindow, "0s"},
		"a bad window":    {EnvRateLimitWindow, "1 minute"},
		"a zero-hop":      {EnvTrustProxy, "0"},
		"too many hops":   {EnvTrustProxy, "99"},
		"an address":      {EnvTrustProxy, "10.0.0.0/8"},
		"a bare nonsense": {EnvTrustProxy, "maybe"},
	} {
		t.Run(name, func(t *testing.T) {
			env := rateLimitEnv(t)
			env[pair[0]] = pair[1]
			if _, err := LoadConfig(envMap(env)); err == nil {
				t.Errorf("%s=%q was accepted", pair[0], pair[1])
			}
		})
	}
}

// ---- the archive sweep's switch (archive_gc.go) ----

// baseEnvWithStorage is a valid configuration that has an object store, which is the precondition
// for enabling the sweep at all.
func baseEnvWithStorage(t *testing.T, extra map[string]string) map[string]string {
	t.Helper()
	values := map[string]string{
		EnvIssuer:      "cadre-api",
		EnvJWKSFile:    writeJWKS(t, oneKey),
		EnvDatabaseURL: "postgresql://user:pw@127.0.0.1:5432/cadre",
		EnvS3AccessKey: "key",
		EnvS3Secret:    "s3-test-secret-0123456789",
		EnvS3Bucket:    "cadre-archives",
	}
	for name, value := range extra {
		values[name] = value
	}
	return values
}

// The sweep is off unless a deployment says otherwise, and that is the whole of this slice.
//
// Both relays run against one database and one bucket until the cutover. A default that swept
// would put a second destructive writer on rows nothing fences, on every deployment, the moment
// this binary was upgraded -- without anybody choosing it.
func TestTheArchiveSweepDefaultsToOff(t *testing.T) {
	t.Parallel()
	cfg, err := LoadConfig(envMap(baseEnvWithStorage(t, nil)))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.ArchiveGC {
		t.Error("ArchiveGC is on with " + EnvArchiveGC + " unset; the sweep must default to off")
	}
	if cfg.ArchiveGCInterval != DefaultArchiveGCInterval {
		t.Errorf("ArchiveGCInterval = %v, want %v", cfg.ArchiveGCInterval, DefaultArchiveGCInterval)
	}
	if cfg.ArchiveUnconfirmedTTL != DefaultArchiveUnconfirmedTTL {
		t.Errorf("ArchiveUnconfirmedTTL = %v, want %v", cfg.ArchiveUnconfirmedTTL, DefaultArchiveUnconfirmedTTL)
	}
}

func TestArchiveEndpointConfiguration(t *testing.T) {
	t.Parallel()
	const endpoint = "https://storage.example:8443/s3%20gateway"
	cfg, err := LoadConfig(envMap(baseEnvWithStorage(t, map[string]string{EnvS3Endpoint: endpoint})))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.Archive == nil || cfg.Archive.Endpoint != endpoint {
		t.Fatal("valid archive endpoint was not preserved")
	}

	for _, tc := range []struct {
		name     string
		endpoint string
	}{
		{"userinfo", "https://example-user:example-password@storage.example"},
		{"malformed", "https://storage.example/%example"},
		{"missing host", "https:///storage"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := LoadConfig(envMap(baseEnvWithStorage(t, map[string]string{EnvS3Endpoint: tc.endpoint})))
			if err == nil || !strings.Contains(err.Error(), EnvS3Endpoint) {
				t.Fatal("LoadConfig should reject the endpoint and identify the setting")
			}
			if strings.Contains(err.Error(), tc.endpoint) || strings.Contains(err.Error(), "example-password") {
				t.Fatal("configuration error exposed the endpoint value")
			}
		})
	}
}

func TestTheArchiveSweepReadsTheSpellingsAComposeFileInvites(t *testing.T) {
	t.Parallel()
	for _, value := range []string{"true", "TRUE", "1", "yes", "on"} {
		cfg, err := LoadConfig(envMap(baseEnvWithStorage(t, map[string]string{EnvArchiveGC: value})))
		if err != nil {
			t.Fatalf("LoadConfig with %s=%q: %v", EnvArchiveGC, value, err)
		}
		if !cfg.ArchiveGC {
			t.Errorf("%s=%q did not enable the sweep", EnvArchiveGC, value)
		}
	}
	for _, value := range []string{"false", "0", "no", "off"} {
		cfg, err := LoadConfig(envMap(baseEnvWithStorage(t, map[string]string{EnvArchiveGC: value})))
		if err != nil {
			t.Fatalf("LoadConfig with %s=%q: %v", EnvArchiveGC, value, err)
		}
		if cfg.ArchiveGC {
			t.Errorf("%s=%q enabled the sweep", EnvArchiveGC, value)
		}
	}
	if _, err := LoadConfig(envMap(baseEnvWithStorage(t, map[string]string{EnvArchiveGC: "maybe"}))); err == nil {
		t.Errorf("%s=maybe was accepted; a value nobody can be sure of must be an error", EnvArchiveGC)
	}
}

// Enabling the sweep with no bucket is refused at boot, where it can still be fixed.
//
// The sweep deletes an archive's objects and then its row, because the row is the only record of
// where those objects live. With no object store it would delete only the rows, and every object
// they named would become unaddressable -- permanently, and invisibly. `gc.ts` tolerates exactly
// this configuration.
func TestEnablingTheArchiveSweepWithNoObjectStoreIsRefused(t *testing.T) {
	t.Parallel()
	_, err := LoadConfig(envMap(map[string]string{
		EnvIssuer:      "cadre-api",
		EnvJWKSFile:    writeJWKS(t, oneKey),
		EnvDatabaseURL: "postgresql://user:pw@127.0.0.1:5432/cadre",
		EnvArchiveGC:   "true",
	}))
	var configError *ConfigError
	if !errors.As(err, &configError) {
		t.Fatalf("LoadConfig error = %v, want a *ConfigError", err)
	}
	if !strings.Contains(strings.Join(configError.Problems, "\n"), EnvArchiveGC) {
		t.Errorf("problems = %v, want one naming %s", configError.Problems, EnvArchiveGC)
	}
}

// The two durations are the TypeScript relay's variables and units, and both have a floor.
func TestTheArchiveSweepDurationsAreValidatedEvenWhileItIsOff(t *testing.T) {
	t.Parallel()
	cfg, err := LoadConfig(envMap(baseEnvWithStorage(t, map[string]string{
		EnvArchiveGCInterval:     "600000",
		EnvArchiveUnconfirmedTTL: "3600000",
	})))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.ArchiveGCInterval != 10*time.Minute {
		t.Errorf("ArchiveGCInterval = %v, want 10m", cfg.ArchiveGCInterval)
	}
	if cfg.ArchiveUnconfirmedTTL != time.Hour {
		t.Errorf("ArchiveUnconfirmedTTL = %v, want 1h", cfg.ArchiveUnconfirmedTTL)
	}

	// A mistyped interval of one millisecond is a sweep that never stops running, and a mistyped
	// TTL short enough to catch a live upload deletes an object a writer is still PUTting. Both
	// are refused *while the sweep is off*, so the day it is turned on is a day nothing else
	// changes.
	for name, value := range map[string]string{
		EnvArchiveGCInterval:     "1",
		EnvArchiveUnconfirmedTTL: "1000",
	} {
		if _, err := LoadConfig(envMap(baseEnvWithStorage(t, map[string]string{name: value}))); err == nil {
			t.Errorf("%s=%s was accepted", name, value)
		}
		if _, err := LoadConfig(envMap(baseEnvWithStorage(t, map[string]string{name: "half"}))); err == nil {
			t.Errorf("%s=half was accepted", name)
		}
	}
}

// --- CADRE_API_JWKS_URL ---------------------------------------------------------------------
//
// The URL mode exists so the relay fetches its own key set instead of reading one a one-shot
// container copied into a shared volume. The rules below are the TypeScript relay's, ported: it
// had URL mode and no file mode, and every refusal here is one it already made.

func TestLoadConfigAcceptsAJWKSURLInsteadOfAFile(t *testing.T) {
	t.Parallel()
	cfg, err := LoadConfig(envMap(map[string]string{
		EnvIssuer:      "cadre-api",
		EnvJWKSURL:     "https://relay.example.com/.well-known/jwks.json",
		EnvDatabaseURL: "postgresql://user:pw@127.0.0.1:5432/cadre",
	}))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.JWKSURL != "https://relay.example.com/.well-known/jwks.json" {
		t.Errorf("JWKSURL = %q, want the configured endpoint", cfg.JWKSURL)
	}
	if len(cfg.JWKS.Keys) != 0 {
		t.Errorf("JWKS = %+v, want it empty in URL mode", cfg.JWKS)
	}
}

// Two sources of verification keys is two answers to "which keys does this relay trust", and
// silently preferring one is how a stale file keeps a retired key alive after a rotation.
func TestLoadConfigRefusesBothAJWKSFileAndURL(t *testing.T) {
	t.Parallel()
	_, err := LoadConfig(envMap(map[string]string{
		EnvIssuer:      "cadre-api",
		EnvJWKSFile:    writeJWKS(t, oneKey),
		EnvJWKSURL:     "https://relay.example.com/.well-known/jwks.json",
		EnvDatabaseURL: "postgresql://user:pw@127.0.0.1:5432/cadre",
	}))
	if err == nil || !strings.Contains(err.Error(), "both set") {
		t.Fatalf("LoadConfig error = %v, want a refusal naming both key sources", err)
	}
}

// The JWKS endpoint is the trust anchor for every token this relay accepts. Fetched over
// plaintext, anyone on the path substitutes their own signing key and mints whatever principal
// they like, and no other check in the service would notice.
func TestLoadConfigRefusesAPlaintextJWKSURL(t *testing.T) {
	t.Parallel()
	_, err := LoadConfig(envMap(map[string]string{
		EnvIssuer:      "cadre-api",
		EnvJWKSURL:     "http://relay.example.com/.well-known/jwks.json",
		EnvDatabaseURL: "postgresql://user:pw@127.0.0.1:5432/cadre",
	}))
	if err == nil || !strings.Contains(err.Error(), "https") {
		t.Fatalf("LoadConfig error = %v, want plaintext refused", err)
	}
}

// http is allowed exactly where there is no path to be on, which is what makes the compose
// stack's `http://cadre-api:8788` workable in dev without weakening the rule in production.
func TestLoadConfigAllowsPlaintextJWKSURLOnLoopback(t *testing.T) {
	t.Parallel()
	for _, host := range []string{"localhost", "127.0.0.1", "[::1]"} {
		if _, err := LoadConfig(envMap(map[string]string{
			EnvIssuer:      "cadre-api",
			EnvJWKSURL:     "http://" + host + ":8788/.well-known/jwks.json",
			EnvDatabaseURL: "postgresql://user:pw@127.0.0.1:5432/cadre",
		})); err != nil {
			t.Errorf("LoadConfig with a loopback JWKS URL (%s): %v", host, err)
		}
	}
}

// The string deploy/docker-compose.yml actually sets. Pinned because omitting it is the defect
// this test was added for: the first rule allowed plaintext for loopback only, so the relay
// refused `http://cadre-api:8788` and restart-looped on its own configuration while every unit
// test passed.
func TestLoadConfigAllowsPlaintextJWKSURLWhenTheDeploymentSaysSo(t *testing.T) {
	t.Parallel()
	cfg, err := LoadConfig(envMap(map[string]string{
		EnvIssuer:             "cadre-api",
		EnvJWKSURL:            "http://cadre-api:8788/.well-known/jwks.json",
		EnvAllowPlaintextJWKS: "true",
		EnvDatabaseURL:        "postgresql://user:pw@127.0.0.1:5432/cadre",
	}))
	if err != nil {
		t.Fatalf("LoadConfig with the compose stack's own JWKS URL: %v", err)
	}
	if !cfg.PlaintextJWKS {
		t.Errorf("PlaintextJWKS = false, want it recorded so the startup line can say so")
	}
}

// The opt-in is the *only* thing that permits it. This replaced a rule that inferred privacy from
// the hostname -- plaintext allowed for any single-label name, on the theory that public DNS
// cannot resolve one. An independent review broke it and measurement agreed: `[fe80::1%25eth0]`
// parses to a host with no dot that `net.ParseIP` rejects, so a link-local address sailed
// through the check meant to exclude exactly that.
func TestLoadConfigRefusesPlaintextWithoutTheOptIn(t *testing.T) {
	t.Parallel()
	for _, host := range []string{"cadre-api:8788", "relay.example.com", "10.0.0.5", "[fe80::1%25eth0]"} {
		_, err := LoadConfig(envMap(map[string]string{
			EnvIssuer:      "cadre-api",
			EnvJWKSURL:     "http://" + host + "/.well-known/jwks.json",
			EnvDatabaseURL: "postgresql://user:pw@127.0.0.1:5432/cadre",
		}))
		if err == nil || !strings.Contains(err.Error(), "https") {
			t.Errorf("LoadConfig with http://%s = %v, want plaintext refused", host, err)
		}
	}
}

// The opt-in must not become a way to reach anything: https is still required to be a real URL,
// and credentials are still refused, with or without it.
func TestLoadConfigOptInDoesNotWaiveTheOtherJWKSRules(t *testing.T) {
	t.Parallel()
	_, err := LoadConfig(envMap(map[string]string{
		EnvIssuer:             "cadre-api",
		EnvJWKSURL:            "http://user:secret@cadre-api:8788/.well-known/jwks.json",
		EnvAllowPlaintextJWKS: "true",
		EnvDatabaseURL:        "postgresql://user:pw@127.0.0.1:5432/cadre",
	}))
	if err == nil || !strings.Contains(err.Error(), "credentials") {
		t.Fatalf("LoadConfig error = %v, want credentials still refused under the opt-in", err)
	}
}

// A JWKS is public by definition, so credentials in the URL buy nothing -- and the URL is
// written to the startup log line, so they would be leaked for no gain.
func TestLoadConfigRefusesCredentialsInTheJWKSURL(t *testing.T) {
	t.Parallel()
	_, err := LoadConfig(envMap(map[string]string{
		EnvIssuer:      "cadre-api",
		EnvJWKSURL:     "https://user:secret@relay.example.com/.well-known/jwks.json",
		EnvDatabaseURL: "postgresql://user:pw@127.0.0.1:5432/cadre",
	}))
	if err == nil || !strings.Contains(err.Error(), "credentials") {
		t.Fatalf("LoadConfig error = %v, want credentials refused", err)
	}
	if strings.Contains(err.Error(), "secret") {
		t.Errorf("the refusal quotes the credential it is refusing: %v", err)
	}
}

// url.Parse quotes its whole input back, so passing its error through leaks whatever the URL
// carried. Measured against Go's parser: a control character in
// `https://user:hunter2@host/` produces an error containing `hunter2`.
func TestLoadConfigDoesNotEchoAnUnparseableJWKSURL(t *testing.T) {
	t.Parallel()
	_, err := LoadConfig(envMap(map[string]string{
		EnvIssuer:      "cadre-api",
		EnvJWKSURL:     "https://user:hunter2@exa\x7fmple.com/.well-known/jwks.json",
		EnvDatabaseURL: "postgresql://user:pw@127.0.0.1:5432/cadre",
	}))
	if err == nil {
		t.Fatalf("an unparseable JWKS URL was accepted")
	}
	if strings.Contains(err.Error(), "hunter2") {
		t.Errorf("the refusal reproduced the credential from the URL: %v", err)
	}
}

// ---- the WebSocket connection cap (sockets.go, #747) ----

// A relay that configures nothing still bounds its sockets: the WebSocket ingress is exempt from
// the request limiter, so these defaults are the only bound on an anonymous caller holding
// sockets open.
func TestLoadConfigDefaultsTheConnectionCap(t *testing.T) {
	t.Parallel()
	cfg, err := LoadConfig(envMap(rateLimitEnv(t)))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	want := SocketLimits{
		PendingPerClient: DefaultMaxPendingSocketsPerClient,
		PerClient:        DefaultMaxSocketsPerClient,
		Total:            DefaultMaxSockets,
	}
	if cfg.Sockets != want {
		t.Errorf("sockets %+v, want %+v", cfg.Sockets, want)
	}
}

func TestLoadConfigReadsTheConnectionCap(t *testing.T) {
	t.Parallel()
	env := rateLimitEnv(t)
	env[EnvMaxPendingSocketsPerIP] = "4"
	env[EnvMaxSocketsPerIP] = "40"
	env[EnvMaxSockets] = "400"
	cfg, err := LoadConfig(envMap(env))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.Sockets != (SocketLimits{PendingPerClient: 4, PerClient: 40, Total: 400}) {
		t.Errorf("sockets %+v, want 4/40/400", cfg.Sockets)
	}
}

// Each cap is a positive number: "unlimited" has no spelling, and a cap above the one that
// contains it is a configuration nobody means -- the tighter bound would silently be the only one
// in force.
func TestLoadConfigRefusesAnUnusableConnectionCap(t *testing.T) {
	t.Parallel()
	for name, values := range map[string]map[string]string{
		"a zero pending cap":    {EnvMaxPendingSocketsPerIP: "0"},
		"a word":                {EnvMaxSocketsPerIP: "lots"},
		"a negative node cap":   {EnvMaxSockets: "-1"},
		"pending above per-ip":  {EnvMaxPendingSocketsPerIP: "10", EnvMaxSocketsPerIP: "5"},
		"per-ip above the node": {EnvMaxSocketsPerIP: "100", EnvMaxSockets: "50"},
	} {
		t.Run(name, func(t *testing.T) {
			env := rateLimitEnv(t)
			for key, value := range values {
				env[key] = value
			}
			_, err := LoadConfig(envMap(env))
			if err == nil {
				t.Fatalf("%v was accepted", values)
			}
			if !strings.Contains(err.Error(), "CADRE_RELAY_MAX_") {
				t.Errorf("error %q does not name the variable", err)
			}
		})
	}
}

// Tightening one bound alone must work: an unset inner bound is clamped to an explicit outer one
// rather than failing boot on a default the operator never chose.
func TestTighteningOneConnectionCapAloneClampsTheOthers(t *testing.T) {
	t.Parallel()
	for name, tc := range map[string]struct {
		env  map[string]string
		want SocketLimits
	}{
		"only the node ceiling": {
			env:  map[string]string{EnvMaxSockets: "100"},
			want: SocketLimits{PendingPerClient: DefaultMaxPendingSocketsPerClient, PerClient: 100, Total: 100},
		},
		"only the per-address cap": {
			env:  map[string]string{EnvMaxSocketsPerIP: "16"},
			want: SocketLimits{PendingPerClient: 16, PerClient: 16, Total: DefaultMaxSockets},
		},
		"a tiny node": {
			env:  map[string]string{EnvMaxSockets: "8"},
			want: SocketLimits{PendingPerClient: 8, PerClient: 8, Total: 8},
		},
	} {
		t.Run(name, func(t *testing.T) {
			env := rateLimitEnv(t)
			for key, value := range tc.env {
				env[key] = value
			}
			cfg, err := LoadConfig(envMap(env))
			if err != nil {
				t.Fatalf("LoadConfig refused %v: %v", tc.env, err)
			}
			if cfg.Sockets != tc.want {
				t.Errorf("sockets %+v, want %+v", cfg.Sockets, tc.want)
			}
		})
	}
}

// #748: cadre-relay refuses the same placeholder and weak secrets cadre-api does, plus the TURN
// secret only it reads. The refusal names the variable and never quotes the value.
func TestLoadConfigRefusesPlaceholderAndWeakSecrets(t *testing.T) {
	const strong = "3f9c2a7be41d0856c3b9e27f10a4d6c85b2e9f7a1c3d0e4b6a8f2c5d7e9b1a30"
	base := func() map[string]string {
		return map[string]string{
			EnvIssuer:      "cadre-api",
			EnvJWKSFile:    writeJWKS(t, oneKey),
			EnvDatabaseURL: "postgresql://cadre:" + strong + "@postgres:5432/cadre",
		}
	}
	cases := []struct {
		name   string
		set    map[string]string
		leak   string
		refuse string
	}{
		{"example postgres password", map[string]string{EnvDatabaseURL: "postgresql://cadre:change-me@postgres:5432/cadre"}, "change-me", EnvDatabaseURL},
		{"example turn secret", map[string]string{EnvTurnURL: "turn:turn.example.com:3478", EnvTurnSecret: "CHANGE_ME_openssl_rand_hex_32"}, "CHANGE_ME", EnvTurnSecret},
		{"short turn secret", map[string]string{EnvTurnURL: "turn:turn.example.com:3478", EnvTurnSecret: "s3cret-but-short"}, "s3cret", EnvTurnSecret},
		{"example s3 secret", map[string]string{EnvS3AccessKey: "cadre-access", EnvS3Secret: "cadre-dev-secret-please-change", EnvS3Bucket: "cadre-archives"}, "please-change", EnvS3Secret},
		{"weak redis password", map[string]string{EnvRedisURL: "redis://:redis@redis:6379"}, ":redis@", EnvRedisURL},
		{"keyword/value DSN", map[string]string{EnvDatabaseURL: "host=db.remote user=cadre password=change-me dbname=cadre"}, "change-me", EnvDatabaseURL},
		{"weak epoch database password", map[string]string{EnvEpochURL: "postgresql://cadre:hunter2@epoch.internal:5432/cadre"}, "hunter2", EnvEpochURL},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := base()
			for k, v := range tc.set {
				env[k] = v
			}
			_, err := LoadConfig(envMap(env))
			if err == nil {
				t.Fatalf("LoadConfig accepted %v", tc.set)
			}
			if !strings.Contains(err.Error(), tc.refuse) {
				t.Errorf("the refusal does not name %s: %v", tc.refuse, err)
			}
			if strings.Contains(strings.ToLower(err.Error()), strings.ToLower(tc.leak)) {
				t.Errorf("the refusal quotes the secret: %v", err)
			}
		})
	}

	env := base()
	env[EnvTurnURL], env[EnvTurnSecret] = "turn:turn.example.com:3478", strong
	env[EnvRedisURL] = "redis://:" + strong + "@redis:6379"
	env[EnvS3AccessKey], env[EnvS3Secret], env[EnvS3Bucket] = "cadre-access", strong, "cadre-archives"
	if _, err := LoadConfig(envMap(env)); err != nil {
		t.Fatalf("LoadConfig refused generated secrets: %v", err)
	}
}

// --- the relay grant key (issue #980) -----------------------------------------------------

// Unset is off; set inline or by file is parsed; both set, an unreadable file or a malformed key
// refuses the boot -- and the refusal never quotes the key.
func TestLoadConfigReadsTheGrantKey(t *testing.T) {
	t.Parallel()
	cfg, err := LoadConfig(envMap(rateLimitEnv(t)))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.GrantKey != nil {
		t.Fatal("a relay that configured no grant key holds one")
	}

	key, seed, err := GenerateGrantKey()
	if err != nil {
		t.Fatal(err)
	}
	inline := rateLimitEnv(t)
	inline[EnvGrantKey] = seed
	cfg, err = LoadConfig(envMap(inline))
	if err != nil || cfg.GrantKey == nil || cfg.GrantKey.PublicKey() != key.PublicKey() {
		t.Fatalf("an inline grant key did not load: %v", err)
	}

	path := filepath.Join(t.TempDir(), "grant.key")
	if err := os.WriteFile(path, []byte(seed+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	fromFile := rateLimitEnv(t)
	fromFile[EnvGrantKeyFile] = path
	cfg, err = LoadConfig(envMap(fromFile))
	if err != nil || cfg.GrantKey == nil || cfg.GrantKey.PublicKey() != key.PublicKey() {
		t.Fatalf("a grant key file did not load: %v", err)
	}

	for name, extra := range map[string]map[string]string{
		"both":       {EnvGrantKey: seed, EnvGrantKeyFile: path},
		"malformed":  {EnvGrantKey: "c2hvcnQ="},
		"unreadable": {EnvGrantKeyFile: filepath.Join(t.TempDir(), "missing")},
	} {
		env := rateLimitEnv(t)
		for k, v := range extra {
			env[k] = v
		}
		_, err := LoadConfig(envMap(env))
		if err == nil {
			t.Fatalf("%s: a bad grant key configuration was accepted", name)
		}
		if strings.Contains(err.Error(), seed) {
			t.Fatalf("%s: the refusal quoted the key", name)
		}
	}
}
