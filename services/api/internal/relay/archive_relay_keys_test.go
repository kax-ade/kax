package relay

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"golang.org/x/crypto/nacl/box"

	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

/*
Relay-held archive keys (issue #980, owner decision 2026-10-26; design note 2026-10-26, addendum
2026-10-27 C and D). In a trusted workspace the daemon also wraps each epoch's session key to the
relay's grant key (`recipient: "relay"`), and `GET /archives/{id}/contents` re-seals it to the
caller's live devices -- **after** the archive's whole admission, which is now the only thing
between members. Every negative case below is a caller who must get nothing.

Mutation check (each run red, then put back):
  - findArchive's machine gate bypassed (#1490): TestNoRelayHeldArchiveKeyReachesACallerTheArchiveRulesRefuse,
    TestARevokedMemberIsServedNoArchiveKeyFromThenOn and the deposit test go red -- the denied
    callers would be admitted and served.
  - readerDevices ignoring the token's device: TestARelayHeldArchiveKeyIsServedToAnAdmittedMember
    (the revoked device's token is served).
  - relayHolds answering true without a grant key: TestWithoutAGrantKeyNothingIsHeldOrServed.
  - relayHolds ignoring `Trusted`: TestAnUntrustedWorkspaceIsNeverGivenOrServedARelayWrap.
  - admitRelayWrap's owner check removed: TestOnlyTheArchivesOwnerMayDepositARelayWrapThatOpens
    (the admin's deposit lands).
  - admitRelayWrap's openBox check removed: the same test (garbage is stored).
  - `namedGrants` ignored: TestAForkReadNamingGrantsGetsNoRelayReSeal.
  - coverage keyed by epoch alone (any grant suppressing the re-seal for every device), or ignored:
    TestADaemonGrantForOneDeviceDoesNotStarveAnother.
  - the 32-byte check dropped from admitRelayWrap: TestOnlyTheArchivesOwnerMayDepositARelayWrapThatOpens.
*/

// relayArchiveWorld:
//
//	workspace w1 (trusted, archiving on): u_mowner member (owns m1 and the archive), u_member member,
//	                                      u_denied member (denied on m1), u_admin admin
//	machine   m1 in w1, shared, owned by u_mowner; session s1 on m1, archived at epoch 0
//	u_stranger is in nothing
//
// Every user has one live device `d-<user>`; u_member also has a revoked device `d-old`.
type relayArchiveWorld struct {
	dsn      string
	server   *httptest.Server
	archives *PostgresArchiveStore
	archive  SessionArchive
	key      *GrantKey
	devices  map[string]edKeypair
	// sessionKey is K_s at epoch 0, the key the chunk was sealed with.
	sessionKey []byte
}

