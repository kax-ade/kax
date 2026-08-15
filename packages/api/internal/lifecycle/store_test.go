package lifecycle

import (
	"context"
	"database/sql"
	"errors"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/db"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/dbtest"
)

// Everything in this file talks to Postgres. It skips cleanly with DATABASE_URL unset (see
// internal/dbtest), and it never writes to the database that variable names -- each test gets a
// freshly created `cadre_api_test_*` database that is dropped afterwards.

const testSchema = "api"

func testContext(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)
	return ctx
}

// newStore returns a migrated throwaway database and a Store over it.
func newStore(t *testing.T, name string) (*db.DB, *Store, context.Context) {
	t.Helper()
	dsn := dbtest.FreshDatabase(t, name)
	ctx := testContext(t)
	database := openMigrated(t, ctx, dsn)
	return database, NewStore(testSchema), ctx
}

// openMigrated opens a pool against an existing DSN and brings it to head. Separate from
// newStore so the replay test can simulate a consumer restart by reopening the same database.
func openMigrated(t *testing.T, ctx context.Context, dsn string) *db.DB {
	t.Helper()
	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: testSchema})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	return database
}

func subjectDevice(id string) Subject { return Subject{Kind: KindDevice, ID: id} }

// appendCommitted writes one event in its own transaction and commits it.
func appendCommitted(t *testing.T, ctx context.Context, database *db.DB, store *Store, a appendSpec) Appended {
	t.Helper()
	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()
	appended, err := store.appendEvent(ctx, tx, a)
	if err != nil {
		t.Fatalf("Append: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("Commit: %v", err)
	}
	return appended
}

// settleTimeout bounds how long a test waits for the commit-id watermark to advance.
//
// Generous, because what it is waiting for is not this package: the watermark is cluster-wide
// (measured -- see Store.Read), so a transaction opened by *any* other test running in parallel
// against the same Postgres instance withholds this test's committed events until it ends.
// internal/writergen's concurrency test deliberately holds one open for ~750ms, and `go test
// ./...` runs packages in parallel, so this is routine rather than exotic.
const settleTimeout = 20 * time.Second

// settledEvents polls Read until at least `want` events are releasable after `after`.
//
// Polling rather than reading once is not test flakiness being papered over -- it is the
// documented cost of the mechanism, encoded. A single read would assert "the watermark has
// already advanced", which is a claim about the rest of the instance and not about this package.
// A timeout here still fails the test, so a genuinely stuck stream is still caught; it just
// reports the right thing.
func settledEvents(t *testing.T, ctx context.Context, q Querier, store *Store, after Position, want int) []Event {
	t.Helper()
	deadline := time.Now().Add(settleTimeout)
	for {
		events, err := store.Read(ctx, q, after, 100)
		if err != nil {
			t.Fatalf("Read: %v", err)
		}
		if len(events) >= want {
			return events
		}
		if time.Now().After(deadline) {
			lag, lagErr := store.Lag(ctx, q, after)
			if lagErr != nil {
				t.Fatalf("only %d of %d events became readable within %s, and Lag failed: %v",
					len(events), want, settleTimeout, lagErr)
			}
			t.Fatalf("only %d of %d events became readable within %s. Lag: watermark=%d ready=%d "+
				"withheld=%d oldestWithheld=%s. A non-zero withheld count means some transaction "+
				"on this Postgres instance is holding pg_snapshot_xmin back; a zero one means the "+
				"events are not there at all.",
				len(events), want, settleTimeout, lag.Watermark, lag.Ready, lag.Withheld, lag.OldestWithheld)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func countEvents(t *testing.T, ctx context.Context, database *db.DB) int {
	t.Helper()
	var count int
	if err := database.Writer.QueryRowContext(ctx,
		`SELECT count(*) FROM `+testSchema+`.lifecycle_event`).Scan(&count); err != nil {
		t.Fatalf("counting outbox rows: %v", err)
	}
	return count
}

// --- 1. atomicity -------------------------------------------------------------------------

// A rolled-back state change must leave no outbox row. This is the property that makes the
// outbox a transactional outbox rather than a log written next to the database: an event with
// no state change makes a consumer act on something that never happened, and no consumer can
// detect that afterwards.
func TestARolledBackTransactionLeavesNoEvent(t *testing.T) {
	database, store, ctx := newStore(t, "lc_atomicity")

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	// The state change the event is supposed to accompany.
	if _, err := tx.ExecContext(ctx,
		`CREATE TEMP TABLE probe_state (id TEXT PRIMARY KEY)`); err != nil {
		t.Fatalf("creating the probe: %v", err)
	}
	if _, err := store.BumpEpoch(ctx, tx, subjectDevice("dev_rollback"), ReasonSuspended, Detail{}); err != nil {
		t.Fatalf("BumpEpoch: %v", err)
	}
	if _, err := store.appendEvent(ctx, tx, appendSpec{
		Type: EventResourceTombstoned, Subject: subjectDevice("dev_rollback"), Reason: ReasonDeleted,
	}); err != nil {
		t.Fatalf("Append: %v", err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatalf("Rollback: %v", err)
	}

	if got := countEvents(t, ctx, database); got != 0 {
		t.Errorf("%d outbox rows after a rollback, want 0", got)
	}
	events, err := store.Read(ctx, database.Writer, Start, 100)
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	if len(events) != 0 {
		t.Errorf("the reader returned %d events after a rollback, want 0", len(events))
	}
	// The epoch counter must have rolled back too. A surviving increment would mean a token
	// refused against a floor that no committed change justifies -- a self-inflicted outage.
	epoch, err := store.CurrentEpoch(ctx, database.Writer, subjectDevice("dev_rollback"))
	if err != nil {
		t.Fatalf("CurrentEpoch: %v", err)
	}
	if epoch != 0 {
		t.Errorf("epoch is %d after a rollback, want 0", epoch)
	}
}

// --- 2. the out-of-order-commit hazard ----------------------------------------------------

// consumer is the shape every real consumer has: read from a stored position, do the work,
// then advance the position. It is a struct here so the test can persist and restore the cursor
// the way a real one would.
type consumer struct {
	cursor Position
	seen   []Event
}

// drain reads once from the stored cursor and advances it, exactly as a real consumer would.
func (c *consumer) drain(t *testing.T, ctx context.Context, q Querier, store *Store) int {
	t.Helper()
	batch, err := store.Read(ctx, q, c.cursor, 100)
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	return c.accept(t, batch)
}

// drainUntil polls until it has consumed at least `want` more events in total. Used where the
// test needs the cluster-wide watermark to have advanced; see settledEvents.
func (c *consumer) drainUntil(t *testing.T, ctx context.Context, q Querier, store *Store, want int) {
	t.Helper()
	deadline := time.Now().Add(settleTimeout)
	for len(c.seen) < want {
		if c.drain(t, ctx, q, store) == 0 {
			if time.Now().After(deadline) {
				return // the caller's assertions report what is missing, and why it matters
			}
			time.Sleep(20 * time.Millisecond)
		}
	}
}

func (c *consumer) accept(t *testing.T, batch []Event) int {
	t.Helper()
	for _, event := range batch {
		if !c.cursor.Before(event.Position) {
			t.Fatalf("the reader returned %s, which is not after the cursor %s",
				event.Position, c.cursor)
		}
		c.seen = append(c.seen, event)
		c.cursor = event.Position
	}
	return len(batch)
}

// THE test. Everything else in this package rests on it.
//
// # The hazard
//
// `BIGSERIAL` hands out numbers when the INSERT runs, not when the transaction commits. So a
// transaction that took seq 1 can commit *after* one that took seq 2. A consumer doing
// `WHERE seq > cursor` reads 2 while 1 is still uncommitted, stores 2 as its position, and
// **never sees 1** -- the event is not late, it is lost. For §4.3 that is a revocation that
// silently never takes effect.
//
// # The sequence
//
//  1. Transaction A opens and writes event A. It takes the lower sequence value and the lower
//     transaction id. It does **not** commit.
//  2. Transaction B opens, writes event B, and commits. B is now visible; A is not.
//  3. A consumer reads and advances its cursor. This is the moment the hazard fires.
//  4. A commits.
//  5. The consumer reads again.
//
// The assertion is on step 5: **both** events must have been seen. A correct reader returns
// nothing at step 3 -- it withholds B, because A is still running and could yet produce an
// event that belongs *before* B -- and returns both at step 5. A seq-only reader returns B at
// step 3, moves its cursor past it, and returns nothing at step 5, having permanently skipped A.
//
// Note what is *not* asserted: that step 3 returns zero rows. Withholding B is how this
// implementation achieves no-skip, but it is an implementation choice; the contract is that
// nothing is skipped. Asserting the mechanism rather than the property would make the test
// fail for a correct reader built a different way.
func TestAReaderNeverSkipsAnEventFromATransactionThatCommittedLate(t *testing.T) {
	database, store, ctx := newStore(t, "lc_commit_order")

	// 1. A opens first and writes first, so it holds both the lower sequence and the lower
	//    transaction id. Not committed.
	txA, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx(A): %v", err)
	}
	defer func() { _ = txA.Rollback() }()
	eventA, err := store.appendEvent(ctx, txA, appendSpec{
		Type: EventEpochBumped, Subject: subjectDevice("dev_A"),
		Reason: ReasonShareRevoked, Epoch: 1,
	})
	if err != nil {
		t.Fatalf("Append(A): %v", err)
	}

	// 2. B opens second, writes second, and commits first.
	txB, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx(B): %v", err)
	}
	eventB, err := store.appendEvent(ctx, txB, appendSpec{
		Type: EventEpochBumped, Subject: subjectDevice("dev_B"),
		Reason: ReasonShareRevoked, Epoch: 1,
	})
	if err != nil {
		t.Fatalf("Append(B): %v", err)
	}
	if err := txB.Commit(); err != nil {
		t.Fatalf("Commit(B): %v", err)
	}

	// The premise of the whole test: A really did take the lower sequence value, so a seq-only
	// reader really would have the opportunity to skip it. If this ever stopped holding, the
	// test below would pass for the wrong reason.
	if !(eventA.Position.Seq < eventB.Position.Seq) {
		t.Fatalf("A took seq %d and B took seq %d; the test needs A to be the lower one",
			eventA.Position.Seq, eventB.Position.Seq)
	}

	// 3. The consumer runs while A is uncommitted and B is committed. This is the trap.
	c := &consumer{}
	c.drain(t, ctx, database.Writer, store)

	// 4. A commits, out of sequence order.
	if err := txA.Commit(); err != nil {
		t.Fatalf("Commit(A): %v", err)
	}

	// 5. The consumer resumes from the cursor it stored at step 3. Polling, because the
	//    watermark is cluster-wide and another package's test may be holding it back -- not
	//    because A's event might still be missing. If A was skipped, this returns having seen
	//    only B and the assertion below fires.
	c.drainUntil(t, ctx, database.Writer, store, 2)

	// The assertion.
	seen := map[int64]bool{}
	for _, event := range c.seen {
		if seen[event.Position.Seq] {
			t.Errorf("event seq %d was delivered twice within one run", event.Position.Seq)
		}
		seen[event.Position.Seq] = true
	}
	if !seen[eventA.Position.Seq] {
		t.Fatalf("the consumer SKIPPED event A (seq %d, %s), which was written first but "+
			"committed last. It saw %d event(s): %v. This is the out-of-order-commit hazard: "+
			"the reader consumed B (seq %d) while A was still uncommitted, advanced its cursor "+
			"past A's sequence number, and can now never see A. A revocation written by A would "+
			"never take effect. The reader must order and filter by the commit-id watermark "+
			"(commit_id < pg_snapshot_xmin(pg_current_snapshot())), not by seq alone.",
			eventA.Position.Seq, eventA.Position, len(c.seen), positionsOf(c.seen), eventB.Position.Seq)
	}
	if !seen[eventB.Position.Seq] {
		t.Errorf("the consumer never saw event B (seq %d); it saw %v",
			eventB.Position.Seq, positionsOf(c.seen))
	}
	// Delivery order must match the cursor order, or a persisted cursor would move backwards.
	for i := 1; i < len(c.seen); i++ {
		if !c.seen[i-1].Position.Before(c.seen[i].Position) {
			t.Errorf("events were delivered out of position order: %s then %s",
				c.seen[i-1].Position, c.seen[i].Position)
		}
	}
}

func positionsOf(events []Event) []string {
	out := make([]string, 0, len(events))
	for _, e := range events {
		out = append(out, e.Position.String())
	}
	return out
}

// The hazard above is a claim about Postgres, not about this package, so it is measured rather
// than assumed. This runs the naive `WHERE seq > cursor` query directly and asserts that it
// *does* skip -- which is what makes the watermark in Read load-bearing rather than decorative.
//
// If this test ever fails, Postgres has started assigning sequence values in commit order and
// the watermark could be reconsidered. That is worth being told about.
func TestSequenceOnlyReadingWouldSkipTheLateCommitter(t *testing.T) {
	database, store, ctx := newStore(t, "lc_naive_skips")

	txA, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx(A): %v", err)
	}
	defer func() { _ = txA.Rollback() }()
	eventA, err := store.appendEvent(ctx, txA, appendSpec{
		Type: EventResourceTombstoned, Subject: subjectDevice("dev_A"), Reason: ReasonDeleted,
	})
	if err != nil {
		t.Fatalf("Append(A): %v", err)
	}

	txB, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx(B): %v", err)
	}
	eventB, err := store.appendEvent(ctx, txB, appendSpec{
		Type: EventResourceTombstoned, Subject: subjectDevice("dev_B"), Reason: ReasonDeleted,
	})
	if err != nil {
		t.Fatalf("Append(B): %v", err)
	}
	if err := txB.Commit(); err != nil {
		t.Fatalf("Commit(B): %v", err)
	}

	naive := func(afterSeq int64) []int64 {
		rows, err := database.Writer.QueryContext(ctx,
			`SELECT seq FROM `+testSchema+`.lifecycle_event WHERE seq > $1 ORDER BY seq`, afterSeq)
		if err != nil {
			t.Fatalf("naive read: %v", err)
		}
		defer func() { _ = rows.Close() }()
		var seqs []int64
		for rows.Next() {
			var seq int64
			if err := rows.Scan(&seq); err != nil {
				t.Fatalf("naive scan: %v", err)
			}
			seqs = append(seqs, seq)
		}
		return seqs
	}

	first := naive(0)
	if len(first) != 1 || first[0] != eventB.Position.Seq {
		t.Fatalf("the naive reader returned %v while A was uncommitted; expected exactly B (seq %d)",
			first, eventB.Position.Seq)
	}
	cursor := first[len(first)-1]

	if err := txA.Commit(); err != nil {
		t.Fatalf("Commit(A): %v", err)
	}

	if second := naive(cursor); len(second) != 0 {
		t.Fatalf("the naive reader returned %v after A committed; the hazard this package "+
			"defends against would not exist on this Postgres, and the watermark in Read could "+
			"be reconsidered", second)
	}
	t.Logf("confirmed: a `WHERE seq > cursor` reader permanently skips event A (seq %d) because "+
		"it consumed B (seq %d) first. This is the failure Read's commit-id watermark prevents.",
		eventA.Position.Seq, eventB.Position.Seq)
}

// An uncommitted event must never be delivered, whatever else is happening. Separate from the
// test above because that one asserts no-skip and deliberately does not assert withholding;
// this one asserts the half of the mechanism that a rollback makes observable.
func TestAnUncommittedEventIsNeverDelivered(t *testing.T) {
	database, store, ctx := newStore(t, "lc_uncommitted")

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	if _, err := store.appendEvent(ctx, tx, appendSpec{
		Type: EventResourceTombstoned, Subject: subjectDevice("dev_never"), Reason: ReasonDeleted,
	}); err != nil {
		t.Fatalf("Append: %v", err)
	}

	events, err := store.Read(ctx, database.Writer, Start, 100)
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	if len(events) != 0 {
		t.Errorf("an uncommitted event was delivered: %v", positionsOf(events))
	}
	if err := tx.Rollback(); err != nil {
		t.Fatalf("Rollback: %v", err)
	}
	events, err = store.Read(ctx, database.Writer, Start, 100)
	if err != nil {
		t.Fatalf("Read after rollback: %v", err)
	}
	if len(events) != 0 {
		t.Errorf("a rolled-back event was delivered: %v", positionsOf(events))
	}
}

// --- 3. replay ----------------------------------------------------------------------------

// A consumer resuming from a stored position must see every event after it, exactly once, in
// order -- including across a restart, where the cursor survives as text and the database
// handle does not.
func TestAConsumerResumesFromAStoredPositionAcrossARestart(t *testing.T) {
	dsn := dbtest.FreshDatabase(t, "lc_replay")
	ctx := testContext(t)
	database := openMigrated(t, ctx, dsn)
	store := NewStore(testSchema)

	// Written across several transactions so the stream spans several commit ids, which is
	// what makes the cursor's two-part ordering matter rather than degenerate.
	const total = 7
	want := make([]Position, 0, total)
	for i := range total {
		appended := appendCommitted(t, ctx, database, store, appendSpec{
			Type:    EventEpochBumped,
			Subject: subjectDevice("dev_replay"),
			Reason:  ReasonMembershipChanged,
			Epoch:   int64(i + 1),
			Detail:  Detail{ActorUserID: "usr_admin"},
		})
		want = append(want, appended.Position)
	}

	// Wait for the watermark to release all of them before the batched consumer starts. Without
	// this the first batch could legitimately be short -- another test's open transaction on the
	// same instance withholds them -- and this test is about resumption, not about withholding.
	settledEvents(t, ctx, database.Writer, store, Start, total)

	// A consumer with a small batch size, so resumption happens repeatedly rather than once.
	var (
		cursorText = Start.String()
		got        []Position
	)
	readOnce := func(q Querier) int {
		cursor, err := ParsePosition(cursorText)
		if err != nil {
			t.Fatalf("ParsePosition(%q): %v", cursorText, err)
		}
		batch, err := store.Read(ctx, q, cursor, 2)
		if err != nil {
			t.Fatalf("Read: %v", err)
		}
		for _, event := range batch {
			got = append(got, event.Position)
			// The consumer does its work, then stores the cursor. At-least-once: a crash
			// between the two redelivers, which is recoverable; the other order loses events.
			cursorText = event.Position.String()
		}
		return len(batch)
	}

	if n := readOnce(database.Writer); n != 2 {
		t.Fatalf("first batch had %d events, want the requested 2", n)
	}
	if n := readOnce(database.Writer); n != 2 {
		t.Fatalf("second batch had %d events, want 2", n)
	}

	// The restart: the pool goes away and comes back, and all the consumer carries across is
	// the cursor string. This is why Position has a text form at all.
	if err := database.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	restarted := openMigrated(t, ctx, dsn)

	for {
		if n := readOnce(restarted.Writer); n == 0 {
			break
		}
	}

	if len(got) != len(want) {
		t.Fatalf("consumed %d events, want %d (%v vs %v)", len(got), len(want), got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("event %d was %s, want %s; the full sequence was %v", i, got[i], want[i], got)
		}
	}

	// Resuming from the final cursor yields nothing, and resuming from the beginning yields
	// everything again -- the stream is replayable, which is §4.3 point 3's requirement that
	// "the floor is reconstructable from the stream".
	final, err := ParsePosition(cursorText)
	if err != nil {
		t.Fatalf("ParsePosition: %v", err)
	}
	if tail, err := store.Read(ctx, restarted.Writer, final, 100); err != nil {
		t.Fatalf("Read: %v", err)
	} else if len(tail) != 0 {
		t.Errorf("resuming from the final cursor returned %d events, want 0", len(tail))
	}
	replayed, err := store.Read(ctx, restarted.Writer, Start, 100)
	if err != nil {
		t.Fatalf("replay: %v", err)
	}
	if len(replayed) != total {
		t.Errorf("replaying from the beginning returned %d events, want %d", len(replayed), total)
	}
}

// --- the epoch itself ---------------------------------------------------------------------

// §4.3 point 1: the epoch is incremented in the same transaction as the change, and the event
// carries the value it reached. Redelivery is harmless because a consumer's floor is a maximum.
func TestBumpEpochIsMonotonicAndPublishesTheValueItReached(t *testing.T) {
	database, store, ctx := newStore(t, "lc_epoch")
	subject := subjectDevice("dev_epoch")

	if epoch, err := store.CurrentEpoch(ctx, database.Writer, subject); err != nil {
		t.Fatalf("CurrentEpoch: %v", err)
	} else if epoch != 0 {
		t.Errorf("a principal that has never been bumped is at epoch %d, want 0", epoch)
	}

	reasons := []Reason{ReasonShareRevoked, ReasonMembershipChanged, ReasonCredentialRotated}
	for i, reason := range reasons {
		tx, err := database.Writer.BeginTx(ctx, nil)
		if err != nil {
			t.Fatalf("BeginTx: %v", err)
		}
		bumped, err := store.BumpEpoch(ctx, tx, subject, reason, Detail{ActorUserID: "usr_admin"})
		if err != nil {
			t.Fatalf("BumpEpoch: %v", err)
		}
		if err := tx.Commit(); err != nil {
			t.Fatalf("Commit: %v", err)
		}
		if bumped.Epoch != int64(i+1) {
			t.Errorf("bump %d reached epoch %d, want %d", i, bumped.Epoch, i+1)
		}
	}

	if epoch, err := store.CurrentEpoch(ctx, database.Writer, subject); err != nil {
		t.Fatalf("CurrentEpoch: %v", err)
	} else if epoch != int64(len(reasons)) {
		t.Errorf("the stored epoch is %d, want %d", epoch, len(reasons))
	}

	events := settledEvents(t, ctx, database.Writer, store, Start, len(reasons))
	if len(events) != len(reasons) {
		t.Fatalf("the stream has %d events, want %d", len(events), len(reasons))
	}
	// The floor a consumer would reconstruct from the stream must equal the stored epoch. This
	// is §4.3 point 2's "the floor is reconstructable from the stream", asserted rather than
	// asserted-in-prose.
	var floor int64
	for i, event := range events {
		if event.Type != EventEpochBumped {
			t.Errorf("event %d is %q, want %q", i, event.Type, EventEpochBumped)
		}
		if event.Subject != subject {
			t.Errorf("event %d is about %s, want %s", i, event.Subject, subject)
		}
		if event.Reason != reasons[i] {
			t.Errorf("event %d has reason %q, want %q", i, event.Reason, reasons[i])
		}
		if event.Detail.ActorUserID != "usr_admin" {
			t.Errorf("event %d lost its detail: %+v", i, event.Detail)
		}
		if event.RecordedAt.IsZero() {
			t.Errorf("event %d has no recorded_at", i)
		}
		if event.Epoch > floor {
			floor = event.Epoch
		}
	}
	if floor != int64(len(reasons)) {
		t.Errorf("the floor reconstructed from the stream is %d, want %d", floor, len(reasons))
	}

	// Idempotency of the consumer's rule, stated as a test: replaying the whole stream produces
	// the same floor. This is what makes at-least-once delivery safe for §4.3.
	var replayFloor int64
	for _, event := range events {
		if event.Epoch > replayFloor {
			replayFloor = event.Epoch
		}
	}
	if replayFloor != floor {
		t.Errorf("replaying the stream produced floor %d, want the same %d", replayFloor, floor)
	}
}

// Concurrent bumps of one principal must produce distinct increasing epochs. A
// SELECT-then-UPDATE would let both read the same value and both write the same one, leaving a
// token verifying against a floor that should already have refused it.
func TestConcurrentBumpsOfOnePrincipalDoNotCollide(t *testing.T) {
	database, store, ctx := newStore(t, "lc_epoch_race")
	subject := subjectDevice("dev_race")

	const bumps = 8
	results := make(chan int64, bumps)
	errs := make(chan error, bumps)
	for range bumps {
		go func() {
			tx, err := database.Writer.BeginTx(context.Background(), nil)
			if err != nil {
				errs <- err
				return
			}
			defer func() { _ = tx.Rollback() }()
			bumped, err := store.BumpEpoch(context.Background(), tx, subject, ReasonSuspended, Detail{})
			if err != nil {
				errs <- err
				return
			}
			if err := tx.Commit(); err != nil {
				errs <- err
				return
			}
			results <- bumped.Epoch
		}()
	}

	seen := map[int64]bool{}
	for range bumps {
		select {
		case err := <-errs:
			t.Fatalf("a concurrent bump failed: %v", err)
		case epoch := <-results:
			if seen[epoch] {
				t.Errorf("epoch %d was handed out twice; the increment is not atomic", epoch)
			}
			seen[epoch] = true
		case <-time.After(30 * time.Second):
			t.Fatal("a concurrent bump never finished")
		}
	}
	for i := int64(1); i <= bumps; i++ {
		if !seen[i] {
			t.Errorf("epoch %d was never handed out; the epochs were %v", i, seen)
		}
	}
	if epoch, err := store.CurrentEpoch(ctx, database.Writer, subject); err != nil {
		t.Fatalf("CurrentEpoch: %v", err)
	} else if epoch != bumps {
		t.Errorf("the final epoch is %d, want %d", epoch, bumps)
	}
}

// --- the write path refuses what it cannot un-write ---------------------------------------

func TestTheWritePathRequiresTheCallersTransaction(t *testing.T) {
	_, store, ctx := newStore(t, "lc_needs_tx")

	if _, err := store.appendEvent(ctx, nil, appendSpec{
		Type: EventResourceTombstoned, Subject: subjectDevice("d"), Reason: ReasonDeleted,
	}); err == nil {
		t.Error("Append accepted a nil transaction")
	}
	if _, err := store.BumpEpoch(ctx, nil, subjectDevice("d"), ReasonDeleted, Detail{}); err == nil {
		t.Error("BumpEpoch accepted a nil transaction")
	}
}

// A malformed event must be refused before the INSERT, because an outbox has no delete path: a
// consumer that already read a bad event cannot un-read it.
func TestAMalformedEventNeverReachesTheTable(t *testing.T) {
	database, store, ctx := newStore(t, "lc_validate")

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := store.appendEvent(ctx, tx, appendSpec{
		Type: "role.changed", Subject: subjectDevice("d"), Reason: ReasonMembershipChanged,
	}); err == nil {
		t.Fatal("an unknown event type was accepted")
	}
	// The transaction is still usable, which is the point of validating before the INSERT: a
	// rejected event does not cost the caller its transaction.
	if _, err := store.appendEvent(ctx, tx, appendSpec{
		Type: EventResourceTombstoned, Subject: subjectDevice("d"), Reason: ReasonDeleted,
	}); err != nil {
		t.Fatalf("the transaction was unusable after a validation failure: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("Commit: %v", err)
	}
	if got := countEvents(t, ctx, database); got != 1 {
		t.Errorf("%d events in the table, want only the valid one", got)
	}
}

// The reader must accept both a pool and a transaction, since a consumer that wants to commit
// its work and its cursor together has to read inside its own transaction.
func TestReadWorksOnAPoolAndOnATransaction(t *testing.T) {
	database, store, ctx := newStore(t, "lc_querier")
	appendCommitted(t, ctx, database, store, appendSpec{
		Type: EventResourceTombstoned, Subject: subjectDevice("dev_q"), Reason: ReasonDeleted,
	})

	var _ Querier = database.Writer
	// Settle first: the transaction opened below would otherwise be compared against a pool read
	// taken at a different moment, and the point here is that both handles work, not when.
	settledEvents(t, ctx, database.Writer, store, Start, 1)

	tx, err := database.Writer.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()
	var _ Querier = tx

	fromPool := settledEvents(t, ctx, database.Writer, store, Start, 1)
	fromTx := settledEvents(t, ctx, tx, store, Start, 1)
	if len(fromPool) != 1 || len(fromTx) != 1 {
		t.Errorf("pool returned %d events and the transaction %d, want 1 each",
			len(fromPool), len(fromTx))
	}
}

// A cursor from another cluster's history must fail loudly rather than read as an idle stream.
//
// Position.CommitID is a PostgreSQL transaction id, which is cluster history rather than data
// this system controls. After a logical restore the restored rows keep their original commit
// ids while the new cluster's counter starts over low, so a retained cursor sits *above* the
// watermark: `(commit_id, seq) > cursor` excludes every new event, and Read returns an empty
// batch forever. The package doc already told a consumer implementer to reset cursors across a
// restore, but nothing detected the case -- a consumer that missed the instruction saw an idle
// stream and reported healthy while every revocation was silently skipped.
//
// The watermark is only ever non-decreasing within one cluster (a new transaction always takes
// a higher id), and Read releases only events strictly below it, so a cursor that came from
// this cluster's own Read can never be above the current watermark. A cursor that is did not
// come from here.
func TestACursorFromAnotherClusterIsRefusedRatherThanReadAsIdle(t *testing.T) {
	database, store, ctx := newStore(t, "lc_stranded_cursor")
	appendCommitted(t, ctx, database, store, appendSpec{
		Type: EventResourceTombstoned, Subject: subjectDevice("dev_restored"), Reason: ReasonDeleted,
	})
	settledEvents(t, ctx, database.Writer, store, Start, 1)

	lag, err := store.Lag(ctx, database.Writer, Start)
	if err != nil {
		t.Fatalf("Lag: %v", err)
	}
	// What a pg_restore leaves behind: the cursor names a transaction this cluster has not
	// reached and may never reach.
	stranded := Position{CommitID: lag.Watermark + 1_000_000, Seq: 1}

	events, err := store.Read(ctx, database.Writer, stranded, 100)
	if len(events) != 0 {
		t.Fatalf("a cursor above the watermark returned %d events", len(events))
	}
	var strandedErr *CursorAheadError
	if !errors.As(err, &strandedErr) {
		t.Fatalf("Read returned (%v) for a cursor %s that is ahead of the watermark %d. An empty "+
			"batch is indistinguishable from an idle stream, so a consumer stranded by a restore "+
			"reports healthy forever while skipping every event.", err, stranded, lag.Watermark)
	}
	if strandedErr.Cursor != stranded {
		t.Errorf("the error names cursor %s, want %s", strandedErr.Cursor, stranded)
	}
	if strandedErr.Watermark > stranded.CommitID {
		t.Errorf("the error reports watermark %d, which is not behind the cursor", strandedErr.Watermark)
	}

	// A cursor sitting exactly *on* the watermark is refused too. It is unreachable for a cursor
	// this cluster produced -- Read releases only events strictly below the watermark, and the
	// watermark never falls -- so refusing it costs nothing, and `>` would let a restored cursor
	// that happens to land on it skip every event committed at that transaction id, permanently
	// and without a trace once the watermark moved on.
	//
	// Retried, because the watermark is cluster-wide (see settledEvents): any other transaction
	// on this instance can advance it between reading it and reading with it, which leaves the
	// cursor merely *behind* the watermark and proves nothing either way. A single attempt is a
	// race with every other test in the package -- observed as a flake before this loop existed.
	onTheWatermark := false
	for attempt := 0; attempt < 50 && !onTheWatermark; attempt++ {
		mark, err := store.Lag(ctx, database.Writer, Start)
		if err != nil {
			t.Fatalf("Lag: %v", err)
		}
		_, err = store.Read(ctx, database.Writer, Position{CommitID: mark.Watermark, Seq: 1}, 100)
		onTheWatermark = errors.As(err, &strandedErr)
	}
	if !onTheWatermark {
		t.Errorf("a cursor equal to the watermark was never refused; `>` would let a restored " +
			"cursor that lands exactly on the watermark skip every event committed at that " +
			"transaction id, permanently and without a trace once the watermark moved on")
	}

	// And an ordinary cursor is unaffected: an idle stream still reads as idle, not as an error.
	latest := settledEvents(t, ctx, database.Writer, store, Start, 1)
	caughtUp, err := store.Read(ctx, database.Writer, latest[len(latest)-1].Position, 100)
	if err != nil {
		t.Errorf("a caught-up consumer got an error instead of an empty batch: %v", err)
	}
	if len(caughtUp) != 0 {
		t.Errorf("a caught-up consumer read %d events", len(caughtUp))
	}
}

// --- observability of the stall -----------------------------------------------------------

// A stalled stream and an idle stream both return no events, so Lag is the only thing that can
// tell them apart. This asserts it does: with an earlier transaction still open, a committed
// event must be reported as withheld with a measurable age, and Read must return nothing.
func TestLagDistinguishesAStalledStreamFromAnIdleOne(t *testing.T) {
	database, store, ctx := newStore(t, "lc_lag")

	idle, err := store.Lag(ctx, database.Writer, Start)
	if err != nil {
		t.Fatalf("Lag: %v", err)
	}
	if idle.Ready != 0 || idle.Withheld != 0 || idle.OldestWithheld != 0 {
		t.Errorf("an empty outbox reports %+v, want all zeroes", idle)
	}
	if idle.Watermark == 0 {
		t.Error("the watermark is 0; pg_snapshot_xmin was not read")
	}

	// An earlier transaction stays open, so anything committed after it is withheld.
	blocker, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = blocker.Rollback() }()
	if _, err := store.appendEvent(ctx, blocker, appendSpec{
		Type: EventResourceTombstoned, Subject: subjectDevice("dev_blocker"), Reason: ReasonDeleted,
	}); err != nil {
		t.Fatalf("Append: %v", err)
	}

	appendCommitted(t, ctx, database, store, appendSpec{
		Type: EventEpochBumped, Subject: subjectDevice("dev_late"), Reason: ReasonSuspended, Epoch: 1,
	})

	if events, err := store.Read(ctx, database.Writer, Start, 100); err != nil {
		t.Fatalf("Read: %v", err)
	} else if len(events) != 0 {
		t.Fatalf("Read returned %v while an earlier transaction is open", positionsOf(events))
	}

	stalled, err := store.Lag(ctx, database.Writer, Start)
	if err != nil {
		t.Fatalf("Lag: %v", err)
	}
	// The blocker's own event is invisible (uncommitted), so exactly one committed event is
	// being held back. That is the number an operator needs, and Read cannot report it.
	if stalled.Withheld != 1 {
		t.Errorf("Lag reports %d withheld, want 1: %+v", stalled.Withheld, stalled)
	}
	if stalled.Ready != 0 {
		t.Errorf("Lag reports %d ready while the watermark is held, want 0", stalled.Ready)
	}
	if stalled.OldestWithheld < 0 {
		t.Errorf("OldestWithheld is %s, want a non-negative age", stalled.OldestWithheld)
	}

	if err := blocker.Rollback(); err != nil {
		t.Fatalf("Rollback: %v", err)
	}
	settledEvents(t, ctx, database.Writer, store, Start, 1)
	drained, err := store.Lag(ctx, database.Writer, Start)
	if err != nil {
		t.Fatalf("Lag: %v", err)
	}
	if drained.Withheld != 0 || drained.Ready != 1 {
		t.Errorf("after the blocker ended Lag reports %+v, want 1 ready and 0 withheld", drained)
	}
}

// The migration's shape rules must hold against SQL that never goes through this package --
// that is the whole reason they are in DDL rather than only in validateAppend. A second-language
// writer, a backfill, or a psql session during an incident all reach the table directly.
func TestTheSchemaRefusesMalformedEventsWrittenDirectly(t *testing.T) {
	database, _, ctx := newStore(t, "lc_schema_checks")

	cases := []struct {
		name   string
		values string
	}{
		{
			name:   "an epoch bump with no epoch would read as a floor of nothing",
			values: `('authorization.epoch.bumped', 'user', 'u1', 'suspended', NULL)`,
		},
		{
			name:   "a tombstone carrying an epoch",
			values: `('resource.tombstoned', 'user', 'u1', 'deleted', 5)`,
		},
		{
			name:   "a reap carrying an epoch",
			values: `('resource.reaped', 'user', 'u1', 'dependents.reaped', 5)`,
		},
		{
			name:   "a zero epoch",
			values: `('authorization.epoch.bumped', 'user', 'u1', 'suspended', 0)`,
		},
		{
			name:   "an empty subject id",
			values: `('resource.tombstoned', 'user', '', 'deleted', NULL)`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := database.Writer.ExecContext(ctx,
				`INSERT INTO `+testSchema+`.lifecycle_event
				 (event_type, subject_kind, subject_id, reason, epoch) VALUES `+tc.values)
			if err == nil {
				t.Fatal("the schema accepted it; the CHECK constraints are not doing the work " +
					"the migration comments claim")
			}
		})
	}

	// A shape the schema deliberately *does* allow: an event type it has never heard of. The
	// vocabulary is open by design (see the migration's note on event_type), so a new lifecycle
	// cause does not need DDL to land before the code that emits it.
	if _, err := database.Writer.ExecContext(ctx,
		`INSERT INTO `+testSchema+`.lifecycle_event
		 (event_type, subject_kind, subject_id, reason) VALUES ('some.future.event', 'user', 'u1', 'deleted')`,
	); err != nil {
		t.Errorf("the schema refused an unknown event type: %v. Enumerating the vocabulary in DDL "+
			"would make adding a lifecycle cause a migration that must land before the code, in a "+
			"schema shared with the service that reads this table.", err)
	}
}

