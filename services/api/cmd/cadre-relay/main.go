// Command cadre-relay is the Go relay of the services migration (architecture §9), at its
// first vertical slice.
//
// It serves three groups of paths. `/relay/v1` is the raw-WebSocket protocol of
// `docs/relay-ws-protocol.md`: authenticate a principal, authorize room joins against the role
// lattice, forward frames and signals, and serve a machine's uplink -- the registry, presence and
// F1's writer fence. `/health` is what a container healthcheck asks. `/archives/...` is §6's
// archive control plane, which stays relay-side because it is coupled to that same writer fence;
// see openArchive for the three configurations it resolves and internal/relay/archive_routes.go for
// what it deliberately does not serve. The rest of what the TypeScript relay does is absent;
// internal/relay's package doc lists it and says what a caller asking for it gets.
//
// Set `CADRE_RELAY_REDIS_URL` and it is one node of many: room fan-out crosses over pub/sub, and
// presence and machine liveness become shared state. Leave it unset and it is the single-node relay
// it has always been -- which is a supported deployment rather than a fallback. internal/relay's
// cluster.go argues which parts of a multi-node relay may ride on a lossy channel and which may
// never.
//
// Off the connection path it also enforces §4.3's revocation, in the two halves that need each
// other: the verifier refuses a token below the principal's floor, and a watcher over
// `cadre-api`'s lifecycle outbox drops the sockets a bump invalidated. See openDatabases for
// where each half's data comes from and internal/relay/revocation.go for why the floor is read
// rather than accumulated.
//
// A separate binary from cadre-api, in the same Go module. internal/relay's package doc
// explains why the module is shared: Go's internal rule keys on the import path, so a module of
// its own could not import internal/auth without either duplicating the token verifier or
// lifting it into a third module.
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
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
	"github.com/AlayaGear/gear-cadre/services/api/internal/lifecycle"
	"github.com/AlayaGear/gear-cadre/services/api/internal/observe"
	"github.com/AlayaGear/gear-cadre/services/api/internal/org"
	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
	"github.com/AlayaGear/gear-cadre/services/api/internal/relay"
	apiserver "github.com/AlayaGear/gear-cadre/services/api/internal/server"
)

// How long an in-flight connection gets once a shutdown signal arrives.
//
// Short on purpose, and shorter than cadre-api's reasoning would suggest: these are long-lived
// WebSockets, so `Shutdown` will *never* drain them -- it waits for idle connections and a
// hijacked WebSocket is never idle. The grace period therefore bounds how long a deploy waits
// before closing them, rather than how long they get to finish. Clients reconnect; that is what
// their reconnect loop is for.
const shutdownGrace = 3 * time.Second

// How long the database startup sequence gets. Bounded so a boot that will never finish fails
// instead of hanging a deploy.
const startupBudget = 30 * time.Second

func main() {
	// Structured JSON on stderr (#749). An unreadable observability setting is reported through a
	// plain logger, because the structured one is what it failed to configure.
	settings, err := observe.LoadSettings(os.Getenv)
	if err != nil {
		log.New(os.Stderr, "cadre-relay ", 0).Printf("fatal: %v", err)
		os.Exit(1)
	}
	structured := observe.NewLogger(os.Stderr, "cadre-relay", settings.Level)
	sharedLogger = structured
	// Also the default, so the stdlib `log.Printf` still in openKeySet and anything a dependency
	// logs land in the same JSON stream instead of a second, unstructured one.
	slog.SetDefault(structured)
	// The startup line and the fatal line stay Printf-shaped; each becomes one JSON record.
	logger := observe.StdLogger(structured, slog.LevelInfo)

	// One subcommand, matched exactly, and everything else falls through to the server. The
	// binary has never taken arguments, so an unrecognised one is left alone rather than made
	// into an error: a deploy that passes something this build does not know must still start.
	if len(os.Args) > 1 && os.Args[1] == archiveAuditCommand {
		if err := runArchiveAudit(os.Args[2:], os.Stdout); err != nil {
			logger.Printf("fatal: %v", err)
			os.Exit(1)
		}
		return
	}

	if err := run(logger, settings); err != nil {
		structured.Error("fatal", "error", err.Error())
		os.Exit(1)
	}
}

