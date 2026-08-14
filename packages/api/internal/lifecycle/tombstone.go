package lifecycle

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
)

// poisonTimeout bounds the abort statement, which runs detached from the caller's cancellation.
// Same value and same reasoning as internal/writergen's.
const poisonTimeout = 5 * time.Second

// Tombstoned is what marking a resource deleted returns.
type Tombstoned struct {
	// Announced is the position of the `resource.tombstoned` event. A consumer confirms
	// against this, and ConfirmDependents refuses a confirmation naming any other announcement.
	Announced Position

	// EpochBumped is the `authorization.epoch.bumped` event that accompanied the tombstone,
	// for a principal subject. Zero-valued for a workspace, project or checkout, none of which
	// authenticates.
	EpochBumped Appended

	// Already is true when the resource was tombstoned before this call and nothing new was
	// written. Tombstoning is idempotent so a retried delete request does not emit a second
	// announcement -- which would invalidate every confirmation already made against the first,
	// through the announcement foreign key, and put the reap back to square one.
	Already bool
}

// Tombstone marks a resource deleted without deleting it, inside the caller's transaction.
//
// This is the safe half of §10.1.2's tombstone-then-reap, and it is deliberately the *only*
// deletion entry point a caller reaches for first. A hard delete is Reap, it is a separate
// operation, and it refuses while dependents are unconfirmed.
//
// # What it writes, and why in this order
//
//  1. For a principal, an `authorization.epoch.bumped` event with the given reason. §4.3: "The
//     epoch covers lifecycle, not just roles ... machine deletion ... A machine deleted in
//     `cadre-api` while the relay still holds its fence, socket, and archive state is exactly
//     the case a role-only signal misses." The bump comes first so a consumer replaying the
//     batch raises its floor before it learns the resource is going away; the two are in one
//     transaction and therefore one batch, so this is about readability of the stream rather
//     than about correctness.
//  2. A `resource.tombstoned` event.
//  3. The registry row, whose `announced_seq` foreign key points at (2). The key cannot be
//     satisfied by an event that rolled back, so a tombstone in the registry is proof that its
//     announcement is durable.
//
// # Why a registry and not a `deletedAt` column
//
// `User`, `Device` and `Machine` live in `public` and the relay still writes them (migration
// 00001 seeds the identity group as relay-held). Adding a column there would be DDL on another
// service's tables *and* Prisma drift in the one schema Prisma inspects. The registry keyed by
// (kind, id) in the `api` schema needs no `public` object at all -- not even a foreign key,
// which per the constraint inventory §9.1 a Prisma reset would cascade-drop silently.
//
// The cost, stated plainly: nothing in the database forces a caller through here. A
// `DELETE FROM public."User"` that never consults the registry still succeeds, exactly as
// §10.1.2 says it does for the five unenforced Class B references. What closes that is the
// write flip -- once the relay's delete routes are gone, migration 00001's writer generation
// makes any other writer's delete fail -- and until then this is the service's delete path
// rather than the database's.
func (s *Store) Tombstone(ctx context.Context, tx *sql.Tx, subject Subject, reason Reason, detail Detail) (Tombstoned, error) {
	if tx == nil {
		return Tombstoned{}, errors.New("lifecycle: Tombstone requires the caller's transaction; " +
			"marking the resource outside it lets the mark commit without the announcement")
	}
	if err := validateAppend(appendSpec{
		Type: EventResourceTombstoned, Subject: subject, Reason: reason, Detail: detail,
	}); err != nil {
		return Tombstoned{}, err
	}

	// FOR UPDATE so two concurrent deletes of one resource cannot both decide they are the
	// first -- **once the row exists**. On an absent row this locks nothing, because there is no
	// row to lock, so two *first* tombstones of one resource can both get past here.
	//
	// The loser then fails on the primary key below. That aborts its transaction rather than
	// returning Already, so the idempotency this function offers is precisely: idempotent on
	// **retry**, transaction-fatal on a **concurrent** first attempt whose retry then succeeds.
	// Left this way deliberately. Making the concurrent case silent needs a lock taken before
	// the row exists -- a transaction-scoped advisory lock on the subject -- which adds a second
	// lock-ordering axis to every lifecycle operation in exchange for turning a loud, correct,
	// retryable failure into a quiet one.
	existing, err := s.lockTombstone(ctx, tx, subject)
	if err != nil {
		return Tombstoned{}, err
	}
	if existing.Exists {
		if existing.Reaped {
			return Tombstoned{}, fmt.Errorf(
				"lifecycle: %s was already reaped at announcement %d; its id is gone and cannot be "+
					"tombstoned again", subject, existing.Announced.Seq)
		}
		return Tombstoned{Announced: existing.Announced, Already: true}, nil
	}

	var result Tombstoned
	if subject.Kind.IsPrincipal() {
		bump, err := s.BumpEpoch(ctx, tx, subject, reason, detail)
		if err != nil {
			return Tombstoned{}, err
		}
		result.EpochBumped = bump
	}

	announced, err := s.appendValidated(ctx, tx, appendSpec{
		Type: EventResourceTombstoned, Subject: subject, Reason: reason, Detail: detail,
	})
	if err != nil {
		return Tombstoned{}, err
	}
	result.Announced = announced.Position

	if _, err := tx.ExecContext(ctx,
		`INSERT INTO `+s.tombstones()+` (resource_kind, resource_id, reason, announced_seq)
		 VALUES ($1, $2, $3, $4)`,
		string(subject.Kind), subject.ID, string(reason), announced.Position.Seq); err != nil {
		return Tombstoned{}, fmt.Errorf("lifecycle: cannot record the tombstone for %s "+
			"(a concurrent delete of the same resource would land here): %w", subject, err)
	}
	return result, nil
}

