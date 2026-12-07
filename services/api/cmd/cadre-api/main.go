// Command cadre-api is the identity service of the Go services migration (§4.1).
//
// It publishes the Ed25519 public key the relay verifies tokens against, answers a liveness
// check that reports the state of Postgres, and - since the account surface landed - mints
// tokens through `POST /auth/login`, `/auth/refresh` and `/auth/verify`. Issuance was
// deliberately routeless until there was something to authenticate a caller with; passwords and
// the challenge/verify flow are that something.
//
// Persistence arrived in spec 3 slice A and is deliberately lopsided: this process owns the
// `api` schema outright (its own migrations, the writer-generation row) and reads the identity
// tables in `public` through a pool Postgres will not let it write. That asymmetry is §10.1's
// ownership transfer at its first step - "deploys read-only against it, verify equivalence,
// transfer the writer generation" - and the relay still holds the identity writer generation.
package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/accountexport"
	"github.com/AlayaGear/gear-cadre/services/api/internal/accounts"
	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/challenge"
	"github.com/AlayaGear/gear-cadre/services/api/internal/clerk"
	"github.com/AlayaGear/gear-cadre/services/api/internal/config"
	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
	"github.com/AlayaGear/gear-cadre/services/api/internal/email"
	"github.com/AlayaGear/gear-cadre/services/api/internal/identity"
	"github.com/AlayaGear/gear-cadre/services/api/internal/lifecycle"
	"github.com/AlayaGear/gear-cadre/services/api/internal/observe"
	"github.com/AlayaGear/gear-cadre/services/api/internal/org"
	"github.com/AlayaGear/gear-cadre/services/api/internal/orgsink"
	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
	"github.com/AlayaGear/gear-cadre/services/api/internal/recovery"
	"github.com/AlayaGear/gear-cadre/services/api/internal/relay"
	"github.com/AlayaGear/gear-cadre/services/api/internal/server"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// Give in-flight HTTP requests time to finish while reserving time for background cleanup.
const shutdownGrace = 5 * time.Second
const shutdownCleanupGrace = 4 * time.Second

// How long the whole database startup sequence gets: connect, migrate, read the writer
// generation. Generous compared to internal/db's own connect budget, because a migration on a
// large table is legitimately slow -- but bounded, so a boot that will never finish fails
// instead of hanging a deploy indefinitely.
const startupBudget = 2 * time.Minute

func main() {
	// One subcommand, matched exactly, as cadre-relay's archive-audit is: anything else falls
	// through to the server, so a deploy that passes an argument this build does not know still
	// starts. See admin.go. Matched before the structured logger exists on purpose: an operator
	// running a command at a terminal reads a plain line, not a JSON record.
	if len(os.Args) > 1 && os.Args[1] == adminCommand {
		if err := runAdmin(os.Args[2:], config.OSEnv, os.Stdout); err != nil {
			log.New(os.Stderr, "cadre-api ", 0).Printf("%v", err)
			os.Exit(adminExitCode(err))
		}
		return
	}
	// Structured JSON on stderr (#749), one object per line, with `service` and -- inside a
	// request -- `request_id` on every record. An unreadable observability setting is reported
	// through a plain logger, because the structured one is what it failed to configure.
	settings, err := observe.LoadSettings(os.Getenv)
	if err != nil {
		log.New(os.Stderr, "cadre-api ", 0).Printf("fatal: %v", err)
		os.Exit(1)
	}
	structured := observe.NewLogger(os.Stderr, "cadre-api", settings.Level)
	slog.SetDefault(structured)
	// The startup line and the console mail transport stay Printf-shaped; each call becomes one
	// JSON record.
	logger := observe.StdLogger(structured, slog.LevelInfo)
	if err := run(logger, structured, settings); err != nil {
		structured.Error("fatal", "error", err.Error())
		os.Exit(1)
	}
}

// describeTrust is the startup line's proxy posture.
//
// On the line at all because the two settings look identical from outside and behave completely
// differently: `none` behind Caddy means the whole deployment shares one rate-limit bucket, and
// `every-hop` in front of no proxy means every caller picks its own. Neither is visible from a
// request, a log record or a metric -- only from this line.
func describeTrust(trust ratelimit.Trust) string {
	switch {
	case trust == ratelimit.TrustNoProxy:
		return "none (X-Forwarded-For ignored)"
	case trust == ratelimit.TrustEveryProxy:
		return "every-hop (X-Forwarded-For trusted; only correct behind a proxy that overwrites it)"
	default:
		return fmt.Sprintf("%d-hop", int(trust))
	}
}

