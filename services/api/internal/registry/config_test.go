package registry

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
)

// envMap turns a map into the reader LoadConfig takes, so a test never touches -- or depends on --
// the environment of the process running it. internal/relay/config_test.go's helper, verbatim, for
// the same reason.
func envMap(values map[string]string) func(string) string {
	return func(name string) string { return values[name] }
}

// theDSN is a syntactically real connection string carrying a password, so every redaction
// assertion below has something to fail on.
const theDSN = "postgresql://cadre:hunter2@127.0.0.1:15433/cadre"

// minimal is every variable this service cannot invent, and nothing else. Each refusal test below
// removes or breaks exactly one entry, so a test that fails names one decision.
func minimal() map[string]string {
	return map[string]string{
		EnvSchema:      "registry",
		EnvDatabaseURL: theDSN,
		EnvIssuer:      "cadre-api",
		EnvAPIBaseURL:  "https://api.example.com",
		EnvBucket:      "cadre-plugins",
		EnvS3AccessKey: "cadre-test-key",
		EnvS3Secret:    "cadre-test-secret",
	}
}

func TestLoadConfigDefaultsWhatItCanAndRequiresWhatItCannot(t *testing.T) {
	t.Parallel()
	cfg, err := LoadConfig(envMap(minimal()))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.Addr != DefaultAddr {
		t.Errorf("addr = %q, want the default %q", cfg.Addr, DefaultAddr)
	}
	if cfg.Addr != ":8792" {
		t.Errorf("addr = %q, want :8792 -- the port §4.1 assigns this service", cfg.Addr)
	}
	if cfg.APISchema != DefaultAPISchema {
		t.Errorf("api schema = %q, want the default %q", cfg.APISchema, DefaultAPISchema)
	}
	if cfg.UserAudience != DefaultUserAudience || cfg.MachineAudience != DefaultMachineAudience {
		t.Errorf("audiences = %q/%q, want the relay's defaults", cfg.UserAudience, cfg.MachineAudience)
	}
	// §4.4: `cadre plugin publish` mints its bearer with RelayRest::authenticate, so the registry
	// must accept the *relay's* user audience rather than an audience of its own.
	if cfg.UserAudience != "cadre-relay" {
		t.Errorf("user audience = %q, want the relay audience the CLI already mints", cfg.UserAudience)
	}
	if cfg.JWKSURL != "https://api.example.com"+JWKSPath {
		t.Errorf("jwks url = %q, want the api base URL plus %q", cfg.JWKSURL, JWKSPath)
	}
	if cfg.Storage.Region != DefaultS3Region {
		t.Errorf("region = %q, want the default %q", cfg.Storage.Region, DefaultS3Region)
	}
	if cfg.Storage.URLTTLSeconds != DefaultURLTTLSeconds {
		t.Errorf("url ttl = %d, want the default %d", cfg.Storage.URLTTLSeconds, DefaultURLTTLSeconds)
	}
	if cfg.Storage.Bucket != "cadre-plugins" {
		t.Errorf("bucket = %q, want the configured one", cfg.Storage.Bucket)
	}
	if cfg.RateLimit.Max != ratelimit.DefaultMax || cfg.RateLimit.Window != ratelimit.DefaultWindow {
		t.Errorf("rate limit = %d/%s, want internal/ratelimit's defaults",
			cfg.RateLimit.Max, cfg.RateLimit.Window)
	}
	if cfg.TrustProxy != ratelimit.TrustNoProxy {
		t.Errorf("trust proxy = %v, want trusting nothing", cfg.TrustProxy)
	}
}

// The registry's schema has **no default**, deliberately, and this is the test that keeps it that
// way. A default is how a service ends up creating its tables in a schema somebody else owns: this
// binary runs DDL, so the value it would invent is the one value nobody can check.
func TestLoadConfigRequiresTheRegistrySchemaWithNoDefault(t *testing.T) {
	t.Parallel()
	values := minimal()
	delete(values, EnvSchema)
	cfg, err := LoadConfig(envMap(values))
	if err == nil {
		t.Fatalf("LoadConfig accepted a missing %s and resolved schema %q, want a refusal",
			EnvSchema, cfg.Schema)
	}
	if !strings.Contains(err.Error(), EnvSchema) {
		t.Errorf("error = %v, want it to name %s", err, EnvSchema)
	}
	if !strings.Contains(err.Error(), "no default") {
		t.Errorf("error = %v, want it to say the variable has no default", err)
	}
}

