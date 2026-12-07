package config

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/altcha"
	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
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

// A DSN shaped like a real one, with a password, so tests can assert it never appears in an
// error message.
const testDatabaseURL = "postgresql://cadre:sup3rs3cr3t@127.0.0.1:5432/cadre"

func minimalEnv() map[string]string {
	return map[string]string{
		EnvIssuer:         "cadre-api",
		EnvSigningKey:     validKey,
		EnvDatabaseURL:    testDatabaseURL,
		EnvDatabaseSchema: "api",
	}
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
	if cfg.AllowPublicWorkspaces {
		t.Errorf("AllowPublicWorkspaces defaulted to true, want false")
	}
}

func TestLoadAllowPublicWorkspacesFlag(t *testing.T) {
	env := minimalEnv()
	env[EnvAllowPublicWorkspaces] = "true"
	cfg, err := Load(envOf(env))
	if err != nil {
		t.Fatalf("Load(true): %v", err)
	}
	if !cfg.AllowPublicWorkspaces {
		t.Fatalf("AllowPublicWorkspaces = false, want true")
	}

	env[EnvAllowPublicWorkspaces] = "false"
	cfg, err = Load(envOf(env))
	if err != nil {
		t.Fatalf("Load(false): %v", err)
	}
	if cfg.AllowPublicWorkspaces {
		t.Fatalf("AllowPublicWorkspaces = true, want false")
	}

	env[EnvAllowPublicWorkspaces] = "yes"
	if _, err := Load(envOf(env)); err == nil {
		t.Fatalf("accepted invalid %s=yes", EnvAllowPublicWorkspaces)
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
		// EnvIssuer, the signing key, the DSN and the schema are all absent.
	}))
	var configErr *Error
	if !errors.As(err, &configErr) {
		t.Fatalf("error is %T, want *config.Error", err)
	}
	if len(configErr.Problems) != 7 {
		t.Errorf("reported %d problems, want 7: %v", len(configErr.Problems), configErr.Problems)
	}
	for _, expected := range []string{
		EnvAddr, EnvAccessTokenTTL, EnvMachineAudience, EnvIssuer, EnvSigningKey,
		EnvDatabaseURL, EnvDatabaseSchema,
	} {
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
	env := minimalEnv()
	delete(env, EnvSigningKey)
	env[EnvSigningKeyFile] = path
	cfg, err := Load(envOf(env))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if len(cfg.SigningKeySeed) != 32 {
		t.Errorf("seed is %d bytes, want 32", len(cfg.SigningKeySeed))
	}

	t.Run("missing file", func(t *testing.T) {
		env := minimalEnv()
		delete(env, EnvSigningKey)
		env[EnvSigningKeyFile] = filepath.Join(dir, "absent")
		if _, err := Load(envOf(env)); err == nil {
			t.Error("accepted a key file that does not exist")
		}
	})

	t.Run("empty file", func(t *testing.T) {
		empty := filepath.Join(dir, "empty.key")
		if err := os.WriteFile(empty, []byte("\n"), 0o600); err != nil {
			t.Fatalf("write: %v", err)
		}
		env := minimalEnv()
		delete(env, EnvSigningKey)
		env[EnvSigningKeyFile] = empty
		if _, err := Load(envOf(env)); err == nil {
			t.Error("accepted an empty key file")
		}
	})

	// Both sources set is two beliefs about which key is live. Silently preferring one is how
	// a rotation appears to have happened.
	t.Run("both sources", func(t *testing.T) {
		env := minimalEnv()
		env[EnvSigningKeyFile] = path
		if _, err := Load(envOf(env)); err == nil {
			t.Error("accepted both an inline key and a key file")
		}
	})
}