// openOrgBus resolves the cross-process seam of spec §7: the publisher that carries this process's
// org decisions to `cadre-relay`, and the presence view that answers `GET /users`.
//
// # No Redis is a supported deployment and a *degraded* one, which are not the same statement
//
// Returning a publisher with no bus is the ordinary path for a developer running one process with
// no Redis, and everything downstream is nil-safe: the routes serve, the mutations commit, and the
// notifications are dropped. That is supported in the sense that it starts and works, and degraded
// in the sense that a workspace member removed in that deployment keeps their role on a daemon until
// it reconnects. `/health` distinguishes the two by reporting `checks.orgbus: "disabled"` with
// `status: "degraded"` -- the one place the difference can be seen.
//
// # A Redis that is configured and unreachable is fatal
//
// The same call `cmd/cadre-relay`'s openCluster makes and for the same reason: an operator who set
// the variable asked for the two binaries to be joined, and a process that came up regardless would
// answer 200 to every membership change while telling nobody. Once running, a Redis that *becomes*
// unreachable is a degraded `/health` and a log line rather than an exit -- the routes still work,
// and the relay's visibility sweep is still enforcing revocations on the other side.
func openOrgBus(ctx context.Context, cfg *config.Config, logger *slog.Logger) (
	*relay.OrgPublisher, server.OnlineUsers, server.Probe, ratelimit.Shared, error,
) {
	if cfg.RedisURL == "" {
		return relay.NewOrgPublisher(relay.OrgPublisherConfig{}), nil, nil, ratelimit.Shared{}, nil
	}
	// The node id is this process's identity on the channel, and it is prefixed so an operator
	// reading a message or a log line can tell an api publisher from a relay node at a glance.
	// It must also not collide with a relay's: the relay's own fan-out subscriber drops messages
	// whose node matches its own.
	carrier, err := relay.NewRedis(ctx, relay.RedisConfig{
		URL: cfg.RedisURL, Prefix: cfg.RedisPrefix, NodeID: "api-" + relay.NewNodeID(),
	})
	if err != nil {
		return nil, nil, nil, ratelimit.Shared{}, err
	}
	// The same connection is handed to the rate limiter for its counters (#747): one Redis per
	// deployment, so the limit holds across replicas rather than per process.
	return relay.NewOrgPublisher(relay.OrgPublisherConfig{
		Bus:    carrier,
		NodeID: carrier.NodeID(),
		Logger: logger,
	}), carrier, carrier.Ping, carrier.RateLimitStore("api", logger), nil
}

// describeOrgBus is the startup line's carrier posture: the prefix, or the word that says decisions
// are being dropped.
func describeOrgBus(cfg *config.Config) string {
	if cfg.RedisURL == "" {
		return "disabled (org and share decisions are not reaching the relay; a removed member " +
			"keeps their role on a daemon until it reconnects)"
	}
	prefix := cfg.RedisPrefix
	if prefix == "" {
		prefix = relay.DefaultKeyPrefix
	}
	return fmt.Sprintf("redis prefix=%q", prefix)
}

// unverifiedPublicWarning is the startup WARN for a public deployment that config.Load let start
// with email verification off because no mail server is configured, and "" for every other shape.
func unverifiedPublicWarning(cfg *config.Config) string {
	if cfg.Deployment != config.DeploymentPublic || cfg.RequireEmailVerification || cfg.AuthMode == config.AuthClerk {
		return ""
	}
	return "cadre-api: public mode without email verification: no SMTP configured. Anyone can " +
		"register any address without proving they own it, and address reclaim is off; set " +
		"EMAIL_TRANSPORT=smtp with SMTP_URL, EMAIL_FROM and CADRE_API_REQUIRE_EMAIL_VERIFICATION=true to turn it on"
}

// describeKeyProof is the startup line's device-key proof posture (#871), so an operator reads
// from the log whether CADRE_API_REQUIRE_KEY_PROOF took, rather than from a refused sign-in.
func describeKeyProof(cfg *config.Config) string {
	if cfg.RequireKeyProof {
		return "required"
	}
	return "optional (a device key bound without proof is accepted)"
}

// describeEnrollProof is the machine-enrolment proof posture (#995 §2), so CADRE_API_REQUIRE_ENROLL_PROOF
// is read from the boot line rather than from a refused enrolment.
func describeEnrollProof(cfg *config.Config) string {
	if cfg.RequireEnrollProof {
		return "required"
	}
	return "optional (a machine enrolled without proof is accepted)"
}

