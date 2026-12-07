package relay

import (
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
	"github.com/AlayaGear/gear-cadre/services/api/internal/schema"
	"github.com/AlayaGear/gear-cadre/services/api/internal/secrets"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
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
	// EnvJWKSFile points at a JWKS document on disk, and EnvJWKSURL at the endpoint that serves
	// one. **Exactly one** is required.
	//
	// The URL is the deployment default and the file is the escape hatch, which is the reverse
	// of how this started. Through the Go migration only the file existed, and the gap was named
	// here rather than hidden: a fetched key set needs a timeout, a cooldown, a cache and a
	// bound on all three, and none of that was in that slice. It is now -- see
	// `auth.RemoteKeySet`, which carries the numbers the TypeScript `createJwksResolver` used
	// and adds the body ceiling that one could not impose.
	//
	// What the file mode cost, and why the URL replaced it: nothing carried the document from
	// `cadre-api` to the relay, so `deploy/` grew a one-shot container to copy it into a shared
	// volume, and rotating `CADRE_API_SIGNING_KEY` became a `--force-recreate` of two services
	// rather than a key change. A verifier that can fetch its own keys notices a rotation on its
	// own; deployment glue never could.
	//
	// The file stays supported because two callers legitimately have a document and no endpoint:
	// the Rust integration tests under `crates/`, and CI's image smoke test.
	EnvJWKSFile = "CADRE_API_JWKS_FILE"
	// EnvGrantKey / EnvGrantKeyFile carry the relay's ed25519 grant key (issue #980): base64 of a
	// 32-byte seed or a 64-byte secret key. At most one may be set. **Unset turns the feature off**
	// -- the relay offers no grantee and re-seals nothing -- and a relay never generates one, since
	// an ephemeral key would leave every stored relay grant unopenable after a restart. Every node
	// of a multi-node relay must share it.
	EnvGrantKey     = "CADRE_RELAY_GRANT_KEY"
	EnvGrantKeyFile = "CADRE_RELAY_GRANT_KEY_FILE"
	EnvJWKSURL      = "CADRE_API_JWKS_URL"
	// EnvDatabaseURL is the read-only Postgres the lattice reads. Mutually exclusive with
	// EnvFixture.
	EnvDatabaseURL = "DATABASE_URL"
	// EnvFixture points at a JSON authorization fixture and is for tests only. See
	// FixtureStore.
	EnvFixture = "CADRE_RELAY_FIXTURE"

	// EnvEpochURL is the Postgres carrying `cadre-api`'s schema, from which §4.3's revocation
	// floor and the lifecycle outbox are read. Read-only, like everything else here.
	//
	// **Defaults to EnvDatabaseURL**, because today they are the same database -- one Postgres
	// with Prisma's `public` and `cadre-api`'s `api` beside it. A separate variable rather than
	// a hard-coded reuse, for two reasons that are not symmetrical:
	//
	//  1. The lattice and the floor are owned by different services, and the whole point of the
	//     migration is that they stop sharing an instance. When they split, this is the variable
	//     that moves and the lattice's does not.
	//  2. It is the only way to run the relay against a **fixture** lattice and a real floor,
	//     which is what the conformance suite does to prove revocation end to end without
	//     putting Prisma's 19-migration history into the test loop.
	//
	// Setting it while the store is a fixture is therefore legitimate. Setting it to a
	// *different* database than EnvDatabaseURL in production is not a shape this slice supports
	// beyond opening a second pool against it.
	EnvEpochURL = "CADRE_RELAY_EPOCH_URL"

	// EnvVisibilityInterval is how often a live socket's registry visibility is re-derived, as a
	// Go duration (`45s`, `2m`).
	//
	// Exposed because it is the one knob on a privacy/latency trade a deployment might reasonably
	// want to move: shorter bounds how long a removed workspace member keeps receiving that
	// workspace's registry events, longer costs fewer indexed lookups. relay/visibility.go has the
	// arithmetic. There is no way to turn it *off*: "never re-derive" is the defect this exists to
	// fix, and an operator who wants it can set an interval long enough to say so out loud.
	EnvVisibilityInterval = "CADRE_RELAY_VISIBILITY_INTERVAL"

	// EnvRedisURL turns this relay into one node of many: a `redis://` or `rediss://` DSN carrying
	// the pub/sub fan-out and the shared presence of cluster.go. Unset is a single-node relay, and
	// is the supported default rather than a degraded mode.
	//
	// # Why this is not `REDIS_URL`
	//
	// The TypeScript relay reads `REDIS_URL`, and config.go's stated posture is to share a variable
	// name "wherever the value is the same value". The *server* is plausibly the same server; the
	// **decision** is not. Two reasons, and the second is the one that settles it:
	//
	//  1. Running more than one node is a deployment decision with real consequences -- another
	//     dependency on the request path, another thing that can be down -- and it should be turned
	//     on deliberately. Reusing `REDIS_URL` would mean any .env that already configures the
	//     TypeScript relay silently switches the Go relay into cluster mode, including on a
	//     developer's machine.
	//  2. During the migration both relays may run against one Redis. They must not share a key
	//     space: the TypeScript tracker owns unprefixed `presence:*` keys with its own encoding, and
	//     a second writer with a different encoding in the same hash is a corrupt viewer list on
	//     both. EnvRedisPrefix keeps them apart, and a separate URL variable makes it possible to
	//     keep them on separate databases (`redis://host:6379/3`) or separate servers entirely.
	EnvRedisURL = "CADRE_RELAY_REDIS_URL"
	// EnvRedisPrefix namespaces every key this relay writes. Defaults to DefaultKeyPrefix, which is
	// already disjoint from the TypeScript relay's keys; the variable exists so two independent
	// deployments can share one Redis, which is a thing operators do.
	EnvRedisPrefix = "CADRE_RELAY_REDIS_PREFIX"
	// EnvNodeID names this node in the shared state and in the fan-out. Defaults to a hostname plus
	// randomness (relay.NewNodeID).
	//
	// Settable because an operator reading a `HGETALL` wants to recognise the members, and because
	// a scheduler that already has a stable per-replica identity may as well supply it. Two
	// processes must never share one -- see NewNodeID for what breaks -- which is why the default
	// is random rather than the hostname alone.
	EnvNodeID = "CADRE_RELAY_NODE_ID"

	// EnvSchema names the schema `cadre-api` owns and this relay reads. The same variable name
	// `cadre-api` reads, so one .env configures both -- a second spelling would be two services
	// disagreeing about where the floor lives while both look configured.
	EnvSchema = "CADRE_API_DB_SCHEMA"

	// The archive plane's object store. **The TypeScript relay's variable names, verbatim**, for
	// the reason at the top of this file: it is the same bucket, reached with the same credentials,
	// and one .env configures both relays. A second spelling would be the two of them writing
	// chunks to different buckets while both looked configured, which is a restore that finds half
	// a transcript.
	//
	// All four of key id, secret, bucket and (implicitly) region are needed together. Setting some
	// of them is refused rather than ignored -- see LoadConfig -- because the previous behaviour of
	// the TypeScript relay was to skip archive storage silently, and a one-line typo then turned
	// transcript archival off with no message anywhere.
	EnvS3Endpoint       = "S3_ENDPOINT"
	EnvS3PublicEndpoint = "S3_PUBLIC_ENDPOINT"
	EnvS3Region         = "S3_REGION"
	EnvS3AccessKey      = "S3_ACCESS_KEY_ID"
	EnvS3Secret         = "S3_SECRET_ACCESS_KEY"
	EnvS3Bucket         = "S3_BUCKET"
	// EnvS3SSE enables server-side encryption headers on presigned PUTs (`AES256` or `aws:kms`,
	// #169 §D Q2). Empty leaves SSE headers off (suitable for local Garage compose stacks).
	EnvS3SSE         = "S3_SSE"
	EnvS3SSEKMSKeyID = "S3_SSE_KMS_KEY_ID"
	// EnvArchiveURLTTL is how many seconds a presigned URL lives.
	EnvArchiveURLTTL = "ARCHIVE_URL_TTL"
	// EnvArchiveRawURLTTL is the presigned GET TTL for `raw` (plaintext) archive chunks (#169
	// decision 2), capped at 300s.
	EnvArchiveRawURLTTL = "CADRE_RELAY_ARCHIVE_RAW_URL_TTL_SECONDS"

	// EnvArchiveGC turns on §6's garbage collector: the unconfirmed-chunk sweep and the
	// `archiveRetentionDays` sweep. **Defaults to off, and the default is the feature.**
	//
	// # Why this one is prefixed where the four above are not
	//
	// EnvS3Bucket and its siblings are shared with the TypeScript relay because they name the same
	// bucket, and one .env must configure both. This variable is the opposite: it says *which
	// binary is doing the deleting*, and reusing a shared name would mean any .env that already
	// configures the TypeScript relay silently starts a second sweeper in this one. It is the same
	// argument EnvRedisURL makes at length -- a deployment decision with destructive consequences
	// has to be taken deliberately, in a variable that did not exist before.
	//
	// The migration sequences code and activation as separate steps for that reason: both relays
	// run side by side until the cutover, and this is switched on only once the TypeScript relay
	// is provably stopped. internal/relay/archive_gc.go argues what that flag does and does not
	// buy, and why two sweepers are duplicated work rather than corruption.
	//
	// Off is not silent: the startup line says retention is unenforced, and `/health` reports
	// `archivegc: "disabled"` and degrades -- the same treatment `orgbus` gets, and for the same
	// reason. A deployment that forgets to enable it after the cutover keeps every transcript
	// forever, and there is no other symptom.
	EnvArchiveGC = "CADRE_RELAY_ARCHIVE_GC"
	// EnvArchiveGCInterval is how often the sweeps run, in milliseconds. The TypeScript relay's
	// name and units, so one .env sets the same cadence on whichever binary is sweeping.
	EnvArchiveGCInterval = "ARCHIVE_GC_INTERVAL_MS"
	// EnvArchiveUnconfirmedTTL is how long an unconfirmed chunk slot survives, in milliseconds.
	// Also the TypeScript relay's name and units.
	EnvArchiveUnconfirmedTTL = "ARCHIVE_UNCONFIRMED_TTL_MS"

	// The per-client request limiter (internal/ratelimit), which this relay puts in front of its
	// REST surface. Prefixed, because the *policy* is per service: `cadre-api` serves the
	// credential routes and this binary serves the archive control plane, and one number need not
	// fit both. There is only a global bucket here -- see RateLimit for why this binary has no
	// credential bucket.
	EnvRateLimitMax    = "CADRE_RELAY_RATE_LIMIT_MAX"
	EnvRateLimitWindow = "CADRE_RELAY_RATE_LIMIT_WINDOW"
	// EnvTrustProxy is the TypeScript relay's own `TRUST_PROXY`, **unprefixed on purpose** where
	// the two knobs above are prefixed, and `cadre-api` reads the same name.
	//
	// It states one fact about the deployment -- whether a proxy sits in front of this origin --
	// and §3.2 puts every service behind one Caddy, so there is one answer. Two spellings would
	// let a deployment say "yes" to one service and "no" to another, which nobody means: it
	// produces one process keying its limiter on the real client and another keying every request
	// in the deployment on Caddy's container address. deploy/docker-compose.yml already sets it.
	EnvTrustProxy = "TRUST_PROXY"

	// The connection cap on the WebSocket ingress (sockets.go, #747): unauthenticated sockets per
	// client address, all sockets per client address, and all sockets on this node. Each defaults
	// (DefaultMaxPendingSocketsPerClient and friends) and has no "unlimited".
	EnvMaxPendingSocketsPerIP = "CADRE_RELAY_MAX_PENDING_SOCKETS_PER_IP"
	EnvMaxSocketsPerIP        = "CADRE_RELAY_MAX_SOCKETS_PER_IP"
	EnvMaxSockets             = "CADRE_RELAY_MAX_SOCKETS"

	// EnvMaxRunningSessionsPerMachine is the soft quota on one machine's running sessions (#747).
	EnvMaxRunningSessionsPerMachine = "CADRE_RELAY_MAX_RUNNING_SESSIONS_PER_MACHINE"

	DefaultAddr            = "127.0.0.1:8790"
	DefaultUserAudience    = "cadre-relay"
	DefaultMachineAudience = "cadre-relay-uplink"
	// DefaultS3Region and DefaultArchiveURLTTL are `config.ts`'s DEFAULT_S3_REGION and
	// DEFAULT_ARCHIVE_URL_TTL. Both relays must mint URLs with the same lifetime, because a daemon
	// plans its upload against the `ttlSeconds` it is told.
	DefaultS3Region      = "us-east-1"
	DefaultArchiveURLTTL = 300
	// DefaultSchema is what EnvSchema falls back to.
	//
	// `cadre-api` deliberately gives this variable *no* default -- a wrong schema there is DDL
	// in the wrong place. Here nothing is created and nothing is written, and the cost of a
	// missing default is a relay that will not start over a value that has only ever had one
	// value, so this one defaults and logs what it resolved.
	DefaultSchema = "api"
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
	// JWKSURL is the endpoint to fetch the key set from, and is empty exactly when JWKS is
	// populated: LoadConfig requires one of the two and refuses both. Non-empty means the
	// binary builds an auth.RemoteKeySet, which refreshes, rather than a static auth.KeySet.
	JWKSURL string
	// PlaintextJWKS records that CADRE_API_JWKS_ALLOW_PLAINTEXT permitted an http:// endpoint
	// off loopback. Carried onto the struct only so the startup line can say it: a relay whose
	// trust anchor is unauthenticated must not read the same as one whose is not.
	PlaintextJWKS bool
	// DatabaseURL is empty when FixturePath is set, and carries a password when it is not:
	// never logged, never quoted into an error.
	DatabaseURL string
	FixturePath string
	// EpochURL is the database §4.3's floor and the lifecycle outbox are read from, already
	// defaulted to DatabaseURL. Empty means **no floor is enforced**, which is reachable only
	// with a fixture store; see LoadConfig.
	EpochURL string
	// Schema is the schema `cadre-api` owns, validated as a bare identifier that is not
	// `public` -- it is interpolated into every query against those tables.
	Schema string
	// VisibilityInterval is how often a live socket's visibility rooms are re-derived, already
	// defaulted to DefaultVisibilityInterval. Always positive.
	VisibilityInterval time.Duration
	// GrantKey is the relay's key-grant identity (issue #980), nil when the feature is off.
	// Never logged.
	GrantKey *GrantKey
	// RedisURL is empty for a single-node relay. Carries a password when it is not: never logged,
	// never quoted into an error -- the same rule DatabaseURL follows.
	RedisURL string
	// RedisPrefix is already defaulted to DefaultKeyPrefix, and is safe to log.
	RedisPrefix string
	// NodeID is already defaulted to a fresh NewNodeID, and is safe to log -- it is on every
	// fan-out message anyway.
	NodeID string
	// Archive is nil when no object store is configured, which is a **supported** deployment: the
	// relay then serves seven of the nine archive routes and answers 409 `archive storage not
	// configured` to the two that mint URLs, exactly as the TypeScript relay does with
	// `deps.archive === undefined`. `SecretAccessKey` is a credential: never logged, never quoted
	// into an error, the same rule DatabaseURL follows.
	Archive *ArchiveS3Config
	// ArchiveGC is whether this relay runs §6's sweeps. **False unless EnvArchiveGC says
	// otherwise**, and false is reported by both the startup line and `/health` rather than being
	// left to look like a deployment with nothing to sweep.
	ArchiveGC bool
	// ArchiveGCInterval and ArchiveUnconfirmedTTL are always positive, defaulted to
	// DefaultArchiveGCInterval and DefaultArchiveUnconfirmedTTL. Meaningful only when ArchiveGC is
	// true, and validated either way so a typo is found at boot rather than at the cutover.
	ArchiveGCInterval     time.Duration
	ArchiveUnconfirmedTTL time.Duration
	// RateLimit is the per-client bound on this relay's REST surface, defaulted to the TypeScript
	// relay's 100/minute. The WebSocket ingress and `/health` are exempt: see ExemptPaths.
	RateLimit ratelimit.Policy
	// TrustProxy decides whether `X-Forwarded-For` may name the rate-limit bucket. **Defaults to
	// trusting nothing**, which is the TypeScript relay's default and the safe direction in both
	// topologies -- see ratelimit.Trust.
	TrustProxy ratelimit.Trust
	// Sockets is the connection cap on the WebSocket ingress, every field already defaulted.
	Sockets SocketLimits
	// MaxRunningSessionsPerMachine is the running-session quota, already defaulted.
	MaxRunningSessionsPerMachine int
	// Ice is what `GET /ice-servers` publishes. The zero value is a supported deployment -- an
	// empty server list, which a client reads as "host candidates only" -- so nothing here is
	// required. `TurnSecret` is a credential: never logged, never quoted into an error, the same
	// rule DatabaseURL follows. See ice.go.
	Ice IceConfig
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
	var plaintextJWKS bool
	jwksPath := read(EnvJWKSFile)
	jwksURL := read(EnvJWKSURL)
	switch {
	case jwksPath == "" && jwksURL == "":
		fail("%s or %s is required: one names the JWKS document cadre-api publishes and the "+
			"other the endpoint serving it, and without either no token could ever verify",
			EnvJWKSURL, EnvJWKSFile)
	case jwksPath != "" && jwksURL != "":
		// Two sources are two answers to "which keys does this relay trust". Preferring one
		// silently is how a stale file keeps a retired key verifying after a rotation.
		fail("%s and %s are both set; set exactly one so there is no question which key set is live",
			EnvJWKSURL, EnvJWKSFile)
	case jwksURL != "":
		allowPlaintext, err := parseBool(read(EnvAllowPlaintextJWKS))
		if read(EnvAllowPlaintextJWKS) != "" && err != nil {
			fail("%s=%q is not a boolean", EnvAllowPlaintextJWKS, read(EnvAllowPlaintextJWKS))
		}
		validateJWKSURL(jwksURL, allowPlaintext, fail)
		plaintextJWKS = allowPlaintext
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

	// The floor's database defaults to the lattice's, so a production deployment gets §4.3's
	// revocation without configuring anything: setting DATABASE_URL is setting it. The only way
	// to end up with no floor is a fixture store and no override, which is the test shape --
	// and cmd/cadre-relay says so on its startup line rather than starting quietly.
	epochURL := read(EnvEpochURL)
	if epochURL == "" {
		epochURL = databaseURL
	}

	// A value that is set at all must be valid, and must be positive: `0s` reads as "disabled",
	// which this is not, and a negative one is a typo that would otherwise become a ticker panic.
	visibilityInterval := DefaultVisibilityInterval
	if raw := read(EnvVisibilityInterval); raw != "" {
		parsed, err := time.ParseDuration(raw)
		switch {
		case err != nil:
			fail("%s=%q is not a duration (%v); use a Go duration such as 45s or 2m",
				EnvVisibilityInterval, raw, err)
		case parsed <= 0:
			fail("%s=%q must be positive: re-derivation cannot be switched off, because never "+
				"re-deriving is the defect it exists to fix", EnvVisibilityInterval, raw)
		default:
			visibilityInterval = parsed
		}
	}

	// A value that is set at all must be valid. The scheme is checked here rather than left to
	// go-redis so the failure names the variable, and so a `http://` typo -- which ParseURL would
	// reject with a message about a URL this file must not print -- is caught with the rest of the
	// configuration instead of at connect time.
	redisURL := read(EnvRedisURL)
	if redisURL != "" && !strings.HasPrefix(redisURL, "redis://") && !strings.HasPrefix(redisURL, "rediss://") {
		fail("%s must be a redis:// or rediss:// URL (the value is not shown, it may carry a password)",
			EnvRedisURL)
	}
	redisPrefix := read(EnvRedisPrefix)
	if redisPrefix == "" {
		redisPrefix = DefaultKeyPrefix
	}
	nodeID := sanitiseNodeID(read(EnvNodeID))
	if read(EnvNodeID) == "" {
		nodeID = NewNodeID()
	}

	schemaName := read(EnvSchema)
	if schemaName == "" {
		schemaName = DefaultSchema
	}
	if err := schema.Validate(schemaName); err != nil {
		fail("%s=%q is unusable: it %v", EnvSchema, schemaName, err)
	}

	archive := loadArchiveConfig(read, fail)
	archiveGC, gcInterval, unconfirmedTTL := loadArchiveGCConfig(read, fail, archive != nil)

	// The per-client request bound. Defaulted rather than required, and the defaults are the
	// TypeScript relay's, so the protection survives that relay's deletion without any deployment
	// having to learn it existed. The grammar is internal/ratelimit's rather than this file's,
	// because `cadre-api` reads the same two shapes and one parser is what stops a value being
	// accepted by one service and refused by the other.
	rateLimit, rateProblems := ratelimit.ParsePolicy(
		EnvRateLimitMax, read(EnvRateLimitMax), EnvRateLimitWindow, read(EnvRateLimitWindow),
		ratelimit.Policy{Max: ratelimit.DefaultMax, Window: ratelimit.DefaultWindow})
	problems = append(problems, rateProblems...)
	trustProxy, trustProblems := ratelimit.ParseTrust(EnvTrustProxy, read(EnvTrustProxy))
	problems = append(problems, trustProblems...)

	ice := loadIceConfig(read, fail)
	grantKey := loadGrantKey(read, fail)

	// Placeholder and weak secrets are refused here rather than trusted to the operator (#748):
	// `deploy/.env.example` ships a value for each of these, and a stack brought up from an
	// unedited copy used to run on them without a word. internal/secrets says what counts as
	// weak, why loopback DSNs are exempt, and why no message quotes a value.
	for _, problem := range []string{
		secrets.CheckPostgresPassword(EnvDatabaseURL, databaseURL, secrets.MinPassword),
		secrets.CheckURLPassword(EnvRedisURL, redisURL, secrets.MinPassword),
		secrets.Check(EnvS3Secret, read(EnvS3Secret), secrets.MinPassword),
		secrets.Check(EnvTurnSecret, ice.TurnSecret, secrets.MinHMAC),
	} {
		if problem != "" {
			fail("%s", problem)
		}
	}
	if epochURL != databaseURL {
		if problem := secrets.CheckPostgresPassword(EnvEpochURL, epochURL, secrets.MinPassword); problem != "" {
			fail("%s", problem)
		}
	}

	// Read as stated (zero = unset), checked only where *both* halves of a pair were stated, then
	// defaulted: an unset inner bound is clamped to an explicit outer one by WithDefaults, so
	// tightening only the node ceiling works rather than failing on a default nobody chose.
	stated := SocketLimits{
		PendingPerClient: readPositiveInt(read, fail, EnvMaxPendingSocketsPerIP),
		PerClient:        readPositiveInt(read, fail, EnvMaxSocketsPerIP),
		Total:            readPositiveInt(read, fail, EnvMaxSockets),
	}
	if stated.PendingPerClient > 0 && stated.PerClient > 0 && stated.PendingPerClient > stated.PerClient {
		fail("%s=%d exceeds %s=%d: a client's unauthenticated sockets are a subset of all its sockets",
			EnvMaxPendingSocketsPerIP, stated.PendingPerClient, EnvMaxSocketsPerIP, stated.PerClient)
	}
	if stated.PerClient > 0 && stated.Total > 0 && stated.PerClient > stated.Total {
		fail("%s=%d exceeds %s=%d: one address cannot hold more sockets than the node admits",
			EnvMaxSocketsPerIP, stated.PerClient, EnvMaxSockets, stated.Total)
	}
	if stated.PendingPerClient > 0 && stated.PerClient == 0 && stated.Total > 0 && stated.PendingPerClient > stated.Total {
		fail("%s=%d exceeds %s=%d: one address cannot hold more sockets than the node admits",
			EnvMaxPendingSocketsPerIP, stated.PendingPerClient, EnvMaxSockets, stated.Total)
	}
	sockets := stated.WithDefaults()
	maxRunningSessions := readPositiveInt(read, fail, EnvMaxRunningSessionsPerMachine)
	if maxRunningSessions == 0 {
		maxRunningSessions = DefaultMaxRunningSessionsPerMachine
	}

	if len(problems) > 0 {
		return nil, &ConfigError{Problems: problems}
	}
	return &ServiceConfig{
		Addr: addr, Issuer: issuer,
		UserAudience: userAudience, MachineAudience: machineAudience,
		JWKS: jwks, JWKSURL: jwksURL, PlaintextJWKS: plaintextJWKS, DatabaseURL: databaseURL, FixturePath: fixturePath,
		EpochURL: epochURL, Schema: schemaName,
		VisibilityInterval: visibilityInterval,
		RedisURL:           redisURL, RedisPrefix: redisPrefix, NodeID: nodeID,
		Archive:               archive,
		ArchiveGC:             archiveGC,
		ArchiveGCInterval:     gcInterval,
		ArchiveUnconfirmedTTL: unconfirmedTTL,
		RateLimit:             rateLimit, TrustProxy: trustProxy,
		Sockets: sockets, MaxRunningSessionsPerMachine: maxRunningSessions,
		Ice: ice, GrantKey: grantKey,
	}, nil
}

// loadGrantKey resolves EnvGrantKey / EnvGrantKeyFile. Nil when neither is set. Problems never quote
// the value: it is a private key.
func loadGrantKey(read func(string) string, fail func(string, ...any)) *GrantKey {
	inline, path := read(EnvGrantKey), read(EnvGrantKeyFile)
	switch {
	case inline == "" && path == "":
		return nil
	case inline != "" && path != "":
		fail("%s and %s are both set; set exactly one", EnvGrantKey, EnvGrantKeyFile)
		return nil
	}
	value := inline
	name := EnvGrantKey
	if path != "" {
		name = EnvGrantKeyFile
		contents, err := os.ReadFile(path)
		if err != nil {
			fail("%s=%q cannot be read: %v", EnvGrantKeyFile, path, err)
			return nil
		}
		value = strings.TrimSpace(string(contents))
	}
	key, err := ParseGrantKey(value)
	if err != nil {
		fail("%s is unusable: %v", name, err)
		return nil
	}
	return key
}

// loadArchiveGCConfig resolves the sweep's switch and its two durations.
//
// # Enabling it without an object store is refused
//
// The sweep deletes an archive's objects and *then* its row, because the row is the only record of
// where those objects live. A relay with no bucket configured cannot do the first half, so
// enabling it there would delete rows and strand every object they named -- permanently, since
// nothing afterwards can name them. `gc.ts` tolerates exactly that configuration (`storage`
// undefined, rows deleted anyway); this refuses it at boot, where an operator can still fix it.
//
// # Milliseconds, and validated even when the sweep is off
//
// The units are the TypeScript relay's, so one .env means one cadence. Both are checked whether or
// not the sweep is enabled: a typo found at the cutover is a typo found at the worst moment, and
// the whole point of the flag is that the day it is flipped is a day nothing else changes.
func loadArchiveGCConfig(read func(string) string, fail func(string, ...any), haveStorage bool) (bool, time.Duration, time.Duration) {
	enabled := false
	if raw := read(EnvArchiveGC); raw != "" {
		parsed, err := parseBool(raw)
		if err != nil {
			fail("%s=%q is not a boolean; use true or false", EnvArchiveGC, raw)
		} else {
			enabled = parsed
		}
	}
	if enabled && !haveStorage {
		fail("%s is on but no object store is configured (%s, %s, %s). The sweep deletes an "+
			"archive's objects before its row, because the row is the only record of where those "+
			"objects are; running it with no bucket would delete the rows and strand the "+
			"ciphertext where no later sweep can find it",
			EnvArchiveGC, EnvS3AccessKey, EnvS3Secret, EnvS3Bucket)
	}

	interval := readMillis(read, fail, EnvArchiveGCInterval, DefaultArchiveGCInterval, time.Second)
	// A floor of one second on the interval, and one minute on the TTL. Neither is arbitrary: a
	// mistyped `ARCHIVE_GC_INTERVAL_MS=1` is a sweep hammering Postgres in a loop, and a mistyped
	// TTL short enough to catch a live upload deletes the object a writer is still PUTting.
	ttl := readMillis(read, fail, EnvArchiveUnconfirmedTTL, DefaultArchiveUnconfirmedTTL, time.Minute)
	return enabled, interval, ttl
}

// readMillis parses a millisecond count with a floor, or reports the default.
//
// No ceiling, where `config.ts` caps both at MAX_TIMER_MS: that cap exists because `setInterval`
// holds its delay in a 32-bit int and *silently clamps* a larger one to 1ms, turning an
// "every 30 days" sweep into a continuous one. `time.Ticker` takes an int64 duration and has no
// such cliff, so the cap would be a limitation transcribed from another runtime's bug.
func readMillis(read func(string) string, fail func(string, ...any), name string, fallback, floor time.Duration) time.Duration {
	raw := read(name)
	if raw == "" {
		return fallback
	}
	millis, err := strconv.Atoi(raw)
	switch {
	case err != nil:
		fail("%s=%q is not a whole number of milliseconds", name, raw)
	case millis < 0 || int64(millis) > int64(^uint64(0)>>1)/int64(time.Millisecond):
		fail("%s=%q is outside the supported duration range", name, raw)
	case time.Duration(millis)*time.Millisecond < floor:
		fail("%s=%s is below the floor of %s; a value that small is a typo whose effect is a "+
			"sweep that never stops running", name, raw, floor)
	default:
		return time.Duration(millis) * time.Millisecond
	}
	return fallback
}

// parseBool is the vocabulary an operator writing a compose file expects, rather than
// `strconv.ParseBool`'s.
//
// `strconv.ParseBool` accepts `1`, `t`, `T`, `TRUE`, `true`, `True` and their negatives, and
// refuses `yes`, `on` and `off` -- which are exactly the spellings a YAML-shaped environment
// invites. Refusing them is right (a value nobody can be sure of is worse than an error), and so
// is accepting them here: the alternative is a `yes` that reads as a configuration error at boot
// for a deployment that meant the obvious thing.
func parseBool(raw string) (bool, error) {
	switch strings.ToLower(raw) {
	case "1", "t", "true", "yes", "y", "on":
		return true, nil
	case "0", "f", "false", "no", "n", "off":
		return false, nil
	default:
		return false, fmt.Errorf("%q is not a boolean", raw)
	}
}

// loadArchiveConfig resolves the object store, or reports nil for a relay that has none.
//
// # Partly configured is a failure, not a silent skip
//
// `config.ts` learned this the hard way and the reasoning is transplanted rather than re-derived:
// the relay used to skip archive storage whenever any part of it was missing, so a one-line typo
// in the access key turned transcript archival off with no message anywhere -- and the symptom, an
// archive that never grows, looks identical to an idle session. Either all three of key id, secret
// and bucket are set, or none of them are.
func loadArchiveConfig(read func(string) string, fail func(string, ...any)) *ArchiveS3Config {
	endpoint := read(EnvS3Endpoint)
	publicEndpoint := read(EnvS3PublicEndpoint)
	accessKey := read(EnvS3AccessKey)
	secret := read(EnvS3Secret)
	bucket := read(EnvS3Bucket)
	sse := read(EnvS3SSE)
	sseKMSKeyID := read(EnvS3SSEKMSKeyID)

	present := 0
	missing := []string{}
	for _, part := range []struct {
		name  string
		value string
	}{{EnvS3AccessKey, accessKey}, {EnvS3Secret, secret}, {EnvS3Bucket, bucket}} {
		if part.value == "" {
			missing = append(missing, part.name)
			continue
		}
		present++
	}
	if present == 0 {
		return nil
	}
	if len(missing) > 0 {
		fail("archive storage is partly configured: %s missing. Set all of %s, %s, %s, or none of them",
			strings.Join(missing, ", "), EnvS3AccessKey, EnvS3Secret, EnvS3Bucket)
		return nil
	}
	if endpoint != "" {
		parsed, err := url.Parse(endpoint)
		// URL parse errors can include the original value, including user information.
		if err != nil || parsed.Hostname() == "" || (parsed.Scheme != "http" && parsed.Scheme != "https") {
			fail("%s must be an HTTP or HTTPS URL with a host (value omitted)", EnvS3Endpoint)
			return nil
		}
		if parsed.User != nil {
			fail("%s must not include URL credentials (value omitted)", EnvS3Endpoint)
			return nil
		}
	}
	if publicEndpoint != "" {
		if _, err := publicOrigin(publicEndpoint); err != nil {
			fail("%s: %v", EnvS3PublicEndpoint, err)
			return nil
		}
	}
	if sse != "" && sse != "AES256" && sse != "aws:kms" {
		fail("%s=%q must be AES256 or aws:kms", EnvS3SSE, sse)
		return nil
	}
	if sseKMSKeyID != "" && sse != "aws:kms" {
		fail("%s requires %s=aws:kms", EnvS3SSEKMSKeyID, EnvS3SSE)
		return nil
	}

	region := read(EnvS3Region)
	if region == "" {
		region = DefaultS3Region
	}
	ttl := DefaultArchiveURLTTL
	if raw := read(EnvArchiveURLTTL); raw != "" {
		parsed, err := strconv.Atoi(raw)
		switch {
		case err != nil:
			fail("%s=%q is not a number of seconds", EnvArchiveURLTTL, raw)
			return nil
		case parsed <= 0 || parsed > maxPresignTTLSeconds:
			// The ceiling is SigV4's own. A URL past it is refused by the object store, which is
			// worse than a configuration error: it is minted, handed to a daemon, and fails there.
			fail("%s=%d must be between 1 and %d seconds", EnvArchiveURLTTL, parsed, maxPresignTTLSeconds)
			return nil
		default:
			ttl = parsed
		}
	}
	rawTTL := DefaultArchiveRawURLTTL
	if ttl < rawTTL {
		rawTTL = ttl
	}
	if raw := read(EnvArchiveRawURLTTL); raw != "" {
		parsed, err := strconv.Atoi(raw)
		switch {
		case err != nil:
			fail("%s=%q is not a number of seconds", EnvArchiveRawURLTTL, raw)
			return nil
		case parsed <= 0 || parsed > maxRawPresignTTLSeconds:
			fail("%s=%d must be between 1 and %d seconds", EnvArchiveRawURLTTL, parsed, maxRawPresignTTLSeconds)
			return nil
		default:
			rawTTL = parsed
		}
	}
	return &ArchiveS3Config{
		Endpoint: endpoint, PublicEndpoint: publicEndpoint, Region: region, AccessKeyID: accessKey,
		SecretAccessKey: secret, Bucket: bucket, URLTTLSeconds: ttl, RawURLTTLSeconds: rawTTL,
		SSEAlgorithm: sse, SSEKMSKeyID: sseKMSKeyID,
	}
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

// loopbackJWKSHosts are the hosts for which plaintext carries no risk, because for them there is
// no network path to be on. `::1` unbracketed: url.Hostname strips the brackets a URL carries.
var loopbackJWKSHosts = map[string]bool{"localhost": true, "127.0.0.1": true, "::1": true}

// EnvAllowPlaintextJWKS permits `http://` to a non-loopback host, and exists because the compose
// stack legitimately needs it: both services sit on one private bridge network with no published
// ports, and the relay reaches `http://cadre-api:8788`.
//
// It is a **variable rather than a rule about the hostname**, and that is the second design here
// rather than the first. The first tried to infer privacy - allow plaintext for any single-label
// name, on the theory that `cadre-api` cannot be resolved by public DNS while `api.example.com`
// can. An independent review took it apart and measurement agreed: a DNS search suffix can expand
// a single-label name onto a real network, and `http://[fe80::1%25eth0]/` reaches a link-local
// address while parsing as a hostname with no dot and no `net.ParseIP` match - so the inference
// admitted exactly the case it was meant to exclude.
//
// Inferring a security property from a string was the mistake. The deployment knows whether its
// network is private and nothing in this process can; so the deployment says so, in one place, in
// a value that shows up in `docker compose config` and in a review of the .env. The startup line
// says it too, because a relay trusting a plaintext trust anchor should not look like one that is
// not.
const EnvAllowPlaintextJWKS = "CADRE_API_JWKS_ALLOW_PLAINTEXT"

func validateJWKSURL(raw string, allowPlaintext bool, fail func(string, ...any)) {
	parsed, err := url.Parse(raw)
	if err != nil {
		// The parser's error is **not** included, and that is not fussiness: `url.Parse` quotes
		// the whole input back, so a malformed URL carrying credentials would reproduce them in
		// a message that goes to the log. Measured - a bad escape in
		// `https://user:hunter2@host/` yields an error containing `hunter2`.
		fail("%s is not a URL", EnvJWKSURL)
		return
	}
	if parsed.User != nil {
		fail("%s must not carry credentials in the URL: a JWKS is public, and the URL is "+
			"written to the relay's startup log", EnvJWKSURL)
		return
	}
	host := parsed.Hostname()
	if host == "" {
		fail("%s names no host", EnvJWKSURL)
		return
	}
	if parsed.Scheme == "https" {
		return
	}
	if parsed.Scheme == "http" && (loopbackJWKSHosts[host] || allowPlaintext) {
		return
	}
	fail("%s must use https:// (http:// is allowed for loopback, or anywhere if %s=true): the "+
		"JWKS endpoint is the trust anchor for every token this relay accepts, so over "+
		"plaintext anyone on the path substitutes the signing key and no other check here "+
		"would notice", EnvJWKSURL, EnvAllowPlaintextJWKS)
}

// readPositiveInt reads one bound -- a connection cap or a quota: a positive integer, or 0 when
// unset (the caller's "take the default"). Zero and negative values are refused rather than read as "unlimited", for
// ratelimit.ParsePolicy's reason.
func readPositiveInt(read func(string) string, fail func(string, ...any), name string) int {
	raw := read(name)
	if raw == "" {
		return 0
	}
	parsed, err := strconv.Atoi(raw)
	if err != nil || parsed <= 0 {
		fail("%s=%q is not a positive integer (a connection cap or a quota). There is deliberately no way to disable this bound: "+
			"one that a digit can switch off gets switched off during an incident and stays off", name, raw)
		return 0
	}
	return parsed
}
