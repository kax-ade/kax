package relay

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"sync"
	"testing"
	"time"
)

// The archive sweeps, driven against in-memory rows and an in-memory object store.
//
// # What these tests are for
//
// The sweep is the largest piece of relay behaviour that is *not* route-shaped: nothing calls it,
// no status code reports it, and its absence looks exactly like a deployment where nobody has
// configured retention. So the fences here are not "does it delete" but the four properties whose
// failure is silent:
//
//  1. **Disabled means disabled.** The sweep ships off, because the TypeScript relay is still
//     running its own until the cutover. A default that flipped would be two destructive writers
//     on rows nothing fences.
//  2. **`archiveRetentionDays > 0` means finite and `0` means forever.** Read backwards, this
//     deletes every archive in every workspace that never configured retention.
//  3. **One bad object does not stop the sweep, and is not swallowed.** A sweep that aborted on
//     the first failure would leave everything after it unswept, forever, with no symptom.
//  4. **The first run is eager.** An hourly timer whose first tick is an hour away is an hour of
//     retention not enforced on every deploy.
//
// The clock is injected everywhere; nothing here sleeps.

// ---- an in-memory ArchiveGCStore ----

type memoryGCStore struct {
	mu sync.Mutex
	// archives are keyed by archive id.
	archives map[string]SessionArchive
	// chunks are keyed by archive id, then index.
	chunks map[string]map[int]ArchiveChunk
	// projections are keyed by archive id.
	projections map[string][]ArchiveProjection
	// calls counts every read and write, so "nothing was swept" can be asserted as "the store was
	// never asked", which is stronger than "no rows changed".
	calls int
	// listErr, when set, fails the per-workspace archive listing.
	listErr error
}

func newMemoryGCStore() *memoryGCStore {
	return &memoryGCStore{
		archives: map[string]SessionArchive{},
		chunks:   map[string]map[int]ArchiveChunk{},

		projections: map[string][]ArchiveProjection{},
	}
}

func (m *memoryGCStore) addArchive(archive SessionArchive) {
	m.archives[archive.ID] = archive
	if m.chunks[archive.ID] == nil {
		m.chunks[archive.ID] = map[int]ArchiveChunk{}
	}
}

func (m *memoryGCStore) addChunk(chunk ArchiveChunk) {
	if m.chunks[chunk.ArchiveID] == nil {
		m.chunks[chunk.ArchiveID] = map[int]ArchiveChunk{}
	}
	m.chunks[chunk.ArchiveID][chunk.Index] = chunk
}

func (m *memoryGCStore) ListUnconfirmedChunksOlderThan(_ context.Context, cutoff time.Time, limit int) ([]ArchiveChunk, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.calls++
	var out []ArchiveChunk
	for _, byIndex := range m.chunks {
		for _, chunk := range byIndex {
			if chunk.Confirmed || chunk.CreatedAt >= cutoff.UnixMilli() {
				continue
			}
			out = append(out, chunk)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].ArchiveID != out[j].ArchiveID {
			return out[i].ArchiveID < out[j].ArchiveID
		}
		return out[i].Index < out[j].Index
	})
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (m *memoryGCStore) DeleteUnconfirmedArchiveChunk(_ context.Context, archiveID string, index int, objectKey string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.calls++
	byIndex := m.chunks[archiveID]
	chunk, ok := byIndex[index]
	// The compare-and-delete the SQL performs: a slot that was confirmed or re-stamped under the
	// sweep is left alone.
	if !ok || chunk.Confirmed || chunk.ObjectKey != objectKey {
		return false, nil
	}
	delete(byIndex, index)
	return true, nil
}