func run(logger *log.Logger, settings observe.Settings) error {
	cfg, err := relay.LoadConfig(relay.OSEnv)
	if err != nil {
		// The multi-problem error formats one line per problem, so a fresh .env is fixed in one
		// pass instead of one restart per typo.
		return err
	}

	keys, describeKeys, err := openKeySet(cfg)
	if err != nil {
		return err
	}

	databases, err := openDatabases(cfg)
	if err != nil {
		return err
	}
	defer databases.close()

	verifier, err := auth.NewVerifier(auth.VerifierConfig{
		Keys:            keys,
		Issuer:          cfg.Issuer,
		UserAudience:    cfg.UserAudience,
		MachineAudience: cfg.MachineAudience,
		// §4.3's revocation floor, read straight from `api.authorization_epoch` -- the same
		// table `cadre-api` stamps `aze` from when it mints a token, so the two services cannot
		// disagree about what is revoked and there is no consumer lag between them.
		//
		// Nil only when there is no database at all to read it from, which is reachable only
		// with a fixture store. The startup line below says which of the two is live, because a
		// relay enforcing no revocation must not look like a relay enforcing it.
		Floor: databases.floor,
	})
	if err != nil {
		return err
	}

	// The cluster seam. Nil when CADRE_RELAY_REDIS_URL is unset, which is the single-node
	// deployment and is not a degraded one: see internal/relay/cluster.go. Opened before the
	// server so that a Redis that cannot be reached fails the boot rather than leaving a relay that
	// reports itself multi-node and silently is not.
	cluster, redisPing, orgBus, rateLimitStore, err := openCluster(cfg, logging())
	if err != nil {
		return err
	}
	defer func() { _ = cluster.Close() }()

	server, err := relay.NewServer(relay.Config{
		Store:    databases.store,
		Registry: databases.registry,
		Verifier: verifier,
		Cluster:  cluster,
		// The inbound half of spec §7. Nil is a real gap rather than a configuration -- see
		// openCluster and internal/relay/orgbus.go.
		OrgBus: orgBus,
		Logger: logging(),
		// The per-client bound on the REST surface. `/health` and the WebSocket ingress are
		// exempt; relay.ExemptPaths carries the argument for each, and in particular why a
		// rejected upgrade is not the same thing to a client as a rejected request.
		RateLimit: relay.RateLimit{Global: cfg.RateLimit, Trust: cfg.TrustProxy, Shared: rateLimitStore},
		// The connection cap on the WebSocket ingress, which the request limiter above exempts.
		Sockets: cfg.Sockets,
		// The running-session quota per machine (#747).
		MaxRunningSessionsPerMachine: cfg.MaxRunningSessionsPerMachine,
	})
	if err != nil {
		return err
	}

	// The health route's probe. `databases.ping` is nil for a fixture relay, and the route then
	// reports `postgres: "disabled"` -- a true statement about that deployment rather than a
	// failure. The revocation half is installed below, once it is known whether a watcher runs.
	health := &healthWiring{}
	// §6's sweeps. Built before the reporter because the reporter reads their status, and before
	// the listener because a misconfigured sweep must fail the boot rather than be discovered at
	// the first tick. Disabled unless CADRE_RELAY_ARCHIVE_GC says otherwise, which is the whole
	// point: the TypeScript relay is still sweeping the same rows and the same bucket until it is
	// stopped. internal/relay/archive_gc.go argues what the flag does and does not buy.
	archiveGC, describeArchiveGC, err := openArchiveGC(cfg, databases)
	if err != nil {
		return err
	}
	reporter := relay.NewHealthReporter(relay.HealthConfig{
		Postgres:   databases.ping,
		Redis:      redisPing,
		Revocation: health.status,
		Visibility: health.visibility,
		// Always wired, so the key is always present on a real deployment. It is the only place a
		// missing carrier shows: every socket, every token check and every route still looks
		// perfect while `cadre-api`'s decisions reach nobody.
		OrgBus: server.OrgBusStatus,
		// Also always wired, and `disabled` here degrades exactly as `orgbus: disabled` does. The
		// sweep ships off so that two relays cannot both delete from one bucket during the
		// cutover; the cost of that default is that a deployment which never turns it on keeps
		// every transcript forever, with no route, no error and no counter to say so. This key is
		// the only place it shows. See internal/relay/archive_gc.go.
		ArchiveGC:      archiveGCStatus(archiveGC),
		ArchiveStorage: archiveStorageHealth(cfg, databases),
		// Derived from the configured interval, not from the default. A fixed budget would be a
		// lie in both directions the moment an operator moved the interval: at `2m` the route
		// would report `stale` before the first sweep could possibly have run, and at `5s` a
		// watcher could miss eighteen sweeps and still look healthy. Found by an independent
		// review.
		VisibilitySweepStaleAfter: relay.VisibilitySweepBudget(cfg.VisibilityInterval),
		// The daemon half. `visibility` going stale means a user may still be in a room, which the
		// next bus message corrects and which no HTTP request trusts anyway. `shares` going stale
		// means a daemon may still be *enforcing* a role that was taken away, and this sweep is the
		// only thing that corrects a bus message that was dropped -- so it needs its own key rather
		// than being folded into the one beside it.
		Shares: health.shareSweep,
	})

	// The visibility watcher runs on every deployment, fixture or Postgres, because the gap it
	// closes is not a property of the store: a socket's registry rooms are derived once at the
	// handshake whatever answered that read. Started after the server exists and before the
	// listener, so no connection is ever admitted into a relay that is not correcting rooms.
	// It needs no priming -- it derives from the live database each sweep and remembers nothing.
	visibility, err := relay.NewVisibilityWatcher(relay.VisibilityConfig{
		Server:   server,
		Logger:   logging(),
		Interval: cfg.VisibilityInterval,
	})
	if err != nil {
		return err
	}
	health.installVisibility(visibility)

	// The share sweep, built beside the visibility watcher and started with it. Both are correcting
	// loops over the same authority for the same reason; what differs is who they correct -- rooms
	// on a socket, and a role on a daemon.
	shares, err := server.ShareWatcher(logging(), 0)
	if err != nil {
		return err
	}
	health.installShares(shares)

	// §6's archive control plane. Nil when this deployment has no archive store to serve it from,
	// which mounts no `/archives` route at all rather than mounting nine that 500 -- see
	// openArchive for why a fixture relay is one of those deployments.
	archive, describeArchive, err := openArchive(cfg, databases, server, verifier)
	if err != nil {
		return err
	}

	// §9's machine plane: the last ten routes the TypeScript relay served alone. Built over the
	// Server so that its liveness view and its path to a daemon's uplink are the same ones the
	// registry events use -- see MachinePlane for why those two are not parameters.
	machines, err := server.MachinePlane(relay.MachineConfig{
		Store:  databases.store,
		Grants: databases.grants,
		Ice:    cfg.Ice,
		Logger: logging(),
		// Relay-held keys (issue #980). Nil leaves the feature off.
		GrantKey: cfg.GrantKey,
	})
	if err != nil {
		return err
	}

	// Listen before serving, so the *bound* address can be logged. With `CADRE_RELAY_ADDR`
	// naming port 0 -- which a test harness does, to avoid racing another process for a fixed
	// port -- the configured address says nothing and the bound one says everything.
	listener, err := net.Listen("tcp", cfg.Addr)
	if err != nil {
		return err
	}

	// The observability chain, outermost: request id, access line, request metrics and the
	// `requestId` in error bodies -- in front of the rate limiter, so a 429 is logged and counted.
	// `/health` and `/ready` log at debug: a healthcheck every few seconds would bury the rest.
	handler := observe.NewMiddleware(logging(), relay.HealthPath, relay.ReadyPath).
		Wrap(server.Handler(reporter, archive, machines))
	server.RegisterMetrics()
	observe.RegisterBuildInfo("cadre-relay", apiserver.APIVersion)
	observe.RegisterDBPools(databases.pools)
	observe.RegisterDependencyProbes(map[string]func(context.Context) error{
		"postgres": databases.ping,
		"redis":    redisPing,
	})

	httpServer := &http.Server{
		Handler: handler,
		// ReadHeaderTimeout only. The other three would apply to the hijacked WebSocket
		// connection and kill every long-lived socket at the deadline: `WriteTimeout` in
		// particular is an absolute deadline from the start of the connection, not an idle
		// timeout, so a value of any size is a periodic mass disconnect. The protocol's own
		// 10-second handshake deadline is what bounds an unauthenticated socket.
		ReadHeaderTimeout: 5 * time.Second,
	}

	// Everything on this line is public: the address, the pinned `iss`, the audiences that appear
	// in every token, and the cluster's node id and key prefix -- which are on every fan-out
	// message anyway. Not here: the DSNs, either of them, which carry passwords.
	logger.Printf("listening on %s path=%s health=%s (iss=%q aud=%q/%q keys=%s store=%s registry=%s floor=%s visibility=%s cluster=%s archive=%s archive-gc=%s rate-limit=%d/%s rate-limit-store=%s sockets=pending-per-ip:%d,per-ip:%d,node:%d trust-proxy=%s)",
		listener.Addr(), relay.Path, relay.HealthPath, cfg.Issuer, cfg.UserAudience, cfg.MachineAudience, describeKeys,
		databases.describeStore, databases.describeRegistry, databases.describeFloor,
		cfg.VisibilityInterval, describeCluster(cfg), describeArchive, describeArchiveGC,
		cfg.RateLimit.Max, cfg.RateLimit.Window, rateLimitStore.Describe(),
		cfg.Sockets.PendingPerClient, cfg.Sockets.PerClient, cfg.Sockets.Total, describeTrust(cfg.TrustProxy))

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// The internal listener: `/metrics` and `/ready`, on an address no proxy routes. Off unless
	// CADRE_METRICS_ADDR names one. See observe.Serve for why a port rather than a token.
	metricsAddr, err := observe.Serve(ctx, settings.MetricsAddr,
		observe.InternalHandler(reporter.Readiness()), logging())
	if err != nil {
		return err
	}
	if metricsAddr != "" {
		logger.Printf("metrics listening on %s (/metrics, /ready; internal only -- do not route it publicly)", metricsAddr)
	}

	go visibility.Run(ctx)
	// The daemon half of §7's reconciling backstop, and it runs on every deployment for the reason
	// the visibility watcher does: the gap it closes is a property of the *carrier*, not of the
	// store. Without it a dropped `share.revoked` leaves a daemon enforcing a role nobody holds
	// until it happens to reconnect, which orgbus.go records as the one requirement the bus could
	// not meet on its own. See internal/relay/sharesweep.go.
	go shares.Run(ctx)
	// The publisher, the subscriber and the shared-state heartbeat. A no-op on a single-node relay.
	go server.RunCluster(ctx)
	// The inbound org channel. Started *after* the visibility watcher, so a decision that arrives
	// in the first milliseconds has a re-derivation path behind it; a no-op with no carrier.
	go server.RunOrgBus(ctx)

	// F1's cross-node half. Runs on every deployment, single-node included -- see
	// internal/relay/fenceguard.go for why a guard that only runs in the rarer configuration is a
	// guard nobody exercises.
	fence, err := relay.NewFenceGuard(relay.FenceConfig{
		Server: server,
		Logger: logging(),
	})
	if err != nil {
		return err
	}
	go fence.Run(ctx)

	// The sweeps, or a single warning line and a return. Started after the listener is bound so a
	// relay is answering `/health` -- and therefore reporting `archivegc` -- before the first
	// eager pass begins deleting anything. Nil on a relay with no archive store at all.
	if archiveGC != nil {
		go archiveGC.Run(ctx)
	}

	// The watcher is primed before anything is served, which is what lets it start at the head
	// of the outbox rather than replaying it: an event that settled before this point cannot
	// describe a socket this process holds, because it held none. See
	// relay.RevocationWatcher.Prime.
	if databases.epoch != nil {
		watcher, err := relay.NewRevocationWatcher(relay.RevocationConfig{
			Server: server,
			Store:  databases.lifecycle,
			Reader: databases.epoch,
			Logger: logging(),
		})
		if err != nil {
			return err
		}
		primeCtx, cancel := context.WithTimeout(ctx, startupBudget)
		err = watcher.Prime(primeCtx)
		cancel()
		if err != nil {
			// Fatal, unlike a poll failure at runtime. A relay that cannot reach the outbox at
			// boot has also not proved it can read the floor, and the floor is what refuses a
			// revoked token -- so this is "the database is unreachable" rather than "the stream
			// is late", and a deploy should fail on it instead of coming up half-armed.
			return err
		}
		health.install(watcher)
		go watcher.Run(ctx)
	}

	serveErr := make(chan error, 1)
	go func() { serveErr <- httpServer.Serve(listener) }()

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
		// Live WebSockets are never idle, so Shutdown times out on them by design. Close is
		// what actually severs them, after the grace period gave anything idle a chance.
		_ = httpServer.Close()
		if err := <-serveErr; err != nil && !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	}
}

