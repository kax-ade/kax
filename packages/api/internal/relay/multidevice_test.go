package relay

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"log/slog"
	"net/http"
	"testing"
	"time"

	"golang.org/x/crypto/nacl/box"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/db"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/dbtest"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/tokens"
)

// One human, two machines: issue #180.
//
// # The failure these cases are written against
//
// Every `cadre login` mints a *fresh* device keypair, so a person signed in on a laptop and a
// desktop holds two unrelated private keys. The relay used to answer "what is this user's public
// key?" with `ORDER BY "createdAt" ASC LIMIT 1` -- the oldest live device -- so every grant a
// machine sealed went to whichever machine they signed into first. On the other one `box_open`
// failed on every grant and every command it sent was dropped, with nothing anywhere saying why.
// Measured live before the fix: machine A held device key `NQkf6Adv...` while every grant was
// sealed to machine B's `FOntfFDX...`, and copying B's `user.json` onto A made both work.
//
// # What is asserted, in the order the bug travels
//
//  1. The **directory** serves every live device, not the first (TestASecondDeviceCanOpenTheGrant...
//     step 1, and pgstore_test.go's join case).
//  2. The **store** keeps one row per device, so a machine sealing one box per device does not
//     have its second write silently replace its first. `KeyGrant`'s primary key has always
//     carried `granteeDeviceId`; nothing ever wrote it.
//  3. The **crypto actually works**: the second device's private key opens the box addressed to
//     it, and does not open the other one's.
//
// What is *not* asserted here, because it is not this service's to do: that a daemon seals per
// device. The daemon holds `Map<userId, publicKey>` (`packages/daemon/src/forwarder.ts:154`) and
// needs the same widening on its side before a real two-machine setup works end to end. This is
// the relay half -- the half the issue is filed against -- and the daemon half has nothing to read
// until it lands.

// deviceKeypair stands in for one `cadre login`: a device row and the private key only that
// machine holds.
type deviceKeypair struct {
	id        string
	publicKey string // base64, as the `Device.publicKey` column stores it
	public    *[32]byte
	secret    *[32]byte
}

func newDeviceKeypair(t *testing.T, id string) deviceKeypair {
	t.Helper()
	public, secret, err := box.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generating a device keypair: %v", err)
	}
	return deviceKeypair{
		id: id, publicKey: base64.StdEncoding.EncodeToString(public[:]),
		public: public, secret: secret,
	}
}

// sealTo boxes a scope key for one device, which is the operation a daemon performs per grantee.
func sealTo(t *testing.T, device deviceKeypair, senderSecret *[32]byte, scopeKey []byte) (boxed, nonce string) {
	t.Helper()
	var raw [24]byte
	if _, err := rand.Read(raw[:]); err != nil {
		t.Fatalf("generating a nonce: %v", err)
	}
	sealed := box.Seal(nil, scopeKey, &raw, device.public, senderSecret)
	return base64.StdEncoding.EncodeToString(sealed), base64.StdEncoding.EncodeToString(raw[:])
}

// openGrant is the grantee's side: unbox with this device's own secret key.
func openGrant(t *testing.T, grant KeyGrant, device deviceKeypair, senderPublic *[32]byte) ([]byte, bool) {
	t.Helper()
	sealed, err := base64.StdEncoding.DecodeString(grant.BoxedKey)
	if err != nil {
		t.Fatalf("the stored boxedKey is not base64: %v", err)
	}
	rawNonce, err := base64.StdEncoding.DecodeString(grant.Nonce)
	if err != nil {
		t.Fatalf("the stored nonce is not base64: %v", err)
	}
	var nonce [24]byte
	copy(nonce[:], rawNonce)
	return box.OpenAfterPrecomputation(nil, sealed, &nonce, precompute(senderPublic, device.secret))
}

func precompute(peerPublic, secret *[32]byte) *[32]byte {
	var shared [32]byte
	box.Precompute(&shared, peerPublic, secret)
	return &shared
}

