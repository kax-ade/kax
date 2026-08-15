// Package accounts is the write half of the identity tables: accounts, devices and refresh
// tokens, gated by the writer generation of §10.1.
//
// # Why this exists and why it is separate from internal/identity
//
// internal/identity reads `public."User"`, `"Device"` and `"RefreshToken"` through a pool
// Postgres will not let it write, and is asserted to expose no write method. That is §10.1's
// first step. This package is the second: the same tables, through `db.DB.Writer`, behind a
// gate that refuses every call until the `writer_generation` row names `cadre-api`.
//
// The split is the same one internal/recovery makes against the same reader, and for the same
// reason stated there: the difference between the two handles is the whole of the safety
// argument, and a comment saying so is worth nothing the first time somebody adds a method to
// the wrong type.
//
// # Why this is a second Writer rather than six methods on recovery.Writer
//
// They gate the same table group with the same claim, and a reader is entitled to ask why the
// gate is written twice. Three reasons, in order of weight:
//
//  1. **The grants differ, and the difference is the point.** `cadre_api_writer` holds
//     column-level UPDATE on `User."recoveryPublicKey"/"recoveryCodeWrap"` for the recovery
//     path and column-level INSERT on the account columns for this one. A single type whose
//     methods spanned both would make "what may this write path touch" unanswerable from a
//     type, which is exactly what the column-level grants exist to keep answerable.
//  2. **They flip together but are deployed apart.** The recovery routes moved in an earlier
//     slice and these in this one; a shared type would have made the earlier slice's surface
//     grow silently.
//  3. Session's transaction is unexported and no method returns it, so two Sessions cannot
//     share one -- which is the property that makes "every write asserts the generation in its
//     own transaction" structural rather than conventional.
//
// What is *not* duplicated is the rule: writergen.Store.AssertWriter is the single
// implementation of the comparison, and Do below does nothing but begin, assert, call back,
// commit -- in that order, which is the mechanism. See internal/recovery/writer.go's preamble
// for the full argument about why the assertion has to be inside the transaction; it is not
// repeated here.
package accounts

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/writergen"
)

// ErrNotWriter reports that `cadre-api` does not hold the writer generation for the identity
// table group, so the write was refused before anything was written.
//
// A separate sentinel from recovery.ErrNotWriter rather than a shared one: the two are the same
// *fact* about the same row, but a caller matching on one must not accidentally match a refusal
// that came from a route it does not serve, and the HTTP layer maps them at different call
// sites. The wrapped `*writergen.Refusal` -- and with it the ahead/stale/foreign verdict an
// operator needs -- is reachable through `errors.As` on either.
var ErrNotWriter = errors.New("accounts: cadre-api does not hold the writer generation for the identity tables")

// Writer is the write path for the account tables, gated by the writer generation.
//
// The pool is unexported, no method returns it, and no method returns a transaction: the only
// way to write through this type is inside a callback Do has already asserted for.
type Writer struct {
	pool  *sql.DB
	gen   *writergen.Store
	claim writergen.Claim
}

// NewWriter builds the write path.
//
// `holder` is pinned to `cadre-api` and `generation` is a parameter that is deliberately not
// read from the database -- recovery.NewWriter's doc carries the full reasoning for both, and
// it applies here unchanged: deriving the generation from the row the assertion compares
// against would make `ahead` unreachable and would make "bump to the same holder to fence every
// in-flight writer" do nothing.
//
// Panics rather than returning an error: this is built once at startup from configuration
// internal/config has already validated.
func NewWriter(pool *sql.DB, gen *writergen.Store, generation int64) *Writer {
	if pool == nil {
		panic("accounts.NewWriter: a read-write *sql.DB is required (db.DB.Writer)")
	}
	if gen == nil {
		panic("accounts.NewWriter: a *writergen.Store is required; there is no ungated write path")
	}
	if generation <= 0 {
		panic("accounts.NewWriter: the claimed generation must be positive; generation 0 is not a " +
			"valid holder state (see the CHECK in migration 00001)")
	}
	return &Writer{
		pool:  pool,
		gen:   gen,
		claim: writergen.Claim{Generation: generation, Holder: writergen.ServiceAPI},
	}
}

// Claim is what this writer presents, for a startup log line. Carries no secret.
func (w *Writer) Claim() writergen.Claim { return w.claim }

// Do runs one write transaction: begin, assert the generation, call back, commit.
//
// The order is the mechanism, and is asserted by racing a cutover against an in-flight write
// (TestAnAccountWriteHoldsTheGenerationForItsWholeTransaction). Moving the assertion after the
// callback, or onto the pool instead of the transaction, turns it into a check-then-act and
// that test goes red.
//
// A refusal is returned as ErrNotWriter **before the callback runs at all**, so a request this
// service will not serve never reaches a validation rule, a password comparison or a row. A
// callback error rolls back and is returned unchanged, which is what lets the routes use their
// own sentinels for the relay's 400/401/403/409 answers and still be sure nothing committed.
func (w *Writer) Do(ctx context.Context, fn func(context.Context, *Session) error) error {
	tx, err := w.pool.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("accounts: opening a write transaction: %w", err)
	}
	// Unconditional, and harmless after a successful Commit (`sql.ErrTxDone`). It is also what
	// releases the generation row's share lock when the callback fails, so a refused or
	// rejected request does not leave a cutover blocked.
	defer func() { _ = tx.Rollback() }()

	if err := w.gen.AssertWriter(ctx, tx, writergen.GroupIdentity, w.claim); err != nil {
		var refusal *writergen.Refusal
		if errors.As(err, &refusal) {
			return fmt.Errorf("%w: %w", ErrNotWriter, refusal)
		}
		// Not a refusal: a missing generation row, a dead connection, a cancelled context.
		// Deliberately *not* ErrNotWriter -- those are broken infrastructure rather than the
		// designed pre-flip state.
		return fmt.Errorf("accounts: asserting the identity writer generation: %w", err)
	}

	if err := fn(ctx, &Session{tx: tx}); err != nil {
		return err
	}
	return tx.Commit()
}

// Session is a transaction on which the writer generation has already been asserted.
//
// Constructed only by Do. The transaction is unexported and no method returns it, so a caller
// cannot smuggle it somewhere the assertion is not in force -- and cannot open a savepoint,
// which writergen.AssertWriter documents as the one thing that would silently release its fence
// while leaving the assertion looking successful.
type Session struct {
	tx *sql.Tx
}