func (m *memoryGCStore) ListSessionArchivesByWorkspace(_ context.Context, workspaceID string) ([]SessionArchive, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.calls++
	if m.listErr != nil {
		return nil, m.listErr
	}
	var out []SessionArchive
	for _, archive := range m.archives {
		if archive.WorkspaceID == workspaceID {
			out = append(out, archive)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

func (m *memoryGCStore) ListArchiveChunks(_ context.Context, archiveID string) ([]ArchiveChunk, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.calls++
	var out []ArchiveChunk
	for _, chunk := range m.chunks[archiveID] {
		out = append(out, chunk)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Index < out[j].Index })
	return out, nil
}

func (m *memoryGCStore) ListArchiveProjections(_ context.Context, archiveID string) ([]ArchiveProjection, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.calls++
	return append([]ArchiveProjection(nil), m.projections[archiveID]...), nil
}

func (m *memoryGCStore) ListUnconfirmedProjectionsOlderThan(_ context.Context, cutoff time.Time, limit int) ([]ArchiveProjection, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.calls++
	var out []ArchiveProjection
	for _, rows := range m.projections {
		for _, projection := range rows {
			if projection.Confirmed || projection.CreatedAt >= cutoff.UnixMilli() {
				continue
			}
			out = append(out, projection)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].ArchiveID != out[j].ArchiveID {
			return out[i].ArchiveID < out[j].ArchiveID
		}
		return out[i].Revision < out[j].Revision
	})
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (m *memoryGCStore) DeleteUnconfirmedArchiveProjection(_ context.Context, archiveID string, revision int, objectKey string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.calls++
	rows := m.projections[archiveID]
	for at, projection := range rows {
		if projection.Revision != revision {
			continue
		}
		if projection.Confirmed || projection.ObjectKey != objectKey {
			return false, nil
		}
		m.projections[archiveID] = append(rows[:at], rows[at+1:]...)
		return true, nil
	}
	return false, nil
}

func (m *memoryGCStore) DeleteExpiredSessionArchive(_ context.Context, archiveID string, notUpdatedAfter time.Time) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.calls++
	archive, ok := m.archives[archiveID]
	if !ok || archive.UpdatedAt > notUpdatedAfter.UnixMilli() {
		return false, nil
	}
	delete(m.archives, archiveID)
	// ON DELETE CASCADE.
	delete(m.chunks, archiveID)
	delete(m.projections, archiveID)
	return true, nil
}

func (m *memoryGCStore) archiveIDs() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]string, 0, len(m.archives))
	for id := range m.archives {
		out = append(out, id)
	}
	sort.Strings(out)
	return out
}

func (m *memoryGCStore) chunkIndexes(archiveID string) []int {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]int, 0, len(m.chunks[archiveID]))
	for index := range m.chunks[archiveID] {
		out = append(out, index)
	}
	sort.Ints(out)
	return out
}

// signallingGCStore reports when the sweep first reads, so a test can observe a sweep starting
// without waiting on wall time.
type signallingGCStore struct {
	*memoryGCStore
	listed func()
}

func (s signallingGCStore) ListUnconfirmedChunksOlderThan(ctx context.Context, cutoff time.Time, limit int) ([]ArchiveChunk, error) {
	s.listed()
	return s.memoryGCStore.ListUnconfirmedChunksOlderThan(ctx, cutoff, limit)
}

// ---- an in-memory object store ----

type memoryObjects struct {
	mu sync.Mutex
	// deleted records every key the sweep asked to destroy, in order.
	deleted []string
	// failing keys answer an error rather than a deletion, standing in for an object store that
	// is refusing or unreachable. A **404 is not one of these**: the real deleter answers nil for
	// a key that is already gone, which is the ordinary case on a retry.
	failing map[string]error
}

func newMemoryObjects() *memoryObjects {
	return &memoryObjects{failing: map[string]error{}}
}

func (m *memoryObjects) DeleteObject(_ context.Context, objectKey string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err, bad := m.failing[objectKey]; bad {
		return err
	}
	m.deleted = append(m.deleted, objectKey)
	return nil
}

func (m *memoryObjects) deletedKeys() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := append([]string(nil), m.deleted...)
	sort.Strings(out)
	return out
}

// ---- an in-memory retention source ----

type memoryRetention struct {
	windows []ArchiveRetentionWindow
	err     error
}

