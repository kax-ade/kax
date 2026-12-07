// Package config resolves `cadre-api`'s configuration from the environment once, at
// startup, and refuses to start on an invalid one.
//
// The posture is copied from packages/relay/src/config.ts, and so is the reason. The relay
// used to read the environment inline with a plausible default behind every read, which is
// what made misconfiguration invisible: a deployed relay mailed verification links to
// localhost and printed verification mail into container logs, and both deployments looked
// healthy. So: a value this service cannot invent is required, a value that is set at all
// must be valid even when the feature it belongs to is unused, and **every** problem is
// collected before failing. Reporting only the first turns fixing a fresh .env into one
// container restart per typo.
//
// One value is required with no default at all, and it is the signing key. An
// ephemeral-key-on-boot fallback is the obvious developer convenience and is deliberately
// absent: two replicas would each sign with their own key while publishing only their own
// JWKS, so tokens would verify or not depending on which pod answered the key fetch - a
// fraction of logins failing for no visible reason, which is a worse outcome than a service
// that will not start.
package config

import (
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"

	"github.com/AlayaGear/gear-cadre/services/api/internal/altcha"
	"github.com/AlayaGear/gear-cadre/services/api/internal/clerk"
	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
	"github.com/AlayaGear/gear-cadre/services/api/internal/schema"
	"github.com/AlayaGear/gear-cadre/services/api/internal/secrets"
)

// Defaults. The audience names and their env var names are the relay's
// (DEFAULT_TOKEN_AUDIENCE / DEFAULT_UPLINK_AUDIENCE, RELAY_TOKEN_AUDIENCE /
// RELAY_UPLINK_AUDIENCE in config.ts), reused verbatim so that one .env configures the
// issuer and the verifier consistently. A separate spelling here would be a pair of
// services that disagree about the audience while both looking correctly configured.
const (
	DefaultUserAudience    = "cadre-relay"
	DefaultMachineAudience = "cadre-relay-uplink"

	// Loopback, not 0.0.0.0. A service holding a signing key should not become reachable
	// from the network because someone forgot to set a variable; a container publishes it
	// by setting CADRE_API_ADDR explicitly.
	DefaultAddr = "127.0.0.1:8788"

	// §4.3 drops the access-token TTL from the relay's 3600s to ~300s as defence in depth,
	// absorbed by refresh rotation. That is the default here rather than a value to
	// remember to set, since the whole point is that a stolen bearer token stays useful for
	// five minutes instead of an hour.
	DefaultAccessTokenTTL = 300 * time.Second

	// A day. Not a real policy - the policy is the 300s default - but an upper bound with a
	// reason: `aze` revocation only takes effect when tokens expire, so a TTL measured in
	// weeks would make the epoch floor decorative for as long as the longest live token.
	MaxAccessTokenTTL = 24 * time.Hour

	// DefaultRefreshTokenTTL is 30 days, which is `DEFAULT_REFRESH_TOKEN_TTL` in the relay's
	// config.ts. Matched exactly so a deployment that configures neither service gets one
	// lifetime rather than two, and so the cutover does not silently reissue every token with a
	// different expiry.
	DefaultRefreshTokenTTL = 2_592_000 * time.Second
	// MinRefreshTokenTTL and MaxRefreshTokenTTL bound the configured value. The relay bounds
	// neither; these exist because a refresh token is a long-lived bearer credential and both
	// ends of the range are a way to get one wrong that nothing else would catch.
	MinRefreshTokenTTL = time.Minute
	MaxRefreshTokenTTL = 365 * 24 * time.Hour
)

// Env var names, in one place so the error messages and the docs cannot drift from the reads.
const (
	EnvAddr            = "CADRE_API_ADDR"
	EnvIssuer          = "CADRE_API_ISSUER"
	EnvUserAudience    = "RELAY_TOKEN_AUDIENCE"
	EnvMachineAudience = "RELAY_UPLINK_AUDIENCE"
	EnvAccessTokenTTL  = "CADRE_API_ACCESS_TOKEN_TTL"
	EnvSigningKey      = "CADRE_API_SIGNING_KEY"
	EnvSigningKeyFile  = "CADRE_API_SIGNING_KEY_FILE"
	EnvDatabaseURL     = "DATABASE_URL"
	EnvDatabaseSchema  = "CADRE_API_DB_SCHEMA"

	// EnvRetiringSigningKeys holds the keys being rotated out: published in the JWKS beside
	// the active key, never used to sign. Optional. See RetiringSigningKeySeeds.
	EnvRetiringSigningKeys     = "CADRE_API_RETIRING_SIGNING_KEYS"
	EnvRetiringSigningKeysFile = "CADRE_API_RETIRING_SIGNING_KEYS_FILE"

	// EnvRefreshTokenTTL is the refresh-token lifetime in seconds. Prefixed, unlike the relay's
	// bare `REFRESH_TOKEN_TTL`, so the two services can hold different values while both are
	// serving during a cutover.
	EnvRefreshTokenTTL = "CADRE_API_REFRESH_TOKEN_TTL"
	// EnvRequireEmailVerification mirrors the relay's REQUIRE_EMAIL_VERIFICATION. See the field.
	EnvRequireEmailVerification = "CADRE_API_REQUIRE_EMAIL_VERIFICATION"
	// EnvRequireKeyProof turns on #871's mandatory proof of possession for device keys. See the
	// field.
	EnvRequireKeyProof = "CADRE_API_REQUIRE_KEY_PROOF"
	// EnvRequireEnrollProof turns on #995 §2's mandatory proof of possession for machine keys at
	// enrolment. A sibling of EnvRequireKeyProof, not the same switch. See the field.
	EnvRequireEnrollProof = "CADRE_API_REQUIRE_ENROLL_PROOF"
	// EnvAllowPublicWorkspaces opts this deployment into public workspaces and join requests
	// (#999 §1). Off by default so deployments do not expose a workspace directory unexpectedly.
	EnvAllowPublicWorkspaces = "CADRE_API_ALLOW_PUBLIC_WORKSPACES"

	// EnvAltchaHMACKey is the secret the proof-of-work challenges on POST /auth/register are
	// signed with. Unprefixed, like WEB_BASE_URL and DATABASE_URL, because it names a
	// deployment-wide fact rather than a setting of this one binary.
	EnvAltchaHMACKey = "ALTCHA_HMAC_KEY"

	// EnvBootstrapAdminPublicKey is the relay's own variable name, **unprefixed on purpose**
	// where everything else here is prefixed. See the field for why.
	EnvBootstrapAdminPublicKey = "CADRE_BOOTSTRAP_ADMIN_PUBKEY"

	// The mail settings, also the relay's names and also unprefixed, for the same reason: both
	// services send verification mail through one server, from one address, and a deployment
	// that had to configure them twice would eventually configure them differently -- which
	// shows up as verification links that work from one service and not the other.
	EnvEmailTransport = "EMAIL_TRANSPORT"
	EnvSMTPURL        = "SMTP_URL"
	EnvEmailFrom      = "EMAIL_FROM"
	// EnvWebBaseURL is the origin a verification link points at. The relay reads the same name.
	EnvWebBaseURL = "WEB_BASE_URL"

	// EnvDeployment says who can reach this deployment's registration route: "private" (the
	// default -- a team or a LAN) or "public" (strangers). See DeploymentPublic.
	EnvDeployment = "CADRE_API_DEPLOYMENT"

	// The rate limiter (internal/ratelimit). Prefixed, unlike TRUST_PROXY below, because the
	// *policy* is per service: during a cutover the two are serving different route sets, and a
	// limit that fits one need not fit the other. The relay has no equivalent variables at all --
	// its 100/minute is hard-coded at the plugin registration -- so there is no shared spelling to
	// match, only a shared default.
	EnvRateLimitMax    = "CADRE_API_RATE_LIMIT_MAX"
	EnvRateLimitWindow = "CADRE_API_RATE_LIMIT_WINDOW"
	// The tighter bucket in front of the credential routes. See ratelimit.DefaultCredentialMax
	// for why it exists and how the number was chosen.
	EnvCredentialRateLimitMax    = "CADRE_API_AUTH_RATE_LIMIT_MAX"
	EnvCredentialRateLimitWindow = "CADRE_API_AUTH_RATE_LIMIT_WINDOW"

	// EnvMaxMachinesPerAccount is the soft quota on machines one account may own (#747). A
	// positive integer; unset takes server.DefaultMaxMachinesPerAccount's value.
	EnvMaxMachinesPerAccount = "CADRE_API_MAX_MACHINES_PER_ACCOUNT"

	// EnvTrustProxy is the relay's own `TRUST_PROXY`, **unprefixed on purpose** where the two
	// policy knobs above are prefixed.
	//
	// It states one fact about the deployment -- whether a proxy sits in front of this origin --
	// and there is one answer, because §3.2 puts both services behind one Caddy. Two variables
	// would let a deployment say "yes" to one service and "no" to the other, which is not a
	// configuration anybody means: it produces one service keying its limiter on the real client
	// and the other keying every request in the deployment on Caddy's container address.
	// deploy/docker-compose.yml already sets it, so the Go services inherit the answer the
	// TypeScript relay was given rather than needing a new line.
	EnvTrustProxy = "TRUST_PROXY"

	// The object store, **unprefixed and shared with the relay** for EnvTrustProxy's reason: there
	// is one bucket, and two names for it is how the two binaries come to disagree about whether
	// one exists. `cadre-api` neither connects to it nor reads a byte from it -- it reads these to
	// answer one question, "is there storage behind this deployment", which
	// `PUT /workspaces/{id}/archive-settings` needs before it may let a workspace turn archiving on.
	//
	// That is why item 3 of this change needs no bus at all: object storage is *deployment
	// configuration*, not runtime state, so it is read rather than exchanged.
	EnvS3AccessKey = "S3_ACCESS_KEY_ID"
	EnvS3Secret    = "S3_SECRET_ACCESS_KEY"
	EnvS3Bucket    = "S3_BUCKET"

	// The org-event carrier (spec §7). Shared with the relay for the same reason again, and here
	// the reason is sharper than a preference: the two binaries have to meet on **one channel in
	// one Redis under one prefix**, and a separate variable per binary is precisely how a
	// deployment ends up with a publisher nobody is subscribed to -- which looks, from every other
	// angle, exactly like a working system.
	//
	// Unset is the supported development deployment: no Redis, no carrier, and `/health` reporting
	// `checks.orgbus: "disabled"` so the degradation is stated rather than silent.
	EnvRedisURL    = "CADRE_RELAY_REDIS_URL"
	EnvRedisPrefix = "CADRE_RELAY_REDIS_PREFIX"
)

