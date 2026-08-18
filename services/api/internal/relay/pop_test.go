package relay

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/tokens"
)

/*
Proof of possession at connect (issue #153).

server_test.go's `hello` answers the challenge transparently, because a machine handshake is a
precondition of almost every case in this package rather than the thing under test. This file
drives the exchange by hand, so it can get it wrong on purpose.

Every case below was watched to fail with the corresponding check removed from pop.go -- the
thumbprint comparison, the signature verification, and the "the next message must be a proof"
rule. A suite that only ever presents a valid proof would pass against a relay that never
checked one.
*/

// popClient is a client mid-handshake: `hello` has been sent and the challenge received, so a
// test can decide what to answer with.
type popClient struct {
	*client
	nonce string
	id    string
}

// helloAwaitingProof sends `hello` and returns the challenge the relay posed.
func (h *harness) helloAwaitingProof(t *testing.T, token, id string) *popClient {
	t.Helper()
	c := h.dial(t)
	c.sendJSON("hello", id, map[string]string{"token": token})
	envelope := c.next(5 * time.Second)
	if envelope.Type != "challenge" {
		t.Fatalf("expected a challenge before ready, got %+v", envelope)
	}
	// Echoed like `ready`, so a client can tell this relay's challenge from anything else that
	// might have arrived on the socket.
	if envelope.ID == nil || *envelope.ID != id {
		t.Fatalf("challenge echoed id %v, want %q", envelope.ID, id)
	}
	var payload popChallenge
	if err := json.Unmarshal(envelope.Data, &payload); err != nil {
		t.Fatalf("cannot read the challenge payload %s: %v", envelope.Data, err)
	}
	raw, err := tokens.MachineKeyEncoding.DecodeString(payload.Nonce)
	if err != nil || len(raw) != popNonceSize {
		t.Fatalf("nonce %q is not %d base64 bytes (%v)", payload.Nonce, popNonceSize, err)
	}
	return &popClient{client: c, nonce: payload.Nonce, id: id}
}

// signProof produces the answer a daemon holding `private` would send.
func signProof(publicKey string, private ed25519.PrivateKey, machineID, nonce string) map[string]string {
	return map[string]string{
		"publicKey": publicKey,
		"signature": tokens.MachineKeyEncoding.EncodeToString(
			ed25519.Sign(private, popTranscript(machineID, nonce)),
		),
	}
}

// TestAValidProofAdmitsTheMachine is the positive control. Without it every refusal below would
// be satisfied by a relay that refused everything.
func TestAValidProofAdmitsTheMachine(t *testing.T) {
	h := newHarness(t, testFixture(), nil)
	publicKey, private := testMachineKeyPair()

	c := h.helloAwaitingProof(t, h.token(t, tokens.KindMachine, testMachine), "hm")
	c.sendJSON("proof", c.id, signProof(publicKey, private, testMachine, c.nonce))

	envelope := c.next(5 * time.Second)
	if envelope.Type != "ready" {
		t.Fatalf("expected ready after a valid proof, got %+v", envelope)
	}
}

// TestAMachineTokenWithNoCnfIsRefused is the backward-compatibility decision, asserted rather
// than described: a token minted before #153 -- or by any issuer that omits the claim -- does not
// connect, and it is refused *before* a challenge is posed, because there is nothing to challenge
// against.
//
// 4401 and not 4403: the token itself is the thing that was refused, so it takes §3's uniform
// verdict. That difference is what lets a daemon tell "my credential is wrong" from "I do not
// hold this machine's key".
func TestAMachineTokenWithNoCnfIsRefused(t *testing.T) {
	h := newHarness(t, testFixture(), nil)
	c := h.dial(t)
	c.sendJSON("hello", "hm", map[string]string{"token": unboundMachineToken(t, testMachine)})

	if code := c.closeCode(5 * time.Second); code != CloseUnauthorized {
		t.Fatalf("close code %d, want %d for a token carrying no binding", code, CloseUnauthorized)
	}
}

