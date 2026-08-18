package relay

import (
	"encoding/json"
	"errors"
	"time"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/jsonx"
)

// The wire constants of `docs/relay-ws-protocol.md`. Each is the document's number, not a
// re-derivation of it: a Go relay that picked its own path or its own ceiling would be a
// different protocol wearing the same name.
const (
	// Path is where the ingress is served (§1). Versioned in the path because that is the one
	// piece of routing every proxy in front of a relay already understands.
	Path = "/relay/v1"

	// HandshakeTimeout is how long a connection may stay unauthenticated (§3).
	HandshakeTimeout = 10 * time.Second

	// MaxCorrelationIDLength bounds the `id` the relay echoes (§2). Longer is a client bug or
	// an attempt to make the relay quote a large string back, and the message is dropped.
	MaxCorrelationIDLength = 64

	// MaxMessageBytes is the inbound ceiling (§6): 1 MiB, the same number socket.io's
	// `maxHttpBufferSize` gets, so serving a second ingress does not double the
	// `connections x 1 MiB` buffer exposure that number exists to bound.
	MaxMessageBytes = 1024 * 1024
)

// Close codes (§3). 4000-4999 is RFC 6455's application range, so none of these can be
// produced by a network failure or an intermediary.
//
// 1009 is absent because the relay never sends it deliberately: the WebSocket layer emits it
// when a message exceeds the read limit. coder/websocket answers an over-limit message with
// close 1009 from inside Reader, which is what enforces MaxMessageBytes.
const (
	// CloseProtocol is a broken framing rule: a non-hello first message, or a binary message.
	CloseProtocol = 4400
	// CloseUnauthorized is the single handshake refusal verdict. It says nothing about which
	// rule refused the token.
	CloseUnauthorized = 4401
	// CloseProofFailed is a machine handshake whose token was accepted and whose proof of
	// possession was not (issue #153). **Not in §3's table**, and the divergence is the point:
	// pop.go has the argument, and the short form is that "mint a fresh token" and "you do not
	// hold this machine's key" are opposite instructions to a client, so folding the second into
	// 4401 would leave a daemon retrying an error no retry can fix.
	CloseProofFailed = 4403
	// CloseHandshakeTimeout is no `hello` within HandshakeTimeout.
	CloseHandshakeTimeout = 4408

	// CloseRevoked follows the terminal `revoked` event (§4.3): this principal's authorization
	// epoch is now above the one this connection authenticated with.
	//
	// 1000, not a 4xxx code, and it is a **divergence the document does not settle**. §3's table
	// covers handshake refusals only, and §4.3 says merely that `revoked` "is followed by a
	// close". The TypeScript ingress calls `ws.close()` with no arguments there, so its peer sees
	// no status code at all (1005). coder/websocket has no such call -- a close frame here always
	// carries a code -- so the choice is between inventing an application code the other
	// implementation never sends and sending the normal one. Normal closure is chosen because a
	// client must not treat this as an error to retry through: the reason it needs is in the
	// `revoked` event, which is written first and drained before the close, and its token is
	// refused now anyway. Recorded in the protocol findings note.
	CloseRevoked = 1000

	// CloseInternalError is RFC 6455's 1011: this relay could not carry out the request because
	// something on *its* side failed.
	//
	// One use today -- an entropy failure while posing §3.1's challenge -- and it is here rather
	// than reusing CloseProofFailed for a reason worth stating, because the two look alike from the
	// server's side and are opposite from the client's. 4403 says "you do not hold the key", which
	// every client in this repo treats as terminal; this says "try again", which is the truth about
	// a relay that momentarily could not read random bytes. A server fault dressed as a client
	// misconfiguration would take a fleet offline until each daemon was restarted by hand.
	CloseInternalError = 1011
)

// Envelope is one text message: `{"type":…, "id"?:…, "data"?:…}` (§2).
//
// Data stays raw. The envelope layer does not know what a `frame` payload looks like and must
// not: §2 says a payload that fails its schema is *dropped silently* while a malformed
// envelope is *ignored*, and those are only distinguishable if the two decodes are separate.
// ID is a **pointer** so that absent and `""` are different, which they are on the other
// implementation: `decodeEnvelope` admits an empty id (a string, and 0 <= 64), and `live-ws.ts`
// acks whenever `envelope.id !== undefined` -- so a client correlating on `""` is answered
// there. A plain string with `omitempty` would silently drop such a request's ack and leave that
// client waiting forever.
type Envelope struct {
	Type string          `json:"type"`
	ID   *string         `json:"id,omitempty"`
	Data json.RawMessage `json:"data,omitempty"`
}

// ErrMalformedEnvelope is "ignore this message". It is never "close the connection" -- the
// caller decides, and after the handshake it always decides to ignore (§2).
var ErrMalformedEnvelope = errors.New("relay: malformed envelope")