// The headline case, end to end over real Postgres: a user's *second* machine can open the grant
// sealed for it.
//
// It fails on the code this fixes at step 1 -- `FindUser` reports one device, so the loop that
// seals per device seals once and the desktop has nothing addressed to it at all. Force two grants
// past that and it fails at step 3 instead, because both rows collapse onto one primary key.
func TestASecondDeviceCanOpenTheGrantSealedForIt(t *testing.T) {
	dsn := dbtest.FreshDatabase(t, "multi_device_grants")
	dbtest.CreateIdentityTables(t, dsn)
	dbtest.CreateRecoveryTables(t, dsn)
	dbtest.CreateRelayTables(t, dsn)
	dbtest.SeedUser(t, dsn, "u-owner", "Owner", "")
	dbtest.SeedMachine(t, dsn, "m-1", "pk-m-1", "dev-box", "u-owner", "")

	// Two `cadre login`s by one person, in the order they happened.
	laptop := newDeviceKeypair(t, "d-laptop")
	desktop := newDeviceKeypair(t, "d-desktop")
	dbtest.SeedDevice(t, dsn, laptop.id, "u-owner", laptop.publicKey, "cli", "laptop", false)
	dbtest.SeedDevice(t, dsn, desktop.id, "u-owner", desktop.publicKey, "cli", "desktop", false)

	ctx := relayTestContext(t)
	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: "api"})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	store, registry := NewPostgresStores(database)
	archives := NewPostgresArchiveStore(database)

	// 1. What the daemon is told about who it is talking to.
	owner, err := store.FindUser(ctx, "u-owner")
	if err != nil {
		t.Fatalf("FindUser: %v", err)
	}
	if len(owner.Devices) != 2 {
		t.Fatalf("the relay served %d of this user's 2 live devices (%+v). With one, every grant "+
			"is sealed to whichever machine signed in first and the other can decrypt nothing.",
			len(owner.Devices), owner.Devices)
	}

	// 2. The machine seals its scope key once per live device, as a daemon would.
	machinePublic, machineSecret, err := box.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generating the machine keypair: %v", err)
	}
	scopeKey := make([]byte, 32)
	if _, err := rand.Read(scopeKey); err != nil {
		t.Fatalf("generating a scope key: %v", err)
	}
	devices := map[string]deviceKeypair{laptop.id: laptop, desktop.id: desktop}
	for _, entry := range owner.Devices {
		device, ok := devices[entry.DeviceID]
		if !ok {
			t.Fatalf("the directory reported a device %q nothing enrolled", entry.DeviceID)
		}
		if device.publicKey != entry.PublicKey {
			t.Fatalf("device %q was served the key %q, want %q", entry.DeviceID,
				entry.PublicKey, device.publicKey)
		}
		boxed, nonce := sealTo(t, device, machineSecret, scopeKey)
		if err := registry.UpsertKeyGrant(ctx, "m-1", KeyGrant{
			Scope: "machine", MachineID: "m-1", GranteeUserID: "u-owner",
			GranteeDeviceID: entry.DeviceID, BoxedKey: boxed, Nonce: nonce,
			SenderPubKey: base64.StdEncoding.EncodeToString(machinePublic[:]),
		}); err != nil {
			t.Fatalf("UpsertKeyGrant for device %q: %v", entry.DeviceID, err)
		}
	}

	// 3. What `GET /machines/{id}/keys` hands back. Two rows, not one: `granteeDeviceId` is part of
	// the primary key, so the desktop's grant sits beside the laptop's rather than on top of it.
	grants, err := archives.ListKeyGrants(ctx, "m-1", "u-owner")
	if err != nil {
		t.Fatalf("ListKeyGrants: %v", err)
	}
	if len(grants) != 2 {
		t.Fatalf("two devices' grants were stored as %d row(s) (%+v): the second write replaced "+
			"the first, so one of this user's machines lost its key", len(grants), grants)
	}

	// 4. Each device opens its own grant with its own secret key, and nobody else's.
	for _, device := range []deviceKeypair{laptop, desktop} {
		grant, ok := grantFor(grants, device.id)
		if !ok {
			t.Fatalf("no grant is addressed to device %q: %+v", device.id, grants)
		}
		opened, ok := openGrant(t, grant, device, machinePublic)
		if !ok {
			t.Fatalf("device %q could not open the grant addressed to it -- which is exactly the "+
				"symptom of #180: box_open fails and every command it sends is dropped", device.id)
		}
		if string(opened) != string(scopeKey) {
			t.Fatalf("device %q opened its grant to the wrong key", device.id)
		}
	}

	// The negative half: the two boxes really are distinct, so the assertions above are not passing
	// on one grant being readable by both.
	laptopGrant, _ := grantFor(grants, laptop.id)
	if _, ok := openGrant(t, laptopGrant, desktop, machinePublic); ok {
		t.Error("the desktop opened the laptop's grant, so the two grants are not per-device at all")
	}
}