// sharedLogger is main's structured logger, set once before run.
var sharedLogger *slog.Logger

// logging is the one handler configuration every subsystem here is given, written once so that
// moving the level moves it everywhere rather than in five places minus the one that was missed.
func logging() *slog.Logger {
	if sharedLogger == nil {
		// Only reachable from a test that calls a helper without going through main.
		return slog.New(slog.DiscardHandler)
	}
	return sharedLogger
}

// openCluster resolves the multi-node seam, and returns the health route's Redis probe alongside
// it.
//
// # No Redis is the supported single-node configuration
//
// Returning `nil, nil, nil` here is the ordinary path for a deployment that runs one process, and
// every seam downstream is nil-safe. The relay then behaves exactly as it did before clustering
// existed. That is why the startup line names what it resolved: a relay accidentally running
// single-node behind a load balancer is silent from every other angle, and silence is the failure
// mode this whole change is about.
//
// # A Redis that is configured and unreachable is fatal
//
// The same call the revocation watcher's priming makes, and for the same reason: an operator who
// set the variable asked for two nodes, and coming up as one of two nodes that cannot hear the
// other is worse than not coming up. Once running, a Redis that *becomes* unreachable is a degraded
// `/health` and a log line rather than an exit -- the process still serves its own clients
// completely, and killing it would take them down for a dependency's fault.
// # The org bus travels with it, and its absence is *not* the supported configuration
//
// The third return is the inbound carrier for `cadre-api`'s org decisions (spec §7). It is resolved
// here because it is the same Redis, the same prefix and the same connection -- but its "off" state
// means something different from the cluster's. A single-node relay genuinely needs no fan-out; no
// relay is ever the only process, because `cadre-api` always serves the 31 routes that raise these
// events. So `nil` here is a relay that keeps a revoked role on a daemon until it reconnects, and
// `/health` reports `orgbus: "disabled"` and degrades, where `redis: "disabled"` does not.
func openCluster(cfg *relay.ServiceConfig, logger *slog.Logger) (*relay.Cluster, func(context.Context) error, relay.OrgBus, ratelimit.Shared, error) {
	if cfg.RedisURL == "" {
		return nil, nil, nil, ratelimit.Shared{}, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), startupBudget)
	defer cancel()
	shared, err := relay.NewRedis(ctx, relay.RedisConfig{
		URL: cfg.RedisURL, Prefix: cfg.RedisPrefix, NodeID: cfg.NodeID,
	})
	if err != nil {
		return nil, nil, nil, ratelimit.Shared{}, err
	}
	cluster := relay.NewCluster(relay.ClusterConfig{
		NodeID: cfg.NodeID,
		// One object satisfies both seams. They are separate interfaces because they fail
		// differently and a test wants them separately, not because two connections are wanted.
		Bus: shared, Shared: shared,
		Logger: logger,
	})
	// The same handle again, for the third seam. Two channels over one connection: `fanout` between
	// relay nodes, `org` from cadre-api. Closed by Cluster.Close, which is why it is not deferred
	// separately -- a second Close on the same client is an error return rather than a panic, but
	// closing a live connection out from under the subscriber would not be.
	//
	// And a fourth: the rate limiter's counters (#747), so the REST limit holds across nodes.
	return cluster, shared.Ping, shared, shared.RateLimitStore("relay", logger), nil
}