// TestAProofSignedByAnotherKeyIsRefused is the stolen-token case in its purest form: the attacker
// holds a genuine, unexpired, correctly-audienced machine token and any key it likes. It is
// refused on the thumbprint, before a signature is verified.
func TestAProofSignedByAnotherKeyIsRefused(t *testing.T) {
	h := newHarness(t, testFixture(), nil)
	stolenSeed := sha256.Sum256([]byte("an attacker's own key"))
	attackerPrivate := ed25519.NewKeyFromSeed(stolenSeed[:])
	attackerPublic, _ := attackerPrivate.Public().(ed25519.PublicKey)

	c := h.helloAwaitingProof(t, h.token(t, tokens.KindMachine, testMachine), "hm")
	c.sendJSON("proof", c.id, signProof(
		tokens.MachineKeyEncoding.EncodeToString(attackerPublic), attackerPrivate, testMachine, c.nonce,
	))

	if code := c.closeCode(5 * time.Second); code != CloseProofFailed {
		t.Fatalf("close code %d, want %d", code, CloseProofFailed)
	}
}

// TestAProofPresentingTheRightKeyWithAWrongSignatureIsRefused kills the other half: a peer that
// knows the machine's *public* key -- which is not a secret, it is a database column and it
// travels in every `POST /auth/challenge` -- must not get in by presenting it.
func TestAProofPresentingTheRightKeyWithAWrongSignatureIsRefused(t *testing.T) {
	h := newHarness(t, testFixture(), nil)
	publicKey, _ := testMachineKeyPair()
	otherSeed := sha256.Sum256([]byte("some other key entirely"))
	other := ed25519.NewKeyFromSeed(otherSeed[:])

	c := h.helloAwaitingProof(t, h.token(t, tokens.KindMachine, testMachine), "hm")
	// The right key, a signature by a different one -- so the thumbprint matches and only the
	// Ed25519 verification can refuse this.
	c.sendJSON("proof", c.id, map[string]string{
		"publicKey": publicKey,
		"signature": tokens.MachineKeyEncoding.EncodeToString(
			ed25519.Sign(other, popTranscript(testMachine, c.nonce)),
		),
	})

	if code := c.closeCode(5 * time.Second); code != CloseProofFailed {
		t.Fatalf("close code %d, want %d", code, CloseProofFailed)
	}
}

/*
TestASignatureFromAnotherConnectionIsRefused is the replay case, and it is the one the whole
design turns on.

An attacker who has captured a complete, valid proof off the wire -- the key and the signature,
both of which are public -- replays it verbatim on a connection of its own. It must fail, because
the signature covers *that* connection's nonce and this connection has a different one.

Note what the test does not need to arrange: no timing, no expiry, no second machine. The first
connection is left open and admitted, so this is not "a stale proof" but a live one.
*/
func TestASignatureFromAnotherConnectionIsRefused(t *testing.T) {
	h := newHarness(t, testFixture(), nil)
	publicKey, private := testMachineKeyPair()
	token := h.token(t, tokens.KindMachine, testMachine)

	// The victim's connection, driven to completion so the captured proof is one the relay
	// demonstrably accepted.
	victim := h.helloAwaitingProof(t, token, "hm-1")
	captured := signProof(publicKey, private, testMachine, victim.nonce)
	victim.sendJSON("proof", victim.id, captured)
	if envelope := victim.next(5 * time.Second); envelope.Type != "ready" {
		t.Fatalf("the captured proof was not one the relay accepts: %+v", envelope)
	}

	// The attacker's connection, replaying it byte for byte.
	attacker := h.helloAwaitingProof(t, token, "hm-2")
	if attacker.nonce == victim.nonce {
		t.Fatal("two connections were posed the same nonce, which would make every proof replayable")
	}
	attacker.sendJSON("proof", attacker.id, captured)

	if code := attacker.closeCode(5 * time.Second); code != CloseProofFailed {
		t.Fatalf("close code %d, want %d", code, CloseProofFailed)
	}
}

// TestAProofForAnotherMachineIsRefused pins the machine id in the transcript. Without it a proof
// made for one machine principal would answer another's challenge, which matters the moment one
// key is ever enrolled twice.
func TestAProofForAnotherMachineIsRefused(t *testing.T) {
	h := newHarness(t, testFixture(), nil)
	publicKey, private := testMachineKeyPair()

	c := h.helloAwaitingProof(t, h.token(t, tokens.KindMachine, testMachine), "hm")
	c.sendJSON("proof", c.id, signProof(publicKey, private, "m-somebody-else", c.nonce))

	if code := c.closeCode(5 * time.Second); code != CloseProofFailed {
		t.Fatalf("close code %d, want %d", code, CloseProofFailed)
	}
}

