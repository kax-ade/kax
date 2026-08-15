package lifecycle

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/schema"
)

// DefaultReadLimit bounds one Read call.
//
// Bounded because the outbox is append-only and never truncated on the write path: a consumer
// that has been down for a day would otherwise ask for a day of events in one round trip and
// materialise all of them in memory on both sides. A consumer loops until Read returns fewer
// rows than the limit.
const DefaultReadLimit = 500

// MaxReadLimit caps what a caller may ask for, so a bad constant on the consumer side cannot
// turn into an unbounded query against a database the relay shares.
const MaxReadLimit = 5000

// Querier is the subset of database/sql this package reads through.
//
// Satisfied by both *sql.DB and *sql.Tx on purpose. A consumer normally reads on the pool, but
// reading inside its own transaction lets it commit its work and its cursor together.
//
// One caveat if you do that: a transaction that has already **written** something has been
// assigned a transaction id, and its own id then participates in the watermark Read computes.
// It cannot see anything committed at or after its own start, so a long-lived read-write
// consumer transaction throttles itself. Read on the pool, or keep the transaction short.
type Querier interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

// Store reads and writes the lifecycle tables in the schema `cadre-api` owns.
//
// The schema name is interpolated into every statement because an identifier cannot be a bind
// parameter, which is the entire injection defence -- the same arrangement, and the same
// reasoning, as internal/writergen.Store.
type Store struct {
	schema string
}

// NewStore builds a Store for a schema, validating it here rather than trusting the caller.
// See internal/writergen.NewStore for why the previous empty-string check was not enough.
func NewStore(schemaName string) *Store {
	schema.MustBeUsable("lifecycle.NewStore", schemaName)
	return &Store{schema: schemaName}
}

func (s *Store) events() string        { return s.schema + ".lifecycle_event" }
func (s *Store) epochs() string        { return s.schema + ".authorization_epoch" }
func (s *Store) tombstones() string    { return s.schema + ".resource_tombstone" }
func (s *Store) confirmations() string { return s.schema + ".tombstone_confirmation" }

// ---------------------------------------------------------------------------------------
// The write path
// ---------------------------------------------------------------------------------------

// Appended is what the write path returns: where the event landed.
type Appended struct {
	// Position is the event's place in the stream. Valid only if the caller's transaction
	// commits -- the sequence value is handed out at INSERT time, so this position exists in
	// the returned struct whether or not the row ever becomes visible.
	Position Position
	// Epoch is the principal's new epoch, for an epoch bump. Zero otherwise.
	Epoch int64
}

// appendEvent writes one event to the outbox inside the caller's transaction.
//
// # Why it takes a *sql.Tx and not a *sql.DB
//
// This signature is the atomicity property, expressed in the type -- the same argument
// internal/writergen.AssertWriter makes. Accepting a `*sql.DB` would let a caller change state
// in one transaction and record the event in another, which is the failure the transactional
// outbox pattern exists to prevent in both directions: a state change with no event means a
// consumer never learns about a revocation, and an event with no state change means a consumer
// acts on something that did not happen. Neither is detectable afterwards. There is deliberately
// no convenience method taking a pool, because the convenient version is the broken version.
//
// # Why it is unexported
//
// A `*sql.Tx` makes the operations a caller *performs* atomic. It cannot make a caller perform
// both of them. An exported raw append would let a caller emit `authorization.epoch.bumped`
// with any number it liked while `authorization_epoch` said something else -- a stream that
// disagrees with the counter the token minter reads, which is worse than no stream at all,
// because the disagreement is invisible until a token is wrongly accepted.
//
// So the only ways in are BumpEpoch, Tombstone and Reap, each of which writes the state and the
// event together. There is no legitimate caller for the raw form: every event type this package
// defines has an owning operation. A new one should arrive as a new operation, not as a new
// argument to this.
//
// The caller commits. If it rolls back, the outbox row goes with it and the sequence value is
// simply burned -- gaps in `seq` are expected and mean nothing, which is why a consumer's cursor
// is a position to resume *after* rather than a count to reconcile.
func (s *Store) appendEvent(ctx context.Context, tx *sql.Tx, a appendSpec) (Appended, error) {
	if tx == nil {
		return Appended{}, errors.New("lifecycle: appending an event requires the caller's " +
			"transaction; writing the event outside it permits a state change with no event, " +
			"or an event with no state change")
	}
	if err := validateAppend(a); err != nil {
		return Appended{}, err
	}
	return s.appendValidated(ctx, tx, a)
}

