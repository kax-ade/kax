package writergen

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/schema"
)

// poisonTimeout bounds the abort statement.
//
// It runs on a context detached from the caller's cancellation (see poison), so it needs a
// bound of its own or a refusal against a wedged connection would hang the caller it was
// trying to protect. Generous, because failing to poison costs a rollback rather than a
// correctness hole, and one round trip on an already-open connection is never slow.
const poisonTimeout = 5 * time.Second

// bumpLockTimeout bounds how long a cutover waits for in-flight writers to finish.
//
// Long enough that a legitimately in-flight transaction (assert, write, commit) is never
// fenced out by a cutover racing it, and short enough that an operator gets an answer rather
// than a hung terminal. Expressed as a Postgres interval string because it is applied with
// `SET LOCAL`.
const bumpLockTimeout = "30s"

// Store reads and writes the `writer_generation` table in the schema `cadre-api` owns.
//
// The schema name is interpolated into every statement because an identifier cannot be a bind
// parameter, which makes validating it the entire injection defence rather than a cosmetic
// check.
type Store struct {
	schema string
}

// NewStore builds a Store for a schema, and validates it here rather than trusting that it came
// through internal/config.
//
// It previously checked only for the empty string, on the convention that the value had already
// been validated upstream. That is true of the one path that exists today and it is not a
// property of this constructor: `NewStore("public")` and `NewStore("information_schema")` were
// both accepted, and every statement this Store builds would then name a schema Prisma or
// Postgres owns. A defence that rests on the caller having come through the right door fails
// when somebody adds a second door. Found in review.
//
// Panics rather than returning an error: a store is built once at startup from configuration
// that is already validated, so a bad name here is a programming error with no degraded mode to
// offer.
func NewStore(schemaName string) *Store {
	schema.MustBeUsable("writergen.NewStore", schemaName)
	return &Store{schema: schemaName}
}

func (s *Store) table() string { return s.schema + ".writer_generation" }