// ConfirmDependents records that a consumer has finished reaping everything it owns that
// referenced the tombstoned resource.
//
// §10.1.2: the reaper "must consult `KeyGrant` and `SessionArchive` -- two tables whose FKs give
// no hint that they care", and `cadre-api` can see neither. So it cannot decide for itself that
// a hard delete is safe, and this is the consumer saying so durably.
//
// `announced` must be the position from the `resource.tombstoned` event the consumer acted on.
// A mismatch is refused **by the database**, through the announcement foreign key, rather than
// by a comparison here: a consumer that acted on a superseded announcement has done work that
// says nothing about the current one, and making that a Go check would make it caller
// discipline.
//
// Re-confirming is idempotent. It has to be, because delivery is at-least-once and a consumer
// that crashes between reaping and storing its cursor will legitimately arrive here twice.
func (s *Store) ConfirmDependents(ctx context.Context, tx *sql.Tx, subject Subject, announced Position, confirmer string) error {
	if tx == nil {
		return errors.New("lifecycle: ConfirmDependents requires the caller's transaction; " +
			"confirming outside the transaction that reaped the dependents claims work that " +
			"may still roll back")
	}
	if confirmer == "" {
		return errors.New("lifecycle: a confirmation needs a confirmer; an anonymous " +
			"confirmation cannot satisfy a named required confirmer")
	}
	if len(confirmer) > MaxIdentifierLength {
		return fmt.Errorf("lifecycle: confirmer is %d bytes; the limit is %d",
			len(confirmer), MaxIdentifierLength)
	}

	state, err := s.lockTombstone(ctx, tx, subject)
	if err != nil {
		return err
	}
	if !state.Exists {
		return fmt.Errorf("lifecycle: %s has no tombstone to confirm", subject)
	}
	if state.Reaped {
		return fmt.Errorf("lifecycle: %s was already reaped; a confirmation now cannot have "+
			"influenced the decision to delete it", subject)
	}

	if _, err := tx.ExecContext(ctx,
		`INSERT INTO `+s.confirmations()+` (resource_kind, resource_id, confirmer, announced_seq)
		 VALUES ($1, $2, $3, $4)
		 ON CONFLICT (resource_kind, resource_id, confirmer)
		 DO UPDATE SET announced_seq = EXCLUDED.announced_seq, confirmed_at = now()`,
		string(subject.Kind), subject.ID, confirmer, announced.Seq); err != nil {
		return fmt.Errorf("lifecycle: cannot record %q's confirmation for %s at announcement %d "+
			"(the announcement must be the one currently on record): %w",
			confirmer, subject, announced.Seq, err)
	}
	return nil
}