// An empty string is not a way around the rule above: `read` trims, so whitespace is empty too.
func TestLoadConfigRefusesABlankRegistrySchema(t *testing.T) {
	t.Parallel()
	values := minimal()
	values[EnvSchema] = "   "
	if _, err := LoadConfig(envMap(values)); err == nil {
		t.Fatalf("LoadConfig accepted a whitespace-only %s", EnvSchema)
	}
}

// Every name internal/schema refuses, refused here too and with the variable named. `public` is the
// dangerous one: it is the schema Prisma diffs, and migrating into it is the drift the whole
// separation exists to prevent.
func TestLoadConfigRefusesASchemaValidateRejects(t *testing.T) {
	t.Parallel()
	for _, name := range []string{"public", "information_schema", "pg_temp", "Registry", "1registry", "reg-istry"} {
		values := minimal()
		values[EnvSchema] = name
		_, err := LoadConfig(envMap(values))
		if err == nil {
			t.Errorf("LoadConfig accepted %s=%q", EnvSchema, name)
			continue
		}
		if !strings.Contains(err.Error(), EnvSchema) {
			t.Errorf("error for %q = %v, want it to name %s", name, err, EnvSchema)
		}
	}
}

// The api schema, by contrast, *does* default -- nothing is created there and nothing is written,
// so the relay's argument for defaulting it applies unchanged. It is still validated.
func TestLoadConfigDefaultsTheAPISchemaAndValidatesIt(t *testing.T) {
	t.Parallel()
	values := minimal()
	values[EnvAPISchema] = "public"
	if _, err := LoadConfig(envMap(values)); err == nil {
		t.Fatalf("LoadConfig accepted %s=public", EnvAPISchema)
	}
}

// The two schemas must differ. One name for both would put the registry's DDL in `cadre-api`'s
// schema -- and `MigrateFS`'s separate version table would not save it, because the tables
// themselves would land beside tables another service migrates.
func TestLoadConfigRefusesTheSameSchemaTwice(t *testing.T) {
	t.Parallel()
	values := minimal()
	values[EnvSchema] = "api"
	values[EnvAPISchema] = "api"
	_, err := LoadConfig(envMap(values))
	if err == nil || !strings.Contains(err.Error(), "must differ") {
		t.Fatalf("LoadConfig error = %v, want a refusal that the two schemas must differ", err)
	}
}

// The bucket is required and has no default. `cadre-plugins` is the dev stack's value and belongs
// in a compose file, not in a binary: a default would send a misconfigured deployment's packages
// into whichever bucket the constant named.
func TestLoadConfigRequiresTheRegistryBucket(t *testing.T) {
	t.Parallel()
	values := minimal()
	delete(values, EnvBucket)
	_, err := LoadConfig(envMap(values))
	if err == nil {
		t.Fatalf("LoadConfig accepted a missing %s", EnvBucket)
	}
	if !strings.Contains(err.Error(), EnvBucket) {
		t.Errorf("error = %v, want it to name %s", err, EnvBucket)
	}
	if strings.Contains(err.Error(), "cadre-plugins") {
		t.Errorf("error = %v, want it not to suggest a bucket name this binary would then default to", err)
	}
}

// Unlike the relay's archive plane, the object store here is **not** optional: a registry with no
// bucket serves no route at all. So partly configured is refused, and so is not configured.
func TestLoadConfigRequiresEveryObjectStoreCredential(t *testing.T) {
	t.Parallel()
	for _, name := range []string{EnvS3AccessKey, EnvS3Secret} {
		values := minimal()
		delete(values, name)
		_, err := LoadConfig(envMap(values))
		if err == nil {
			t.Errorf("LoadConfig accepted a missing %s", name)
			continue
		}
		if !strings.Contains(err.Error(), name) {
			t.Errorf("error = %v, want it to name %s", err, name)
		}
	}
}