func grantFor(grants []KeyGrant, deviceID string) (KeyGrant, bool) {
	for _, grant := range grants {
		if grant.GranteeDeviceID == deviceID {
			return grant, true
		}
	}
	return KeyGrant{}, false
}

// `uplink.key.grant` carries `granteeDeviceId` from the wire to the row.
//
// Decoded rather than dropped, and absent stays `""` -- a daemon that predates per-device grants
// writes the row every grant written before this change occupies, so the two must not be different
// rows.
func TestAKeyGrantCarriesTheGranteeDeviceFromTheWire(t *testing.T) {
	t.Parallel()

	withDevice, err := DecodeKeyGrant([]byte(`{"scope":"machine","machineId":"m-1",
		"granteeUserId":"u-1","granteeDeviceId":"d-desktop","boxedKey":"b","nonce":"n",
		"senderPublicKey":"s"}`))
	if err != nil {
		t.Fatalf("DecodeKeyGrant: %v", err)
	}
	if withDevice.GranteeDeviceID != "d-desktop" {
		t.Errorf("granteeDeviceId decoded as %q, want d-desktop -- a dropped device id puts every "+
			"one of a user's devices on one row", withDevice.GranteeDeviceID)
	}

	legacy, err := DecodeKeyGrant([]byte(`{"scope":"machine","machineId":"m-1",
		"granteeUserId":"u-1","boxedKey":"b","nonce":"n","senderPublicKey":"s"}`))
	if err != nil {
		t.Fatalf("DecodeKeyGrant (no device): %v", err)
	}
	if legacy.GranteeDeviceID != "" {
		t.Errorf("an absent granteeDeviceId decoded as %q, want the empty row every existing "+
			"grant occupies", legacy.GranteeDeviceID)
	}

	if _, err := DecodeKeyGrant([]byte(`{"scope":"machine","machineId":"m-1",
		"granteeUserId":"u-1","granteeDeviceId":"","boxedKey":"b","nonce":"n",
		"senderPublicKey":"s"}`)); err == nil {
		t.Error("an explicitly empty granteeDeviceId was accepted; the schema's minimum length is 1 " +
			"and a caller that means the legacy row omits the member")
	}
}

// A legacy grant and two per-device grants coexist on one machine.
//
// The compatibility case. Every grant written before #180 holds `granteeDeviceId = ”`, and the new
// per-device rows must sit *beside* those rather than replacing them or hiding them: a grantee that
// lost its pre-existing grant would lose access to everything sealed under it, which is the same
// silent revocation the fix is about, arriving from the other direction.
func TestALegacyGrantSurvivesBesideThePerDeviceOnes(t *testing.T) {
	dsn := dbtest.FreshDatabase(t, "legacy_grant_coexists")
	dbtest.CreateIdentityTables(t, dsn)
	dbtest.CreateRecoveryTables(t, dsn)
	dbtest.CreateRelayTables(t, dsn)
	dbtest.SeedUser(t, dsn, "u-owner", "Owner", "")
	dbtest.SeedMachine(t, dsn, "m-1", "pk-m-1", "dev-box", "u-owner", "")
	// The row a daemon that predates per-device grants left behind.
	dbtest.SeedKeyGrant(t, dsn, "m-1", "machine", "", "u-owner", 0, "legacy-boxed", "legacy-n", "legacy-pk")

	ctx := relayTestContext(t)
	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: "api"})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	_, registry := NewPostgresStores(database)
	archives := NewPostgresArchiveStore(database)

	for _, deviceID := range []string{"d-laptop", "d-desktop"} {
		if err := registry.UpsertKeyGrant(ctx, "m-1", KeyGrant{
			Scope: "machine", MachineID: "m-1", GranteeUserID: "u-owner",
			GranteeDeviceID: deviceID, BoxedKey: "boxed-" + deviceID, Nonce: "n",
			SenderPubKey: "pk",
		}); err != nil {
			t.Fatalf("UpsertKeyGrant for %q: %v", deviceID, err)
		}
	}

	grants, err := archives.ListKeyGrants(ctx, "m-1", "u-owner")
	if err != nil {
		t.Fatalf("ListKeyGrants: %v", err)
	}
	if len(grants) != 3 {
		t.Fatalf("a legacy grant plus two per-device ones read back as %d rows: %+v",
			len(grants), grants)
	}
	// The order is `keyId, granteeDeviceId` -- all three are at epoch 0, so the legacy `""` sorts
	// first. Asserted because the body is what `GET /machines/{id}/keys` serves and clients diff it.
	want := []string{"", "d-desktop", "d-laptop"}
	for i, deviceID := range want {
		if grants[i].GranteeDeviceID != deviceID {
			t.Errorf("grant %d is for device %q, want %q", i, grants[i].GranteeDeviceID, deviceID)
		}
	}
	legacy, ok := grantFor(grants, "")
	if !ok || legacy.BoxedKey != "legacy-boxed" {
		t.Errorf("the pre-existing grant did not survive: %+v", grants)
	}
}