// describeLegacyKeyProof says whether the #995 §2 compatibility window is open: whether a binding
// proof signed over the bare nonce is still accepted. It follows MinClientVersion.
func describeLegacyKeyProof() string {
	if server.LegacyKeyProofRefused() {
		return "refused"
	}
	return "accepted-and-logged"
}

// describeArchive says whether a workspace may turn archiving on at all, because the alternative to
// saying it here is an operator discovering it from a 409 on one route.
func describeArchive(cfg *config.Config) string {
	if cfg.ArchiveConfigured {
		return "configured"
	}
	return "unconfigured (enabling a workspace archive answers 409)"
}

func run(logger *log.Logger, structured *slog.Logger, settings observe.Settings) error {
	cfg, err := config.Load(config.OSEnv)
	if err != nil {
		// The multi-problem Error formats itself as one line per problem, so a fresh .env
		// is fixed in one pass instead of one restart per typo.
		return err
	}

	// The active key signs; any retiring keys are only published, so tokens they signed before
	// a rotation keep verifying until they expire (§4.1).
	signer, err := tokens.NewRotatingSigner(cfg.SigningKeySeed, cfg.RetiringSigningKeySeeds)
	if err != nil {
		return fmt.Errorf("signing keys (%s, %s): %w", config.EnvSigningKey, config.EnvRetiringSigningKeys, err)
	}

	// Postgres, before the listener: a service that cannot reach its database should fail to
	// start rather than come up and serve a degraded /health, because a failed start is
	// visible in a restart count while a degraded probe is only visible to whoever is looking.
	//
	// Note what is *not* on any line below: the DSN. Every error out of internal/db is
	// redacted, and cfg.DatabaseURL is never formatted into a log statement.
	startupCtx, cancelStartup := context.WithTimeout(context.Background(), startupBudget)
	defer cancelStartup()

	database, err := db.Open(startupCtx, db.Config{URL: cfg.DatabaseURL, Schema: cfg.DatabaseSchema})
	if err != nil {
		return err
	}
	defer func() { _ = database.Close() }()

	// Applied on every boot, same posture as the relay's `prisma migrate deploy` on start.
	// Only ever touches the schema cadre-api owns; the identity tables in `public` remain the
	// relay's, and this service reads them read-only (§10.1).
	if err := database.Migrate(startupCtx); err != nil {
		return err
	}
	migrationVersion, err := database.MigrationVersion(startupCtx)
	if err != nil {
		return err
	}
	reportPrincipalKeyOverlaps(startupCtx, structured, identity.NewRepository(database.Reader))
	reportEmailCaseCollisions(startupCtx, structured, identity.NewRepository(database.Reader))
	reportCheckoutPathCollisions(startupCtx, structured, org.NewRepository(database.Reader))

	// The three write paths, over the read-write pool.
	//
	// Unconditional now, and the conditional they replace is worth a sentence because its
	// absence is the visible half of a deletion. Until the TypeScript relay was removed these
	// were nil unless CADRE_API_IDENTITY_WRITER_GENERATION named a generation, and each write
	// asserted that claim against a `writer_generation` row inside its own transaction, so a
	// deployment configured ahead of the cutover answered 501 to every mutating route until an
	// operator ran the bump. There is one writer now, so there is nothing to claim against; the
	// three types remain separate for the reason internal/accounts/writer.go gives, which was
	// never about the generation.
	recoveryWrites := recovery.NewWriter(database.Writer)
	// A second writer over the same pool -- see internal/accounts for why the account tables get
	// their own type rather than six more methods on the recovery one.
	accountWrites := accounts.NewWriter(database.Writer)
	// And a third, for the org tables: `Workspace`, `WorkspaceMember`, `WorkspaceProject`,
	// `ProjectCheckout`, `AuthKey`, `WorkspaceInvite` and `Machine`.
	orgWrites := org.NewWriter(database.Writer)
	// The first admin (§10.1), on the boot path, and non-fatal by construction.
	//
	// This is the same seed the relay performs from `CADRE_BOOTSTRAP_ADMIN_PUBKEY` -- the same
	// variable, deliberately, so one .env configures both and the outcome does not depend on
	// which process boots first. Whichever service holds the generation writes; the other finds
	// a non-empty table or is refused, and does nothing.
	//
	// It runs *before* the listener, matching the relay, so an operator watching a first boot
	// sees the seed reported on the same line as everything else rather than discovering it on
	// the first login attempt. An error here **does** stop the boot -- an unexplained failure of
	// a write this process was entitled to make is not something to serve through -- but the
	// three ordinary outcomes are not errors. See internal/accounts/bootstrap.go.
	bootstrap := "unconfigured"
	if cfg.BootstrapAdminPublicKey != "" {
		outcome, adminID, err := accounts.BootstrapFirstAdmin(startupCtx, accountWrites,
			cfg.BootstrapAdminPublicKey, "admin")
		if err != nil {
			return err
		}
		bootstrap = string(outcome)
		if outcome == accounts.BootstrapSeeded {
			// The id, because it is the one fact about this deployment's admin that is not
			// otherwise recoverable without a query, and the key itself is public.
			bootstrap = fmt.Sprintf("%s (user %s)", outcome, adminID)
		}
	}

	// The issuer has a route now: `POST /auth/login`, `/auth/refresh` and `/auth/verify` mint
	// through it. It is still built before the listener so an issuer policy the config allows
	// but the issuer refuses fails at boot rather than on the first login.
	issuer, err := tokens.NewIssuer(signer, tokens.IssuerConfig{
		Issuer:          cfg.Issuer,
		UserAudience:    cfg.UserAudience,
		MachineAudience: cfg.MachineAudience,
		AccessTokenTTL:  cfg.AccessTokenTTL,
	})
	if err != nil {
		return err
	}

	// Outbound mail, for the one route that sends any: `POST /auth/register` in a verifying
	// deployment. Console unless EMAIL_TRANSPORT says otherwise -- the relay's default, and the
	// reason a deployment that has configured no mail still starts. See internal/email.
	//
	// The SMTP transport is built *here*, before the listener, so an unusable SMTP_URL fails the
	// boot rather than the first registration. The console one takes this process's logger, so a
	// verification link lands in the same stream as everything else this service writes.
	var mailer email.Transport = email.NewConsoleTransport(logger)
	if cfg.EmailTransport == config.EmailTransportSMTP {
		smtpTransport, err := email.NewSMTPTransport(email.SMTPConfig{URL: cfg.SMTPURL, From: cfg.EmailFrom})
		if err != nil {
			return err
		}
		mailer = smtpTransport
	}

	// The verifier authenticates callers of the recovery routes. Its key set is *this* process's
	// published JWKS rather than a fetch of it, so what this service serves at
	// /.well-known/jwks.json and what it accepts cannot drift apart.
	keys, err := auth.NewKeySet(signer.JWKS())
	if err != nil {
		return err
	}
	lifecycleStore := lifecycle.NewStore(cfg.DatabaseSchema)
	// One floor, shared by the verifier and by the ungated mint on `POST /auth/verify`. Sharing
	// it is the point: the epoch a token is *stamped* with and the epoch it is later *checked*
	// against must come from one reader, or a mint could hand out a token its own verifier
	// rejects.
	epochFloor := auth.NewLifecycleFloor(lifecycleStore, database.Reader)
	verifier, err := auth.NewVerifier(auth.VerifierConfig{
		Keys:            keys,
		Issuer:          cfg.Issuer,
		UserAudience:    cfg.UserAudience,
		MachineAudience: cfg.MachineAudience,
		// §4.3's revocation floor, read straight from `authorization_epoch` rather than through
		// the outbox the relay has to consume - this process owns the table, so it has no
		// consumer lag to account for. On the read-only pool: checking a token must not write.
		Floor: epochFloor,
	})
	if err != nil {
		return err
	}

	// The org plane's cross-process carrier, and the presence view that comes with it (spec §7).
	//
	// Opened before the listener for openCluster's reason on the relay side: an operator who set
	// the variable asked for the two binaries to be joined, and coming up with a carrier that
	// cannot be reached is worse than not coming up -- every org route would answer 200 and drop
	// the decision it made. Unset is the supported development deployment; the sink then drops,
	// presence reports everybody offline, and `/health` says `checks.orgbus: "disabled"` and
	// `status: "degraded"` rather than leaving either to be discovered.
	orgCarrier, presence, orgPing, rateLimitStore, err := openOrgBus(startupCtx, cfg, structured)
	if err != nil {
		return err
	}
	orgEvents := orgsink.New(orgCarrier)
	defer func() { _ = orgCarrier.Close() }()

	// One challenge store for every route that redeems a `POST /auth/challenge` challenge: sign-in,
	// the device-binding routes, and machine enrolment (#995 §2).
	challenges := challenge.New(challenge.Config{})
	var clerkClient *clerk.Client
	if cfg.Clerk != nil {
		clerkClient, err = clerk.New(*cfg.Clerk)
		if err != nil {
			return err
		}
	}
	reclaims := &server.ReclaimWorkers{}
	defer func() {
		done := reclaims.Stop()
		reclaims.Cancel()
		<-done
	}()
	apiHandler, err := server.New(server.Config{
		Signer: signer,
		// The probe is the pool's own cheapest round trip. It is bounded and cached inside
		// the reporter, so this route cannot be turned into a database amplifier by an
		// anonymous caller.
		Health: server.HealthProbes{
			Postgres: database.Ping,
			// Always wired, so the key is always present on a real deployment. It is the only
			// place a missing carrier shows: every org route still answers 200 and every token
			// still verifies while the decisions those routes make reach nobody.
			//
			// Both halves, because neither alone is enough: the publisher's own state cannot
			// see an outage on a deployment that has published nothing, and a PING cannot see a
			// reachable Redis whose publishes are failing.
			OrgBus:          orgEvents.Health,
			OrgBusReachable: orgPing,
		},
		// The recovery routes (§10.1). Both *repositories* take the reader, so Postgres
		// refuses a write on their sessions even if the code grew one -- see
		// internal/db.DB.Reader and internal/recovery's package doc. Writes is the separate
		// generation-gated path over the writer pool, and is nil until an operator
		// configures the generation this process claims.
		Recovery: &server.RecoveryRoutes{
			Verifier: verifier,
			Recovery: recovery.NewRepository(database.Reader),
			Identity: identity.NewRepository(database.Reader),
			Writes:   recoveryWrites,
		},
		// The account surface (§10.1). Same shape as Recovery: the reads go through the
		// read-only pool, and Writes is the separate generation-gated path over the writer
		// pool -- nil until an operator configures the generation this process claims, which
		// makes the six mutating routes answer 501.
		//
		// The challenge store is built here and held for the process's lifetime because it
		// *is* process state: see internal/challenge for why that is the right place for it
		// and what it costs when this service runs more than one replica.
		Accounts: &server.AccountRoutes{
			Clerk:      clerkClient,
			ClerkOnly:  cfg.AuthMode == config.AuthClerk,
			Verifier:   verifier,
			Identity:   identity.NewRepository(database.Reader),
			Issuer:     issuer,
			Epoch:      epochFloor,
			Lifecycle:  lifecycleStore,
			Challenges: challenges,
			Writes:     accountWrites,
			// `DELETE /auth/account` (#747): the deletion spans workspaces and machines, so it
			// runs on the org writer, in one transaction.
			Erase: orgWrites,
			// `GET /auth/account/export` (#992 §5): one read-only snapshot over the reader pool.
			Export:                   accountexport.New(database.Reader, cfg.DatabaseSchema),
			Events:                   orgEvents,
			RefreshTokenTTL:          cfg.RefreshTokenTTL,
			RequireEmailVerification: cfg.RequireEmailVerification,
			Reclaims:                 reclaims,
			RequireKeyProof:          cfg.RequireKeyProof,
			// #995 §2: the bare-nonce binding proof is accepted until the floor passes the
			// first build that sends the transcript; raising MinClientVersion ends the window.
			RefuseLegacyKeyProof: server.LegacyKeyProofRefused(),
			Email:                mailer,
			WebBaseURL:           cfg.WebBaseURL,
			// Already bound to cfg.Issuer by internal/config, and typed as bytes there so
			// that there is no raw key here to pass by mistake. See altcha.DeriveKey.
			AltchaHMACKey: cfg.AltchaHMACKey,
			// Security events on the account surface: a refused refresh-token reuse
			// (issue #95). Warn level, so it survives the default Info threshold.
			Logger: structured,
		},
		// The org surface (spec §3): workspaces, projects, members, checkouts, invites,
		// auth keys, enrolment and the user directory. Same shape again -- reads through the
		// read-only pool, writes through the generation-gated path.
		//
		// The three dependencies that live in the *other* binary, and how each crosses:
		//
		//   - **Events** are a message. The `org`, `share` and `share.revoked` decisions these
		//     routes make are transitions, and the state they describe is already in Postgres,
		//     which the relay's visibility sweep re-reads on a timer. So they go over Redis
		//     pub/sub for latency with the sweep as the correctness floor: a message lost to a
		//     disconnected subscriber makes a revocation *late*, never *never*. See
		//     internal/relay/orgbus.go.
		//   - **Presence** is shared state. "Who is online" is a set, and a set rebuilt from
		//     published transitions is one lost message away from a ghost that never leaves --
		//     nothing corrects a missed `offline`. So it is read from the `online:<userId>`
		//     keys the relay already maintains, one pipelined EXISTS per user in the directory
		//     being served. Nil when there is no Redis, and everybody then reads as offline.
		//   - **ArchiveConfigured** is neither. Object storage is deployment configuration
		//     rather than runtime state, so both binaries simply read `S3_BUCKET` and friends
		//     and no channel is involved. False still answers 409 to a request that *enables*
		//     the archive; disabling it, and every other archive setting, is unaffected.
		Org: &server.OrgRoutes{
			Verifier: verifier,
			Org:      org.NewRepository(database.Reader),
			Writes:   orgWrites,
			Events:   orgEvents,
			// The enrolment quota (#747). Zero takes server.DefaultMaxMachinesPerAccount.
			MaxMachinesPerAccount: cfg.MaxMachinesPerAccount,
			// The enrolment proof (#995 §2) redeems a challenge from `POST /auth/challenge`,
			// so it is the account routes' store, not a second one.
			Challenges:            challenges,
			RequireEnrollProof:    cfg.RequireEnrollProof,
			AllowPublicWorkspaces: cfg.AllowPublicWorkspaces,
			Presence:              presence,
			ArchiveConfigured:     cfg.ArchiveConfigured,
		},
		// The per-client bound, in front of everything and before authentication. It is not
		// optional and has no "off": see internal/ratelimit. `Trust` decides whether
		// `X-Forwarded-For` may name the bucket, and defaults to trusting nothing -- with it
		// on and no proxy actually in front, a caller names its own bucket.
		RateLimit: server.RateLimit{
			Global:     cfg.RateLimit,
			Credential: cfg.CredentialRateLimit,
			Trust:      cfg.TrustProxy,
			Shared:     rateLimitStore,
		},
	})
	if err != nil {
		return err
	}
	// The observability chain, outermost: request id, access line, request metrics and the
	// `requestId` in error bodies -- in front of the rate limiter, so a 429 is logged and counted.
	// `/health` and `/ready` log at debug: a healthcheck every few seconds would bury the rest.
	handler := observe.NewMiddleware(structured, "/health", server.ReadyPath).Wrap(apiHandler)
	observe.RegisterBuildInfo("cadre-api", server.APIVersion)
	observe.RegisterDBPools(map[string]*sql.DB{"reader": database.Reader, "writer": database.Writer})
	observe.RegisterDependencyProbes(map[string]func(context.Context) error{
		"postgres": database.Ping,
		"redis":    orgPing,
	})

	httpServer := &http.Server{
		Addr:    cfg.Addr,
		Handler: handler,
		// A client that opens a connection and never finishes its request headers would
		// otherwise hold a goroutine indefinitely; net/http has no default.
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      40 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	// Everything on this line is public: the addr is in the deployment config, `iss` and the
	// audiences are in every token, and `kid` is in the JWKS this process serves. The seed
	// is not here and has no String method that could put it here by accident. Neither is the
	// DSN: the schema name and the migration version describe the database without naming a
	// host, a user or a password.
	//
	// `identity-writer` and `identity-writes` used to be here: what the `writer_generation` row
	// said, and what this process claimed. Both went with the fence -- there is one writer, so
	// a line reporting who it is would only ever print this binary's own name.
	//
	// `register` is on the line because its *behaviour* is decided by configuration. It used to
	// read `withdrawn` in a verifying deployment, which was the single most confusing thing
	// about that mode; now it says which of the two shapes a registration takes, and through
	// what.
	registerRoute := "served"
	if cfg.RequireEmailVerification {
		registerRoute = fmt.Sprintf("served, unverified + %s mail", cfg.EmailTransport)
	} else if cfg.Deployment == config.DeploymentPublic {
		registerRoute = "served, no email verification"
	}

	// retiring-kids= is on the line so an operator mid-rotation can see the old key is still
	// published, and one finishing it can see that it no longer is.
	logger.Printf("listening on %s (iss=%q aud=%q/%q kid=%q retiring-kids=%q ttl=%s refresh-ttl=%s schema=%q "+
		"migration=%d deployment=%s register=%q bootstrap-admin=%s "+
		"rate-limit=%d/%s auth-rate-limit=%d/%s rate-limit-store=%s trust-proxy=%s org-bus=%s archive=%s "+
		"key-proof=%s enroll-proof=%s legacy-key-proof=%s)",
		cfg.Addr, cfg.Issuer, cfg.UserAudience, cfg.MachineAudience, signer.Kid(), signer.RetiringKids(), cfg.AccessTokenTTL,
		cfg.RefreshTokenTTL, cfg.DatabaseSchema, migrationVersion,
		// deployment= decides whether an unguarded register route is a deployment or a boot
		// failure; in `public` the register field cannot read bare "served".
		cfg.Deployment, registerRoute, bootstrap,
		cfg.RateLimit.Max, cfg.RateLimit.Window, cfg.CredentialRateLimit.Max,
		cfg.CredentialRateLimit.Window, rateLimitStore.Describe(), describeTrust(cfg.TrustProxy),
		// On the line for describeCluster's reason on the relay side: a deployment silently
		// running with no carrier is invisible from every other angle, and the whole point of
		// this seam is that its absence is a privilege leak rather than a missing convenience.
		// The prefix is public -- it is on every message -- and the DSN is not, so it is not here.
		describeOrgBus(cfg), describeArchive(cfg), describeKeyProof(cfg),
		describeEnrollProof(cfg), describeLegacyKeyProof())

	// A public deployment with no mail server runs with verification off (owner decision,
	// 2026-09-26). Said on every boot, at WARN, so it cannot pass for the guarded shape.
	if warning := unverifiedPublicWarning(cfg); warning != "" {
		structured.Warn(warning)
	}

	// Signal handling is set up *before* Serve, so a SIGTERM arriving during startup is
	// still honoured rather than killing the process by default disposition.
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// The publisher's own goroutine: a bounded FIFO drained by one writer, which is what keeps
	// the api's org decisions in the order the handlers made them and keeps a slow Redis off the
	// request path. A no-op when no carrier is configured.
	workerCtx, stopWorkers := context.WithCancel(context.Background())
	defer stopWorkers()
	go orgCarrier.Run(workerCtx)

	// #880: expire sign-ups whose confirmation lapsed unused, so an address nobody confirmed is
	// free again. Only where verification is required -- elsewhere an unverified row can sign in.
	if cfg.RequireEmailVerification {
		go sweepExpiredUnverified(ctx, structured, accountWrites)
	}

	// The internal listener: `/metrics` and `/ready`, on an address no proxy routes. Off unless
	// CADRE_METRICS_ADDR names one. `/ready` there is the public route's handler, so both answer
	// from one cached report. See observe.Serve for why a port rather than a token.
	metricsAddr, err := observe.Serve(ctx, settings.MetricsAddr, observe.InternalHandler(handler), structured)
	if err != nil {
		return err
	}
	if metricsAddr != "" {
		logger.Printf("metrics listening on %s (/metrics, /ready; internal only -- do not route it publicly)", metricsAddr)
	}

	serveErr := make(chan error, 1)
	go func() { serveErr <- httpServer.ListenAndServe() }()

	select {
	case err := <-serveErr:
		// ErrServerClosed cannot appear here: nothing has called Shutdown on this branch.
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case <-ctx.Done():
		logger.Printf("shutting down")
		cleanupCtx, cancelCleanup := context.WithTimeout(context.Background(), shutdownGrace+shutdownCleanupGrace)
		defer cancelCleanup()
		httpCtx, cancelHTTP := context.WithTimeout(cleanupCtx, shutdownGrace)
		shutdownErr := httpServer.Shutdown(httpCtx)
		cancelHTTP()
		reclaimsDone := reclaims.Stop()
		defer context.AfterFunc(cleanupCtx, reclaims.Cancel)()
		if shutdownErr != nil {
			shutdownErr = errors.Join(shutdownErr, httpServer.Close())
		}
		// Drain the goroutine's ErrServerClosed so a shutdown cannot be reported as a
		// clean exit while Serve was actually failing for another reason.
		if err := <-serveErr; err != nil && !errors.Is(err, http.ErrServerClosed) {
			shutdownErr = errors.Join(shutdownErr, err)
		}
		stopWorkers()
		if orgCarrier.Wait(cleanupCtx) {
			orgCarrier.Drain(cleanupCtx)
		} else {
			logger.Printf("shutdown grace expired while stopping the org publisher")
		}
		select {
		case <-reclaimsDone:
		case <-cleanupCtx.Done():
			logger.Printf("shutdown grace expired while waiting for reclaim work")
		}
		return shutdownErr
	}
}

// reportPrincipalKeyOverlaps logs every public key held by both a device and a machine (#871).
// Non-fatal: `/auth/verify` already refuses such a key, so the service is safe to run; what it
// cannot do is decide which row is legitimate, and this line is how an operator finds out there is
// a decision to make.
func reportPrincipalKeyOverlaps(ctx context.Context, logger *slog.Logger, repo *identity.Repository) {
	overlaps, err := repo.PrincipalKeyOverlaps(ctx)
	if err != nil {
		logger.Warn("cadre-api: could not check for keys held by both a device and a machine", "error", err)
		return
	}
	for _, o := range overlaps {
		if o.Aliased {
			logger.Error("cadre-api: a device and a machine hold one public key under two spellings (#871). "+
				"/auth/verify refuses the non-canonical one, so only the canonically spelled row "+
				"authenticates; delete the other row",
				"deviceId", o.DeviceID, "deviceUserId", o.DeviceUserID, "deviceRevoked", o.DeviceRevoked,
				"machineId", o.MachineID)
			continue
		}
		logger.Error("cadre-api: a public key is held by both a device and a machine, so /auth/verify "+
			"refuses it for both until one of the two rows is deleted (#871): revoking the device "+
			"is not enough. Delete the device row if it is not the machine's, or delete and re-enrol "+
			"the machine, which mints it a new key",
			"deviceId", o.DeviceID, "deviceUserId", o.DeviceUserID, "deviceRevoked", o.DeviceRevoked,
			"machineId", o.MachineID)
	}
}

// reportEmailCaseCollisions logs every group of accounts sharing an address up to case (#880).
// Migration 00019 leaves them as they were, because which account owns the address is a person's
// decision; this is how the operator learns there is one to make. Ids only: the addresses are
// personal data.
func reportEmailCaseCollisions(ctx context.Context, logger *slog.Logger, repo *identity.Repository) {
	groups, err := repo.EmailCaseCollisions(ctx)
	if err != nil {
		logger.Warn("cadre-api: could not check for accounts sharing an email address up to case", "error", err)
		return
	}
	for _, ids := range groups {
		logger.Error("cadre-api: these accounts share one email address up to case (#880). Each still "+
			"signs in with its exact spelling, and nobody can register the address again; decide which "+
			"is the owner and delete or re-address the others, then recreate User_email_lower_key "+
			"without its exclusion", "accountIds", ids)
	}
}

// reportCheckoutPathCollisions logs every `(machineId, path, workspaceId)` tuple that already had
// duplicate ProjectCheckout rows when migration 00027 ran (#203 §C). Non-fatal: CreateCheckout
// refuses adding further duplicates on those paths, and this line gives operators the exact IDs
// and remediation steps.
func reportCheckoutPathCollisions(ctx context.Context, logger *slog.Logger, repo *org.Repository) {
	collisions, err := repo.CheckoutPathCollisions(ctx)
	if err != nil {
		logger.Warn("cadre-api: could not check for duplicate checkout paths", "error", err)
		return
	}
	for _, c := range collisions {
		logger.Error("cadre-api: multiple ProjectCheckout rows claim the same (machineId, path, workspaceId) (#203). "+
			"Delete the unwanted duplicate checkout(s) via DELETE /checkouts/{id}, then recreate "+
			"ProjectCheckout_machineId_path_workspaceId_key without its WHERE exclusion",
			"workspaceId", c.WorkspaceID, "machineId", c.MachineID, "path", c.Path, "checkoutIds", c.CheckoutIDs)
	}
}

// sweepExpiredUnverified runs accounts.SweepExpiredUnverified every UnverifiedSweepInterval until
// ctx ends. A failed pass is logged and retried at the next tick: nothing depends on its timing.
func sweepExpiredUnverified(ctx context.Context, logger *slog.Logger, writer *accounts.Writer) {
	ticker := time.NewTicker(accounts.UnverifiedSweepInterval)
	defer ticker.Stop()
	for {
		deleted, err := accounts.SweepExpiredUnverified(ctx, writer, time.Now())
		if err != nil && ctx.Err() == nil {
			logger.Warn("cadre-api: sweeping expired unverified sign-ups failed", "error", err)
		}
		if deleted > 0 {
			logger.Info("cadre-api: expired unverified sign-ups removed", "count", deleted)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