// Retiring keys are optional and default to none; when set, inline or from a file, each entry
// decodes like the active key does, in order, and a bad entry is named by position without its
// value - it is a private key.
func TestLoadReadsRetiringSigningKeys(t *testing.T) {
	first := sha256.Sum256([]byte("retiring generation one"))
	second := sha256.Sum256([]byte("retiring generation two"))
	firstStd := base64.StdEncoding.EncodeToString(first[:])
	secondURL := base64.RawURLEncoding.EncodeToString(second[:])
	wantBoth := func(t *testing.T, cfg *Config) {
		t.Helper()
		if len(cfg.RetiringSigningKeySeeds) != 2 ||
			string(cfg.RetiringSigningKeySeeds[0]) != string(first[:]) ||
			string(cfg.RetiringSigningKeySeeds[1]) != string(second[:]) {
			t.Fatalf("retiring seeds %x, want the two generations in order", cfg.RetiringSigningKeySeeds)
		}
	}

	t.Run("unset is no retiring keys", func(t *testing.T) {
		cfg, err := Load(envOf(minimalEnv()))
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		if len(cfg.RetiringSigningKeySeeds) != 0 {
			t.Fatalf("retiring seeds %d, want none", len(cfg.RetiringSigningKeySeeds))
		}
	})

	t.Run("inline, comma separated", func(t *testing.T) {
		env := minimalEnv()
		env[EnvRetiringSigningKeys] = firstStd + ", " + secondURL
		cfg, err := Load(envOf(env))
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		wantBoth(t, cfg)
	})

	dir := t.TempDir()
	path := filepath.Join(dir, "retiring.keys")
	if err := os.WriteFile(path, []byte(firstStd+"\n"+secondURL+"\n"), 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	t.Run("from a file, one per line", func(t *testing.T) {
		env := minimalEnv()
		env[EnvRetiringSigningKeysFile] = path
		cfg, err := Load(envOf(env))
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		wantBoth(t, cfg)
	})

	t.Run("both sources", func(t *testing.T) {
		env := minimalEnv()
		env[EnvRetiringSigningKeys] = firstStd
		env[EnvRetiringSigningKeysFile] = path
		if _, err := Load(envOf(env)); err == nil {
			t.Error("accepted both an inline list and a file of retiring keys")
		}
	})

	t.Run("empty file", func(t *testing.T) {
		empty := filepath.Join(dir, "empty.keys")
		if err := os.WriteFile(empty, []byte("\n"), 0o600); err != nil {
			t.Fatalf("write: %v", err)
		}
		env := minimalEnv()
		env[EnvRetiringSigningKeysFile] = empty
		if _, err := Load(envOf(env)); err == nil {
			t.Error("read an empty retiring-keys file as no retiring keys")
		}
	})

	t.Run("separators but no key", func(t *testing.T) {
		separators := filepath.Join(dir, "separators.keys")
		if err := os.WriteFile(separators, []byte(",\n"), 0o600); err != nil {
			t.Fatalf("write: %v", err)
		}
		env := minimalEnv()
		env[EnvRetiringSigningKeysFile] = separators
		if _, err := Load(envOf(env)); err == nil {
			t.Error("read a retiring-keys file holding only a separator as no retiring keys")
		}
		env = minimalEnv()
		env[EnvRetiringSigningKeys] = " , ,"
		if _, err := Load(envOf(env)); err == nil {
			t.Error("read an inline list holding only separators as no retiring keys")
		}
	})

	t.Run("malformed entry is named, not echoed", func(t *testing.T) {
		env := minimalEnv()
		expanded := base64.StdEncoding.EncodeToString(make([]byte, 64))
		env[EnvRetiringSigningKeys] = firstStd + "," + expanded
		err := errorFrom(Load(envOf(env)))
		if err == nil {
			t.Fatal("accepted a 64-byte retiring key")
		}
		if !strings.Contains(err.Error(), "entry 2") {
			t.Errorf("error does not name the bad entry: %v", err)
		}
		if strings.Contains(err.Error(), expanded) || strings.Contains(err.Error(), firstStd) {
			t.Errorf("error echoes key material: %v", err)
		}
	})
}

func errorFrom(_ *Config, err error) error { return err }

// --- database configuration (§5, §10.1) --------------------------------------------------

func TestLoadResolvesTheDatabaseConfiguration(t *testing.T) {
	cfg, err := Load(envOf(minimalEnv()))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.DatabaseURL != testDatabaseURL {
		t.Errorf("DatabaseURL %q, want the configured DSN", cfg.DatabaseURL)
	}
	if cfg.DatabaseSchema != "api" {
		t.Errorf("DatabaseSchema %q, want \"api\"", cfg.DatabaseSchema)
	}
}

// The design's central claim depends on cadre-api owning a schema that is *not* the one
// Prisma manages. Accepting "public" here would put every goose-created table in Prisma's
// diff scope, so `prisma migrate dev` would offer to reset the database.
func TestLoadRefusesThePublicSchema(t *testing.T) {
	env := minimalEnv()
	env[EnvDatabaseSchema] = ReservedSchema
	_, err := Load(envOf(env))
	if err == nil {
		t.Fatal("accepted CADRE_API_DB_SCHEMA=public; goose would then create Prisma drift")
	}
	if !strings.Contains(err.Error(), "Prisma") {
		t.Errorf("the error does not explain why public is refused: %v", err)
	}
}

// No default, deliberately: a default would let a deployment satisfy the schema-separation
// argument by luck rather than by configuration.
func TestLoadRequiresAnExplicitSchema(t *testing.T) {
	env := minimalEnv()
	delete(env, EnvDatabaseSchema)
	if _, err := Load(envOf(env)); err == nil {
		t.Fatal("accepted a missing CADRE_API_DB_SCHEMA")
	}
}

// The schema name is interpolated into DDL, because an identifier cannot be a bind parameter.
// That makes this validation the entire injection defence, not a cosmetic check.
func TestLoadRejectsUnsafeSchemaNames(t *testing.T) {
	for _, name := range []string{
		`api; DROP TABLE "User"`,
		`api"`,
		"api-two",            // a dash would need quoting
		"API",                // Postgres folds unquoted identifiers to lower case
		"2api",               // may not start with a digit
		"pg_catalog",         // reserved by Postgres
		"information_schema", // a standard schema Postgres already owns
		"api schema",
		strings.Repeat("a", MaxSchemaNameLength+1),
	} {
		t.Run(name, func(t *testing.T) {
			env := minimalEnv()
			env[EnvDatabaseSchema] = name
			if _, err := Load(envOf(env)); err == nil {
				t.Errorf("accepted schema name %q", name)
			}
		})
	}
}

func TestLoadAcceptsReasonableSchemaNames(t *testing.T) {
	for _, name := range []string{"api", "cadre_api", "api2", "_api"} {
		t.Run(name, func(t *testing.T) {
			env := minimalEnv()
			env[EnvDatabaseSchema] = name
			cfg, err := Load(envOf(env))
			if err != nil {
				t.Fatalf("rejected schema name %q: %v", name, err)
			}
			if cfg.DatabaseSchema != name {
				t.Errorf("DatabaseSchema %q, want %q", cfg.DatabaseSchema, name)
			}
		})
	}
}

func TestLoadRejectsUnusableDatabaseURLs(t *testing.T) {
	for _, tc := range []struct{ name, dsn string }{
		{"no scheme", "cadre:pw@localhost:5432/cadre"},
		{"wrong scheme", "mysql://cadre:pw@localhost:3306/cadre"},
		{"no host", "postgresql:///cadre"},
		{"no database", "postgresql://cadre:pw@localhost:5432"},
		{"no database with slash", "postgresql://cadre:pw@localhost:5432/"},
		// Correctly shaped and still unusable. These pass every coarse check here and fail in
		// the driver, which used to make them a *second* startup failure after this function had
		// already reported the configuration valid -- exactly what the collect-every-problem
		// contract at the top of this package exists to prevent. An operator fixing a fresh .env
		// gets one restart per typo again.
		{"invalid sslmode", "postgresql://cadre:pw@localhost:5432/cadre?sslmode=bogus"},
		{"invalid connect_timeout", "postgresql://cadre:pw@localhost:5432/cadre?connect_timeout=soon"},
		{"invalid target_session_attrs", "postgresql://cadre:pw@localhost:5432/cadre?target_session_attrs=maybe"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := minimalEnv()
			env[EnvDatabaseURL] = tc.dsn
			if _, err := Load(envOf(env)); err == nil {
				t.Errorf("accepted DATABASE_URL %q", tc.dsn)
			}
		})
	}
}

