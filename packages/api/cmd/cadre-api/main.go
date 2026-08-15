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
	"errors"
	"fmt"
	"log"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/accounts"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/auth"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/challenge"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/config"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/db"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/email"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/identity"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/lifecycle"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/org"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/orgsink"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/ratelimit"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/recovery"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/relay"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/server"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/tokens"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/writergen"
)

// How long an in-flight request gets to finish once a shutdown signal arrives. Both routes
// answer from memory, so this is generous; it exists so a rolling deploy does not sever a
// JWKS fetch mid-body and leave a relay briefly unable to verify anything.
const shutdownGrace = 5 * time.Second

// How long the whole database startup sequence gets: connect, migrate, read the writer
// generation. Generous compared to internal/db's own connect budget, because a migration on a
// large table is legitimately slow -- but bounded, so a boot that will never finish fails
// instead of hanging a deploy indefinitely.
const startupBudget = 2 * time.Minute

func main() {
	// Log to stderr with no timestamp: the container runtime stamps and collects it, and a
	// second timestamp in the line is noise a log query has to strip.
	logger := log.New(os.Stderr, "cadre-api ", 0)
	if err := run(logger); err != nil {
		logger.Printf("fatal: %v", err)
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
func openOrgBus(ctx context.Context, cfg *config.Config) (
	*relay.OrgPublisher, server.OnlineUsers, server.Probe, error,
) {
	if cfg.RedisURL == "" {
		return relay.NewOrgPublisher(relay.OrgPublisherConfig{}), nil, nil, nil
	}
	// The node id is this process's identity on the channel, and it is prefixed so an operator
	// reading a message or a log line can tell an api publisher from a relay node at a glance.
	// It must also not collide with a relay's: the relay's own fan-out subscriber drops messages
	// whose node matches its own.
	carrier, err := relay.NewRedis(ctx, relay.RedisConfig{
		URL: cfg.RedisURL, Prefix: cfg.RedisPrefix, NodeID: "api-" + relay.NewNodeID(),
	})
	if err != nil {
		return nil, nil, nil, err
	}
	return relay.NewOrgPublisher(relay.OrgPublisherConfig{
		Bus:    carrier,
		NodeID: carrier.NodeID(),
		Logger: slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo})),
	}), carrier, carrier.Ping, nil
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

// describeArchive says whether a workspace may turn archiving on at all, because the alternative to
// saying it here is an operator discovering it from a 409 on one route.
func describeArchive(cfg *config.Config) string {
	if cfg.ArchiveConfigured {
		return "configured"
	}
	return "unconfigured (enabling a workspace archive answers 409)"
}