func newRelayArchiveWorld(t *testing.T, name string, withGrantKey bool) *relayArchiveWorld {
	t.Helper()
	dsn := dbtest.FreshDatabase(t, name)
	dbtest.CreateIdentityTables(t, dsn)
	dbtest.CreateRecoveryTables(t, dsn)
	dbtest.CreateRelayTables(t, dsn)
	dbtest.CreateArchiveTables(t, dsn)
	world := &relayArchiveWorld{dsn: dsn, devices: map[string]edKeypair{}}
	for _, id := range []string{"u_mowner", "u_member", "u_denied", "u_admin", "u_stranger"} {
		dbtest.SeedUser(t, dsn, id, id, id+"@example.test")
		device := newEdKeypair(t)
		world.devices[id] = device
		dbtest.SeedDevice(t, dsn, "d-"+id, id, device.public, "desktop", id, false)
	}
	dbtest.SeedDevice(t, dsn, "d-old", "u_member", newEdKeypair(t).public, "desktop", "old", true)
	dbtest.SetUserRecoveryKey(t, dsn, "u_mowner", "owner-pk", "owner-wrap")
	dbtest.SeedWorkspace(t, dsn, "w1", "Workspace One")
	dbtest.EnableWorkspaceArchive(t, dsn, "w1", "org-pk")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_mowner", "member")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_member", "member")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_denied", "member")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_admin", "admin")
	dbtest.SeedSharedMachine(t, dsn, "m1", "pk-m1", "Machine One", "u_mowner", "w1")
	dbtest.SeedShare(t, dsn, "m1", "u_denied", "denied")
	dbtest.SeedSession(t, dsn, "s1", "m1", "")

	ctx := relayTestContext(t)
	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: "api"})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	store, registry := NewPostgresStores(database)
	world.archives = NewPostgresArchiveStore(database)
	if withGrantKey {
		world.key, _, err = GenerateGrantKey()
		if err != nil {
			t.Fatal(err)
		}
	}
	routes, err := NewArchiveRoutes(ArchiveConfig{
		Store: store, Fence: registry, Archives: world.archives,
		Verifier: tokenAsPrincipal{}, Emitter: &recordingEmitter{}, Storage: testStorage(t, "http://127.0.0.1:9000"),
		GrantKey: world.key,
		Logger:   slog.New(slog.DiscardHandler),
		Now:      func() time.Time { return time.Unix(0, 0).UTC() },
	})
	if err != nil {
		t.Fatalf("NewArchiveRoutes: %v", err)
	}
	mux := http.NewServeMux()
	routes.register(mux)
	world.server = httptest.NewServer(mux)
	t.Cleanup(world.server.Close)

	world.archive, err = world.archives.CreateSessionArchive(ctx, CreateArchiveInput{
		SessionID: "s1", WorkspaceID: "w1", OwnerUserID: "u_mowner",
		MachineID: pointer("m1"), Vendor: VendorClaude,
	})
	if err != nil {
		t.Fatalf("CreateSessionArchive: %v", err)
	}
	// One confirmed chunk at epoch 0, so `/contents` needs a key for that epoch.
	if _, err := world.archives.RegisterArchiveChunk(ctx, RegisterChunkInput{
		ArchiveID: world.archive.ID, Index: 0, KeyID: 0, ObjectKey: "ws/w1/sess/s1/k0/0.bin",
	}); err != nil {
		t.Fatalf("RegisterArchiveChunk: %v", err)
	}
	if _, err := world.archives.ConfirmArchiveChunk(ctx, ConfirmChunkInput{
		ArchiveID: world.archive.ID, Index: 0, Nonce: "n", Size: 1,
	}); err != nil {
		t.Fatalf("ConfirmArchiveChunk: %v", err)
	}
	world.sessionKey = make([]byte, 32)
	_, _ = rand.Read(world.sessionKey)
	return world
}

// sealedWrap seals K_s to `recipientCurve` from a one-off sender, as the archiver does, and returns
// the keywraps body for `recipient`.
func sealedWrap(t *testing.T, sessionKey []byte, recipientCurve [32]byte, recipient string) map[string]any {
	t.Helper()
	sender := newEdKeypair(t)
	var nonce [24]byte
	_, _ = rand.Read(nonce[:])
	sealed := box.Seal(nil, sessionKey, &nonce, &recipientCurve, &sender.curveSecret)
	return map[string]any{
		"keyId": 0, "recipient": recipient,
		"boxed":           base64.StdEncoding.EncodeToString(sealed),
		"nonce":           base64.StdEncoding.EncodeToString(nonce[:]),
		"senderPublicKey": sender.public,
	}
}

func (w *relayArchiveWorld) call(t *testing.T, method, path, token string, body any) (int, []byte) {
	t.Helper()
	status, _, raw := (&archiveHarness{server: w.server}).callRaw(t, method, path, token, body)
	return status, raw
}

// depositRelayWrap deposits the epoch-0 relay wrap as the archive's owner -- the daemon's request.
func (w *relayArchiveWorld) depositRelayWrap(t *testing.T) {
	t.Helper()
	status, raw := w.call(t, http.MethodPost, "/archives/s1/keywraps", "u_mowner",
		sealedWrap(t, w.sessionKey, w.key.curvePublic, "relay"))
	if status != http.StatusOK {
		t.Fatalf("the owner's relay wrap was refused: %d %s", status, raw)
	}
}