// A DSN the driver rejects must be reported without the driver's own words.
//
// pgx quotes the connection string it could not parse, so wrapping its error would put the
// password in the startup log -- the defect spec 2a shipped. The message here is therefore
// fixed text rather than a redaction of pgx's, because a redaction is a filter that can be
// wrong and this one would be applied to a message the driver is free to reword.
func TestLoadDoesNotRepeatTheDriversParseError(t *testing.T) {
	const password = "sup3rs3cr3t-pgpassword"
	env := minimalEnv()
	env[EnvDatabaseURL] = "postgresql://cadre:" + password + "@localhost:5432/cadre?sslmode=bogus"
	_, err := Load(envOf(env))
	if err == nil {
		t.Fatal("accepted a DSN the driver cannot parse")
	}
	if strings.Contains(err.Error(), password) {
		t.Errorf("the password appears in the configuration error: %v", err)
	}
	if strings.Contains(err.Error(), "sslmode=bogus") {
		t.Errorf("the driver's own text was repeated, which is how the DSN gets into a log: %v", err)
	}
}

// Every other value in this file is echoed into its error message, which is right for a port
// or an audience. The DSN is the exception: a rejected connection string is still a live
// credential, and config problems go to a log. Spec 2a shipped a DSN in a startup log line
// and review caught it; this is the fence.
func TestLoadNeverEchoesTheDatabasePassword(t *testing.T) {
	const password = "sup3rs3cr3t-pgpassword"
	for _, dsn := range []string{
		"mysql://cadre:" + password + "@localhost:3306/cadre",
		"postgresql://cadre:" + password + "@localhost:5432",
		"cadre:" + password + "@localhost/cadre",
		"postgresql://cadre:" + password + "@/cadre",
	} {
		env := minimalEnv()
		env[EnvDatabaseURL] = dsn
		_, err := Load(envOf(env))
		if err == nil {
			t.Fatalf("expected %q to be rejected", dsn)
		}
		if strings.Contains(err.Error(), password) {
			t.Errorf("the password appears in the configuration error:\n%v", err)
		}
		if !strings.Contains(err.Error(), EnvDatabaseURL) {
			t.Errorf("the error does not name the variable at fault:\n%v", err)
		}
	}
}

// --- the account surface ---------------------------------------------------------------------

// The default is the relay's own DEFAULT_REFRESH_TOKEN_TTL. Matching it exactly is what keeps a
// cutover from silently reissuing every token with a different expiry.
func TestTheRefreshTokenTtlDefaultsToTheRelaysOwn(t *testing.T) {
	cfg, err := Load(envOf(minimalEnv()))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.RefreshTokenTTL != 2_592_000*time.Second {
		t.Errorf("refresh ttl %s, want the relay's 30 days", cfg.RefreshTokenTTL)
	}
}

func TestTheRefreshTokenTtlIsReadAndBounded(t *testing.T) {
	env := minimalEnv()
	env[EnvRefreshTokenTTL] = "3600"
	cfg, err := Load(envOf(env))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.RefreshTokenTTL != time.Hour {
		t.Errorf("refresh ttl %s, want 1h", cfg.RefreshTokenTTL)
	}

	// Both ends are refused: a lifetime shorter than a minute logs clients out rather than
	// keeping them signed in, and one longer than a year is a bearer credential that rotation
	// no longer bounds.
	for _, raw := range []string{"0", "-1", "30", "31536001", "an hour", "3.5"} {
		t.Run(raw, func(t *testing.T) {
			env := minimalEnv()
			env[EnvRefreshTokenTTL] = raw
			_, err := Load(envOf(env))
			if err == nil {
				t.Fatalf("Load accepted %s=%q", EnvRefreshTokenTTL, raw)
			}
			if !strings.Contains(err.Error(), EnvRefreshTokenTTL) {
				t.Errorf("the problem does not name the variable: %v", err)
			}
		})
	}
}