// MaxTrustProxyHops is the ceiling on TRUST_PROXY as a hop count. An alias of
// internal/ratelimit's, which owns the grammar now that both services read the same variable.
const MaxTrustProxyHops = ratelimit.MaxTrustProxyHops

// The mail transports. The vocabulary is the relay's `EMAIL_TRANSPORT`.
const (
	EmailTransportConsole = "console"
	EmailTransportSMTP    = "smtp"
)

// DefaultEmailFrom is the relay's `DEFAULT_EMAIL_FROM`.
//
// Copied rather than re-invented, and it is deliberately **not deliverable**: it exists so the
// console transport has something to print, and the validation below requires a real address the
// moment the transport is `smtp`. A plausible-looking default would be a deployment mailing from
// an address nobody owns.
const DefaultEmailFrom = "cadre-relay@localhost"

// ReservedSchema is the schema Prisma manages, and the one value CADRE_API_DB_SCHEMA may not
// take.
//
// The whole reason `cadre-api` owns a *separate* schema is that Prisma's drift detection
// inspects only the schema named in its datasource, which is this one. Measured on
// PostgreSQL 17.10 with Prisma 6.19.3: with a sibling `api` schema present -- tables, index,
// CHECK constraint, sequence, even a cross-schema foreign key into `public."User"` --
// `prisma migrate dev` still answers "Already in sync" and `prisma migrate diff` "No
// difference detected". Point `cadre-api` at `public` instead and every goose-created table
// becomes drift, which is what makes the `prisma migrate dev` documented at
// deploy/README.md:640 offer to reset the database. See
// docs/superpowers/notes/2026-08-15-relay-cross-boundary-constraints.md §9.
//
// Aliases of internal/schema's, which owns the rule now that four call sites share it.
const ReservedSchema = schema.Reserved

// MaxSchemaNameLength is Postgres's identifier limit (NAMEDATALEN - 1).
const MaxSchemaNameLength = schema.MaxLength