// appendValidated is appendEvent past the gate, so the operations in this package that build
// their own spec can share the INSERT without revalidating a value they just constructed.
func (s *Store) appendValidated(ctx context.Context, tx *sql.Tx, a appendSpec) (Appended, error) {
	detail, err := json.Marshal(a.Detail)
	if err != nil {
		// Detail is three strings; this cannot fail. Reported rather than ignored because a
		// silent `{}` would strip audit context from a revocation record.
		return Appended{}, fmt.Errorf("lifecycle: cannot encode the event detail: %w", err)
	}

	// `epoch` is NULL for the tombstone events, not 0: the column's CHECK is `epoch IS NULL OR
	// epoch > 0`, which makes "no epoch" and "epoch zero" distinguishable in the table rather
	// than both reading as an unset integer.
	var epoch any
	if a.Epoch > 0 {
		epoch = a.Epoch
	}

	// commit_id is deliberately absent from the column list: the table's DEFAULT is
	// `pg_current_xact_id()`, so it cannot be forgotten or overridden by any writer, including a
	// hand-written INSERT during an incident. `commit_id::text` on the way back out because the
	// `xid8` type has no database/sql-friendly Go representation -- see readEvent.
	var (
		seq        int64
		commitText string
		recordedAt time.Time
	)
	err = tx.QueryRowContext(ctx,
		`INSERT INTO `+s.events()+
			` (event_type, subject_kind, subject_id, reason, epoch, detail)
			  VALUES ($1, $2, $3, $4, $5, $6::jsonb)
			  RETURNING seq, commit_id::text, recorded_at`,
		string(a.Type), string(a.Subject.Kind), a.Subject.ID, string(a.Reason), epoch, string(detail),
	).Scan(&seq, &commitText, &recordedAt)
	if err != nil {
		return Appended{}, fmt.Errorf("lifecycle: cannot append %s for %s: %w", a.Type, a.Subject, err)
	}
	commitID, err := parseCommitID(commitText)
	if err != nil {
		return Appended{}, fmt.Errorf("appending %s for %s: %w", a.Type, a.Subject, err)
	}
	return Appended{Position: Position{CommitID: commitID, Seq: seq}, Epoch: a.Epoch}, nil
}

// parseCommitID converts the `commit_id::text` every query in this package selects back into
// the unsigned 64-bit value Position holds.
//
// Text is the transport because `xid8` is an unsigned 64-bit type with no `database/sql`
// equivalent -- an `int64` cannot represent the top half of its range, and pgx's stdlib shim has
// no registered Go mapping for the OID, so a plain Scan would be a driver-version dependency
// rather than a guarantee. Casting in SQL makes the representation this package's own.
func parseCommitID(text string) (uint64, error) {
	id, err := strconv.ParseUint(text, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("lifecycle: %q is not a readable commit id: %w", text, err)
	}
	return id, nil
}