// openArchive resolves §6's archive control plane, and returns the startup line's description of
// what it resolved.
//
// # Three outcomes, and the log line distinguishes them
//
//  1. **No archive store** (a fixture relay). No `/archives` routes are mounted at all. A caller
//     gets 404, which is what this binary answered before the plane existed.
//  2. **An archive store and no object store.** All nine routes are mounted; the two that mint
//     presigned URLs answer 409 `archive storage not configured`. This is the deployment the
//     TypeScript relay expresses with `deps.archive === undefined`, and it is genuinely useful --
//     the control plane's metadata half works, and a daemon learns it cannot upload from the route
//     rather than from a timeout.
//  3. **Both.** The whole plane.
//
// Nothing here is silent, because the failure mode of a mis-resolved archive plane is a transcript
// that quietly does not persist, and the symptom is indistinguishable from an idle session.
func openArchive(
	cfg *relay.ServiceConfig,
	databases *databases,
	server *relay.Server,
	verifier relay.Verifier,
) (*relay.ArchiveRoutes, string, error) {
	if databases.archives == nil {
		return nil, "NONE - no archive store (fixture relay); /archives is not mounted", nil
	}
	var storage relay.ArchiveStorage
	var deleter relay.ArchiveObjectDeleter
	description := "control plane only - no " + relay.EnvS3Bucket + ", so presigned URLs are refused"
	if cfg.Archive != nil {
		built, err := relay.NewS3ArchiveStorage(*cfg.Archive)
		if err != nil {
			return nil, "", err
		}
		storage = built
		deleter = built
		// The bucket, the region and the endpoint are public; the secret is not and is not here.
		description = "s3 bucket=" + cfg.Archive.Bucket + " region=" + cfg.Archive.Region +
			" ttl=" + strconv.Itoa(cfg.Archive.URLTTLSeconds) + "s" +
			" raw-ttl=" + strconv.Itoa(built.RawURLTTLSeconds()) + "s"
		if cfg.Archive.SSEAlgorithm != "" {
			description += " sse=" + cfg.Archive.SSEAlgorithm
		}
		if cfg.Archive.Endpoint != "" {
			description += " endpoint=" + cfg.Archive.Endpoint
		}
	}
	routes, err := relay.NewArchiveRoutes(relay.ArchiveConfig{
		Store:    databases.store,
		Fence:    databases.fence,
		Archives: databases.archives,
		Verifier: verifier,
		// The `session.fork` and `session.rotate-key` bridges. The Server is the emitter because
		// those events cross to other nodes through the same fan-out every registry event uses --
		// the target machine's uplink may be held by a different process than the one serving this
		// request, and a bridge that only reached local sockets would drop the fork silently.
		Emitter:       server,
		Storage:       storage,
		ObjectDeleter: deleter,
		// The same grant key `/machines/{id}/keys` re-seals with (issue #980): archive keys in a
		// trusted workspace are held and served under it too. Nil keeps the archive plane exactly
		// as it was.
		GrantKey: cfg.GrantKey,
		Logger:   logging(),
	})
	if err != nil {
		return nil, "", err
	}
	return routes, description, nil
}