// Reap authorises the hard delete, inside the caller's transaction, against the deletion the
// caller has just performed.
//
// # How to use it
//
// `DELETE` first, then Reap with what it affected, then commit -- all in one transaction:
//
//	tx, _ := db.BeginTx(ctx, nil)
//	defer tx.Rollback()
//	result, err := tx.ExecContext(ctx, `DELETE FROM public."Device" WHERE id = $1`, subject.ID)
//	deleted, err := lifecycle.DeletedRows(result)
//	if _, err := store.Reap(ctx, tx, subject, []string{"cadre-relay"}, deleted); err != nil { return err }
//	tx.Commit()
//
// A refusal **aborts the transaction**, the same way internal/writergen poisons a refused
// write, so a caller that logs the error and carries on cannot commit the DELETE anyway. That
// is what makes this a gate rather than advice: §10.1.2's hazard is a hard delete succeeding
// silently, so a refusal that only returns an error would leave the dangerous path one ignored
// error away.
//
// The delete now goes **first**, which reads like the gate has been moved behind the thing it
// guards. It has not: the refusal aborts the transaction, so a delete that runs before a
// refused Reap cannot commit. What the order buys is that Reap is handed a fact instead of a
// promise.
//
// # What Reap does not do, and what it therefore demands
//
// It does not delete anything. The `DELETE` is the caller's statement, in the caller's
// transaction, because the identity tables are in `public` and this service must not write
// there -- not merely because it does not own them yet (migration 00001 seeds the identity group
// as relay-held), but because the constraint inventory §9.1 shows an `api` object reaching into
// `public` loses its constraints silently on a Prisma reset. Performing the deletion here would
// mean this package holding a kind-to-table map of another service's schema and writing to it.
//
// That left `resource.reaped` -- an event whose whole content is "the row is gone" -- as an
// unverified claim. A caller that forgot the `DELETE`, or whose `WHERE` matched nothing,
// committed the event anyway, and a consumer acting on it drops the dependents of a principal
// that is still live and still authenticating. Found in review; the fix is the `deleted`
// argument. The caller reports what its statement affected and anything other than exactly one
// row is refused (ReapDeletionUnproven), so the claim is at least as good as the caller's own
// measurement rather than an assumption.
//
// The limit that remains, stated rather than left to be discovered: the count says a row was
// deleted, not that it was *this* row. A caller deleting the wrong single row still passes. And
// symmetrically, Tombstone does not check that the resource exists, so it will happily announce
// the deletion of an id that never did. Closing either needs this package to own the identity
// tables, which is the write flip.
//
// # A savepoint defeats the poisoning
//
// The abort is a Postgres error, and a Postgres error aborts only the current transaction
// level. Measured on PostgreSQL 17.10: with `SAVEPOINT s` taken before a refused gate,
// `ROLLBACK TO SAVEPOINT s` clears the error and a subsequent `DELETE` commits normally. So a
// caller that wraps this call in a savepoint and rolls back to it *can* commit the delete.
//
// internal/writergen carries the same limitation for the same reason, and states it the same
// way: nothing in `database/sql` creates a savepoint implicitly, so this is a rule for callers
// rather than a live defect -- **do not take a savepoint around this call** -- and it is written
// down because the guarantee above is otherwise easy to over-read. TestASavepointDefeatsThe...
// in this package demonstrates it rather than leaving it as an assertion.
//
// # `required`
//
// The set of consumers that must have confirmed. `[]string{"cadre-relay"}` today. It is a
// parameter rather than a constant because how many services own dependents is a deployment
// fact, not a property of this package -- and an empty set is **refused**, not treated as
// "nothing to wait for". See ReapNoConfirmersRequired.
//
// The limit of that: refusing an *empty* set does not detect an *incomplete* one. A caller that
// has not been updated after a second service starts owning dependents will pass the old
// one-element slice and get a hard delete once the old consumer confirms. Closing that means
// capturing the required set on the tombstone at announcement time, or deriving it inside the
// gate from configuration this package owns; both are hardenings for when a second consumer
// actually exists, and neither is built here. Until then the required set is a caller
// obligation, and this paragraph is the record that it is one.
func (s *Store) Reap(ctx context.Context, tx *sql.Tx, subject Subject, required []string, deleted Deletion) (Appended, error) {
	if tx == nil {
		return Appended{}, errors.New("lifecycle: Reap requires the caller's transaction; " +
			"authorising the delete in a different transaction from the delete itself is not a gate")
	}
	if _, ok := knownKinds[subject.Kind]; !ok {
		// Poisoned like every other refusal here: a bare error would leave the caller's DELETE
		// -- which has already run by this point -- free to commit unannounced.
		return Appended{}, s.poison(ctx, tx,
			fmt.Errorf("lifecycle: %q is not a known subject kind", subject.Kind))
	}

	state, err := s.lockTombstone(ctx, tx, subject)
	if err != nil {
		return Appended{}, s.poison(ctx, tx, err)
	}
	confirmations, err := s.confirmationsFor(ctx, tx, subject)
	if err != nil {
		return Appended{}, s.poison(ctx, tx, err)
	}

	verdict, missing := DecideReap(state, required, confirmations, deleted)
	if !verdict.OK() {
		return Appended{}, s.poison(ctx, tx, &ReapRefusal{
			Subject: subject, Verdict: verdict, Missing: missing, Deleted: deleted,
		})
	}

	reaped, err := s.appendValidated(ctx, tx, appendSpec{
		Type:    EventResourceReaped,
		Subject: subject,
		Reason:  ReasonDependentsReaped,
		// The link back to the announcement. Stream position cannot express this dependency --
		// see the package doc -- so the event carries it.
		Detail: Detail{AnnouncedSeq: SeqRef(state.Announced.Seq)},
	})
	if err != nil {
		// Poisoned, like every other way out of this function. By this point the caller's DELETE
		// has run, so a bare error would leave a hard delete that can commit with no
		// `resource.reaped` on the stream -- a consumer would never learn the row is gone. A
		// server-side failure has already aborted the transaction; a client-side one (a
		// cancelled context, a dead connection) has not.
		return Appended{}, s.poison(ctx, tx, err)
	}

	// The registry row is updated, never deleted. It is the record that this id was reaped
	// rather than never existing, which is what makes a second reap the visible error above
	// instead of a silent no-op that emits a duplicate event.
	if _, err := tx.ExecContext(ctx,
		`UPDATE `+s.tombstones()+` SET reaped_at = now(), reaped_seq = $1
		  WHERE resource_kind = $2 AND resource_id = $3`,
		reaped.Position.Seq, string(subject.Kind), subject.ID); err != nil {
		return Appended{}, s.poison(ctx, tx,
			fmt.Errorf("lifecycle: cannot mark %s reaped: %w", subject, err))
	}
	return reaped, nil
}

