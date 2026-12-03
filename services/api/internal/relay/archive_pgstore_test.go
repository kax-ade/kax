package relay

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

// The archive store against a real Postgres.
//
// # What only a real server can answer
//
// archive_routes_test.go proves the verdicts against an in-memory store whose "transaction" is a
// mutex. A mutex is trivially atomic and says nothing about what Postgres does, so the two
// properties that are *about* the database live here:
//
//  1. **RegisterArchiveChunk's epoch comparison is in the same transaction as the write**, so a
//     rotation cannot land between them and stamp a chunk with an epoch whose wraps hold a
//     different key.
//  2. **IncrementArchiveKeyID is idempotent per operation id under concurrency**, which is the
//     property a retried rotation rests on and which READ COMMITTED does not give.
//
// Skipped, not failed, with no DATABASE_URL, and every database these create is a throwaway named
// `cadre_api_test_*`. See internal/dbtest.

// newArchiveStore builds a throwaway database with one workspace, one user, one machine and one
// session, and returns the archive store over it.
func newArchiveStore(t *testing.T, name string) (*PostgresArchiveStore, string, context.Context) {
	t.Helper()
	dsn := dbtest.FreshDatabase(t, name)
	dbtest.CreateIdentityTables(t, dsn)
	dbtest.CreateRecoveryTables(t, dsn)
	dbtest.CreateRelayTables(t, dsn)
	dbtest.CreateArchiveTables(t, dsn)

	dbtest.SeedUser(t, dsn, "u-owner", "Owner", "")
	dbtest.SetUserRecoveryKey(t, dsn, "u-owner", "owner-pk", "owner-wrap")
	dbtest.SeedWorkspace(t, dsn, "ws-1", "Core")
	dbtest.EnableWorkspaceArchive(t, dsn, "ws-1", "org-pk")
	dbtest.SeedMachine(t, dsn, "m-1", "pk-m-1", "dev-box", "u-owner", "ws-1")
	dbtest.SeedSession(t, dsn, "s-1", "m-1", "")

	ctx := relayTestContext(t)
	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: "api"})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	return NewPostgresArchiveStore(database), dsn, ctx
}

func seedArchive(t *testing.T, store *PostgresArchiveStore, ctx context.Context) SessionArchive {
	t.Helper()
	row, err := store.CreateSessionArchive(ctx, CreateArchiveInput{
		SessionID: "s-1", WorkspaceID: "ws-1", OwnerUserID: "u-owner",
		MachineID: pointer("m-1"), Vendor: VendorClaude,
	})
	if err != nil {
		t.Fatalf("CreateSessionArchive: %v", err)
	}
	return row
}

func TestTheArchiveStoreReadsTheSettingsCadreAPIOwns(t *testing.T) {
	store, dsn, ctx := newArchiveStore(t, "archive_settings")

	settings, err := store.FindWorkspaceArchiveSettings(ctx, "ws-1")
	if err != nil {
		t.Fatalf("FindWorkspaceArchiveSettings: %v", err)
	}
	if !settings.ArchiveEnabled {
		t.Errorf("archiveEnabled read back false")
	}
	if settings.OrgRecoveryPublicKey == nil || *settings.OrgRecoveryPublicKey != "org-pk" {
		t.Errorf("orgRecoveryPublicKey = %v", settings.OrgRecoveryPublicKey)
	}
	// A workspace that is not there and one with archiving off are different answers here; the
	// route folds them together, the store does not.
	if _, err := store.FindWorkspaceArchiveSettings(ctx, "ws-missing"); !errors.Is(err, ErrNotFound) {
		t.Errorf("a missing workspace answered %v", err)
	}

	if key, err := store.FindUserRecoveryPublicKey(ctx, "u-owner"); err != nil || key != "owner-pk" {
		t.Errorf("FindUserRecoveryPublicKey = %q, %v", key, err)
	}
	// Half a recovery setup is no recovery setup: an archive sealed to a public key whose code wrap
	// is missing can never be reconstructed.
	dbtest.SeedUser(t, dsn, "u-halfway", "Halfway", "")
	dbtest.SetUserRecoveryKey(t, dsn, "u-halfway", "pk", "")
	if _, err := store.FindUserRecoveryPublicKey(ctx, "u-halfway"); !errors.Is(err, ErrNotFound) {
		t.Errorf("a user with no code wrap answered %v", err)
	}
}

// Creating an archive twice for one session hands back the first one.
//
// A daemon whose response was lost retries, and must be told about the archive it already created
// rather than 409'd into giving up -- so the *existing* row comes back unchanged, including a
// machineId this call named differently.
func TestCreatingAnArchiveTwiceIsIdempotent(t *testing.T) {
	store, _, ctx := newArchiveStore(t, "archive_create")
	first := seedArchive(t, store, ctx)

	second, err := store.CreateSessionArchive(ctx, CreateArchiveInput{
		SessionID: "s-1", WorkspaceID: "ws-1", OwnerUserID: "u-owner",
		MachineID: pointer("m-other"), Vendor: VendorCodex,
	})
	if err != nil {
		t.Fatalf("the second create: %v", err)
	}
	if second.ID != first.ID {
		t.Fatalf("a second create minted a new archive %q (first %q)", second.ID, first.ID)
	}
	if second.Vendor != VendorClaude || second.MachineID == nil || *second.MachineID != "m-1" {
		t.Errorf("the second create rewrote the row: %+v", second)
	}
	// The id and updatedAt are minted by this store, not by a column default, so a row that
	// round-trips at all proves both were written.
	if first.ID == "" || first.CreatedAt == 0 || first.UpdatedAt == 0 {
		t.Errorf("the row carries id=%q createdAt=%d updatedAt=%d", first.ID, first.CreatedAt, first.UpdatedAt)
	}
}

// The premise createArchive's workspace guard exists for, stated against a real server.
//
// `sessionId` is unique across the whole table, not per workspace, so a create that conflicts is
// answered with **whatever workspace's row won that id**. This is not a defect of the store -- it is
// what makes the retry above idempotent -- but it is why the route must compare the workspace it
// authorized against before it serializes the row. Pinned here so a reader can see the premise is
// real, and so a future scoping of this SQL is a deliberate change rather than an accident.
func TestAConflictingCreateIsAnsweredWithTheRowThatWonTheSessionID(t *testing.T) {
	store, dsn, ctx := newArchiveStore(t, "archive_create_cross_ws")
	first := seedArchive(t, store, ctx)

	dbtest.SeedWorkspace(t, dsn, "ws-2", "Other")
	dbtest.EnableWorkspaceArchive(t, dsn, "ws-2", "other-org-pk")
	second, err := store.CreateSessionArchive(ctx, CreateArchiveInput{
		SessionID: "s-1", WorkspaceID: "ws-2", OwnerUserID: "u-owner", Vendor: VendorCodex,
	})
	if err != nil {
		t.Fatalf("a create naming another workspace: %v", err)
	}
	if second.WorkspaceID != "ws-1" || second.ID != first.ID {
		t.Fatalf("the conflict answered %+v, want ws-1's row -- the route guard's premise", second)
	}
	// `DO NOTHING` means the write itself was always safe, and stays so.
	if second.Vendor != VendorClaude {
		t.Errorf("the foreign create rewrote the row: %+v", second)
	}
}