// DecodeEnvelope parses one inbound text message.
//
// The rules are §2's, and each of the four rejections below matches a line of
// `ws-envelope.ts`'s `decodeEnvelope` rather than a Go-flavoured approximation of it:
//
//   - not valid JSON, or valid JSON that is not an object -- an array counts as not an object,
//     and so does `null`, a bare string and a number. Decoding into a map gets all of those for
//     free, except `null`, which unmarshals into a nil map without error and is checked.
//   - no `type`, or a `type` that is not a non-empty string.
//   - an `id` that is present and not a string, or longer than MaxCorrelationIDLength.
//
// # Two decoder differences that had to be checked rather than assumed
//
// A map decode has exact-name semantics, matching JavaScript property lookup; a struct decode
// would match field names case-insensitively, so `{"TYPE":"hello"}` would be a hello here and
// not one in TypeScript. internal/auth found the same trap in a JWS header and this is the same
// answer. For a genuinely duplicated key both languages take the last occurrence.
//
// Length is counted in UTF-16 code units, not bytes or runes, because that is what
// JavaScript's `String.length` counts: an id of 33 astral characters is 66 in TypeScript and
// would be refused there while a rune count would admit it here.
func DecodeEnvelope(raw []byte) (Envelope, error) {
	var members map[string]json.RawMessage
	if err := json.Unmarshal(raw, &members); err != nil {
		return Envelope{}, ErrMalformedEnvelope
	}
	if members == nil {
		return Envelope{}, ErrMalformedEnvelope
	}

	envelopeType, ok := stringMember(members["type"])
	if !ok || envelopeType == "" {
		return Envelope{}, ErrMalformedEnvelope
	}

	envelope := Envelope{Type: envelopeType, Data: members["data"]}
	if raw, present := members["id"]; present {
		id, ok := stringMember(raw)
		if !ok || utf16Length(id) > MaxCorrelationIDLength {
			return Envelope{}, ErrMalformedEnvelope
		}
		envelope.ID = &id
	}
	return envelope, nil
}

// stringMember reads a member that must be a JSON string, distinguishing `null` from a string.
//
// Decoding straight into a `string` cannot: `encoding/json` treats a JSON `null` as a no-op on
// a non-pointer destination and returns no error, so `{"id":null}` would arrive as `""` -- a
// message this relay processes and the TypeScript one drops, since `typeof null !== "string"`.
// jsonx.StringValue distinguishes them; see jsonmembers.go for why the rule lives there.
func stringMember(raw json.RawMessage) (string, bool) {
	return jsonx.StringValue(raw)
}

// utf16Length counts a string the way JavaScript's `String.length` does: one per code unit, so
// two for anything outside the Basic Multilingual Plane.
func utf16Length(value string) int {
	length := 0
	for _, r := range value {
		if r > 0xFFFF {
			length += 2
			continue
		}
		length++
	}
	return length
}

// EncodeEnvelope serializes one envelope.
//
// `id` and `data` disappear when empty, matching `JSON.stringify` dropping an undefined
// member. That matters for exactly one thing and it is measured on the TypeScript side rather
// than argued here: the constant overhead this adds to a `frame` has to stay inside the reserve
// MAX_RELAY_FRAME_BYTES already subtracts for socket.io's framing, or a sender that sized its
// payload for one ingress would be disconnected by the other.
func EncodeEnvelope(envelope Envelope) ([]byte, error) {
	return json.Marshal(envelope)
}

// mustEncode serializes an envelope the relay itself built.
//
// Every caller is passing a struct this package defined, so a failure would be a bug in this
// file rather than anything a peer can cause -- but returning the error would put an
// unreachable branch at nine call sites. The empty result is dropped by the send path, which
// is the fail-quiet direction for something that cannot happen.
func mustEncode(envelope Envelope) []byte {
	encoded, err := EncodeEnvelope(envelope)
	if err != nil {
		return nil
	}
	return encoded
}

// event builds a relay->client message: `{"type":…,"data":…}` with no `id` (§4.3).
func event(name string, payload any) []byte {
	data, err := json.Marshal(payload)
	if err != nil {
		return nil
	}
	return mustEncode(Envelope{Type: name, Data: data})
}

// correlatedEvent is event with the client's own correlation id echoed back.
//
// Only the handshake needs it: `ready` and `challenge` are both answers to the `hello`, so both
// carry whatever id it did (or none, if it carried none). Everything else the relay pushes is
// unsolicited and correctly has no id.
func correlatedEvent(name string, id *string, payload any) []byte {
	data, err := json.Marshal(payload)
	if err != nil {
		return nil
	}
	return mustEncode(Envelope{Type: name, ID: id, Data: data})
}

// ack builds the correlated reply to a `room` request (§5).
func ack(id *string, ok bool) []byte {
	data, err := json.Marshal(struct {
		OK bool `json:"ok"`
	}{OK: ok})
	if err != nil {
		return nil
	}
	return mustEncode(Envelope{Type: "ack", ID: id, Data: data})
}

// Hello is the `data` of a client's opening message (§3).
type Hello struct {
	Token string `json:"token"`
}

// DecodeHello reads a `hello` payload, or reports that there is no usable token in it.
//
// Absent, empty, null, non-string and not-an-object are one answer, because §3 gives them one
// close code: 4401 says the token was refused and nothing else.
//
// Read by exact name through jsonmembers.go, like every other payload here. A struct decode
// would accept `{"Token":"…"}` -- `encoding/json` matches field names case-insensitively -- and
// that spelling is a credential the TypeScript relay refuses.
func DecodeHello(data json.RawMessage) (Hello, bool) {
	members, err := objectMembers(data)
	if err != nil {
		return Hello{}, false
	}
	token, ok := requiredString(members, "token", 1)
	if !ok {
		return Hello{}, false
	}
	return Hello{Token: token}, true
}
