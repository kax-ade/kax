package relay

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"fmt"

	"github.com/coder/websocket"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// Proof of possession for a machine uplink (issue #153): the second half of the handshake, in
// which a peer holding a `kind:"machine"` token proves it also holds the private key that token
// is bound to.
//
// # What this closes
//
// A machine token was a pure bearer credential. Whoever held the string was the machine, from any
// host, until `exp`. `AccessTokenTTL` bounded the damage in time and F1's writer fence bounded
// *duplicate writers* -- but the fence arbitrates who writes, not who looks, so a replayed token
// could read everything a machine principal may read for the whole TTL. Now the token carries
// `cnf.jkt` (tokens.Confirmation) and this exchange makes the connecting peer sign a nonce this
// relay chose, with the key that thumbprint names.
//
// # The exchange
//
//	client -> relay   hello      {"token":"…"}                        (§3, unchanged)
//	relay  -> client  challenge  {"nonce":"<32 random bytes, base64>"}
//	client -> relay   proof      {"publicKey":"…","signature":"…"}
//	relay  -> client  ready      …                                    (§3, unchanged)
//
// `challenge` echoes the `hello`'s correlation id, as `ready` does, so a client can tell this
// relay's challenge from anything else that might arrive on the socket.
//
// # Why the nonce cannot be replayed
//
// Four properties, and all four are needed -- any one of them alone would leave a hole:
//
//  1. **It is 32 bytes of `crypto/rand`, per connection.** An entropy failure refuses the
//     connection rather than degrading the nonce: a predictable challenge is a signature an
//     attacker can prepare in advance.
//  2. **It never leaves this goroutine.** There is no pending-challenge map -- unlike
//     internal/challenge, which must span two HTTP requests -- because both halves of this
//     exchange happen inside one `handshake` call on one connection. So there is no shared state
//     for a second connection to redeem an entry from, and nothing survives the function.
//  3. **It admits exactly one attempt.** The very next message on the socket must be a valid
//     `proof`; anything else closes the connection. A captured nonce cannot be attacked offline
//     and then redeemed, because by the time the attacker has an answer the connection that would
//     have accepted it is gone.
//  4. **The signature covers the nonce, so it is worthless anywhere else.** A signature harvested
//     from another connection verifies against that connection's nonce, and the two differ with
//     probability 1 - 2^-256.
//
// # What is signed, and why it is not the bare nonce
//
//	"cadre-relay-pop:v1:" + <machine id> + ":" + <base64 nonce>
//
// as UTF-8 bytes. Two things are folded in beyond the nonce, and each removes a cross-protocol
// replay this system would otherwise have:
//
//   - **The domain string.** `POST /auth/challenge` hands the same key a 32-byte nonce and takes
//     a signature over those raw bytes. Without a prefix, a signature obtained from *this* relay
//     would be a valid answer to that route -- the relay would be a signing oracle for the API's
//     challenge. With it, the two message spaces cannot overlap: one is 32 bytes, the other is
//     ASCII beginning `cadre-relay-pop:`.
//   - **The machine id, from the *token's* `sub`.** Never from the payload. A proof made for one
//     machine principal is not a proof for another, even if the same key were somehow enrolled
//     twice.
//
// # The public key travels in the proof, and that is deliberate
//
// The relay could look `Machine."publicKey"` up by id. It does not, for two reasons. The check
// stays purely cryptographic -- thumbprint the key the peer presented, compare it to `cnf.jkt`,
// then verify the signature under it -- so it costs no database read on the handshake path and
// cannot fail closed on a store outage. And it keeps `cnf` load-bearing: were the key read from
// the row, the claim would be decoration and the binding would really be "this token's `sub`
// names a row whose key signed", which is a different and weaker statement.
//
// # What this does not cover
//
// **REST.** `cnf` binds the credential everywhere, and internal/auth refuses a machine token
// without it -- but only this socket handshake *challenges*. A stolen machine token is therefore
// still replayable against `/machines/*` and `/archives/*` for the TTL. Closing that needs a
// per-request proof (DPoP's shape: a signature over the method, the URI and a timestamp), which
// is a separate piece of work with its own replay-window and clock-skew decisions. Named here
// rather than left to be inferred from the fact that this file is in the connection plane.

// popNonceSize is the challenge's entropy, matching internal/challenge and `@cadre/crypto`'s
// 32-byte nonce. There is no reason for the two to differ and one reason for them to match: a
// reader comparing the relay's challenge with the API's should find one number.
const popNonceSize = 32