// `granteeDeviceId` survives the real uplink handler and the real fan-out, not just the decoder.
//
// The store-level cases above call UpsertKeyGrant directly, so they would still pass if the uplink
// handler parsed the member and then dropped it, or if the `key.grant` event it emits to the
// grantee serialised without it. This drives an actual socket. Raised by an independent review.
func TestTheUplinkCarriesTheGranteeDeviceThroughToTheGrantee(t *testing.T) {
	t.Parallel()

	h := newHarness(t, testFixture(), nil)
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h-owner")
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h-machine")

	// The same scope key, boxed twice: one grant per device of one user.
	for _, deviceID := range []string{"d-laptop", "d-desktop"} {
		machine.sendJSON("uplink", "", keyGrantPayload(map[string]any{
			"scope": "machine", "machineId": testMachine, "granteeUserId": testOwner,
			"granteeDeviceId": deviceID, "boxedKey": "boxed-" + deviceID, "nonce": "n",
			"senderPublicKey": "pk",
		}))
	}

	seen := map[string]string{}
	for range 2 {
		envelope := owner.next(2 * time.Second)
		if envelope.Type != "key.grant" {
			t.Fatalf("expected key.grant, got %+v", envelope)
		}
		var received keyGrantEvent
		if err := json.Unmarshal(envelope.Data, &received); err != nil {
			t.Fatalf("cannot read the key.grant payload %s: %v", envelope.Data, err)
		}
		if received.Grant.GranteeDeviceID == "" {
			t.Fatalf("the key.grant reached the grantee with no granteeDeviceId (%s), so a client "+
				"cannot tell which of its devices the box is for", envelope.Data)
		}
		seen[received.Grant.GranteeDeviceID] = received.Grant.BoxedKey
	}
	if seen["d-laptop"] != "boxed-d-laptop" || seen["d-desktop"] != "boxed-d-desktop" {
		t.Fatalf("the grantee received %+v, want one grant per device with its own box", seen)
	}

	// And both are stored, rather than the second replacing the first on the way through.
	stored := h.registry(t).listKeyGrants(testMachine, testOwner)
	if len(stored) != 2 {
		t.Fatalf("two per-device grants were stored as %d: %+v", len(stored), stored)
	}
}

// The two directory surfaces a daemon reads carry the whole device set.
//
// `/owner` is where a daemon seeds its owner grantee and `share` is where it learns about everyone
// else, so a fix that widened one and not the other would leave half the fleet sealing to one key.
func TestTheDaemonFacingDirectoryCarriesEveryDevice(t *testing.T) {
	fixture := machineFixture()
	for i := range fixture.Users {
		switch fixture.Users[i].ID {
		case testOwner:
			fixture.Users[i].PublicKey = ""
			fixture.Users[i].Devices = []DeviceKey{
				{DeviceID: "d-owner-laptop", PublicKey: "pk-owner"},
				{DeviceID: "d-owner-desktop", PublicKey: "pk-owner-2"},
			}
		case testAdmin:
			fixture.Users[i].PublicKey = ""
			fixture.Users[i].Devices = []DeviceKey{
				{DeviceID: "d-admin-laptop", PublicKey: "pk-admin"},
				{DeviceID: "d-admin-desktop", PublicKey: "pk-admin-2"},
			}
		}
	}
	store := NewFixtureStore(fixture)
	harness := newMachineHarnessOver(t, store)

	answer := harness.call(t, http.MethodGet, "/machines/"+testMachine+"/owner", testOwner, nil)
	if answer.Status != http.StatusOK {
		t.Fatalf("the owner route answered %d", answer.Status)
	}
	var owner machineOwnerResponse
	answer.json(t, &owner)
	if len(owner.Devices) != 2 || owner.Devices[1].PublicKey != "pk-owner-2" {
		t.Errorf("the owner response carries %+v, want both of the owner's live devices",
			owner.Devices)
	}
	// The scalar stays, and stays the oldest: a daemon that predates `devices` reads it and nothing
	// else, so dropping it would break every single-device deployment to fix the two-device one.
	if owner.PublicKey != "pk-owner" {
		t.Errorf("publicKey = %q, want the oldest live device's key for an older daemon",
			owner.PublicKey)
	}

	// Over HTTP, decoded from the body the route actually wrote: a struct assertion would pass
	// even if `devices` never reached the wire.
	listed := harness.call(t, http.MethodGet, "/machines/"+testMachine+"/shares", testOwner, nil)
	if listed.Status != http.StatusOK {
		t.Fatalf("the shares route answered %d", listed.Status)
	}
	var shares []MachineShareInfo
	listed.json(t, &shares)
	admin, ok := shareFor(shares, testAdmin)
	if !ok {
		t.Fatalf("the derived share set does not mention the admin: %+v", shares)
	}
	if len(admin.Devices) != 2 || admin.Devices[1].PublicKey != "pk-admin-2" {
		t.Errorf("the admin's share carries %+v, want both of their live devices", admin.Devices)
	}
	if admin.Devices[1].DeviceID != "d-admin-desktop" {
		t.Errorf("the admin's second device arrived as %+v, want its id -- without one a machine "+
			"cannot address a grant to it", admin.Devices[1])
	}
	if admin.PublicKey != "pk-admin" {
		t.Errorf("the admin's share publicKey = %q, want the oldest live device's", admin.PublicKey)
	}
}

