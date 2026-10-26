package challenge

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"testing"
)

// The vector `packages/transport/src/relay-client.test.ts` and `crates/cadre-cli/src/verbs/pair.rs`
// pin too (#995 §2): Ed25519 seed 0x00..0x1f, nonce 0xff..0xe0. Ed25519 is deterministic, so the
// signature is a fixed string in every language.
const (
	vectorPublicKey  = "A6EHv/POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg="
	vectorNonce      = "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA="
	vectorTranscript = "cadre-key-binding:v1:enroll-machine:A6EHv/POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg=://79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA="
	vectorSignature  = "g+91IzaKSVQZPXifmGrNm6CkeN2f1OAwbk4RI13I3he6nP5B3yfF6SrcjNMK/Pf1W4gSBA/0m7lXmoqy4vA3DA=="
)

func TestTheKeyBindingTranscriptIsThePinnedLiteral(t *testing.T) {
	if KeyBindingPrefix != "cadre-key-binding:v1:" {
		t.Fatalf("KeyBindingPrefix = %q", KeyBindingPrefix)
	}
	if got := KeyBindingTranscript(PurposeEnrollMachine, vectorPublicKey, vectorNonce); got != vectorTranscript {
		t.Fatalf("transcript = %q, want %q", got, vectorTranscript)
	}
	seed := make([]byte, 32)
	for i := range seed {
		seed[i] = byte(i)
	}
	private := ed25519.NewKeyFromSeed(seed)
	if got := base64.StdEncoding.EncodeToString(ed25519.Sign(private, []byte(vectorTranscript))); got != vectorSignature {
		t.Fatalf("signature = %q, want %q", got, vectorSignature)
	}
	for purpose, want := range map[string]string{
		PurposeDeviceRegister: "device-register", PurposeDeviceStart: "device-start", PurposeEnrollMachine: "enroll-machine",
	} {
		if purpose != want {
			t.Errorf("purpose %q, want %q", purpose, want)
		}
	}
}

// bindingKeyPair also signs the binding transcript for a purpose.
func bindingKeyPair(t *testing.T) (publicKey string, signNonce func(string) string, signBinding func(purpose, nonce string) string) {
	t.Helper()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	publicKey = base64.StdEncoding.EncodeToString(public)
	signNonce = func(nonce string) string {
		raw, err := base64.StdEncoding.DecodeString(nonce)
		if err != nil {
			t.Fatal(err)
		}
		return base64.StdEncoding.EncodeToString(ed25519.Sign(private, raw))
	}
	signBinding = func(purpose, nonce string) string {
		return base64.StdEncoding.EncodeToString(ed25519.Sign(private, []byte(KeyBindingTranscript(purpose, publicKey, nonce))))
	}
	return publicKey, signNonce, signBinding
}

// The acceptance criterion: a binding proof and a sign-in signature are different byte strings, and
// neither verifies as the other.
func TestABindingProofIsNotASignInSignature(t *testing.T) {
	store := New(Config{})
	publicKey, _, signBinding := bindingKeyPair(t)
	issued, err := store.Create(publicKey)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := store.Consume(issued.ChallengeID, signBinding(PurposeDeviceRegister, issued.Nonce)); ok {
		t.Fatal("a key-binding proof was accepted as a sign-in signature")
	}
}

func TestASignInSignatureIsNotABindingProofOnceTheWindowCloses(t *testing.T) {
	store := New(Config{})
	publicKey, signNonce, _ := bindingKeyPair(t)
	issued, _ := store.Create(publicKey)
	if _, _, ok := store.ConsumeFor(issued.ChallengeID, signNonce(issued.Nonce), PurposeDeviceRegister, false); ok {
		t.Fatal("a bare-nonce signature was accepted as a binding proof with the legacy form refused")
	}
}

// The compatibility window: the bare form is accepted, and reported as legacy so the route logs it.
func TestTheBareFormIsAcceptedAndReportedDuringTheWindow(t *testing.T) {
	store := New(Config{})
	publicKey, signNonce, signBinding := bindingKeyPair(t)

	issued, _ := store.Create(publicKey)
	got, legacy, ok := store.ConsumeFor(issued.ChallengeID, signNonce(issued.Nonce), PurposeDeviceStart, true)
	if !ok || !legacy || got != publicKey {
		t.Fatalf("bare form in the window: (%q, legacy=%v, %v)", got, legacy, ok)
	}
	issued, _ = store.Create(publicKey)
	got, legacy, ok = store.ConsumeFor(issued.ChallengeID, signBinding(PurposeDeviceStart, issued.Nonce), PurposeDeviceStart, true)
	if !ok || legacy || got != publicKey {
		t.Fatalf("transcript form in the window: (%q, legacy=%v, %v)", got, legacy, ok)
	}
}

func TestABindingProofIsBoundToItsPurposeAndIsSingleUse(t *testing.T) {
	store := New(Config{})
	publicKey, _, signBinding := bindingKeyPair(t)
	issued, _ := store.Create(publicKey)
	if _, _, ok := store.ConsumeFor(issued.ChallengeID, signBinding(PurposeDeviceRegister, issued.Nonce), PurposeEnrollMachine, true); ok {
		t.Fatal("a device-register proof was accepted for enrolment")
	}
	issued, _ = store.Create(publicKey)
	proof := signBinding(PurposeEnrollMachine, issued.Nonce)
	if _, _, ok := store.ConsumeFor(issued.ChallengeID, proof, PurposeEnrollMachine, false); !ok {
		t.Fatal("a valid enrolment proof was refused")
	}
	if _, _, ok := store.ConsumeFor(issued.ChallengeID, proof, PurposeEnrollMachine, false); ok {
		t.Fatal("a replayed enrolment proof was accepted")
	}
}
