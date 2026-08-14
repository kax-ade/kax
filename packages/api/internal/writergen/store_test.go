package writergen

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/db"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/dbtest"
)

const testSchema = "api"

// probeTable stands in for whatever real table a writer is protecting. The point of the tests
// below is that the assertion and the write share one transaction, so there has to be a write.
const probeTable = "identity_probe"

func testContext(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)
	return ctx
}

// newStore returns a migrated database with a probe table, and a Store over it.
func newStore(t *testing.T, name string) (*db.DB, *Store, context.Context) {
	t.Helper()
	dsn := dbtest.FreshDatabase(t, name)
	ctx := testContext(t)

	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: testSchema})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	if _, err := database.Writer.ExecContext(ctx,
		`CREATE TABLE `+probeTable+` (id TEXT PRIMARY KEY)`); err != nil {
		t.Fatalf("creating the probe table: %v", err)
	}
	return database, NewStore(testSchema), ctx
}

// writeInTransaction is the shape every real writer must use: begin, assert, write, commit.
func writeInTransaction(ctx context.Context, database *db.DB, store *Store, claim Claim, id string) error {
	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if err := store.AssertWriter(ctx, tx, GroupIdentity, claim); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO `+probeTable+` (id) VALUES ($1)`, id); err != nil {
		return err
	}
	return tx.Commit()
}

func countProbeRows(t *testing.T, ctx context.Context, database *db.DB) int {
	t.Helper()
	var count int
	if err := database.Writer.QueryRowContext(ctx, `SELECT count(*) FROM `+probeTable).Scan(&count); err != nil {
		t.Fatalf("counting probe rows: %v", err)
	}
	return count
}

// --- the two cases a pre-check would also pass ------------------------------------------

func TestWriterAtTheCurrentGenerationCommits(t *testing.T) {
	database, store, ctx := newStore(t, "wg_current")

	// Migration 00001 seeds the identity group at generation 1 held by the relay.
	if err := writeInTransaction(ctx, database, store, Claim{Generation: 1, Holder: ServiceRelay}, "row-1"); err != nil {
		t.Fatalf("the current holder was refused: %v", err)
	}
	if got := countProbeRows(t, ctx, database); got != 1 {
		t.Errorf("%d rows committed, want 1", got)
	}
}

func TestWriterAtAStaleGenerationIsRefused(t *testing.T) {
	database, store, ctx := newStore(t, "wg_stale")

	// The cutover: ownership moves to cadre-api at generation 2.
	if _, err := store.Bump(ctx, database.Writer, GroupIdentity, ServiceAPI); err != nil {
		t.Fatalf("Bump: %v", err)
	}

	// An old relay pod, still serving, still believing it holds generation 1.
	err := writeInTransaction(ctx, database, store, Claim{Generation: 1, Holder: ServiceRelay}, "row-stale")
	var refusal *Refusal
	if !errors.As(err, &refusal) {
		t.Fatalf("error is %v (%T), want a *Refusal", err, err)
	}
	if refusal.Verdict != VerdictStale {
		t.Errorf("verdict %q, want %q", refusal.Verdict, VerdictStale)
	}
	if refusal.Retryable() {
		t.Error("a stale refusal must not be retryable, or a superseded writer hot-loops")
	}
	// The refusal must prevent the *write*, not merely report a problem.
	if got := countProbeRows(t, ctx, database); got != 0 {
		t.Errorf("%d rows committed by a stale writer, want 0", got)
	}
}

// --- the case that proves the assertion is transactional ---------------------------------

// This is the substance. The two tests above pass against a pre-check implementation -- read
// the generation, then open a transaction and write -- because nothing races them. This one
// fails against a pre-check.
//
// Sequence:
//
//  1. A writer opens a transaction and asserts its generation. `SELECT ... FOR SHARE` leaves
//     it holding a row-level share lock on the generation row.
//  2. A concurrent cutover bumps the generation. It must **block** on that lock.
//  3. While it is blocked, the writer's own write commits -- correctly, because it held the
//     generation for the entire duration of its transaction.
//  4. Only then does the bump land.
//  5. The same writer, presenting the same now-superseded generation, is refused.
//
// Step 2 is the discriminator. A pre-check takes no lock, so the bump would complete
// immediately and step 2's assertion fires: "the bump completed while a writer's transaction
// was open". That is the RED this test produces against the broken implementation, and the
// reason the mechanism cannot be simplified into a helper that takes a *sql.DB.
func TestAssertWriterIsTransactionalNotAPreCheck(t *testing.T) {
	database, store, ctx := newStore(t, "wg_concurrent")

	// 1. Writer begins and asserts, holding the lock. Not committed yet.
	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()

	if err := store.AssertWriter(ctx, tx, GroupIdentity, Claim{Generation: 1, Holder: ServiceRelay}); err != nil {
		t.Fatalf("the current holder was refused: %v", err)
	}

	// 2. A concurrent cutover. Must block until the transaction above finishes.
	bumpDone := make(chan error, 1)
	go func() {
		_, err := store.Bump(context.Background(), database.Writer, GroupIdentity, ServiceAPI)
		bumpDone <- err
	}()

	// Long enough that a non-blocking bump would certainly have finished -- the same operation
	// completes in single-digit milliseconds when uncontended, as TestWriterAtAStaleGeneration
	// demonstrates.
	const graceForAnUnblockedBump = 750 * time.Millisecond
	select {
	case err := <-bumpDone:
		t.Fatalf("the generation was bumped (err=%v) while a writer's transaction was still "+
			"open. The assertion took no lock, so it is a check-then-act: a stale writer's "+
			"write can commit after the handoff. AssertWriter must SELECT ... FOR SHARE "+
			"inside the caller's transaction, which conflicts with the bump's FOR UPDATE.", err)
	case <-time.After(graceForAnUnblockedBump):
		// Still blocked, which is the property under test.
	}

	// 3. The writer's write commits, because it held the generation throughout.
	if _, err := tx.ExecContext(ctx, `INSERT INTO `+probeTable+` (id) VALUES ('row-inflight')`); err != nil {
		t.Fatalf("the in-flight write failed: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("Commit: %v", err)
	}

	// 4. The bump now lands.
	select {
	case err := <-bumpDone:
		if err != nil {
			t.Fatalf("the bump failed once unblocked: %v", err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the bump never completed after the writer committed; the lock was not released")
	}

	if got := countProbeRows(t, ctx, database); got != 1 {
		t.Errorf("%d rows committed, want the 1 the in-flight writer legitimately wrote", got)
	}

	// 5. The same writer is now stale, though it "checked" successfully moments ago. This is
	// the pre-check failure mode made visible: a value read before a write is not a permission
	// to write.
	err = writeInTransaction(ctx, database, store, Claim{Generation: 1, Holder: ServiceRelay}, "row-after")
	var refusal *Refusal
	if !errors.As(err, &refusal) {
		t.Fatalf("the superseded writer was not refused: %v", err)
	}
	if refusal.Verdict != VerdictStale {
		t.Errorf("verdict %q, want %q", refusal.Verdict, VerdictStale)
	}
	if got := countProbeRows(t, ctx, database); got != 1 {
		t.Errorf("%d rows after the refusal, want 1", got)
	}
}

// A bump that commits after a transaction has begun but before it asserts must still be seen.
// Under READ COMMITTED the locking read takes the latest committed row rather than the
// transaction's opening snapshot, which is what makes this work; it is asserted because an
// isolation-level change would silently break it.
func TestABumpCommittedAfterTheTransactionBeganIsStillSeen(t *testing.T) {
	database, store, ctx := newStore(t, "wg_midtx")

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()

	// Establish the transaction's snapshot before the bump, without touching the generation row
	// (so no lock is held and the bump is free to commit).
	if _, err := tx.ExecContext(ctx, `SELECT 1`); err != nil {
		t.Fatalf("priming the transaction: %v", err)
	}

	if _, err := store.Bump(ctx, database.Writer, GroupIdentity, ServiceAPI); err != nil {
		t.Fatalf("Bump: %v", err)
	}

	err = store.AssertWriter(ctx, tx, GroupIdentity, Claim{Generation: 1, Holder: ServiceRelay})
	var refusal *Refusal
	if !errors.As(err, &refusal) {
		t.Fatalf("a writer whose generation was superseded mid-transaction was not refused: %v", err)
	}
	if refusal.Verdict != VerdictStale {
		t.Errorf("verdict %q, want %q", refusal.Verdict, VerdictStale)
	}
}

// --- fail-closed and API-shape guards ----------------------------------------------------

// An absent row must not read as "nobody owns this, so anyone may write".
func TestAssertWriterFailsClosedOnAnUnknownGroup(t *testing.T) {
	database, store, ctx := newStore(t, "wg_unknown")

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()

	err = store.AssertWriter(ctx, tx, TableGroup("archives"), Claim{Generation: 1, Holder: ServiceAPI})
	if err == nil {
		t.Fatal("a group with no writer-generation row was permitted to write")
	}
	var refusal *Refusal
	if errors.As(err, &refusal) {
		t.Errorf("an unknown group produced a %q verdict; it is a migration or configuration "+
			"fault, not a generation comparison", refusal.Verdict)
	}
}

// The signature is the safety property: there is no way to assert outside a transaction, and
// a nil one must not be treated as "no transaction needed".
func TestAssertWriterRefusesWithoutATransaction(t *testing.T) {
	store := NewStore(testSchema)
	err := store.AssertWriter(context.Background(), nil, GroupIdentity, Claim{Generation: 1, Holder: ServiceAPI})
	if err == nil {
		t.Fatal("AssertWriter accepted a nil transaction")
	}
}

// A reverse handoff (§10.1 point 3: rollback stays possible for a release) is a forward bump
// that names the relay again -- never a decrement, which would let a superseded writer's
// assertion start matching again.
func TestReverseHandoffIncreasesTheGeneration(t *testing.T) {
	database, store, ctx := newStore(t, "wg_reverse")

	forward, err := store.Bump(ctx, database.Writer, GroupIdentity, ServiceAPI)
	if err != nil {
		t.Fatalf("forward Bump: %v", err)
	}
	reverse, err := store.Bump(ctx, database.Writer, GroupIdentity, ServiceRelay)
	if err != nil {
		t.Fatalf("reverse Bump: %v", err)
	}
	if reverse.Generation <= forward.Generation {
		t.Errorf("the reverse handoff moved the generation from %d to %d; it must increase, or "+
			"a superseded writer becomes valid again", forward.Generation, reverse.Generation)
	}
	if reverse.Holder != ServiceRelay {
		t.Errorf("holder after the reverse handoff is %q, want %q", reverse.Holder, ServiceRelay)
	}
	// And the service that briefly held it is now stale at its own generation.
	err = writeInTransaction(ctx, database, store, Claim{Generation: forward.Generation, Holder: ServiceAPI}, "row-x")
	var refusal *Refusal
	if !errors.As(err, &refusal) || refusal.Verdict != VerdictStale {
		t.Errorf("the handed-back service was not refused as stale: %v", err)
	}
}

// Current is diagnostics only, but it should still report the truth.
func TestCurrentReportsTheSeededState(t *testing.T) {
	database, store, ctx := newStore(t, "wg_current_read")
	state, err := store.Current(ctx, database.Writer, GroupIdentity)
	if err != nil {
		t.Fatalf("Current: %v", err)
	}
	if state.Generation != 1 || state.Holder != ServiceRelay {
		t.Errorf("Current = %+v, want generation 1 held by %q", state, ServiceRelay)
	}
}

// Two writers racing at the same generation must not both commit... but both *are* the holder,
// so both are legitimately allowed -- serialised by the row lock rather than refused. This
// pins that the mechanism fences *generations*, not concurrency: it is not a mutex, and using
// it as one would be a misreading.
func TestTwoWritersAtTheSameGenerationBothCommitSerialised(t *testing.T) {
	database, store, ctx := newStore(t, "wg_same_gen")

	results := make(chan error, 2)
	for _, id := range []string{"row-a", "row-b"} {
		go func() {
			results <- writeInTransaction(context.Background(), database, store,
				Claim{Generation: 1, Holder: ServiceRelay}, id)
		}()
	}
	for i := 0; i < 2; i++ {
		select {
		case err := <-results:
			if err != nil {
				t.Errorf("a legitimate writer was refused: %v", err)
			}
		case <-time.After(30 * time.Second):
			t.Fatal("a writer deadlocked; the generation lock must serialise, not block forever")
		}
	}
	if got := countProbeRows(t, ctx, database); got != 2 {
		t.Errorf("%d rows, want 2: same-generation writers are serialised, not refused", got)
	}
}

// Guard against a caller passing the read-only pool's transaction: the assertion would succeed
// and the write would fail, which is a confusing way to discover the pool is read-only.
func TestAssertWriterOnAReadOnlyTransactionCannotWrite(t *testing.T) {
	database, store, ctx := newStore(t, "wg_readonly_tx")

	tx, err := database.Reader.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx on the reader: %v", err)
	}
	defer func() { _ = tx.Rollback() }()

	// The locking read itself is a write-intent operation, so Postgres refuses it on a
	// read-only transaction. That is the desirable outcome: the reader pool cannot even claim
	// a writer generation, let alone use one.
	err = store.AssertWriter(ctx, tx, GroupIdentity, Claim{Generation: 1, Holder: ServiceRelay})
	if err == nil {
		t.Error("AssertWriter succeeded on a read-only transaction; a read-only deployment " +
			"must not be able to claim a writer generation")
	}
	var refusal *Refusal
	if errors.As(err, &refusal) {
		t.Errorf("got a generation refusal (%q); expected the read-only transaction to be "+
			"rejected by Postgres instead", refusal.Verdict)
	}
}

// A refusal must abort the transaction, not merely report a problem.
//
// Found in review: before AssertWriter poisoned the transaction, a caller that logged the
// refusal and carried on could still commit its write, which made the mechanism depend on
// caller discipline rather than on the database. §10.1 asks for "a stale writer's commit
// fails", so this asserts the commit itself fails -- with the error deliberately ignored, which
// is precisely the caller behaviour being defended against.
func TestARefusedWriterCannotCommitEvenIfItIgnoresTheRefusal(t *testing.T) {
	database, store, ctx := newStore(t, "wg_poison")

	if _, err := store.Bump(ctx, database.Writer, GroupIdentity, ServiceAPI); err != nil {
		t.Fatalf("Bump: %v", err)
	}

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()

	// The stale writer asserts and is refused...
	if err := store.AssertWriter(ctx, tx, GroupIdentity, Claim{Generation: 1, Holder: ServiceRelay}); err == nil {
		t.Fatal("a stale writer was not refused")
	}
	// ...ignores it entirely, and tries to write and commit anyway.
	if _, err := tx.ExecContext(ctx, `INSERT INTO `+probeTable+` (id) VALUES ('row-ignored')`); err == nil {
		t.Error("the write succeeded inside a refused transaction; it should be aborted")
	}
	if err := tx.Commit(); err == nil {
		t.Error("Commit succeeded after a refusal. The refusal must abort the transaction, or " +
			"the mechanism is application-enforced rather than database-enforced.")
	}
	if got := countProbeRows(t, ctx, database); got != 0 {
		t.Errorf("%d rows committed by a refused writer, want 0", got)
	}
}

// The poisoning must not depend on the caller's context still being live.
//
// Found in review: `poison` ran its `DO ... RAISE` on the caller's context and discarded the
// result, so a context cancelled anywhere between the locking read and the poisoning statement
// meant the statement never reached Postgres -- and `database/sql` refuses a query on a done
// context *before* touching the connection, leaving the transaction untouched and perfectly
// committable. The refusal was returned, the caller ignored it as callers are assumed to, and
// the stale write committed. Poisoning is the whole reason this is database-enforced rather
// than caller discipline, so it must survive a cancellation.
func TestPoisoningSurvivesACancelledContext(t *testing.T) {
	database, store, ctx := newStore(t, "wg_poison_cancelled")

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()

	cancelled, cancel := context.WithCancel(ctx)
	cancel()

	cause := errors.New("a refusal")
	if err := store.poison(cancelled, tx, cause); !errors.Is(err, cause) {
		t.Errorf("poison returned %v, want the original cause", err)
	}
	// The caller ignores the refusal, exactly as the mechanism assumes it might.
	if _, err := tx.ExecContext(ctx, `INSERT INTO `+probeTable+` (id) VALUES ('row-cancelled')`); err == nil {
		t.Error("the write succeeded after a poisoning whose context was cancelled")
	}
	if err := tx.Commit(); err == nil {
		t.Error("Commit succeeded after a poisoning whose context was cancelled. A cancelled " +
			"context must not decide whether a refused transaction can commit.")
	}
	if got := countProbeRows(t, ctx, database); got != 0 {
		t.Errorf("%d rows committed after a refusal, want 0", got)
	}
}

// AssertWriter's own guard clauses must fail closed the same way its refusals do.
//
// A claim with no holder returned a plain error and left the transaction committable, so a
// caller that ignored it wrote to a table group without ever having asserted anything -- the
// exact outcome the poisoning exists to prevent, reached through the cheapest possible bug (an
// unset field).
func TestAnUnusableClaimAlsoAbortsTheTransaction(t *testing.T) {
	database, store, ctx := newStore(t, "wg_poison_no_holder")

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()

	if err := store.AssertWriter(ctx, tx, GroupIdentity, Claim{Generation: 1}); err == nil {
		t.Fatal("a claim with no holder was accepted")
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO `+probeTable+` (id) VALUES ('row-no-holder')`); err == nil {
		t.Error("the write succeeded after a claim with no holder was refused")
	}
	if err := tx.Commit(); err == nil {
		t.Error("Commit succeeded after a claim with no holder was refused")
	}
	if got := countProbeRows(t, ctx, database); got != 0 {
		t.Errorf("%d rows committed, want 0", got)
	}
}