// The flag is parsed as strictly as the relay parses its own. A lenient reader that treated a
// typo as false would turn a verifying deployment into a non-verifying one -- which is the
// failure the flag exists to prevent, arriving through the config parser.
func TestEmailVerificationIsParsedStrictly(t *testing.T) {
	cfg, err := Load(envOf(minimalEnv()))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.RequireEmailVerification {
		t.Error("email verification is required by default; the relay's default is false")
	}

	for raw, want := range map[string]bool{"true": true, "TRUE": true, "false": false, "False": false} {
		env := minimalEnv()
		env[EnvRequireEmailVerification] = raw
		// The verifying mode now *sends mail*, which it could not when this test was written, so
		// it carries the two settings that mode requires. That is the relay's rule and not a
		// concession to the test: a deployment that requires verification and has stated neither
		// a transport nor a link origin is one where every registration silently goes nowhere.
		env[EnvEmailTransport] = "console"
		env[EnvWebBaseURL] = "https://cadre.example"
		cfg, err := Load(envOf(env))
		if err != nil {
			t.Fatalf("Load(%q): %v", raw, err)
		}
		if cfg.RequireEmailVerification != want {
			t.Errorf("%q parsed as %v, want %v", raw, cfg.RequireEmailVerification, want)
		}
	}

	for _, raw := range []string{"yes", "1", "0", "on", "ture"} {
		t.Run(raw, func(t *testing.T) {
			env := minimalEnv()
			env[EnvRequireEmailVerification] = raw
			if _, err := Load(envOf(env)); err == nil {
				t.Fatalf("Load accepted %s=%q, so a typo silently disables verification",
					EnvRequireEmailVerification, raw)
			}
		})
	}
}

// The enrolment-proof switch (#995 §2): off by default, and a typo is refused rather than read as
// off, for the reason the email flag above gives.
func TestEnrolmentProofIsOffByDefaultAndParsedStrictly(t *testing.T) {
	cfg, err := Load(envOf(minimalEnv()))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.RequireEnrollProof {
		t.Error("an enrolment proof is required by default; clients before #995 send none")
	}
	for raw, want := range map[string]bool{"true": true, "TRUE": true, "false": false} {
		env := minimalEnv()
		env[EnvRequireEnrollProof] = raw
		cfg, err := Load(envOf(env))
		if err != nil {
			t.Fatalf("Load(%q): %v", raw, err)
		}
		if cfg.RequireEnrollProof != want {
			t.Errorf("%q parsed as %v, want %v", raw, cfg.RequireEnrollProof, want)
		}
		if cfg.RequireKeyProof {
			t.Errorf("%s=%q turned on the device-key switch too; they are separate", EnvRequireEnrollProof, raw)
		}
	}
	for _, raw := range []string{"yes", "1", "on"} {
		env := minimalEnv()
		env[EnvRequireEnrollProof] = raw
		if _, err := Load(envOf(env)); err == nil {
			t.Errorf("Load accepted %s=%q", EnvRequireEnrollProof, raw)
		}
	}
}

// --- the bootstrap admin key -------------------------------------------------------------------

// Shared with the relay, deliberately: one .env configures both, and whichever service holds the
// identity generation is the one that seeds. See internal/accounts/bootstrap.go.
func TestLoadReadsTheBootstrapAdminPublicKey(t *testing.T) {
	env := minimalEnv()
	if cfg, err := Load(envOf(env)); err != nil || cfg.BootstrapAdminPublicKey != "" {
		t.Fatalf("unset must mean no seed; got %q (err %v)", cfg.BootstrapAdminPublicKey, err)
	}

	// The relay's BASE64_ED25519_KEY accepts both the padded standard alphabet and the unpadded
	// URL-safe one, because a keypair printed by one tool is pasted into an env file read by two
	// services. Both spellings must survive here or the two disagree about who the admin is.
	for _, key := range []string{
		"qq6l+wKfKrPRZPAaMh7q4ImTVNsUx1i4YuKSNPB0Uw4=",
		"qq6l-wKfKrPRZPAaMh7q4ImTVNsUx1i4YuKSNPB0Uw4",
	} {
		env[EnvBootstrapAdminPublicKey] = key
		cfg, err := Load(envOf(env))
		if err != nil {
			t.Fatalf("Load with key %q: %v", key, err)
		}
		if cfg.BootstrapAdminPublicKey != key {
			t.Errorf("key %q survived as %q", key, cfg.BootstrapAdminPublicKey)
		}
	}
}

// A wrong key is not a login failure anybody can retry: it is an admin account nobody holds the
// key to, occupying the one slot the seed is allowed to fill. The relay refuses it for that
// reason and so does this.
func TestLoadRejectsABootstrapAdminKeyThatIsNotAnEd25519PublicKey(t *testing.T) {
	for _, bad := range []string{
		"not-a-key",
		"<your-public-key-here>", // the .env.example placeholder, copied through unedited
		base64.StdEncoding.EncodeToString(make32(0x2a)) + "extra",
		base64.StdEncoding.EncodeToString(make([]byte, 16)), // 16 bytes, not 32
	} {
		env := minimalEnv()
		env[EnvBootstrapAdminPublicKey] = bad
		_, err := Load(envOf(env))
		if err == nil {
			t.Fatalf("%q was accepted as a bootstrap admin key", bad)
		}
		if !strings.Contains(err.Error(), EnvBootstrapAdminPublicKey) {
			t.Errorf("the problem for %q does not name the variable: %v", bad, err)
		}
	}
}