// BumpEpoch increments a principal's authorization epoch and records the event, atomically,
// inside the caller's transaction.
//
// This is §4.3 point 1 -- "incremented in the same transaction as any authorization-affecting
// change" -- and the caller's transaction is where its own change lives. The correct shape is:
//
//	tx, _ := db.BeginTx(ctx, nil)
//	defer tx.Rollback()
//	// ... revoke the share / move the machine / delete the device ...
//	store.BumpEpoch(ctx, tx, subject, reason, detail)
//	tx.Commit()
//
// Two things then hold that no amount of care in a two-transaction version could give:
// a committed change always has an event, and a rolled-back change never does.
//
// The increment is an UPSERT rather than a read-modify-write. `ON CONFLICT ... DO UPDATE SET
// epoch = <table>.epoch + 1` re-reads the row it conflicted with under a row lock, so two
// concurrent bumps of one principal produce 1 then 2 rather than both producing 1 -- which a
// SELECT-then-UPDATE would, and which would leave a token verifying against a floor that should
// already have refused it.
//
// A principal with no row is at epoch 0, so the first bump yields 1.
func (s *Store) BumpEpoch(ctx context.Context, tx *sql.Tx, subject Subject, reason Reason, detail Detail) (Appended, error) {
	if tx == nil {
		return Appended{}, errors.New("lifecycle: BumpEpoch requires the caller's transaction; " +
			"bumping outside it lets the authorization change commit without the epoch, or the " +
			"epoch without the change")
	}
	if !subject.Kind.IsPrincipal() {
		return Appended{}, fmt.Errorf(
			"lifecycle: %q is not a principal, so it has no authorization epoch; bump the epochs "+
				"of the affected users instead", subject.Kind)
	}
	// Validate the parts that are known before touching the counter. The epoch is not yet known
	// -- it is what the UPSERT returns -- so the placeholder 1 stands in for "positive".
	//
	// The placeholder is why the real value needs its own check below: `appendValidated` skips
	// `validateAppend` by construction, and the column's CHECK constrains positivity only
	// (`epoch IS NULL OR epoch > 0`), so nothing else on this path enforces MaxSafeEpoch. A
	// review found this gap after the doc comment had already claimed the bound was enforced
	// here -- the comment described better behaviour than the code had.
	if err := validateAppend(appendSpec{
		Type: EventEpochBumped, Subject: subject, Reason: reason, Epoch: 1, Detail: detail,
	}); err != nil {
		return Appended{}, err
	}

	var epoch int64
	err := tx.QueryRowContext(ctx,
		`INSERT INTO `+s.epochs()+` (principal_kind, principal_id, epoch)
		 VALUES ($1, $2, 1)
		 ON CONFLICT (principal_kind, principal_id)
		 DO UPDATE SET epoch = `+s.epochs()+`.epoch + 1, updated_at = now()
		 RETURNING epoch`,
		string(subject.Kind), subject.ID).Scan(&epoch)
	if err != nil {
		return Appended{}, fmt.Errorf("lifecycle: cannot bump the authorization epoch of %s: %w", subject, err)
	}

	// The counter has already been incremented, so a bare error return would leave that
	// increment committable if the caller ignored it -- hence poisoning rather than returning.
	//
	// Past the bound the value stops surviving the trip to the consumer: the relay parses `aze`
	// through JavaScript's number type, so it would install NaN and refuse that principal's
	// tokens with no way to explain why. Refusing here keeps the failure at the writer, where
	// it names itself.
	if epoch > MaxSafeEpoch {
		return Appended{}, s.poison(ctx, tx, fmt.Errorf(
			"lifecycle: the authorization epoch of %s reached %d, past the largest value a "+
				"consumer can read exactly (%d); the bump is refused and the transaction aborted "+
				"so the counter does not advance", subject, epoch, MaxSafeEpoch))
	}

	return s.appendValidated(ctx, tx, appendSpec{
		Type: EventEpochBumped, Subject: subject, Reason: reason, Epoch: epoch, Detail: detail,
	})
}

// CurrentEpoch reads a principal's epoch, for stamping `aze` onto a token being minted.
//
// Returns 0 for a principal that has never been bumped, which is the correct claim value rather
// than an error: a token asserting `aze: 0` verifies against a floor of 0, and the first bump
// raises both.
//
// Reads through a Querier so a token mint can take this inside the same repeatable-read
// transaction as §4.2's claim resolution -- "All claims plus `aze` are read in a single
// repeatable-read transaction, so a token can never mix a new workspace role with a stale share
// and compute a role that never existed." Reading it on the pool instead would reintroduce
// exactly that mix.
func (s *Store) CurrentEpoch(ctx context.Context, q Querier, subject Subject) (int64, error) {
	if !subject.Kind.IsPrincipal() {
		return 0, fmt.Errorf("lifecycle: %q is not a principal, so it has no authorization epoch", subject.Kind)
	}
	var epoch int64
	err := q.QueryRowContext(ctx,
		`SELECT epoch FROM `+s.epochs()+` WHERE principal_kind = $1 AND principal_id = $2`,
		string(subject.Kind), subject.ID).Scan(&epoch)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, fmt.Errorf("lifecycle: cannot read the authorization epoch of %s: %w", subject, err)
	}
	return epoch, nil
}