func (m *memoryRetention) ListWorkspacesWithArchiveRetention(context.Context) ([]ArchiveRetentionWindow, error) {
	if m.err != nil {
		return nil, m.err
	}
	return m.windows, nil
}

// ---- helpers ----

// gcNow is the instant every test measures from. Fixed, because a sweep is a comparison against a
// cutoff and a test whose "now" moves cannot say which side of it a row was on.
var gcNow = time.Date(2026, 8, 16, 12, 0, 0, 0, time.UTC)

func newTestGC(t *testing.T, config ArchiveGCConfig) *ArchiveGC {
	t.Helper()
	if config.Now == nil {
		config.Now = func() time.Time { return gcNow }
	}
	gc, err := NewArchiveGC(config)
	if err != nil {
		t.Fatalf("NewArchiveGC: %v", err)
	}
	return gc
}

func ageMillis(d time.Duration) int64 { return gcNow.Add(-d).UnixMilli() }

// ---- the tests ----

// The default is off, and the default is the whole point of this slice.
//
// Both relays run against one database and one bucket until the cutover, and the sweep is the one
// piece of behaviour where "both are running it" is not merely wasteful. It ships disabled, an
// operator turns it on once the TypeScript relay is provably stopped, and *this* is the test that
// notices if a future edit makes it eager.
func TestTheArchiveSweepIsOffUnlessAskedFor(t *testing.T) {
	if (ArchiveGCConfig{}).Enabled {
		t.Fatal("the zero ArchiveGCConfig is enabled; the sweep must default to off")
	}
	store := newMemoryGCStore()
	store.addChunk(ArchiveChunk{ArchiveID: "a1", Index: 0, ObjectKey: "k/0", CreatedAt: ageMillis(72 * time.Hour)})
	store.addArchive(SessionArchive{ID: "a2", WorkspaceID: "ws-1", UpdatedAt: ageMillis(90 * 24 * time.Hour)})
	objects := newMemoryObjects()

	gc := newTestGC(t, ArchiveGCConfig{
		Archives:   store,
		Workspaces: &memoryRetention{windows: []ArchiveRetentionWindow{{WorkspaceID: "ws-1", RetentionDays: 1}}},
		Storage:    objects,
	})

	sweep := gc.Sweep(context.Background())

	if sweep != (ArchiveSweep{}) {
		t.Errorf("sweep = %+v, want a zero sweep while disabled", sweep)
	}
	if store.calls != 0 {
		t.Errorf("the store was asked %d questions while the sweep is disabled, want 0", store.calls)
	}
	if got := objects.deletedKeys(); len(got) != 0 {
		t.Errorf("objects deleted while disabled: %v", got)
	}
	if status := gc.Status(); status.Enabled {
		t.Error("Status().Enabled is true for a sweep that was never enabled")
	}
}

// An unconfirmed chunk past the TTL is a slot whose upload never completed. One younger than the
// TTL may still be mid-upload, and deleting it destroys a live writer's object.
func TestTheSweepDeletesUnconfirmedChunksPastTheTTLAndOnlyThose(t *testing.T) {
	store := newMemoryGCStore()
	store.addChunk(ArchiveChunk{ArchiveID: "a1", Index: 0, ObjectKey: "old/0", CreatedAt: ageMillis(48 * time.Hour)})
	store.addChunk(ArchiveChunk{ArchiveID: "a1", Index: 1, ObjectKey: "new/1", CreatedAt: ageMillis(time.Hour)})
	store.addChunk(ArchiveChunk{ArchiveID: "a1", Index: 2, ObjectKey: "done/2", Confirmed: true, CreatedAt: ageMillis(48 * time.Hour)})
	objects := newMemoryObjects()

	gc := newTestGC(t, ArchiveGCConfig{
		Enabled: true, UnconfirmedTTL: 24 * time.Hour,
		Archives: store, Storage: objects,
	})

	sweep := gc.Sweep(context.Background())

	if sweep.UnconfirmedChunks != 1 {
		t.Errorf("UnconfirmedChunks = %d, want 1", sweep.UnconfirmedChunks)
	}
	if got, want := store.chunkIndexes("a1"), []int{1, 2}; fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("surviving chunk indexes = %v, want %v (the young slot and the confirmed one)", got, want)
	}
	if got, want := objects.deletedKeys(), []string{"old/0"}; fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("deleted objects = %v, want %v", got, want)
	}
	if sweep.Failed != 0 {
		t.Errorf("Failed = %d, want 0", sweep.Failed)
	}
}