// TombstoneOf reports a resource's tombstone state and its confirmations, without locking.
//
// For diagnostics and for an operator answering "why has this delete not completed" -- not for
// deciding whether to delete. A value read here is stale the moment it is returned, and using it
// to gate a `DELETE` is the check-then-act that Reap exists to replace.
func (s *Store) TombstoneOf(ctx context.Context, q Querier, subject Subject) (TombstoneState, []Confirmation, error) {
	var (
		state       TombstoneState
		announced   int64
		reaped      sql.NullInt64
		commitText  string
		queryFailed = func(err error) error {
			return fmt.Errorf("lifecycle: cannot read the tombstone of %s: %w", subject, err)
		}
	)
	err := q.QueryRowContext(ctx,
		`SELECT t.announced_seq, t.reaped_seq, e.commit_id::text
		   FROM `+s.tombstones()+` t
		   JOIN `+s.events()+` e ON e.seq = t.announced_seq
		  WHERE t.resource_kind = $1 AND t.resource_id = $2`,
		string(subject.Kind), subject.ID).Scan(&announced, &reaped, &commitText)
	if errors.Is(err, sql.ErrNoRows) {
		return TombstoneState{}, nil, nil
	}
	if err != nil {
		return TombstoneState{}, nil, queryFailed(err)
	}
	state.Exists = true
	state.Announced = Position{Seq: announced}
	if commitID, parseErr := parseCommitID(commitText); parseErr == nil {
		state.Announced.CommitID = commitID
	} else {
		return TombstoneState{}, nil, queryFailed(parseErr)
	}
	state.Reaped = reaped.Valid

	rows, err := q.QueryContext(ctx,
		`SELECT confirmer, announced_seq FROM `+s.confirmations()+
			` WHERE resource_kind = $1 AND resource_id = $2 ORDER BY confirmer`,
		string(subject.Kind), subject.ID)
	if err != nil {
		return TombstoneState{}, nil, queryFailed(err)
	}
	defer func() { _ = rows.Close() }()
	var confirmations []Confirmation
	for rows.Next() {
		var c Confirmation
		if err := rows.Scan(&c.Confirmer, &c.AnnouncedSeq); err != nil {
			return TombstoneState{}, nil, queryFailed(err)
		}
		confirmations = append(confirmations, c)
	}
	if err := rows.Err(); err != nil {
		return TombstoneState{}, nil, queryFailed(err)
	}
	return state, confirmations, nil
}

