// Package registry is the plugin registry service: the store, the routes and the publish path
// behind `cmd/cadre-registry` (plugin-packages design §4).
//
// The binary parses the configuration below, migrates its schema, proves it can reach its database
// and its bucket, answers `/health`, and serves §4.3's ten routes under RoutePrefix. The pieces are
// one file per concern: config here, store.go for every query, publish.go for the archive path,
// catalog.go for the wire shapes, auth.go for who may act, routes.go for the mux.
//
// # Why this lives in the same module as cadre-api and cadre-relay
//
// `internal/auth`, `internal/db`, `internal/ratelimit` and the S3 signer are all `internal/`, and
// Go's internal rule keys on the import path: a module of its own could not import any of them
// without either duplicating the token verifier or lifting it into a third module. The same
// argument `cmd/cadre-relay/main.go:25-28` records for the relay, reached again for the same
// reason. A third `cmd/`, not a third module.
package registry

import (
	"fmt"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"

	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
	"github.com/AlayaGear/gear-cadre/services/api/internal/relay"
	"github.com/AlayaGear/gear-cadre/services/api/internal/schema"
)

// Configuration for `cmd/cadre-registry`, resolved from the environment once at startup.
//
// The posture is internal/config's and internal/relay's, for the reason both state: a value the
// service cannot invent is required, a value that is set at all must be valid, and **every**
// problem is collected before failing, because reporting only the first turns fixing a fresh .env
// into one restart per typo.
//
// Variable names are **shared with the other two services wherever the value is the same value**,
// which is why half the constants below are aliases of `internal/relay`'s rather than new
// spellings. One .env configures all three; a second spelling for the issuer, the proxy posture or
// the object store's credentials would be two services that disagree about it while both look
// configured. What is prefixed `CADRE_REGISTRY_` is what this binary decides for itself: its
// address, its schema, its URL lifetime and its rate limit.

const (
	// EnvAddr is the listen address. Defaults to DefaultAddr.
	EnvAddr = "CADRE_REGISTRY_ADDR"

	// EnvSchema names the Postgres schema this service owns, and is **required with no default**.
	//
	// The one variable here that gets `cadre-api`'s treatment rather than the relay's, and the
	// asymmetry is the whole point. The relay defaults `CADRE_API_DB_SCHEMA` because it creates
	// nothing and writes nothing there, so the cost of a missing default is a relay that will not
	// start over a value with one possible answer. This binary runs **DDL**: it applies
	// `migrations/registry` on every boot. A default is therefore how a service ends up creating
	// its tables in a schema somebody else owns -- silently, once, at 3am -- and there is no value
	// this process could invent that anyone could check afterwards.
	EnvSchema = "CADRE_REGISTRY_DB_SCHEMA"

	// EnvBucket is the object store bucket plugin archives and icons live in (§4.1). Required,
	// with no default: the dev stack's `cadre-plugins` belongs in a compose file, and a constant
	// here would send a misconfigured deployment's packages into whichever bucket it named.
	//
	// Its own variable rather than the relay's `S3_BUCKET`, because it is a **different bucket**
	// reached with the same credentials: the archives bucket holds end-to-end-encrypted transcript
	// chunks under a lifecycle policy of its own, and plugin archives are public artefacts nothing
	// sweeps. One name for both would put them in one lifecycle rule.
	EnvBucket = "S3_REGISTRY_BUCKET"

	// EnvURLTTL is how many seconds a presigned download URL lives.
	//
	// Prefixed where the object store's other four variables are shared, because this one is a
	// *policy* rather than an address: `ARCHIVE_URL_TTL` is how long a daemon has to upload a
	// transcript chunk, and this is how long a browser or a daemon has to fetch a plugin archive.
	// Same default, separate knobs.
	EnvURLTTL = "CADRE_REGISTRY_URL_TTL"

	// EnvAPIBaseURL is where `cadre-api` is reachable (`https://api.cadre.dev`,
	// `http://cadre-api:8788`). The JWKS endpoint is derived from it -- see JWKSPath.
	//
	// A base URL where the relay reads a full `CADRE_API_JWKS_URL`, and the difference is worth
	// stating rather than hiding: the relay needs exactly one document from `cadre-api` and names
	// it, while this service is being pointed at the *service*. Deriving the well-known path from
	// a base URL means a second api-side endpoint costs no new variable, and it makes the two
	// deployments' .env files say the same thing about where `cadre-api` is.
	EnvAPIBaseURL = "CADRE_API_BASE_URL"

	// The per-client request bound. Prefixed for the reason the relay prefixes its own: the policy
	// is per service, and a number that fits the credential routes need not fit a registry serving
	// archive downloads.
	EnvRateLimitMax    = "CADRE_REGISTRY_RATE_LIMIT_MAX"
	EnvRateLimitWindow = "CADRE_REGISTRY_RATE_LIMIT_WINDOW"

	// The rest are the relay's variables, aliased rather than respelled. See the header.
	EnvIssuer             = relay.EnvIssuer
	EnvUserAudience       = relay.EnvUserAudience
	EnvMachineAudience    = relay.EnvMachineAudience
	EnvDatabaseURL        = relay.EnvDatabaseURL
	EnvAPISchema          = relay.EnvSchema
	EnvAllowPlaintextJWKS = relay.EnvAllowPlaintextJWKS
	EnvS3Endpoint         = relay.EnvS3Endpoint
	EnvS3Region           = relay.EnvS3Region
	EnvS3AccessKey        = relay.EnvS3AccessKey
	EnvS3Secret           = relay.EnvS3Secret
	// EnvS3PublicEndpoint is the origin a client reaches the object store at, for the URLs the
	// download and icon routes redirect to. Registry-only: the relay's archive URLs could use the
	// same setting (relay.ArchiveS3Config.PublicEndpoint), but archives are off and the relay does
	// not read it.
	EnvS3PublicEndpoint = "S3_PUBLIC_ENDPOINT"
	EnvTrustProxy       = relay.EnvTrustProxy
)