// An archive whose workspace retention has elapsed goes, and its chunks' objects go with it.
//
// Measured from `updatedAt`, not `createdAt`: a session still being written to is not expired
// however old its first chunk is.
func TestAnArchivePastItsWorkspaceRetentionIsSweptWithAllItsChunks(t *testing.T) {
	store := newMemoryGCStore()
	store.addArchive(SessionArchive{ID: "old", WorkspaceID: "ws-1", UpdatedAt: ageMillis(40 * 24 * time.Hour)})
	store.addChunk(ArchiveChunk{ArchiveID: "old", Index: 0, ObjectKey: "ws/1/old-0", Confirmed: true})
	store.addChunk(ArchiveChunk{ArchiveID: "old", Index: 1, ObjectKey: "ws/1/old-1", Confirmed: true})
	store.addArchive(SessionArchive{ID: "fresh", WorkspaceID: "ws-1", UpdatedAt: ageMillis(2 * 24 * time.Hour)})
	store.addChunk(ArchiveChunk{ArchiveID: "fresh", Index: 0, ObjectKey: "ws/1/fresh-0", Confirmed: true})
	objects := newMemoryObjects()

	gc := newTestGC(t, ArchiveGCConfig{
		Enabled: true, UnconfirmedTTL: 24 * time.Hour,
		Archives:   store,
		Workspaces: &memoryRetention{windows: []ArchiveRetentionWindow{{WorkspaceID: "ws-1", RetentionDays: 30}}},
		Storage:    objects,
	})

	sweep := gc.Sweep(context.Background())

	if sweep.ExpiredArchives != 1 {
		t.Errorf("ExpiredArchives = %d, want 1", sweep.ExpiredArchives)
	}
	if got, want := store.archiveIDs(), []string{"fresh"}; fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("surviving archives = %v, want %v", got, want)
	}
	if got, want := objects.deletedKeys(), []string{"ws/1/old-0", "ws/1/old-1"}; fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("deleted objects = %v, want %v", got, want)
	}
}

// `archiveRetentionDays == 0` is the column default and means "keep forever".
//
// This is the most destructive available off-by-one: read as a cutoff, zero deletes every archive
// in every workspace that never configured retention. `internal/org`'s query filters it out and
// the sweep refuses it again, because the source is a seam and a second implementation of it must
// not be able to reintroduce the bug.
func TestAWorkspaceThatKeepsArchivesForeverIsNeverSwept(t *testing.T) {
	store := newMemoryGCStore()
	store.addArchive(SessionArchive{ID: "ancient", WorkspaceID: "ws-forever", UpdatedAt: ageMillis(3650 * 24 * time.Hour)})
	store.addChunk(ArchiveChunk{ArchiveID: "ancient", Index: 0, ObjectKey: "ws/forever/0", Confirmed: true})
	objects := newMemoryObjects()

	gc := newTestGC(t, ArchiveGCConfig{
		Enabled: true, UnconfirmedTTL: 24 * time.Hour,
		Archives: store,
		Workspaces: &memoryRetention{windows: []ArchiveRetentionWindow{
			{WorkspaceID: "ws-forever", RetentionDays: 0},
			{WorkspaceID: "ws-negative", RetentionDays: -1},
		}},
		Storage: objects,
	})

	sweep := gc.Sweep(context.Background())

	if sweep.ExpiredArchives != 0 {
		t.Errorf("ExpiredArchives = %d, want 0: retention 0 means keep forever", sweep.ExpiredArchives)
	}
	if got, want := store.archiveIDs(), []string{"ancient"}; fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("surviving archives = %v, want %v", got, want)
	}
	if got := objects.deletedKeys(); len(got) != 0 {
		t.Errorf("objects deleted for an unbounded workspace: %v", got)
	}
}