func TestLoadConfigRequiresTheDatabaseAndTheIssuerAndTheAPI(t *testing.T) {
	t.Parallel()
	for _, name := range []string{EnvDatabaseURL, EnvIssuer, EnvAPIBaseURL} {
		values := minimal()
		delete(values, name)
		_, err := LoadConfig(envMap(values))
		if err == nil {
			t.Errorf("LoadConfig accepted a missing %s", name)
			continue
		}
		if !strings.Contains(err.Error(), name) {
			t.Errorf("error = %v, want it to name %s", err, name)
		}
	}
}

// Every problem is collected, not just the first: fixing a fresh .env should take one pass rather
// than one restart per typo. The relay's discipline, and the reason ConfigError carries a list.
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
	// addr, equal audiences, schema, database, issuer, api base url, bucket, access key, secret:
	// nine.
	if len(configError.Problems) != 9 {
		t.Errorf("problems = %d (%v), want 9", len(configError.Problems), configError.Problems)
	}
}

// The audiences must differ, for the reason auth.NewVerifier refuses the pair: equal audiences
// collapse the kind-keyed check into "any audience", so an uplink credential would satisfy a
// user-facing route. Refused at configuration so the failure names a variable.
func TestLoadConfigRefusesEqualAudiences(t *testing.T) {
	t.Parallel()
	values := minimal()
	values[EnvUserAudience] = "same"
	values[EnvMachineAudience] = "same"
	_, err := LoadConfig(envMap(values))
	if err == nil || !strings.Contains(err.Error(), EnvMachineAudience) {
		t.Fatalf("LoadConfig error = %v, want a refusal naming %s", err, EnvMachineAudience)
	}
}

func TestLoadConfigRefusesABadListenAddress(t *testing.T) {
	t.Parallel()
	for _, addr := range []string{"not-an-address", "127.0.0.1:not-a-port", "127.0.0.1:70000"} {
		values := minimal()
		values[EnvAddr] = addr
		if _, err := LoadConfig(envMap(values)); err == nil {
			t.Errorf("LoadConfig accepted %s=%q", EnvAddr, addr)
		}
	}
}

// The api base URL is the trust anchor's address: the JWKS it serves decides every token this
// service accepts. So plaintext off loopback needs the deployment to say so out loud, which is the
// variable the relay already reads -- one .env, one answer.
func TestLoadConfigRefusesAPlaintextAPIOffLoopback(t *testing.T) {
	t.Parallel()
	values := minimal()
	values[EnvAPIBaseURL] = "http://cadre-api:8788"
	_, err := LoadConfig(envMap(values))
	if err == nil {
		t.Fatalf("LoadConfig accepted a plaintext api base URL with no %s", EnvAllowPlaintextJWKS)
	}
	if !strings.Contains(err.Error(), EnvAllowPlaintextJWKS) {
		t.Errorf("error = %v, want it to name %s", err, EnvAllowPlaintextJWKS)
	}

	values[EnvAllowPlaintextJWKS] = "true"
	cfg, err := LoadConfig(envMap(values))
	if err != nil {
		t.Fatalf("LoadConfig with %s=true: %v", EnvAllowPlaintextJWKS, err)
	}
	if !cfg.PlaintextJWKS {
		t.Error("PlaintextJWKS = false, want the startup line to be able to say the anchor is unauthenticated")
	}
}

// The warning must describe the deployment, not the .env. One .env configures three services, so a
// flag set for the relay's benefit must not make an https registry's startup line claim its trust
// anchor is unauthenticated -- that line is the only place the real thing would show.
func TestPlaintextIsReportedOnlyWhenTheEndpointReallyIsPlaintext(t *testing.T) {
	t.Parallel()
	for _, probe := range []struct {
		base string
		want bool
	}{
		{"https://api.example.com", false},
		{"http://127.0.0.1:8788", false},
		{"http://cadre-api:8788", true},
	} {
		values := minimal()
		values[EnvAPIBaseURL] = probe.base
		values[EnvAllowPlaintextJWKS] = "true"
		cfg, err := LoadConfig(envMap(values))
		if err != nil {
			t.Errorf("LoadConfig with %s: %v", probe.base, err)
			continue
		}
		if cfg.PlaintextJWKS != probe.want {
			t.Errorf("PlaintextJWKS for %s = %v, want %v", probe.base, cfg.PlaintextJWKS, probe.want)
		}
	}
}

