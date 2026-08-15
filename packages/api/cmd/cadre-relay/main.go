// Command cadre-relay is the Go relay of the services migration (architecture §9), at its
// first vertical slice.
//
// It serves one path -- `/relay/v1`, the raw-WebSocket protocol of `docs/relay-ws-protocol.md`
// -- and does three things on it: authenticate a principal, authorize room joins against the
// role lattice, and forward frames and signals between clients and machine uplinks. Everything
// else the TypeScript relay does (the registry, presence, the archive plane, the writer fence,
// the REST surface) is deliberately absent; internal/relay's package doc lists it and says what
// a caller asking for it gets.
//
// A separate binary from cadre-api, in the same Go module. internal/relay's package doc
// explains why the module is shared: Go's internal rule keys on the import path, so a module of
// its own could not import internal/auth without either duplicating the token verifier or
// lifting it into a third module.
package main

import (
	"context"
	"errors"
	"log"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/auth"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/db"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/relay"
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
	logger := log.New(os.Stderr, "cadre-relay ", 0)
	if err := run(logger); err != nil {
		logger.Printf("fatal: %v", err)
		os.Exit(1)
	}
}

func run(logger *log.Logger) error {
	cfg, err := relay.LoadConfig(relay.OSEnv)
	if err != nil {
		// The multi-problem error formats one line per problem, so a fresh .env is fixed in one
		// pass instead of one restart per typo.
		return err
	}

	keys, err := auth.NewKeySet(cfg.JWKS)
	if err != nil {
		return err
	}
	verifier, err := auth.NewVerifier(auth.VerifierConfig{
		Keys:            keys,
		Issuer:          cfg.Issuer,
		UserAudience:    cfg.UserAudience,
		MachineAudience: cfg.MachineAudience,
		// No epoch floor. §4.3's floor lives in `api.authorization_epoch`, which this process
		// does not own and does not read in this slice, so a revoked principal keeps its access
		// here until the token expires. Named rather than defaulted silently: this is the single
		// most important thing missing from this binary's security posture, and the TypeScript
		// relay -- which does consume the outbox -- remains the enforcement point.
		Floor: nil,
	})
	if err != nil {
		return err
	}

	store, describeStore, closeStore, err := openStore(cfg)
	if err != nil {
		return err
	}
	defer closeStore()

	server, err := relay.NewServer(relay.Config{
		Store:    store,
		Verifier: verifier,
		Logger:   slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo})),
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

	httpServer := &http.Server{
		Handler: server.Handler(),
		// ReadHeaderTimeout only. The other three would apply to the hijacked WebSocket
		// connection and kill every long-lived socket at the deadline: `WriteTimeout` in
		// particular is an absolute deadline from the start of the connection, not an idle
		// timeout, so a value of any size is a periodic mass disconnect. The protocol's own
		// 10-second handshake deadline is what bounds an unauthenticated socket.
		ReadHeaderTimeout: 5 * time.Second,
	}

	// Everything on this line is public: the address, the pinned `iss`, and the audiences that
	// appear in every token. Not here: the DSN, which carries a password and is described by
	// `describeStore` without naming a host or a user.
	logger.Printf("listening on %s path=%s (iss=%q aud=%q/%q store=%s)",
		listener.Addr(), relay.Path, cfg.Issuer, cfg.UserAudience, cfg.MachineAudience, describeStore)

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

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

// openStore builds the lattice's store and returns a description safe to log.
//
// The two stores are not interchangeable in seriousness and the log line says which is live:
// a relay accidentally started against a fixture would authorize against a file, and the only
// symptom would be verdicts that look plausible.
func openStore(cfg *relay.ServiceConfig) (store relay.Store, describe string, closeStore func(), err error) {
	if cfg.FixturePath != "" {
		fixture, err := relay.LoadFixtureStore(cfg.FixturePath)
		if err != nil {
			return nil, "", nil, err
		}
		return fixture, "FIXTURE (" + cfg.FixturePath + ") - not for production", func() {}, nil
	}

	ctx, cancel := context.WithTimeout(context.Background(), startupBudget)
	defer cancel()
	// The `api` schema is named because internal/db requires one and refuses `public`; nothing
	// in this binary reads or writes it. What this process actually uses is the *Reader*, whose
	// sessions run `default_transaction_read_only=on` -- see relay.PostgresStore for the two
	// layers that keep this service off the relay's writer generation (§10.1).
	database, err := db.Open(ctx, db.Config{URL: cfg.DatabaseURL, Schema: "api"})
	if err != nil {
		return nil, "", nil, err
	}
	return relay.NewPostgresStore(database.Reader), "postgres (read-only)",
		func() { _ = database.Close() }, nil
}
