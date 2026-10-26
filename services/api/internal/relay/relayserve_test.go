package relay

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"net/http"
	"testing"

	"golang.org/x/crypto/nacl/box"
)

// Relay serving (issue #980, design §3-5): `GET /machines/{id}/keys` re-seals what the relay holds
// to an **admitted** caller, and its admission is the only thing between members. Every negative
// case below is a reader who must get nothing.

type relayWorld struct {
	harness  *machineHarness
	key      *GrantKey
	machine  edKeypair
	member   edKeypair // u-viewer's one live device
	scopeKey []byte
}

const relayTestMemberDevice = "d-viewer"

func newRelayWorld(t *testing.T, private bool) relayWorld {
	t.Helper()
	machine := newEdKeypair(t)
	member := newEdKeypair(t)
	fixture := machineFixture()
	for i := range fixture.Machines {
		if fixture.Machines[i].ID == testMachine {
			fixture.Machines[i].PublicKey = machine.public
			fixture.Machines[i].WorkspacePrivate = private
		}
	}
	for i := range fixture.Users {
		if fixture.Users[i].ID == "u-viewer" {
			fixture.Users[i].PublicKey = ""
			fixture.Users[i].Devices = []DeviceKey{{DeviceID: relayTestMemberDevice, PublicKey: member.public}}
		}
	}
	harness := newMachineHarnessOver(t, NewFixtureStore(fixture))
	key, _, err := GenerateGrantKey()
	if err != nil {
		t.Fatal(err)
	}
	harness.deps.GrantKey = key
	scopeKey := make([]byte, 32)
	_, _ = rand.Read(scopeKey)

	// What the daemon publishes: the machine key, sealed by the machine to the relay grantee.
	var nonce [24]byte
	_, _ = rand.Read(nonce[:])
	sealed := box.Seal(nil, scopeKey, &nonce, &key.curvePublic, &machine.curveSecret)
	epoch := 0
	harness.grants.grants[testMachine+"\x00"+RelayGranteeUserID] = []KeyGrant{{
		Scope: "machine", MachineID: testMachine, GranteeUserID: RelayGranteeUserID,
		GranteeDeviceID: key.DeviceID(), BoxedKey: base64.StdEncoding.EncodeToString(sealed),
		Nonce: base64.StdEncoding.EncodeToString(nonce[:]), SenderPubKey: machine.public, KeyID: &epoch,
	}}
	return relayWorld{harness: harness, key: key, machine: machine, member: member, scopeKey: scopeKey}
}

func (w relayWorld) keys(t *testing.T, token string) (int, []KeyGrant) {
	t.Helper()
	answer := w.harness.call(t, http.MethodGet, "/machines/"+testMachine+"/keys", token, nil)
	if answer.Status != http.StatusOK {
		return answer.Status, nil
	}
	var grants []KeyGrant
	answer.json(t, &grants)
	return answer.Status, grants
}

// opens reports whether any grant opens, with `secret`, to exactly the machine's scope key.
func (w relayWorld) opens(grants []KeyGrant, secret [32]byte) bool {
	for _, grant := range grants {
		sender, err := base64.StdEncoding.DecodeString(grant.SenderPubKey)
		if err != nil {
			continue
		}
		senderCurve, ok := edToCurvePublic(sender)
		if !ok {
			continue
		}
		raw, _ := base64.StdEncoding.DecodeString(grant.Nonce)
		boxed, _ := base64.StdEncoding.DecodeString(grant.BoxedKey)
		var nonce [24]byte
		copy(nonce[:], raw)
		if got, ok := box.Open(nil, boxed, &nonce, &senderCurve, &secret); ok && string(got) == string(w.scopeKey) {
			return true
		}
	}
	return false
}

func TestAnAdmittedMemberIsServedTheRelayHeldKey(t *testing.T) {
	world := newRelayWorld(t, false)
	status, grants := world.keys(t, "u-viewer")
	if status != http.StatusOK {
		t.Fatalf("an admitted member was refused /keys: %d", status)
	}
	if !world.opens(grants, world.member.curveSecret) {
		t.Fatal("an admitted member with no daemon-sealed grant was not served the relay-held key")
	}
	for _, grant := range grants {
		if grant.GranteeUserID != "u-viewer" {
			t.Fatalf("a grant addressed to %q was served to u-viewer", grant.GranteeUserID)
		}
		if grant.SenderPubKey != world.key.PublicKey() {
			t.Fatalf("a re-sealed grant names sender %q, want the relay key", grant.SenderPubKey)
		}
	}
	// Re-seals are never stored: the next reader's access is decided again.
	if rows := world.harness.grants.grants[testMachine+"\x00u-viewer"]; len(rows) != 0 {
		t.Fatalf("serving stored %d rows for the reader", len(rows))
	}
	// Nobody else can open what u-viewer was served.
	stranger := newEdKeypair(t)
	if world.opens(grants, stranger.curveSecret) {
		t.Fatal("a key re-sealed to u-viewer opens for somebody else")
	}
}