// The flag is parsed even when the base URL it guards is missing, because reporting only one of two
// problems is the "one restart per typo" this file's whole posture exists to avoid.
func TestABadPlaintextFlagIsReportedBesideAMissingAPIBaseURL(t *testing.T) {
	t.Parallel()
	values := minimal()
	delete(values, EnvAPIBaseURL)
	values[EnvAllowPlaintextJWKS] = "perhaps"
	_, err := LoadConfig(envMap(values))
	var configError *ConfigError
	if !errors.As(err, &configError) {
		t.Fatalf("LoadConfig error = %v, want a *ConfigError", err)
	}
	if len(configError.Problems) != 2 {
		t.Errorf("problems = %v, want both the missing base URL and the bad boolean", configError.Problems)
	}
}

func TestLoadConfigAllowsPlaintextToLoopback(t *testing.T) {
	t.Parallel()
	for _, host := range []string{"localhost", "127.0.0.1", "[::1]"} {
		values := minimal()
		values[EnvAPIBaseURL] = "http://" + host + ":8788"
		if _, err := LoadConfig(envMap(values)); err != nil {
			t.Errorf("LoadConfig with a loopback api base URL %q: %v", host, err)
		}
	}
}

// Credentials in the api base URL are refused rather than carried: the resolved JWKS URL goes on
// the startup log line, and a JWKS is public anyway.
func TestLoadConfigRefusesCredentialsInTheAPIBaseURL(t *testing.T) {
	t.Parallel()
	values := minimal()
	values[EnvAPIBaseURL] = "https://user:hunter2@api.example.com"
	_, err := LoadConfig(envMap(values))
	if err == nil {
		t.Fatalf("LoadConfig accepted an api base URL carrying credentials")
	}
	if strings.Contains(err.Error(), "hunter2") {
		t.Errorf("error = %v, want the password not to be echoed back into a log line", err)
	}
}

// A trailing slash is trimmed rather than doubled into the JWKS path. `//.well-known/jwks.json` is
// a different path to some proxies, and the failure it produces is a 404 for the trust anchor.
func TestLoadConfigTrimsATrailingSlashFromTheAPIBaseURL(t *testing.T) {
	t.Parallel()
	values := minimal()
	values[EnvAPIBaseURL] = "https://api.example.com/"
	cfg, err := LoadConfig(envMap(values))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.JWKSURL != "https://api.example.com"+JWKSPath {
		t.Errorf("jwks url = %q, want no doubled slash", cfg.JWKSURL)
	}
}

func TestLoadConfigRefusesANonHTTPAPIBaseURL(t *testing.T) {
	t.Parallel()
	for _, raw := range []string{"api.example.com", "ftp://api.example.com", "https://"} {
		values := minimal()
		values[EnvAPIBaseURL] = raw
		if _, err := LoadConfig(envMap(values)); err == nil {
			t.Errorf("LoadConfig accepted %s=%q", EnvAPIBaseURL, raw)
		}
	}
}

// A refused endpoint must not be echoed back. `S3_ENDPOINT=ftp://garage:secret@host` is a plausible
// typo -- an operator pasting a URL from somewhere else -- and the first version of this check put
// the secret straight into a configuration error, which goes to a log.
func TestARefusedObjectStoreEndpointIsNeverQuotedBack(t *testing.T) {
	t.Parallel()
	for _, raw := range []string{
		"ftp://garage:hunter2@host",
		"garage:hunter2@host:9000",
		"http://user:hunter2@garage:9000",
		"http://garage:3900?token=hunter2",
	} {
		values := minimal()
		values[EnvS3Endpoint] = raw
		_, err := LoadConfig(envMap(values))
		if err == nil {
			t.Errorf("LoadConfig accepted %s=%q", EnvS3Endpoint, raw)
			continue
		}
		if strings.Contains(err.Error(), "hunter2") {
			t.Errorf("error for %q = %v, want the credential kept out of the message", raw, err)
		}
		if !strings.Contains(err.Error(), EnvS3Endpoint) {
			t.Errorf("error for %q = %v, want it to name %s", raw, err, EnvS3Endpoint)
		}
	}
}