// The window is exactly `archiveRetentionDays` whole days, measured from `updatedAt`: an archive
// last written exactly N days ago is expired, and one written a millisecond later is kept. Pinned
// at both edges, because a `<` for a `<=` on either side moves every deletion by a day.
func TestRetentionExpiresAnArchiveAtExactlyNDaysAndNotBefore(t *testing.T) {
	store := newMemoryGCStore()
	store.addArchive(SessionArchive{ID: "exactly", WorkspaceID: "ws-1", UpdatedAt: ageMillis(30 * 24 * time.Hour)})
	store.addChunk(ArchiveChunk{ArchiveID: "exactly", Index: 0, ObjectKey: "ws/1/exactly-0", Confirmed: true})
	store.addArchive(SessionArchive{ID: "just-inside", WorkspaceID: "ws-1",
		UpdatedAt: ageMillis(30*24*time.Hour - time.Millisecond)})
	store.addChunk(ArchiveChunk{ArchiveID: "just-inside", Index: 0, ObjectKey: "ws/1/inside-0", Confirmed: true})
	objects := newMemoryObjects()

	gc := newTestGC(t, ArchiveGCConfig{
		Enabled: true, UnconfirmedTTL: 24 * time.Hour,
		Archives:   store,
		Workspaces: &memoryRetention{windows: []ArchiveRetentionWindow{{WorkspaceID: "ws-1", RetentionDays: 30}}},
		Storage:    objects,
	})

	sweep := gc.Sweep(context.Background())

	if sweep.ExpiredArchives != 1 {
		t.Errorf("ExpiredArchives = %d, want 1", sweep.ExpiredArchives)
	}
	if got, want := store.archiveIDs(), []string{"just-inside"}; fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("surviving archives = %v, want %v: exactly 30 days is expired, a millisecond less is not", got, want)
	}
	if got, want := objects.deletedKeys(), []string{"ws/1/exactly-0"}; fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("deleted objects = %v, want %v", got, want)
	}
}

// A retention window too long for a time.Duration must not overflow into a future cutoff, which
// would expire every archive the workspace has, including one written a second ago.
func TestAnUnrepresentablyLongRetentionKeepsEverything(t *testing.T) {
	store := newMemoryGCStore()
	store.addArchive(SessionArchive{ID: "fresh", WorkspaceID: "ws-1", UpdatedAt: ageMillis(time.Second)})
	store.addChunk(ArchiveChunk{ArchiveID: "fresh", Index: 0, ObjectKey: "ws/1/fresh-0", Confirmed: true})
	objects := newMemoryObjects()

	gc := newTestGC(t, ArchiveGCConfig{
		Enabled: true, UnconfirmedTTL: 24 * time.Hour,
		Archives: store,
		Workspaces: &memoryRetention{windows: []ArchiveRetentionWindow{
			{WorkspaceID: "ws-1", RetentionDays: maxRetentionDays + 1},
			{WorkspaceID: "ws-1", RetentionDays: 2147483647},
		}},
		Storage: objects,
	})

	gc.Sweep(context.Background())

	if got, want := store.archiveIDs(), []string{"fresh"}; fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("surviving archives = %v, want %v", got, want)
	}
	if got := objects.deletedKeys(); len(got) != 0 {
		t.Errorf("objects deleted under an unrepresentably long window: %v", got)
	}
}