// --- mail (§10.1: what made POST /auth/register servable here) ---------------------------------

// The relay's variable names, unprefixed, because the two services mail through the same server
// and a verification link that reaches one log and not the other is the support problem this
// whole slice exists to remove.
func TestLoadDefaultsToTheConsoleTransport(t *testing.T) {
	cfg, err := Load(envOf(minimalEnv()))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.EmailTransport != EmailTransportConsole {
		t.Errorf("transport %q, want %q -- a deployment that configured no mail must still start",
			cfg.EmailTransport, EmailTransportConsole)
	}
	if cfg.EmailFrom != DefaultEmailFrom {
		t.Errorf("from %q, want %q", cfg.EmailFrom, DefaultEmailFrom)
	}
}

func TestLoadRejectsATransportThatIsNeitherConsoleNorSMTP(t *testing.T) {
	env := minimalEnv()
	env[EnvEmailTransport] = "sendgrid"
	_, err := Load(envOf(env))
	if err == nil || !strings.Contains(err.Error(), EnvEmailTransport) {
		t.Fatalf("error is %v, want one naming %s", err, EnvEmailTransport)
	}
}

// The relay's rule, and the reason it exists: verification mail is only sent in this mode, and
// this is the mode where defaulting to `console` means every user waits forever for an email that
// went to a log file. Stating `console` is allowed -- it is a supported development posture -- but
// it has to be stated.
func TestLoadRequiresTheTransportToBeStatedWhenVerificationIsRequired(t *testing.T) {
	env := minimalEnv()
	env[EnvRequireEmailVerification] = "true"
	env[EnvWebBaseURL] = "https://cadre.example"
	_, err := Load(envOf(env))
	if err == nil || !strings.Contains(err.Error(), EnvEmailTransport) {
		t.Fatalf("error is %v, want one naming %s", err, EnvEmailTransport)
	}

	env[EnvEmailTransport] = "console"
	cfg, err := Load(envOf(env))
	if err != nil {
		t.Fatalf("an explicit console transport was refused: %v", err)
	}
	if !cfg.RequireEmailVerification || cfg.EmailTransport != EmailTransportConsole {
		t.Errorf("got verify=%v transport=%q", cfg.RequireEmailVerification, cfg.EmailTransport)
	}
}

// The link's origin. Required only in the verifying mode, unlike the relay, which requires it
// always: it is the one thing here that reads it, and a service that refused to boot without it
// would take the JWKS down over a route it does not serve.
func TestLoadRequiresAUsableWebBaseURLWhenVerificationIsRequired(t *testing.T) {
	base := minimalEnv()
	base[EnvRequireEmailVerification] = "true"
	base[EnvEmailTransport] = "console"

	if _, err := Load(envOf(base)); err == nil || !strings.Contains(err.Error(), EnvWebBaseURL) {
		t.Fatalf("an unset %s was accepted in a verifying deployment: %v", EnvWebBaseURL, err)
	}
	for _, bad := range []string{
		"cadre.example",                // no scheme, so the link is relative to nothing
		"ftp://cadre.example",          // not a browser URL
		"https://",                     // no host
		"https://cadre.example?next=/", // a query string the token would be appended after
		"https://cadre.example#frag",   // likewise
	} {
		env := minimalEnv()
		for k, v := range base {
			env[k] = v
		}
		env[EnvWebBaseURL] = bad
		if _, err := Load(envOf(env)); err == nil {
			t.Errorf("%s=%q was accepted", EnvWebBaseURL, bad)
		}
	}

	env := minimalEnv()
	for k, v := range base {
		env[k] = v
	}
	// Trailing slashes are trimmed, matching the relay: the route appends "/verify?token=",
	// and a doubled slash in a link somebody pastes is a link that 404s.
	env[EnvWebBaseURL] = "https://cadre.example//"
	cfg, err := Load(envOf(env))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.WebBaseURL != "https://cadre.example" {
		t.Errorf("web base url %q, want the trailing slashes trimmed", cfg.WebBaseURL)
	}
}

// An SMTP transport with nothing to send through is the misconfiguration the relay's config.ts
// preamble is written about, so it is refused with every problem named at once.
func TestLoadRequiresTheSMTPSettingsWhenTheTransportIsSMTP(t *testing.T) {
	env := minimalEnv()
	env[EnvEmailTransport] = "smtp"
	_, err := Load(envOf(env))
	if err == nil {
		t.Fatal("EMAIL_TRANSPORT=smtp with no server and no sender was accepted")
	}
	for _, name := range []string{EnvSMTPURL, EnvEmailFrom} {
		if !strings.Contains(err.Error(), name) {
			t.Errorf("the problems do not name %s: %v", name, err)
		}
	}

	for _, bad := range map[string][2]string{
		"not a URL":            {"relay.example:25", "a@b.co"},
		"scheme only, no host": {"smtp:mail", "a@b.co"},
		"the wrong scheme":     {"https://mail.example", "a@b.co"},
		"a from with no @":     {"smtp://mail.example:587", "cadre relay"},
	} {
		env := minimalEnv()
		env[EnvEmailTransport] = "smtp"
		env[EnvSMTPURL] = bad[0]
		env[EnvEmailFrom] = bad[1]
		if _, err := Load(envOf(env)); err == nil {
			t.Errorf("SMTP_URL=%q EMAIL_FROM=%q was accepted", bad[0], bad[1])
		}
	}

	env = minimalEnv()
	env[EnvEmailTransport] = "smtp"
	env[EnvSMTPURL] = "smtps://user:pw@mail.example:465"
	env[EnvEmailFrom] = "CADRE <cadre@relay.example>"
	cfg, err := Load(envOf(env))
	if err != nil {
		t.Fatalf("a complete SMTP configuration was refused: %v", err)
	}
	if cfg.EmailTransport != EmailTransportSMTP || cfg.SMTPURL != env[EnvSMTPURL] || cfg.EmailFrom != env[EnvEmailFrom] {
		t.Errorf("got %q / %q / %q", cfg.EmailTransport, cfg.SMTPURL, cfg.EmailFrom)
	}
}

