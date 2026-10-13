package relay

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"
)

// The portable-transcript routes (migration 00022): one sealed object per revision, registered,
// uploaded and confirmed exactly as a chunk is, and handed back by the contents route *beside* the
// chunks -- never among them, because the chunks are the vendor's transcript reassembled by
// concatenation and every reader already shipped does exactly that.

func registerProjection(t *testing.T, harness *archiveHarness, body map[string]any) (int, map[string]any) {
	t.Helper()
	return harness.call(t, http.MethodPost, "/archives/"+testSession+"/projections", testOwner, body)
}

// The round trip: register, confirm, and the contents route hands it back with an unwrap for its
// epoch -- while `chunks` stays exactly the raw transcript.
//
// Mutation check: drop the `Projection` field from readContents' response and the "projection"
// assertions go red; drop `withKeyID` and the epoch-1 unwrap assertion does.
func TestAProjectionIsRegisteredConfirmedAndHandedBackBesideTheChunks(t *testing.T) {
	harness := newArchiveHarness(t, true)
	created := harness.createArchive(t, pointer(testMachine))
	archiveID, _ := created["id"].(string)
	if _, present := created["projectionRevision"]; present {
		t.Fatalf("a new archive advertised a projection revision: %v", created)
	}

	// The raw transcript was written under epoch 0; the projection is sealed after a rotation to
	// epoch 1, so its unwrap is one the chunks alone would never have asked for.
	harness.archives.chunks[archiveID] = map[int]ArchiveChunk{0: {
		ArchiveID: archiveID, Index: 0, KeyID: 0, ObjectKey: "ws/ws-1/sess/s-1/0-0.bin",
		Nonce: "n", Size: 9, Confirmed: true,
	}}
	row := harness.archives.archives[testSession]
	row.CurrentKeyID = 1
	harness.archives.archives[testSession] = row
	for _, keyID := range []int{0, 1} {
		status, body := harness.call(t, http.MethodPost, "/archives/"+testSession+"/keywraps", testOwner,
			map[string]any{"keyId": keyID, "recipient": "owner", "boxed": "boxed-" + string(rune('0'+keyID)),
				"nonce": "n", "senderPublicKey": "p"})
		if status != http.StatusOK {
			t.Fatalf("depositing a wrap = %d %v", status, body)
		}
	}

	status, registered := registerProjection(t, harness, map[string]any{"revision": 1, "expectedKeyId": 1})
	if status != http.StatusOK {
		t.Fatalf("registering a projection = %d %v", status, registered)
	}
	if key, _ := registered["objectKey"].(string); key != "ws/ws-1/sess/s-1/p1-1.bin" {
		t.Fatalf("the projection addressed %q", key)
	}
	if registered["keyId"] != float64(1) || registered["revision"] != float64(1) {
		t.Fatalf("registration = %v", registered)
	}
	if !isChunkObjectKey(registered["objectKey"].(string)) {
		t.Fatalf("the orphan audit would not recognise %q as this build's", registered["objectKey"])
	}

	// Unconfirmed, it is not handed out.
	_, contents := harness.call(t, http.MethodGet, "/archives/"+testSession+"/contents", testOwner, nil)
	if _, present := contents["projection"]; present {
		t.Fatalf("an unconfirmed projection was handed out: %v", contents["projection"])
	}

	status, confirmed := harness.call(t, http.MethodPut, "/archives/"+testSession+"/projections/1", testOwner,
		map[string]any{"nonce": "pn", "size": 42, "expectedKeyId": 1})
	if status != http.StatusOK || confirmed["confirmed"] != true {
		t.Fatalf("confirming = %d %v", status, confirmed)
	}

	status, contents = harness.call(t, http.MethodGet, "/archives/"+testSession+"/contents", testOwner, nil)
	if status != http.StatusOK {
		t.Fatalf("GET contents = %d %v", status, contents)
	}
	projection, _ := contents["projection"].(map[string]any)
	if projection == nil {
		t.Fatalf("no projection in %v", contents)
	}
	if projection["revision"] != float64(1) || projection["keyId"] != float64(1) ||
		projection["nonce"] != "pn" || projection["size"] != float64(42) {
		t.Fatalf("projection = %v", projection)
	}
	if want := "/cadre-archives/ws/ws-1/sess/s-1/p1-1.bin"; pathOf(t, projection["getUrl"].(string)) != want {
		t.Fatalf("the projection GET addresses %q", pathOf(t, projection["getUrl"].(string)))
	}
	chunks, _ := contents["chunks"].([]any)
	if len(chunks) != 1 {
		t.Fatalf("the projection leaked into chunks: %v", chunks)
	}
	boxed := []string{}
	for _, raw := range contents["unwraps"].([]any) {
		entry, _ := raw.(map[string]any)
		if entry["kind"] == "owner" {
			boxed = append(boxed, entry["boxed"].(string))
		}
	}
	if strings.Join(boxed, ",") != "boxed-0,boxed-1" {
		t.Fatalf("owner unwraps = %v, want the chunks' epoch and the projection's", boxed)
	}

	// The archive read says which revision is newest, so a resuming daemon seals the next one.
	_, info := harness.call(t, http.MethodGet, "/archives/"+testSession, testOwner, nil)
	if info["projectionRevision"] != float64(1) {
		t.Fatalf("projectionRevision = %v", info["projectionRevision"])
	}
}