// TestBumpEpochRefusesPastTheSafeBound pins the bound MaxSafeEpoch's own doc claims is enforced
// "at the writing end, where it produces a refused bump naming the reason".
//
// It was not. `BumpEpoch` validates a placeholder epoch of 1 before the UPSERT (the real value is
// what the UPSERT returns) and then calls `appendValidated`, which skips `validateAppend` by
// construction; the column's CHECK constrains positivity only. So the one path a bump can take
// had no upper bound, and a prose audit found the comment describing better behaviour than the
// code had. Seeding the counter is the only way to reach it -- ~9e15 real bumps otherwise.
func TestBumpEpochRefusesPastTheSafeBound(t *testing.T) {
	database, store, ctx := newStore(t, "lc_epoch_bound")
	subject := subjectDevice("dev_at_the_ceiling")

	if _, err := database.Writer.ExecContext(ctx,
		`INSERT INTO `+store.epochs()+` (principal_kind, principal_id, epoch) VALUES ($1, $2, $3)`,
		string(subject.Kind), subject.ID, MaxSafeEpoch); err != nil {
		t.Fatalf("seed the counter at the ceiling: %v", err)
	}

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	_, bumpErr := store.BumpEpoch(ctx, tx, subject, ReasonShareRevoked, Detail{ActorUserID: "usr_admin"})
	if bumpErr == nil {
		t.Errorf("BumpEpoch published epoch %d, past MaxSafeEpoch (%d). The relay parses `aze` "+
			"through JavaScript's number type, so it would install NaN and refuse this "+
			"principal's tokens with no way to explain why", MaxSafeEpoch+1, MaxSafeEpoch)
	}
	// The counter was already incremented when the refusal happened, so the transaction must be
	// unable to commit -- a bare error return would leave the advance committable.
	if err := tx.Commit(); err == nil {
		t.Errorf("the transaction committed after a refused bump, so the counter advanced past " +
			"the bound anyway")
	}

	var epoch int64
	if err := database.Writer.QueryRowContext(ctx,
		`SELECT epoch FROM `+store.epochs()+` WHERE principal_kind = $1 AND principal_id = $2`,
		string(subject.Kind), subject.ID).Scan(&epoch); err != nil {
		t.Fatalf("read the counter back: %v", err)
	}
	if epoch != MaxSafeEpoch {
		t.Errorf("the counter is at %d, want %d: the refused bump was not rolled back", epoch, MaxSafeEpoch)
	}
}

