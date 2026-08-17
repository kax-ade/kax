package lifecycle

import (
	"context"
	"database/sql"
	"errors"
	"testing"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/db"
)

// The consumer that owns the dependents. `cadre-relay` owns `KeyGrant` and `SessionArchive`,
// the two tables whose references to `User`/`Device`/`Machine` carry no foreign key at all
// (constraint inventory §4), so it is the service that has to say a hard delete is safe.
const relayConfirmer = "cadre-relay"

// identityProbe stands in for the identity row in `public` that the reap would delete. The
// tests below assert that a refused reap leaves it *in place*, which is the property that
// matters: §10.1.2's hazard is a delete succeeding silently, not an error being returned.
const identityProbe = "identity_probe"

func newTombstoneStore(t *testing.T, name string) (*db.DB, *Store, context.Context) {
	t.Helper()
	database, store, ctx := newStore(t, name)
	if _, err := database.Writer.ExecContext(ctx,
		`CREATE TABLE `+identityProbe+` (id TEXT PRIMARY KEY)`); err != nil {
		t.Fatalf("creating the identity probe: %v", err)
	}
	return database, store, ctx
}

func insertProbe(t *testing.T, ctx context.Context, database *db.DB, id string) {
	t.Helper()
	if _, err := database.Writer.ExecContext(ctx,
		`INSERT INTO `+identityProbe+` (id) VALUES ($1)`, id); err != nil {
		t.Fatalf("seeding the identity probe: %v", err)
	}
}

// deleteProbe performs the caller's half of a reap -- the hard delete -- and returns the count
// Reap now demands. Every reaping test goes through it, so the tests exercise the same
// DELETE-then-report shape the doc comment prescribes rather than a hand-written count.
func deleteProbe(t *testing.T, ctx context.Context, tx *sql.Tx, id string) Deletion {
	t.Helper()
	result, err := tx.ExecContext(ctx, `DELETE FROM `+identityProbe+` WHERE id = $1`, id)
	if err != nil {
		t.Fatalf("the caller's DELETE failed: %v", err)
	}
	deleted, err := DeletedRows(result)
	if err != nil {
		t.Fatalf("DeletedRows: %v", err)
	}
	return deleted
}

func probeExists(t *testing.T, ctx context.Context, database *db.DB, id string) bool {
	t.Helper()
	var exists bool
	if err := database.Writer.QueryRowContext(ctx,
		`SELECT EXISTS (SELECT 1 FROM `+identityProbe+` WHERE id = $1)`, id).Scan(&exists); err != nil {
		t.Fatalf("reading the identity probe: %v", err)
	}
	return exists
}

// streamTypes returns the event types on the stream, once at least `want` of them are
// releasable. It polls, because the commit-id watermark is cluster-wide -- see settledEvents in
// store_test.go. The upper-bound assertions in this file use countEvents instead, which reads
// the table directly and is therefore not subject to the watermark at all.
func streamTypes(t *testing.T, ctx context.Context, database *db.DB, store *Store, want int) []EventType {
	t.Helper()
	events := settledEvents(t, ctx, database.Writer, store, Start, want)
	types := make([]EventType, 0, len(events))
	for _, event := range events {
		types = append(types, event.Type)
	}
	return types
}

// --- 4. tombstone-then-reap ---------------------------------------------------------------