// One workspace's retention never reaches another workspace's archives, however old they are:
// a workspace with a one-day window sits beside one that keeps forever (absent from the source,
// as `archiveRetentionDays = 0` is) and one with a longer window, and only the first loses anything.
func TestRetentionNeverDeletesAnotherWorkspacesArchives(t *testing.T) {
	store := newMemoryGCStore()
	old := ageMillis(400 * 24 * time.Hour)
	for _, ws := range []string{"ws-short", "ws-forever", "ws-long"} {
		store.addArchive(SessionArchive{ID: ws + "-a", WorkspaceID: ws, UpdatedAt: old})
		store.addChunk(ArchiveChunk{ArchiveID: ws + "-a", Index: 0, ObjectKey: ws + "/0", Confirmed: true})
	}
	store.addArchive(SessionArchive{ID: "ws-long-b", WorkspaceID: "ws-long", UpdatedAt: ageMillis(10 * 24 * time.Hour)})
	objects := newMemoryObjects()

	gc := newTestGC(t, ArchiveGCConfig{
		Enabled: true, UnconfirmedTTL: 24 * time.Hour,
		Archives: store,
		Workspaces: &memoryRetention{windows: []ArchiveRetentionWindow{
			{WorkspaceID: "ws-short", RetentionDays: 1},
			{WorkspaceID: "ws-long", RetentionDays: 365},
		}},
		Storage: objects,
	})

	gc.Sweep(context.Background())

	if got, want := store.archiveIDs(), []string{"ws-forever-a", "ws-long-b"}; fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("surviving archives = %v, want %v", got, want)
	}
	if got, want := objects.deletedKeys(), []string{"ws-long/0", "ws-short/0"}; fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("deleted objects = %v, want %v: only each workspace's own expired archives", got, want)
	}
}

// leakyGCStore answers a workspace's archive listing with every workspace's archives: a store
// whose WHERE clause was dropped. The sweep must still expire only the window's own workspace.
type leakyGCStore struct{ *memoryGCStore }

func (l leakyGCStore) ListSessionArchivesByWorkspace(context.Context, string) ([]SessionArchive, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := make([]SessionArchive, 0, len(l.archives))
	for _, archive := range l.archives {
		out = append(out, archive)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

// The sweep itself refuses another workspace's archive, not only the store's query: with a store
// that returns everything, a one-day window still deletes only its own workspace's archives.
func TestRetentionIgnoresAnotherWorkspacesArchiveEvenIfTheStoreReturnsIt(t *testing.T) {
	store := newMemoryGCStore()
	old := ageMillis(400 * 24 * time.Hour)
	for _, ws := range []string{"ws-short", "ws-forever"} {
		store.addArchive(SessionArchive{ID: ws + "-a", WorkspaceID: ws, UpdatedAt: old})
		store.addChunk(ArchiveChunk{ArchiveID: ws + "-a", Index: 0, ObjectKey: ws + "/0", Confirmed: true})
	}
	objects := newMemoryObjects()

	gc := newTestGC(t, ArchiveGCConfig{
		Enabled: true, UnconfirmedTTL: 24 * time.Hour,
		Archives:   leakyGCStore{store},
		Workspaces: &memoryRetention{windows: []ArchiveRetentionWindow{{WorkspaceID: "ws-short", RetentionDays: 1}}},
		Storage:    objects,
	})

	gc.Sweep(context.Background())

	if got, want := store.archiveIDs(), []string{"ws-forever-a"}; fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("surviving archives = %v, want %v", got, want)
	}
	if got, want := objects.deletedKeys(), []string{"ws-short/0"}; fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("deleted objects = %v, want %v", got, want)
	}
}