func TestCreatingAnArchiveWaitsForAWorkspaceMove(t *testing.T) {
	store, dsn, ctx := newArchiveStore(t, "archive_create_machine_move")
	dbtest.SeedWorkspace(t, dsn, "ws-2", "Destination")

	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	move, err := conn.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = move.Rollback() })
	var movePID int
	if err := move.QueryRowContext(ctx, `SELECT pg_backend_pid()`).Scan(&movePID); err != nil {
		t.Fatal(err)
	}
	if _, err := move.ExecContext(ctx,
		`UPDATE public."Machine" SET "workspaceId" = 'ws-2' WHERE "id" = 'm-1'`); err != nil {
		t.Fatal(err)
	}

	createCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	created := make(chan error, 1)
	done := make(chan struct{})
	t.Cleanup(func() {
		cancel()
		_ = move.Rollback()
		<-done
	})
	go func() {
		defer close(done)
		_, err := store.CreateSessionArchive(createCtx, CreateArchiveInput{
			SessionID: "s-1", WorkspaceID: "ws-1", OwnerUserID: "u-owner",
			MachineID: pointer("m-1"), Vendor: VendorClaude,
		})
		created <- err
	}()

	// The archive insert must wait for the move and then check the resulting workspace.
	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()
	for {
		var waiting bool
		if err := conn.QueryRowContext(createCtx,
			`SELECT EXISTS (
			    SELECT 1 FROM pg_stat_activity
			    WHERE datname = current_database() AND wait_event_type = 'Lock'
			      AND $1 = ANY(pg_blocking_pids(pid))
			      AND query LIKE '%INSERT INTO public."SessionArchive"%'
			)`, movePID).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			break
		}
		select {
		case err := <-created:
			t.Fatalf("archive creation completed before the machine move committed: %v", err)
		case <-ticker.C:
		case <-createCtx.Done():
			t.Fatal(createCtx.Err())
		}
	}
	if err := move.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := <-created; !errors.Is(err, ErrNotFound) {
		t.Fatalf("creation with the previous workspace: got %v, want not found", err)
	}
	if _, err := store.FindSessionArchive(ctx, "s-1"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("archive was written during the move: %v", err)
	}
}

// The chunk slot's rules: a stale epoch is refused **and writes nothing**, an abandoned slot is
// re-stamped, and a confirmed one is immutable.
func TestTheChunkSlotComparesTheEpochBeforeItWrites(t *testing.T) {
	store, _, ctx := newArchiveStore(t, "archive_chunk_slot")
	archive := seedArchive(t, store, ctx)

	// A stale expectedKeyId is refused, and no row is left behind. That is what makes the check and
	// the write one unit: an implementation that wrote first and compared afterwards would leave a
	// chunk here.
	if _, err := store.RegisterArchiveChunk(ctx, RegisterChunkInput{
		ArchiveID: archive.ID, Index: 0, KeyID: 0,
		ObjectKey: "ws/ws-1/sess/s-1/0-e1-0.bin", ExpectedKeyID: pointer(7),
	}); !errors.Is(err, ErrArchiveKeyEpochChanged) {
		t.Fatalf("a stale epoch answered %v", err)
	}
	chunks, err := store.ListArchiveChunks(ctx, archive.ID)
	if err != nil {
		t.Fatalf("ListArchiveChunks: %v", err)
	}
	if len(chunks) != 0 {
		t.Fatalf("a refused registration left %d chunks behind", len(chunks))
	}

	// A first claim at the holder's epoch.
	first, err := store.RegisterArchiveChunk(ctx, RegisterChunkInput{
		ArchiveID: archive.ID, Index: 0, KeyID: 0,
		ObjectKey: "ws/ws-1/sess/s-1/0-e1-0.bin", ExpectedKeyID: pointer(0),
	})
	if err != nil {
		t.Fatalf("the first registration: %v", err)
	}
	if first.ObjectKey != "ws/ws-1/sess/s-1/0-e1-0.bin" || first.Confirmed {
		t.Fatalf("the first registration produced %+v", first)
	}

	// An abandoned slot is re-stamped with the new writer's address. Returning it unchanged would
	// hand back the predecessor's object key while this caller uploads ciphertext sealed under the
	// current key.
	second, err := store.RegisterArchiveChunk(ctx, RegisterChunkInput{
		ArchiveID: archive.ID, Index: 0, KeyID: 0, ObjectKey: "ws/ws-1/sess/s-1/0-e2-0.bin",
	})
	if err != nil {
		t.Fatalf("re-registering an abandoned slot: %v", err)
	}
	if second.ObjectKey != "ws/ws-1/sess/s-1/0-e2-0.bin" {
		t.Fatalf("an abandoned slot kept %q", second.ObjectKey)
	}

	// Once confirmed the slot is immutable: its ciphertext is already sealed under the epoch it
	// carries, so a re-registration gets the row back untouched and the route answers 409.
	confirmed, err := store.ConfirmArchiveChunk(ctx, ConfirmChunkInput{
		ArchiveID: archive.ID, Index: 0, Nonce: "nonce", Size: 42,
	})
	if err != nil || !confirmed.Confirmed {
		t.Fatalf("ConfirmArchiveChunk: %+v, %v", confirmed, err)
	}
	sealed, err := store.RegisterArchiveChunk(ctx, RegisterChunkInput{
		ArchiveID: archive.ID, Index: 0, KeyID: 9, ObjectKey: "ws/ws-1/sess/s-1/9-e3-0.bin",
	})
	if err != nil {
		t.Fatalf("re-registering a confirmed slot: %v", err)
	}
	if !sealed.Confirmed || sealed.ObjectKey != "ws/ws-1/sess/s-1/0-e2-0.bin" || sealed.KeyID != 0 {
		t.Fatalf("a confirmed slot was rewritten: %+v", sealed)
	}

	// The confirmation moved the archive's counters exactly once. A repeated confirmation must not
	// inflate them.
	if _, err := store.ConfirmArchiveChunk(ctx, ConfirmChunkInput{
		ArchiveID: archive.ID, Index: 0, Nonce: "nonce", Size: 42,
	}); err != nil {
		t.Fatalf("the repeated confirmation: %v", err)
	}
	reread, err := store.FindSessionArchive(ctx, "s-1")
	if err != nil {
		t.Fatalf("FindSessionArchive: %v", err)
	}
	if reread.ChunkCount != 1 || reread.TotalBytes != 42 {
		t.Fatalf("counters after two confirmations: chunkCount=%d totalBytes=%d",
			reread.ChunkCount, reread.TotalBytes)
	}
}

