package org

import (
	"context"
	"database/sql"
	"fmt"
)

/*
The write half of the org tables.

# This is the third copy of a ten-line transaction, and that is on purpose

internal/recovery/writer.go and internal/accounts/writer.go carry the same Do. The reasons the
write path is a type per table group rather than one shared type are set out in
internal/accounts/writer.go's preamble and apply here unchanged; the sharpest of them is that
"what may this write path touch" has to stay answerable from a type, because the column-level
grants exist to keep it answerable.

# What used to be in front of it

A writer-generation assertion, run inside every one of these transactions, refusing the write
unless a row in `writer_generation` named this service the owner of the org tables. It was there
because the TypeScript relay wrote the same tables during the cutover. It is gone with that relay
-- see internal/accounts/writer.go for the fuller note, including why the fence outlived the
routes it guarded by one step.
*/

// Writer is the write path for the org tables.
//
// The pool is unexported, no method returns it, and no method returns a transaction: the only way
// to write through this type is inside a callback Do opened a transaction for.
type Writer struct {
	pool *sql.DB
	// inviteCode mints a workspace invite code. A field rather than a package function so the
	// collision-retry path in CreateWorkspaceInvite can be reached by a test: a ~50-bit code space
	// does not collide on demand, and a retry loop nothing ever enters is a retry loop nobody has
	// checked. Unexported and set only by NewWriter, so production has exactly one generator.
	inviteCode func() (string, error)
}

// NewWriter builds the write path.
//
// Panics rather than returning an error: built once at startup from configuration internal/config
// has already validated.
func NewWriter(pool *sql.DB) *Writer {
	if pool == nil {
		panic("org.NewWriter: a read-write *sql.DB is required (db.DB.Writer)")
	}
	return &Writer{pool: pool, inviteCode: generateInviteCode}
}

// Do runs one write transaction: begin, call back, commit.
//
// A callback error rolls back and is returned unchanged, which is what lets the routes use their
// own sentinels for the 400/401/403/409 answers and still be sure nothing committed -- and it is
// what makes the cascades of DeleteWorkspace, DeleteWorkspaceProject and RemoveWorkspaceMember
// all-or-nothing even when the caller aborts after them.
func (w *Writer) Do(ctx context.Context, fn func(context.Context, *Session) error) error {
	tx, err := w.pool.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("org: opening a write transaction: %w", err)
	}
	// Unconditional, and harmless after a successful Commit (`sql.ErrTxDone`).
	defer func() { _ = tx.Rollback() }()

	if err := fn(ctx, &Session{tx: tx, inviteCode: w.inviteCode}); err != nil {
		return err
	}
	return tx.Commit()
}

// Session is one write transaction.
//
// Constructed only by Do. The transaction is unexported and no method returns it, so a caller
// cannot smuggle it out of the request that opened it.
//
// # Reads live here too, and that is the point
//
// Several methods below read before they write -- the projects a workspace delete has to unlink,
// the role an invite carries. Those reads run on **this transaction**, not through Repository: a
// rule read on another connection can be stale by the time the write lands, and each of them
// decides whether the write happens at all. The relay has exactly that race in several of these
// routes.
type Session struct {
	tx *sql.Tx
	// inviteCode is the Writer's generator, carried so CreateWorkspaceInvite has one. Never nil:
	// Do is the only constructor and NewWriter is the only way to build a Writer.
	inviteCode func() (string, error)
}
