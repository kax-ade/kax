package org

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/writergen"
)

/*
The write half of the org tables, and the generation gate in front of it.

# This is the third copy of a ten-line transaction, and that is on purpose

internal/recovery/writer.go and internal/accounts/writer.go carry the same Do. What is *not*
copied is the rule: writergen.Store.AssertWriter is the single implementation of the comparison,
and Do does nothing but begin, assert, call back, commit -- in that order, which is the
mechanism. The reasons the gate is a type per table group rather than one shared type are set out
in internal/accounts/writer.go's preamble and apply here unchanged; the sharpest of them is that
"what may this write path touch" has to stay answerable from a type, because the column-level
grants exist to keep it answerable.

# Why the org tables are in the `identity` group

`writer_generation` has one group today and migration 00001 seeds it: `identity`, described there
as "the identity tables in `public` that `cadre-api` reads and the relay still writes". Every
table this package writes -- `Workspace`, `WorkspaceMember`, `WorkspaceProject`,
`WorkspaceProjectMember`, `ProjectCheckout`, `AuthKey`, `WorkspaceInvite`, `Machine` -- is in
`public` and is written by the relay today, so they transfer with it or the group is not the unit
that flips together (see writergen.TableGroup: transferring `Workspace` without `WorkspaceMember`
would leave a foreign key with a writer on each side).

Note what this does **not** claim: the relay's own org writes are not fenced. `identityWrite` is
called from seventeen sites in `store-prisma.ts` and none of them is an org route (the
authorization matrix §B.3 "Fifteenth" checked this and recorded that no route in the matrix can
currently answer 503). So during the overlap the fence stops *this* service writing before the
cutover; it does not stop the relay writing after it. What makes the cutover safe is the ordering
of spec §5 step 8 -- bump away from `cadre-relay` first, then stop the process -- and the fence is
what makes that bump bite.
*/

// ErrNotWriter reports that `cadre-api` does not hold the writer generation for the table group
// these writes belong to, so the write was refused before anything was written.
//
// A separate sentinel from accounts.ErrNotWriter and recovery.ErrNotWriter rather than a shared
// one, for the reason accounts' doc gives: they are the same *fact* about the same row, but a
// caller matching on one must not accidentally match a refusal that came from a route it does not
// serve. The wrapped `*writergen.Refusal` -- and with it the ahead/stale/foreign verdict an
// operator needs -- is reachable through `errors.As` on any of them.
var ErrNotWriter = errors.New("org: cadre-api does not hold the writer generation for the org tables")

// Writer is the write path for the org tables, gated by the writer generation.
//
// The pool is unexported, no method returns it, and no method returns a transaction: the only way
// to write through this type is inside a callback Do has already asserted for.
type Writer struct {
	pool  *sql.DB
	gen   *writergen.Store
	claim writergen.Claim
	// inviteCode mints a workspace invite code. A field rather than a package function so the
	// collision-retry path in CreateWorkspaceInvite can be reached by a test: a ~50-bit code space
	// does not collide on demand, and a retry loop nothing ever enters is a retry loop nobody has
	// checked. Unexported and set only by NewWriter, so production has exactly one generator.
	inviteCode func() (string, error)
}

// NewWriter builds the write path.
//
// `holder` is pinned to `cadre-api` and `generation` is a parameter that is deliberately not read
// from the database. recovery.NewWriter's doc carries the full reasoning for both and it applies
// here unchanged: deriving the generation from the row the assertion compares against would make
// `ahead` unreachable, and would make "bump to the same holder to fence every in-flight writer"
// do nothing.
//
// Panics rather than returning an error: built once at startup from configuration internal/config
// has already validated.
func NewWriter(pool *sql.DB, gen *writergen.Store, generation int64) *Writer {
	if pool == nil {
		panic("org.NewWriter: a read-write *sql.DB is required (db.DB.Writer)")
	}
	if gen == nil {
		panic("org.NewWriter: a *writergen.Store is required; there is no ungated write path")
	}
	if generation <= 0 {
		panic("org.NewWriter: the claimed generation must be positive; generation 0 is not a " +
			"valid holder state (see the CHECK in migration 00001)")
	}
	return &Writer{
		pool:       pool,
		gen:        gen,
		claim:      writergen.Claim{Generation: generation, Holder: writergen.ServiceAPI},
		inviteCode: generateInviteCode,
	}
}

// Claim is what this writer presents, for a startup log line. Carries no secret.
func (w *Writer) Claim() writergen.Claim { return w.claim }

// Do runs one write transaction: begin, assert the generation, call back, commit.
//
// The order is the mechanism, and is asserted by racing a cutover against an in-flight write
// (TestAnOrgWriteHoldsTheGenerationForItsWholeTransaction). Moving the assertion after the
// callback, or onto the pool instead of the transaction, turns it into a check-then-act and that
// test goes red.
//
// A refusal is returned as ErrNotWriter **before the callback runs at all**, so a request this
// service will not serve never reaches a containment check, a validation rule or a row. A
// callback error rolls back and is returned unchanged, which is what lets the routes use their own
// sentinels for the relay's 400/401/403/409 answers and still be sure nothing committed -- and it
// is what makes the cascades of DeleteWorkspace, DeleteWorkspaceProject and RemoveWorkspaceMember
// all-or-nothing even when the caller aborts after them.
func (w *Writer) Do(ctx context.Context, fn func(context.Context, *Session) error) error {
	tx, err := w.pool.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("org: opening a write transaction: %w", err)
	}
	// Unconditional, and harmless after a successful Commit (`sql.ErrTxDone`). It is also what
	// releases the generation row's share lock when the callback fails, so a refused or rejected
	// request does not leave a cutover blocked.
	defer func() { _ = tx.Rollback() }()

	if err := w.gen.AssertWriter(ctx, tx, writergen.GroupIdentity, w.claim); err != nil {
		var refusal *writergen.Refusal
		if errors.As(err, &refusal) {
			return fmt.Errorf("%w: %w", ErrNotWriter, refusal)
		}
		// Not a refusal: a missing generation row, a dead connection, a cancelled context.
		// Deliberately *not* ErrNotWriter -- those are broken infrastructure rather than the
		// designed pre-flip state.
		return fmt.Errorf("org: asserting the org writer generation: %w", err)
	}

	if err := fn(ctx, &Session{tx: tx, inviteCode: w.inviteCode}); err != nil {
		return err
	}
	return tx.Commit()
}

// Session is a transaction on which the writer generation has already been asserted.
//
// Constructed only by Do. The transaction is unexported and no method returns it, so a caller
// cannot smuggle it somewhere the assertion is not in force -- and cannot open a savepoint, which
// writergen.AssertWriter documents as the one thing that would silently release its fence while
// leaving the assertion looking successful.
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