// The object key is read back **verbatim**, whatever shape it was written in.
//
// This is what makes an already-uploaded chunk survive a key-shape change: reads never recompute an
// address, so a chunk stored under the pre-F1 shape is still fetched from where it actually is.
func TestTheStoredObjectKeySurvivesAKeyShapeChange(t *testing.T) {
	store, _, ctx := newArchiveStore(t, "archive_object_key")
	archive := seedArchive(t, store, ctx)

	legacy := chunkObjectKey(ChunkObjectKeyInput{WorkspaceID: "ws-1", SessionID: "s-1", KeyID: 0, Index: 0})
	fenced := chunkObjectKey(ChunkObjectKeyInput{
		WorkspaceID: "ws-1", SessionID: "s-1", KeyID: 0, Index: 1, FenceEpoch: pointer(4),
	})
	for index, key := range map[int]string{0: legacy, 1: fenced} {
		if _, err := store.RegisterArchiveChunk(ctx, RegisterChunkInput{
			ArchiveID: archive.ID, Index: index, KeyID: 0, ObjectKey: key,
		}); err != nil {
			t.Fatalf("registering chunk %d: %v", index, err)
		}
		if _, err := store.ConfirmArchiveChunk(ctx, ConfirmChunkInput{
			ArchiveID: archive.ID, Index: index, Nonce: "n", Size: 1,
		}); err != nil {
			t.Fatalf("confirming chunk %d: %v", index, err)
		}
	}

	chunks, err := store.ListArchiveChunks(ctx, archive.ID)
	if err != nil {
		t.Fatalf("ListArchiveChunks: %v", err)
	}
	if len(chunks) != 2 || chunks[0].ObjectKey != legacy || chunks[1].ObjectKey != fenced {
		t.Fatalf("the stored keys came back as %+v", chunks)
	}
}

// A rotation **adds** a key wrap rather than replacing one.
//
// Collapsing this -- keying the upsert without `keyId` -- silently revokes the ability to read every
// chunk written before the rotation, with nothing anywhere to say so.
func TestARotationAddsAKeyWrapRatherThanReplacingOne(t *testing.T) {
	store, _, ctx := newArchiveStore(t, "archive_key_wraps")
	archive := seedArchive(t, store, ctx)

	for epoch, boxed := range map[int]string{0: "boxed-at-0", 1: "boxed-at-1"} {
		if err := store.UpsertArchiveKeyWrap(ctx, UpsertKeyWrapInput{
			ArchiveID: archive.ID, KeyID: epoch, Recipient: WrapOwner,
			Boxed: boxed, Nonce: "n", SenderPublicKey: "p",
		}); err != nil {
			t.Fatalf("depositing the wrap at epoch %d: %v", epoch, err)
		}
	}
	for epoch, want := range map[int]string{0: "boxed-at-0", 1: "boxed-at-1"} {
		wrap, err := store.FindArchiveKeyWrap(ctx, archive.ID, WrapOwner, epoch)
		if err != nil || wrap.Boxed != want {
			t.Fatalf("the wrap at epoch %d = %+v, %v", epoch, wrap, err)
		}
	}
	// The same epoch and recipient *is* one row, and a re-wrap replaces it -- that is what a device
	// re-wrapping after a recovery change needs.
	if err := store.UpsertArchiveKeyWrap(ctx, UpsertKeyWrapInput{
		ArchiveID: archive.ID, KeyID: 0, Recipient: WrapOwner,
		Boxed: "rewrapped", Nonce: "n2", SenderPublicKey: "p2",
	}); err != nil {
		t.Fatalf("re-wrapping: %v", err)
	}
	if wrap, err := store.FindArchiveKeyWrap(ctx, archive.ID, WrapOwner, 0); err != nil || wrap.Boxed != "rewrapped" {
		t.Fatalf("the re-wrapped epoch 0 = %+v, %v", wrap, err)
	}
	// And the org wrap at the same epoch is a *different* row: break-glass and the owner's own key
	// are not alternatives.
	if err := store.UpsertArchiveKeyWrap(ctx, UpsertKeyWrapInput{
		ArchiveID: archive.ID, KeyID: 0, Recipient: WrapOrg,
		Boxed: "org-boxed", Nonce: "n", SenderPublicKey: "p",
	}); err != nil {
		t.Fatalf("depositing an org wrap: %v", err)
	}
	if wrap, err := store.FindArchiveKeyWrap(ctx, archive.ID, WrapOwner, 0); err != nil || wrap.Boxed != "rewrapped" {
		t.Fatalf("the org wrap overwrote the owner's: %+v, %v", wrap, err)
	}
}

// The key grants a reader unwraps with come back epoch-ascending, one per epoch.
func TestKeyGrantsComeBackPerEpoch(t *testing.T) {
	store, dsn, ctx := newArchiveStore(t, "archive_key_grants")
	dbtest.SeedUser(t, dsn, "u-grantee", "Grantee", "")
	dbtest.SeedKeyGrant(t, dsn, "m-1", "session", "s-1", "u-grantee", 1, "boxed-1", "n", "p")
	dbtest.SeedKeyGrant(t, dsn, "m-1", "session", "s-1", "u-grantee", 0, "boxed-0", "n", "p")
	dbtest.SeedKeyGrant(t, dsn, "m-1", "machine", "", "u-grantee", 0, "boxed-machine", "n", "p")

	grants, err := store.ListKeyGrants(ctx, "m-1", "u-grantee")
	if err != nil {
		t.Fatalf("ListKeyGrants: %v", err)
	}
	if len(grants) != 3 {
		t.Fatalf("ListKeyGrants returned %d grants", len(grants))
	}
	// A machine-scoped grant's `sessionId` is `""` in the column and absent in the struct, which is
	// what keeps `Session()` round-tripping to the value the row holds.
	for _, grant := range grants {
		if grant.Scope == "machine" && grant.SessionID != nil {
			t.Errorf("a machine-scoped grant carries sessionId %q", *grant.SessionID)
		}
	}

	// Only the epochs the chunks span, in order -- which is what lets a reader who held the key
	// across a rotation open the whole transcript.
	unwraps := grantUnwrapsFor(grants, "s-1", []int{0, 1})
	if len(unwraps) != 2 || unwraps[0].Boxed != "boxed-0" || unwraps[1].Boxed != "boxed-1" {
		t.Fatalf("grantUnwrapsFor returned %+v", unwraps)
	}
}