// The DSN rule applied to the other value here that carries a password.
func TestLoadNeverEchoesTheSMTPPassword(t *testing.T) {
	env := minimalEnv()
	env[EnvEmailTransport] = "smtp"
	env[EnvSMTPURL] = "smtp://user:hunter2@" // a host is missing, so this is refused
	env[EnvEmailFrom] = "a@b.co"
	_, err := Load(envOf(env))
	if err == nil {
		t.Fatal("an SMTP_URL with no host was accepted")
	}
	if strings.Contains(err.Error(), "hunter2") {
		t.Errorf("the SMTP password is in a message that goes to a log: %v", err)
	}
}

// --- the rate limiter (§ the relay's @fastify/rate-limit registration) -------------------

// A deployment that configures nothing gets the relay's policy, not an unlimited service. This
// is the whole point of the defaults: the protection has to survive the TypeScript relay's
// deletion without anybody having to know it existed.
func TestLoadDefaultsTheRateLimitToTheRelaysPolicy(t *testing.T) {
	cfg, err := Load(envOf(minimalEnv()))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.RateLimit.Max != ratelimit.DefaultMax || cfg.RateLimit.Window != ratelimit.DefaultWindow {
		t.Errorf("global bucket %d/%s, want the relay's 100/1m", cfg.RateLimit.Max, cfg.RateLimit.Window)
	}
	if cfg.CredentialRateLimit.Max != ratelimit.DefaultCredentialMax ||
		cfg.CredentialRateLimit.Window != ratelimit.DefaultWindow {
		t.Errorf("credential bucket %d/%s, want %d/1m",
			cfg.CredentialRateLimit.Max, cfg.CredentialRateLimit.Window, ratelimit.DefaultCredentialMax)
	}
	// The security decision: off unless a deployment says otherwise. See ratelimit.Trust.
	if cfg.TrustProxy != ratelimit.TrustNoProxy {
		t.Errorf("TrustProxy=%d by default, want TrustNoProxy: with it on and no proxy in "+
			"front, a caller names its own rate-limit bucket", cfg.TrustProxy)
	}
}

func TestLoadReadsTheRateLimitPolicy(t *testing.T) {
	env := minimalEnv()
	env[EnvRateLimitMax] = "250"
	env[EnvRateLimitWindow] = "30s"
	env[EnvCredentialRateLimitMax] = "4"
	env[EnvCredentialRateLimitWindow] = "5m"
	cfg, err := Load(envOf(env))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.RateLimit.Max != 250 || cfg.RateLimit.Window != 30*time.Second {
		t.Errorf("global bucket %d/%s, want 250/30s", cfg.RateLimit.Max, cfg.RateLimit.Window)
	}
	if cfg.CredentialRateLimit.Max != 4 || cfg.CredentialRateLimit.Window != 5*time.Minute {
		t.Errorf("credential bucket %d/%s, want 4/5m",
			cfg.CredentialRateLimit.Max, cfg.CredentialRateLimit.Window)
	}
}

// Zero has no spelling here on purpose: a rate limiter is a security control, and "turn it off"
// must be an argument somebody makes rather than a digit somebody types.
func TestLoadRefusesAnUnusableRateLimit(t *testing.T) {
	for name, pair := range map[string][2]string{
		"a zero global max":       {EnvRateLimitMax, "0"},
		"a negative global max":   {EnvRateLimitMax, "-1"},
		"a non-numeric max":       {EnvRateLimitMax, "lots"},
		"a zero window":           {EnvRateLimitWindow, "0s"},
		"a non-duration window":   {EnvRateLimitWindow, "1 minute"},
		"a zero credential max":   {EnvCredentialRateLimitMax, "0"},
		"a bad credential window": {EnvCredentialRateLimitWindow, "soon"},
	} {
		t.Run(name, func(t *testing.T) {
			env := minimalEnv()
			env[pair[0]] = pair[1]
			if _, err := Load(envOf(env)); err == nil {
				t.Errorf("%s=%q was accepted", pair[0], pair[1])
			}
		})
	}
}

// The variable is unprefixed and shared with the TypeScript relay, because the fact it states --
// "is there a proxy in front of this origin" -- is one fact about the deployment. Its grammar is
// therefore the relay's, minus the address-list form this service does not implement.
func TestLoadParsesTrustProxy(t *testing.T) {
	for raw, want := range map[string]ratelimit.Trust{
		"false": ratelimit.TrustNoProxy,
		"true":  ratelimit.TrustEveryProxy,
		"TRUE":  ratelimit.TrustEveryProxy,
		"1":     ratelimit.Trust(1),
		"2":     ratelimit.Trust(2),
	} {
		env := minimalEnv()
		env[EnvTrustProxy] = raw
		cfg, err := Load(envOf(env))
		if err != nil {
			t.Fatalf("TRUST_PROXY=%q: %v", raw, err)
		}
		if cfg.TrustProxy != want {
			t.Errorf("TRUST_PROXY=%q parsed to %d, want %d", raw, cfg.TrustProxy, want)
		}
	}
}