// --- 8. the settled head --------------------------------------------------------------------

// LatestReleased must name the last event Read would release, so that a consumer resuming from
// it sees every *later* event and re-reads none. The empty outbox answers Start, which is what
// makes a fresh deployment need no special case.
func TestLatestReleasedNamesTheHeadOfTheSettledStream(t *testing.T) {
	database, store, ctx := newStore(t, "lc_head")

	head, err := store.LatestReleased(ctx, database.Writer)
	if err != nil {
		t.Fatalf("LatestReleased on an empty outbox: %v", err)
	}
	if head != Start {
		t.Errorf("an empty outbox reported head %s, want %s", head, Start)
	}

	var last Position
	for range 3 {
		last = appendCommitted(t, ctx, database, store, appendSpec{
			Type: EventResourceTombstoned, Subject: subjectDevice("dev_head"), Reason: ReasonDeleted,
		}).Position
	}
	// The events have to be *settled* before the head can name them; the watermark is
	// cluster-wide, so this waits rather than asserting the instance is quiet.
	settledEvents(t, ctx, database.Writer, store, Start, 3)

	head, err = store.LatestReleased(ctx, database.Writer)
	if err != nil {
		t.Fatalf("LatestReleased: %v", err)
	}
	if head != last {
		t.Errorf("head is %s, want the last committed event %s", head, last)
	}
	after, err := store.Read(ctx, database.Writer, head, 100)
	if err != nil {
		t.Fatalf("Read after the head: %v", err)
	}
	if len(after) != 0 {
		t.Errorf("resuming from the head re-read %d event(s): %v", len(after), positionsOf(after))
	}
}