// A caller whose unwraps do not open every chunk's epoch is not handed the projection: it is sealed
// under the newest epoch and holds the whole history, so handing it over would let a reader keyed
// from a later epoch read the earlier ones. The chunks it can open are still returned.
//
// Mutation check: drop the `unwrapsCoverChunks` gate in readContents and this goes red.
func TestAProjectionIsWithheldFromACallerMissingAnEarlierEpoch(t *testing.T) {
	harness := newArchiveHarness(t, true)
	created := harness.createArchive(t, pointer(testMachine))
	archiveID, _ := created["id"].(string)
	harness.archives.chunks[archiveID] = map[int]ArchiveChunk{0: {
		ArchiveID: archiveID, Index: 0, KeyID: 0, ObjectKey: "ws/ws-1/sess/s-1/0-0.bin",
		Nonce: "n", Size: 9, Confirmed: true,
	}}
	row := harness.archives.archives[testSession]
	row.CurrentKeyID = 1
	harness.archives.archives[testSession] = row
	// Only the epoch-1 wrap exists: this caller cannot open the epoch-0 chunk.
	if status, body := harness.call(t, http.MethodPost, "/archives/"+testSession+"/keywraps", testOwner,
		map[string]any{"keyId": 1, "recipient": "owner", "boxed": "boxed-1", "nonce": "n", "senderPublicKey": "p"}); status != http.StatusOK {
		t.Fatalf("depositing a wrap = %d %v", status, body)
	}
	if status, body := registerProjection(t, harness, map[string]any{"revision": 1, "expectedKeyId": 1}); status != http.StatusOK {
		t.Fatalf("registering = %d %v", status, body)
	}
	if status, body := harness.call(t, http.MethodPut, "/archives/"+testSession+"/projections/1", testOwner,
		map[string]any{"nonce": "pn", "size": 42, "expectedKeyId": 1}); status != http.StatusOK {
		t.Fatalf("confirming = %d %v", status, body)
	}

	status, contents := harness.call(t, http.MethodGet, "/archives/"+testSession+"/contents", testOwner, nil)
	if status != http.StatusOK {
		t.Fatalf("GET contents = %d %v", status, contents)
	}
	if _, present := contents["projection"]; present {
		t.Fatalf("a projection was handed to a caller without the epoch-0 key: %v", contents["projection"])
	}
	if chunks, _ := contents["chunks"].([]any); len(chunks) != 1 {
		t.Fatalf("the chunks must still be listed: %v", contents["chunks"])
	}
}