// A retried rotation does not burn an epoch, **including when the retries race**.
//
// # What was measured, rather than what was assumed
//
// The obvious claim -- "this is what SERIALIZABLE buys" -- was checked and is **false**. Dropping
// IncrementArchiveKeyID's isolation to the default leaves this test green, because Postgres
// re-evaluates an UPDATE's WHERE against the row version a concurrent write left behind: the losing
// retries re-check `lastRotationId`, find their own operation id, and update nothing.
//
// So what this test pins is the **conditional predicate**, which is the mechanism. Delete the
// `("lastRotationId" IS NULL OR "lastRotationId" <> $2)` arm and it goes red on the final epoch.
// The isolation covers a narrower thing the store's comment names and this test does not reach:
// the UPDATE and the read-back are two statements.
//
// A serialization failure is **not** an accepted outcome, and used to be. Nothing above the store
// retries -- `rotateKey` answers 500 -- so the store does, and every racer here has to settle. See
// TestConcurrentRotationsAreRetriedRatherThanRefused for the case that pins the retry itself; this
// one keeps the retry from being an excuse for two winners.
func TestARetriedRotationDoesNotBurnAnEpoch(t *testing.T) {
	store, dsn, ctx := newArchiveStore(t, "archive_rotation")
	archive := seedArchive(t, store, ctx)

	// Sequentially first, which is the ordinary retry: same id, same answer.
	first, err := store.IncrementArchiveKeyID(ctx, archive.ID, pointer("op-1"))
	if err != nil || first != 1 {
		t.Fatalf("the first rotation = %d, %v", first, err)
	}
	again, err := store.IncrementArchiveKeyID(ctx, archive.ID, pointer("op-1"))
	if err != nil || again != 1 {
		t.Fatalf("a retry of op-1 = %d, %v (want the epoch the first attempt created)", again, err)
	}
	// A *different* operation is a real rotation.
	next, err := store.IncrementArchiveKeyID(ctx, archive.ID, pointer("op-2"))
	if err != nil || next != 2 {
		t.Fatalf("a second rotation = %d, %v", next, err)
	}

	// Now the race: eight retries of one operation id at once, four times over, and every round
	// gated so the eight are all *at* the UPDATE before any of them is let past it.
	//
	// Starting eight goroutines together is not the same as eight overlapping transactions.
	// `database/sql` opens connections on demand, so an ungated burst against a freshly opened pool
	// reaches the server one at a time: the first commits, the rest find their own operation id
	// already applied and take no lock at all, and the test proves nothing while looking like it
	// proves everything. That is how the missing retry (#98) survived this file. See
	// lockArchiveRow.
	const racers = 8
	const rounds = 4
	epoch := 2
	for round := 0; round < rounds; round++ {
		operationID := fmt.Sprintf("op-race-%d", round)
		epoch++
		gate := lockArchiveRow(t, dsn, archive.ID)

		var done sync.WaitGroup
		results := make([]int, racers)
		failures := make([]error, racers)
		for i := 0; i < racers; i++ {
			done.Add(1)
			go func(index int) {
				defer done.Done()
				results[index], failures[index] = store.IncrementArchiveKeyID(ctx, archive.ID, &operationID)
			}(i)
		}
		gate.releaseOnce(t, racers)
		done.Wait()

		current, err := store.FindSessionArchive(ctx, "s-1")
		if err != nil {
			t.Fatalf("FindSessionArchive: %v", err)
		}
		if current.CurrentKeyID != epoch {
			t.Fatalf("round %d: %d concurrent retries of %s left the archive at epoch %d, want %d. "+
				"One rotation must advance the epoch once however many times it is retried.",
				round, racers, operationID, current.CurrentKeyID, epoch)
		}
		for i := 0; i < racers; i++ {
			if failures[i] != nil {
				t.Errorf("round %d: racer %d was refused rather than retried: %v", round, i, failures[i])
				continue
			}
			if results[i] != epoch {
				t.Errorf("round %d: a settled retry was told epoch %d, want %d", round, results[i], epoch)
			}
		}
	}
}