// The authorization that is now the only thing between members: a stranger, a member the role grid
// shuts out, and a member with a `denied` override each get the concealed 401 and no key.
func TestTheRelayServesNoKeyToSomebodyTheMachineDoesNotAdmit(t *testing.T) {
	world := newRelayWorld(t, false)
	ctx := context.Background()
	if status, grants := world.keys(t, testStranger); status != http.StatusUnauthorized || grants != nil {
		t.Fatalf("a stranger got %d with %d grants", status, len(grants))
	}
	if err := world.harness.registry.ReplaceMachineRoleGrid(ctx, testMachine, map[Role]Permission{RoleViewer: PermissionNone}); err != nil {
		t.Fatal(err)
	}
	if status, _ := world.keys(t, "u-viewer"); status != http.StatusUnauthorized {
		t.Fatalf("a member the grid shuts out got %d", status)
	}
	if err := world.harness.registry.ReplaceMachineRoleGrid(ctx, testMachine, map[Role]Permission{RoleViewer: PermissionRead}); err != nil {
		t.Fatal(err)
	}
	if err := world.harness.registry.UpsertShare(ctx, testMachine, "u-viewer", ShareDenied); err != nil {
		t.Fatal(err)
	}
	if status, _ := world.keys(t, "u-viewer"); status != http.StatusUnauthorized {
		t.Fatalf("a denied member got %d", status)
	}
	// The machine itself is never served keys either.
	if status, _ := world.keys(t, "machine:"+testMachine); status != http.StatusUnauthorized {
		t.Fatalf("a machine principal got %d", status)
	}
}

// A member whose access is revoked loses it from then on: the next request is refused, and nothing
// stored lets them keep reading new keys. (Keys already handed out stay valid until the daemon's
// revocation rotation -- `crates/cadre-forwarder/tests/relay_grantee.rs` asserts the relay is sealed
// the rotated key, and this asserts the relay serves the rotated key only to current readers.)
func TestARevokedMemberIsServedNothingFromThenOn(t *testing.T) {
	world := newRelayWorld(t, false)
	if status, grants := world.keys(t, "u-viewer"); status != http.StatusOK || !world.opens(grants, world.member.curveSecret) {
		t.Fatalf("precondition: the member was not served (%d)", status)
	}
	if err := world.harness.registry.UpsertShare(context.Background(), testMachine, "u-viewer", ShareDenied); err != nil {
		t.Fatal(err)
	}
	if status, grants := world.keys(t, "u-viewer"); status != http.StatusUnauthorized || world.opens(grants, world.member.curveSecret) {
		t.Fatalf("a revoked member was still served: %d", status)
	}
	// The rotation: the daemon seals a fresh key to the relay. The owner gets it; the revoked
	// member does not.
	fresh := make([]byte, 32)
	_, _ = rand.Read(fresh)
	var nonce [24]byte
	_, _ = rand.Read(nonce[:])
	sealed := box.Seal(nil, fresh, &nonce, &world.key.curvePublic, &world.machine.curveSecret)
	rows := world.harness.grants.grants[testMachine+"\x00"+RelayGranteeUserID]
	rows[0].BoxedKey = base64.StdEncoding.EncodeToString(sealed)
	rows[0].Nonce = base64.StdEncoding.EncodeToString(nonce[:])
	world.scopeKey = fresh
	if status, _ := world.keys(t, "u-viewer"); status != http.StatusUnauthorized {
		t.Fatalf("a revoked member reached the rotated key: %d", status)
	}
}

// A token naming a device that is not live -- revoked, or never the caller's -- gets nothing.
func TestATokenForADeviceThatIsNotLiveIsServedNothing(t *testing.T) {
	world := newRelayWorld(t, false)
	status, grants := world.keys(t, "u-viewer@d-revoked")
	if status != http.StatusOK {
		t.Fatalf("/keys answered %d", status)
	}
	if len(grants) != 0 {
		t.Fatalf("a token for a device that is not live was served %d grants", len(grants))
	}
	status, grants = world.keys(t, "u-viewer@"+relayTestMemberDevice)
	if status != http.StatusOK || !world.opens(grants, world.member.curveSecret) {
		t.Fatal("a token for the live device was not served")
	}
}