func run(logger *log.Logger) error {
	cfg, err := config.Load(config.OSEnv)
	if err != nil {
		// The multi-problem Error formats itself as one line per problem, so a fresh .env
		// is fixed in one pass instead of one restart per typo.
		return err
	}

	signer, err := tokens.NewSignerFromSeed(cfg.SigningKeySeed)
	if err != nil {
		return err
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

	// The generation the relay holds, logged so a cutover is auditable from the boot line of
	// whichever service was running when it happened. Reading it at startup also proves the
	// migration actually seeded it, rather than discovering that on a later write.
	writerGenerations := writergen.NewStore(cfg.DatabaseSchema)
	generation, err := writerGenerations.Current(startupCtx, database.Writer, writergen.GroupIdentity)
	if err != nil {
		return err
	}

	// The recovery write path, or nothing.
	//
	// Nil unless CADRE_API_IDENTITY_WRITER_GENERATION is set, and unset is the correct state
	// until the cutover: the six mutating recovery routes are then registered and answer 501,
	// exactly as they did before this service had a write path at all.
	//
	// Set does **not** mean this process writes. It means it will present that generation to
	// the `writer_generation` row, inside every write's own transaction, and write only if the
	// row agrees -- so a deployment configured ahead of the cutover keeps answering 501 (with
	// an `ahead` verdict) until an operator runs the bump. That is the point: the flip is a
	// bump, not a deploy.
	var recoveryWrites *recovery.Writer
	var accountWrites *accounts.Writer
	var orgWrites *org.Writer
	if cfg.IdentityWriterGeneration > 0 {
		recoveryWrites = recovery.NewWriter(database.Writer, writerGenerations, cfg.IdentityWriterGeneration)
		// The same generation and the same claim, through a second gated writer -- see
		// internal/accounts for why the account tables get their own type rather than six more
		// methods on the recovery one. They flip together, because the generation is one row.
		accountWrites = accounts.NewWriter(database.Writer, writerGenerations, cfg.IdentityWriterGeneration)
		// And a third, for the org tables. Same row, same flip: `Workspace`, `WorkspaceMember`,
		// `WorkspaceProject`, `ProjectCheckout`, `AuthKey`, `WorkspaceInvite` and `Machine` are
		// all in `public` and are all written by the relay today, so they transfer together or
		// the group is not the unit that flips -- transferring `Workspace` without
		// `WorkspaceMember` would leave a foreign key with a writer on each side.
		orgWrites = org.NewWriter(database.Writer, writerGenerations, cfg.IdentityWriterGeneration)
	}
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
	orgCarrier, presence, orgPing, err := openOrgBus(startupCtx, cfg)
	if err != nil {
		return err
	}
	orgEvents := orgsink.New(orgCarrier)
	defer func() { _ = orgCarrier.Close() }()

	httpServer := &http.Server{
		Addr: cfg.Addr,
		Handler: server.New(server.Config{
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
				Verifier:                 verifier,
				Identity:                 identity.NewRepository(database.Reader),
				Issuer:                   issuer,
				Epoch:                    epochFloor,
				Lifecycle:                lifecycleStore,
				Challenges:               challenge.New(challenge.Config{}),
				Writes:                   accountWrites,
				RefreshTokenTTL:          cfg.RefreshTokenTTL,
				RequireEmailVerification: cfg.RequireEmailVerification,
				Email:                    mailer,
				WebBaseURL:               cfg.WebBaseURL,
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
				Verifier:          verifier,
				Org:               org.NewRepository(database.Reader),
				Writes:            orgWrites,
				Events:            orgEvents,
				Presence:          presence,
				ArchiveConfigured: cfg.ArchiveConfigured,
			},
			// The per-client bound, in front of everything and before authentication. It is not
			// optional and has no "off": see internal/ratelimit. `Trust` decides whether
			// `X-Forwarded-For` may name the bucket, and defaults to trusting nothing -- with it
			// on and no proxy actually in front, a caller names its own bucket.
			RateLimit: server.RateLimit{
				Global:     cfg.RateLimit,
				Credential: cfg.CredentialRateLimit,
				Trust:      cfg.TrustProxy,
			},
		}),
		// A client that opens a connection and never finishes its request headers would
		// otherwise hold a goroutine indefinitely; net/http has no default.
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	// Everything on this line is public: the addr is in the deployment config, `iss` and the
	// audiences are in every token, and `kid` is in the JWKS this process serves. The seed
	// is not here and has no String method that could put it here by accident. Neither is the
	// DSN: the schema name and the migration version describe the database without naming a
	// host, a user or a password.
	//
	// `identity-writes` is the claim this process presents, or "none". Both halves of a cutover
	// are then legible from one line: what the database says the writer is, and what this
	// process believes it is. A deployment whose claim does not match the row is refusing every
	// identity write, and this is where that shows up without reading a request log.
	//
	// One claim rather than two, because there is one: the recovery writer and the account
	// writer present the same generation for the same table group, and printing them separately
	// would suggest they could differ.
	identityClaim := "none"
	if recoveryWrites != nil {
		claim := recoveryWrites.Claim()
		identityClaim = fmt.Sprintf("%s@%d", claim.Holder, claim.Generation)
	}
	// `register` is on the line because its *behaviour* is decided by configuration rather than
	// by the generation row. It used to read `withdrawn` in a verifying deployment, which was the
	// single most confusing thing about that mode; now it says which of the two shapes a
	// registration takes, and through what.
	registerRoute := "served"
	if cfg.RequireEmailVerification {
		registerRoute = fmt.Sprintf("served, unverified + %s mail", cfg.EmailTransport)
	}
	logger.Printf("listening on %s (iss=%q aud=%q/%q kid=%q ttl=%s refresh-ttl=%s schema=%q "+
		"migration=%d identity-writer=%q@%d identity-writes=%s register=%s bootstrap-admin=%s "+
		"rate-limit=%d/%s auth-rate-limit=%d/%s trust-proxy=%s org-bus=%s archive=%s)",
		cfg.Addr, cfg.Issuer, cfg.UserAudience, cfg.MachineAudience, signer.Kid(), cfg.AccessTokenTTL,
		cfg.RefreshTokenTTL, cfg.DatabaseSchema, migrationVersion,
		generation.Holder, generation.Generation, identityClaim, registerRoute, bootstrap,
		cfg.RateLimit.Max, cfg.RateLimit.Window, cfg.CredentialRateLimit.Max,
		cfg.CredentialRateLimit.Window, describeTrust(cfg.TrustProxy),
		// On the line for describeCluster's reason on the relay side: a deployment silently
		// running with no carrier is invisible from every other angle, and the whole point of
		// this seam is that its absence is a privilege leak rather than a missing convenience.
		// The prefix is public -- it is on every message -- and the DSN is not, so it is not here.
		describeOrgBus(cfg), describeArchive(cfg))

	// Signal handling is set up *before* Serve, so a SIGTERM arriving during startup is
	// still honoured rather than killing the process by default disposition.
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// The publisher's own goroutine: a bounded FIFO drained by one writer, which is what keeps
	// the api's org decisions in the order the handlers made them and keeps a slow Redis off the
	// request path. A no-op when no carrier is configured.
	go orgCarrier.Run(ctx)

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
		shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownGrace)
		defer cancel()
		if err := httpServer.Shutdown(shutdownCtx); err != nil {
			return err
		}
		// Drain the goroutine's ErrServerClosed so a shutdown cannot be reported as a
		// clean exit while Serve was actually failing for another reason.
		if err := <-serveErr; err != nil && !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	}
}
