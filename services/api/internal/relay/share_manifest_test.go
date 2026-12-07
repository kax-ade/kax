package relay

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// Fixed deterministic Ed25519 seed (32 bytes of 0x07) used as a cross-language golden vector
// across Go (`share_manifest_test.go`), Rust (`cadre-forwarder/src/share_manifest.rs`), and
// TypeScript (`packages/client/src/crypto/share-manifest.test.ts`).
func goldenOwnerKeypair() (ed25519.PublicKey, ed25519.PrivateKey) {
	seed := make([]byte, ed25519.SeedSize)
	for i := range seed {
		seed[i] = 0x07
	}
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)
	return pub, priv
}

func goldenShareePubKey() string {
	seed := make([]byte, ed25519.SeedSize)
	for i := range seed {
		seed[i] = 0x11
	}
	pub := ed25519.NewKeyFromSeed(seed).Public().(ed25519.PublicKey)
	return base64.StdEncoding.EncodeToString(pub)
}

func signManifestForTest(t *testing.T, priv ed25519.PrivateKey, body ShareManifestBody) SignedShareManifest {
	t.Helper()
	canonical, err := CanonicalShareManifestBytes(body)
	if err != nil {
		t.Fatalf("CanonicalShareManifestBytes: %v", err)
	}
	sig := ed25519.Sign(priv, canonical)
	return SignedShareManifest{
		Manifest: body,
		Sig:      base64.StdEncoding.EncodeToString(sig),
	}
}

func TestShareManifestCanonicalBytesGoldenVector(t *testing.T) {
	pub, priv := goldenOwnerKeypair()
	ownerUPK := base64.StdEncoding.EncodeToString(pub)
	shareeUPK := goldenShareePubKey()

	body := ShareManifestBody{
		MachineID:   "m-1",
		OwnerUserID: "u-owner",
		OwnerUPK:    ownerUPK,
		Version:     1,
		IssuedAt:    "2026-12-08T00:00:00.000Z",
		Entries: []ShareManifestEntry{
			{UserID: "u-sharee", Role: ShareObserver, UPK: shareeUPK},
		},
	}
	canonical, err := CanonicalShareManifestBytes(body)
	if err != nil {
		t.Fatalf("CanonicalShareManifestBytes: %v", err)
	}
	want := `cadre-share-manifest:v1:{"machineId":"m-1","ownerUserId":"u-owner","ownerUpk":"` +
		ownerUPK + `","version":1,"issuedAt":"2026-12-08T00:00:00.000Z","entries":[{"userId":"u-sharee","role":"observer","upk":"` +
		shareeUPK + `"}]}`
	if string(canonical) != want {
		t.Fatalf("canonical bytes mismatch:\ngot:  %s\nwant: %s", canonical, want)
	}
	signed := signManifestForTest(t, priv, body)
	if err := VerifyShareManifest(signed, "m-1", "u-owner", ownerUPK); err != nil {
		t.Fatalf("VerifyShareManifest rejected golden vector: %v", err)
	}
	// Pin exact golden ownerUpk, shareeUpk and signature so TS, Rust, and Go assert the identical bytes.
	const wantOwnerUPK = "6kpsY+KcUgq+9VB7Ey7F+ZVHdq6+vnuSQh7qaRRG0iw="
	const wantShareeUPK = "0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc="
	const wantSig = "UcRSqpvMCSVEOWeQWfVPPin63ctfxrQkgtTzjoKXIv545xzQ1U/S3/64Ocj23g5GWg69ODABp9Rqh+CxB7msBg=="
	if ownerUPK != wantOwnerUPK || shareeUPK != wantShareeUPK || signed.Sig != wantSig {
		t.Fatalf("golden vector drifted:\nownerUpk=%s\nshareeUpk=%s\nsig=%s", ownerUPK, shareeUPK, signed.Sig)
	}
}