// lockTombstone reads the registry row under a row-level write lock, or reports its absence.
//
// `FOR UPDATE`, not a plain SELECT, and for the reason internal/writergen.AssertWriter gives at
// length: it is what makes a decision taken here hold until the caller's transaction ends. A
// confirmation arriving after this read blocks rather than slipping between the decision and the
// `DELETE`, so a reap cannot be authorised against a set of confirmations that changed
// underneath it.
//
// `FOR UPDATE OF t` rather than a bare `FOR UPDATE`: the join to the announcement is only there
// to complete the Position, and locking the outbox row as well would make every tombstone
// operation contend with an unrelated writer that happened to take the same page. The
// announcement row is immutable once written, so there is nothing to protect on that side.
//
// The join is not optional. Returning a Position carrying only its sequence number would hand
// the caller a value that looks usable and orders wrongly against every other position, which
// is worse than not returning one at all.
func (s *Store) lockTombstone(ctx context.Context, tx *sql.Tx, subject Subject) (TombstoneState, error) {
	var (
		announced  int64
		reaped     sql.NullInt64
		commitText string
	)
	err := tx.QueryRowContext(ctx,
		`SELECT t.announced_seq, t.reaped_seq, e.commit_id::text
		   FROM `+s.tombstones()+` t
		   JOIN `+s.events()+` e ON e.seq = t.announced_seq
		  WHERE t.resource_kind = $1 AND t.resource_id = $2
		    FOR UPDATE OF t`,
		string(subject.Kind), subject.ID).Scan(&announced, &reaped, &commitText)
	if errors.Is(err, sql.ErrNoRows) {
		return TombstoneState{}, nil
	}
	if err != nil {
		return TombstoneState{}, fmt.Errorf("lifecycle: cannot read the tombstone of %s: %w", subject, err)
	}
	commitID, err := parseCommitID(commitText)
	if err != nil {
		return TombstoneState{}, fmt.Errorf("reading the tombstone of %s: %w", subject, err)
	}
	return TombstoneState{
		Exists:    true,
		Announced: Position{CommitID: commitID, Seq: announced},
		Reaped:    reaped.Valid,
	}, nil
}

// confirmationsFor reads every confirmation recorded against a resource, including any made
// against a superseded announcement. DecideReap filters those out rather than the query, so the
// filtering rule lives with the rest of the admissibility logic and is unit-testable without a
// database.
func (s *Store) confirmationsFor(ctx context.Context, tx *sql.Tx, subject Subject) ([]Confirmation, error) {
	rows, err := tx.QueryContext(ctx,
		`SELECT confirmer, announced_seq FROM `+s.confirmations()+
			` WHERE resource_kind = $1 AND resource_id = $2`,
		string(subject.Kind), subject.ID)
	if err != nil {
		return nil, fmt.Errorf("lifecycle: cannot read the confirmations for %s: %w", subject, err)
	}
	defer func() { _ = rows.Close() }()

	var confirmations []Confirmation
	for rows.Next() {
		var c Confirmation
		if err := rows.Scan(&c.Confirmer, &c.AnnouncedSeq); err != nil {
			return nil, fmt.Errorf("lifecycle: cannot decode a confirmation for %s: %w", subject, err)
		}
		confirmations = append(confirmations, c)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("lifecycle: reading the confirmations for %s: %w", subject, err)
	}
	return confirmations, nil
}

// poison aborts the caller's transaction so a refused hard delete cannot be committed by a
// caller who ignores the returned error.
//
// Copied deliberately from internal/writergen.Store.poison, including the choice of a
// guaranteed-to-fail statement over `tx.Rollback()`: this function does not own the transaction,
// and rolling back another component's transaction silently would make the caller's own
// `defer tx.Rollback()` and its Commit error handling behave inconsistently. An aborted
// transaction fails loudly wherever the caller next touches it, and the original refusal is
// returned regardless of what the poisoning statement reports.
//
// And copied including the correction: the statement runs on a context detached from the
// caller's cancellation, because `database/sql` refuses a query on a done context *before* it
// reaches Postgres -- so a cancellation between the decision and this call used to leave the
// transaction untouched and the refused DELETE committable. If the statement cannot be shown to
// have reached the server (a `*pgconn.PgError` proves it did, and any server-side error aborts
// the transaction), the transaction is rolled back instead, which fails closed less
// informatively but does fail closed. See internal/writergen.Store.poison for the full argument.
func (s *Store) poison(ctx context.Context, tx *sql.Tx, cause error) error {
	poisonCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), poisonTimeout)
	defer cancel()
	_, err := tx.ExecContext(poisonCtx,
		`DO $$BEGIN RAISE EXCEPTION 'lifecycle: hard delete refused; transaction aborted so the delete cannot commit'; END$$`)
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		return cause
	}
	_ = tx.Rollback()
	return cause
}