// contents reads `/contents` as `token` and returns its status and unwraps.
func (w *relayArchiveWorld) contents(t *testing.T, path, token string) (int, []archiveUnwrap) {
	t.Helper()
	status, raw := w.call(t, http.MethodGet, path, token, nil)
	if status != http.StatusOK {
		return status, nil
	}
	var body struct {
		Unwraps []archiveUnwrap `json:"unwraps"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		t.Fatalf("decoding /contents: %v (%s)", err, raw)
	}
	return status, body.Unwraps
}

// relayServed is the unwraps the relay re-sealed: `grant`s whose sender is the relay's key.
func (w *relayArchiveWorld) relayServed(unwraps []archiveUnwrap) []archiveUnwrap {
	var out []archiveUnwrap
	for _, unwrap := range unwraps {
		if w.key != nil && unwrap.Kind == "grant" && unwrap.SenderPublicKey == w.key.PublicKey() {
			out = append(out, unwrap)
		}
	}
	return out
}

// opensTo reports whether `unwrap` opens, with `secret`, to exactly K_s.
func (w *relayArchiveWorld) opensTo(unwrap archiveUnwrap, secret [32]byte) bool {
	sender, err := base64.StdEncoding.DecodeString(unwrap.SenderPublicKey)
	if err != nil {
		return false
	}
	senderCurve, ok := edToCurvePublic(sender)
	if !ok {
		return false
	}
	rawNonce, _ := base64.StdEncoding.DecodeString(unwrap.Nonce)
	boxed, _ := base64.StdEncoding.DecodeString(unwrap.Boxed)
	var nonce [24]byte
	copy(nonce[:], rawNonce)
	got, ok := box.Open(nil, boxed, &nonce, &senderCurve, &secret)
	return ok && string(got) == string(w.sessionKey)
}

func (w *relayArchiveWorld) exec(t *testing.T, statement string, args ...any) {
	t.Helper()
	conn, err := sql.Open("pgx", w.dsn)
	if err != nil {
		t.Fatalf("cannot open a fixture connection: %v", err)
	}
	defer func() { _ = conn.Close() }()
	if _, err := conn.ExecContext(context.Background(), statement, args...); err != nil {
		t.Fatalf("%s: %v", statement, err)
	}
}

func TestARelayHeldArchiveKeyIsServedToAnAdmittedMember(t *testing.T) {
	world := newRelayArchiveWorld(t, "archive_relay_served", true)
	world.depositRelayWrap(t)

	status, unwraps := world.contents(t, "/archives/s1/contents", "u_member")
	if status != http.StatusOK {
		t.Fatalf("an admitted member was refused /contents: %d", status)
	}
	served := world.relayServed(unwraps)
	if len(served) != 1 || served[0].KeyID != 0 {
		t.Fatalf("an admitted member with no grant was served %+v, want one relay re-seal at epoch 0", unwraps)
	}
	if !world.opensTo(served[0], world.devices["u_member"].curveSecret) {
		t.Fatal("the re-seal does not open to K_s with the member's device key")
	}
	if world.opensTo(served[0], world.devices["u_stranger"].curveSecret) {
		t.Fatal("a re-seal addressed to the member opens for somebody else")
	}
	// Nothing was stored for the reader: the next read is decided again.
	ctx := relayTestContext(t)
	if grants, err := world.archives.ListKeyGrants(ctx, "m1", "u_member"); err != nil || len(grants) != 0 {
		t.Fatalf("serving stored grants for the reader: %v %v", grants, err)
	}
	if _, err := world.archives.FindArchiveKeyWrap(ctx, world.archive.ID, WrapOwner, 0); err == nil {
		t.Fatal("serving wrote an owner wrap")
	}

	// The token's own device, when it names a live one, is the only one served.
	if _, unwraps := world.contents(t, "/archives/s1/contents", "u_member@d-u_member"); len(world.relayServed(unwraps)) != 1 {
		t.Fatalf("a token for a live device was served %+v", unwraps)
	}
	// A token for a revoked device gets nothing, even though the member is admitted.
	if status, unwraps := world.contents(t, "/archives/s1/contents", "u_member@d-old"); status != http.StatusOK || len(world.relayServed(unwraps)) != 0 {
		t.Fatalf("a revoked device's token was served: %d %+v", status, unwraps)
	}
}

// The authorization that is now the only thing between members: a stranger, and a member the
// machine denies (#1490's gate), each get the concealed 404 and no key.
func TestNoRelayHeldArchiveKeyReachesACallerTheArchiveRulesRefuse(t *testing.T) {
	world := newRelayArchiveWorld(t, "archive_relay_refused", true)
	world.depositRelayWrap(t)
	for _, caller := range []string{"u_stranger", "u_denied"} {
		status, raw := world.call(t, http.MethodGet, "/archives/s1/contents", caller, nil)
		if status != http.StatusNotFound {
			t.Fatalf("%s read /contents: %d %s", caller, status, raw)
		}
	}
	// A grid `none` for the member's role shuts them out the same way.
	dbtest.SeedMachineRolePolicy(t, world.dsn, "m1", "member", "none")
	if status, raw := world.call(t, http.MethodGet, "/archives/s1/contents", "u_member", nil); status != http.StatusNotFound {
		t.Fatalf("a member the grid sets to none read /contents: %d %s", status, raw)
	}
}

// Access is decided per read: a member who loses access is served nothing from then on.
func TestARevokedMemberIsServedNoArchiveKeyFromThenOn(t *testing.T) {
	world := newRelayArchiveWorld(t, "archive_relay_revoked", true)
	world.depositRelayWrap(t)
	if _, unwraps := world.contents(t, "/archives/s1/contents", "u_member"); len(world.relayServed(unwraps)) != 1 {
		t.Fatalf("the member was not served before the revocation: %+v", unwraps)
	}

	world.exec(t, `DELETE FROM public."WorkspaceMember" WHERE "workspaceId" = 'w1' AND "userId" = 'u_member'`)
	if status, raw := world.call(t, http.MethodGet, "/archives/s1/contents", "u_member", nil); status != http.StatusNotFound {
		t.Fatalf("a removed member read /contents: %d %s", status, raw)
	}

	// The same for a machine-level revocation of somebody who is still a workspace member.
	dbtest.SeedShare(t, world.dsn, "m1", "u_admin", "denied")
	if status, raw := world.call(t, http.MethodGet, "/archives/s1/contents", "u_admin", nil); status != http.StatusNotFound {
		t.Fatalf("an admin the machine now denies read /contents: %d %s", status, raw)
	}
}

// #649 for archives: the owner holds an owner wrap they may no longer be able to open (their root
// is gone), so it must not stop the relay serving them the same epoch.
func TestTheOwnerWhoLostTheirRootIsStillServed(t *testing.T) {
	world := newRelayArchiveWorld(t, "archive_relay_owner", true)
	world.depositRelayWrap(t)
	if status, raw := world.call(t, http.MethodPost, "/archives/s1/keywraps", "u_mowner",
		sealedWrap(t, world.sessionKey, curveOf(t, newEdKeypair(t)), "owner")); status != http.StatusOK {
		t.Fatalf("owner wrap: %d %s", status, raw)
	}
	_, unwraps := world.contents(t, "/archives/s1/contents", "u_mowner")
	served := world.relayServed(unwraps)
	if len(served) != 1 || !world.opensTo(served[0], world.devices["u_mowner"].curveSecret) {
		t.Fatalf("the owner was not served the relay's copy beside their owner wrap: %+v", unwraps)
	}
}

func TestOnlyTheArchivesOwnerMayDepositARelayWrapThatOpens(t *testing.T) {
	world := newRelayArchiveWorld(t, "archive_relay_deposit", true)
	ctx := relayTestContext(t)
	stored := func() bool {
		_, err := world.archives.FindArchiveKeyWrap(ctx, world.archive.ID, WrapRelay, 0)
		return err == nil
	}

	// A workspace admin may deposit an org wrap, but not the relay's.
	if status, raw := world.call(t, http.MethodPost, "/archives/s1/keywraps", "u_admin",
		sealedWrap(t, world.sessionKey, world.key.curvePublic, "relay")); status != http.StatusForbidden {
		t.Fatalf("an admin deposited a relay wrap: %d %s", status, raw)
	}
	// A box that does not open under the relay's key: sealed to some other key, or not a box.
	otherCurve := curveOf(t, newEdKeypair(t))
	if status, raw := world.call(t, http.MethodPost, "/archives/s1/keywraps", "u_mowner",
		sealedWrap(t, world.sessionKey, otherCurve, "relay")); status != http.StatusBadRequest {
		t.Fatalf("a relay wrap the relay cannot open was accepted: %d %s", status, raw)
	}
	if status, raw := world.call(t, http.MethodPost, "/archives/s1/keywraps", "u_mowner",
		map[string]any{"recipient": "relay", "boxed": "b", "nonce": "n", "senderPublicKey": "p"}); status != http.StatusBadRequest {
		t.Fatalf("a garbage relay wrap was accepted: %d %s", status, raw)
	}
	// A box that opens but does not hold a session key.
	if status, raw := world.call(t, http.MethodPost, "/archives/s1/keywraps", "u_mowner",
		sealedWrap(t, world.sessionKey[:31], world.key.curvePublic, "relay")); status != http.StatusBadRequest {
		t.Fatalf("a relay wrap of a 31-byte payload was accepted: %d %s", status, raw)
	}
	// Nor anybody the machine does not admit -- that is the 404 every route gives them.
	if status, _ := world.call(t, http.MethodPost, "/archives/s1/keywraps", "u_denied",
		sealedWrap(t, world.sessionKey, world.key.curvePublic, "relay")); status != http.StatusNotFound {
		t.Fatalf("a denied member's relay wrap answered %d", status)
	}
	if stored() {
		t.Fatal("a refused relay wrap was stored")
	}
	world.depositRelayWrap(t)
	if !stored() {
		t.Fatal("the owner's relay wrap was not stored")
	}
}

// No relay key means no relay seal: a relay without `CADRE_RELAY_GRANT_KEY` refuses a relay wrap,
// and serves none even if one is in the table.
func TestWithoutAGrantKeyNothingIsHeldOrServed(t *testing.T) {
	world := newRelayArchiveWorld(t, "archive_relay_nokey", false)
	someKey, _, _ := GenerateGrantKey()
	if status, raw := world.call(t, http.MethodPost, "/archives/s1/keywraps", "u_mowner",
		sealedWrap(t, world.sessionKey, someKey.curvePublic, "relay")); status != http.StatusForbidden {
		t.Fatalf("a relay with no grant key accepted a relay wrap: %d %s", status, raw)
	}
	ctx := relayTestContext(t)
	if err := world.archives.UpsertArchiveKeyWrap(ctx, UpsertKeyWrapInput{
		ArchiveID: world.archive.ID, KeyID: 0, Recipient: WrapRelay, Boxed: "b", Nonce: "n", SenderPublicKey: "p",
	}); err != nil {
		t.Fatal(err)
	}
	status, raw := world.call(t, http.MethodGet, "/archives/s1/contents", "u_member", nil)
	if status != http.StatusOK {
		t.Fatalf("/contents: %d %s", status, raw)
	}
	var body struct {
		Unwraps []archiveUnwrap `json:"unwraps"`
	}
	_ = json.Unmarshal(raw, &body)
	if len(body.Unwraps) != 0 {
		t.Fatalf("a relay with no grant key served %+v", body.Unwraps)
	}
}

// The fork restore opens grants with the machine's key; a relay re-seal (to user devices) would
// only fail that open, so a read naming its grants gets none.
func TestAForkReadNamingGrantsGetsNoRelayReSeal(t *testing.T) {
	world := newRelayArchiveWorld(t, "archive_relay_fork", true)
	world.depositRelayWrap(t)
	_, unwraps := world.contents(t, "/archives/s1/contents?grantMachineId=m1&grantSessionId=s-new", "u_mowner")
	if served := world.relayServed(unwraps); len(served) != 0 {
		t.Fatalf("a fork read was given relay re-seals: %+v", served)
	}
}

// curveOf is a keypair's curve25519 public half, what a box is sealed to.
func curveOf(t *testing.T, pair edKeypair) [32]byte {
	t.Helper()
	raw, err := base64.StdEncoding.DecodeString(pair.public)
	if err != nil {
		t.Fatal(err)
	}
	curve, ok := edToCurvePublic(raw)
	if !ok {
		t.Fatal("not a curve point")
	}
	return curve
}

// An untrusted workspace is never given a relay wrap and never served one. No Postgres can hold a
// private workspace yet (`Workspace_trustMode_trusted_only`, #981), so this runs over the in-memory
// store, with the trusted case as its control.
func TestAnUntrustedWorkspaceIsNeverGivenOrServedARelayWrap(t *testing.T) {
	member := newEdKeypair(t)
	store := NewFixtureStore(Fixture{
		Machines: []FixtureMachine{{ID: testMachine, OwnerUserID: testOwner, WorkspaceID: testWorkspace, Shared: true}},
		Sessions: []FixtureSession{{ID: testSession, MachineID: testMachine}},
		WorkspaceMembers: []FixtureMember{
			{WorkspaceID: testWorkspace, UserID: testOwner, Role: "member"},
			{WorkspaceID: testWorkspace, UserID: "u-reader", Role: "member"},
		},
		Users: []FixtureUser{
			{ID: testOwner, DisplayName: "Owner"},
			{ID: "u-reader", DisplayName: "Reader", Devices: []DeviceKey{{DeviceID: "d-reader", PublicKey: member.public}}},
		},
	})
	archives := newMemoryArchives()
	settings := WorkspaceArchiveSettings{WorkspaceID: testWorkspace, ArchiveEnabled: true, Trusted: false}
	archives.workspaces[testWorkspace] = settings
	archives.recovery[testOwner] = "owner-pk"
	key, _, err := GenerateGrantKey()
	if err != nil {
		t.Fatal(err)
	}
	routes, err := NewArchiveRoutes(ArchiveConfig{
		Store: store, Fence: store.Registry(), Archives: archives, Verifier: tokenAsPrincipal{},
		Storage: testStorage(t, "http://127.0.0.1:9000"), GrantKey: key,
		Logger: slog.New(slog.DiscardHandler), Now: func() time.Time { return time.Unix(0, 0).UTC() },
	})
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	routes.register(mux)
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	harness := &archiveHarness{server: server}
	ctx := context.Background()
	row, _ := archives.CreateSessionArchive(ctx, CreateArchiveInput{
		SessionID: testSession, WorkspaceID: testWorkspace, OwnerUserID: testOwner,
		MachineID: pointer(testMachine), Vendor: VendorClaude,
	})
	_, _ = archives.RegisterArchiveChunk(ctx, RegisterChunkInput{ArchiveID: row.ID, Index: 0, KeyID: 0, ObjectKey: "k0"})
	_, _ = archives.ConfirmArchiveChunk(ctx, ConfirmChunkInput{ArchiveID: row.ID, Index: 0, Nonce: "n", Size: 1})
	sessionKey := make([]byte, 32)
	_, _ = rand.Read(sessionKey)
	wrap := sealedWrap(t, sessionKey, key.curvePublic, "relay")
	path := "/archives/" + testSession

	if status, _, raw := harness.callRaw(t, http.MethodPost, path+"/keywraps", testOwner, wrap); status != http.StatusForbidden {
		t.Fatalf("an untrusted workspace accepted a relay wrap: %d %s", status, raw)
	}
	if _, err := archives.FindArchiveKeyWrap(ctx, row.ID, WrapRelay, 0); err == nil {
		t.Fatal("an untrusted workspace's relay wrap was stored")
	}
	served := func() int {
		status, _, raw := harness.callRaw(t, http.MethodGet, path+"/contents", "u-reader", nil)
		if status != http.StatusOK {
			t.Fatalf("/contents: %d %s", status, raw)
		}
		var body struct {
			Unwraps []archiveUnwrap `json:"unwraps"`
		}
		_ = json.Unmarshal(raw, &body)
		return len(body.Unwraps)
	}
	// A wrap that reached the table some other way is still never served while untrusted.
	_ = archives.UpsertArchiveKeyWrap(ctx, UpsertKeyWrapInput{
		ArchiveID: row.ID, KeyID: 0, Recipient: WrapRelay, Boxed: wrap["boxed"].(string),
		Nonce: wrap["nonce"].(string), SenderPublicKey: wrap["senderPublicKey"].(string),
	})
	if n := served(); n != 0 {
		t.Fatalf("an untrusted workspace's archive was served %d relay re-seals", n)
	}

	// Control: the same archive in a trusted workspace is served.
	settings.Trusted = true
	archives.workspaces[testWorkspace] = settings
	if n := served(); n != 1 {
		t.Fatalf("the trusted control was served %d re-seals, want 1", n)
	}
	if status, _, raw := harness.callRaw(t, http.MethodPost, path+"/keywraps", testOwner, wrap); status != http.StatusOK {
		t.Fatalf("the trusted control refused the owner's relay wrap: %d %s", status, raw)
	}
}

// A daemon grant opens on the device it was sealed to and no other, so it suppresses the relay's
// re-seal for that device only: a second device the daemon missed is still served.
func TestADaemonGrantForOneDeviceDoesNotStarveAnother(t *testing.T) {
	world := newRelayArchiveWorld(t, "archive_relay_per_device", true)
	world.depositRelayWrap(t)
	second := newEdKeypair(t)
	dbtest.SeedDevice(t, world.dsn, "d-second", "u_member", second.public, "desktop", "second", false)
	// The daemon sealed epoch 0 to the member's first device only.
	world.exec(t, `INSERT INTO public."KeyGrant"
		("machineId", "scope", "sessionId", "granteeUserId", "granteeDeviceId", "keyId", "boxedKey", "nonce", "senderPublicKey")
		VALUES ('m1', 'session', 's1', 'u_member', 'd-u_member', 0, 'daemon-box', 'daemon-nonce', 'pk-m1')`)

	_, unwraps := world.contents(t, "/archives/s1/contents", "u_member")
	served := world.relayServed(unwraps)
	if len(served) != 1 || !world.opensTo(served[0], second.curveSecret) {
		t.Fatalf("the device the daemon missed was not served (and only it): %+v", unwraps)
	}
	if world.opensTo(served[0], world.devices["u_member"].curveSecret) {
		t.Fatal("the device holding the daemon's grant was re-sealed a duplicate")
	}
	// The daemon's own grant is still handed back, beside the re-seal.
	daemonGrant := false
	for _, unwrap := range unwraps {
		daemonGrant = daemonGrant || (unwrap.Kind == "grant" && unwrap.Boxed == "daemon-box")
	}
	if !daemonGrant {
		t.Fatalf("the daemon's grant went missing: %+v", unwraps)
	}
	// A token naming the covered device gets the daemon's grant and no re-seal.
	if _, unwraps := world.contents(t, "/archives/s1/contents", "u_member@d-u_member"); len(world.relayServed(unwraps)) != 0 {
		t.Fatalf("the covered device's token was re-sealed a duplicate: %+v", unwraps)
	}
}