func TestShareManifestRoutesEndToEnd(t *testing.T) {
	ownerPub, ownerPriv := goldenOwnerKeypair()
	ownerUPK := base64.StdEncoding.EncodeToString(ownerPub)
	shareeUPK := goldenShareePubKey()

	fixture := machineFixture()
	fixture.Machines[0].WorkspacePrivate = true
	for i := range fixture.Users {
		switch fixture.Users[i].ID {
		case testOwner:
			fixture.Users[i].RecoveryPublicKey = ownerUPK
		case "u-viewer":
			fixture.Users[i].RecoveryPublicKey = shareeUPK
		}
	}
	store := NewFixtureStore(fixture)
	harness := &machineHarness{
		store:    store,
		registry: store.Registry(),
		grants:   newMemoryArchives(),
		live:     &fakeLiveness{up: map[string]bool{}, adverts: map[string]MachineAdvertisement{}},
		announce: &recordingAnnouncer{},
	}
	routes, err := NewMachineRoutes(MachineConfig{
		Store: store, Sessions: store.Registry(), Grants: harness.grants,
		Fences: store.Registry(), Writes: store.Registry(), Verifier: tokenAsPrincipal{},
		Liveness: harness.live, Announce: harness.announce,
		Ice:    IceConfig{},
		Logger: slog.New(slog.DiscardHandler),
		Now:    func() time.Time { return time.Unix(1_700_000_000, 0).UTC() },
	})
	if err != nil {
		t.Fatalf("NewMachineRoutes: %v", err)
	}
	harness.deps = routes.deps
	mux := http.NewServeMux()
	routes.register(mux)
	harness.server = httptest.NewServer(mux)
	t.Cleanup(harness.server.Close)

	// Before any upload: GET returns 404 for owner and self-machine, 401 for non-owner.
	if got := harness.call(t, http.MethodGet, "/machines/"+testMachine+"/share-manifest", testOwner, nil); got.Status != http.StatusNotFound {
		t.Fatalf("GET before upload answered %d, want 404: %s", got.Status, got.Body)
	}
	if got := harness.call(t, http.MethodGet, "/machines/"+testMachine+"/share-manifest", "machine:"+testMachine, nil); got.Status != http.StatusNotFound {
		t.Fatalf("self-machine GET before upload answered %d, want 404: %s", got.Status, got.Body)
	}
	if got := harness.call(t, http.MethodGet, "/machines/"+testMachine+"/share-manifest", testStranger, nil); got.Status != http.StatusUnauthorized {
		t.Fatalf("stranger GET answered %d, want 401: %s", got.Status, got.Body)
	}

	// Upload valid v1 manifest.
	v1 := signManifestForTest(t, ownerPriv, ShareManifestBody{
		MachineID:   testMachine,
		OwnerUserID: testOwner,
		OwnerUPK:    ownerUPK,
		Version:     1,
		IssuedAt:    "2026-12-08T00:00:00.000Z",
		Entries: []ShareManifestEntry{
			{UserID: "u-viewer", Role: ShareObserver, UPK: shareeUPK},
		},
	})
	if got := harness.call(t, http.MethodPut, "/machines/"+testMachine+"/share-manifest", testOwner, v1); got.Status != http.StatusOK {
		t.Fatalf("PUT v1 answered %d, want 200: %s", got.Status, got.Body)
	}
	// Verify uplink received share.manifest announcement.
	announced := harness.announce.seen(machineShareManifestEvent)
	if len(announced) != 1 || announced[0].MachineID != testMachine {
		t.Fatalf("expected share.manifest uplink announcement, got %+v", announced)
	}

	// Non-owner cannot PUT.
	if got := harness.call(t, http.MethodPut, "/machines/"+testMachine+"/share-manifest", testAdmin, v1); got.Status != http.StatusUnauthorized {
		t.Fatalf("non-owner PUT answered %d, want 401: %s", got.Status, got.Body)
	}

	// Self-machine and owner can GET the stored manifest.
	got := harness.call(t, http.MethodGet, "/machines/"+testMachine+"/share-manifest", "machine:"+testMachine, nil)
	if got.Status != http.StatusOK {
		t.Fatalf("GET v1 answered %d, want 200: %s", got.Status, got.Body)
	}
	var loaded SignedShareManifest
	if err := json.Unmarshal([]byte(got.Body), &loaded); err != nil {
		t.Fatalf("decoding GET response: %v", err)
	}
	if loaded.Manifest.Version != 1 || len(loaded.Manifest.Entries) != 1 || loaded.Manifest.Entries[0].UserID != "u-viewer" {
		t.Fatalf("unexpected loaded manifest: %+v", loaded)
	}

	// GET /machines/{id}/permissions reports trustMode: "private", shareManifest, and user upk.
	permsRes := harness.call(t, http.MethodGet, "/machines/"+testMachine+"/permissions", testOwner, nil)
	if permsRes.Status != http.StatusOK {
		t.Fatalf("GET permissions answered %d: %s", permsRes.Status, permsRes.Body)
	}
	var perms machinePermissionsResponse
	if err := json.Unmarshal([]byte(permsRes.Body), &perms); err != nil {
		t.Fatalf("decoding permissions: %v", err)
	}
	if perms.TrustMode != "private" {
		t.Fatalf("permissions.trustMode = %q, want private", perms.TrustMode)
	}
	if perms.ShareManifest == nil || perms.ShareManifest.Manifest.Version != 1 {
		t.Fatalf("permissions.shareManifest = %+v, want v1", perms.ShareManifest)
	}
	var sawViewerUPK bool
	for _, u := range perms.Users {
		if u.UserID == "u-viewer" && u.UPK == shareeUPK {
			sawViewerUPK = true
		}
	}
	if !sawViewerUPK {
		t.Fatalf("permissions.users missing u-viewer's upk: %+v", perms.Users)
	}

	// Idempotent retry of identical v1 succeeds.
	if got := harness.call(t, http.MethodPut, "/machines/"+testMachine+"/share-manifest", testOwner, v1); got.Status != http.StatusOK {
		t.Fatalf("idempotent retry of v1 answered %d, want 200: %s", got.Status, got.Body)
	}

	// Conflicting v1 (different content, same version) is refused with 409.
	v1Conflict := signManifestForTest(t, ownerPriv, ShareManifestBody{
		MachineID:   testMachine,
		OwnerUserID: testOwner,
		OwnerUPK:    ownerUPK,
		Version:     1,
		IssuedAt:    "2026-12-08T00:01:00.000Z",
		Entries:     []ShareManifestEntry{},
	})
	if got := harness.call(t, http.MethodPut, "/machines/"+testMachine+"/share-manifest", testOwner, v1Conflict); got.Status != http.StatusConflict {
		t.Fatalf("conflicting v1 answered %d, want 409: %s", got.Status, got.Body)
	}

	// Upload v2 revoking u-viewer (omission revokes).
	v2 := signManifestForTest(t, ownerPriv, ShareManifestBody{
		MachineID:   testMachine,
		OwnerUserID: testOwner,
		OwnerUPK:    ownerUPK,
		Version:     2,
		IssuedAt:    "2026-12-08T00:02:00.000Z",
		Entries:     []ShareManifestEntry{},
	})
	if got := harness.call(t, http.MethodPut, "/machines/"+testMachine+"/share-manifest", testOwner, v2); got.Status != http.StatusOK {
		t.Fatalf("PUT v2 answered %d, want 200: %s", got.Status, got.Body)
	}

	// Rollback to v1 is refused with 409.
	if got := harness.call(t, http.MethodPut, "/machines/"+testMachine+"/share-manifest", testOwner, v1); got.Status != http.StatusConflict {
		t.Fatalf("rollback to v1 answered %d, want 409: %s", got.Status, got.Body)
	}

	// Tampered signature is refused with 400.
	tampered := v2
	tampered.Manifest.Version = 3
	if got := harness.call(t, http.MethodPut, "/machines/"+testMachine+"/share-manifest", testOwner, tampered); got.Status != http.StatusBadRequest {
		t.Fatalf("tampered v3 answered %d, want 400: %s", got.Status, got.Body)
	}
}