// describeTrust is the startup line's proxy posture.
//
// On the line at all because the two settings look identical from outside and behave completely
// differently: `none` behind Caddy means the whole deployment shares one rate-limit bucket, and
// `every-hop` in front of no proxy means every caller picks its own. Neither is visible from a
// request, a log record or a metric -- only from this line. The same field appears on
// `cadre-api`'s, because both read the same variable.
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

// describeCluster is the startup line's cluster field: never the DSN, always enough to tell a
// single-node relay from a node of many.
func describeCluster(cfg *relay.ServiceConfig) string {
	if cfg.RedisURL == "" {
		// Two facts, not one, because the same variable now decides two things whose "off" states
		// mean different things. Single-node is a supported deployment; an unwired org bus is a
		// privilege leak with no other symptom, so the line says both rather than letting the
		// second hide behind the first. See internal/relay/orgbus.go.
		return "single-node, org-bus disabled -- a workspace member removed in cadre-api keeps " +
			"their role on a daemon until it reconnects (no " + relay.EnvRedisURL + ")"
	}
	return "redis node=" + cfg.NodeID + " prefix=" + cfg.RedisPrefix + " (fan-out + org-bus)"
}

// databases is everything this binary reads: the authorization lattice, and `cadre-api`'s
// schema behind §4.3's floor and the lifecycle outbox.
type databases struct {
	store relay.Store
	// registry is the **write** side: `public."Session"` and `public."MachineFence"`, the registry
	// half §10.1 leaves with the relay. Backed by the read-write pool, and by a distinct type that
	// cannot reach the lattice -- see internal/relay/dbhandles.go.
	registry relay.RegistryStore
	// fence is the same object as `registry`, narrowed to the two lease methods the archive plane
	// reads. Nil alongside archives.
	fence relay.RegistryStore
	// archives is §6's control plane store, nil for a fixture relay: the archive tables are real
	// tables and there is no JSON fixture for them, so a fixture deployment serves no `/archives`
	// rather than serving one that fails on every call.
	archives relay.ArchiveStore
	// sweepable is the same object as `archives`, narrowed to the five reads and deletes the GC
	// sweeps use. Nil alongside archives, and a separate field because ArchiveStore and
	// ArchiveGCStore are deliberately separate interfaces: nothing that holds the route-facing one
	// can delete a row.
	sweepable relay.ArchiveGCStore
	// retention answers "which workspaces set a finite retention", which is the one question the
	// sweep asks of a table `cadre-api` owns. Backed by `internal/org`'s read-only Repository
	// rather than by a query written here, so the `archiveRetentionDays > 0` rule -- and the test
	// that fences it -- lives in exactly one place. Nil for a fixture relay.
	retention relay.ArchiveRetentionSource
	orgRepo   *org.Repository
	// grants is the `public."KeyGrant"` read behind `GET /machines/{id}/keys`. Never nil: on
	// Postgres it is the archive store, which already reads those rows for
	// `GET /archives/{id}/contents`, and on a fixture relay it is the in-memory registry -- so the
	// machine plane serves ten routes in both deployments rather than nine in one of them.
	grants relay.KeyGrantReader
	// ping is the health route's probe, nil when there is no database to probe.
	ping func(ctx context.Context) error
	// floor is nil when there is no database to read `authorization_epoch` from, which means no
	// revocation is enforced. Reachable only with a fixture store.
	floor     auth.EpochFloor
	lifecycle *lifecycle.Store
	// epoch is the read-only handle the floor and the watcher share, nil alongside floor.
	epoch *sql.DB
	// pools is every *sql.DB this process opened, by name, for the pool-saturation metrics.
	pools map[string]*sql.DB

	describeStore    string
	describeRegistry string
	describeFloor    string
	closers          []func()
}