// popDomain separates this signature from every other signature the machine key makes. See the
// file header; the version segment is there so a future transcript change is a different message
// rather than a silently compatible one.
const popDomain = "cadre-relay-pop:v1:"

// popTranscript is the byte string a machine signs. Built identically on both sides from the
// *authenticated* machine id and the relay's own nonce, so neither peer contributes a component
// the other did not check.
func popTranscript(machineID, nonceB64 string) []byte {
	return []byte(popDomain + machineID + ":" + nonceB64)
}

// popChallenge is the `data` of the relay's `challenge` message.
type popChallenge struct {
	Nonce string `json:"nonce"`
}

// popProof is the `data` of the client's `proof` message.
//
// Both members are base64 in `@cadre/crypto`'s alphabet -- standard, padded -- because that is
// how the machine's key is stored, how `POST /auth/challenge` speaks, and what
// `cadre_crypto::sign_detached` produces. A second alphabet on this seam would be a spelling of
// the same key that fails to match its own thumbprint.
type popProof struct {
	PublicKey string
	Signature string
}

// decodePopProof reads a `proof` payload by exact member name, like every other payload here.
func decodePopProof(data json.RawMessage) (popProof, bool) {
	members, err := objectMembers(data)
	if err != nil {
		return popProof{}, false
	}
	publicKey, ok := requiredString(members, "publicKey", 1)
	if !ok {
		return popProof{}, false
	}
	signature, ok := requiredString(members, "signature", 1)
	if !ok {
		return popProof{}, false
	}
	return popProof{PublicKey: publicKey, Signature: signature}, true
}

// proveMachineKey runs the challenge/response and reports whether the peer proved possession.
//
// # Where this sits, and why it is here rather than anywhere else
//
// Inside `handshake`, **after** the token is verified and **before** anything else:
//
//	verify the token -> check the kind -> [this] -> read visibility -> claim `settled`
//	  -> join the principal room -> dropIfRevoked -> attach -> ready
//
// Three consequences, each of which is the reason for the position:
//
//   - **Before the principal room, and therefore before `dropIfRevoked` and `attach`.** A peer
//     that cannot prove possession is not the machine, so it must never be in `uplink:<id>` --
//     not even for the microsecond between a join and a check, during which fanoutTargeted would
//     happily deliver another connection's frame to it. Authentication precedes authorization:
//     `dropIfRevoked` asks whether an authenticated principal is still allowed, which is not a
//     question worth asking about a peer that has not shown it is the principal.
//   - **Before `settled` is claimed**, so the handshake deadline still bounds it. A peer that
//     answers the challenge with silence is closed with 4408 by the timer that was already
//     running, and the Read below returns the error that ends this function. Nothing new needs a
//     timeout of its own.
//   - **After the token check**, because the challenge is derived from `cnf.jkt` and the machine
//     id in the token. An unverified token names neither.
//
// # A failure is 4403, not 4401, and that is a deliberate divergence from §3
//
// §3 gives handshake refusals one verdict -- 4401, saying nothing about which rule refused --
// and internal/auth's rejection of a machine token that carries no `cnf` still takes that path.
// A *failed proof* takes its own code, for the reason issue #216 recorded about `CloseRevoked`
// being 1000: a client that cannot tell one refusal from another retries forever against the one
// that will never succeed. Here the three outcomes a machine can meet are:
//
//	4401  the token was refused (expired, wrong audience, no cnf, below the floor)
//	4403  the token was accepted and the proof was not
//	1000 preceded by a `revoked` event   the principal's authorization was withdrawn
//
// and the client's answers differ: mint a new token, fix the key, and stop respectively. The
// information 4403 leaks is "your token is valid but you do not hold the key", which tells a peer
// holding a stolen token only what it already knew.
func (s *Server) proveMachineKey(ctx context.Context, conn *Conn, principal auth.Principal, id *string) bool {
	nonce := make([]byte, popNonceSize)
	if _, err := rand.Read(nonce); err != nil {
		// Refused rather than skipped: a relay that cannot read entropy cannot pose a challenge, and
		// admitting the connection anyway would turn an entropy failure into a silent return to
		// bearer semantics -- exactly the "accept it for a transition" behaviour this design
		// declined to build.
		//
		// **1011 and not 4403**, which is the distinction an independent review caught. 4403 is
		// terminal at every client in this repo, and correctly so: it says the peer does not hold
		// the key. This says *this relay* is broken, which the next attempt may find fixed -- and a
		// server fault reported as a client's permanent misconfiguration takes the fleet offline
		// until somebody restarts every daemon.
		s.log.Error("relay: refusing a machine handshake because no nonce could be read",
			"connection", conn.id, "error", err)
		conn.closeWith(CloseInternalError, "cannot pose a challenge")
		return false
	}
	nonceB64 := tokens.MachineKeyEncoding.EncodeToString(nonce)
	conn.send(correlatedEvent("challenge", id, popChallenge{Nonce: nonceB64}))

	if err := s.readProof(ctx, conn, principal, nonceB64); err != nil {
		if conn.peerClose.Load() != 0 {
			// The daemon hung up between challenge and proof: a disconnect, not a refusal.
			conn.closeWith(CloseProofFailed, "proof of possession failed")
			return false
		}
		// The reason goes to the log and never to the peer, exactly as a refused token's does:
		// which half of a forgery was wrong is not something a relay should narrate.
		s.log.Info("relay: refusing a machine handshake that did not prove possession",
			"connection", conn.id, "request_id", conn.requestID, "principal", principal.ID, "error", err)
		conn.closeWith(CloseProofFailed, "proof of possession failed")
		return false
	}
	return true
}

