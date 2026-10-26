package relay

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha512"
	"encoding/base64"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"golang.org/x/crypto/nacl/box"
)

// Relay-held keys (issue #980): the grant key, and the `/owner` offer that tells a daemon to seal
// to it. docs/superpowers/specs/2026-10-26-relay-held-keys-design.md §1-2.

// edKeypair is one ed25519 identity with the curve25519 secret a daemon derives from it
// (`convertSecretKey`), so a test can seal exactly as a machine does.
type edKeypair struct {
	public      string
	curveSecret [32]byte
}

func newEdKeypair(t *testing.T) edKeypair {
	t.Helper()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generating an ed25519 key: %v", err)
	}
	pair := edKeypair{public: base64.StdEncoding.EncodeToString(public)}
	digest := sha512.Sum512(private.Seed())
	copy(pair.curveSecret[:], digest[:32])
	pair.curveSecret[0] &= 248
	pair.curveSecret[31] &= 127
	pair.curveSecret[31] |= 64
	return pair
}

func TestAGrantKeyParsesFromASeedOrASecretKeyAndRefusesAMismatch(t *testing.T) {
	_, seed, err := GenerateGrantKey()
	if err != nil {
		t.Fatalf("GenerateGrantKey: %v", err)
	}
	fromSeed, err := ParseGrantKey(seed)
	if err != nil {
		t.Fatalf("a seed was refused: %v", err)
	}
	raw, _ := base64.StdEncoding.DecodeString(seed)
	full := ed25519.NewKeyFromSeed(raw)
	fromFull, err := ParseGrantKey(base64.StdEncoding.EncodeToString(full))
	if err != nil {
		t.Fatalf("a 64-byte secret key was refused: %v", err)
	}
	if fromSeed.PublicKey() != fromFull.PublicKey() || fromSeed.DeviceID() != fromFull.DeviceID() {
		t.Fatal("the two encodings of one key parse to different identities")
	}
	if !strings.HasPrefix(fromSeed.DeviceID(), "relay:") || len(fromSeed.DeviceID()) != len("relay:")+16 {
		t.Fatalf("device id %q is not relay:<16 hex>", fromSeed.DeviceID())
	}
	tampered := append([]byte(nil), full...)
	tampered[40] ^= 1
	if _, err := ParseGrantKey(base64.StdEncoding.EncodeToString(tampered)); err == nil {
		t.Fatal("a secret key whose public half does not match its seed was accepted")
	}
	for _, bad := range []string{"not base64!", base64.StdEncoding.EncodeToString(make([]byte, 31))} {
		if _, err := ParseGrantKey(bad); err == nil {
			t.Fatalf("%q was accepted as a grant key", bad)
		}
	}
}

// The relay opens a box a machine sealed to it -- authenticated against the machine's *enrolled* key,
// not the row's asserted sender -- and re-seals the key so the reader's own secret opens it.
func TestTheRelayOpensAMachinesGrantAndReSealsItToAReader(t *testing.T) {
	key, _, err := GenerateGrantKey()
	if err != nil {
		t.Fatal(err)
	}
	machine := newEdKeypair(t)
	reader := newEdKeypair(t)
	impostor := newEdKeypair(t)
	scopeKey := make([]byte, 32)
	_, _ = rand.Read(scopeKey)

	var nonce [24]byte
	_, _ = rand.Read(nonce[:])
	sealed := box.Seal(nil, scopeKey, &nonce, &key.curvePublic, &machine.curveSecret)
	grant := KeyGrant{
		BoxedKey: base64.StdEncoding.EncodeToString(sealed), Nonce: base64.StdEncoding.EncodeToString(nonce[:]),
		SenderPubKey: impostor.public, // asserted by the uplink; must not be what opens it
	}
	opened, ok := key.open(grant, machine.public)
	if !ok || string(opened) != string(scopeKey) {
		t.Fatal("the relay could not open a grant its machine sealed to it")
	}
	if _, ok := key.open(grant, impostor.public); ok {
		t.Fatal("a grant opened against a sender other than the one that sealed it")
	}

	boxed, n, ok := key.sealTo(scopeKey, reader.public)
	if !ok {
		t.Fatal("re-sealing to a valid reader key failed")
	}
	boxedRaw, _ := base64.StdEncoding.DecodeString(boxed)
	nRaw, _ := base64.StdEncoding.DecodeString(n)
	var rn [24]byte
	copy(rn[:], nRaw)
	got, ok := box.Open(nil, boxedRaw, &rn, &key.curvePublic, &reader.curveSecret)
	if !ok || string(got) != string(scopeKey) {
		t.Fatal("the reader could not open what the relay re-sealed")
	}
	if _, ok := box.Open(nil, boxedRaw, &rn, &key.curvePublic, &impostor.curveSecret); ok {
		t.Fatal("somebody other than the reader opened a re-sealed key")
	}
}