func (d *databases) close() {
	for _, closer := range d.closers {
		closer()
	}
}

// openDatabases resolves both, and returns descriptions safe to log.
//
// The alternatives are not interchangeable in seriousness and the log line says which is live:
// a relay accidentally started against a fixture would authorize against a file, and a relay
// started with no floor would accept a revoked principal's token for the rest of its TTL. Both
// symptoms are verdicts that look plausible, so neither may be silent.
func openDatabases(cfg *relay.ServiceConfig) (*databases, error) {
	ctx, cancel := context.WithTimeout(context.Background(), startupBudget)
	defer cancel()

	resolved := &databases{lifecycle: lifecycle.NewStore(cfg.Schema), pools: map[string]*sql.DB{}}

	// One pool when the lattice and the floor are the same database, which is the production
	// shape today. Two only when they have genuinely been split.
	var latticeDB *db.DB
	if cfg.FixturePath != "" {
		fixture, err := relay.LoadFixtureStore(cfg.FixturePath)
		if err != nil {
			return nil, err
		}
		resolved.store = fixture
		resolved.registry = fixture.Registry()
		resolved.grants = fixture.Registry()
		resolved.describeStore = "FIXTURE (" + cfg.FixturePath + ") - not for production"
		resolved.describeRegistry = "FIXTURE (in memory) - not for production"
	} else {
		// The schema is named because internal/db requires one and refuses `public`. What this
		// process uses is the *Reader*, whose sessions run `default_transaction_read_only=on` --
		// see relay.PostgresStore for the two layers that keep this service off the relay's
		// writer generation (§10.1).
		database, err := db.Open(ctx, db.Config{URL: cfg.DatabaseURL, Schema: cfg.Schema})
		if err != nil {
			return nil, err
		}
		resolved.closers = append(resolved.closers, func() { _ = database.Close() })
		resolved.pools["reader"], resolved.pools["writer"] = database.Reader, database.Writer
		latticeDB = database
		// One call, both stores, and the pools paired inside it. See relay.NewPostgresStores for
		// why handing each store its own pool at this call site is a mistake worth making
		// impossible rather than a convention worth documenting.
		resolved.store, resolved.registry = relay.NewPostgresStores(database)
		resolved.fence = resolved.registry
		// A third store over the same `*db.DB`, pairing the handles itself for the reason
		// NewPostgresStores gives: reads of `Workspace` and `User` go to the read-only pool and
		// writes of the three archive tables to the read-write one, and a call site cannot express
		// the swap.
		archiveStore := relay.NewPostgresArchiveStore(database)
		resolved.archives = archiveStore
		resolved.sweepable = archiveStore
		// The same object again, as `GET /machines/{id}/keys`'s reader. Assigned here and not
		// beside `archives` because the two are *not* the same lifetime: `archives` is dropped
		// when a deployment has no object store (openArchive), and the key-grant read must
		// survive that -- the grants are rows in `public."KeyGrant"`, and serving them needs no
		// S3 at all. Missing this line is how a Postgres relay came to refuse to boot with
		// "the machine plane needs a key-grant reader" while a fixture relay started fine.
		resolved.grants = archiveStore
		// The read-only pool, because `public."Workspace"` is `cadre-api`'s table and this service
		// only ever reads it -- the same handle FindWorkspaceArchiveSettings uses, reached through
		// the package that owns the query.
		repo := org.NewRepository(database.Reader)
		resolved.orgRepo = repo
		resolved.retention = orgRetention{repo: repo}
		resolved.ping = database.Ping
		resolved.describeStore = "postgres (read-only)"
		resolved.describeRegistry = `postgres public."Session" + public."MachineFence" (read-write)`
	}

	switch {
	case cfg.EpochURL == "":
		// No database at all. LoadConfig defaults EpochURL to DATABASE_URL, so this is only
		// reachable with a fixture store and no override -- i.e. a test relay.
		resolved.describeFloor = "NONE - revocation is not enforced"
	case latticeDB != nil && cfg.EpochURL == cfg.DatabaseURL:
		resolved.epoch = latticeDB.Reader
		resolved.describeFloor = cfg.Schema + ".authorization_epoch (read-only, shared pool)"
	default:
		database, err := db.Open(ctx, db.Config{URL: cfg.EpochURL, Schema: cfg.Schema})
		if err != nil {
			return nil, err
		}
		resolved.closers = append(resolved.closers, func() { _ = database.Close() })
		resolved.epoch = database.Reader
		resolved.pools["epoch"] = database.Reader
		resolved.describeFloor = cfg.Schema + ".authorization_epoch (read-only, own pool)"
	}
	if resolved.epoch != nil {
		resolved.floor = auth.NewLifecycleFloor(resolved.lifecycle, resolved.epoch)
	}
	return resolved, nil
}