// readProof reads the one message that may follow a challenge and checks it.
//
// Every failure is one error class to the caller -- there is one close code -- but each carries
// its own text, because an operator debugging a daemon that cannot connect needs to know whether
// it sent the wrong key, the wrong signature or the wrong message entirely.
func (s *Server) readProof(ctx context.Context, conn *Conn, principal auth.Principal, nonceB64 string) error {
	messageType, raw, err := conn.ws.Read(ctx)
	if err != nil {
		// The peer went away, or the handshake timer closed the socket under us. Either way this
		// connection is finished; the caller's close is a no-op on an already-closed socket. A
		// peer that closed is recorded as such, so the close line does not read as a failed proof.
		conn.notePeerClose(err)
		return fmt.Errorf("no proof arrived: %w", err)
	}
	if messageType != websocket.MessageText {
		return fmt.Errorf("the proof was a binary message")
	}
	envelope, err := DecodeEnvelope(raw)
	if err != nil {
		return fmt.Errorf("the proof was not a well-formed envelope: %w", err)
	}
	if envelope.Type != "proof" {
		// Not ignored the way a post-handshake unknown type is (§2). Between the challenge and
		// the proof this connection is mid-authentication, and a relay that kept reading would let
		// a peer hold an unproven machine socket open for the rest of the handshake budget while
		// sending whatever it liked.
		return fmt.Errorf("expected proof, got %q", envelope.Type)
	}
	proof, ok := decodePopProof(envelope.Data)
	if !ok {
		return fmt.Errorf("the proof payload carried no usable publicKey and signature")
	}

	// The thumbprint first, then the signature. Cheap-and-certain-first, like internal/auth's
	// Verify: a key that is not the one the token names is refused without an Ed25519 verification.
	thumbprint, err := tokens.KeyThumbprint(proof.PublicKey)
	if err != nil {
		return fmt.Errorf("the proof's publicKey is not an ed25519 key: %w", err)
	}
	if thumbprint != principal.KeyThumbprint {
		// Constant-time comparison is pointless here and would be cargo cult: both values are
		// public -- one is in the token the peer just sent us, the other is a hash of the key the
		// peer just sent us -- and neither is a secret an attacker could learn by timing.
		return fmt.Errorf("the proof's key thumbprint %q is not the token's %q",
			thumbprint, principal.KeyThumbprint)
	}
	publicKey, err := tokens.DecodeMachineKey(proof.PublicKey)
	if err != nil {
		// Unreachable: KeyThumbprint decoded the same string a moment ago. Stated rather than
		// ignored, because the alternative is `ed25519.Verify` panicking on a short key.
		return fmt.Errorf("the proof's publicKey is not an ed25519 key: %w", err)
	}
	signature, err := tokens.MachineKeyEncoding.DecodeString(proof.Signature)
	if err != nil || len(signature) != ed25519.SignatureSize {
		return fmt.Errorf("the proof's signature is not %d base64 bytes", ed25519.SignatureSize)
	}
	if !ed25519.Verify(publicKey, popTranscript(principal.ID, nonceB64), signature) {
		return fmt.Errorf("the signature does not verify under the token's key")
	}
	return nil
}