const (
	// DefaultAddr is §4.1's port, bound on every interface rather than on loopback: this service
	// is only ever reached from another container (Caddy), where the relay's loopback default
	// would refuse every request.
	DefaultAddr = ":8792"

	// DefaultAPISchema, DefaultUserAudience and DefaultMachineAudience are the relay's, because
	// they describe the same deployment. §4.4 in particular requires the *relay's* user audience:
	// `cadre plugin publish` mints its bearer with `RelayRest::authenticate`, so an audience of
	// this service's own would refuse every token the CLI can produce.
	DefaultAPISchema       = relay.DefaultSchema
	DefaultUserAudience    = relay.DefaultUserAudience
	DefaultMachineAudience = relay.DefaultMachineAudience

	// DefaultS3Region and DefaultURLTTLSeconds are the relay's values, so a deployment that sets
	// neither gets the same behaviour from both services.
	DefaultS3Region      = relay.DefaultS3Region
	DefaultURLTTLSeconds = relay.DefaultArchiveURLTTL

	// JWKSPath is where `cadre-api` publishes its key set (internal/server/server.go). A constant
	// rather than a variable: it is a well-known path fixed by that service's own routing, so a
	// knob here would only be a way to point this one at the wrong document.
	JWKSPath = "/.well-known/jwks.json"

	// maxPresignTTLSeconds is SigV4's ceiling on `X-Amz-Expires`, seven days. Checked here as well
	// as in NewS3ArchiveStorage so the refusal names the variable rather than arriving as a
	// constructor error at boot.
	maxPresignTTLSeconds = 7 * 24 * 60 * 60
)

