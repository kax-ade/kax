// Command cadre-registry is the plugin registry of the plugin-packages design §4: the service that
// stores and serves plugin packages so a person can install a plugin they did not build.
//
// It parses its configuration, opens Postgres, migrates the schema it owns from its own embedded
// set, builds the token verifier and the object store seam, answers `/health`, serves §4.3's ten
// routes under `/registry/v1`, and 404s everything else.
//
// A third binary in the same Go module as cadre-api and cadre-relay, not a module of its own. Go's
// internal rule keys on the import path, so a separate module could not import internal/auth,
// internal/db, internal/ratelimit or the S3 signer without duplicating the token verifier or
// lifting it into a third module -- the reason cmd/cadre-relay/main.go:25-28 records for the relay,
// reached again here.
//
// The boot sequence below is cmd/cadre-relay/main.go's, with this service's pieces. Where it
// differs -- one database pool instead of two, an object store that is required rather than
// optional, and a bucket probed at boot -- the difference is argued at the point it appears.
package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
	"github.com/AlayaGear/gear-cadre/services/api/internal/lifecycle"
	"github.com/AlayaGear/gear-cadre/services/api/internal/observe"
	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
	"github.com/AlayaGear/gear-cadre/services/api/internal/registry"
	"github.com/AlayaGear/gear-cadre/services/api/internal/relay"
	registrymigrations "github.com/AlayaGear/gear-cadre/services/api/migrations/registry"
)

// How long an in-flight request gets once a shutdown signal arrives.
//
// Longer than the relay's three seconds and for the opposite reason: these are ordinary HTTP
// requests, so `Shutdown` genuinely drains them -- and one of them may be a publisher uploading a
// 256 MiB archive. The relay's grace period bounds how long a deploy waits before severing sockets
// that will never be idle; this one is a real drain, so it is long enough for a request to finish
// and short enough that a deploy is not held up by a client that has stopped reading.
const shutdownGrace = 20 * time.Second

// How long the whole startup sequence gets: the database, the migration, the first key fetch and
// the bucket probe, **together**. Bounded so a boot that will never finish fails instead of hanging
// a deploy.
//
// One budget for all four rather than one each, which is what an earlier version had and what an
// independent review caught: four thirty-second budgets is a two-minute boot that the constant
// claims is a thirty-second one, and a deploy's timeout is set from the number written here.
const startupBudget = 30 * time.Second

func main() {
	settings, err := observe.LoadSettings(os.Getenv)
	if err != nil {
		log.Print(err)
		os.Exit(1)
	}
	logger := observe.NewLogger(os.Stderr, "cadre-registry", settings.Level)
	if err := run(settings, logger); err != nil {
		logger.Error("registry stopped", "error", err)
		os.Exit(1)
	}
}