func TestTheProjectionRoutesRefuseWhatTheChunkRoutesRefuse(t *testing.T) {
	t.Run("a confirmed revision is immutable", func(t *testing.T) {
		harness := newArchiveHarness(t, true)
		harness.createArchive(t, pointer(testMachine))
		if status, _ := registerProjection(t, harness, map[string]any{"revision": 1}); status != http.StatusOK {
			t.Fatalf("register = %d", status)
		}
		if status, _ := harness.call(t, http.MethodPut, "/archives/"+testSession+"/projections/1", testOwner,
			map[string]any{"nonce": "n", "size": 3}); status != http.StatusOK {
			t.Fatalf("confirm = %d", status)
		}
		status, body := registerProjection(t, harness, map[string]any{"revision": 1})
		if status != http.StatusConflict || body["code"] != "projection_already_confirmed" {
			t.Fatalf("re-registering a confirmed revision = %d %v", status, body)
		}
	})

	t.Run("a stale epoch is refused", func(t *testing.T) {
		harness := newArchiveHarness(t, true)
		harness.createArchive(t, pointer(testMachine))
		status, body := registerProjection(t, harness, map[string]any{"revision": 1, "expectedKeyId": 3})
		if status != http.StatusConflict || body["code"] != "key_epoch_changed" {
			t.Fatalf("a stale expectedKeyId = %d %v", status, body)
		}
	})

	t.Run("revision zero, a missing revision and a null one are bad requests", func(t *testing.T) {
		harness := newArchiveHarness(t, true)
		harness.createArchive(t, pointer(testMachine))
		for _, body := range []map[string]any{{"revision": 0}, {}, {"revision": nil}, {"revision": 1.5}} {
			if status, _ := registerProjection(t, harness, body); status != http.StatusBadRequest {
				t.Errorf("%v = %d, want 400", body, status)
			}
		}
		if status, _ := harness.call(t, http.MethodPut, "/archives/"+testSession+"/projections/0", testOwner,
			map[string]any{"nonce": "n", "size": 3}); status != http.StatusBadRequest {
			t.Errorf("confirming revision 0 = %d, want 400", status)
		}
	})

	t.Run("a stranger cannot register one", func(t *testing.T) {
		harness := newArchiveHarness(t, true)
		harness.createArchive(t, pointer(testMachine))
		status, _ := harness.call(t, http.MethodPost, "/archives/"+testSession+"/projections", testStranger,
			map[string]any{"revision": 1})
		if status != http.StatusForbidden && status != http.StatusNotFound {
			t.Fatalf("a stranger's registration = %d", status)
		}
	})

	t.Run("a superseded writer is fenced", func(t *testing.T) {
		harness := newArchiveHarness(t, true)
		harness.createArchive(t, pointer(testMachine))
		harness.claim(t, 2, "writer-b")
		status, body := registerProjection(t, harness,
			map[string]any{"revision": 1, "fenceEpoch": 1, "writerId": "writer-a"})
		if status != http.StatusConflict || body["code"] != "identity_fenced" {
			t.Fatalf("a fenced projection registration = %d %v", status, body)
		}
	})

	t.Run("no object store, no projection URL", func(t *testing.T) {
		harness := newArchiveHarness(t, false)
		status, _ := registerProjection(t, harness, map[string]any{"revision": 1})
		if status != http.StatusConflict {
			t.Fatalf("registering with no storage = %d", status)
		}
	})
}

// An archive written before portable history has no projection, and its contents carry no
// `projection` member at all -- not a null, which the schema's `.optional()` would refuse.
func TestAnArchiveWithoutAProjectionOmitsTheMember(t *testing.T) {
	harness := newArchiveHarness(t, true)
	harness.createArchive(t, pointer(testMachine))
	_, _, raw := harness.callRaw(t, http.MethodGet, "/archives/"+testSession+"/contents", testOwner, nil)
	if strings.Contains(string(raw), "projection") {
		t.Fatalf("contents mention a projection: %s", raw)
	}
}

// `coversBytes` survives the round trip, and an unknown coverage stays **unknown** rather than
// becoming zero -- reporting zero would tell a browser the projection covers nothing and send it to
// the raw reader for an archive that is perfectly current.
func TestProjectionCoverageIsReportedOrOmittedButNeverZero(t *testing.T) {
	for _, tc := range []struct {
		name     string
		register map[string]any
		want     any
	}{
		{"a reported coverage is carried", map[string]any{"revision": 1, "coversBytes": 4096}, float64(4096)},
		{"an absent coverage is omitted", map[string]any{"revision": 1}, nil},
		{"an explicit zero is omitted too", map[string]any{"revision": 1, "coversBytes": 0}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			harness := newArchiveHarness(t, true)
			harness.createArchive(t, pointer(testMachine))
			if status, body := registerProjection(t, harness, tc.register); status != http.StatusOK {
				t.Fatalf("register = %d %v", status, body)
			}
			if status, body := harness.call(t, http.MethodPut, "/archives/"+testSession+"/projections/1", testOwner,
				map[string]any{"nonce": "n", "size": 8}); status != http.StatusOK {
				t.Fatalf("confirm = %d %v", status, body)
			}
			_, contents := harness.call(t, http.MethodGet, "/archives/"+testSession+"/contents", testOwner, nil)
			projection, _ := contents["projection"].(map[string]any)
			if projection == nil {
				t.Fatalf("no projection in %v", contents)
			}
			got, present := projection["coversBytes"]
			if tc.want == nil {
				if present {
					t.Fatalf("coversBytes = %v, want the member omitted", got)
				}
				return
			}
			if got != tc.want {
				t.Fatalf("coversBytes = %v, want %v", got, tc.want)
			}
		})
	}
}

// A negative or fractional coverage is a bad request, as every other bounded counter is.
func TestAProjectionCoverageThatIsNotACountIsRefused(t *testing.T) {
	harness := newArchiveHarness(t, true)
	harness.createArchive(t, pointer(testMachine))
	for _, covers := range []any{-1, 1.5, "4096", nil} {
		status, _ := registerProjection(t, harness, map[string]any{"revision": 1, "coversBytes": covers})
		if status != http.StatusBadRequest {
			t.Errorf("coversBytes %#v = %d, want 400", covers, status)
		}
	}
}