// ServiceConfig is a validated configuration.
//
// Never log this struct field by field: use String(), which is the only rendering that has been
// checked against a password. See TestConfigStringNeverPrintsACredential.
type ServiceConfig struct {
	Addr string
	// Schema is the schema this service owns and migrates. Validated as a bare identifier that is
	// neither `public` nor a system schema -- it is interpolated into DDL, so the validation is the
	// injection defence rather than a tidiness rule.
	Schema string
	// APISchema is `cadre-api`'s schema, from which the revocation floor is read. Read-only from
	// here; nothing in this service ever writes to it.
	APISchema string
	// DatabaseURL carries a password: never logged, never quoted into an error. String() renders
	// it through redactDSN.
	DatabaseURL string

	Issuer          string
	UserAudience    string
	MachineAudience string
	// APIBaseURL is where `cadre-api` is, with any trailing slash removed.
	APIBaseURL string
	// JWKSURL is APIBaseURL + JWKSPath, resolved here so the binary has one thing to hand
	// auth.NewRemoteKeySet and the startup line has one thing to print.
	JWKSURL string
	// PlaintextJWKS records that EnvAllowPlaintextJWKS permitted an `http://` endpoint off
	// loopback. Carried only so the startup line can say it: a service whose trust anchor is
	// unauthenticated must not read like one whose is not.
	PlaintextJWKS bool

	// Storage is the object store, and is **not** optional the way the relay's is. The relay
	// serves seven of its nine archive routes without one; this service serves nothing at all --
	// every read is a redirect to a presigned URL and every write is an archive. So it is required
	// here, and a partly configured one is refused rather than skipped.
	//
	// `SecretAccessKey` is a credential: never logged, never quoted into an error.
	Storage relay.ArchiveS3Config

	RateLimit  ratelimit.Policy
	TrustProxy ratelimit.Trust

	// TrustedPublishers is EnvTrustedPublishers parsed; empty means trusted publishing is off.
	// OIDCAudience is the `aud` a trusted-publishing token must carry.
	TrustedPublishers []TrustedPublisher
	OIDCAudience      string
}

// ConfigError is an invalid configuration, carrying every problem found rather than the first.
type ConfigError struct {
	Problems []string
}