func TestLoadRefusesAnUnusableTrustProxy(t *testing.T) {
	for name, raw := range map[string]string{
		// 0 already has a spelling, and two spellings of the default means one of them looks
		// configured. The relay refuses it for the same reason.
		"zero hops":            "0",
		"more hops than exist": "11",
		"negative":             "-1",
		// The relay hands a list to proxy-addr; nothing here implements that grammar, so it is
		// refused loudly rather than silently read as "trust nothing".
		"an address list": "10.0.0.0/8",
		"a name":          "loopback",
		"nonsense":        "yes",
	} {
		t.Run(name, func(t *testing.T) {
			env := minimalEnv()
			env[EnvTrustProxy] = raw
			if _, err := Load(envOf(env)); err == nil {
				t.Errorf("TRUST_PROXY=%q was accepted", raw)
			}
		})
	}
}

// --- object storage, read here so `PUT /workspaces/{id}/archive-settings` can answer ---------------

// TestArchiveIsUnconfiguredByDefault pins the 409 path: a workspace with archiving on and no
// storage behind it accepts sessions it cannot store, so enabling it is refused rather than
// accepted-and-broken.
func TestArchiveIsUnconfiguredByDefault(t *testing.T) {
	cfg, err := Load(envOf(minimalEnv()))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.ArchiveConfigured {
		t.Error("a deployment with no S3 variables reports archive storage configured")
	}
}

// TestArchiveIsConfiguredFromTheSameVariablesTheRelayReads is item 3's whole design: object storage
// is *deployment configuration*, not state, so both binaries read it and nothing has to be
// exchanged at runtime. The variable names are the relay's, unprefixed, on purpose -- two names for
// one bucket is how the two binaries come to disagree about whether one exists.
func TestArchiveIsConfiguredFromTheSameVariablesTheRelayReads(t *testing.T) {
	env := minimalEnv()
	env[EnvS3AccessKey] = "key"
	env[EnvS3Secret] = "s3-test-secret-0123456789"
	env[EnvS3Bucket] = "cadre-archives"

	cfg, err := Load(envOf(env))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if !cfg.ArchiveConfigured {
		t.Error("all three S3 variables are set and the archive still reads as unconfigured")
	}
}

// TestPartlyConfiguredArchiveStorageIsRefused copies the relay's rule rather than re-deriving it:
// `config.ts` learned the hard way that skipping storage whenever any part is missing turns a
// one-line typo into archiving being silently off, and an archive that never grows looks exactly
// like an idle session.
//
// Refusing here rather than reporting `false` matters for a second reason on this side: the relay
// would fail to start on the same environment, so a `cadre-api` that came up regardless would
// answer 200 to a request to enable archiving in a deployment whose relay is down.
func TestPartlyConfiguredArchiveStorageIsRefused(t *testing.T) {
	env := minimalEnv()
	env[EnvS3AccessKey] = "key"
	env[EnvS3Bucket] = "cadre-archives"

	_, err := Load(envOf(env))
	if err == nil {
		t.Fatal("archive storage missing its secret was accepted")
	}
	if !strings.Contains(err.Error(), EnvS3Secret) {
		t.Errorf("the error does not name the missing variable: %v", err)
	}
}

// --- the org-event carrier -------------------------------------------------------------------------

// TestTheOrgBusIsUnconfiguredByDefault: Redis is optional in development and the process must still
// start. What must not happen is silence, and that is `/health`'s job -- see internal/server's
// checks.orgbus.
func TestTheOrgBusIsUnconfiguredByDefault(t *testing.T) {
	cfg, err := Load(envOf(minimalEnv()))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.RedisURL != "" {
		t.Errorf("redis url %q, want empty", cfg.RedisURL)
	}
}

// TestTheOrgBusReadsTheRelaysRedisVariables pins the shared names. One Redis, one prefix, one
// variable pair: the two binaries have to meet on the same channel, and separate names for each
// binary is precisely how a deployment ends up with a publisher nobody is subscribed to.
func TestTheOrgBusReadsTheRelaysRedisVariables(t *testing.T) {
	env := minimalEnv()
	env[EnvRedisURL] = "redis://127.0.0.1:6379/2"
	env[EnvRedisPrefix] = "cadre:go-relay:"

	cfg, err := Load(envOf(env))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.RedisURL != "redis://127.0.0.1:6379/2" {
		t.Errorf("redis url %q", cfg.RedisURL)
	}
	if cfg.RedisPrefix != "cadre:go-relay:" {
		t.Errorf("redis prefix %q", cfg.RedisPrefix)
	}
}

// TestAnUnusableRedisURLIsRefusedAtLoad, rather than at the first publish. The failure a bad DSN
// produces at runtime is an org decision that reaches nobody, which is the exact silence this whole
// change is about.
func TestAnUnusableRedisURLIsRefusedAtLoad(t *testing.T) {
	env := minimalEnv()
	env[EnvRedisURL] = "postgres://not-a-redis"

	_, err := Load(envOf(env))
	if err == nil {
		t.Fatal("a non-redis DSN was accepted")
	}
	if !strings.Contains(err.Error(), EnvRedisURL) {
		t.Errorf("the error does not name the variable: %v", err)
	}
}