// The low-order guard, on the relay's own sealing: the ed25519 identity (y = 1) maps to curve key 0,
// and a box to it is sealed under a public constant.
func TestTheRelayRefusesToSealToASmallOrderKey(t *testing.T) {
	key, _, err := GenerateGrantKey()
	if err != nil {
		t.Fatal(err)
	}
	identity := make([]byte, 32)
	identity[0] = 1
	if _, _, ok := key.sealTo([]byte("k"), base64.StdEncoding.EncodeToString(identity)); ok {
		t.Fatal("the relay sealed a key to the ed25519 identity point")
	}
}

func TestTheOwnerRouteOffersTheRelayOnlyForATrustedWorkspace(t *testing.T) {
	fixture := machineFixture()
	fixture.Machines = append(fixture.Machines, FixtureMachine{
		ID: "m-private", OwnerUserID: testOwner, WorkspaceID: "w-private", WorkspacePrivate: true, Shared: true,
	})
	harness := newMachineHarnessOver(t, NewFixtureStore(fixture))
	offer := func(machine string) *relayGranteeOffer {
		t.Helper()
		answer := harness.call(t, http.MethodGet, "/machines/"+machine+"/owner", testOwner, nil)
		if answer.Status != http.StatusOK {
			t.Fatalf("GET /machines/%s/owner answered %d", machine, answer.Status)
		}
		var owner machineOwnerResponse
		answer.json(t, &owner)
		return owner.RelayGrantee
	}

	if got := offer(testMachine); got != nil {
		t.Fatalf("a relay with no grant key offered itself: %+v", got)
	}
	key, _, err := GenerateGrantKey()
	if err != nil {
		t.Fatal(err)
	}
	harness.deps.GrantKey = key
	got := offer(testMachine)
	if got == nil {
		t.Fatal("a relay with a grant key did not offer itself for a trusted workspace's machine")
	}
	want := relayGranteeOffer{UserID: RelayGranteeUserID, DeviceID: key.DeviceID(), PublicKey: key.PublicKey(), WorkspaceID: testWorkspace}
	if *got != want {
		t.Fatalf("the offer is %+v, want %+v", *got, want)
	}
	if got := offer(testPersonalMachine); got != nil {
		t.Fatalf("the relay offered itself for a machine in no workspace: %+v", got)
	}
	if got := offer("m-private"); got != nil {
		t.Fatalf("the relay offered itself for a machine in a workspace that is not trusted: %+v", got)
	}
}

// No user can deposit a grant under the reserved relay grantee id, the machine's owner included:
// `POST /machines/{id}/key-grants` admits only a grant for the caller, and no caller is
// `cadre:relay`. Were this to slip, a member could plant the key the relay later re-seals to every
// reader. Pinned here because the design leans on it (§3).
func TestNoUserCanDepositAGrantForTheRelay(t *testing.T) {
	harness := newMachineHarness(t)
	for _, caller := range []string{testOwner, testAdmin, "u-keyless"} {
		answer := harness.call(t, http.MethodPost, "/machines/"+testMachine+"/key-grants", caller, map[string]any{
			"scope": "machine", "machineId": testMachine, "granteeUserId": RelayGranteeUserID,
			"granteeDeviceId": "relay:0000000000000000",
			"boxedKey":        "k", "nonce": "n", "senderPublicKey": "s",
		})
		if answer.Status != http.StatusUnauthorized {
			t.Fatalf("%s deposited a grant for the relay grantee: %d %s", caller, answer.Status, answer.Body)
		}
	}
	if rows := harness.registry.listKeyGrants(testMachine, RelayGranteeUserID); len(rows) != 0 {
		t.Fatalf("a refused deposit stored %d relay rows", len(rows))
	}
}

// A grant key formatted any way a log line might format it never carries its secret.
func TestAGrantKeyNeverFormatsItsSecret(t *testing.T) {
	key, seed, err := GenerateGrantKey()
	if err != nil {
		t.Fatal(err)
	}
	secretB64 := base64.StdEncoding.EncodeToString(key.curveSecret[:])
	for _, verb := range []string{"%v", "%+v", "%#v", "%s"} {
		out := fmt.Sprintf(verb, key)
		raw := strings.Trim(fmt.Sprint(key.curveSecret[:4]), "[]")
		if strings.Contains(out, secretB64) || strings.Contains(out, seed) || strings.Contains(out, raw) ||
			strings.Contains(out, "curveSecret") {
			t.Fatalf("%s printed the grant key's secret: %s", verb, out)
		}
	}
}