// Rotations that genuinely race are retried into a settlement rather than handed a serialization
// failure.
//
// # The defect
//
// `SERIALIZABLE` on Postgres does not queue conflicting transactions, it aborts one of them with
// SQLSTATE 40001 -- so without IncrementArchiveKeyID's retry loop a caller whose rotation lost the
// race is told "could not serialize access due to concurrent update" and has to invent a retry of
// its own. There is only one caller and it does not: `rotateKey` answers 500. See #98.
//
// # Why the overlap is forced rather than hoped for
//
// A `sync.WaitGroup` barrier releases goroutines into a *Go call*; it says nothing about when each
// one opens a transaction or reaches the conflicting UPDATE. Against a freshly opened `*sql.DB`
// they do not overlap at all -- `database/sql` opens connections on demand, so they queue behind
// connection establishment and reach the server one at a time, the first commits before the second
// arrives, and a concurrency test that looked like this passed for months over a store with no
// retry in it. **That is how #98 stayed latent**, and a test that merely made overlap *likely*
// would be repeating the mistake with better odds.
//
// So the round is gated: lockArchiveRow holds the archive row on a connection of its own, every
// racer blocks on it, the gate waits until Postgres reports all eight of them waiting, and only
// then releases. When it does, one racer takes the row and the other seven are refused by the
// commit that follows. The conflict is a fact of the setup rather than a matter of timing, which is
// what makes a red run reproducible and a green one worth something.
//
// # What is asserted, and why the epochs are checked and not just the errors
//
// Every one of the 32 operation ids is distinct, so every one is a real rotation and the archive
// must end at epoch 32 -- a retry that re-applied a number computed before the conflict would leave
// it short. And each caller must be told **its own** epoch, which is what the set of answers being
// exactly 1..32 pins: two callers told the same epoch is the archive-epoch invariant breaking,
// because the second one's key wrap would replace the first's at that epoch and the chunks sealed
// under it become unreadable.
func TestConcurrentRotationsAreRetriedRatherThanRefused(t *testing.T) {
	store, dsn, ctx := newArchiveStore(t, "archive_rotation_retry")
	archive := seedArchive(t, store, ctx)

	const rounds = 4
	const racers = 8
	told := map[int]string{}
	for round := 0; round < rounds; round++ {
		gate := lockArchiveRow(t, dsn, archive.ID)

		var done sync.WaitGroup
		results := make([]int, racers)
		failures := make([]error, racers)
		for i := 0; i < racers; i++ {
			done.Add(1)
			go func(index int) {
				defer done.Done()
				operationID := fmt.Sprintf("op-r%d-%d", round, index)
				results[index], failures[index] = store.IncrementArchiveKeyID(ctx, archive.ID, &operationID)
			}(i)
		}
		gate.releaseOnce(t, racers)
		done.Wait()

		for i := 0; i < racers; i++ {
			operationID := fmt.Sprintf("op-r%d-%d", round, i)
			if failures[i] != nil {
				t.Fatalf("round %d: rotation %s was refused rather than retried: %v",
					round, operationID, failures[i])
			}
			if results[i] < 1 || results[i] > rounds*racers {
				t.Fatalf("round %d: rotation %s was told epoch %d, which is outside 1..%d",
					round, operationID, results[i], rounds*racers)
			}
			if previous, seen := told[results[i]]; seen {
				t.Fatalf("round %d: rotations %s and %s were both told epoch %d; "+
					"one epoch belongs to one rotation, or their key wraps replace each other",
					round, previous, operationID, results[i])
			}
			told[results[i]] = operationID
		}
	}

	final, err := store.FindSessionArchive(ctx, "s-1")
	if err != nil {
		t.Fatalf("FindSessionArchive: %v", err)
	}
	if final.CurrentKeyID != rounds*racers {
		t.Fatalf("%d distinct rotations left the archive at epoch %d, want %d",
			rounds*racers, final.CurrentKeyID, rounds*racers)
	}
	// Uniqueness plus the range above plus the final epoch is the set 1..32 exactly, which is the
	// claim the doc comment makes and the one a reader should be able to check.
	if len(told) != rounds*racers {
		t.Fatalf("%d rotations produced %d distinct epochs", rounds*racers, len(told))
	}
}

// archiveRowGate holds one `SessionArchive` row locked on a connection of its own.
//
// It exists so a concurrency test can put every racer **at** the conflicting statement before any
// of them is allowed past it, rather than starting them together and hoping. Its own connection for
// backdate's reason: the store's two pools are a read-only handle and a handle whose `search_path`
// excludes `public`, and both of those are properties under test elsewhere.
type archiveRowGate struct {
	conn *sql.DB
	tx   *sql.Tx
}

// lockArchiveRow takes the row lock and returns the gate holding it.
//
// `SELECT ... FOR UPDATE` rather than a no-op UPDATE, so the gate contributes no row version of its
// own: the serialization failures the racers see are produced by *each other*, which is the thing
// under test, and not by the fixture.
func lockArchiveRow(t *testing.T, dsn, archiveID string) *archiveRowGate {
	t.Helper()
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("cannot open a gate connection: %v", err)
	}
	tx, err := conn.BeginTx(context.Background(), nil)
	if err != nil {
		_ = conn.Close()
		t.Fatalf("cannot begin the gate transaction: %v", err)
	}
	var id string
	if err := tx.QueryRowContext(context.Background(),
		`SELECT "id" FROM public."SessionArchive" WHERE "id" = $1 FOR UPDATE`, archiveID).Scan(&id); err != nil {
		_ = tx.Rollback()
		_ = conn.Close()
		t.Fatalf("cannot lock archive %q: %v", archiveID, err)
	}
	return &archiveRowGate{conn: conn, tx: tx}
}

