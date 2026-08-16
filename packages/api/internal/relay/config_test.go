package relay

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/ratelimit"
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
		EnvS3Secret:    "secret",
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
