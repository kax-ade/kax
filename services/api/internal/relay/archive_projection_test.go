package relay

import (
	"context"
	"fmt"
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
// Mutation check: drop the `unwrapsCoverEpochs` gate in readContents and this goes red.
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

// **Org wraps do not count toward the projection gate.** A workspace manager is handed the org wraps
// for every epoch (Mechanism C), but opening one needs the org secret, which only a quorum ceremony
// reconstructs. A manager who is also a *grantee* keyed from a later epoch holds the projection's key
// through that grant -- so if the org wraps were allowed to satisfy the coverage check, that manager
// would read every earlier epoch's messages through the projection without the ceremony that
// break-glass recovery exists to require. Withholding it costs a real break-glass reader nothing they
// cannot get: the raw chunks are still listed, with the org wraps that open them.
//
// Mutation check: count org unwraps in `unwrapsCoverEpochs` and this goes red.
// Grants the caller selects by `grantMachineId`/`grantSessionId` cannot vouch for the projection.
// Their epoch numbers can match the archive's while their boxed keys belong to some other session, so
// a reader holding this archive's epoch-1 key could otherwise point the query at a session where they
// hold grants for epochs 0 and 1, pass the gate, and read epoch 0 through the projection.
//
// Mutation check: drop `callerChoseGrants` from the gate and this goes red.
func TestGrantsTheCallerSelectsCannotVouchForTheProjection(t *testing.T) {
	harness := newArchiveHarness(t, true)
	created := harness.createArchive(t, pointer(testMachine))
	archiveID, _ := created["id"].(string)
	harness.archives.chunks[archiveID] = map[int]ArchiveChunk{0: {
		ArchiveID: archiveID, Index: 0, KeyID: 1, ObjectKey: "ws/ws-1/sess/s-1/1-0.bin",
		Nonce: "n", Size: 9, Confirmed: true,
	}}
	row := harness.archives.archives[testSession]
	row.CurrentKeyID = 1
	harness.archives.archives[testSession] = row
	if status, body := registerProjection(t, harness, map[string]any{"revision": 1, "expectedKeyId": 1}); status != http.StatusOK {
		t.Fatalf("registering = %d %v", status, body)
	}
	if status, body := harness.call(t, http.MethodPut, "/archives/"+testSession+"/projections/1", testOwner,
		map[string]any{"nonce": "pn", "size": 42, "expectedKeyId": 1}); status != http.StatusOK {
		t.Fatalf("confirming = %d %v", status, body)
	}
	// Grants on an unrelated machine and session, for both epochs.
	other := "s-other"
	var grants []KeyGrant
	for _, e := range []int{0, 1} {
		epoch := e
		grants = append(grants, KeyGrant{
			Scope: "session", MachineID: "m-other", SessionID: &other, GranteeUserID: testAdmin,
			BoxedKey: fmt.Sprintf("other-boxed-%d", e), Nonce: "n", SenderPubKey: "p", KeyID: &epoch,
		})
	}
	harness.archives.grants["m-other\x00"+testAdmin] = grants
	// The grant machine must admit the caller: `/contents` consults no grants from a machine that does
	// not (#139), so an unknown one would leave this case with nothing to select.
	harness.store.fixture.Machines = append(harness.store.fixture.Machines,
		FixtureMachine{ID: "m-other", OwnerUserID: testOwner, WorkspaceID: testWorkspace, Shared: true})

	status, contents := harness.call(t, http.MethodGet,
		"/archives/"+testSession+"/contents?grantMachineId=m-other&grantSessionId="+other, testAdmin, nil)
	if status != http.StatusOK {
		t.Fatalf("GET contents = %d %v", status, contents)
	}
	// The premise: the caller-selected grants really did supply both epoch numbers.
	held := map[string]bool{}
	for _, raw := range contents["unwraps"].([]any) {
		entry, _ := raw.(map[string]any)
		held[fmt.Sprintf("%v@%v", entry["kind"], entry["keyId"])] = true
	}
	if !held["grant@0"] || !held["grant@1"] {
		t.Fatalf("the case needs grant@0 and grant@1 from the selected grants, got %v", held)
	}
	if _, present := contents["projection"]; present {
		t.Fatalf("a projection was vouched for by grants from another session: %v", contents["projection"])
	}
}

// A chunk confirmed under a later epoch does not raise what a reader of an *earlier* projection
// must hold: the projection was sealed with the history it had, which is epochs 0 to its own.
//
// Mutation check: add the confirmed chunks' epochs back into `projectionEpochs` and this goes red.
func TestALaterChunkDoesNotWithholdAnEarlierProjection(t *testing.T) {
	harness := newArchiveHarness(t, true)
	created := harness.createArchive(t, pointer(testMachine))
	archiveID, _ := created["id"].(string)
	if status, body := harness.call(t, http.MethodPost, "/archives/"+testSession+"/keywraps", testOwner,
		map[string]any{"keyId": 0, "recipient": "owner", "boxed": "boxed-0", "nonce": "n", "senderPublicKey": "p"}); status != http.StatusOK {
		t.Fatalf("depositing a wrap = %d %v", status, body)
	}
	if status, body := registerProjection(t, harness, map[string]any{"revision": 1, "expectedKeyId": 0}); status != http.StatusOK {
		t.Fatalf("registering = %d %v", status, body)
	}
	if status, body := harness.call(t, http.MethodPut, "/archives/"+testSession+"/projections/1", testOwner,
		map[string]any{"nonce": "pn", "size": 42, "expectedKeyId": 0}); status != http.StatusOK {
		t.Fatalf("confirming = %d %v", status, body)
	}
	// After the projection, the archive rotated and an epoch-1 chunk confirmed.
	harness.archives.chunks[archiveID] = map[int]ArchiveChunk{
		0: {ArchiveID: archiveID, Index: 0, KeyID: 0, ObjectKey: "ws/ws-1/sess/s-1/0-0.bin", Nonce: "n", Size: 9, Confirmed: true},
		1: {ArchiveID: archiveID, Index: 1, KeyID: 1, ObjectKey: "ws/ws-1/sess/s-1/1-1.bin", Nonce: "n", Size: 9, Confirmed: true},
	}
	_, contents := harness.call(t, http.MethodGet, "/archives/"+testSession+"/contents", testOwner, nil)
	if _, present := contents["projection"]; !present {
		t.Fatalf("an epoch-0 projection was withheld from its epoch-0 reader by a later chunk: %v", contents)
	}
}

func TestOrgWrapsDoNotLetAManagerSkipBreakGlassThroughTheProjection(t *testing.T) {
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
	// The workspace has org recovery: an org wrap for both epochs.
	for _, keyID := range []int{0, 1} {
		if status, body := harness.call(t, http.MethodPost, "/archives/"+testSession+"/keywraps", testAdmin,
			map[string]any{"keyId": keyID, "recipient": "org", "boxed": "org-boxed", "nonce": "n", "senderPublicKey": "p"}); status != http.StatusOK {
			t.Fatalf("depositing the org wrap at epoch %d = %d %v", keyID, status, body)
		}
	}
	// The manager was shared onto the session after the rotation: a grant for epoch 1 only.
	session := testSession
	epoch := 1
	harness.archives.grants[testMachine+"\x00"+testAdmin] = []KeyGrant{{
		Scope: "session", MachineID: testMachine, SessionID: &session, GranteeUserID: testAdmin,
		BoxedKey: "grant-boxed-1", Nonce: "n", SenderPubKey: "p", KeyID: &epoch,
	}}
	if status, body := registerProjection(t, harness, map[string]any{"revision": 1, "expectedKeyId": 1}); status != http.StatusOK {
		t.Fatalf("registering = %d %v", status, body)
	}
	if status, body := harness.call(t, http.MethodPut, "/archives/"+testSession+"/projections/1", testOwner,
		map[string]any{"nonce": "pn", "size": 42, "expectedKeyId": 1}); status != http.StatusOK {
		t.Fatalf("confirming = %d %v", status, body)
	}

	status, contents := harness.call(t, http.MethodGet, "/archives/"+testSession+"/contents", testAdmin, nil)
	if status != http.StatusOK {
		t.Fatalf("GET contents = %d %v", status, contents)
	}
	// The premise, asserted so a fixture change cannot make this pass vacuously: the manager really
	// does hold a grant for the projection's epoch and org material for the earlier one.
	kinds := map[string]bool{}
	for _, raw := range contents["unwraps"].([]any) {
		entry, _ := raw.(map[string]any)
		kinds[fmt.Sprintf("%v@%v", entry["kind"], entry["keyId"])] = true
	}
	if !kinds["grant@1"] || !kinds["org@0"] || kinds["grant@0"] {
		t.Fatalf("unexpected unwrap material %v: the case needs grant@1 and org@0 and no grant@0", kinds)
	}
	if _, present := contents["projection"]; present {
		t.Fatalf("a manager without the epoch-0 grant was handed the projection on the strength of an "+
			"org wrap it cannot open without the ceremony: %v", contents["projection"])
	}
	if chunks, _ := contents["chunks"].([]any); len(chunks) != 1 {
		t.Fatalf("the chunks must still be listed for the break-glass path: %v", contents["chunks"])
	}
}

// The coverage rule, case by case. Pure break-glass keeps the projection -- with no personal material,
// the only key for its epoch is an org wrap, so reading it already needs the ceremony -- and so does
// complete personal material. Mixed material does not.
// An epoch whose chunks never confirmed still contributed to the projection, so a caller keyed only
// from a later epoch is refused it even though every *confirmed* chunk is one it can open.
//
// Mutation check: start `projectionEpochs` at its own epoch rather than 0 and this goes red.
func TestAProjectionIsWithheldWhenAnUnconfirmedEarlierEpochFedIt(t *testing.T) {
	harness := newArchiveHarness(t, true)
	created := harness.createArchive(t, pointer(testMachine))
	archiveID, _ := created["id"].(string)
	// Epoch 0's run never confirmed a chunk; only epoch 1's did.
	harness.archives.chunks[archiveID] = map[int]ArchiveChunk{0: {
		ArchiveID: archiveID, Index: 0, KeyID: 1, ObjectKey: "ws/ws-1/sess/s-1/1-0.bin",
		Nonce: "n", Size: 9, Confirmed: true,
	}}
	row := harness.archives.archives[testSession]
	row.CurrentKeyID = 1
	harness.archives.archives[testSession] = row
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
	_, contents := harness.call(t, http.MethodGet, "/archives/"+testSession+"/contents", testOwner, nil)
	if _, present := contents["projection"]; present {
		t.Fatalf("a projection fed by an unconfirmed epoch-0 run went to a caller without epoch 0: %v", contents["projection"])
	}
	if chunks, _ := contents["chunks"].([]any); len(chunks) != 1 {
		t.Fatalf("the confirmed chunk must still be listed: %v", contents["chunks"])
	}

	// With the epoch-0 wrap deposited too, the same caller gets it back.
	if status, body := harness.call(t, http.MethodPost, "/archives/"+testSession+"/keywraps", testOwner,
		map[string]any{"keyId": 0, "recipient": "owner", "boxed": "boxed-0", "nonce": "n", "senderPublicKey": "p"}); status != http.StatusOK {
		t.Fatalf("depositing a wrap = %d %v", status, body)
	}
	_, contents = harness.call(t, http.MethodGet, "/archives/"+testSession+"/contents", testOwner, nil)
	if _, present := contents["projection"]; !present {
		t.Fatalf("a caller holding every epoch's key was refused the projection: %v", contents)
	}
}

func TestTheProjectionGateScoresPersonalAndOrgMaterialSeparately(t *testing.T) {
	wrap := func(kind string, keyID int) archiveUnwrap { return archiveUnwrap{Kind: kind, KeyID: keyID} }
	for _, tc := range []struct {
		name    string
		unwraps []archiveUnwrap
		want    bool
	}{
		{"owner wraps for every epoch", []archiveUnwrap{wrap("owner", 0), wrap("owner", 1)}, true},
		{"grants for every epoch", []archiveUnwrap{wrap("grant", 0), wrap("grant", 1)}, true},
		{"owner wraps for every epoch beside org wraps", []archiveUnwrap{wrap("owner", 0), wrap("owner", 1), wrap("org", 0), wrap("org", 1)}, true},
		{"org wraps alone, for every epoch", []archiveUnwrap{wrap("org", 0), wrap("org", 1)}, true},
		{"a later grant beside earlier org wraps", []archiveUnwrap{wrap("grant", 1), wrap("org", 0), wrap("org", 1)}, false},
		{"a later grant alone", []archiveUnwrap{wrap("grant", 1)}, false},
		{"org wraps that miss an epoch", []archiveUnwrap{wrap("org", 1)}, false},
		{"nothing at all", nil, false},
	} {
		if got := unwrapsCoverEpochs(tc.unwraps, projectionEpochs(1)); got != tc.want {
			t.Errorf("%s: unwrapsCoverEpochs = %v, want %v", tc.name, got, tc.want)
		}
	}
	// No confirmed chunks still leaves epochs 0..projection for the projection to hold history
	// from, so holding nothing is no longer a pass.
	if unwrapsCoverEpochs(nil, projectionEpochs(0)) {
		t.Error("a projection was granted to a caller holding no key for its own epoch")
	}
}

// The other half: a manager who is the archive's *owner* keeps the projection, because the owner wraps
// cover every epoch on their own -- the org material beside them is not what satisfies the gate.
func TestAnOwnerWhoIsAlsoAManagerKeepsTheProjection(t *testing.T) {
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
	for _, keyID := range []int{0, 1} {
		for _, recipient := range []string{"owner", "org"} {
			caller := testOwner
			if recipient == "org" {
				caller = testAdmin
			}
			if status, body := harness.call(t, http.MethodPost, "/archives/"+testSession+"/keywraps", caller,
				map[string]any{"keyId": keyID, "recipient": recipient, "boxed": recipient, "nonce": "n", "senderPublicKey": "p"}); status != http.StatusOK {
				t.Fatalf("depositing the %s wrap at epoch %d = %d %v", recipient, keyID, status, body)
			}
		}
	}
	if status, body := registerProjection(t, harness, map[string]any{"revision": 1, "expectedKeyId": 1}); status != http.StatusOK {
		t.Fatalf("registering = %d %v", status, body)
	}
	if status, body := harness.call(t, http.MethodPut, "/archives/"+testSession+"/projections/1", testOwner,
		map[string]any{"nonce": "pn", "size": 42, "expectedKeyId": 1}); status != http.StatusOK {
		t.Fatalf("confirming = %d %v", status, body)
	}
	_, contents := harness.call(t, http.MethodGet, "/archives/"+testSession+"/contents", testOwner, nil)
	if _, present := contents["projection"]; !present {
		t.Fatalf("an owner whose owner wraps open every epoch lost the projection: %v", contents)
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
			// The caller holds the projection's epoch: the gate withholds it from one who does not.
			if status, body := harness.call(t, http.MethodPost, "/archives/"+testSession+"/keywraps", testOwner,
				map[string]any{"keyId": 0, "recipient": "owner", "boxed": "boxed-0", "nonce": "n", "senderPublicKey": "p"}); status != http.StatusOK {
				t.Fatalf("depositing a wrap = %d %v", status, body)
			}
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