// reset forgets what the announcer has seen, so a case can assert on *one* sweep rather than on a
// running total that includes the baseline resync.
func (a *recordingAnnouncer) reset() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.frames = nil
}

func shareFor(shares []MachineShareInfo, userID string) (MachineShareInfo, bool) {
	for _, share := range shares {
		if share.UserID == userID {
			return share, true
		}
	}
	return MachineShareInfo{}, false
}

// A device enrolled *after* a grant was sealed is not dark forever: the share sweep is the re-seal
// path.
//
// This is the answer to "what happens when somebody signs in on a third machine?". Nothing emits an
// event when a `Device` row appears -- device enrolment is `cadre-api`'s identity surface and it
// raises no org decision -- so the new device holds a private key nothing has been sealed to. The
// sweep re-derives each connected machine's share set on its ticker and diffs the *whole* value, so
// the enlarged device set is a change and the daemon is told within one interval. Late, not never,
// which is the standard sharesweep.go holds every other lost decision to.
//
// The owner's own new device is the residual and is stated rather than tested here: `/owner` is a
// pull, so a daemon picks that up at its next reconnect. See machineOwnerResponse.
func TestASweepReSealsAfterADeviceIsEnrolled(t *testing.T) {
	fixture := machineFixture()
	store := NewFixtureStore(fixture)
	harness := newMachineHarnessOver(t, store)
	uplinks := &fakeUplinks{machines: []string{testMachine}}
	watcher, err := NewShareWatcher(ShareConfig{
		Store: store, Uplinks: uplinks, Announce: harness.announce,
		Logger: slog.New(slog.DiscardHandler),
	})
	if err != nil {
		t.Fatalf("NewShareWatcher: %v", err)
	}
	ctx := context.Background()

	// The baseline: the daemon now holds what the first sweep told it.
	watcher.Sweep(ctx)
	harness.announce.reset()

	// A second sweep with nothing changed says nothing. Asserted because the whole value is
	// compared now: a device set that came back in an unstable order would announce the fleet on
	// every tick, and this is the case that would catch it.
	watcher.Sweep(ctx)
	if spoke := harness.announce.seen("share"); len(spoke) != 0 {
		t.Fatalf("an unchanged sweep announced %d shares: %+v", len(spoke), spoke)
	}

	// The admin signs in on a second machine.
	for i := range store.fixture.Users {
		if store.fixture.Users[i].ID == testAdmin {
			store.fixture.Users[i].Devices = []DeviceKey{
				{DeviceID: "d-admin-laptop", PublicKey: "pk-admin"},
				{DeviceID: "d-admin-desktop", PublicKey: "pk-admin-2"},
			}
		}
	}

	watcher.Sweep(ctx)
	spoke := harness.announce.seen("share")
	if len(spoke) != 1 {
		t.Fatalf("the sweep announced %d shares after a device was enrolled, want the one whose "+
			"device set changed: %+v", len(spoke), spoke)
	}
	share, ok := spoke[0].Payload.(MachineShareInfo)
	if !ok || share.UserID != testAdmin || len(share.Devices) != 2 {
		t.Fatalf("the sweep announced %+v, want the admin with both devices", spoke[0].Payload)
	}
}