// The head must never name an event a reader cannot yet see. `ORDER BY seq DESC LIMIT 1` would
// name the uncommitted row here, and a consumer starting from it would skip that event forever
// once it committed -- the same skip the commit-order predicate exists to prevent, reintroduced
// at the one point a consumer chooses where to begin.
func TestLatestReleasedIgnoresAnUncommittedEvent(t *testing.T) {
	database, store, ctx := newStore(t, "lc_head_uncommitted")

	settled := appendCommitted(t, ctx, database, store, appendSpec{
		Type: EventResourceTombstoned, Subject: subjectDevice("dev_settled"), Reason: ReasonDeleted,
	}).Position
	settledEvents(t, ctx, database.Writer, store, Start, 1)

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()
	pending, err := store.appendEvent(ctx, tx, appendSpec{
		Type: EventResourceTombstoned, Subject: subjectDevice("dev_pending"), Reason: ReasonDeleted,
	})
	if err != nil {
		t.Fatalf("Append: %v", err)
	}

	head, err := store.LatestReleased(ctx, database.Writer)
	if err != nil {
		t.Fatalf("LatestReleased: %v", err)
	}
	if head == pending.Position {
		t.Fatalf("the head named the uncommitted event %s; a consumer starting there would never "+
			"see it", pending.Position)
	}
	if head != settled {
		t.Errorf("head is %s, want the last settled event %s", head, settled)
	}
}