// An abandoned projection slot is swept by the **unconfirmed** sweep, not left to the archive's
// expiry: a register whose confirm never landed leaves an object no reader is ever handed and no
// other sweep can address, so on a workspace with retention disabled it would leak forever.
func TestTheUnconfirmedSweepCollectsAbandonedProjections(t *testing.T) {
	store := newMemoryGCStore()
	store.addArchive(SessionArchive{ID: "a-1", WorkspaceID: "ws-1", UpdatedAt: gcNow.UnixMilli()})
	store.projections["a-1"] = []ArchiveProjection{
		{ArchiveID: "a-1", Revision: 1, ObjectKey: "ws/ws-1/sess/s/p0-1.bin", CreatedAt: ageMillis(72 * time.Hour)},
		{ArchiveID: "a-1", Revision: 2, ObjectKey: "ws/ws-1/sess/s/p0-2.bin", CreatedAt: ageMillis(time.Minute)},
		{ArchiveID: "a-1", Revision: 3, ObjectKey: "ws/ws-1/sess/s/p0-3.bin", CreatedAt: ageMillis(72 * time.Hour), Confirmed: true},
	}
	objects := newMemoryObjects()
	gc := newTestGC(t, ArchiveGCConfig{
		Enabled: true, UnconfirmedTTL: 24 * time.Hour, Archives: store, Storage: objects,
	})
	gc.Sweep(context.Background())

	if got := strings.Join(objects.deletedKeys(), ","); got != "ws/ws-1/sess/s/p0-1.bin" {
		t.Fatalf("deleted %q, want exactly the abandoned revision's object", got)
	}
	left := store.projections["a-1"]
	if len(left) != 2 {
		t.Fatalf("revisions left = %v, want the fresh one and the confirmed one", left)
	}
	for _, projection := range left {
		if projection.Revision == 1 {
			t.Fatalf("the abandoned revision's row survived: %v", left)
		}
	}
}

// A slot confirmed between the listing and the delete keeps its row -- the compare-and-delete the
// SQL performs, which is archive_pgstore_test.go's subject against a real server. Here the store has
// already excluded the confirmed row from the listing, so what this pins is the *listing* half: a
// confirmed revision is never a candidate, however old it is.
func TestTheUnconfirmedProjectionScanSkipsConfirmedRevisions(t *testing.T) {
	store := newMemoryGCStore()
	store.projections["a-1"] = []ArchiveProjection{{
		ArchiveID: "a-1", Revision: 1, ObjectKey: "ws/ws-1/sess/s/p0-1.bin",
		CreatedAt: ageMillis(72 * time.Hour), Confirmed: true,
	}}
	stale, err := store.ListUnconfirmedProjectionsOlderThan(context.Background(), gcNow.Add(-24*time.Hour), 10)
	if err != nil {
		t.Fatalf("ListUnconfirmedProjectionsOlderThan: %v", err)
	}
	if len(stale) != 0 {
		t.Fatalf("a confirmed revision was listed as abandoned: %v", stale)
	}
}

// The retention sweep deletes an archive's projection objects with its chunks, before the row
// whose cascade would leave them unaddressable.
//
// Mutation check: drop the projection loop from expireArchive and the deleted-keys assertion goes
// red -- the archive row still goes, and the projection object is then referenced by nothing.
func TestTheRetentionSweepDeletesProjectionObjects(t *testing.T) {
	store := newMemoryGCStore()
	store.addArchive(SessionArchive{ID: "a-1", WorkspaceID: "ws-1", UpdatedAt: ageMillis(90 * 24 * time.Hour)})
	store.addChunk(ArchiveChunk{ArchiveID: "a-1", Index: 0, ObjectKey: "ws/ws-1/sess/s/0-0.bin", Confirmed: true})
	store.projections["a-1"] = []ArchiveProjection{
		{ArchiveID: "a-1", Revision: 1, ObjectKey: "ws/ws-1/sess/s/p0-1.bin", Confirmed: true},
	}
	objects := newMemoryObjects()
	gc := newTestGC(t, ArchiveGCConfig{
		Enabled: true, UnconfirmedTTL: 24 * time.Hour, Archives: store,
		Workspaces: &memoryRetention{windows: []ArchiveRetentionWindow{{WorkspaceID: "ws-1", RetentionDays: 1}}},
		Storage:    objects,
	})
	gc.Sweep(context.Background())

	if got := strings.Join(objects.deletedKeys(), ","); got != "ws/ws-1/sess/s/0-0.bin,ws/ws-1/sess/s/p0-1.bin" {
		t.Fatalf("deleted %q, want the chunk and the projection object", got)
	}
	if ids := store.archiveIDs(); len(ids) != 0 {
		t.Fatalf("the archive survived: %v", ids)
	}
}