// AssertWriter is the mechanism. It must be called **inside the caller's transaction**, before
// the write, and the transaction must then be committed by the caller.
//
// # Why it takes a *sql.Tx and not a *sql.DB
//
// This signature is the safety property, expressed in the type. Accepting a `*sql.DB` would
// let a caller "assert" on one pooled connection and write on another, which is a pre-check:
// the two would be separate transactions, a bump could commit between them, and the stale
// write would commit anyway. There is deliberately no such convenience method, because the
// convenient version is the broken version.
//
// # Why SELECT ... FOR SHARE and not a plain SELECT
//
// `FOR SHARE` takes a row-level *share* lock that is held until the caller's transaction ends.
// That is what makes the assertion transactional rather than a check-then-act, and it closes
// the window in both directions:
//
//   - A bump that commits **before** this call is visible to it, so the claim mismatches and
//     the write is refused. Under the default READ COMMITTED isolation every statement takes a
//     fresh snapshot, so a bump that landed after the transaction began is seen -- and, to be
//     accurate about what earns what, *a plain SELECT would see it too*. This direction is
//     therefore not what the lock buys; an earlier draft of this comment claimed it did,
//     which was wrong (it would be true only under REPEATABLE READ or SERIALIZABLE).
//   - A bump that arrives **after** this call blocks on the lock until the caller commits or
//     rolls back, so it cannot slip between the check and the write. **This is the direction
//     the lock earns**, and it is the one the concurrent test exercises: without the lock
//     the bump commits mid-transaction and the stale write follows it.
//
// # Why share and not exclusive
//
// `FOR SHARE` rather than `FOR UPDATE`, corrected in review. Share locks are compatible with
// each other and conflict with the `FOR UPDATE` Bump takes, which is exactly the shape this
// mechanism needs: every writer at the current generation may hold the assertion at the same
// time, and a bump still waits for all of them. `FOR UPDATE` bought nothing extra -- two
// writers at the current generation are both legitimately the holder, and the *decision* they
// take is identical, so serialising them was not preventing a race. What it did do was funnel
// every writer transaction in the whole table group through one row, turning a generation
// check into a global mutex on the identity tables: with `FOR UPDATE`, writer B could not even
// assert until writer A committed.
//
// The fencing property is unchanged and is asserted separately
// (TestAssertWriterIsTransactionalNotAPreCheck still requires the bump to block), because it
// comes from share-versus-exclusive conflict, not from writer-versus-writer conflict.
//
// The cutover procedure closes the remaining gap: §10.1 step 2 is "stop admission for the
// group -> drain in-flight transactions -> bump the generation", and the drain is what stops
// an admitted-but-uncommitted writer from committing after the operator considers the handoff
// done. The lock makes the drain *observable* -- the bump blocks visibly rather than silently
// racing -- but see Bump for why it does not on its own make the drain finite.
//
// This mirrors `claimMachineFence` (`packages/relay/src/store-prisma.ts:944`), whose own
// comment states the requirement: two racing writers must not both read the old mark and both
// conclude they hold it. §5 records that property as load-bearing and not to be relaxed.
//
// # Two limits of this primitive, both established in review
//
//  1. **Do not roll back to a savepoint taken before this call.** `ROLLBACK TO SAVEPOINT`
//     releases row locks acquired after the savepoint -- measured on PostgreSQL 17.10, not
//     assumed: with one session holding `SELECT ... FOR UPDATE` inside a savepoint that was
//     then rolled back, a concurrent `UPDATE` of the same row succeeded immediately instead of
//     blocking. (Measured on the exclusive lock this call used to take; the release is a
//     property of the subtransaction rather than of the lock's strength, so the share lock it
//     takes now is released the same way.) A caller that does this drops the fence while keeping
//     its "successful" assertion, and could then commit a stale write. Nothing in
//     `database/sql` creates a savepoint implicitly, so this is a rule for callers rather than a
//     live defect, and it is written here because the guarantee above is otherwise easy to
//     over-read.
//  2. **A refusal aborts the transaction, so ignoring the returned error cannot commit.** See
//     the poisoning below; before that was added, a caller who logged the error and carried on
//     could still commit a stale write, which made this application-enforced rather than the
//     database-enforced property §10.1 asks for.
func (s *Store) AssertWriter(ctx context.Context, tx *sql.Tx, group TableGroup, claim Claim) error {
	if tx == nil {
		return errors.New("writergen: AssertWriter requires the caller's transaction; " +
			"asserting outside it is a pre-check and permits exactly the race this prevents")
	}
	if claim.Holder == "" {
		// Poisoned, not merely reported. A guard clause that returns a bare error leaves the
		// transaction committable, so a caller that ignores it writes to the group having
		// asserted nothing at all -- the same outcome the refusals below prevent, reached
		// through an unset field. Found in review.
		return s.poison(ctx, tx, errors.New("writergen: a claim needs a holder"))
	}

	var current State
	// FOR SHARE, not FOR UPDATE: writers at the current generation are all legitimately the
	// holder and must not serialise behind each other; the conflict that matters is with the
	// exclusive lock Bump takes. See the doc comment.
	err := tx.QueryRowContext(ctx,
		`SELECT generation, holder FROM `+s.table()+` WHERE table_group = $1 FOR SHARE`,
		string(group)).Scan(&current.Generation, &current.Holder)
	if errors.Is(err, sql.ErrNoRows) {
		// Fail closed. An absent row is not "no owner, so anyone may write" -- it is a
		// database that has not been migrated, or a group name nobody registered, and both
		// mean this process does not know who owns the tables it is about to change.
		return s.poison(ctx, tx, fmt.Errorf(
			"writergen: table group %q has no writer-generation row in %s; refusing to write "+
				"to a group with no recorded owner", group, s.table()))
	}
	if err != nil {
		// Also poisoned. A server-side failure has already aborted the transaction, but a
		// client-side one -- a cancelled context, a killed connection -- has not, and
		// `database/sql` refuses a query on a done context before it ever reaches Postgres. The
		// transaction would then be committable with the owner never established, which is the
		// unsafe direction of a read that failed.
		return s.poison(ctx, tx, fmt.Errorf(
			"writergen: cannot read the writer generation for %q: %w", group, err))
	}

	if verdict := Decide(current, claim); !verdict.OK() {
		return s.poison(ctx, tx, &Refusal{
			Group: group, Verdict: verdict, Claimed: claim, Current: current,
		})
	}
	return nil
}

