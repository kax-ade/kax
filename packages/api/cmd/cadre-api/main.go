// Command cadre-api is the identity service of the Go services migration (§4.1).
//
// In this slice it does two things: publish the Ed25519 public key the relay verifies
// tokens against, and answer a liveness check. Token *issuance* exists as an internal
// function with no route in front of it, because there is nothing to authenticate a caller
// with yet - see internal/server.
package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/config"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/server"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/tokens"
)

// How long an in-flight request gets to finish once a shutdown signal arrives. Both routes
// answer from memory, so this is generous; it exists so a rolling deploy does not sever a
// JWKS fetch mid-body and leave a relay briefly unable to verify anything.
const shutdownGrace = 5 * time.Second

func main() {
	// Log to stderr with no timestamp: the container runtime stamps and collects it, and a
	// second timestamp in the line is noise a log query has to strip.
	logger := log.New(os.Stderr, "cadre-api ", 0)
	if err := run(logger); err != nil {
		logger.Printf("fatal: %v", err)
		os.Exit(1)
	}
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
	// Built here and not used by any route yet - deliberately, and checked at startup so
	// that an issuer policy the config allows but the issuer refuses fails now rather than
	// on the first mint attempt in a later slice.
	if _, err := tokens.NewIssuer(signer, tokens.IssuerConfig{
		Issuer:          cfg.Issuer,
		UserAudience:    cfg.UserAudience,
		MachineAudience: cfg.MachineAudience,
		AccessTokenTTL:  cfg.AccessTokenTTL,
	}); err != nil {
		return err
	}

	httpServer := &http.Server{
		Addr:    cfg.Addr,
		Handler: server.New(server.Config{Signer: signer}),
		// A client that opens a connection and never finishes its request headers would
		// otherwise hold a goroutine indefinitely; net/http has no default.
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	// Everything on this line is public: the addr is in the deployment config, `iss` and the
	// audiences are in every token, and `kid` is in the JWKS this process serves. The seed
	// is not here and has no String method that could put it here by accident.
	logger.Printf("listening on %s (iss=%q aud=%q/%q kid=%q ttl=%s)",
		cfg.Addr, cfg.Issuer, cfg.UserAudience, cfg.MachineAudience, signer.Kid(), cfg.AccessTokenTTL)

	// Signal handling is set up *before* Serve, so a SIGTERM arriving during startup is
	// still honoured rather than killing the process by default disposition.
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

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