func (e *ConfigError) Error() string {
	lines := make([]string, 0, len(e.Problems)+1)
	lines = append(lines, fmt.Sprintf("cadre-registry configuration is invalid (%d problems):", len(e.Problems)))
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

	// The owned schema. Required, and the message says "no default" in as many words because the
	// operator's first instinct on seeing this failure is to look for the default they missed.
	schemaName := read(EnvSchema)
	if schemaName == "" {
		fail(`%s is required and has deliberately no default: it names the schema cadre-registry `+
			`owns and applies DDL to on every boot, and a default is how a service creates its `+
			`tables in a schema somebody else owns. Set it to "registry".`, EnvSchema)
	} else if err := schema.Validate(schemaName); err != nil {
		fail("%s=%q is unusable: it %v", EnvSchema, schemaName, err)
	}

	// `cadre-api`'s schema, which this service only ever reads -- so the relay's argument for
	// defaulting it applies unchanged: nothing is created there, and the cost of a missing default
	// would be a service that will not start over a value that has only ever had one value.
	apiSchema := read(EnvAPISchema)
	if apiSchema == "" {
		apiSchema = DefaultAPISchema
	}
	if err := schema.Validate(apiSchema); err != nil {
		fail("%s=%q is unusable: it %v", EnvAPISchema, apiSchema, err)
	}
	if schemaName != "" && schemaName == apiSchema {
		// The separate goose version table (db.MigrateFS) keeps the two *migration histories*
		// apart; it cannot keep the tables apart. One name for both would apply this service's DDL
		// beside tables another service migrates, which is the drift the schema separation exists
		// to prevent, one layer in.
		fail("%s and %s must differ (both are %q): this service applies its own DDL to %s, and "+
			"cadre-api applies its own to %s -- one schema for both puts two services' migrations "+
			"in one place", EnvSchema, EnvAPISchema, schemaName, EnvSchema, EnvAPISchema)
	}

	databaseURL := read(EnvDatabaseURL)
	if databaseURL == "" {
		fail("%s is required: it is the Postgres this service applies %s's migrations to, and "+
			"reads cadre-api's revocation floor from", EnvDatabaseURL, EnvSchema)
	}

	issuer := read(EnvIssuer)
	if issuer == "" {
		fail(`%s is required: it is the "iss" this service pins, and cadre-api and cadre-relay `+
			`read the same variable name`, EnvIssuer)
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
		fail("%s=%q must differ from %s; equal audiences collapse the kind-keyed check into "+
			"\"any audience\", so an uplink credential would satisfy a user-facing route",
			EnvMachineAudience, machineAudience, EnvUserAudience)
	}

	apiBaseURL, jwksURL, plaintext := loadAPIURL(read, fail)
	storage := loadStorage(read, fail)

	// internal/ratelimit's grammar rather than this file's, because all three services read the
	// same two shapes and one parser is what stops a value being accepted by one and refused by
	// another.
	rateLimit, rateProblems := ratelimit.ParsePolicy(
		EnvRateLimitMax, read(EnvRateLimitMax), EnvRateLimitWindow, read(EnvRateLimitWindow),
		ratelimit.Policy{Max: ratelimit.DefaultMax, Window: ratelimit.DefaultWindow})
	problems = append(problems, rateProblems...)
	trustProxy, trustProblems := ratelimit.ParseTrust(EnvTrustProxy, read(EnvTrustProxy))
	problems = append(problems, trustProblems...)

	trustedPublishers, err := ParseTrustedPublishers(read(EnvTrustedPublishers))
	if err != nil {
		fail("%s: %v", EnvTrustedPublishers, err)
	}
	oidcAudience := read(EnvOIDCAudience)
	if oidcAudience == "" {
		oidcAudience = DefaultOIDCAudience
	}
	if oidcAudience == userAudience || oidcAudience == machineAudience {
		// Harmless today -- the two verifiers pin different issuers and algorithms -- but an
		// audience is the one claim meant to say which verifier a token is for, and sharing it is
		// how that stops being true after the next change to either.
		fail("%s=%q must differ from the cadre-api audiences", EnvOIDCAudience, oidcAudience)
	}

	if len(problems) > 0 {
		return nil, &ConfigError{Problems: problems}
	}
	return &ServiceConfig{
		TrustedPublishers: trustedPublishers,
		OIDCAudience:      oidcAudience,
		Addr:              addr,
		Schema:            schemaName,
		APISchema:         apiSchema,
		DatabaseURL:       databaseURL,
		Issuer:            issuer,
		UserAudience:      userAudience,
		MachineAudience:   machineAudience,
		APIBaseURL:        apiBaseURL,
		JWKSURL:           jwksURL,
		PlaintextJWKS:     plaintext,
		Storage:           storage,
		RateLimit:         rateLimit,
		TrustProxy:        trustProxy,
	}, nil
}