// poison aborts the caller's transaction so that a refused write cannot be committed by a
// caller who ignores the returned error.
//
// This is what makes the mechanism database-enforced rather than a matter of caller discipline.
// §10.1's requirement is that "a stale writer's commit fails"; returning a Go error alone left
// the transaction perfectly valid, so a caller that logged the refusal and continued would
// still commit -- exactly the two-writer outcome the design claims to prevent. Review caught
// the gap.
//
// The abort is produced by a statement Postgres is guaranteed to reject, which puts the
// transaction into the aborted state: every subsequent statement fails with 25P02 and Commit
// returns an error. A deliberate error is used rather than tx.Rollback() because this function
// does not own the transaction -- rolling back another component's transaction silently would
// make the caller's own `defer tx.Rollback()` and its Commit error handling behave
// inconsistently, whereas an aborted transaction fails loudly wherever the caller next touches
// it.
//
// The original refusal is returned regardless of what the poisoning statement reports: the
// caller needs to know *why* it was refused, not that a sentinel statement failed as designed.
//
// # Cancellation must not decide whether a refused transaction can commit
//
// The first version ran the statement on the caller's context and discarded its error, which
// made the whole guarantee conditional on that context still being live. `database/sql` checks
// a done context *before* it touches the connection, so a cancellation anywhere between the
// locking read and this call meant the RAISE never reached Postgres, the transaction was left
// untouched, and the caller could commit the refused write -- the exact failure the poisoning
// exists to prevent, now reachable by a request timeout. Found in review.
//
// Two changes close it. The statement runs on a context derived with context.WithoutCancel, so
// it is bounded by its own timeout rather than by the caller's cancellation; and the result is
// **inspected**. A `*pgconn.PgError` proves the server processed the statement, and any
// server-side error aborts the transaction -- that is the intended path. Anything else (a
// dead connection, a timeout, or the impossible case of the RAISE succeeding) means the
// transaction may still be committable, so it is rolled back instead.
//
// Rolling back is the fallback rather than the mechanism because it is less informative: an
// aborted transaction fails loudly wherever the caller next touches it, whereas a rolled-back
// one turns the caller's Commit into `sql.ErrTxDone`. Both fail closed, which is what matters
// on this path; only one explains itself.
func (s *Store) poison(ctx context.Context, tx *sql.Tx, cause error) error {
	// A bare RAISE needs plpgsql; this is the portable equivalent, and its message names the
	// reason so an operator reading the Postgres log sees the refusal rather than a puzzle.
	poisonCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), poisonTimeout)
	defer cancel()
	_, err := tx.ExecContext(poisonCtx,
		`DO $$BEGIN RAISE EXCEPTION 'writergen: writer generation refused; transaction aborted so a stale write cannot commit'; END$$`)
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		return cause
	}
	// The statement did not reach Postgres, so nothing has aborted this transaction yet.
	_ = tx.Rollback()
	return cause
}

// Current reads a group's generation without locking. For diagnostics and the startup log
// only.
//
// Explicitly **not** for deciding whether to write: a value read here is stale the moment it
// is returned, and using it to gate a write is the pre-check this package refuses to offer.
func (s *Store) Current(ctx context.Context, db *sql.DB, group TableGroup) (State, error) {
	var state State
	err := db.QueryRowContext(ctx,
		`SELECT generation, holder FROM `+s.table()+` WHERE table_group = $1`,
		string(group)).Scan(&state.Generation, &state.Holder)
	if errors.Is(err, sql.ErrNoRows) {
		return State{}, fmt.Errorf("writergen: table group %q has no writer-generation row", group)
	}
	if err != nil {
		return State{}, fmt.Errorf("writergen: cannot read the writer generation for %q: %w", group, err)
	}
	return state, nil
}