// Config is the resolved configuration. Every field is valid by construction: Load either
// returns one of these or an Error listing everything wrong.
type Config struct {
	AuthMode string
	Clerk    *clerk.Config
	// Addr is the host:port to listen on.
	Addr string
	// Issuer is the `iss` stamped into every token. The relay pins the same string through
	// its own CADRE_API_ISSUER, hence the shared variable name.
	Issuer string
	// UserAudience and MachineAudience are the kind-keyed audiences of §4.1, and differ.
	UserAudience    string
	MachineAudience string
	AccessTokenTTL  time.Duration
	// SigningKeySeed is a 32-byte Ed25519 seed. Never logged, never served, and not
	// re-read after startup.
	SigningKeySeed []byte
	// RetiringSigningKeySeeds are previous generations of the signing key during a rotation,
	// each a 32-byte Ed25519 seed. Their public halves are published in the JWKS so tokens
	// they signed before the switch keep verifying until they expire; they never sign
	// (tokens.NewRotatingSigner keeps only the public half). Empty outside a rotation. Never
	// logged, for the same reason as SigningKeySeed.
	RetiringSigningKeySeeds [][]byte
	// DatabaseURL is the Postgres connection string.
	//
	// **This field carries a password.** It has no String method, it is never logged, and
	// the validation below deliberately never echoes it into a problem message - which is
	// the one rule the rest of this file breaks on purpose for ports and audiences. A
	// rejected DSN is still a live credential, and config problems go to a log.
	DatabaseURL string
	// DatabaseSchema is the Postgres schema `cadre-api` owns. Required, never defaulted,
	// and never `public`: see ReservedSchema.
	DatabaseSchema string
	// RefreshTokenTTL is how long a refresh token issued by `POST /auth/login` or rotated by
	// `POST /auth/refresh` remains usable. Defaults to DefaultRefreshTokenTTL.
	//
	// The relay reads the same number from `REFRESH_TOKEN_TTL`, and the two are deliberately
	// *not* the same variable name: during the cutover both services are running, and a
	// deployment that wanted to change the lifetime on one without the other would otherwise
	// have no way to express it. The default is the relay's, so a deployment that configures
	// neither gets one behaviour.
	RefreshTokenTTL time.Duration
	// RequireEmailVerification mirrors the relay's `REQUIRE_EMAIL_VERIFICATION`. With it true, a
	// new account starts unverified, a verification link is mailed through EmailTransport, and
	// login is refused until the link is followed.
	RequireEmailVerification bool
	// RequireKeyProof refuses a device key bound without proof that the caller holds it (#871).
	// Off by default because clients released before #871 send no proof; see
	// server.AccountRoutes.RequireKeyProof.
	RequireKeyProof bool
	// RequireEnrollProof refuses `POST /enroll/machine` without proof that the caller holds the
	// machine key (#995 §2). Separate from RequireKeyProof on purpose: that switch is safe for
	// every client at or above 0.2.18, and those clients send no enrolment proof.
	RequireEnrollProof bool
	// AllowPublicWorkspaces enables public workspaces and join requests (#999 §1). Off by default.
	AllowPublicWorkspaces bool
	// Deployment selects private, public or official policy. Official requires Clerk-only login.
	Deployment string
	// AltchaHMACKey signs the proof-of-work challenges that `GET /auth/altcha/challenge`
	// issues and `POST /auth/register` verifies.
	//
	// Empty means the challenge route is withdrawn -- the same 501 as any route this service
	// does not serve -- and register asks for no proof. That the protection is therefore off
	// by default is a real cost and is argued at internal/server/altcha.go rather than hidden
	// here; the short version is that a key this process invents for itself produces a gate
	// that stops working across a restart or a second replica, which is worse than no gate
	// because it looks like one.
	//
	// Validated for length, which is not the same as validated for entropy: 32 bytes of the
	// letter "a" passes. The bound refuses the keys that are obviously too short to matter
	// and cannot do anything about the ones that are merely guessable, so the generation
	// recipe in deploy/.env.example is the part that does the real work.
	//
	// **Already bound to Issuer**, and typed as bytes for that reason: this is not the string
	// an operator set, it is altcha.DeriveKey of it. Two deployments sharing a configured key
	// would otherwise accept each other's challenges, and because each keeps its own
	// single-use table one solved proof would be spendable once per deployment.
	//
	// The binding lives here rather than at the call site so that there is no raw key left in
	// the config for a wire-up to pass by mistake. A guard in the caller protects the one
	// caller that has it; removing the value protects every caller there will ever be.
	AltchaHMACKey []byte
	// BootstrapAdminPublicKey seeds the first admin account, and only while the users table is
	// empty. Empty means seed nothing, which is every deployment that has one already.
	//
	// # Why this one variable is *not* prefixed
	//
	// Every other name here is `CADRE_API_*` so the two services can hold different values
	// during a cutover. This one deliberately is not: there is one first admin, one keypair an
	// operator generated, and one slot in the database to put it in. Two variables would let a
	// deployment name two different keys and get whichever service happened to boot while it
	// held the generation -- a coin toss deciding who administers the deployment.
	//
	// Both services may hold it at once and it is safe, because both check `count(*) = 0` inside
	// the write's own transaction: whichever holds the generation seeds, the other finds a
	// non-empty table (or is refused before it looks) and does nothing. See
	// internal/accounts/bootstrap.go, and app.ts for the relay's half.
	BootstrapAdminPublicKey string
	// EmailTransport is EmailTransportConsole or EmailTransportSMTP, defaulting to console --
	// the relay's default, and load-bearing: a deployment that has configured no mail must
	// start, and must not silently swallow a verification link. See internal/email.
	EmailTransport string
	// SMTPURL is the mail server, and **carries a password**. Same handling as DatabaseURL: never
	// logged, never echoed into a problem message.
	SMTPURL string
	// EmailFrom is the sender, bare or with a display name. DefaultEmailFrom when unset, which is
	// only usable by the console transport.
	EmailFrom string
	// WebBaseURL is the origin a verification link points at, with trailing slashes trimmed.
	//
	// Required only when RequireEmailVerification is true, which is the one thing that reads it.
	// The relay requires it unconditionally; matching that here would mean a service refusing to
	// serve its JWKS over a link it never builds.
	WebBaseURL string
	// RateLimit is the global bucket every non-exempt path is counted against, defaulted to the
	// relay's 100/minute. There is no way to express "no limit": see the parse below.
	RateLimit ratelimit.Policy
	// CredentialRateLimit is the tighter bucket in front of `POST /auth/login` and the other
	// credential routes, checked before RateLimit. Defaults to 10/minute; the argument for that
	// number is on ratelimit.DefaultCredentialMax.
	CredentialRateLimit ratelimit.Policy
	// MaxMachinesPerAccount is the enrolment quota (#747). Zero means "the default", which the
	// route resolves; a stated value is always positive.
	MaxMachinesPerAccount int
	// TrustProxy decides whether `X-Forwarded-For` names the rate-limit bucket. **Defaults to
	// trusting nothing**, which is the relay's default and the safe direction in both
	// topologies -- see ratelimit.Trust.
	TrustProxy ratelimit.Trust

	// ArchiveConfigured mirrors the relay's `deps.archive !== undefined`: true when this
	// deployment has an object store behind it. False makes
	// `PUT /workspaces/{id}/archive-settings` answer 409 to a request that *enables* archiving,
	// because a workspace with archiving on and no storage accepts sessions it cannot store.
	// Disabling it, and every other archive setting, is unaffected.
	ArchiveConfigured bool

	// RedisURL and RedisPrefix are the org-event carrier. Empty is the supported development
	// deployment with no Redis; see EnvRedisURL for what that costs and where it is reported.
	RedisURL    string
	RedisPrefix string
}

// Error is an invalid configuration, carrying every problem found rather than the first.
type Error struct {
	Problems []string
}

func (e *Error) Error() string {
	count := fmt.Sprintf("%d problems", len(e.Problems))
	if len(e.Problems) == 1 {
		count = "1 problem"
	}
	lines := make([]string, 0, len(e.Problems)+1)
	lines = append(lines, fmt.Sprintf("cadre-api configuration is invalid (%s):", count))
	for _, problem := range e.Problems {
		lines = append(lines, "  - "+problem)
	}
	return strings.Join(lines, "\n")
}

// Env reads one variable. Returns "" for both unset and whitespace-only.
//
// Treating "" as unset matters for the same reason it does in the relay: Compose expands an
// unset `${VAR}` to an empty string, so `FOO: ${FOO}` in a compose file always *defines*
// FOO. Reading that as "configured" would make an untouched knob look set - here, an empty
// CADRE_API_SIGNING_KEY_FILE would be a path to read rather than an absent option.
type Env func(name string) string

// OSEnv reads the process environment. The indirection is a test seam: config tests must
// not depend on, or mutate, the environment of the process running them.
func OSEnv(name string) string { return os.Getenv(name) }