// LatestReleased is the position of the last event Read would release right now, i.e. the head
// of the *settled* stream. Start when the outbox holds no settled event at all.
//
// # What this is for, and the one property that makes it safe to use
//
// A consumer that resumes from here **skips every event before it**. That is a loss for any
// consumer whose state is derived only from the stream, and it is exactly the right starting
// point for a consumer whose state is derived from `authorization_epoch` and which reads the
// stream only to learn *when* something changed -- the Go relay's revocation watcher, whose
// floor is a live read of the epoch table and whose only use for an event is to sweep the
// sockets a principal currently holds. Events before this position cannot describe such a
// socket: the process was not serving when they committed, and their effect on the floor is
// already in `authorization_epoch`, which the watcher reads per handshake.
//
// The predicate is Read's, not `ORDER BY seq DESC LIMIT 1`. The two differ precisely in the
// case the watermark exists for: an event inserted by a transaction that has not committed has
// the highest `seq` and must not be treated as the head, or the cursor would start *past* an
// event that is still to be released, and the consumer would never see it.
//
// Both columns come back in one row rather than as two aggregates, because `max(commit_id)` and
// `max(seq)` computed independently can name a pair that no row has.
func (s *Store) LatestReleased(ctx context.Context, q Querier) (Position, error) {
	var (
		commitText string
		seq        int64
	)
	err := q.QueryRowContext(ctx,
		`SELECT commit_id::text, seq
		   FROM `+s.events()+`
		  WHERE commit_id < pg_snapshot_xmin(pg_current_snapshot())
		  ORDER BY commit_id DESC, seq DESC
		  LIMIT 1`).Scan(&commitText, &seq)
	if errors.Is(err, sql.ErrNoRows) {
		return Start, nil
	}
	if err != nil {
		return Position{}, fmt.Errorf("lifecycle: cannot read the head of the outbox: %w", err)
	}
	commitID, err := parseCommitID(commitText)
	if err != nil {
		return Position{}, fmt.Errorf("reading the head of the outbox: %w", err)
	}
	return Position{CommitID: commitID, Seq: seq}, nil
}

// ---------------------------------------------------------------------------------------
// Lock order and retries -- the caller's obligation
// ---------------------------------------------------------------------------------------
//
// Every write operation here takes row locks: BumpEpoch on `authorization_epoch`, Tombstone,
// ConfirmDependents and Reap on `resource_tombstone`. A transaction touching **more than one
// subject** must therefore take them in a consistent order, or two such transactions can
// deadlock and Postgres will abort one of them -- tombstoning A then B while another transaction
// tombstones B then A is the whole recipe.
//
// The rule, since the package cannot enforce it from inside one call: **order subjects by
// Subject.String() ascending** within a transaction, and treat SQLSTATE 40P01 (deadlock
// detected) as retryable by restarting the whole transaction. Restarting is safe because every
// operation here is idempotent on retry and because a rolled-back transaction leaves no event
// -- that is what the atomicity test asserts.
//
// Single-subject transactions, which is what a lifecycle change normally is, need none of this.

// ---------------------------------------------------------------------------------------
// The read path -- the consumer contract
// ---------------------------------------------------------------------------------------