// TestTheRedisURLIsNeverQuotedIntoAnError: a Redis DSN carries a password, and internal/db has a
// whole redaction layer because an error message ends up in a log, a ticket and a screenshot.
func TestTheRedisURLIsNeverQuotedIntoAnError(t *testing.T) {
	const secret = "redis://user:sup3rs3cr3t@127.0.0.1:6379"
	env := minimalEnv()
	env[EnvRedisURL] = "not-a-url-at-all://" + secret

	_, err := Load(envOf(env))
	if err == nil {
		t.Fatal("a malformed DSN was accepted")
	}
	if strings.Contains(err.Error(), "sup3rs3cr3t") {
		t.Errorf("the error quotes the DSN's password: %v", err)
	}
}

// The configured key is never what signs a challenge; the key bound to this deployment is.
//
// Asserted at the config boundary because that is where the raw value stops existing: once
// Load returns bytes, a wire-up has nothing else to reach for. An earlier version put the
// binding in cmd/cadre-api and tested the helper directly, which left the actual wiring free
// to go back to the raw key with every test still green.
func TestTheAltchaKeyLeavesConfigBoundToTheIssuer(t *testing.T) {
	const configured = "one-key-copied-into-two-deployments!!"

	load := func(t *testing.T, issuer string) []byte {
		t.Helper()
		env := minimalEnv()
		env[EnvAltchaHMACKey] = configured
		env[EnvIssuer] = issuer
		cfg, err := Load(envOf(env))
		if err != nil {
			t.Fatalf("Load: %v", err)
		}
		return cfg.AltchaHMACKey
	}

	production := load(t, "cadre-api")
	staging := load(t, "cadre-api-staging")

	if bytes.Equal(production, []byte(configured)) {
		t.Error("the configured key reached Config unbound")
	}
	if bytes.Equal(production, staging) {
		t.Error("two issuers produced the same key; one solved proof would be spendable in both")
	}
	if want := altcha.DeriveKey([]byte(configured), "cadre-api"); !bytes.Equal(production, want) {
		t.Error("Config does not agree with altcha.DeriveKey")
	}
}

// Unset is the dangerous case: derived, it would become a well-formed key computed from a
// public string, so the gate would come up forgeable while looking configured.
func TestAnUnsetAltchaKeyStaysUnset(t *testing.T) {
	// minimalEnv sets no altcha key, which is the deployment shape this is about.
	cfg, err := Load(envOf(minimalEnv()))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if cfg.AltchaHMACKey != nil {
		t.Fatalf("derived %d bytes with no key configured; the gate must stay off", len(cfg.AltchaHMACKey))
	}
}

// #748: the example file's secrets, and weak ones, stop cadre-api at boot. Each case is one
// variable changed from a minimal environment that otherwise loads, so a refusal can only be
// that variable's; and no message may quote the value it refuses.
func TestLoadRefusesPlaceholderAndWeakSecrets(t *testing.T) {
	const strong = "3f9c2a7be41d0856c3b9e27f10a4d6c85b2e9f7a1c3d0e4b6a8f2c5d7e9b1a30"
	cases := []struct {
		name   string
		set    map[string]string
		leak   string
		refuse string
	}{
		{"example postgres password", map[string]string{EnvDatabaseURL: "postgresql://cadre:change-me@postgres:5432/cadre"}, "change-me", EnvDatabaseURL},
		{"short postgres password", map[string]string{EnvDatabaseURL: "postgresql://cadre:hunter2@postgres:5432/cadre"}, "hunter2", EnvDatabaseURL},
		{"example s3 secret", map[string]string{EnvS3AccessKey: "cadre-access", EnvS3Secret: "cadre-dev-secret-please-change", EnvS3Bucket: "cadre-archives"}, "please-change", EnvS3Secret},
		{"placeholder altcha key", map[string]string{EnvAltchaHMACKey: "CHANGE_ME_openssl_rand_hex_32_padding"}, "CHANGE_ME", EnvAltchaHMACKey},
		{"weak redis password", map[string]string{EnvRedisURL: "redis://:redis@redis:6379"}, ":redis@", EnvRedisURL},
		{"example smtp password", map[string]string{EnvEmailTransport: "smtp", EnvSMTPURL: "smtp://user:password@mail.example.com:587", EnvEmailFrom: "a@b.example"}, "user:password", EnvSMTPURL},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := minimalEnv()
			for k, v := range tc.set {
				env[k] = v
			}
			_, err := Load(envOf(env))
			if err == nil {
				t.Fatalf("Load accepted %v", tc.set)
			}
			if !strings.Contains(err.Error(), tc.refuse) {
				t.Errorf("the refusal does not name %s: %v", tc.refuse, err)
			}
			if strings.Contains(strings.ToLower(err.Error()), strings.ToLower(tc.leak)) {
				t.Errorf("the refusal quotes the secret: %v", err)
			}
		})
	}

	// And the same variables with real values load.
	env := minimalEnv()
	env[EnvDatabaseURL] = "postgresql://cadre:" + strong + "@postgres:5432/cadre"
	env[EnvRedisURL] = "redis://:" + strong + "@redis:6379"
	env[EnvS3AccessKey], env[EnvS3Secret], env[EnvS3Bucket] = "cadre-access", strong, "cadre-archives"
	env[EnvAltchaHMACKey] = strong
	if _, err := Load(envOf(env)); err != nil {
		t.Fatalf("Load refused generated secrets: %v", err)
	}
}