// The whole lifecycle, in the order a real deletion goes through it. The assertions that carry
// weight are the two about the probe row: a refused reap must leave the identity row in place,
// because §10.1.2's failure mode is a delete that *succeeds* and leaves an archive key wrapped
// to a device that no longer exists.
func TestHardDeleteRefusesUntilDependentsAreConfirmed(t *testing.T) {
	database, store, ctx := newTombstoneStore(t, "lc_tombstone")
	subject := Subject{Kind: KindMachine, ID: "mach_1"}
	insertProbe(t, ctx, database, subject.ID)

	// --- step 1: tombstone -----------------------------------------------------------------
	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	tombstoned, err := store.Tombstone(ctx, tx, subject, ReasonDeleted, Detail{ActorUserID: "usr_owner"})
	if err != nil {
		t.Fatalf("Tombstone: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("Commit: %v", err)
	}
	if tombstoned.Already {
		t.Error("the first tombstone reported itself as pre-existing")
	}
	// §4.3: machine deletion is one of the lifecycle causes that must bump the epoch. "A machine
	// deleted in `cadre-api` while the relay still holds its fence, socket, and archive state is
	// exactly the case a role-only signal misses."
	if tombstoned.EpochBumped.Epoch != 1 {
		t.Errorf("the tombstone bumped the epoch to %d, want 1", tombstoned.EpochBumped.Epoch)
	}
	if got := streamTypes(t, ctx, database, store, 2); len(got) != 2 ||
		got[0] != EventEpochBumped || got[1] != EventResourceTombstoned {
		t.Errorf("the stream after tombstoning is %v, want [%s %s]",
			got, EventEpochBumped, EventResourceTombstoned)
	}
	if !probeExists(t, ctx, database, subject.ID) {
		t.Error("tombstoning deleted the identity row; it must only mark it")
	}

	// --- step 2: the hard delete is refused while the consumer has not confirmed -------------
	tx, err = database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	// The caller deletes first and reports what it affected, which is the contract: the gate is
	// handed a fact rather than a promise, and its refusal is what stops the delete committing.
	deleted := deleteProbe(t, ctx, tx, subject.ID)
	if deleted.Rows() != 1 {
		t.Fatalf("the caller's DELETE affected %d rows, want 1", deleted.Rows())
	}
	_, reapErr := store.Reap(ctx, tx, subject, []string{relayConfirmer}, deleted)
	var refusal *ReapRefusal
	if !errors.As(reapErr, &refusal) {
		t.Fatalf("Reap returned %v (%T), want a *ReapRefusal", reapErr, reapErr)
	}
	if refusal.Verdict != ReapUnconfirmed {
		t.Errorf("verdict %q, want %q", refusal.Verdict, ReapUnconfirmed)
	}
	if len(refusal.Missing) != 1 || refusal.Missing[0] != relayConfirmer {
		t.Errorf("the refusal waits on %v, want [%s]", refusal.Missing, relayConfirmer)
	}
	if !refusal.Retryable() {
		t.Error("waiting on a lagging consumer must be retryable")
	}

	// The caller ignores the error and deletes anyway. This is the case that decides whether the
	// gate is a gate: the refusal poisoned the transaction, so neither the DELETE nor the commit
	// can land.
	if _, err := tx.ExecContext(ctx, `DELETE FROM `+identityProbe+` WHERE id = $1`, subject.ID); err == nil {
		t.Error("a DELETE succeeded after a refused reap; the transaction was not poisoned")
	}
	if err := tx.Commit(); err == nil {
		t.Error("the transaction committed after a refused reap")
	}
	if !probeExists(t, ctx, database, subject.ID) {
		t.Fatal("the identity row was hard-deleted despite the refusal -- this is exactly the " +
			"silent deletion §10.1.2 describes, which leaves an archive key wrapped to a " +
			"principal that no longer exists")
	}
	// countEvents, not the stream: an upper bound must not be measured through the watermark,
	// which could hide a spurious third event simply by withholding it.
	if got := countEvents(t, ctx, database); got != 2 {
		t.Errorf("the outbox holds %d events after a refused reap, want 2; a refusal must not "+
			"publish an event", got)
	}

	// --- step 3: the consumer reaps its dependents and confirms ------------------------------
	tx, err = database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	if err := store.ConfirmDependents(ctx, tx, subject, tombstoned.Announced, relayConfirmer); err != nil {
		t.Fatalf("ConfirmDependents: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("Commit: %v", err)
	}

	// --- step 4: the hard delete now proceeds, in one transaction with the DELETE -------------
	tx, err = database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	reaped, err := store.Reap(ctx, tx, subject, []string{relayConfirmer},
		deleteProbe(t, ctx, tx, subject.ID))
	if err != nil {
		t.Fatalf("Reap after confirmation: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("Commit: %v", err)
	}
	if probeExists(t, ctx, database, subject.ID) {
		t.Error("the identity row survived an authorised reap")
	}

	// Both steps are on the stream, so a consumer replaying from zero can reconstruct the whole
	// lifecycle rather than only its beginning.
	got := streamTypes(t, ctx, database, store, 3)
	want := []EventType{EventEpochBumped, EventResourceTombstoned, EventResourceReaped}
	if len(got) != len(want) {
		t.Fatalf("the stream is %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("the stream is %v, want %v", got, want)
		}
	}

	events := settledEvents(t, ctx, database.Writer, store, Start, 3)
	if events[2].Position != reaped.Position {
		t.Errorf("the reap event is at %s, want the returned %s", events[2].Position, reaped.Position)
	}
	if events[2].Reason != ReasonDependentsReaped {
		t.Errorf("the reap event's reason is %q, want %q", events[2].Reason, ReasonDependentsReaped)
	}

	// --- step 5: a second reap is a visible error, not a silent no-op ------------------------
	tx, err = database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()
	// The row is already gone, so the caller's second DELETE affects nothing -- and the refusal
	// is still `already-reaped`, which is the diagnosis rather than its symptom.
	_, err = store.Reap(ctx, tx, subject, []string{relayConfirmer}, deleteProbe(t, ctx, tx, subject.ID))
	if !errors.As(err, &refusal) || refusal.Verdict != ReapAlreadyReaped {
		t.Errorf("a second reap returned %v, want a %q refusal", err, ReapAlreadyReaped)
	}
}

// `resource.reaped` says "the hard delete happened". It must not be published when it did not.
//
// Reap does not perform the deletion -- the identity tables are in `public` and this service
// must not write there -- so the `DELETE` is the caller's statement. That left the event as an
// unverified claim: a caller that forgot the DELETE, or whose WHERE matched nothing (a typo'd
// id, a row another writer had already removed, a resource that never existed), still committed
// a `resource.reaped`. A consumer acting on it drops every dependent of a principal whose row is
// still live and still authenticating, and nothing afterwards can tell that happened.
//
// So the caller must report what its DELETE actually affected, and the gate refuses anything
// other than the one row the subject names.
func TestReapRefusesWhenTheDeleteAffectedNoRows(t *testing.T) {
	database, store, ctx := newTombstoneStore(t, "lc_reap_no_delete")
	subject := Subject{Kind: KindMachine, ID: "mach_undeleted"}
	insertProbe(t, ctx, database, subject.ID)

	announced := tombstoneAndConfirm(t, ctx, database, store, subject)
	_ = announced

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()

	// The caller's DELETE names an id that is not there -- the shape of every typo and every
	// already-removed row.
	result, err := tx.ExecContext(ctx, `DELETE FROM `+identityProbe+` WHERE id = $1`, subject.ID+"_typo")
	if err != nil {
		t.Fatalf("the caller's DELETE failed: %v", err)
	}
	deleted, err := DeletedRows(result)
	if err != nil {
		t.Fatalf("DeletedRows: %v", err)
	}

	_, reapErr := store.Reap(ctx, tx, subject, []string{relayConfirmer}, deleted)
	var refusal *ReapRefusal
	if !errors.As(reapErr, &refusal) {
		t.Fatalf("Reap authorised a deletion that affected no rows and returned %v; it published "+
			"`resource.reaped` for a resource that is still live", reapErr)
	}
	if refusal.Verdict != ReapDeletionUnproven {
		t.Errorf("verdict %q, want %q", refusal.Verdict, ReapDeletionUnproven)
	}
	if refusal.Retryable() {
		t.Error("a deletion that affected no rows will not start affecting rows on a retry")
	}
	// And the refusal is a gate, not a report: the transaction cannot commit.
	if err := tx.Commit(); err == nil {
		t.Error("the transaction committed after an unproven deletion")
	}
	if !probeExists(t, ctx, database, subject.ID) {
		t.Error("the identity row is gone")
	}
	if got := countEvents(t, ctx, database); got != 2 {
		t.Errorf("the outbox holds %d events, want 2: a reap that deleted nothing must not "+
			"publish `resource.reaped`", got)
	}
}

// The symmetric error: a DELETE that took out more than the subject.
//
// One resource, one row. A caller whose statement affected several has deleted something the
// announcement never named, and the reap event would describe only one of them.
func TestReapRefusesWhenTheDeleteAffectedSeveralRows(t *testing.T) {
	database, store, ctx := newTombstoneStore(t, "lc_reap_many_deleted")
	subject := Subject{Kind: KindMachine, ID: "mach_many"}
	insertProbe(t, ctx, database, subject.ID)
	insertProbe(t, ctx, database, "mach_bystander")

	tombstoneAndConfirm(t, ctx, database, store, subject)

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()

	result, err := tx.ExecContext(ctx, `DELETE FROM `+identityProbe)
	if err != nil {
		t.Fatalf("the caller's DELETE failed: %v", err)
	}
	deleted, err := DeletedRows(result)
	if err != nil {
		t.Fatalf("DeletedRows: %v", err)
	}
	_, reapErr := store.Reap(ctx, tx, subject, []string{relayConfirmer}, deleted)
	var refusal *ReapRefusal
	if !errors.As(reapErr, &refusal) || refusal.Verdict != ReapDeletionUnproven {
		t.Fatalf("Reap authorised a deletion of %d rows: %v", deleted.Rows(), reapErr)
	}
	if err := tx.Commit(); err == nil {
		t.Error("the transaction committed after deleting a bystander")
	}
	if !probeExists(t, ctx, database, "mach_bystander") {
		t.Error("the bystander row was deleted")
	}
}

// tombstoneAndConfirm runs the two steps before a reap and returns the announcement.
func tombstoneAndConfirm(t *testing.T, ctx context.Context, database *db.DB, store *Store, subject Subject) Position {
	t.Helper()
	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	tombstoned, err := store.Tombstone(ctx, tx, subject, ReasonDeleted, Detail{})
	if err != nil {
		t.Fatalf("Tombstone: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("Commit: %v", err)
	}

	tx, err = database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	if err := store.ConfirmDependents(ctx, tx, subject, tombstoned.Announced, relayConfirmer); err != nil {
		t.Fatalf("ConfirmDependents: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("Commit: %v", err)
	}
	return tombstoned.Announced
}

// Reaping something that was never tombstoned is the unsafe path, and it stays refused. This is
// what makes tombstone-then-reap the *only* deletion route through this package.
func TestReapWithoutATombstoneIsRefused(t *testing.T) {
	database, store, ctx := newTombstoneStore(t, "lc_reap_no_tombstone")
	subject := Subject{Kind: KindUser, ID: "usr_ghost"}
	insertProbe(t, ctx, database, subject.ID)

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	_, err = store.Reap(ctx, tx, subject, []string{relayConfirmer}, deleteProbe(t, ctx, tx, subject.ID))
	var refusal *ReapRefusal
	if !errors.As(err, &refusal) || refusal.Verdict != ReapNotTombstoned {
		t.Fatalf("Reap returned %v, want a %q refusal", err, ReapNotTombstoned)
	}
	if refusal.Retryable() {
		t.Error("a missing tombstone is not fixed by retrying")
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM `+identityProbe+` WHERE id = $1`, subject.ID); err == nil {
		t.Error("the transaction was not poisoned")
	}
	_ = tx.Rollback()
	if !probeExists(t, ctx, database, subject.ID) {
		t.Error("the identity row was deleted without ever being tombstoned")
	}
}

// An empty required set is refused rather than treated as satisfied. Asserted end to end
// because this is the fail-closed choice most likely to be "simplified" later: a caller with
// no consumers configured must not get a free hard delete.
func TestReapWithNoRequiredConfirmersIsRefused(t *testing.T) {
	database, store, ctx := newTombstoneStore(t, "lc_reap_no_required")
	subject := Subject{Kind: KindDevice, ID: "dev_lonely"}

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	if _, err := store.Tombstone(ctx, tx, subject, ReasonDeleted, Detail{}); err != nil {
		t.Fatalf("Tombstone: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("Commit: %v", err)
	}

	tx, err = database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()
	// A correct single-row deletion is reported, so the refusal below is about the empty
	// required set and nothing else.
	_, err = store.Reap(ctx, tx, subject, nil, Deletion{rows: 1})
	var refusal *ReapRefusal
	if !errors.As(err, &refusal) || refusal.Verdict != ReapNoConfirmersRequired {
		t.Fatalf("Reap returned %v, want a %q refusal", err, ReapNoConfirmersRequired)
	}
}

// Tombstoning twice must not emit a second announcement. It would invalidate -- through the
// announcement foreign key -- every confirmation already made against the first, putting a reap
// that was one confirmation away back to the start.
func TestTombstoningIsIdempotent(t *testing.T) {
	database, store, ctx := newTombstoneStore(t, "lc_tombstone_idempotent")
	subject := Subject{Kind: KindDevice, ID: "dev_twice"}

	first := func() Tombstoned {
		tx, err := database.Writer.BeginTx(ctx, nil)
		if err != nil {
			t.Fatalf("BeginTx: %v", err)
		}
		defer func() { _ = tx.Rollback() }()
		result, err := store.Tombstone(ctx, tx, subject, ReasonDeleted, Detail{})
		if err != nil {
			t.Fatalf("Tombstone: %v", err)
		}
		if err := tx.Commit(); err != nil {
			t.Fatalf("Commit: %v", err)
		}
		return result
	}

	one := first()
	two := first()
	if two.Announced != one.Announced {
		t.Errorf("the second tombstone announced %s, want the original %s", two.Announced, one.Announced)
	}
	if !two.Already {
		t.Error("the second tombstone did not report itself as pre-existing")
	}
	if got := countEvents(t, ctx, database); got != 2 {
		t.Errorf("the outbox holds %d events after tombstoning twice; want only the first bump "+
			"and announcement", got)
	}
	// The epoch must not have been bumped a second time either: a repeated delete request is
	// not a new authorization change.
	if epoch, err := store.CurrentEpoch(ctx, database.Writer, subject); err != nil {
		t.Fatalf("CurrentEpoch: %v", err)
	} else if epoch != 1 {
		t.Errorf("the epoch is %d after tombstoning twice, want 1", epoch)
	}
}

// A confirmation that names an announcement other than the one on record must fail, and it must
// fail in the database rather than in Go: a consumer that acted on a superseded tombstone has
// done work that says nothing about the current one.
func TestAConfirmationForTheWrongAnnouncementIsRefused(t *testing.T) {
	database, store, ctx := newTombstoneStore(t, "lc_confirm_wrong")
	subject := Subject{Kind: KindUser, ID: "usr_confirm"}

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	tombstoned, err := store.Tombstone(ctx, tx, subject, ReasonDeleted, Detail{})
	if err != nil {
		t.Fatalf("Tombstone: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("Commit: %v", err)
	}

	wrong := tombstoned.Announced
	wrong.Seq--

	tx, err = database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()
	if err := store.ConfirmDependents(ctx, tx, subject, wrong, relayConfirmer); err == nil {
		t.Fatal("a confirmation naming a superseded announcement was accepted")
	}
}

// Confirming twice is normal, not an error: delivery is at-least-once, so a consumer that
// crashes between reaping its dependents and storing its cursor legitimately arrives here again.
func TestConfirmingTwiceIsIdempotent(t *testing.T) {
	database, store, ctx := newTombstoneStore(t, "lc_confirm_twice")
	subject := Subject{Kind: KindUser, ID: "usr_retry"}

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	tombstoned, err := store.Tombstone(ctx, tx, subject, ReasonDeleted, Detail{})
	if err != nil {
		t.Fatalf("Tombstone: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("Commit: %v", err)
	}

	for attempt := range 2 {
		tx, err := database.Writer.BeginTx(ctx, nil)
		if err != nil {
			t.Fatalf("BeginTx: %v", err)
		}
		if err := store.ConfirmDependents(ctx, tx, subject, tombstoned.Announced, relayConfirmer); err != nil {
			t.Fatalf("confirmation %d: %v", attempt, err)
		}
		if err := tx.Commit(); err != nil {
			t.Fatalf("Commit: %v", err)
		}
	}

	state, confirmations, err := store.TombstoneOf(ctx, database.Writer, subject)
	if err != nil {
		t.Fatalf("TombstoneOf: %v", err)
	}
	if !state.Exists || state.Reaped {
		t.Errorf("tombstone state is %+v, want an unreaped tombstone", state)
	}
	if state.Announced != tombstoned.Announced {
		t.Errorf("TombstoneOf reports announcement %s, want %s", state.Announced, tombstoned.Announced)
	}
	if len(confirmations) != 1 {
		t.Errorf("%d confirmations recorded, want 1", len(confirmations))
	}
}

// A resource that has been reaped cannot be tombstoned again. Its id is gone, so a second
// tombstone would announce the deletion of something that no longer exists and could never be
// confirmed against anything real.
func TestAReapedResourceCannotBeTombstonedAgain(t *testing.T) {
	database, store, ctx := newTombstoneStore(t, "lc_retombstone")
	subject := Subject{Kind: KindDevice, ID: "dev_gone"}
	insertProbe(t, ctx, database, subject.ID)

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	tombstoned, err := store.Tombstone(ctx, tx, subject, ReasonDeleted, Detail{})
	if err != nil {
		t.Fatalf("Tombstone: %v", err)
	}
	if err := store.ConfirmDependents(ctx, tx, subject, tombstoned.Announced, relayConfirmer); err != nil {
		t.Fatalf("ConfirmDependents: %v", err)
	}
	if _, err := store.Reap(ctx, tx, subject, []string{relayConfirmer},
		deleteProbe(t, ctx, tx, subject.ID)); err != nil {
		t.Fatalf("Reap: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("Commit: %v", err)
	}

	tx, err = database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := store.Tombstone(ctx, tx, subject, ReasonDeleted, Detail{}); err == nil {
		t.Error("a reaped resource was tombstoned again")
	}
}

// The whole tombstone-and-reap sequence in one transaction, rolled back, must leave nothing:
// no event, no registry row, no confirmation, no epoch. Atomicity applies to the tombstone
// path too, not only to a bare Append.
func TestARolledBackTombstoneLeavesNoTrace(t *testing.T) {
	database, store, ctx := newTombstoneStore(t, "lc_tombstone_rollback")
	subject := Subject{Kind: KindMachine, ID: "mach_rollback"}

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	tombstoned, err := store.Tombstone(ctx, tx, subject, ReasonDeleted, Detail{})
	if err != nil {
		t.Fatalf("Tombstone: %v", err)
	}
	if err := store.ConfirmDependents(ctx, tx, subject, tombstoned.Announced, relayConfirmer); err != nil {
		t.Fatalf("ConfirmDependents: %v", err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatalf("Rollback: %v", err)
	}

	if got := countEvents(t, ctx, database); got != 0 {
		t.Errorf("%d events after a rolled-back tombstone, want 0", got)
	}
	state, confirmations, err := store.TombstoneOf(ctx, database.Writer, subject)
	if err != nil {
		t.Fatalf("TombstoneOf: %v", err)
	}
	if state.Exists {
		t.Error("the tombstone survived a rollback")
	}
	if len(confirmations) != 0 {
		t.Errorf("%d confirmations survived a rollback", len(confirmations))
	}
	if epoch, err := store.CurrentEpoch(ctx, database.Writer, subject); err != nil {
		t.Fatalf("CurrentEpoch: %v", err)
	} else if epoch != 0 {
		t.Errorf("the epoch is %d after a rollback, want 0", epoch)
	}
}

// A workspace project is not a principal, so tombstoning one announces the deletion without
// bumping any epoch. It still needs the tombstone: `Session.projectId` is `ON DELETE SET NULL`,
// so a hard delete would silently null a column on a relay-owned table (constraint inventory
// §3.1).
func TestTombstoningANonPrincipalAnnouncesWithoutAnEpochBump(t *testing.T) {
	database, store, ctx := newTombstoneStore(t, "lc_tombstone_project")
	subject := Subject{Kind: KindWorkspaceProject, ID: "proj_1"}

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	result, err := store.Tombstone(ctx, tx, subject, ReasonDeleted, Detail{})
	if err != nil {
		t.Fatalf("Tombstone: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("Commit: %v", err)
	}
	if result.EpochBumped.Epoch != 0 {
		t.Errorf("a workspace project got epoch %d; nothing authenticates as one",
			result.EpochBumped.Epoch)
	}
	if got := countEvents(t, ctx, database); got != 1 {
		t.Fatalf("the outbox holds %d events, want only the announcement", got)
	}
	if got := streamTypes(t, ctx, database, store, 1); got[0] != EventResourceTombstoned {
		t.Errorf("the stream is %v, want [%s]", got, EventResourceTombstoned)
	}
}

// --- the limits of the gate, measured rather than asserted --------------------------------

// The poisoning is defeated by a savepoint, and this measures it rather than leaving the claim
// in a comment.
//
// A Postgres error aborts only the current transaction level, so a caller that takes a savepoint
// before the refused Reap can roll back to it, clear the error, and commit the DELETE. That is a
// real limit of the mechanism -- the writer-generation fence carried the same one -- and a test that
// demonstrates it is what keeps the doc comment from over-promising. If a future change makes
// the gate survive a savepoint, this test goes red and the comment should be corrected upward.
func TestASavepointDefeatsThePoisoning(t *testing.T) {
	database, store, ctx := newTombstoneStore(t, "lc_savepoint")
	subject := Subject{Kind: KindUser, ID: "usr_savepoint"}
	insertProbe(t, ctx, database, subject.ID)

	// A single connection, because a savepoint is session state and the pool must not hand the
	// statements below to different connections.
	conn, err := database.Writer.Conn(ctx)
	if err != nil {
		t.Fatalf("Conn: %v", err)
	}
	defer func() { _ = conn.Close() }()

	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `SAVEPOINT before_gate`); err != nil {
		t.Fatalf("SAVEPOINT: %v", err)
	}
	// Never tombstoned, so the gate refuses and poisons. The reported deletion is a correct
	// one, so it is the missing tombstone that refuses this and not the count.
	if _, err := store.Reap(ctx, tx, subject, []string{relayConfirmer}, Deletion{rows: 1}); err == nil {
		t.Fatal("Reap did not refuse")
	}
	if _, err := tx.ExecContext(ctx, `ROLLBACK TO SAVEPOINT before_gate`); err != nil {
		t.Fatalf("ROLLBACK TO SAVEPOINT: %v", err)
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM `+identityProbe+` WHERE id = $1`, subject.ID); err != nil {
		t.Fatalf("the DELETE after the savepoint rollback failed: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("Commit: %v", err)
	}

	if probeExists(t, ctx, database, subject.ID) {
		t.Fatal("the savepoint did NOT defeat the poisoning. That is stronger than Reap's doc " +
			"comment claims -- if this is now genuinely true, update the comment; do not just " +
			"delete this test.")
	}
	t.Log("confirmed: SAVEPOINT + ROLLBACK TO SAVEPOINT clears the poisoning and the DELETE " +
		"commits. Callers must not take a savepoint around Reap; see its doc comment.")
}

// A `resource.reaped` event must name the announcement it completes, because stream position
// cannot: a reaping transaction that acquired its transaction id early can be delivered before
// the tombstone it completes. See the package doc.
func TestTheReapEventNamesTheAnnouncementItCompletes(t *testing.T) {
	database, store, ctx := newTombstoneStore(t, "lc_reap_link")
	subject := Subject{Kind: KindDevice, ID: "dev_link"}
	insertProbe(t, ctx, database, subject.ID)

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	tombstoned, err := store.Tombstone(ctx, tx, subject, ReasonDeleted, Detail{})
	if err != nil {
		t.Fatalf("Tombstone: %v", err)
	}
	if err := store.ConfirmDependents(ctx, tx, subject, tombstoned.Announced, relayConfirmer); err != nil {
		t.Fatalf("ConfirmDependents: %v", err)
	}
	if _, err := store.Reap(ctx, tx, subject, []string{relayConfirmer},
		deleteProbe(t, ctx, tx, subject.ID)); err != nil {
		t.Fatalf("Reap: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("Commit: %v", err)
	}

	events := settledEvents(t, ctx, database.Writer, store, Start, 3)
	var reaped *Event
	for i := range events {
		if events[i].Type == EventResourceReaped {
			reaped = &events[i]
		}
	}
	if reaped == nil {
		t.Fatalf("no %s event on the stream", EventResourceReaped)
	}
	if reaped.Detail.AnnouncedSeq != SeqRef(tombstoned.Announced.Seq) {
		t.Errorf("the reap event names announcement %d, want %d; without it a consumer meeting "+
			"the reap first cannot tell an inversion from a missed event",
			reaped.Detail.AnnouncedSeq, tombstoned.Announced.Seq)
	}
	// The other events must not carry the link, or it stops meaning "this completes that".
	for _, event := range events {
		if event.Type != EventResourceReaped && event.Detail.AnnouncedSeq != 0 {
			t.Errorf("%s carries AnnouncedSeq %d, want 0", event.Type, event.Detail.AnnouncedSeq)
		}
	}
}

// The tombstone operations refuse a nil transaction for the same reason the outbox write path
// does: authorising or announcing a deletion outside the transaction that performs it is not a
// gate, it is a suggestion. The outbox counterpart lives in store_test.go.
func TestTheTombstonePathRequiresTheCallersTransaction(t *testing.T) {
	_, store, ctx := newStore(t, "lc_tombstone_needs_tx")

	if _, err := store.Tombstone(ctx, nil, subjectDevice("d"), ReasonDeleted, Detail{}); err == nil {
		t.Error("Tombstone accepted a nil transaction")
	}
	if _, err := store.Reap(ctx, nil, subjectDevice("d"), []string{relayConfirmer}, Deletion{rows: 1}); err == nil {
		t.Error("Reap accepted a nil transaction")
	}
	if err := store.ConfirmDependents(ctx, nil, subjectDevice("d"), Start, relayConfirmer); err == nil {
		t.Error("ConfirmDependents accepted a nil transaction")
	}
}

// Every way out of Reap must leave the transaction uncommittable, not only the refusals.
//
// By the time Reap is called the caller's DELETE has already run, so an error return that leaves
// the transaction healthy is a hard delete that can commit with no `resource.reaped` on the
// stream -- a consumer would never learn the row is gone. A cancelled context is the reachable
// version: `database/sql` refuses a query on a done context before it touches the connection, so
// nothing server-side aborts the transaction on that path.
func TestAReapThatFailsToReadStillAbortsTheTransaction(t *testing.T) {
	database, store, ctx := newTombstoneStore(t, "lc_reap_read_failed")
	subject := Subject{Kind: KindMachine, ID: "mach_unreadable"}
	insertProbe(t, ctx, database, subject.ID)
	tombstoneAndConfirm(t, ctx, database, store, subject)

	tx, err := database.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()

	deleted := deleteProbe(t, ctx, tx, subject.ID)
	if deleted.Rows() != 1 {
		t.Fatalf("the caller's DELETE affected %d rows, want 1", deleted.Rows())
	}

	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := store.Reap(cancelled, tx, subject, []string{relayConfirmer}, deleted); err == nil {
		t.Fatal("Reap succeeded on a cancelled context")
	}
	if err := tx.Commit(); err == nil {
		t.Error("the hard delete committed after a Reap that could not read the tombstone at all")
	}
	if !probeExists(t, ctx, database, subject.ID) {
		t.Error("the identity row is gone, with no reap event to say so")
	}
	if got := countEvents(t, ctx, database); got != 2 {
		t.Errorf("the outbox holds %d events, want 2", got)
	}
}
