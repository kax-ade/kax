package relay

import (
	"encoding/json"
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/tokens"
)

// Configuration for `cmd/cadre-relay`, resolved from the environment once at startup.
//
// The posture is internal/config's, for the reason stated there: a value the service cannot
// invent is required, a value that is set at all must be valid, and **every** problem is
// collected before failing, because reporting only the first turns fixing a fresh .env into one
// restart per typo. The variable names are shared with `cadre-api` and the TypeScript relay
// wherever the value is the same value, so one .env configures all three -- a second spelling
// for the issuer would be two services that disagree about it while both looking configured.

const (
	EnvAddr            = "CADRE_RELAY_ADDR"
	EnvIssuer          = "CADRE_API_ISSUER"
	EnvUserAudience    = "RELAY_TOKEN_AUDIENCE"
	EnvMachineAudience = "RELAY_UPLINK_AUDIENCE"
	// EnvJWKSFile points at a JWKS document on disk.
	//
	// A file, not the `CADRE_API_JWKS_URL` the TypeScript relay fetches. That is a real gap and
	// it is named rather than hidden: a fetched key set needs a timeout, a cooldown, a cache
	// and a bound on all three (see `packages/relay/src/auth.ts`'s `createJwksResolver`, and
	// the stalled-body failure mode it had to work around), and none of that is this slice. A
	// file is what a deployment can mount beside the binary today, and it is what
	// `auth.NewKeySet` already consumes: the same document `cadre-api` publishes.
	EnvJWKSFile = "CADRE_API_JWKS_FILE"
	// EnvDatabaseURL is the read-only Postgres the lattice reads. Mutually exclusive with
	// EnvFixture.
	EnvDatabaseURL = "DATABASE_URL"
	// EnvFixture points at a JSON authorization fixture and is for tests only. See
	// FixtureStore.
	EnvFixture = "CADRE_RELAY_FIXTURE"

	DefaultAddr            = "127.0.0.1:8790"
	DefaultUserAudience    = "cadre-relay"
	DefaultMachineAudience = "cadre-relay-uplink"
)

// ServiceConfig is a validated configuration.
type ServiceConfig struct {
	Addr            string
	Issuer          string
	UserAudience    string
	MachineAudience string
	// JWKS is the key set to verify against: `tokens.JWKS`, which is the type
	// `auth.NewKeySet` consumes and the exact document `cadre-api` publishes.
	//
	// Reusing the issuer package's type in a binary that must never hold a signing key looked
	// wrong and is not: `tokens.JWK` has no field for the private scalar at all -- "a struct
	// that cannot represent a private key cannot accidentally serve one" -- and internal/auth
	// already imports the package, so a parallel declaration here would buy nothing but a
	// second shape to keep in step.
	JWKS tokens.JWKS
	// DatabaseURL is empty when FixturePath is set, and carries a password when it is not:
	// never logged, never quoted into an error.
	DatabaseURL string
	FixturePath string
}

// ConfigError is an invalid configuration, carrying every problem found rather than the first.
type ConfigError struct {
	Problems []string
}

func (e *ConfigError) Error() string {
	lines := make([]string, 0, len(e.Problems)+1)
	lines = append(lines, fmt.Sprintf("cadre-relay configuration is invalid (%d problems):", len(e.Problems)))
	for _, problem := range e.Problems {
		lines = append(lines, "  - "+problem)
	}
	return strings.Join(lines, "\n")
}

// LoadConfig resolves and validates the configuration.
func LoadConfig(env func(string) string) (*ServiceConfig, error) {
	var problems []string
	fail := func(format string, args ...any) {
		problems = append(problems, fmt.Sprintf(format, args...))
	}
	read := func(name string) string { return strings.TrimSpace(env(name)) }

	addr := read(EnvAddr)
	if addr == "" {
		addr = DefaultAddr
	} else if err := validateAddr(addr); err != nil {
		fail("%s=%q is not a host:port listen address (%v)", EnvAddr, addr, err)
	}

	issuer := read(EnvIssuer)
	if issuer == "" {
		fail(`%s is required: it is the "iss" this relay pins, and `+
			`cadre-api reads the same variable name`, EnvIssuer)
	}

	userAudience := read(EnvUserAudience)
	if userAudience == "" {
		userAudience = DefaultUserAudience
	}
	machineAudience := read(EnvMachineAudience)
	if machineAudience == "" {
		machineAudience = DefaultMachineAudience
	}
	if userAudience == machineAudience {
		fail("%s=%q must differ from %s; machine tokens carry a separate audience so that "+
			"a user-facing check rejects an uplink credential by default",
			EnvMachineAudience, machineAudience, EnvUserAudience)
	}

	var jwks tokens.JWKS
	jwksPath := read(EnvJWKSFile)
	switch {
	case jwksPath == "":
		fail("%s is required: it names the JWKS document cadre-api publishes, and without it "+
			"no token could ever verify", EnvJWKSFile)
	default:
		contents, err := os.ReadFile(jwksPath)
		if err != nil {
			fail("%s=%q cannot be read: %v", EnvJWKSFile, jwksPath, err)
			break
		}
		if err := json.Unmarshal(contents, &jwks); err != nil {
			fail("%s=%q is not a JWKS document: %v", EnvJWKSFile, jwksPath, err)
		}
	}

	databaseURL := read(EnvDatabaseURL)
	fixturePath := read(EnvFixture)
	switch {
	case databaseURL == "" && fixturePath == "":
		fail("a store is required: set %s to the Postgres this relay reads (read-only), or %s "+
			"to a JSON authorization fixture for a test relay", EnvDatabaseURL, EnvFixture)
	case databaseURL != "" && fixturePath != "":
		// Preferring one silently is how a test fixture ends up serving production traffic, or
		// a production DSN ends up ignored while everything looks configured.
		fail("%s and %s are both set; set exactly one so there is no question which store is live",
			EnvDatabaseURL, EnvFixture)
	}

	if len(problems) > 0 {
		return nil, &ConfigError{Problems: problems}
	}
	return &ServiceConfig{
		Addr: addr, Issuer: issuer,
		UserAudience: userAudience, MachineAudience: machineAudience,
		JWKS: jwks, DatabaseURL: databaseURL, FixturePath: fixturePath,
	}, nil
}

// OSEnv reads the process environment. The indirection is the test seam: a config test must
// not depend on, or mutate, the environment of the process running it.
func OSEnv(name string) string { return os.Getenv(name) }

// validateAddr checks the shape net.Listen will be handed, so a typo fails at startup with a
// message naming the variable rather than as a bind error further down.
//
// Port 0 is allowed here and refused by internal/config, and the difference is deliberate: a
// test harness starting a relay needs an arbitrary free port, and this binary is started by one
// (see the conformance suite). A deployment that sets 0 gets a relay on a port nothing is
// configured to reach, which the startup log line names.
func validateAddr(addr string) error {
	_, port, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	number, err := strconv.Atoi(port)
	if err != nil {
		return fmt.Errorf("port %q is not a number", port)
	}
	if number < 0 || number > 65535 {
		return fmt.Errorf("port %d is out of range", number)
	}
	return nil
}