// A refusal whose read failed on the caller's side must abort too.
//
// The locking read is the one statement AssertWriter cannot poison *before*, so a cancelled
// context that stops it produced a bare "cannot read the writer generation" and a transaction
// the caller could still commit -- a write to a group whose owner was never established.
func TestAReadThatFailsClosedAbortsTheTransaction(t *testing.T) {
	database, store, ctx := newStore(t, "wg_poison_read_failed")

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()

	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if err := store.AssertWriter(cancelled, tx, GroupIdentity, Claim{Generation: 1, Holder: ServiceRelay}); err == nil {
		t.Fatal("AssertWriter succeeded on a cancelled context")
	}
	if err := tx.Commit(); err == nil {
		t.Error("Commit succeeded after AssertWriter could not read the generation at all")
	}
	if got := countProbeRows(t, ctx, database); got != 0 {
		t.Errorf("%d rows committed, want 0", got)
	}
}

// Two writers at the current generation must be able to hold their assertions **at the same
// time**, not one after the other.
//
// `FOR UPDATE` is an exclusive row lock, so it serialised every writer transaction in the whole
// table group behind one row: writer B could not even assert until writer A committed, which
// makes the fence a global mutex on the identity tables rather than a generation check.
// `FOR SHARE` is what the mechanism actually needs -- share locks are mutually compatible, so
// current-generation writers proceed together, and they still conflict with the `FOR UPDATE`
// the bump takes, which is the direction that does the fencing
// (TestAssertWriterIsTransactionalNotAPreCheck).
//
// The discriminator is that neither writer commits until *both* have asserted. Under an
// exclusive lock that is a standoff and this test times out.
func TestTwoCurrentWritersAssertConcurrently(t *testing.T) {
	database, store, ctx := newStore(t, "wg_concurrent_assert")

	const writers = 2
	asserted := make(chan error, writers)
	committed := make(chan error, writers)
	release := make(chan struct{})

	for _, id := range []string{"row-a", "row-b"} {
		go func() {
			tx, err := database.Writer.BeginTx(ctx, nil)
			if err != nil {
				asserted <- err
				committed <- err
				return
			}
			defer func() { _ = tx.Rollback() }()

			if err := store.AssertWriter(ctx, tx, GroupIdentity, Claim{Generation: 1, Holder: ServiceRelay}); err != nil {
				asserted <- err
				committed <- err
				return
			}
			asserted <- nil

			<-release // neither may commit until both hold the assertion
			if _, err := tx.ExecContext(ctx, `INSERT INTO `+probeTable+` (id) VALUES ($1)`, id); err != nil {
				committed <- err
				return
			}
			committed <- tx.Commit()
		}()
	}

	for i := 0; i < writers; i++ {
		select {
		case err := <-asserted:
			if err != nil {
				t.Fatalf("a current-generation writer was refused: %v", err)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("two writers at the current generation could not hold the assertion at the " +
				"same time. An exclusive row lock serialises every writer transaction in the " +
				"table group behind one row, which makes the fence a global mutex; the " +
				"assertion needs a shared lock, which still conflicts with the bump's exclusive one.")
		}
	}
	close(release)

	for i := 0; i < writers; i++ {
		select {
		case err := <-committed:
			if err != nil {
				t.Errorf("a concurrent writer failed to commit: %v", err)
			}
		case <-time.After(30 * time.Second):
			t.Fatal("a concurrent writer never finished")
		}
	}
	if got := countProbeRows(t, ctx, database); got != writers {
		t.Errorf("%d rows committed, want %d", got, writers)
	}
}

// A holder nobody runs under fences both real services out of the group with no valid writer,
// and nothing about the resulting state says which of the two spellings was the typo.
//
// So the holder is a closed vocabulary at the point it is *written*. A misspelled holder
// presented by a *writer* is already safe -- Decide reports `foreign` and refuses -- but a
// misspelled holder handed to Bump commits a higher generation naming a service that does not
// exist, and the only way back is another bump by an operator who has worked out what happened.
func TestBumpRefusesAnUnknownHolder(t *testing.T) {
	database, store, ctx := newStore(t, "wg_unknown_holder")

	for _, holder := range []Service{"cadre-ap1", "cadre-relay ", "CADRE-API", "postgres"} {
		t.Run(string(holder), func(t *testing.T) {
			if _, err := store.Bump(ctx, database.Writer, GroupIdentity, holder); err == nil {
				t.Errorf("Bump accepted holder %q, fencing every real writer out of the group", holder)
			}
		})
	}

	// And the generation is untouched, so a refused bump costs nothing.
	state, err := store.Current(ctx, database.Writer, GroupIdentity)
	if err != nil {
		t.Fatalf("Current: %v", err)
	}
	if state.Generation != 1 || state.Holder != ServiceRelay {
		t.Errorf("a refused bump changed the record to %+v", state)
	}
}

// The fail-closed branch (no writer-generation row) must abort the transaction too, for the
// same reason: it is refusing a write to a group with no recorded owner.
func TestAnUnknownGroupAlsoAbortsTheTransaction(t *testing.T) {
	database, store, ctx := newStore(t, "wg_poison_unknown")

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()

	if err := store.AssertWriter(ctx, tx, TableGroup("archives"), Claim{Generation: 1, Holder: ServiceAPI}); err == nil {
		t.Fatal("an unknown group was permitted")
	}
	if err := tx.Commit(); err == nil {
		t.Error("Commit succeeded after a fail-closed refusal")
	}
}
