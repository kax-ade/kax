package relay

import (
	"context"
	"errors"
	"sync"
	"testing"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/db"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/dbtest"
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
// Serialization failures are an accepted outcome for a *loser*: the caller retries. What is not
// accepted is two winners.
func TestARetriedRotationDoesNotBurnAnEpoch(t *testing.T) {
	store, _, ctx := newArchiveStore(t, "archive_rotation")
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

	// Now the race: eight retries of one operation id at once.
	const racers = 8
	var start sync.WaitGroup
	var done sync.WaitGroup
	start.Add(1)
	results := make([]int, racers)
	failures := make([]error, racers)
	for i := 0; i < racers; i++ {
		done.Add(1)
		go func(index int) {
			defer done.Done()
			start.Wait()
			results[index], failures[index] = store.IncrementArchiveKeyID(ctx, archive.ID, pointer("op-race"))
		}(i)
	}
	start.Done()
	done.Wait()

	settled := 0
	for i := 0; i < racers; i++ {
		if failures[i] == nil {
			settled++
		}
	}
	final, err := store.FindSessionArchive(ctx, "s-1")
	if err != nil {
		t.Fatalf("FindSessionArchive: %v", err)
	}
	if final.CurrentKeyID != 3 {
		t.Fatalf("%d concurrent retries of one operation left the archive at epoch %d, want 3. "+
			"One rotation must advance the epoch once however many times it is retried.",
			racers, final.CurrentKeyID)
	}
	if settled == 0 {
		t.Fatalf("every racer failed; at least one retry must settle")
	}
	for i := 0; i < racers; i++ {
		if failures[i] == nil && results[i] != 3 {
			t.Errorf("a settled retry was told epoch %d, want 3", results[i])
		}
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