func run(settings observe.Settings, structured *slog.Logger) error {
	logger := observe.StdLogger(structured, slog.LevelInfo)
	cfg, err := registry.LoadConfig(registry.OSEnv)
	if err != nil {
		// The multi-problem error formats one line per problem, so a fresh .env is fixed in one
		// pass instead of one restart per typo.
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// One budget for the whole boot, derived from the signal context so a SIGTERM during a long
	// migration or a stalled JWKS fetch aborts it. An earlier version gave each step its own
	// `context.Background()` with its own thirty seconds, which meant a shutdown signal could not
	// reach any of them and the real ceiling was the sum. Found by an independent review.
	startCtx, cancelStart := context.WithTimeout(ctx, startupBudget)
	defer cancelStart()

	database, appliedVersion, err := openDatabase(startCtx, cfg)
	if err != nil {
		return err
	}
	defer func() { _ = database.Close() }()

	verifier, describeKeys, err := openAuth(startCtx, logger, cfg, database)
	if err != nil {
		return err
	}

	// The object store, validated at construction and then **proved at boot**. Construction alone
	// opens no socket: it checks that the region, the credentials, the bucket and the TTL are
	// present and that the endpoint parses. That leaves every interesting misconfiguration -- a
	// bucket that does not exist, a name the store rejects, credentials that were rotated, an
	// endpoint nothing is listening on -- to be discovered at the first publish. So the boot makes
	// one signed round trip and refuses to start without it; see probeObjectStore.
	storage, err := relay.NewS3ArchiveStorage(cfg.Storage)
	if err != nil {
		return err
	}
	if err := probeObjectStore(startCtx, storage); err != nil {
		return err
	}
	// Released before the listener is bound, so nothing downstream inherits a deadline that was
	// only ever meant to bound the boot.
	cancelStart()

	objectStoreProbe := registry.ObjectStoreProbe(storage)
	reporter := registry.NewHealthReporter(registry.HealthConfig{
		Postgres:    database.Ping,
		ObjectStore: objectStoreProbe,
	})

	// `/health` and §4.3's ten routes. Every other path 404s through http.ServeMux's own not-found
	// handler, which is what an unmounted route on the relay does too.
	//
	// The routes are mounted under their own full prefix rather than through http.StripPrefix, so
	// there is one spelling of every path in the tree; registry.Routes builds its patterns from
	// registry.RoutePrefix for the same reason.
	store := registry.NewStore(database)
	mux := http.NewServeMux()
	mux.Handle(registry.HealthPath, reporter)
	mux.Handle(registry.RoutePrefix+"/", registry.Routes(registry.RoutesConfig{
		Store:        store,
		Publications: registry.NewPublications(store, registry.NewS3ObjectStore(storage)),
		Verifier:     verifier,
		// Nil when CADRE_REGISTRY_TRUSTED_PUBLISHERS is unset: the publish route stays people-only.
		Trusted: registry.NewTrustedPublishing(registry.TrustedPublishingConfig{
			Publishers:     cfg.TrustedPublishers,
			Audience:       cfg.OIDCAudience,
			OnRefreshError: func(err error) { logger.Printf("cadre-registry: %v", err) },
		}),
		// The write bucket's proxy posture must be the *same* as the global limiter's below: two
		// limiters disagreeing about whether to read X-Forwarded-For would put one caller in two
		// buckets. Its policy is registry.DefaultWriteMax/Window -- deliberately not
		// CADRE_REGISTRY_RATE_LIMIT_MAX, which is the process-wide ceiling for every route including
		// the cheap anonymous reads.
		Trust:  cfg.TrustProxy,
		Logger: logger,
	}))

	limiter := ratelimit.New(ratelimit.Config{
		Global: cfg.RateLimit,
		Exempt: registry.ExemptPaths,
		Trust:  cfg.TrustProxy,
	})

	// Listen before serving, so the *bound* address can be logged. With CADRE_REGISTRY_ADDR naming
	// port 0 -- which a test harness does, to avoid racing another process for a fixed port -- the
	// configured address says nothing and the bound one says everything.
	listener, err := net.Listen("tcp", cfg.Addr)
	if err != nil {
		return err
	}
	defer listener.Close()

	observe.RegisterDBPools(map[string]*sql.DB{"reader": database.Reader, "writer": database.Writer})
	observe.RegisterDependencyProbes(map[string]func(context.Context) error{
		"postgres":    database.Ping,
		"objectstore": objectStoreProbe,
	})
	metricsAddr, err := observe.Serve(ctx, settings.MetricsAddr, observe.InternalHandler(nil), structured)
	if err != nil {
		return fmt.Errorf("binding the registry metrics listener: %w", err)
	}
	if metricsAddr != "" {
		logger.Printf("metrics listening on %s (/metrics, internal only)", metricsAddr)
	}

	httpServer := &http.Server{
		// The limiter goes in front of the mux rather than inside a route, so it runs before
		// authentication -- the shape relay.Server.Handler uses and the shape `@fastify/rate-limit`
		// had before it.
		Handler:           observe.NewMiddleware(structured, registry.HealthPath).Wrap(limiter.Wrap(observe.Routes(mux))),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       registry.HTTPReadTimeout,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	// Everything on this line is public: ServiceConfig.String() renders the DSN through redactDSN
	// and omits the S3 secret entirely, and it is tested for exactly that. The migration version is
	// beside it because this line is the deploy's record of which DDL ran against which database --
	// the one fact that is otherwise only in goose's own stdout.
	logger.Printf("listening on %s health=%s routes=%s/* migrations=%d/%s keys=%s %s",
		listener.Addr(), registry.HealthPath, registry.RoutePrefix, appliedVersion,
		registry.GooseTableName, describeKeys, cfg)

	serveErr := make(chan error, 1)
	go func() { serveErr <- httpServer.Serve(listener) }()

	scrubCtx, stopScrub := context.WithCancel(ctx)
	scrubDone := make(chan struct{})
	go func() {
		defer close(scrubDone)
		sweepErasedAccounts(scrubCtx, structured, store)
	}()
	defer func() {
		stopScrub()
		<-scrubDone
	}()

	select {
	case err := <-serveErr:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case <-ctx.Done():
		logger.Printf("shutting down")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownGrace)
		defer cancel()
		if err := httpServer.Shutdown(shutdownCtx); err != nil && !errors.Is(err, context.DeadlineExceeded) {
			return err
		}
		// Whatever the drain did not finish. Every request here is ordinary HTTP, so unlike the
		// relay this is the exceptional path rather than the usual one.
		_ = httpServer.Close()
		if err := <-serveErr; err != nil && !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	}
}

func sweepErasedAccounts(ctx context.Context, logger *slog.Logger, store *registry.Store) {
	const batchSize = 256
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		pass, cancel := context.WithTimeout(ctx, 15*time.Second)
		count, err := store.ScrubErasedAccounts(pass, batchSize)
		cancel()
		if err != nil && ctx.Err() == nil {
			logger.Warn("scrubbing erased registry accounts", "error", err)
		}
		if count > 0 {
			logger.Info("erased registry account references scrubbed", "count", count)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// openDatabase opens the pool, applies this service's migrations and reports the version applied.
//
// # One pool, where cmd/cadre-relay opens two
//
// The relay opens a second pool only when the lattice and the revocation floor are genuinely
// different databases (CADRE_RELAY_EPOCH_URL); on the production shape, where they are the same
// DSN, it opens one and reads `public."Session"` through it while its `search_path` names `api`.
// That is the same situation as here, one schema along: this pool's `search_path` is the schema
// this service **owns**, so its migrations and its own tables are unqualified and land there, while
// every read of somebody else's schema is qualified by construction --
// `lifecycle.Store` builds `<api-schema>.authorization_epoch` from the name it was given, and
// `public."User"."isAdmin"` (§4.2) is a literal. A schema-qualified read does not consult
// `search_path` at all, so a second pool would buy nothing and cost a doubled connection budget
// against a Postgres that cadre-api and cadre-relay are also drawing from.
//
// What it does cost: a future api-schema query written *unqualified* would resolve in the registry
// schema, or fail. Nothing in this service can write one today -- `internal/lifecycle` qualifies
// everything it builds -- and the day one is added, it belongs in a package that takes the schema
// name, as that one does.
//
// # Two variables, one DSN
//
// There is deliberately no `CADRE_REGISTRY_EPOCH_URL`. The relay has one because the migration may
// split its two databases apart; nothing in §4 anticipates the registry's tables living somewhere
// other than the deployment's Postgres, and a variable with one legal value is a variable that can
// be set wrong.
func openDatabase(ctx context.Context, cfg *registry.ServiceConfig) (*db.DB, int64, error) {
	database, err := db.Open(ctx, db.Config{URL: cfg.DatabaseURL, Schema: cfg.Schema})
	if err != nil {
		// Already redacted by internal/db: every error that could carry the DSN passes through
		// redactError before it leaves that package.
		return nil, 0, err
	}

	// The set and the table name are this service's, which is what db.MigrateFS exists for.
	// Idempotent, so running it on every boot is the intended usage -- and running it at boot at
	// all rather than as a separate job is `cadre-api`'s shape, kept so a deploy of this service is
	// one container and not two.
	if err := database.MigrateFS(ctx, registrymigrations.FS, registry.GooseTableName); err != nil {
		_ = database.Close()
		return nil, 0, err
	}
	version, err := database.MigrationVersionFS(ctx, registrymigrations.FS, registry.GooseTableName)
	if err != nil {
		_ = database.Close()
		return nil, 0, err
	}
	return database, version, nil
}

// openAuth builds the token verifier, and returns the startup line's description of the key set.
//
// Exactly cmd/cadre-relay's wiring: a RemoteKeySet fetched from `cadre-api`, the pinned issuer, the
// two audiences, and §4.3's revocation floor read straight from `<api-schema>.authorization_epoch`
// -- the same table `cadre-api` stamps `aze` from, so the three services cannot disagree about what
// is revoked and there is no consumer lag between them.
//
// # No file mode
//
// The relay supports CADRE_API_JWKS_FILE because two callers legitimately have a document and no
// endpoint (the Rust integration tests, and CI's image smoke test). Neither exists for this
// service, and a static key set is the mode that needs a restart to accept freshly-minted tokens
// after a rotation. One mode, so there is no question which key set is live.
//
// The first fetch happens here, synchronously, inside the startup budget -- so a registry that
// cannot reach `cadre-api` fails to start rather than booting into a state where every token in the
// deployment is rejected by a service reporting itself healthy.
func openAuth(ctx context.Context, logger *log.Logger, cfg *registry.ServiceConfig, database *db.DB) (*auth.Verifier, string, error) {
	keys, err := auth.NewRemoteKeySet(ctx, auth.RemoteKeySetOptions{
		URL: cfg.JWKSURL,
		// Without this a refresh that fails is silent: the previous keys keep serving, health stays
		// green, and tokens signed by a rotated key fail as ordinary unknown-`kid` 401s pointing at
		// the tokens rather than at the endpoint. Bounded by the resolver's own cooldown, so this
		// cannot flood.
		OnRefreshError: func(err error) {
			logger.Printf("WARN the key set could not be refreshed, so the previously "+
				"fetched keys are still in use and a rotated signing key will not be accepted "+
				"until this succeeds: %v", err)
		},
	})
	if err != nil {
		return nil, "", err
	}

	verifier, err := auth.NewVerifier(auth.VerifierConfig{
		Keys:            keys,
		Issuer:          cfg.Issuer,
		UserAudience:    cfg.UserAudience,
		MachineAudience: cfg.MachineAudience,
		// Never nil here, unlike the relay's: that binary can run against a JSON fixture with no
		// database at all, and this one cannot. So there is no configuration of this service in
		// which revocation is unenforced, and therefore nothing for the startup line to
		// distinguish.
		Floor: auth.NewLifecycleFloor(lifecycle.NewStore(cfg.APISchema), database.Reader),
	})
	if err != nil {
		return nil, "", err
	}

	description := fmt.Sprintf("fetched from %s (refreshes)", redactURL(cfg.JWKSURL))
	if cfg.PlaintextJWKS {
		description += " PLAINTEXT - the trust anchor is unauthenticated; anyone on the path to " +
			"it can substitute the signing key"
	}
	return verifier, description, nil
}

// probeObjectStore proves the bucket at boot, and fails the start when it cannot.
//
// # Why this is fatal rather than a degraded /health
//
// The relay's posture is that a dependency which *becomes* unreachable degrades health rather than
// killing the process, and that stands here too -- `/health` reports `objectstore: down` and the
// process keeps serving. This is the other half: a dependency that is **misconfigured** should fail
// the deploy, at the one moment an operator is watching, rather than come up looking healthy and
// refuse the first publish an hour later. The same rule cmd/cadre-relay applies to a configured
// Redis it cannot reach.
//
// It is also the only check that catches the interesting cases. NewS3ArchiveStorage opens no
// socket, so a bucket that does not exist, a bucket name the object store rejects, a rotated
// secret and an endpoint nothing is listening on all pass construction and fail here.
//
// The consequence to know about: this service cannot start before its bucket exists. That is
// intended -- the deployment provisions `cadre-plugins` beside `cadre-archives` -- and it is why
// the compose service depends on garage-init having completed (layout, key and bucket in place).
func probeObjectStore(ctx context.Context, storage *relay.S3ArchiveStorage) error {
	if err := registry.ObjectStoreProbe(storage)(ctx); err != nil {
		// The error is relay.S3ArchiveStorage's, which already strips `X-Amz-Credential` and
		// `X-Amz-Signature` from anything the object store echoed back and never quotes the signed
		// URL. See its safeExcerpt.
		return fmt.Errorf("the object store could not be reached at boot, so this service would "+
			"refuse every publish and every download: %w", err)
	}
	return nil
}

// redactURL reduces a URL to scheme://host/path for logging.
//
// config.go already refuses an api base URL carrying userinfo, so this is the second line of the
// same defence rather than the first: it drops the query and fragment, which that check does not
// look at and which can carry a signature or a token in a URL that is otherwise perfectly valid.
// Falls back to naming nothing rather than echoing an input it could not parse.
func redactURL(raw string) string {
	parsed, err := url.Parse(raw)
	if err != nil {
		return "(unparseable url)"
	}
	return parsed.Scheme + "://" + parsed.Host + parsed.Path
}