// TestABareNonceSignatureIsNotAProof pins the domain separator. `POST /auth/challenge` makes the
// same key sign a bare 32-byte nonce; without the `cadre-relay-pop:v1:` prefix a signature
// obtained from this relay would be a valid answer to that route, making the relay a signing
// oracle for the identity service.
func TestABareNonceSignatureIsNotAProof(t *testing.T) {
	h := newHarness(t, testFixture(), nil)
	publicKey, private := testMachineKeyPair()

	c := h.helloAwaitingProof(t, h.token(t, tokens.KindMachine, testMachine), "hm")
	nonce, err := tokens.MachineKeyEncoding.DecodeString(c.nonce)
	if err != nil {
		t.Fatalf("cannot decode the nonce: %v", err)
	}
	c.sendJSON("proof", c.id, map[string]string{
		"publicKey": publicKey,
		"signature": tokens.MachineKeyEncoding.EncodeToString(ed25519.Sign(private, nonce)),
	})

	if code := c.closeCode(5 * time.Second); code != CloseProofFailed {
		t.Fatalf("close code %d, want %d", code, CloseProofFailed)
	}
}

// TestAnythingButAProofEndsTheHandshake pins that the relay stops reading rather than waiting.
// A peer that could keep sending after a challenge would hold an unproven machine socket open for
// the rest of the handshake budget.
func TestAnythingButAProofEndsTheHandshake(t *testing.T) {
	for _, testCase := range []struct {
		name    string
		payload map[string]string
		kind    string
	}{
		{name: "another hello", kind: "hello", payload: map[string]string{"token": "x"}},
		{name: "a room request", kind: "room", payload: map[string]string{"type": "machine.join"}},
		{name: "a proof with no signature", kind: "proof", payload: map[string]string{"publicKey": "x"}},
		{name: "a proof with no key", kind: "proof", payload: map[string]string{"signature": "x"}},
		{name: "a proof whose key is not one", kind: "proof", payload: map[string]string{
			"publicKey": "not base64 at all!!", "signature": "AAAA",
		}},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			h := newHarness(t, testFixture(), nil)
			c := h.helloAwaitingProof(t, h.token(t, tokens.KindMachine, testMachine), "hm")
			c.sendJSON(testCase.kind, c.id, testCase.payload)
			if code := c.closeCode(5 * time.Second); code != CloseProofFailed {
				t.Fatalf("close code %d, want %d", code, CloseProofFailed)
			}
		})
	}
}

// TestASilentPeerIsClosedByTheHandshakeDeadline pins that the challenge runs *inside* the existing
// deadline and needed no timeout of its own: a peer that receives a challenge and says nothing is
// closed with 4408, by the timer that was already armed when `hello` arrived.
func TestASilentPeerIsClosedByTheHandshakeDeadline(t *testing.T) {
	h := newHarness(t, testFixture(), func(config *Config) {
		config.HandshakeTimeout = 150 * time.Millisecond
	})
	c := h.helloAwaitingProof(t, h.token(t, tokens.KindMachine, testMachine), "hm")
	if code := c.closeCode(5 * time.Second); code != CloseHandshakeTimeout {
		t.Fatalf("close code %d, want %d", code, CloseHandshakeTimeout)
	}
}

/*
TestAFailedProofNeverJoinsTheMachineRoom is the placement assertion, and it is why the check sits
where it does rather than beside dropIfRevoked.

A peer that cannot prove possession is not the machine. If the proof were checked after the
principal room were joined -- or after `attach` -- then for the length of that window an impostor
would be in `uplink:<id>`, and `fanoutTargeted` would deliver another connection's frame to it.
The observable consequence asserted here is `attach`'s: an unproven machine is never announced
online to the people who may see it.
*/
func TestAFailedProofNeverJoinsTheMachineRoom(t *testing.T) {
	h := newHarness(t, testFixture(), nil)

	// A viewer who would be told about this machine coming online.
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "hu")
	owner.expectEvent(2*time.Second, "registry")
	if !owner.room(map[string]string{"type": "machine.join", "machineId": testMachine}, "r1") {
		t.Fatal("the owner could not join the machine room")
	}

	stolenSeed := sha256.Sum256([]byte("an impostor's key"))
	impostor := ed25519.NewKeyFromSeed(stolenSeed[:])
	impostorPublic, _ := impostor.Public().(ed25519.PublicKey)

	c := h.helloAwaitingProof(t, h.token(t, tokens.KindMachine, testMachine), "hm")
	c.sendJSON("proof", c.id, signProof(
		tokens.MachineKeyEncoding.EncodeToString(impostorPublic), impostor, testMachine, c.nonce,
	))
	if code := c.closeCode(5 * time.Second); code != CloseProofFailed {
		t.Fatalf("close code %d, want %d", code, CloseProofFailed)
	}

	// Nothing was announced, so nothing attached: the impostor was never in a room.
	owner.expectNoEvent(300 * time.Millisecond)
}

