// Package accounts is the write half of the identity tables: accounts, devices and refresh
// tokens.
//
// # Why this exists and why it is separate from internal/identity
//
// internal/identity reads `public."User"`, `"Device"` and `"RefreshToken"` through a pool
// Postgres will not let it write, and is asserted to expose no write method. This package is
// the other half: the same tables, through `db.DB.Writer`.
//
// The split is the same one internal/recovery makes against the same reader, and for the same
// reason stated there: the difference between the two handles is the whole of the safety
// argument, and a comment saying so is worth nothing the first time somebody adds a method to
// the wrong type.
//
// # Why this is a second Writer rather than six methods on recovery.Writer
//
// They write the same tables, and a reader is entitled to ask why there are two types. Two
// reasons:
//
//  1. **The grants differ, and the difference is the point.** A deployment that separates the
//     write role gives column-level UPDATE on `User."recoveryPublicKey"/"recoveryCodeWrap"` for
//     the recovery path and column-level INSERT on the account columns for this one. A single
//     type whose methods spanned both would make "what may this write path touch" unanswerable
//     from a type, which is exactly what column-level grants exist to keep answerable.
//  2. Session's transaction is unexported and no method returns it, so two Sessions cannot
//     share one -- which keeps "one request, one transaction" structural rather than
//     conventional.
//
// # What used to be here
//
// Until the TypeScript relay was deleted, every write on this path asserted a writer generation
// inside its own transaction: a row in `writer_generation` named which service owned the
// identity tables, and a stale writer's commit failed rather than racing. That machinery
// existed because two services wrote these tables during the cutover. One does now, so the
// assertion had nothing left to compare against and went with the relay it fenced.
//
// The order was not incidental and is worth keeping in the record: the fence was the only
// mechanism available for proving the relay's *process* had stopped writing -- it implements no
// graceful shutdown -- so it was removed after that process was gone, not before. See the
// migration spec, §1 and §5 steps 8-9.
package accounts

import (
	"context"
	"database/sql"
	"fmt"
)

// Writer is the write path for the account tables.
//
// The pool is unexported, no method returns it, and no method returns a transaction: the only
// way to write through this type is inside a callback Do opened a transaction for.
type Writer struct {
	pool *sql.DB
}

// NewWriter builds the write path.
//
// Panics rather than returning an error: this is built once at startup from configuration
// internal/config has already validated.
func NewWriter(pool *sql.DB) *Writer {
	if pool == nil {
		panic("accounts.NewWriter: a read-write *sql.DB is required (db.DB.Writer)")
	}
	return &Writer{pool: pool}
}

// Do runs one write transaction: begin, call back, commit.
//
// A callback error rolls back and is returned unchanged, which is what lets the routes use
// their own sentinels for the 400/401/403/409 answers and still be sure nothing committed.
func (w *Writer) Do(ctx context.Context, fn func(context.Context, *Session) error) error {
	tx, err := w.pool.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("accounts: opening a write transaction: %w", err)
	}
	// Unconditional, and harmless after a successful Commit (`sql.ErrTxDone`).
	defer func() { _ = tx.Rollback() }()

	if err := fn(ctx, &Session{tx: tx}); err != nil {
		return err
	}
	return tx.Commit()
}

// Session is one write transaction.
//
// Constructed only by Do. The transaction is unexported and no method returns it, so a caller
// cannot smuggle it out of the request that opened it.
type Session struct {
	tx *sql.Tx
}