// loadAPIURL resolves where `cadre-api` is, and the JWKS endpoint under it.
//
// # The rule is internal/relay/config.go's validateJWKSURL, applied to a base URL
//
// Deliberately a second copy rather than a shared helper, and the reason is that the two are not
// checking the same *value*: the relay validates the endpoint an operator typed, and this
// validates the origin a well-known path is appended to, so the messages name different variables
// and the trailing-slash handling exists only here. What must not drift is the security rule --
// https, or http to loopback, or http anywhere once the deployment has said so out loud -- and
// that rule is three lines and is tested on both sides.
//
// It is not the internal/schema situation, where three copies of an *injection defence* had
// already drifted in substance. This one fails loudly at boot in both services if it is wrong.
func loadAPIURL(read func(string) string, fail func(string, ...any)) (base, jwks string, plaintext bool) {
	// Parsed **before** the base URL is checked for presence, so an unset base URL and a mistyped
	// flag are two problems on one error rather than two restarts. The early return below used to
	// skip this; found by an independent review, and it is exactly the contract this file's header
	// states.
	allowPlaintext := false
	if rawAllow := read(EnvAllowPlaintextJWKS); rawAllow != "" {
		parsed, err := parseBool(rawAllow)
		if err != nil {
			fail("%s=%q is not a boolean", EnvAllowPlaintextJWKS, rawAllow)
		} else {
			allowPlaintext = parsed
		}
	}

	raw := read(EnvAPIBaseURL)
	if raw == "" {
		fail("%s is required: it is where cadre-api is reachable, and %s under it is the trust "+
			"anchor for every token this service accepts", EnvAPIBaseURL, JWKSPath)
		return "", "", false
	}

	parsed, err := url.Parse(raw)
	if err != nil {
		// The parser's error is **not** included, and that is not fussiness: `url.Parse` quotes
		// the whole input back, so a malformed URL carrying credentials would reproduce them in a
		// message that goes to the log. Measured on the relay's copy of this check.
		fail("%s is not a URL", EnvAPIBaseURL)
		return "", "", allowPlaintext
	}
	if parsed.User != nil {
		fail("%s must not carry credentials in the URL: the resolved JWKS endpoint is written to "+
			"this service's startup log, and a JWKS is public anyway", EnvAPIBaseURL)
		return "", "", allowPlaintext
	}
	if parsed.RawQuery != "" || parsed.Fragment != "" {
		fail("%s must be an origin (optionally with a path prefix), with no query or fragment: "+
			"%s is appended to it", EnvAPIBaseURL, JWKSPath)
		return "", "", allowPlaintext
	}
	host := parsed.Hostname()
	if host == "" {
		fail("%s names no host", EnvAPIBaseURL)
		return "", "", allowPlaintext
	}
	switch {
	case parsed.Scheme == "https":
	case parsed.Scheme == "http" && (loopbackHosts[host] || allowPlaintext):
	default:
		fail("%s must use https:// (http:// is allowed for loopback, or anywhere if %s=true): "+
			"%s under it is the trust anchor for every token this service accepts, so over "+
			"plaintext anyone on the path substitutes the signing key and no other check here "+
			"would notice", EnvAPIBaseURL, EnvAllowPlaintextJWKS, JWKSPath)
		return "", "", allowPlaintext
	}

	// Rebuilt from the parsed parts rather than trimmed as text, so a spelling the parser
	// normalised (an upper-case scheme, a default port) is normalised once here rather than
	// differently by whatever reads the string later.
	base = parsed.Scheme + "://" + parsed.Host + strings.TrimSuffix(parsed.EscapedPath(), "/")

	// True only when the *resolved* endpoint really is plaintext to a host with a network path to
	// it -- not merely when the flag was set. Returning `allowPlaintext` here put the startup
	// line's "the trust anchor is unauthenticated" warning on an https deployment whose .env
	// happened to carry the flag for the relay's benefit, which is a false alarm about the one
	// thing an operator must be able to trust the line about. Found by an independent review.
	return base, base + JWKSPath, parsed.Scheme == "http" && !loopbackHosts[host]
}

// loopbackHosts are the hosts for which plaintext carries no risk, because for them there is no
// network path to be on. `::1` unbracketed: url.Hostname strips the brackets a URL carries.
var loopbackHosts = map[string]bool{"localhost": true, "127.0.0.1": true, "::1": true}