// Load resolves and validates the configuration, or returns an *Error listing every problem.
func Load(env Env) (*Config, error) {
	var problems []string
	fail := func(format string, args ...any) {
		problems = append(problems, fmt.Sprintf(format, args...))
	}
	read := func(name string) string { return strings.TrimSpace(env(name)) }

	// --- listen address ---------------------------------------------------------------
	addr := read(EnvAddr)
	if addr == "" {
		addr = DefaultAddr
	} else if err := validateAddr(addr); err != nil {
		fail(`%s=%q is not a host:port listen address (%v); e.g. %q or ":8788"`, EnvAddr, addr, err, DefaultAddr)
	}

	// --- issuer -----------------------------------------------------------------------
	// No default. The relay pins this exact string, and a default of "cadre-api" here
	// would let a staging deployment mint tokens a production relay accepts.
	issuer := read(EnvIssuer)
	if issuer == "" {
		fail(`%s is required: it is the "iss" every token carries and the relay pins `+
			`(the relay reads the same variable name), e.g. "cadre-api" or "cadre-api-staging"`, EnvIssuer)
	}

	// --- audiences (§4.1) -------------------------------------------------------------
	userAudience := read(EnvUserAudience)
	if userAudience == "" {
		userAudience = DefaultUserAudience
	}
	machineAudience := read(EnvMachineAudience)
	if machineAudience == "" {
		machineAudience = DefaultMachineAudience
	}
	if userAudience == machineAudience {
		// The separation is the whole point: a machine credential carrying the user
		// audience is accepted by every route that only asks "is this audience mine".
		fail(`%s=%q must differ from %s; machine tokens carry a separate audience so `+
			`user-facing routes reject them by default`, EnvMachineAudience, machineAudience, EnvUserAudience)
	}

	// --- access token ttl -------------------------------------------------------------
	ttl := DefaultAccessTokenTTL
	if raw := read(EnvAccessTokenTTL); raw != "" {
		// Seconds, matching the relay's ACCESS_TOKEN_TTL, rather than a Go duration string:
		// the two services are configured from one .env by one person, and "300" meaning
		// five minutes in one file and 300 nanoseconds in the other is a trap.
		seconds, err := strconv.Atoi(raw)
		// The ceiling is compared in *seconds*, before the multiplication. Converting first
		// overflows: `time.Duration` is an int64 of nanoseconds, so 18446744074 seconds wraps
		// to 290.448384ms - a value that is positive and comfortably under a 24h ceiling, so
		// an absurd number would have been accepted as a sub-second TTL. Measured, not
		// theorised. Same family as the relay's `Number("1".repeat(400)) === Infinity` note on
		// TRUST_PROXY: a bound checked after a lossy conversion is not a bound.
		switch {
		case err != nil || seconds <= 0:
			fail("%s=%q is not a positive integer number of seconds", EnvAccessTokenTTL, raw)
		case int64(seconds) > int64(MaxAccessTokenTTL/time.Second):
			fail("%s=%q exceeds the %s ceiling: `aze` revocation only bites when tokens "+
				"expire, so a long-lived access token makes the epoch floor decorative",
				EnvAccessTokenTTL, raw, MaxAccessTokenTTL)
		default:
			ttl = time.Duration(seconds) * time.Second
		}
	}

	// --- database (§5, §10.1) ---------------------------------------------------------
	databaseURL := read(EnvDatabaseURL)
	if databaseURL == "" {
		fail("%s is required: cadre-api cannot serve /health, apply its own migrations or read "+
			"the identity tables without Postgres", EnvDatabaseURL)
	} else if err := validateDatabaseURL(databaseURL); err != nil {
		// The value is *not* quoted into this message. It holds the database password.
		fail("%s is not a usable Postgres connection string: %v (value not shown)", EnvDatabaseURL, err)
	}

	// No default. §10.1's whole safety argument is that goose never creates an object in the
	// schema Prisma diffs, and a default of "api" here would let a deployment that forgot the
	// variable quietly satisfy that argument by luck rather than by configuration - or, worse,
	// let a future change to the default relocate every table without a migration.
	databaseSchema := read(EnvDatabaseSchema)
	if databaseSchema == "" {
		fail(`%s is required and has deliberately no default: it names the schema `+
			`cadre-api owns, which must not be the one Prisma manages (%q). Set it to "api".`,
			EnvDatabaseSchema, ReservedSchema)
	} else if err := schema.Validate(databaseSchema); err != nil {
		fail("%s=%q is unusable: it %v", EnvDatabaseSchema, databaseSchema, err)
	}

	// --- the refresh-token lifetime ----------------------------------------------------
	//
	// Bounded at both ends. Below the floor it is a lifetime that logs the fleet out faster
	// than a client can plausibly rotate; above the ceiling it is a bearer credential with a
	// year of life, which is the thing rotation exists to bound in the first place.
	refreshTokenTTL := DefaultRefreshTokenTTL
	if raw := read(EnvRefreshTokenTTL); raw != "" {
		seconds, err := strconv.ParseInt(raw, 10, 64)
		switch {
		case err != nil || seconds <= 0:
			fail("%s=%q is not a positive integer number of seconds (the relay's own default is %d)",
				EnvRefreshTokenTTL, raw, int64(DefaultRefreshTokenTTL/time.Second))
		case seconds > int64(MaxRefreshTokenTTL/time.Second):
			fail("%s=%q is longer than %s. A refresh token is a bearer credential; bounding how "+
				"long a stolen one is useful is the whole point of rotating it",
				EnvRefreshTokenTTL, raw, MaxRefreshTokenTTL)
		case time.Duration(seconds)*time.Second < MinRefreshTokenTTL:
			fail("%s=%q is shorter than %s; a refresh token that expires that fast logs clients "+
				"out rather than keeping them signed in", EnvRefreshTokenTTL, raw, MinRefreshTokenTTL)
		default:
			refreshTokenTTL = time.Duration(seconds) * time.Second
		}
	}

	// --- email verification -------------------------------------------------------------
	//
	// Parsed as strictly as the relay parses its own: "true" or "false" and nothing else. A
	// lenient reader that treated "yes", "1" or a typo as false would silently turn a verifying
	// deployment into a non-verifying one, which is the failure this flag exists to prevent.
	requireEmailVerification := false
	if raw := read(EnvRequireEmailVerification); raw != "" {
		switch strings.ToLower(raw) {
		case "true":
			requireEmailVerification = true
		case "false":
			requireEmailVerification = false
		default:
			fail(`%s=%q must be "true" or "false" (the relay parses REQUIRE_EMAIL_VERIFICATION `+
				`the same way). True means a new account cannot log in until it follows the `+
				`verification link it is mailed`, EnvRequireEmailVerification, raw)
		}
	}

	requireKeyProof := false
	if raw := read(EnvRequireKeyProof); raw != "" {
		switch strings.ToLower(raw) {
		case "true":
			requireKeyProof = true
		case "false":
			requireKeyProof = false
		default:
			fail(`%s=%q must be "true" or "false". True refuses to register a device key without `+
				`proof that the caller holds it, which clients released before #871 do not send`,
				EnvRequireKeyProof, raw)
		}
	}

	requireEnrollProof := false
	if raw := read(EnvRequireEnrollProof); raw != "" {
		switch strings.ToLower(raw) {
		case "true":
			requireEnrollProof = true
		case "false":
			requireEnrollProof = false
		default:
			fail(`%s=%q must be "true" or "false". True refuses to enrol a machine without proof `+
				`that the caller holds its key, which clients released before #995 do not send`,
				EnvRequireEnrollProof, raw)
		}
	}

	allowPublicWorkspaces := false
	if raw := read(EnvAllowPublicWorkspaces); raw != "" {
		switch strings.ToLower(raw) {
		case "true":
			allowPublicWorkspaces = true
		case "false":
			allowPublicWorkspaces = false
		default:
			fail(`%s=%q must be "true" or "false". True allows workspace managers to mark `+
				`workspaces public and accept join requests`,
				EnvAllowPublicWorkspaces, raw)
		}
	}

	// --- proof of work ---------------------------------------------------------------------
	//
	// Optional, and length-checked when present. An unset key is a deployment that has not
	// turned the gate on; a short one is almost always a placeholder that somebody meant to
	// replace, and accepting it would leave a signature anyone can forge on the one route
	// whose whole job is to be expensive.
	altchaHMACKeyRaw := read(EnvAltchaHMACKey)
	if altchaHMACKeyRaw != "" && len(altchaHMACKeyRaw) < minAltchaKeyLen {
		// The value is not quoted into the message: it is a live signing key.
		fail("%s is %d bytes, need at least %d (generate one with `openssl rand -hex 32`)",
			EnvAltchaHMACKey, len(altchaHMACKeyRaw), minAltchaKeyLen)
	}

	// --- mail ---------------------------------------------------------------------------
	//
	// The relay's rules, transcribed from config.ts, including the one that looks like
	// pedantry and is not: with REQUIRE_EMAIL_VERIFICATION=true, EMAIL_TRANSPORT must be
	// *stated*. Defaulting to `console` there means every user waits forever for an email that
	// went to a log file, and the deployment looks healthy while it happens.
	emailTransport := EmailTransportConsole
	switch raw := read(EnvEmailTransport); raw {
	case EmailTransportConsole, EmailTransportSMTP:
		emailTransport = raw
	case "":
		if requireEmailVerification {
			fail(`%s=true requires %s to be set: "smtp" to deliver verification mail, or `+
				`"console" to accept that it is only printed to the cadre-api log`,
				EnvRequireEmailVerification, EnvEmailTransport)
		}
	default:
		fail(`%s=%q must be %q or %q`, EnvEmailTransport, raw, EmailTransportConsole, EmailTransportSMTP)
	}

	smtpURL := read(EnvSMTPURL)
	emailFrom := read(EnvEmailFrom)
	if emailTransport == EmailTransportSMTP {
		switch {
		case smtpURL == "":
			fail(`%s is required when %s=%q (smtp://user:password@host:587)`,
				EnvSMTPURL, EnvEmailTransport, EmailTransportSMTP)
		default:
			// The value is **not** quoted into any of these messages: it carries the mail
			// server's password, and config problems go to a log. Same rule as DatabaseURL.
			if err := validateSMTPURL(smtpURL); err != nil {
				fail("%s is not a usable SMTP URL: %v (value not shown)", EnvSMTPURL, err)
			}
		}
		switch {
		case emailFrom == "":
			fail(`%s is required when %s=%q: the default %s is not a deliverable address`,
				EnvEmailFrom, EnvEmailTransport, EmailTransportSMTP, DefaultEmailFrom)
		case !mailboxShaped.MatchString(emailFrom):
			// Deliberately shallow, matching the relay: "Name <a@b>" and "a@b" both have to
			// pass, and RFC 5322 is not a thing to reimplement in a config validator. It
			// catches the shapes that are certainly wrong; internal/email parses it properly
			// and refuses at construction what this lets through.
			fail("%s=%q is not an email address", EnvEmailFrom, emailFrom)
		}
	}
	if emailFrom == "" {
		emailFrom = DefaultEmailFrom
	}

	// The verification link's origin, required only in the mode that builds one.
	webBaseURL := read(EnvWebBaseURL)
	if requireEmailVerification && webBaseURL == "" {
		fail("%s is required when %s=true: it is the origin of the verification link mailed to "+
			"every new account, and there is no value this service could invent that would be "+
			"reachable from a user's browser", EnvWebBaseURL, EnvRequireEmailVerification)
	} else if webBaseURL != "" {
		if err := validateWebBaseURL(webBaseURL); err != nil {
			fail("%s=%q %v", EnvWebBaseURL, webBaseURL, err)
		} else {
			// Trailing slashes trimmed, as the relay does: the route appends
			// "/verify?token=", and "https://host//verify" is a link that 404s.
			webBaseURL = strings.TrimRight(webBaseURL, "/")
		}
	}

	// --- the bootstrap admin key --------------------------------------------------------
	//
	// Validated with the relay's own rule (`BASE64_ED25519_KEY` in config.ts), transcribed
	// rather than approximated for the reason that applies to every shared value here: the two
	// services read the *same variable*, so a spelling one accepts and the other refuses is a
	// deployment where the admin depends on which process booted.
	bootstrapAdminPublicKey := read(EnvBootstrapAdminPublicKey)
	if bootstrapAdminPublicKey != "" && !base64Ed25519Key.MatchString(bootstrapAdminPublicKey) {
		fail(`%s=%q is not a base64 ed25519 public key (32 bytes). Leave it unset to seed no `+
			`admin; deploy/README.md prints a keypair`, EnvBootstrapAdminPublicKey, bootstrapAdminPublicKey)
	}

	// --- the rate limiter ---------------------------------------------------------------
	//
	// Defaulted rather than required, and the defaults are the relay's: the protection has to
	// survive the TypeScript relay's deletion without any deployment having to learn that it
	// existed. Configurable because the two services serve different route sets during a cutover
	// and one policy need not fit both.
	//
	// The grammar itself lives in internal/ratelimit rather than here, because `cadre-relay`
	// reads the same two shapes: one parser is what keeps a value an operator wrote from being
	// accepted by one service and refused by the other.
	rateLimit, rateProblems := ratelimit.ParsePolicy(
		EnvRateLimitMax, read(EnvRateLimitMax), EnvRateLimitWindow, read(EnvRateLimitWindow),
		ratelimit.Policy{Max: ratelimit.DefaultMax, Window: ratelimit.DefaultWindow})
	problems = append(problems, rateProblems...)
	credentialRateLimit, credentialProblems := ratelimit.ParsePolicy(
		EnvCredentialRateLimitMax, read(EnvCredentialRateLimitMax),
		EnvCredentialRateLimitWindow, read(EnvCredentialRateLimitWindow),
		ratelimit.Policy{Max: ratelimit.DefaultCredentialMax, Window: ratelimit.DefaultWindow})
	problems = append(problems, credentialProblems...)
	trustProxy, trustProblems := ratelimit.ParseTrust(EnvTrustProxy, read(EnvTrustProxy))
	problems = append(problems, trustProblems...)

	// --- object storage -----------------------------------------------------------------
	//
	// All three or none, which is the relay's rule (`loadArchiveConfig`) rather than a fresh
	// opinion, transcribed for the reason every shared value here is: the two services read the
	// *same variables*, so an environment one accepts and the other refuses is a deployment whose
	// behaviour depends on which process booted. `config.ts` learned it the hard way -- a one-line
	// typo in the access key turned archival off with no message anywhere, and an archive that
	// never grows looks exactly like an idle session.
	archiveConfigured := false
	{
		parts := []struct {
			name  string
			value string
		}{
			{EnvS3AccessKey, read(EnvS3AccessKey)},
			{EnvS3Secret, read(EnvS3Secret)},
			{EnvS3Bucket, read(EnvS3Bucket)},
		}
		var missing []string
		present := 0
		for _, part := range parts {
			if part.value == "" {
				missing = append(missing, part.name)
				continue
			}
			present++
		}
		switch {
		case present == 0:
			// No object store. A supported deployment; archiving simply cannot be enabled.
		case len(missing) > 0:
			fail("archive storage is partly configured: %s missing. Set all of %s, %s, %s, or none "+
				"of them (cadre-relay refuses the same environment, so a cadre-api that started "+
				"anyway would let a workspace enable archiving in a deployment whose relay is down)",
				strings.Join(missing, ", "), EnvS3AccessKey, EnvS3Secret, EnvS3Bucket)
		default:
			archiveConfigured = true
		}
	}

	// --- the org-event carrier ------------------------------------------------------------
	//
	// Validated at load rather than at the first publish. The failure a bad DSN produces at
	// runtime is an authorization decision that reaches nobody, and nothing else in the process
	// looks wrong -- which is the exact silence spec §7 is about.
	redisURL := read(EnvRedisURL)
	if redisURL != "" {
		if _, err := redis.ParseURL(redisURL); err != nil {
			// The DSN carries a password and is never quoted, the same rule internal/db follows.
			// go-redis quotes the URL it was given into its own error, so the message is replaced
			// rather than wrapped.
			fail("%s is not a usable Redis URL (the value is not shown); it must be a redis:// or "+
				"rediss:// DSN, and it must name the same Redis as cadre-relay's %s",
				EnvRedisURL, EnvRedisURL)
		}
	}
	redisPrefix := read(EnvRedisPrefix)

	// --- placeholder and weak secrets (#748) ---------------------------------------------
	//
	// `deploy/.env.example` ships a value for each of these, and a stack brought up from an
	// unedited copy used to run on them without a word. cadre-relay applies the same rules to
	// the same variables, so the two binaries cannot disagree about whether a value is usable.
	// internal/secrets says what counts as weak, why loopback DSNs are exempt, and why no
	// message quotes a value. The ALTCHA key keeps its own length check above and gets the
	// placeholder half below. SMTP_URL's password is the provider's to choose, so only a
	// placeholder is refused there.
	for _, problem := range []string{
		secrets.CheckPostgresPassword(EnvDatabaseURL, databaseURL, secrets.MinPassword),
		secrets.CheckURLPassword(EnvRedisURL, redisURL, secrets.MinPassword),
		secrets.Check(EnvS3Secret, read(EnvS3Secret), secrets.MinPassword),
		smtpPasswordProblem(smtpURL),
	} {
		if problem != "" {
			fail("%s", problem)
		}
	}

	// Only past the length floor, which the ALTCHA block above already reports on its own.
	if len(altchaHMACKeyRaw) >= minAltchaKeyLen {
		if problem := secrets.Check(EnvAltchaHMACKey, altchaHMACKeyRaw, minAltchaKeyLen); problem != "" {
			fail("%s", problem)
		}
	}

	// --- signing key ------------------------------------------------------------------
	seed, keyProblems := loadSigningKey(read(EnvSigningKey), read(EnvSigningKeyFile))
	problems = append(problems, keyProblems...)
	retiringSeeds, retiringProblems := loadRetiringSigningKeys(
		read(EnvRetiringSigningKeys), read(EnvRetiringSigningKeysFile))
	problems = append(problems, retiringProblems...)

	// --- soft quotas (#747) -----------------------------------------------------------------
	//
	// No "unlimited" spelling, for ratelimit.ParsePolicy's reason: a quota that can be switched
	// off by a digit is one that gets switched off during an incident and stays that way.
	var maxMachinesPerAccount int
	if raw := read(EnvMaxMachinesPerAccount); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed <= 0 {
			fail("%s=%q is not a positive number of machines", EnvMaxMachinesPerAccount, raw)
		} else {
			maxMachinesPerAccount = parsed
		}
	}

	// --- public deployment (#747) ------------------------------------------------------------
	//
	// Checked last, so it reads the values every rule above has already parsed.
	authMode, clerkConfig := loadClerk(read, seed, webBaseURL, fail)
	deployment := checkDeployment(read(EnvDeployment), publicGuards{
		clerkOnly:                authMode == AuthClerk,
		altchaKeySet:             altchaHMACKeyRaw != "",
		requireEmailVerification: requireEmailVerification,
		emailTransportSet:        read(EnvEmailTransport) != "",
		emailTransport:           emailTransport,
		smtpURLSet:               smtpURL != "",
		emailFromSet:             read(EnvEmailFrom) != "",
		webBaseURL:               webBaseURL,
	}, fail)

	if len(problems) > 0 {
		return nil, &Error{Problems: problems}
	}
	return &Config{
		AuthMode:        authMode,
		Clerk:           clerkConfig,
		Addr:            addr,
		Issuer:          issuer,
		UserAudience:    userAudience,
		MachineAudience: machineAudience,
		AccessTokenTTL:  ttl,
		SigningKeySeed:  seed,
		DatabaseURL:     databaseURL,
		DatabaseSchema:  databaseSchema,

		RetiringSigningKeySeeds: retiringSeeds,

		RefreshTokenTTL:          refreshTokenTTL,
		RequireEmailVerification: requireEmailVerification,
		RequireKeyProof:          requireKeyProof,
		RequireEnrollProof:       requireEnrollProof,
		AllowPublicWorkspaces:    allowPublicWorkspaces,
		Deployment:               deployment,
		MaxMachinesPerAccount:    maxMachinesPerAccount,
		AltchaHMACKey:            altcha.DeriveKey([]byte(altchaHMACKeyRaw), issuer),
		BootstrapAdminPublicKey:  bootstrapAdminPublicKey,
		EmailTransport:           emailTransport,
		SMTPURL:                  smtpURL,
		EmailFrom:                emailFrom,
		WebBaseURL:               webBaseURL,
		RateLimit:                rateLimit,
		CredentialRateLimit:      credentialRateLimit,
		TrustProxy:               trustProxy,
		ArchiveConfigured:        archiveConfigured,
		RedisURL:                 redisURL,
		RedisPrefix:              redisPrefix,
	}, nil
}