// healthWiring is the seam between the health route and the revocation watcher.
//
// The two are built in the wrong order to hand one to the other: the reporter has to exist before
// `http.Server` is constructed, and the watcher cannot be primed until after the listener is bound
// (see the argument on Prime). Rather than reorder a startup sequence whose order is load-bearing,
// the reporter holds this and asks it each time.
//
// The nil case is not a placeholder: a relay with no epoch database runs no watcher, and this
// reports "not running", which is what omits `outbox` from the health body entirely.
type healthWiring struct {
	mu      sync.Mutex
	watcher *relay.RevocationWatcher
	sweeper *relay.VisibilityWatcher
	shares  *relay.ShareWatcher
}

func (h *healthWiring) install(watcher *relay.RevocationWatcher) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.watcher = watcher
}

func (h *healthWiring) installVisibility(watcher *relay.VisibilityWatcher) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.sweeper = watcher
}

func (h *healthWiring) installShares(watcher *relay.ShareWatcher) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.shares = watcher
}

func (h *healthWiring) status() (relay.RevocationStatus, bool) {
	h.mu.Lock()
	watcher := h.watcher
	h.mu.Unlock()
	if watcher == nil {
		return relay.RevocationStatus{}, false
	}
	return watcher.Status(), true
}

func (h *healthWiring) visibility() (relay.VisibilityStatus, bool) {
	h.mu.Lock()
	watcher := h.sweeper
	h.mu.Unlock()
	if watcher == nil {
		return relay.VisibilityStatus{}, false
	}
	return watcher.Status(), true
}

func (h *healthWiring) shareSweep() (relay.ShareStatus, bool) {
	h.mu.Lock()
	watcher := h.shares
	h.mu.Unlock()
	if watcher == nil {
		return relay.ShareStatus{}, false
	}
	return watcher.Status(), true
}

// openArchiveGC resolves §6's sweeps, and returns the startup line's description of what it
// resolved.
//
// # Four outcomes, and the log line distinguishes all four
//
//  1. **No archive store** (a fixture relay). Nil, and `/health` omits `archivegc` entirely --
//     there are no archive tables to sweep, so `disabled` would be a claim about a deployment
//     rather than a gap in one.
//  2. **An archive store and the flag off.** The supported state until the cutover, and the
//     default. Nothing is swept; the line and `/health` both say retention is unenforced.
//  3. **The flag on with no object store.** Refused by LoadConfig, so it does not reach here: the
//     sweep would delete rows naming objects it cannot delete, stranding ciphertext permanently.
//  4. **The flag on with an object store.** Both sweeps run, eagerly at boot and then on the
//     interval.
//
// # A second S3ArchiveStorage rather than openArchive's
//
// The two are built at different points -- the health reporter needs the sweeper's status before
// the archive routes exist -- and S3ArchiveStorage is a validated configuration with no connection,
// no cache and no mutable field, so two of them cost a struct. Threading one through would mean
// reordering a startup sequence whose order is load-bearing (see healthWiring for the last time
// that came up) to save an allocation.
func openArchiveGC(cfg *relay.ServiceConfig, databases *databases) (*relay.ArchiveGC, string, error) {
	if databases.sweepable == nil {
		return nil, "NONE - no archive store (fixture relay); nothing to sweep", nil
	}
	var storage relay.ArchiveObjectDeleter
	if cfg.Archive != nil {
		built, err := relay.NewS3ArchiveStorage(*cfg.Archive)
		if err != nil {
			return nil, "", err
		}
		storage = built
	}
	gc, err := relay.NewArchiveGC(relay.ArchiveGCConfig{
		Enabled:        cfg.ArchiveGC,
		Interval:       cfg.ArchiveGCInterval,
		UnconfirmedTTL: cfg.ArchiveUnconfirmedTTL,
		Archives:       databases.sweepable,
		Workspaces:     databases.retention,
		Storage:        storage,
		Logger:         logging(),
	})
	if err != nil {
		return nil, "", err
	}
	if !cfg.ArchiveGC {
		// The consequence, not the setting. A relay that is not sweeping looks identical from
		// every other angle to one with nothing to sweep, which is why this sentence names what
		// stops rather than saying "disabled".
		return gc, "DISABLED - Workspace.archiveRetentionDays is not enforced by this relay and " +
			"unconfirmed chunk slots accumulate forever; set " + relay.EnvArchiveGC +
			"=true once the TypeScript relay is stopped (two sweepers on one bucket is duplicated " +
			"destructive work on rows nothing fences)", nil
	}
	return gc, "every " + cfg.ArchiveGCInterval.String() +
		", unconfirmed chunks older than " + cfg.ArchiveUnconfirmedTTL.String(), nil
}

// archiveGCStatus adapts the sweeper to the health route's optional-dependency shape.
//
// Nil in, nil out, which is what omits the `archivegc` key for a relay that has no archive store.
func archiveGCStatus(gc *relay.ArchiveGC) func() (relay.ArchiveGCStatus, bool) {
	if gc == nil {
		return nil
	}
	return func() (relay.ArchiveGCStatus, bool) { return gc.Status(), true }
}