// The daemon's own grant wins: a device holding a stored row for the slot is not re-sealed a second.
func TestADaemonSealedGrantIsNotDuplicatedByARelaySeal(t *testing.T) {
	world := newRelayWorld(t, false)
	epoch := 0
	world.harness.grants.grants[testMachine+"\x00u-viewer"] = []KeyGrant{{
		Scope: "machine", MachineID: testMachine, GranteeUserID: "u-viewer", GranteeDeviceID: relayTestMemberDevice,
		BoxedKey: "Ym94", Nonce: "bm9uY2U=", SenderPubKey: world.machine.public, KeyID: &epoch,
	}}
	_, grants := world.keys(t, "u-viewer")
	if len(grants) != 1 || grants[0].SenderPubKey != world.machine.public {
		t.Fatalf("the daemon's grant was duplicated or replaced: %+v", grants)
	}
}

// No relay serving where the relay may not hold keys: a workspace that is not trusted, or no key.
func TestNothingIsReSealedOutsideATrustedWorkspaceOrWithoutAKey(t *testing.T) {
	private := newRelayWorld(t, true)
	if _, grants := private.keys(t, "u-viewer"); len(grants) != 0 {
		t.Fatalf("a machine in a workspace that is not trusted was served %d relay seals", len(grants))
	}
	off := newRelayWorld(t, false)
	off.harness.deps.GrantKey = nil
	if _, grants := off.keys(t, "u-viewer"); len(grants) != 0 {
		t.Fatalf("a relay with no grant key served %d relay seals", len(grants))
	}
}

// A relay row is authenticated against the machine's **enrolled** key: one sealed by any other key
// -- an uplink that asserted somebody else's senderPublicKey, or a planted row -- is not served.
func TestARelayRowNotSealedByTheEnrolledMachineKeyIsNotServed(t *testing.T) {
	world := newRelayWorld(t, false)
	impostor := newEdKeypair(t)
	var nonce [24]byte
	_, _ = rand.Read(nonce[:])
	sealed := box.Seal(nil, world.scopeKey, &nonce, &world.key.curvePublic, &impostor.curveSecret)
	rows := world.harness.grants.grants[testMachine+"\x00"+RelayGranteeUserID]
	rows[0].BoxedKey = base64.StdEncoding.EncodeToString(sealed)
	rows[0].Nonce = base64.StdEncoding.EncodeToString(nonce[:])
	rows[0].SenderPubKey = impostor.public
	if _, grants := world.keys(t, "u-viewer"); len(grants) != 0 {
		t.Fatalf("a relay row sealed by a key other than the machine's was served (%d grants)", len(grants))
	}
}

func TestTheRelayKeyRouteAdmitsReadersAndTheMachineAndConcealsEverybodyElse(t *testing.T) {
	world := newRelayWorld(t, false)
	for _, token := range []string{"u-viewer", testOwner, "machine:" + testMachine} {
		answer := world.harness.call(t, http.MethodGet, "/machines/"+testMachine+"/relay-key", token, nil)
		if answer.Status != http.StatusOK {
			t.Fatalf("%s was refused the relay key: %d", token, answer.Status)
		}
		var got relayKeyResponse
		answer.json(t, &got)
		if !got.Held || got.PublicKey != world.key.PublicKey() || got.WorkspaceID != testWorkspace {
			t.Fatalf("%s got %+v", token, got)
		}
	}
	stranger := world.harness.call(t, http.MethodGet, "/machines/"+testMachine+"/relay-key", testStranger, nil)
	unknown := world.harness.call(t, http.MethodGet, "/machines/m-nope/relay-key", testStranger, nil)
	other := world.harness.call(t, http.MethodGet, "/machines/"+testMachine+"/relay-key", "machine:m-other", nil)
	if stranger.Status != http.StatusUnauthorized || stranger != unknown || other != unknown {
		t.Fatalf("the relay-key refusals are distinguishable:\n stranger %+v\n unknown %+v\n other %+v", stranger, unknown, other)
	}
	world.harness.deps.GrantKey = nil
	off := world.harness.call(t, http.MethodGet, "/machines/"+testMachine+"/relay-key", "u-viewer", nil)
	if off.Status != http.StatusOK || off.Body != `{"held":false}` {
		t.Fatalf("with no grant key the relay-key route answered %d %s, want 200 {\"held\":false}", off.Status, off.Body)
	}
}