func TestAnAcceptedEndpointIsRebuiltFromItsParts(t *testing.T) {
	t.Parallel()
	values := minimal()
	values[EnvS3Endpoint] = "http://garage:3900/"
	cfg, err := LoadConfig(envMap(values))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.Storage.Endpoint != "http://garage:3900" {
		t.Errorf("endpoint = %q, want the trailing slash gone", cfg.Storage.Endpoint)
	}
}

func TestLoadConfigReadsTheURLTTLAndBoundsIt(t *testing.T) {
	t.Parallel()
	values := minimal()
	values[EnvURLTTL] = "60"
	cfg, err := LoadConfig(envMap(values))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.Storage.URLTTLSeconds != 60 {
		t.Errorf("url ttl = %d, want 60", cfg.Storage.URLTTLSeconds)
	}
	for _, raw := range []string{"0", "-1", "not-a-number", "999999999"} {
		values := minimal()
		values[EnvURLTTL] = raw
		if _, err := LoadConfig(envMap(values)); err == nil {
			t.Errorf("LoadConfig accepted %s=%q", EnvURLTTL, raw)
		}
	}
}

func TestLoadConfigReadsTheRateLimitAndTheProxyPosture(t *testing.T) {
	t.Parallel()
	values := minimal()
	values[EnvRateLimitMax] = "7"
	values[EnvRateLimitWindow] = "30s"
	values[EnvTrustProxy] = "true"
	cfg, err := LoadConfig(envMap(values))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if cfg.RateLimit.Max != 7 || cfg.RateLimit.Window != 30*time.Second {
		t.Errorf("rate limit = %d/%s, want 7/30s", cfg.RateLimit.Max, cfg.RateLimit.Window)
	}
	if cfg.TrustProxy != ratelimit.TrustEveryProxy {
		t.Errorf("trust proxy = %v, want every-hop", cfg.TrustProxy)
	}
}

// The one assertion this file exists for as much as any refusal above: a failing migration is
// exactly when someone pastes a startup error into a chat, and the startup line is written on
// every boot. internal/db's redactError makes the same promise for the errors it returns; this is
// the promise for the line the binary logs on the way up.
func TestConfigStringNeverPrintsACredential(t *testing.T) {
	t.Parallel()
	values := minimal()
	values[EnvDatabaseURL] = theDSN
	values[EnvS3Secret] = "s3cr3t-access-key"
	cfg, err := LoadConfig(envMap(values))
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	// Both spellings, because a `%v` of a *ServiceConfig reaches String() and a caller writing
	// `%s` or `cfg.String()` must not get a different answer.
	//lint:ignore S1025 formatting through the %s verb is exactly what this test asserts
	for _, rendered := range []string{cfg.String(), fmt.Sprintf("%v", cfg), fmt.Sprintf("%s", cfg)} {
		for _, secret := range []string{"hunter2", "s3cr3t-access-key"} {
			if strings.Contains(rendered, secret) {
				t.Fatalf("String() = %q, want it never to contain %q", rendered, secret)
			}
		}
		// Redacted, not omitted: an operator debugging a boot needs to know which host was dialled.
		if !strings.Contains(rendered, "127.0.0.1:15433") {
			t.Errorf("String() = %q, want the database host so a boot failure names what was dialled", rendered)
		}
		for _, public := range []string{"registry", "cadre-plugins", DefaultAPISchema} {
			if !strings.Contains(rendered, public) {
				t.Errorf("String() = %q, want it to name %q", rendered, public)
			}
		}
	}
}

// A DSN this function cannot parse must not be echoed: an unparseable string is exactly the one a
// typo made, and the typo may be in the middle of a password.
func TestRedactDSNSaysNothingItCannotParse(t *testing.T) {
	t.Parallel()
	for _, raw := range []string{
		"postgresql://cadre:hunter2@host:5432/cadre?sslmode=require&password=hunter2",
		"host=127.0.0.1 password=hunter2 dbname=cadre",
		"postgres://cadre:hun ter2@host/cadre",
		"://",
	} {
		redacted := redactDSN(raw)
		if strings.Contains(redacted, "hunter2") || strings.Contains(redacted, "hun ter2") {
			t.Errorf("redactDSN(%q) = %q, want no password", raw, redacted)
		}
	}
}