// One object the store refuses must not cost every archive behind it.
//
// And the archive whose object failed keeps its row: an archive row is the only thing that names
// where its ciphertext lives, so deleting it after a failed object delete leaves an object no
// sweep can ever find again. It is retried on the next pass instead.
func TestAFailedObjectDeleteIsIsolatedToItsOwnArchiveAndIsReported(t *testing.T) {
	store := newMemoryGCStore()
	store.addArchive(SessionArchive{ID: "a-bad", WorkspaceID: "ws-1", UpdatedAt: ageMillis(40 * 24 * time.Hour)})
	store.addChunk(ArchiveChunk{ArchiveID: "a-bad", Index: 0, ObjectKey: "bad/0", Confirmed: true})
	store.addArchive(SessionArchive{ID: "b-good", WorkspaceID: "ws-1", UpdatedAt: ageMillis(40 * 24 * time.Hour)})
	store.addChunk(ArchiveChunk{ArchiveID: "b-good", Index: 0, ObjectKey: "good/0", Confirmed: true})
	store.addChunk(ArchiveChunk{ArchiveID: "c-chunk", Index: 0, ObjectKey: "bad-chunk/0", CreatedAt: ageMillis(48 * time.Hour)})
	store.addChunk(ArchiveChunk{ArchiveID: "c-chunk", Index: 1, ObjectKey: "good-chunk/1", CreatedAt: ageMillis(48 * time.Hour)})

	objects := newMemoryObjects()
	objects.failing["bad/0"] = errors.New("the object store said 500")
	objects.failing["bad-chunk/0"] = errors.New("the object store said 500")

	gc := newTestGC(t, ArchiveGCConfig{
		Enabled: true, UnconfirmedTTL: 24 * time.Hour,
		Archives:   store,
		Workspaces: &memoryRetention{windows: []ArchiveRetentionWindow{{WorkspaceID: "ws-1", RetentionDays: 30}}},
		Storage:    objects,
	})

	sweep := gc.Sweep(context.Background())

	// The sweep continued past both failures.
	if sweep.ExpiredArchives != 1 {
		t.Errorf("ExpiredArchives = %d, want 1: the archive behind the failing one must still be swept", sweep.ExpiredArchives)
	}
	if sweep.UnconfirmedChunks != 1 {
		t.Errorf("UnconfirmedChunks = %d, want 1: the chunk behind the failing one must still be swept", sweep.UnconfirmedChunks)
	}
	// The failures are reported rather than swallowed.
	if sweep.Failed != 2 {
		t.Errorf("Failed = %d, want 2 (one chunk, one archive)", sweep.Failed)
	}
	if status := gc.Status(); status.LastError == nil {
		t.Error("Status().LastError is nil after a sweep that could not delete two objects")
	}
	// The archive whose object could not be deleted still has its row, so the next sweep finds it.
	ids := store.archiveIDs()
	if fmt.Sprint(ids) != fmt.Sprint([]string{"a-bad"}) {
		t.Errorf("surviving archives = %v, want [a-bad]: a row must outlive its own failed object delete", ids)
	}
	if got, want := store.chunkIndexes("c-chunk"), []int{0}; fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("surviving chunk indexes = %v, want %v: the chunk row must outlive its failed object delete", got, want)
	}
}

// A workspace whose archives cannot be listed must not stop the workspaces after it either.
func TestAStoreFailureOnOneWorkspaceDoesNotAbortTheSweep(t *testing.T) {
	store := newMemoryGCStore()
	store.listErr = errors.New("postgres is unreachable")
	objects := newMemoryObjects()

	gc := newTestGC(t, ArchiveGCConfig{
		Enabled: true, UnconfirmedTTL: 24 * time.Hour,
		Archives: store,
		Workspaces: &memoryRetention{windows: []ArchiveRetentionWindow{
			{WorkspaceID: "ws-1", RetentionDays: 30},
			{WorkspaceID: "ws-2", RetentionDays: 30},
		}},
		Storage: objects,
	})

	sweep := gc.Sweep(context.Background())

	if sweep.Failed != 2 {
		t.Errorf("Failed = %d, want 2: both workspaces failed and both must be counted", sweep.Failed)
	}
	if status := gc.Status(); status.LastError == nil {
		t.Error("Status().LastError is nil after a sweep that could read no workspace")
	}
}