// loadStorage resolves the object store, which this service cannot run without.
//
// Every part is required, where the relay treats the whole group as optional and only refuses a
// *partly* configured one. The difference is what each service does without a bucket: the relay
// still serves seven archive routes and answers 409 to the two that mint URLs, and this one has no
// route left at all -- every catalog row points at an object, every download is a redirect to one,
// and a publish is an archive. A registry with no bucket is not a degraded registry.
func loadStorage(read func(string) string, fail func(string, ...any)) relay.ArchiveS3Config {
	bucket := read(EnvBucket)
	if bucket == "" {
		fail("%s is required: it is the bucket plugin archives and icons are stored in. It has no "+
			"default -- the value belongs in the deployment's compose file, because a constant "+
			"here would send a misconfigured deployment's packages into whichever bucket it named",
			EnvBucket)
	}
	accessKey := read(EnvS3AccessKey)
	if accessKey == "" {
		fail("%s is required: this service reads and writes objects itself (unlike cadre-relay, "+
			"which only mints URLs), so it needs credentials of its own", EnvS3AccessKey)
	}
	secret := read(EnvS3Secret)
	if secret == "" {
		fail("%s is required", EnvS3Secret)
	}

	endpoint := validateEndpoint(read(EnvS3Endpoint), fail)
	publicEndpoint := validatePublicEndpoint(read(EnvS3PublicEndpoint), fail)

	region := read(EnvS3Region)
	if region == "" {
		region = DefaultS3Region
	}

	ttl := DefaultURLTTLSeconds
	if raw := read(EnvURLTTL); raw != "" {
		parsed, err := strconv.Atoi(raw)
		switch {
		case err != nil:
			fail("%s=%q is not a number of seconds", EnvURLTTL, raw)
		case parsed <= 0 || parsed > maxPresignTTLSeconds:
			// The ceiling is SigV4's own. A URL past it is refused by the object store, which is
			// worse than a configuration error: it is minted, handed to a client, and fails there.
			fail("%s=%d must be between 1 and %d seconds", EnvURLTTL, parsed, maxPresignTTLSeconds)
		default:
			ttl = parsed
		}
	}

	return relay.ArchiveS3Config{
		Endpoint:        endpoint,
		PublicEndpoint:  publicEndpoint,
		Region:          region,
		AccessKeyID:     accessKey,
		SecretAccessKey: secret,
		Bucket:          bucket,
		URLTTLSeconds:   ttl,
	}
}

// validatePublicEndpoint checks EnvS3PublicEndpoint and returns it as a bare origin, or "".
//
// # A bare origin, and https unless it is loopback
//
// The edge forwards `/<bucket>/<key>` to the object store exactly as it arrived, and SigV4 signs
// the Host and that path -- so the value may carry no path prefix, which would be a rewrite the
// signature cannot survive. And a presigned URL is a bearer capability for one object: the daemon
// that follows it sends it, and receives the package, in the clear over http. So cleartext is
// refused for any host but loopback, the rule EnvAPIBaseURL's JWKS follows. The value is never
// quoted back, for validateEndpoint's reason.
func validatePublicEndpoint(endpoint string, fail func(string, ...any)) string {
	if endpoint == "" {
		return ""
	}
	parsed, err := url.Parse(endpoint)
	switch {
	case err != nil:
		fail("%s is not a URL", EnvS3PublicEndpoint)
		return ""
	case parsed.Scheme != "http" && parsed.Scheme != "https":
		fail("%s must be an https:// origin (the value is not shown; it may carry a credential)",
			EnvS3PublicEndpoint)
		return ""
	case parsed.Host == "":
		fail("%s names no host", EnvS3PublicEndpoint)
		return ""
	case parsed.User != nil:
		fail("%s must not carry credentials in the URL", EnvS3PublicEndpoint)
		return ""
	case parsed.RawQuery != "" || parsed.Fragment != "" || strings.TrimSuffix(parsed.EscapedPath(), "/") != "":
		fail("%s must be a bare origin such as https://relay.example.com, with no path, query or "+
			"fragment: the edge forwards /<bucket>/<key> unchanged and the signature covers the path",
			EnvS3PublicEndpoint)
		return ""
	case parsed.Scheme == "http" && !loopbackHosts[parsed.Hostname()]:
		fail("%s must be https:// for any host but loopback: a presigned URL is a bearer "+
			"capability, and a client would follow it in the clear", EnvS3PublicEndpoint)
		return ""
	}
	// The canonical authority, because that is what the signer signs and what the startup line
	// should show: see relay.CanonicalAuthority.
	return parsed.Scheme + "://" + relay.CanonicalAuthority(parsed)
}