// Read returns the events after `after`, in stream order, up to `limit`.
//
// # The contract, in full
//
//   - **At-least-once.** A consumer may see an event more than once and must be idempotent.
//     See the package doc: the cursor and the consumer's own work are two writes, and a crash
//     between them redelivers. Exactly-once is not offered and cannot be, because this function
//     does not participate in the consumer's transaction.
//   - **No gaps.** Every event committed before the returned batch's last position is either in
//     this batch or was in an earlier one. This is the property the commit-id watermark buys and
//     the reason `seq` alone is not enough.
//   - **Ordered by Position**, which is a stable total order but not a causal one.
//   - **The cursor is opaque.** Persist `Position.String()`; do not derive meaning from either
//     number, and in particular do not treat a gap in `seq` as a lost event. Gaps are normal:
//     a rolled-back transaction burns its sequence value.
//   - **Advance the cursor only past events you have finished with**, and commit the cursor
//     after the work.
//   - **A cursor from another cluster is refused, not read as idle.** An empty batch is checked
//     against the transaction watermark, and a cursor above it fails with a *CursorAheadError.
//     See checkCursorAgainstWatermark: this is the logical-restore case, which used to present
//     as a stream that was permanently and silently empty.
//
// # The withholding rule, and what it costs
//
// The `commit_id < pg_snapshot_xmin(pg_current_snapshot())` predicate is the whole mechanism.
// `pg_snapshot_xmin` is the lowest transaction id still running, so:
//
//   - An event written by a transaction that has not committed is **not** returned. Good: it
//     might yet roll back.
//   - An event written by a *later-starting* transaction that has already committed is **also
//     not returned**, as long as an earlier-starting transaction is still open. This is the
//     part that matters. Without it, the reader would consume the later event, store its
//     position, and skip the earlier one forever when it finally committed.
//
// The cost is head-of-line blocking, and it is **cluster-wide, not outbox-wide**. Measured on
// PostgreSQL 17.10 on 2026-08-15 rather than assumed: with one session in database
// `cadre_api_test_xmin_a` holding an open transaction that had inserted a row,
// `pg_snapshot_xmin(pg_current_snapshot())` read from a *different* database
// `cadre_api_test_xmin_b` on the same instance reported that transaction's id (53814) and only
// advanced (53815) once it committed. So any long-running write transaction anywhere on the
// instance -- an analytics query, an idle-in-transaction psql session, a migration, the relay,
// another service's test -- withholds committed events for as long as it lives. This package's
// own tests hit it: they poll rather than read once, and say so.
//
// That is a real operational hazard and it is the accepted price, for three reasons.
//
//   - It fails *safe*. A stalled consumer keeps the floor it already has, so revocations
//     already delivered stay in force; new ones are late rather than lost. The primary defence
//     against a revoked principal is that `cadre-api` refuses to mint it a new token at all
//     (it reads authorization_epoch directly, not the stream); the floor covers the ~300s
//     window of already-issued tokens (§4.3 point 4).
//   - The alternative that removes it entirely is to make sequence order equal commit order,
//     which requires serialising every outbox write behind one lock -- putting every
//     authorization-affecting change in the system behind a single mutex. That is a worse trade
//     than a monitored `idle_in_transaction_session_timeout`.
//   - The narrowing that looks obvious does not work. Deriving the watermark from the
//     transactions holding a lock on `lifecycle_event` (via `pg_locks`) would ignore a
//     transaction that already has a transaction id from writing something else and has not yet
//     reached its outbox INSERT -- it would be released past, and then insert below the cursor.
//     `pg_current_xact_id()` returns the id the transaction *already* has, so nothing about the
//     INSERT's timing bounds it. A sound narrowing needs the cursor to carry the whole snapshot
//     (xmin plus the in-progress list), which makes the cursor variable-length and much easier
//     for a consumer to persist wrongly.
//
// Two things to know when diagnosing a stall, because the obvious procedure misses one of them:
//
//   - `pg_stat_activity` finds the ordinary culprit -- a backend `idle in transaction` -- and
//     `idle_in_transaction_session_timeout` prevents it.
//   - It does **not** find a **prepared transaction**. `PREPARE TRANSACTION` keeps its
//     transaction id with no backend attached, so it holds the watermark indefinitely, no
//     session timeout can reach it, and it appears only in `pg_prepared_xacts`. Check there
//     second. (`max_prepared_transactions` is 0 by default and is 0 on the development
//     instance, measured 2026-08-15, so two-phase commit has to be deliberately enabled before
//     this is reachable -- but a stall with an empty `pg_stat_activity` is otherwise an
//     unexplainable one.)
//
// A consumer that cares must alarm on **the age of the oldest withheld event** rather than on
// queue depth, because a stall produces an empty result and an idle system produces an empty
// result. Lag reports exactly that, so the stall is observable rather than silent.
func (s *Store) Read(ctx context.Context, q Querier, after Position, limit int) ([]Event, error) {
	if limit <= 0 {
		limit = DefaultReadLimit
	}
	if limit > MaxReadLimit {
		limit = MaxReadLimit
	}

	// The cursor's commit id is bound as text and cast, because `xid8` has no driver-level Go
	// type: pgx would have to guess, and `database/sql` cannot carry a uint64 above 2^63 in an
	// int64 parameter. Text plus an explicit cast is exact for the full unsigned range.
	rows, err := q.QueryContext(ctx,
		`SELECT seq, commit_id::text, event_type, subject_kind, subject_id, reason, epoch, detail, recorded_at
		   FROM `+s.events()+`
		  WHERE commit_id < pg_snapshot_xmin(pg_current_snapshot())
		    AND (commit_id, seq) > ($1::xid8, $2::bigint)
		  ORDER BY commit_id, seq
		  LIMIT $3`,
		strconv.FormatUint(after.CommitID, 10), after.Seq, limit)
	if err != nil {
		return nil, fmt.Errorf("lifecycle: cannot read the outbox after %s: %w", after, err)
	}
	defer func() { _ = rows.Close() }()

	var events []Event
	for rows.Next() {
		event, err := readEvent(rows)
		if err != nil {
			return nil, err
		}
		events = append(events, event)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("lifecycle: reading the outbox after %s: %w", after, err)
	}
	if len(events) == 0 {
		// Only an empty batch can be the stranded case, so the check costs nothing on the path
		// that is doing work: a returned event proves the cursor is below the watermark, since
		// that is the predicate the query just applied. See checkCursorAgainstWatermark.
		if err := s.checkCursorAgainstWatermark(ctx, q, after); err != nil {
			return nil, err
		}
	}
	return events, nil
}