// The first sweep happens on start, not one interval later.
//
// With an hourly interval a lazy first tick is an hour of unenforced retention after every deploy,
// and on a relay that is restarted more often than the interval, retention is never enforced at
// all. The interval here is deliberately far longer than the test can run, so a sweep observed at
// all can only be the eager one.
func TestTheFirstSweepIsEager(t *testing.T) {
	store := newMemoryGCStore()
	store.addChunk(ArchiveChunk{ArchiveID: "a1", Index: 0, ObjectKey: "old/0", CreatedAt: ageMillis(48 * time.Hour)})
	objects := newMemoryObjects()

	// Signalled by the store's first read, not by the clock: NewArchiveGC reads the clock too, so
	// a clock-driven signal would fire at construction and prove nothing about Run. A channel
	// rather than a sleep -- the test finishes the moment the sweep touches the store.
	swept := make(chan struct{})
	var once sync.Once
	gc := newTestGC(t, ArchiveGCConfig{
		Enabled: true, UnconfirmedTTL: 24 * time.Hour, Interval: time.Hour,
		Archives: signallingGCStore{memoryGCStore: store, listed: func() { once.Do(func() { close(swept) }) }},
		Storage:  objects,
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() { defer close(done); gc.Run(ctx) }()

	select {
	case <-swept:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not sweep within 5s; the first sweep is waiting for the interval")
	}
	cancel()
	<-done

	if got := gc.Status().Sweeps; got == 0 {
		t.Error("Status().Sweeps is 0 after Run; the eager sweep did not complete")
	}
}

// Run on a disabled sweep returns rather than idling on a ticker, and touches nothing.
func TestRunDoesNothingWhileTheSweepIsDisabled(t *testing.T) {
	store := newMemoryGCStore()
	store.addChunk(ArchiveChunk{ArchiveID: "a1", Index: 0, ObjectKey: "old/0", CreatedAt: ageMillis(48 * time.Hour)})

	gc := newTestGC(t, ArchiveGCConfig{Interval: time.Millisecond, Archives: store, Storage: newMemoryObjects()})

	done := make(chan struct{})
	go func() { defer close(done); gc.Run(context.Background()) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return on a disabled sweep")
	}
	if store.calls != 0 {
		t.Errorf("the store was asked %d questions by a disabled Run, want 0", store.calls)
	}
}

// A sweep with no object store configured must not delete rows.
//
// The row is the only record of where the ciphertext went, so deleting it in a deployment that
// cannot reach the bucket turns every expiry into a permanent orphan. LoadConfig refuses that
// combination; this is the second half of the same rule, where it cannot be configured around.
func TestTheSweepRefusesToDeleteRowsWithNoObjectStore(t *testing.T) {
	store := newMemoryGCStore()
	store.addChunk(ArchiveChunk{ArchiveID: "a1", Index: 0, ObjectKey: "old/0", CreatedAt: ageMillis(48 * time.Hour)})

	_, err := NewArchiveGC(ArchiveGCConfig{
		Enabled: true, UnconfirmedTTL: 24 * time.Hour, Archives: store,
		Now: func() time.Time { return gcNow },
	})
	if err == nil {
		t.Fatal("NewArchiveGC accepted an enabled sweep with no object store")
	}
}

// The status the health route reads distinguishes the three answers an operator needs.
func TestTheSweepStatusReportsWhatHealthNeeds(t *testing.T) {
	store := newMemoryGCStore()
	gc := newTestGC(t, ArchiveGCConfig{
		Enabled: true, UnconfirmedTTL: 24 * time.Hour, Interval: time.Hour,
		Archives: store, Storage: newMemoryObjects(),
		Workspaces: &memoryRetention{},
	})

	before := gc.Status()
	if !before.Enabled {
		t.Error("Status().Enabled is false on an enabled sweep")
	}
	if !before.LastSweepAt.IsZero() {
		t.Error("Status().LastSweepAt is set before any sweep ran")
	}
	if before.StartedAt.IsZero() {
		t.Error("Status().StartedAt is zero; health measures its first budget from it")
	}
	if before.Interval != time.Hour {
		t.Errorf("Status().Interval = %v, want 1h", before.Interval)
	}

	gc.Sweep(context.Background())

	after := gc.Status()
	if after.LastSweepAt.IsZero() {
		t.Error("Status().LastSweepAt is zero after a clean sweep")
	}
	if after.LastError != nil {
		t.Errorf("Status().LastError = %v, want nil after a clean sweep", after.LastError)
	}
	if after.Sweeps != 1 {
		t.Errorf("Status().Sweeps = %d, want 1", after.Sweeps)
	}
}