// smtpPasswordProblem refuses a placeholder password in SMTP_URL. The URL's own shape is
// validated elsewhere; an unparseable one is reported there, not here.
func smtpPasswordProblem(raw string) string {
	if raw == "" {
		return ""
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	password, _ := parsed.User.Password()
	return secrets.CheckPlaceholder("the password in "+EnvSMTPURL, password)
}

// mailboxShaped is the relay's `/[^@\s]@[^@\s]/`, and is as shallow as that on purpose.
var mailboxShaped = regexp.MustCompile(`[^@\s]@[^@\s]`)

// validateSMTPURL checks the shape without ever returning the value, which holds a password.
//
// The host check is the one that earns its place, and the relay's config.ts documents why it was
// measured rather than assumed: `smtp:mail` has a scheme and no authority, so a check that only
// looked at the scheme would pass it and the first send would fail at dial time instead.
func validateSMTPURL(raw string) error {
	parsed, err := url.Parse(raw)
	if err != nil {
		// url.Parse's error embeds the input, so it is deliberately not wrapped.
		return errors.New("is not a parseable URL")
	}
	switch parsed.Scheme {
	case "smtp", "smtps":
	case "":
		return errors.New("has no scheme; use smtp:// or smtps://")
	default:
		return fmt.Errorf("has scheme %q, want smtp:// or smtps://", parsed.Scheme)
	}
	if parsed.Hostname() == "" {
		return errors.New("names no host (smtp://host:587, with the //)")
	}
	return nil
}

// validateWebBaseURL is the relay's WEB_BASE_URL rule.
//
// The query/fragment refusal is not tidiness: the link is built by appending
// "/verify?token=...", so a base carrying either produces a URL whose token is in the wrong
// place -- a link that looks right in a log and does nothing when it is clicked.
func validateWebBaseURL(raw string) error {
	parsed, err := url.Parse(raw)
	if err != nil {
		return errors.New("is not an absolute URL (include the scheme)")
	}
	switch parsed.Scheme {
	case "http", "https":
	default:
		return errors.New("must use http:// or https://")
	}
	if parsed.Hostname() == "" {
		return errors.New("names no host")
	}
	if strings.ContainsAny(raw, "?#") {
		return errors.New("must not carry a query string or fragment: the verification link is " +
			"built by appending a path and a token to it")
	}
	return nil
}

// base64Ed25519Key is the relay's `BASE64_ED25519_KEY`, character for character.
//
// 43 base64 characters is 32 bytes, and the optional `=` is the padding the standard alphabet
// adds. The class spans both alphabets (`+/` and `-_`) because that is what the relay accepts,
// and a key an operator pasted from one tool must not be readable by one service and not the
// other. It is a *shape* check, not a decode: the relay never decodes it either -- the column is
// TEXT and the comparison against a presented key is a string comparison, so a key that decoded
// but was spelled differently would fail to authenticate anyway.
var base64Ed25519Key = regexp.MustCompile(`^[A-Za-z0-9+/_-]{43}=?$`)

// validateDatabaseURL checks the DSN without ever returning the value in the error.
//
// Two layers, and the split has a reason. The coarse checks are hand-rolled because they can
// then say *what* is wrong - no scheme, no host, no database - in a sentence that names the
// problem without quoting the value. The driver's own parse is then run as well, because a DSN
// that satisfies all of those and still cannot be parsed used to pass Load and fail later in
// `db.Open`: a second startup failure, one restart after the first, which is precisely what
// this package's collect-every-problem contract exists to prevent. `?sslmode=bogus` is the
// example that found it. Added in review.
//
// pgx's message is **discarded rather than wrapped or redacted**. It quotes the connection
// string it could not parse - the defect spec 2a shipped into a log line - and a redaction is a
// filter that has to keep working against a message the driver is free to reword. Dropping it
// costs one line of specificity on a path that already names the variable and the shape.
func validateDatabaseURL(raw string) error {
	parsed, err := url.Parse(raw)
	if err != nil {
		// url.Parse's error embeds the input, so it is deliberately not wrapped.
		return errors.New("is not a parseable URL")
	}
	switch parsed.Scheme {
	case "postgres", "postgresql":
	case "":
		// A libpq keyword/value DSN ("host=... password=...") is legal for pgx but not
		// handled here, because telling the two apart without echoing the value is
		// awkward and one spelling is enough for a service configured from one .env.
		return fmt.Errorf("has no scheme; use a postgres:// URL")
	default:
		return fmt.Errorf("has scheme %q, want postgres:// or postgresql://", parsed.Scheme)
	}
	if parsed.Host == "" {
		return errors.New("names no host")
	}
	// A DSN with no database path connects to a database named after the user, which is
	// never what a deployment means and produces a confusing "database does not exist".
	if strings.Trim(parsed.Path, "/") == "" {
		return errors.New("names no database (the path after the host is empty)")
	}
	if _, err := pgx.ParseConfig(raw); err != nil {
		// Deliberately not `%w`, and deliberately not a redaction of pgx's text. See above.
		return errors.New("has the right shape but the Postgres driver cannot parse it; check " +
			"the query parameters (sslmode, connect_timeout, target_session_attrs and the rest " +
			"are validated by the driver). The driver's own message is not repeated here " +
			"because it quotes the connection string")
	}
	return nil
}

// The schema rule lives in internal/schema, because the same name is re-validated by
// internal/db and by the two store constructors -- see that package's doc for why one
// implementation rather than four.

// loadSigningKey resolves the 32-byte Ed25519 seed from exactly one of the two sources.
//
// Exactly one, not "the inline value wins": a deployment that sets both has two beliefs
// about which key is live, and silently preferring one is how a rotation appears to have
// happened. Refusing makes the ambiguity visible while it is still a config file.
func loadSigningKey(inline, path string) ([]byte, []string) {
	generate := fmt.Sprintf("generate one with `openssl rand -base64 32` and set %s, or point %s at a file holding it",
		EnvSigningKey, EnvSigningKeyFile)
	switch {
	case inline == "" && path == "":
		return nil, []string{fmt.Sprintf(
			"a signing key is required: %s holds the Ed25519 private key `cadre-api` signs every "+
				"token with, and there is deliberately no ephemeral fallback (replicas signing with "+
				"different keys would each publish only their own JWKS, so tokens would verify or not "+
				"depending on which pod answered). %s", EnvSigningKey, generate)}
	case inline != "" && path != "":
		return nil, []string{fmt.Sprintf("%s and %s are both set; set exactly one so there is no "+
			"question which key is live", EnvSigningKey, EnvSigningKeyFile)}
	}

	source, encoded := EnvSigningKey, inline
	if path != "" {
		source = EnvSigningKeyFile
		contents, err := os.ReadFile(path)
		if err != nil {
			// The path is quoted; the error is not wrapped further. os.ReadFile's message
			// already names the path and the reason, and neither can contain key material -
			// the file was never opened successfully.
			return nil, []string{fmt.Sprintf("%s=%q cannot be read: %v", EnvSigningKeyFile, path, err)}
		}
		// Trailing newline: `openssl rand -base64 32 > key` writes one, and so does every
		// editor. A key that fails to parse because of the newline the documented command
		// added would be an unpleasant first five minutes.
		encoded = strings.TrimSpace(string(contents))
		if encoded == "" {
			return nil, []string{fmt.Sprintf("%s=%q is empty", EnvSigningKeyFile, path)}
		}
	}

	seed, err := decodeSeed(encoded)
	if err != nil {
		// Deliberately does not quote the value. Everything else in this file echoes the
		// offending input, which is the right trade for a URL or a port; this one is a
		// private key, and a rejected key is still a key - the message goes to a log.
		return nil, []string{fmt.Sprintf("%s is not a base64 32-byte Ed25519 seed: %v (value not shown). %s",
			source, err, generate)}
	}
	return seed, nil
}

// loadRetiringSigningKeys resolves the optional retiring keys from at most one of two sources:
// CADRE_API_RETIRING_SIGNING_KEYS inline, or CADRE_API_RETIRING_SIGNING_KEYS_FILE naming a file.
// Either holds base64 seeds in the spellings CADRE_API_SIGNING_KEY accepts, separated by commas
// or whitespace (newlines included) - none of which any base64 alphabet contains, so the split
// is unambiguous and a file can hold one key per line.
//
// Both sources set is refused for loadSigningKey's reason: two beliefs about which keys are
// published. A malformed entry is named by position and never echoed - it is a private key.
// Whether an entry duplicates the active key is checked by tokens.NewRotatingSigner, the one
// place that derives the `kid`s being compared.
func loadRetiringSigningKeys(inline, path string) ([][]byte, []string) {
	if inline != "" && path != "" {
		return nil, []string{fmt.Sprintf("%s and %s are both set; set at most one so there is no "+
			"question which keys are published", EnvRetiringSigningKeys, EnvRetiringSigningKeysFile)}
	}
	source, encoded := EnvRetiringSigningKeys, inline
	if path != "" {
		source = EnvRetiringSigningKeysFile
		contents, err := os.ReadFile(path)
		if err != nil {
			return nil, []string{fmt.Sprintf("%s=%q cannot be read: %v", EnvRetiringSigningKeysFile, path, err)}
		}
		encoded = strings.TrimSpace(string(contents))
		if encoded == "" {
			// Refused rather than read as "no retiring keys": pointing the variable at a file
			// says keys are in it, and a file truncated by a failed write would otherwise drop
			// the old generation mid-rotation without a word.
			return nil, []string{fmt.Sprintf("%s=%q is empty; unset it when no key is retiring",
				EnvRetiringSigningKeysFile, path)}
		}
	}
	fields := strings.FieldsFunc(encoded, func(r rune) bool { return r == ',' || unicode.IsSpace(r) })
	if encoded != "" && len(fields) == 0 {
		// Separators and nothing else: set, but naming no key - the same silent drop as the
		// empty file above.
		return nil, []string{fmt.Sprintf("%s holds separators but no key; unset it when no key is retiring", source)}
	}
	var (
		seeds    [][]byte
		problems []string
	)
	for index, field := range fields {
		seed, err := decodeSeed(field)
		if err != nil {
			problems = append(problems, fmt.Sprintf(
				"%s: entry %d is not a base64 32-byte Ed25519 seed: %v (value not shown)", source, index+1, err))
			continue
		}
		seeds = append(seeds, seed)
	}
	if len(problems) > 0 {
		return nil, problems
	}
	return seeds, nil
}

// decodeSeed accepts base64 in any of the four spellings a keygen one-liner might produce -
// standard or URL alphabet, padded or not - because "which base64" is not a thing an
// operator should have to get right, and the alternatives all decode unambiguously.
func decodeSeed(encoded string) ([]byte, error) {
	if strings.ContainsAny(encoded, " \t\r\n") {
		// A key with whitespace *inside* it is a line-wrapped or truncated paste, not a
		// variant spelling. Some decoders would silently accept a prefix.
		return nil, errors.New("contains whitespace")
	}
	var lastErr error
	for _, encoding := range []*base64.Encoding{
		base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding, base64.RawURLEncoding,
	} {
		decoded, err := encoding.DecodeString(encoded)
		if err != nil {
			lastErr = err
			continue
		}
		if len(decoded) != 32 {
			// Reported as a length problem rather than retried: a 64-byte value is the
			// expanded Ed25519 private key, which is a plausible mistake worth naming.
			return nil, fmt.Errorf("decodes to %d bytes, want 32 (an Ed25519 *seed*, not the 64-byte expanded key)", len(decoded))
		}
		return decoded, nil
	}
	return nil, fmt.Errorf("not valid base64: %w", lastErr)
}

// validateAddr checks the shape `net.Listen` will be handed, so a typo fails at startup
// with a message naming the variable instead of as a bind error 40 lines later.
func validateAddr(addr string) error {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	_ = host // an empty host means "all interfaces", which is a legitimate explicit choice
	number, err := strconv.Atoi(port)
	if err != nil {
		// A named port ("http") resolves through /etc/services, which is a dependency on
		// the container's file layout for no benefit.
		return fmt.Errorf("port %q is not a number", port)
	}
	if number == 0 {
		// `net.Listen` reads 0 as "any free port", which is useful in a test and useless in
		// a deployment: the service comes up on a port nothing is configured to reach.
		return errors.New("port 0 would bind an arbitrary free port")
	}
	if number < 0 || number > 65535 {
		return fmt.Errorf("port %d is out of range", number)
	}
	return nil
}

// minAltchaKeyLen bounds ALTCHA_HMAC_KEY. It is the same 32 bytes internal/altcha refuses
// below, restated at load so that a deployment finds out at boot rather than on the first
// registration attempt.
const minAltchaKeyLen = 32

// Deployment modes; the official relay additionally requires Clerk-only login.
const (
	DeploymentPrivate = "private"
	DeploymentPublic  = "public"
)

// publicGuards is what checkDeployment needs from the rest of Load.
type publicGuards struct {
	clerkOnly                bool
	altchaKeySet             bool
	requireEmailVerification bool
	// emailTransportSet is whether EMAIL_TRANSPORT was stated at all. emailTransport defaults
	// to console, so it alone cannot tell "console" from "nothing configured", and in a public
	// deployment those are the difference between a refusal and verification being off.
	emailTransportSet bool
	emailTransport    string
	// smtpURLSet and emailFromSet catch the other half of a half-configured mail server: a
	// server named without EMAIL_TRANSPORT=smtp to use it.
	smtpURLSet   bool
	emailFromSet bool
	webBaseURL   string
}

// checkDeployment resolves EnvDeployment and, for a public deployment, refuses to start unless
// open registration is guarded (#747).
//
// # Why a switch rather than stricter defaults
//
// Registration is open by design: anyone who can reach the route can create an account. On a
// team's own relay that is fine with nothing in front of it. On a relay strangers can reach it is
// not, so a public deployment must carry a proof-of-work on every registration (ALTCHA). Each
// guard is already configurable and defaults to off so a first boot on a laptop needs no mail
// server; what the switch adds is a way to say "this one is public" that makes the absence of a
// guard a boot failure rather than a discovery. It changes nothing by itself; it only refuses the
// unsafe combinations.
//
// # Email verification: required with SMTP, off with no mail at all
//
// The owner's decision of 2026-09-26 ("no email verification if no smtp configured") makes the
// mailbox check conditional on there being a mail server:
//
//   - EMAIL_TRANSPORT=smtp (with SMTP_URL and EMAIL_FROM, validated above): verification is
//     required, exactly as before -- CADRE_API_REQUIRE_EMAIL_VERIFICATION must be true.
//   - no mail configured at all (EMAIL_TRANSPORT, SMTP_URL and EMAIL_FROM all unset, and the flag
//     unset or false): verification is off. The deployment starts, and cmd/cadre-api logs a WARN
//     saying so on every boot.
//   - anything in between is refused. A half-configured mail server (SMTP_URL without
//     EMAIL_TRANSPORT=smtp, or the flag true with no transport) is almost always a typo, and
//     reading it as "verification off" would silently drop a guard the operator meant to have.
//   - EMAIL_TRANSPORT=console is refused, as it always was here: it prints every verification
//     link to this process's log, so nobody could verify and anybody reading the log could.
//
// `WEB_BASE_URL` is required and must be https in public mode whether or not verification is on:
// it is the public origin this deployment's links and pages are served from, and an http one sends
// live tokens (verification, reclaim, device approval) across the network in the clear.
func checkDeployment(raw string, guards publicGuards, fail func(string, ...any)) string {
	switch strings.ToLower(raw) {
	case "", DeploymentPrivate:
		return DeploymentPrivate
	case DeploymentPublic, DeploymentOfficial:
	default:
		fail("%s=%q must be %q, %q or %q", EnvDeployment, raw, DeploymentPrivate, DeploymentPublic, DeploymentOfficial)
		return DeploymentPrivate
	}
	why := fmt.Sprintf("%s=%s: registration is open to anyone who can reach it, so ", EnvDeployment, DeploymentPublic)
	if !guards.clerkOnly && !guards.altchaKeySet {
		fail("%s%s is required: every registration must carry a proof of work "+
			"(generate one with `openssl rand -hex 32`)", why, EnvAltchaHMACKey)
	}

	switch {
	case guards.clerkOnly:
		// Clerk owns registration and verification in this mode.
	case guards.emailTransportSet && guards.emailTransport == EmailTransportSMTP:
		// A mail server: verification is required. SMTP_URL and EMAIL_FROM were checked with the
		// transport, so a half-configured smtp one has already been refused by name.
		if !guards.requireEmailVerification {
			fail("%s%s must be true: with %s=%q configured, every account must prove it "+
				"controls its address", why, EnvRequireEmailVerification, EnvEmailTransport, EmailTransportSMTP)
		}
	case guards.emailTransportSet:
		fail("%s%s must be %q (with %s and %s), or unset to run without email verification: %q "+
			"only prints verification links to this service's log", why, EnvEmailTransport,
			EmailTransportSMTP, EnvSMTPURL, EnvEmailFrom, guards.emailTransport)
	case guards.smtpURLSet || guards.emailFromSet:
		fail("%s%s and %s name a mail server but %s is not %q: set it to use the server, or unset "+
			"both to run without email verification", why, EnvSMTPURL, EnvEmailFrom,
			EnvEmailTransport, EmailTransportSMTP)
	default:
		// Nothing configured: verification is off. A true flag with no transport was already
		// refused with the transport rule above, so requireEmailVerification is false here.
	}

	if guards.webBaseURL == "" {
		fail("%s%s is required: it is the public https origin of this deployment's pages and links",
			why, EnvWebBaseURL)
	} else if !strings.HasPrefix(strings.ToLower(guards.webBaseURL), "https://") {
		fail("%s%s must be https: it is the origin of every verification and reclaim link, and the "+
			"link carries a live token", why, EnvWebBaseURL)
	} else if host := placeholderHost(guards.webBaseURL); host != "" {
		fail("%s%s names %q, a placeholder: every link this deployment sends would point there",
			why, EnvWebBaseURL, host)
	}
	return strings.ToLower(raw)
}

// placeholderHost returns the host of raw when it is one no public deployment can be serving
// from -- a reserved example domain (RFC 2606) or loopback -- and "" otherwise. The template's own
// `https://relay.example.com` is the case this exists for: it passes every shape check.
func placeholderHost(raw string) string {
	parsed, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	host := strings.ToLower(parsed.Hostname())
	switch {
	case host == "localhost", strings.HasSuffix(host, ".localhost"),
		host == "127.0.0.1", host == "::1",
		strings.HasSuffix(host, ".example"), strings.HasSuffix(host, ".invalid"), strings.HasSuffix(host, ".test"):
		return host
	}
	for _, reserved := range []string{"example.com", "example.net", "example.org"} {
		if host == reserved || strings.HasSuffix(host, "."+reserved) {
			return host
		}
	}
	return ""
}