// TestAFailedProofIsDistinguishableFromARevocation is the wire-level half of the close-code
// decision. A revocation is `ready` -> `revoked` -> 1000; a failed proof is a bare 4403 with no
// `ready` and no terminal event. A client that could not tell them apart would either retry an
// unfixable key problem forever or treat a revocation as a protocol bug.
func TestAFailedProofIsDistinguishableFromARevocation(t *testing.T) {
	h := newHarness(t, testFixture(), nil)
	otherSeed := sha256.Sum256([]byte("not the machine's key"))
	other := ed25519.NewKeyFromSeed(otherSeed[:])
	otherPublic, _ := other.Public().(ed25519.PublicKey)

	c := h.helloAwaitingProof(t, h.token(t, tokens.KindMachine, testMachine), "hm")
	c.sendJSON("proof", c.id, signProof(
		tokens.MachineKeyEncoding.EncodeToString(otherPublic), other, testMachine, c.nonce,
	))

	if code := c.closeCode(5 * time.Second); code != CloseProofFailed {
		t.Fatalf("close code %d, want %d", code, CloseProofFailed)
	}
	// No `ready` and no `revoked` reached the client: the channel was closed by the pump when the
	// relay hung up, with nothing in it.
	select {
	case envelope, ok := <-c.messages:
		if ok {
			t.Fatalf("a failed proof wrote %+v before closing; only the close code should say no", envelope)
		}
	default:
	}
	if code := websocket.StatusCode(CloseRevoked); code == websocket.StatusCode(CloseProofFailed) {
		t.Fatal("the revocation close code and the proof-failure close code are the same number")
	}
}

// TestAUserHandshakeIsNotChallenged pins the other half of the kind-keyed rule: nothing challenges
// a user connection, so a user token's handshake is exactly what it was before #153.
func TestAUserHandshakeIsNotChallenged(t *testing.T) {
	h := newHarness(t, testFixture(), nil)
	c := h.dialInterleaved(t)
	c.sendJSON("hello", "hu", map[string]string{"token": h.token(t, tokens.KindUser, testOwner)})
	if envelope := c.next(5 * time.Second); envelope.Type != "ready" {
		t.Fatalf("expected ready with no challenge in front of it, got %+v", envelope)
	}
}

// unboundMachineToken hand-builds a machine token with **no** `cnf`: the credential every daemon
// deployed before #153 holds.
//
// Hand-built because tokens.IssueAccessToken refuses to mint one -- which is the point of that
// refusal, and is why this test has to reach around it. Signed with the harness's own seed so the
// relay's key set resolves the `kid` and the signature verifies; nothing about this token is
// malformed except the missing binding.
func unboundMachineToken(t *testing.T, machineID string) string {
	t.Helper()
	seed := sha256.Sum256([]byte("relay server test seed"))
	signer, err := tokens.NewSignerFromSeed(seed[:])
	if err != nil {
		t.Fatalf("cannot build a signer: %v", err)
	}
	now := time.Now().UTC()
	header := map[string]string{"alg": "EdDSA", "typ": "JWT", "kid": signer.Kid()}
	claims := map[string]any{
		"iss":  testIssuer,
		"sub":  machineID,
		"aud":  testMachAud,
		"kind": string(tokens.KindMachine),
		"iat":  now.Unix(),
		"exp":  now.Add(time.Hour).Unix(),
	}
	encode := func(value any) string {
		raw, err := json.Marshal(value)
		if err != nil {
			t.Fatalf("cannot marshal %+v: %v", value, err)
		}
		return base64.RawURLEncoding.EncodeToString(raw)
	}
	signingInput := encode(header) + "." + encode(claims)
	signature := ed25519.Sign(ed25519.NewKeyFromSeed(seed[:]), []byte(signingInput))
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(signature)
}