// Bump transfers a group to a new holder: the operational step of §10.1's cutover.
//
// Deliberately a whole transaction of its own rather than something a writer can do in passing.
// It takes an *exclusive* lock on the same row -- `FOR UPDATE`, which conflicts with the
// `FOR SHARE` every in-flight AssertWriter holds -- so it serialises against them: a bump
// cannot land in the middle of another writer's transaction, it waits for it. That is the
// "drain in-flight transactions" step being enforced by the database rather than trusted to
// the operator's timing.
//
// The generation always increases by one and is never decremented, so a reverse handoff is
// `Bump(group, ServiceRelay)` -- a new, higher generation that happens to name the relay
// again. `newHolder` is not checked against the current holder: bumping to the same holder is
// a legitimate way to fence every in-flight writer of that service (e.g. after a partition)
// without changing ownership.
//
// # Why a lock_timeout
//
// The lock does not by itself make §10.1's drain finite, which an earlier version of this
// comment claimed. A writer that asserts successfully and then neither writes nor ends its
// transaction holds the row indefinitely, and a bump waiting on it would block forever while
// occupying a pool connection -- an operator running a cutover would see a hung command with
// no explanation. `lock_timeout` converts that into a prompt, diagnosable failure (SQLSTATE
// 55P03) naming the reason, which is the right outcome: the correct response to "something is
// still holding the generation" is to go and find it, not to wait.
// # Why the holder is a closed vocabulary here and not on the claim
//
// An invented holder is only dangerous when it is *written*. A writer that presents one is
// refused as `foreign` and nothing changes; a bump that commits one raises the generation to a
// service that does not exist, which fences both real writers out of the group with no valid
// writer left and no record of which spelling was intended. `cadre-ap1` is one keystroke away
// from an outage that needs an operator to diagnose from the row.
//
// So Bump refuses a Service that is not Known, and AssertWriter deliberately does not: holding
// the read path to the same rule would convert a precise `foreign` verdict -- which names both
// sides of the comparison -- into a less specific complaint about the argument.
func (s *Store) Bump(ctx context.Context, db *sql.DB, group TableGroup, newHolder Service) (State, error) {
	if newHolder == "" {
		return State{}, errors.New("writergen: Bump requires a new holder")
	}
	if !newHolder.Known() {
		names := make([]string, 0, len(KnownServices()))
		for _, known := range KnownServices() {
			names = append(names, string(known))
		}
		return State{}, fmt.Errorf(
			"writergen: %q is not a service this deployment runs, so bumping %q to it would "+
				"leave the group with no valid writer -- every real service would be stale. "+
				"Use one of: %s", newHolder, group, strings.Join(names, ", "))
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return State{}, fmt.Errorf("writergen: cannot begin the bump transaction: %w", err)
	}
	// Rollback after a successful Commit is a no-op that returns ErrTxDone, so this is safe
	// unconditionally and guarantees no transaction is leaked on an early return.
	defer func() { _ = tx.Rollback() }()

	// SET LOCAL, so it reverts with this transaction and cannot leak onto the next borrower of
	// this pooled connection -- the failure mode that makes session-level GUCs on a pool
	// treacherous.
	if _, err := tx.ExecContext(ctx, `SET LOCAL lock_timeout = '`+bumpLockTimeout+`'`); err != nil {
		return State{}, fmt.Errorf("writergen: cannot set the bump lock timeout: %w", err)
	}

	var current State
	err = tx.QueryRowContext(ctx,
		`SELECT generation, holder FROM `+s.table()+` WHERE table_group = $1 FOR UPDATE`,
		string(group)).Scan(&current.Generation, &current.Holder)
	if errors.Is(err, sql.ErrNoRows) {
		return State{}, fmt.Errorf("writergen: cannot bump table group %q: no such row", group)
	}
	if err != nil {
		return State{}, fmt.Errorf("writergen: cannot read %q for bumping: %w", group, err)
	}

	next := State{Generation: current.Generation + 1, Holder: newHolder}
	if _, err := tx.ExecContext(ctx,
		`UPDATE `+s.table()+` SET generation = $1, holder = $2, updated_at = now() WHERE table_group = $3`,
		next.Generation, next.Holder, string(group)); err != nil {
		return State{}, fmt.Errorf("writergen: cannot bump %q: %w", group, err)
	}
	if err := tx.Commit(); err != nil {
		return State{}, fmt.Errorf("writergen: cannot commit the bump of %q: %w", group, err)
	}
	return next, nil
}
