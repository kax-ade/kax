package relay

import (
	"errors"
	"fmt"
	"sort"
	"testing"
	"time"
)

// The portable-transcript rows (migration 00022) against a real Postgres: the same transactional
// epoch rule a chunk gets, immutability once confirmed, and both families of object key visible
// to the orphan audit.

func TestAProjectionSlotComparesTheEpochAndIsImmutableOnceConfirmed(t *testing.T) {
	store, _, ctx := newArchiveStore(t, "archive_projection_slot")
	archive := seedArchive(t, store, ctx)

	if _, err := store.RegisterArchiveProjection(ctx, RegisterProjectionInput{
		ArchiveID: archive.ID, Revision: 1, KeyID: 0,
		ObjectKey: "ws/ws-1/sess/s-1/p0-1.bin", ExpectedKeyID: pointer(4),
	}); !errors.Is(err, ErrArchiveKeyEpochChanged) {
		t.Fatalf("a stale epoch answered %v", err)
	}
	if projections, err := store.ListArchiveProjections(ctx, archive.ID); err != nil || len(projections) != 0 {
		t.Fatalf("a refused registration left %v (%v)", projections, err)
	}

	first, err := store.RegisterArchiveProjection(ctx, RegisterProjectionInput{
		ArchiveID: archive.ID, Revision: 1, KeyID: 0,
		ObjectKey: "ws/ws-1/sess/s-1/p0-e1-1.bin", ExpectedKeyID: pointer(0),
	})
	if err != nil || first.Confirmed || first.ObjectKey != "ws/ws-1/sess/s-1/p0-e1-1.bin" {
		t.Fatalf("the first registration: %+v, %v", first, err)
	}
	// An abandoned slot is re-stamped.
	second, err := store.RegisterArchiveProjection(ctx, RegisterProjectionInput{
		ArchiveID: archive.ID, Revision: 1, KeyID: 0, ObjectKey: "ws/ws-1/sess/s-1/p0-e2-1.bin",
	})
	if err != nil || second.ObjectKey != "ws/ws-1/sess/s-1/p0-e2-1.bin" {
		t.Fatalf("re-stamping: %+v, %v", second, err)
	}

	before, err := store.FindSessionArchive(ctx, "s-1")
	if err != nil {
		t.Fatalf("FindSessionArchive: %v", err)
	}
	time.Sleep(5 * time.Millisecond)
	confirmed, err := store.ConfirmArchiveProjection(ctx, ConfirmProjectionInput{
		ArchiveID: archive.ID, Revision: 1, Nonce: "pn", Size: 77, ExpectedKeyID: pointer(0),
	})
	if err != nil || !confirmed.Confirmed || confirmed.Nonce != "pn" || confirmed.Size != 77 {
		t.Fatalf("ConfirmArchiveProjection: %+v, %v", confirmed, err)
	}
	after, err := store.FindSessionArchive(ctx, "s-1")
	if err != nil {
		t.Fatalf("FindSessionArchive: %v", err)
	}
	// A write, so the retention sweep sees the archive as touched -- but the chunk counters count
	// the raw transcript, and the projection is not part of it.
	if after.UpdatedAt <= before.UpdatedAt {
		t.Errorf("confirming a projection left updatedAt at %d", after.UpdatedAt)
	}
	if after.ChunkCount != 0 || after.TotalBytes != 0 {
		t.Errorf("a projection moved the chunk counters: %d / %d", after.ChunkCount, after.TotalBytes)
	}

	sealed, err := store.RegisterArchiveProjection(ctx, RegisterProjectionInput{
		ArchiveID: archive.ID, Revision: 1, KeyID: 3, ObjectKey: "ws/ws-1/sess/s-1/p3-e3-1.bin",
	})
	if err != nil || !sealed.Confirmed || sealed.ObjectKey != "ws/ws-1/sess/s-1/p0-e2-1.bin" || sealed.KeyID != 0 {
		t.Fatalf("a confirmed revision was rewritten: %+v, %v", sealed, err)
	}

	if _, err := store.ConfirmArchiveProjection(ctx, ConfirmProjectionInput{
		ArchiveID: archive.ID, Revision: 9, Nonce: "n", Size: 1,
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("confirming a revision never registered answered %v", err)
	}

	projections, err := store.ListArchiveProjections(ctx, archive.ID)
	if err != nil {
		t.Fatalf("ListArchiveProjections: %v", err)
	}
	if latest, ok := latestConfirmedProjection(projections); !ok || latest.Revision != 1 {
		t.Fatalf("latest confirmed = %+v, %v", latest, ok)
	}
}

func TestTheOrphanScanSeesProjectionObjectsAndTheCascadeRemovesTheirRows(t *testing.T) {
	store, _, ctx := newArchiveStore(t, "archive_projection_scan")
	archive := seedArchive(t, store, ctx)
	registerChunk(t, store, ctx, archive.ID, 0, "ws/ws-1/sess/s-1/0-e1-0.bin")
	if _, err := store.RegisterArchiveProjection(ctx, RegisterProjectionInput{
		ArchiveID: archive.ID, Revision: 1, KeyID: 0, ObjectKey: "ws/ws-1/sess/s-1/p0-e1-1.bin",
	}); err != nil {
		t.Fatalf("RegisterArchiveProjection: %v", err)
	}

	var seen []string
	if err := store.EachReferencedObjectKey(ctx, func(key string) { seen = append(seen, key) }); err != nil {
		t.Fatalf("EachReferencedObjectKey: %v", err)
	}
	sort.Strings(seen)
	if want := "[ws/ws-1/sess/s-1/0-e1-0.bin ws/ws-1/sess/s-1/p0-e1-1.bin]"; fmt.Sprint(seen) != want {
		t.Fatalf("the scan visited %v, want %s: a projection object it misses is one the audit "+
			"would name an orphan", seen, want)
	}

	if removed, err := store.DeleteExpiredSessionArchive(ctx, archive.ID, time.Now().Add(time.Hour)); err != nil || !removed {
		t.Fatalf("DeleteExpiredSessionArchive: %v, %v", removed, err)
	}
	if projections, err := store.ListArchiveProjections(ctx, archive.ID); err != nil || len(projections) != 0 {
		t.Fatalf("the cascade left %v (%v)", projections, err)
	}
}