// validateEndpoint checks the object store's endpoint and returns it, or "" when it is unusable.
//
// # The value is never quoted back
//
// The first version of this check was a `strings.HasPrefix` pair whose refusal read
// `S3_ENDPOINT=%q must be an http:// or https:// URL` -- so `S3_ENDPOINT=ftp://garage:secret@host`
// put the secret in a configuration error that goes straight to a log. Found by an independent
// review. Every message here names the *variable* and never the value, which is the same rule
// EnvAPIBaseURL follows and the same rule internal/db's redactError encodes for its errors.
//
// Userinfo is refused outright rather than merely kept out of the message. An endpoint carrying
// credentials would otherwise reach the SigV4 signer, which builds `scheme://host…` from the
// parsed host and would silently *drop* them -- so the deployment would be signing with
// S3_ACCESS_KEY_ID while believing it was using the pair in the URL. Refusing says so.
func validateEndpoint(endpoint string, fail func(string, ...any)) string {
	if endpoint == "" {
		// Empty is a supported configuration: NewS3ArchiveStorage then addresses AWS S3 proper at
		// `https://s3.<region>.amazonaws.com`.
		return ""
	}
	parsed, err := url.Parse(endpoint)
	switch {
	case err != nil:
		// The parser's error quotes the whole input; kept out for the reason above.
		fail("%s is not a URL", EnvS3Endpoint)
		return ""
	case parsed.Scheme != "http" && parsed.Scheme != "https":
		fail("%s must be an http:// or https:// URL (the value is not shown; it may carry a "+
			"credential)", EnvS3Endpoint)
		return ""
	case parsed.Host == "":
		fail("%s names no host", EnvS3Endpoint)
		return ""
	case parsed.User != nil:
		fail("%s must not carry credentials in the URL: the signer builds its requests from the "+
			"scheme and host alone, so a user:password there is silently dropped and every request "+
			"is signed with %s instead. Set the two credential variables and nothing else",
			EnvS3Endpoint, EnvS3AccessKey)
		return ""
	case parsed.RawQuery != "" || parsed.Fragment != "":
		fail("%s must be an origin (optionally with a path prefix), with no query or fragment",
			EnvS3Endpoint)
		return ""
	}
	// Rebuilt from the parsed parts, so what reaches the signer -- and the startup line -- carries
	// no userinfo, query or fragment whatever was typed.
	return parsed.Scheme + "://" + parsed.Host + strings.TrimSuffix(parsed.EscapedPath(), "/")
}

// parseBool is the vocabulary an operator writing a compose file expects, rather than
// `strconv.ParseBool`'s -- `yes`, `on` and `off` are exactly the spellings a YAML-shaped
// environment invites, and `strconv.ParseBool` refuses all three.
//
// A copy of internal/relay/config.go's, unexported there. Duplicated rather than shared because it
// is a *vocabulary* and not a boundary: the two must agree so one .env means one thing, and a
// drift between them is a value one service accepts and the other refuses **at boot, loudly**,
// which is the failure mode a shared helper would be protecting against.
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

// validateAddr checks the shape net.Listen will be handed, so a typo fails at startup with a
// message naming the variable rather than as a bind error further down.
//
// Port 0 is allowed, for internal/relay's reason: a test harness starting this binary needs an
// arbitrary free port, and racing another process for a fixed one is worse.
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

// OSEnv reads the process environment. The indirection is the test seam: a config test must not
// depend on, or mutate, the environment of the process running it.
func OSEnv(name string) string { return os.Getenv(name) }