// CursorAheadError is the cursor that cannot be from this cluster.
//
// Distinguishable on purpose -- `errors.As` -- because the operator action is specific and
// nothing else in this package produces it: reset the consumer's cursor to Start and let the
// floor be rebuilt from the stream. Carrying both numbers means the log line proves the
// diagnosis rather than asserting it.
type CursorAheadError struct {
	// Cursor is the position the consumer asked to resume after.
	Cursor Position
	// Watermark is `pg_snapshot_xmin(pg_current_snapshot())` at the moment of the check.
	Watermark uint64
}

func (e *CursorAheadError) Error() string {
	return fmt.Sprintf(
		"lifecycle: the stored cursor %s is ahead of this cluster's transaction watermark (%d), "+
			"so it cannot have come from this cluster's own stream -- every event will be filtered "+
			"out and the stream will look permanently idle. A logical restore (pg_dump/pg_restore) "+
			"produces exactly this: restored rows keep their original commit ids while the new "+
			"cluster's counter starts over low. Reset this consumer's cursor to the start of the "+
			"stream; the authorization epochs are ordinary data and survived the restore intact",
		e.Cursor, e.Watermark)
}

// checkCursorAgainstWatermark turns the silent version of a stranded cursor into a loud one.
//
// The invariant it tests: Read releases only events **strictly below** the watermark, and the
// watermark is non-decreasing within one cluster because a new transaction always takes a higher
// id. So a cursor this cluster's own Read produced is always below the current watermark, and a
// cursor above it did not come from here. `xid8` makes that comparison meaningful -- it is a
// plain unsigned 64-bit value, not the 32-bit `xid` whose comparison is circular, verified on
// PostgreSQL 17.10: `'4294967296'::xid8 > '5'::xid8` is true, so an ordinary 32-bit wraparound
// moves the epoch and leaves the ordering intact rather than folding it.
//
// `>=`, not `>`. Equality is unreachable for a cursor from this cluster by the same argument --
// the cursor's commit id was strictly below the watermark when it was read, and the watermark
// only rises -- so refusing it costs nothing and catches the restored cursor that happens to
// land exactly on the current watermark. That case is not merely tidiness: `>` would miss it,
// and once the watermark moves past it the cursor looks ordinary forever while having skipped
// every new event that committed at that transaction id. Corrected in review; the first version
// argued for `>` on false-positive grounds that the monotonicity argument had already ruled out.
//
// One extra round trip per *empty* read. An idle consumer is polling anyway, and the alternative
// -- carrying the watermark out of the main query -- means a LEFT JOIN whose columns are all
// nullable, which complicates the decode path for every row to serve the case that has no rows.
func (s *Store) checkCursorAgainstWatermark(ctx context.Context, q Querier, after Position) error {
	if after == Start {
		// The beginning of the stream is below every watermark by construction, and a fresh
		// consumer must not pay for a check that cannot fire.
		return nil
	}
	var watermarkText string
	if err := q.QueryRowContext(ctx,
		`SELECT pg_snapshot_xmin(pg_current_snapshot())::text`).Scan(&watermarkText); err != nil {
		return fmt.Errorf("lifecycle: cannot read the transaction watermark after an empty read at %s: %w",
			after, err)
	}
	watermark, err := parseCommitID(watermarkText)
	if err != nil {
		return fmt.Errorf("checking the cursor %s: %w", after, err)
	}
	if after.CommitID >= watermark {
		return &CursorAheadError{Cursor: after, Watermark: watermark}
	}
	return nil
}