// releaseOnce waits for `waiters` backends to be blocked on a lock in this database and then
// commits, letting them all go at once.
//
// It fails the test rather than releasing early if they do not all arrive: a gate that opened
// before the racers were behind it would leave the test exactly as vacuous as the one it replaced,
// and silently so.
func (g *archiveRowGate) releaseOnce(t *testing.T, waiters int) {
	t.Helper()
	defer func() {
		if err := g.tx.Commit(); err != nil {
			t.Errorf("cannot release the gate: %v", err)
		}
		_ = g.conn.Close()
	}()

	deadline := time.Now().Add(30 * time.Second)
	for {
		var blocked int
		if err := g.conn.QueryRowContext(context.Background(),
			`SELECT count(*) FROM pg_stat_activity
			  WHERE datname = current_database() AND wait_event_type = 'Lock'`).Scan(&blocked); err != nil {
			t.Fatalf("cannot count blocked backends: %v", err)
		}
		if blocked >= waiters {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("only %d of %d rotations reached the locked row; the race would not have raced",
				blocked, waiters)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// A registration and a rotation racing never produce a chunk stamped with an epoch its caller did
// not seal under.
//
// # What this does and does not claim
//
// It does **not** claim that a chunk at epoch E beside an archive at E+1 is a bug: register-then-
// rotate is a legal order and leaves exactly that. What it claims is the property the caller
// depends on -- when `expectedKeyId` is given, the chunk that comes back carries *that* epoch or
// the call fails -- and that no interleaving produces a silently mis-stamped row.
//
// A failure is an accepted outcome here (ErrArchiveKeyEpochChanged, or a serialization failure the
// caller retries). A wrongly-stamped success is not.
func TestARotationRacingARegistrationNeverMisStampsAChunk(t *testing.T) {
	store, _, ctx := newArchiveStore(t, "archive_register_race")
	archive := seedArchive(t, store, ctx)

	const rounds = 12
	for round := 0; round < rounds; round++ {
		expected, err := store.IncrementArchiveKeyID(ctx, archive.ID, nil)
		if err != nil {
			t.Fatalf("round %d: advancing the epoch: %v", round, err)
		}
		index := round

		var start sync.WaitGroup
		var done sync.WaitGroup
		start.Add(1)
		done.Add(2)
		var chunk ArchiveChunk
		var registerErr error
		go func() {
			defer done.Done()
			start.Wait()
			chunk, registerErr = store.RegisterArchiveChunk(ctx, RegisterChunkInput{
				ArchiveID: archive.ID, Index: index, KeyID: expected,
				ObjectKey: chunkObjectKey(ChunkObjectKeyInput{
					WorkspaceID: "ws-1", SessionID: "s-1", KeyID: expected, Index: index, FenceEpoch: pointer(1),
				}),
				ExpectedKeyID: pointer(expected),
			})
		}()
		go func() {
			defer done.Done()
			start.Wait()
			_, _ = store.IncrementArchiveKeyID(ctx, archive.ID, nil)
		}()
		start.Done()
		done.Wait()

		if registerErr != nil {
			// Either verdict is legitimate: the epoch moved under the caller, or the transaction
			// lost a serialization race. Both send the daemon back to re-seal.
			continue
		}
		if chunk.KeyID != expected {
			t.Fatalf("round %d: a registration that named epoch %d produced a chunk at epoch %d",
				round, expected, chunk.KeyID)
		}
	}

	// And the invariant holds across the whole run: every chunk on the table carries the epoch its
	// object key names, so no row points at ciphertext sealed under a different key.
	chunks, err := store.ListArchiveChunks(ctx, archive.ID)
	if err != nil {
		t.Fatalf("ListArchiveChunks: %v", err)
	}
	for _, stored := range chunks {
		want := chunkObjectKey(ChunkObjectKeyInput{
			WorkspaceID: "ws-1", SessionID: "s-1", KeyID: stored.KeyID, Index: stored.Index, FenceEpoch: pointer(1),
		})
		if stored.ObjectKey != want {
			t.Errorf("chunk %d carries epoch %d but is addressed %q", stored.Index, stored.KeyID, stored.ObjectKey)
		}
	}
}

// Statuses round-trip, and a confirmation against a re-stamped slot writes nothing.
func TestTheArchiveStoreUpdatesStatusAndGuardsConfirmations(t *testing.T) {
	store, _, ctx := newArchiveStore(t, "archive_status")
	archive := seedArchive(t, store, ctx)

	updated, err := store.UpdateSessionArchiveStatus(ctx, archive.ID, ArchiveComplete)
	if err != nil || updated.Status != ArchiveComplete {
		t.Fatalf("UpdateSessionArchiveStatus = %+v, %v", updated, err)
	}
	if _, err := store.UpdateSessionArchiveStatus(ctx, "a-missing", ArchiveFailed); !errors.Is(err, ErrNotFound) {
		t.Errorf("updating a missing archive answered %v", err)
	}

	if _, err := store.RegisterArchiveChunk(ctx, RegisterChunkInput{
		ArchiveID: archive.ID, Index: 0, KeyID: 3, ObjectKey: "k",
	}); err != nil {
		t.Fatalf("registering: %v", err)
	}
	// The slot is at epoch 3; a confirmation naming epoch 0 belongs to ciphertext that is no longer
	// referenced, so the write is skipped and the row comes back unconfirmed for the route to
	// compare.
	chunk, err := store.ConfirmArchiveChunk(ctx, ConfirmChunkInput{
		ArchiveID: archive.ID, Index: 0, Nonce: "n", Size: 5, ExpectedKeyID: pointer(0),
	})
	if err != nil {
		t.Fatalf("ConfirmArchiveChunk: %v", err)
	}
	if chunk.Confirmed {
		t.Fatalf("a confirmation against a re-stamped slot was applied")
	}
	if _, err := store.ConfirmArchiveChunk(ctx, ConfirmChunkInput{
		ArchiveID: archive.ID, Index: 9, Nonce: "n", Size: 5,
	}); !errors.Is(err, ErrNotFound) {
		t.Errorf("confirming a slot that does not exist answered %v", err)
	}
}

// ---- the GC sweeps' reads and deletes (archive_gc.go) ----

// backdate runs one statement on its own connection, so a row can be aged without waiting.
//
// Its own connection rather than the store's pools, for internal/dbtest's reason: the reader is
// read-only by construction and the writer's `search_path` excludes `public`, and both of those
// are properties under test elsewhere. Local rather than in dbtest because it is one statement
// shape used by this file alone.
func backdate(t *testing.T, dsn, statement string, args ...any) {
	t.Helper()
	conn, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatalf("cannot open a fixture connection: %v", err)
	}
	defer func() { _ = conn.Close() }()
	if _, err := conn.ExecContext(context.Background(), statement, args...); err != nil {
		t.Fatalf("cannot backdate: %v", err)
	}
}

func registerChunk(t *testing.T, store *PostgresArchiveStore, ctx context.Context, archiveID string, index int, objectKey string) {
	t.Helper()
	if _, err := store.RegisterArchiveChunk(ctx, RegisterChunkInput{
		ArchiveID: archiveID, Index: index, KeyID: 0, ObjectKey: objectKey,
	}); err != nil {
		t.Fatalf("RegisterArchiveChunk %d: %v", index, err)
	}
}

// The unconfirmed sweep's read: unconfirmed and old, and neither half alone.
func TestTheUnconfirmedChunkScanReadsOnlyAbandonedSlots(t *testing.T) {
	store, dsn, ctx := newArchiveStore(t, "archive_gc_scan")
	archive := seedArchive(t, store, ctx)

	registerChunk(t, store, ctx, archive.ID, 0, "old/0")
	registerChunk(t, store, ctx, archive.ID, 1, "young/1")
	registerChunk(t, store, ctx, archive.ID, 2, "confirmed/2")
	if _, err := store.ConfirmArchiveChunk(ctx, ConfirmChunkInput{
		ArchiveID: archive.ID, Index: 2, Nonce: "n", Size: 10,
	}); err != nil {
		t.Fatalf("ConfirmArchiveChunk: %v", err)
	}
	// Slots 0 and 2 are two days old; slot 1 was written now.
	backdate(t, dsn, `UPDATE public."ArchiveChunk" SET "createdAt" = now() - interval '2 days'
	                   WHERE "archiveId" = $1 AND "index" IN (0, 2)`, archive.ID)

	stale, err := store.ListUnconfirmedChunksOlderThan(ctx, time.Now().Add(-24*time.Hour), 100)
	if err != nil {
		t.Fatalf("ListUnconfirmedChunksOlderThan: %v", err)
	}
	if len(stale) != 1 || stale[0].Index != 0 {
		t.Fatalf("stale = %+v, want only the old unconfirmed slot", stale)
	}

	// The LIMIT is real: `listUnconfirmedChunksOlderThan` in the TypeScript store has none, so a
	// relay returning after a long outage reads every abandoned slot in the deployment at once.
	backdate(t, dsn, `UPDATE public."ArchiveChunk" SET "createdAt" = now() - interval '2 days'
	                   WHERE "archiveId" = $1`, archive.ID)
	capped, err := store.ListUnconfirmedChunksOlderThan(ctx, time.Now().Add(-24*time.Hour), 1)
	if err != nil {
		t.Fatalf("ListUnconfirmedChunksOlderThan (limited): %v", err)
	}
	if len(capped) != 1 {
		t.Errorf("a limit of 1 returned %d rows", len(capped))
	}
}

// The chunk delete is a compare-and-delete, and both halves of the predicate earn their place.
//
// The sweep deletes the object before the row, so between the listing and the delete a writer can
// confirm the slot or re-stamp it with a new object key. A delete by `(archiveId, index)` alone --
// which is what `deleteArchiveChunk` does -- would then remove a live chunk's row: the archive's
// `chunkCount` still counts it and the daemon's next `confirm` 404s on a slot it holds.
func TestDeletingAnAbandonedChunkRefusesASlotThatChangedUnderIt(t *testing.T) {
	store, _, ctx := newArchiveStore(t, "archive_gc_chunk_guard")
	archive := seedArchive(t, store, ctx)
	registerChunk(t, store, ctx, archive.ID, 0, "k/0")
	registerChunk(t, store, ctx, archive.ID, 1, "k/1")

	// Confirmed between the listing and the delete.
	if _, err := store.ConfirmArchiveChunk(ctx, ConfirmChunkInput{
		ArchiveID: archive.ID, Index: 0, Nonce: "n", Size: 10,
	}); err != nil {
		t.Fatalf("ConfirmArchiveChunk: %v", err)
	}
	removed, err := store.DeleteUnconfirmedArchiveChunk(ctx, archive.ID, 0, "k/0")
	if err != nil {
		t.Fatalf("DeleteUnconfirmedArchiveChunk: %v", err)
	}
	if removed {
		t.Error("a confirmed chunk was deleted by the sweep; its ciphertext is live")
	}

	// Re-stamped with a different object key between the listing and the delete.
	registerChunk(t, store, ctx, archive.ID, 1, "k/1-restamped")
	removed, err = store.DeleteUnconfirmedArchiveChunk(ctx, archive.ID, 1, "k/1")
	if err != nil {
		t.Fatalf("DeleteUnconfirmedArchiveChunk: %v", err)
	}
	if removed {
		t.Error("a re-stamped chunk slot was deleted against its old object key")
	}

	// And the ordinary case still deletes.
	removed, err = store.DeleteUnconfirmedArchiveChunk(ctx, archive.ID, 1, "k/1-restamped")
	if err != nil {
		t.Fatalf("DeleteUnconfirmedArchiveChunk: %v", err)
	}
	if !removed {
		t.Error("an abandoned slot naming its own object key was not deleted")
	}
	// A second delete of the same slot is `false`, not an error: on a deployment running two
	// sweepers that is the ordinary outcome for whichever loses.
	if removed, err := store.DeleteUnconfirmedArchiveChunk(ctx, archive.ID, 1, "k/1-restamped"); err != nil || removed {
		t.Errorf("re-deleting a gone slot = %v, %v; want false, nil", removed, err)
	}
}

// The archive delete refuses an archive that was written to after the cutoff was computed, and
// cascades to chunks and key wraps when it fires.
func TestDeletingAnExpiredArchiveRefusesOneThatWasJustWrittenTo(t *testing.T) {
	store, dsn, ctx := newArchiveStore(t, "archive_gc_archive_guard")
	archive := seedArchive(t, store, ctx)
	registerChunk(t, store, ctx, archive.ID, 0, "k/0")
	if err := store.UpsertArchiveKeyWrap(ctx, UpsertKeyWrapInput{
		ArchiveID: archive.ID, KeyID: 0, Recipient: WrapOwner,
		Boxed: "b", Nonce: "n", SenderPublicKey: "s",
	}); err != nil {
		t.Fatalf("UpsertArchiveKeyWrap: %v", err)
	}

	// The archive was updated a moment ago, and the cutoff is 30 days back.
	cutoff := time.Now().Add(-30 * 24 * time.Hour)
	removed, err := store.DeleteExpiredSessionArchive(ctx, archive.ID, cutoff)
	if err != nil {
		t.Fatalf("DeleteExpiredSessionArchive: %v", err)
	}
	if removed {
		t.Fatal("an archive updated a moment ago was deleted against a 30-day cutoff")
	}

	// Aged past the cutoff, it goes -- and takes its chunks and wraps with it.
	backdate(t, dsn, `UPDATE public."SessionArchive" SET "updatedAt" = now() - interval '90 days'
	                   WHERE "id" = $1`, archive.ID)
	removed, err = store.DeleteExpiredSessionArchive(ctx, archive.ID, cutoff)
	if err != nil {
		t.Fatalf("DeleteExpiredSessionArchive: %v", err)
	}
	if !removed {
		t.Fatal("an archive well past its cutoff was not deleted")
	}
	chunks, err := store.ListArchiveChunks(ctx, archive.ID)
	if err != nil {
		t.Fatalf("ListArchiveChunks: %v", err)
	}
	if len(chunks) != 0 {
		t.Errorf("chunks = %+v after the archive was deleted; the cascade did not fire", chunks)
	}
	if _, err := store.FindArchiveKeyWrap(ctx, archive.ID, WrapOwner, 0); !errors.Is(err, ErrNotFound) {
		t.Errorf("the key wrap survived the archive: %v", err)
	}
	// Deleting it again is `false`, not an error.
	if removed, err := store.DeleteExpiredSessionArchive(ctx, archive.ID, cutoff); err != nil || removed {
		t.Errorf("re-deleting a gone archive = %v, %v; want false, nil", removed, err)
	}
}

// The retention sweep's per-workspace listing.
func TestArchivesAreListedByWorkspace(t *testing.T) {
	store, dsn, ctx := newArchiveStore(t, "archive_gc_by_workspace")
	mine := seedArchive(t, store, ctx)

	dbtest.SeedWorkspace(t, dsn, "ws-2", "Other")
	dbtest.SeedMachine(t, dsn, "m-2", "pk-m-2", "other-box", "u-owner", "ws-2")
	dbtest.SeedSession(t, dsn, "s-2", "m-2", "")
	if _, err := store.CreateSessionArchive(ctx, CreateArchiveInput{
		SessionID: "s-2", WorkspaceID: "ws-2", OwnerUserID: "u-owner",
		MachineID: pointer("m-2"), Vendor: VendorClaude,
	}); err != nil {
		t.Fatalf("CreateSessionArchive: %v", err)
	}

	rows, err := store.ListSessionArchivesByWorkspace(ctx, "ws-1")
	if err != nil {
		t.Fatalf("ListSessionArchivesByWorkspace: %v", err)
	}
	if len(rows) != 1 || rows[0].ID != mine.ID {
		t.Fatalf("rows = %+v, want only ws-1's archive", rows)
	}
	if rows[0].UpdatedAt == 0 || rows[0].WorkspaceID != "ws-1" {
		t.Errorf("row = %+v, want a fully scanned archive: the sweep filters on UpdatedAt", rows[0])
	}
	if empty, err := store.ListSessionArchivesByWorkspace(ctx, "ws-nothing"); err != nil || len(empty) != 0 {
		t.Errorf("a workspace with no archives answered %+v, %v", empty, err)
	}
}

// Re-claiming an abandoned chunk slot restarts its age, so the sweep cannot delete it.
//
// This is the composition defect the archive GC introduced rather than inherited. `createdAt` was
// write-once and nothing read it, so a re-claim leaving it stale was invisible. ArchiveGC's
// unconfirmed sweep selects on `"confirmed" = false AND "createdAt" < cutoff`, and the moment that
// exists, a slot first claimed before the TTL becomes eligible again the instant it is re-claimed
// -- however recently. The writer uploading right now loses its row.
func TestReclaimingAnAbandonedChunkSlotRestartsItsAge(t *testing.T) {
	store, dsn, ctx := newArchiveStore(t, "chunk_reclaim_age")
	archive := seedArchive(t, store, ctx)

	first, err := store.RegisterArchiveChunk(ctx, RegisterChunkInput{
		ArchiveID: archive.ID, Index: 0, KeyID: 0, ObjectKey: "ws/ws-1/sess/s-1/0.bin",
	})
	if err != nil {
		t.Fatalf("first claim: %v", err)
	}

	// Age the slot past any plausible TTL, exactly as an abandoned upload would.
	backdate(t, dsn, `UPDATE public."ArchiveChunk" SET "createdAt" = now() - interval '48 hours'
		                WHERE "archiveId" = $1 AND "index" = 0`, archive.ID)

	// It is sweep-eligible now. Asserting that first means the test cannot pass by the cutoff
	// simply being wrong.
	stale, err := store.ListUnconfirmedChunksOlderThan(ctx, time.Now().Add(-24*time.Hour), 10)
	if err != nil {
		t.Fatalf("listing stale chunks: %v", err)
	}
	if len(stale) != 1 {
		t.Fatalf("the backdated slot is not sweep-eligible (%d rows); the rest of this proves nothing", len(stale))
	}

	second, err := store.RegisterArchiveChunk(ctx, RegisterChunkInput{
		ArchiveID: archive.ID, Index: 0, KeyID: 0, ObjectKey: "ws/ws-1/sess/s-1/0-again.bin",
	})
	if err != nil {
		t.Fatalf("re-claim: %v", err)
	}
	if second.CreatedAt <= first.CreatedAt {
		t.Errorf("createdAt did not move on re-claim (%d -> %d): the slot keeps the age of a claim "+
			"that was abandoned, so the sweep may delete it under the writer that just took it",
			first.CreatedAt, second.CreatedAt)
	}

	after, err := store.ListUnconfirmedChunksOlderThan(ctx, time.Now().Add(-24*time.Hour), 10)
	if err != nil {
		t.Fatalf("listing after re-claim: %v", err)
	}
	if len(after) != 0 {
		t.Errorf("the re-claimed slot is still sweep-eligible (%d rows, want 0)", len(after))
	}
}

// The row half of the orphan audit, against a real server.
//
// # What only Postgres can answer here
//
// Three things below are the server's behaviour rather than this package's: that every chunk row's
// key reaches the visitor, that `DISTINCT` collapses two rows naming one key into one visit, and --
// the property the whole audit turns on -- that a slot **re-stamped** with a new object key stops
// reporting the old one. That last is the leak issue #157 describes, seen from the side the audit
// reads.
func TestTheReferencedObjectKeyScanVisitsEveryRowAndOnlyTheCurrentKey(t *testing.T) {
	store, dsn, ctx := newArchiveStore(t, "archive_orphan_scan")
	archive := seedArchive(t, store, ctx)

	registerChunk(t, store, ctx, archive.ID, 0, "ws/ws-1/sess/s-1/0-e1-0.bin")
	registerChunk(t, store, ctx, archive.ID, 1, "ws/ws-1/sess/s-1/0-e1-1.bin")
	registerChunk(t, store, ctx, archive.ID, 2, "ws/ws-1/sess/s-1/0-e1-2.bin")

	scan := func() []string {
		t.Helper()
		var seen []string
		if err := store.EachReferencedObjectKey(ctx, func(key string) { seen = append(seen, key) }); err != nil {
			t.Fatalf("EachReferencedObjectKey: %v", err)
		}
		sort.Strings(seen)
		return seen
	}

	want := []string{
		"ws/ws-1/sess/s-1/0-e1-0.bin", "ws/ws-1/sess/s-1/0-e1-1.bin", "ws/ws-1/sess/s-1/0-e1-2.bin",
	}
	if got := scan(); fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("the scan visited %v, want %v", got, want)
	}

	// Two rows naming one key is visited once. Nothing in the relay writes that today -- the store
	// is keyed on (archiveId, index) and computes the key -- so the row goes in past it. The
	// audit's diff is a set membership test and a duplicate must not turn into two.
	backdate(t, dsn,
		`INSERT INTO public."ArchiveChunk" ("archiveId", "index", "keyId", "objectKey")
		 VALUES ($1, 9, 0, $2)`, archive.ID, "ws/ws-1/sess/s-1/0-e1-0.bin")
	if got := scan(); fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("after a duplicate key the scan visited %v, want %v", got, want)
	}

	// The leak, from the row side. Re-stamping an unconfirmed slot moves its key, so the old one
	// is named by nothing -- which is what makes its object unreachable to both GC sweeps and what
	// the audit exists to surface.
	registerChunk(t, store, ctx, archive.ID, 1, "ws/ws-1/sess/s-1/0-e2-1.bin")
	for _, key := range scan() {
		if key == "ws/ws-1/sess/s-1/0-e1-1.bin" {
			t.Errorf("the re-stamped slot still reports its old object key, so the audit would " +
				"never name the object that lost its reference")
		}
	}
	if got := scan(); len(got) != 3 {
		t.Errorf("the scan visited %d keys after the re-stamp (%v), want 3", len(got), got)
	}
}