// String renders the configuration for the startup log line.
//
// # Everything here is public, and the two credentials are not here at all
//
// The address, the schemas, the pinned `iss`, the audiences, the bucket, the region and the
// endpoint are all facts an operator needs when a boot goes wrong and none of them is a secret.
// The database password and the S3 secret access key are, so `DatabaseURL` is rendered through
// redactDSN and `SecretAccessKey` is not rendered at all.
//
// This exists as a method rather than as a `logger.Printf` in main.go for one reason: a log line
// assembled at the call site is a log line nothing tests. This one is tested
// (TestConfigStringNeverPrintsACredential), and `%v` of a *ServiceConfig reaches it -- so the
// obvious mistake, printing the struct, produces the checked rendering rather than the password.
func (c *ServiceConfig) String() string {
	if c == nil {
		return "cadre-registry <nil config>"
	}
	fields := []string{
		"addr=" + c.Addr,
		"schema=" + c.Schema,
		"api-schema=" + c.APISchema,
		"database=" + redactDSN(c.DatabaseURL),
		"iss=" + strconv.Quote(c.Issuer),
		"aud=" + strconv.Quote(c.UserAudience) + "/" + strconv.Quote(c.MachineAudience),
		"jwks=" + c.JWKSURL,
		"bucket=" + c.Storage.Bucket,
		"region=" + c.Storage.Region,
		"url-ttl=" + strconv.Itoa(c.Storage.URLTTLSeconds) + "s",
		"rate-limit=" + strconv.Itoa(c.RateLimit.Max) + "/" + c.RateLimit.Window.String(),
		"trust-proxy=" + describeTrust(c.TrustProxy),
	}
	if c.Storage.Endpoint != "" {
		fields = append(fields, "endpoint="+c.Storage.Endpoint)
	}
	if c.Storage.PublicEndpoint != "" {
		fields = append(fields, "public_endpoint="+c.Storage.PublicEndpoint)
	}
	if len(c.TrustedPublishers) > 0 {
		grants := make([]string, 0, len(c.TrustedPublishers))
		for _, trusted := range c.TrustedPublishers {
			grants = append(grants, trusted.String())
		}
		fields = append(fields, "trusted-publishers="+strings.Join(grants, ","), "oidc-aud="+strconv.Quote(c.OIDCAudience))
	}
	if c.PlaintextJWKS {
		fields = append(fields, "PLAINTEXT-JWKS - the trust anchor is unauthenticated; anyone on "+
			"the path to it can substitute the signing key")
	}
	return strings.Join(fields, " ")
}

// redactedDSN is what replaces a connection string that cannot be reduced to a safe summary.
const redactedDSN = "[dsn redacted]"

// redactDSN reduces a Postgres connection string to `scheme://host/path`.
//
// The same promise internal/db's redactError makes about the errors that package returns, made
// here about the line this binary logs on the way up -- and reached the same way, by keeping the
// value out rather than by remembering not to print it. Userinfo, query and fragment are all
// dropped: `?password=` is a real pgx spelling (a DSN can carry a password with no userinfo at
// all), which is the exact leak db.redactCredentials was fixed for in review.
//
// The host is kept rather than dropped wholesale, because "which host did this fail to reach" is
// the first question a failed boot raises and a host is not a secret. Anything unparseable is
// named as nothing at all: an unparseable DSN is precisely the one a typo produced, and the typo
// may be inside the password.
func redactDSN(raw string) string {
	if raw == "" {
		return "(unset)"
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" {
		return redactedDSN
	}
	if parsed.Scheme != "postgres" && parsed.Scheme != "postgresql" {
		// A libpq keyword/value DSN, or something else entirely. Not reducible by URL parsing, and
		// `password=` in it would survive any substring rule this function could apply safely.
		return redactedDSN
	}
	return parsed.Scheme + "://" + parsed.Host + parsed.EscapedPath()
}

// describeTrust is the startup line's proxy posture, and it is on the line for the reason
// cmd/cadre-relay states: the two settings look identical from outside and behave completely
// differently -- `none` behind Caddy means the whole deployment shares one rate-limit bucket, and
// `every-hop` in front of no proxy means every caller picks its own. Neither is visible from a
// request, a log record or a metric.
func describeTrust(trust ratelimit.Trust) string {
	switch {
	case trust == ratelimit.TrustNoProxy:
		return "none (X-Forwarded-For ignored)"
	case trust == ratelimit.TrustEveryProxy:
		return "every-hop (X-Forwarded-For trusted; only correct behind a proxy that overwrites it)"
	default:
		return strconv.Itoa(int(trust)) + "-hop"
	}
}