// LagReport is what a consumer should alarm on.
//
// Read's withholding rule makes a stalled stream and an idle stream look identical -- both
// return no events -- so a consumer watching only its queue depth cannot tell that revocations
// have stopped arriving. This separates the two.
type LagReport struct {
	// Watermark is the current `pg_snapshot_xmin(pg_current_snapshot())`. Compare successive
	// readings: a watermark that is not advancing means some transaction on the instance is
	// holding it, and `pg_stat_activity` will name it.
	Watermark uint64

	// Ready is how many events after the cursor Read would return right now (before its limit).
	// Ordinary backlog.
	Ready int

	// Withheld is how many events after the cursor have **committed** but are being held back by
	// the watermark. In a healthy system this is 0 or briefly small.
	Withheld int

	// OldestWithheld is how long the oldest withheld event has been waiting. **This is the
	// number to alarm on.** Zero when nothing is withheld. A threshold somewhere below the
	// access-token TTL (§4.3's ~300s) is the right order of magnitude, since that is how long a
	// stale floor can keep an already-issued token alive.
	OldestWithheld time.Duration
}

// Lag reports the state of the stream relative to a consumer's cursor, for monitoring.
//
// Not for deciding whether to read -- Read is always safe to call and returns what is
// releasable. This exists so an operator can distinguish "nothing is happening" from "delivery
// has stopped", which the read path deliberately cannot express in its return value.
func (s *Store) Lag(ctx context.Context, q Querier, after Position) (LagReport, error) {
	var (
		report        LagReport
		watermarkText string
		oldestSeconds float64
	)
	// The watermark is taken once, in a CTE, so the three aggregates below are all computed
	// against the same value. Calling pg_current_snapshot() three times in one statement would
	// in fact return the same snapshot, but relying on that makes the query's correctness depend
	// on a function's volatility class rather than on its shape.
	err := q.QueryRowContext(ctx,
		`WITH mark AS (SELECT pg_snapshot_xmin(pg_current_snapshot()) AS watermark)
		 SELECT mark.watermark::text,
		        count(e.seq) FILTER (WHERE e.commit_id <  mark.watermark),
		        count(e.seq) FILTER (WHERE e.commit_id >= mark.watermark),
		        COALESCE(EXTRACT(EPOCH FROM (now() - min(e.recorded_at)
		                 FILTER (WHERE e.commit_id >= mark.watermark))), 0)
		   FROM mark
		   LEFT JOIN `+s.events()+` e
		     ON (e.commit_id, e.seq) > ($1::xid8, $2::bigint)
		  GROUP BY mark.watermark`,
		strconv.FormatUint(after.CommitID, 10), after.Seq,
	).Scan(&watermarkText, &report.Ready, &report.Withheld, &oldestSeconds)
	if err != nil {
		return LagReport{}, fmt.Errorf("lifecycle: cannot measure outbox lag after %s: %w", after, err)
	}
	watermark, err := parseCommitID(watermarkText)
	if err != nil {
		return LagReport{}, fmt.Errorf("measuring outbox lag: %w", err)
	}
	report.Watermark = watermark
	if oldestSeconds > 0 {
		report.OldestWithheld = time.Duration(oldestSeconds * float64(time.Second))
	}
	return report, nil
}

// readEvent decodes one row. See parseCommitID for why `commit_id` travels as text.
func readEvent(rows *sql.Rows) (Event, error) {
	var (
		event      Event
		commitText string
		eventType  string
		kind       string
		reason     string
		epoch      sql.NullInt64
		detail     []byte
	)
	if err := rows.Scan(&event.Position.Seq, &commitText, &eventType, &kind, &event.Subject.ID,
		&reason, &epoch, &detail, &event.RecordedAt); err != nil {
		return Event{}, fmt.Errorf("lifecycle: cannot decode an outbox row: %w", err)
	}
	commitID, err := parseCommitID(commitText)
	if err != nil {
		return Event{}, fmt.Errorf("decoding outbox row %d: %w", event.Position.Seq, err)
	}
	event.Position.CommitID = commitID
	event.Type = EventType(eventType)
	event.Subject.Kind = Kind(kind)
	event.Reason = Reason(reason)
	event.Epoch = epoch.Int64
	// An unparseable detail is reported, not dropped. It cannot happen through this package --
	// column is CHECKed to be a JSON object and Detail marshals to one -- so if it does happen
	// the row was written by something else, and silently handing the consumer an empty Detail
	// would hide that.
	if len(detail) > 0 {
		if err := json.Unmarshal(detail, &event.Detail); err != nil {
			return Event{}, fmt.Errorf("lifecycle: outbox row %d has an undecodable detail: %w",
				event.Position.Seq, err)
		}
	}
	return event, nil
}