// archiveStorageHealth builds `/health`'s archive storage probe and configuration-contradiction
// reporter (#169 §D Q6). Returns nil on a fixture relay with no archive database.
func archiveStorageHealth(cfg *relay.ServiceConfig, databases *databases) func(context.Context) (relay.DependencyStatus, []string) {
	if databases.archives == nil {
		return nil
	}
	var storage *relay.S3ArchiveStorage
	if cfg.Archive != nil {
		if built, err := relay.NewS3ArchiveStorage(*cfg.Archive); err == nil {
			storage = built
		}
	}
	repo := databases.orgRepo
	return func(ctx context.Context) (relay.DependencyStatus, []string) {
		var warnings []string
		status := relay.DependencyDisabled
		if storage != nil {
			if err := storage.ProbeBucket(ctx); err != nil {
				status = relay.DependencyDown
			} else {
				status = relay.DependencyUp
			}
		} else if repo != nil {
			if n, err := repo.CountWorkspacesWithArchivesEnabled(ctx); err == nil && n > 0 {
				warnings = append(warnings, "archive enabled on workspace(s) with no archive storage configured")
			}
		}
		if !cfg.ArchiveGC && repo != nil {
			if ws, err := repo.ListWorkspacesWithArchiveRetention(ctx); err == nil && len(ws) > 0 {
				warnings = append(warnings, "archiveRetentionDays configured on workspace(s) while archive GC is disabled")
			}
		}
		return status, warnings
	}
}

// orgRetention adapts `internal/org`'s read-only Repository to the sweep's retention source.
//
// The adapter exists so `internal/relay` does not import `internal/org` for a workspace id and an
// integer: the sweep's seam is two fields, the query is org's, and this is the ten lines that keep
// both true. `ListWorkspacesWithArchiveRetention` already filters `archiveRetentionDays > 0` --
// zero is the column default and means "keep forever" -- and the sweep applies the same rule again
// on the value below, because a seam with one implementation today has two tomorrow.
type orgRetention struct{ repo *org.Repository }

func (o orgRetention) ListWorkspacesWithArchiveRetention(ctx context.Context) ([]relay.ArchiveRetentionWindow, error) {
	workspaces, err := o.repo.ListWorkspacesWithArchiveRetention(ctx)
	if err != nil {
		return nil, err
	}
	windows := make([]relay.ArchiveRetentionWindow, 0, len(workspaces))
	for _, workspace := range workspaces {
		windows = append(windows, relay.ArchiveRetentionWindow{
			WorkspaceID: workspace.ID, RetentionDays: workspace.ArchiveRetentionDays,
		})
	}
	return windows, nil
}

// openKeySet resolves the verification keys, and returns the startup line's description of what
// it resolved.
//
// Two modes, and the startup line names which one is live because they differ in a way an
// operator has to know: the fetched set notices a signing-key rotation on its own, and the file
// does not. A relay that would need a restart to accept freshly-minted tokens must not look like
// one that would not.
//
// The URL mode's first fetch happens here, synchronously, inside the same startup budget the
// databases get -- so a relay that cannot reach cadre-api fails to start rather than booting into
// a state where every token in the deployment is rejected by a service reporting itself healthy.
func openKeySet(cfg *relay.ServiceConfig) (auth.KeySource, string, error) {
	if cfg.JWKSURL == "" {
		keys, err := auth.NewKeySet(cfg.JWKS)
		if err != nil {
			return nil, "", err
		}
		return keys, fmt.Sprintf("file (%d key(s), static - a signing-key rotation needs a restart)",
			len(cfg.JWKS.Keys)), nil
	}

	ctx, cancel := context.WithTimeout(context.Background(), startupBudget)
	defer cancel()
	remote, err := auth.NewRemoteKeySet(ctx, auth.RemoteKeySetOptions{
		URL: cfg.JWKSURL,
		// Without this a refresh that fails is silent: the previous keys keep serving, health
		// stays green, and tokens signed by a rotated key fail as ordinary unknown-`kid` 401s
		// pointing at the tokens rather than at the endpoint. Bounded by the resolver's own
		// cooldown, so this cannot flood.
		OnRefreshError: func(err error) {
			log.Printf("cadre-relay WARN the key set could not be refreshed, so the previously "+
				"fetched keys are still in use and a rotated signing key will not be accepted "+
				"until this succeeds: %v", err)
		},
	})
	if err != nil {
		return nil, "", err
	}
	description := fmt.Sprintf("fetched from %s (refreshes)", redactURL(cfg.JWKSURL))
	if cfg.PlaintextJWKS {
		description += " PLAINTEXT - the trust anchor is unauthenticated; anyone on the path to " +
			"it can substitute the signing key"
	}
	return remote, description, nil
}

// redactURL reduces a URL to scheme://host/path for logging.
//
// config.go already refuses a JWKS URL carrying userinfo, so this is the second line of the same
// defence rather than the first: it drops the query and fragment, which that check does not look
// at and which can carry a signature or a token in a URL that is otherwise perfectly valid.
// Falls back to naming nothing rather than echoing an input it could not parse.
func redactURL(raw string) string {
	parsed, err := url.Parse(raw)
	if err != nil {
		return "(unparseable url)"
	}
	return parsed.Scheme + "://" + parsed.Host + parsed.Path
}
