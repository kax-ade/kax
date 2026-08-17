package relay

import (
	"encoding/json"
	"errors"
)

// The payload schemas of `packages/protocol/src/relay.ts` and `signaling.ts`, in Go.
//
// # Why these are structs and not `json.RawMessage` pass-throughs
//
// Forwarding a frame verbatim would be less code and a different protocol. zod **strips unknown
// keys**, so what the TypeScript relay puts on the wire is exactly the schema's members and
// nothing else -- a client that attaches an extra field to a `relay.frame` finds it gone on the
// far side, and a Go relay that passed it through would be widening a payload the daemon parses.
// Re-marshalling from a struct reproduces the strip.
//
// It also reproduces the *rejections*, which is the half that matters: `RelayFrame` requires a
// non-empty `nonce` and `ciphertext`, requires `sessionId` when `scope` is `session`, and refuses
// an unknown scope. A pass-through would forward all three.
//
// # Every member is read by exact name through jsonmembers.go
//
// Not a struct decode. See that file: `encoding/json` matches field names case-insensitively and
// reads a JSON `null` as an absent optional, and both of those admit payloads the TypeScript
// relay drops. One of them changed *delivery* -- `targetUserId:null` became a broadcast to the
// scope room instead of a dropped frame.
//
// # Optional members are pointers because "absent" and "empty" are different messages
//
// `SignalIce.candidate` is `z.string()` with `""` explicitly meaning end-of-candidates, while
// `RelayFrame.targetUserId` is `UserId.optional()` where `UserId` is `z.string().min(1)` -- so an
// *empty* target is not "no target", it fails the schema and drops the payload. `omitempty` on a
// plain string could express neither.

// ErrMalformedPayload is "drop this message in silence" (§2). It never closes a connection and
// it is never acked -- `frame` and `signal` are fire-and-forget on both ingresses (§5).
var ErrMalformedPayload = errors.New("relay: malformed payload")

// FrameScope is `RelayFrame.scope`.
type FrameScope string

const (
	ScopeMachine FrameScope = "machine"
	ScopeSession FrameScope = "session"
)

// RelayFrame is the one envelope all forwarded traffic rides in. The relay routes it; it cannot
// read it.
type RelayFrame struct {
	Type      string     `json:"type"`
	Scope     FrameScope `json:"scope"`
	MachineID string     `json:"machineId"`
	// SessionID is required when Scope is session -- plaintext routing only.
	SessionID *string `json:"sessionId,omitempty"`
	Nonce     string  `json:"nonce"`
	// SenderUserID is relay-stamped on client->machine frames. Always overwritten, never
	// trusted from a client.
	SenderUserID *string `json:"senderUserId,omitempty"`
	// TargetUserID is daemon-set on machine->client frames; the relay then routes to
	// `user:<id>` instead of the scope room. Stripped from anything a client sends.
	TargetUserID *string `json:"targetUserId,omitempty"`
	Ciphertext   string  `json:"ciphertext"`
}

// DecodeFrame parses and validates a `frame` payload.
func DecodeFrame(data json.RawMessage) (RelayFrame, error) {
	members, err := objectMembers(data)
	if err != nil {
		return RelayFrame{}, err
	}

	frameType, ok := requiredString(members, "type", 1)
	if !ok || frameType != "relay.frame" {
		return RelayFrame{}, ErrMalformedPayload
	}
	scope, ok := requiredString(members, "scope", 1)
	if !ok || (FrameScope(scope) != ScopeMachine && FrameScope(scope) != ScopeSession) {
		return RelayFrame{}, ErrMalformedPayload
	}
	machineID, ok := requiredString(members, "machineId", 1)
	if !ok {
		return RelayFrame{}, ErrMalformedPayload
	}
	nonce, ok := requiredString(members, "nonce", 1)
	if !ok {
		return RelayFrame{}, ErrMalformedPayload
	}
	ciphertext, ok := requiredString(members, "ciphertext", 1)
	if !ok {
		return RelayFrame{}, ErrMalformedPayload
	}
	sessionID, ok := optionalString(members, "sessionId", 1)
	if !ok {
		return RelayFrame{}, ErrMalformedPayload
	}
	senderUserID, ok := optionalString(members, "senderUserId", 1)
	if !ok {
		return RelayFrame{}, ErrMalformedPayload
	}
	targetUserID, ok := optionalString(members, "targetUserId", 1)
	if !ok {
		return RelayFrame{}, ErrMalformedPayload
	}
	// The schema's `.refine`. Without it a session-scoped frame with no session id routes to the
	// room named `session:`, which every such frame from every machine shares -- a cross-session
	// delivery rather than a dropped message. It is the one rule the protocol document does not
	// state; see the findings note, A5.
	if FrameScope(scope) == ScopeSession && sessionID == nil {
		return RelayFrame{}, ErrMalformedPayload
	}

	return RelayFrame{
		Type: frameType, Scope: FrameScope(scope), MachineID: machineID,
		SessionID: sessionID, Nonce: nonce,
		SenderUserID: senderUserID, TargetUserID: targetUserID, Ciphertext: ciphertext,
	}, nil
}

// Room is the room a frame addresses, given the machine it belongs to.
//
// The machine id is a parameter rather than read from the frame because the two directions
// disagree about which one is authoritative: a client's frame is checked against the rooms *that
// connection* holds, and a machine's is forced to the machine it authenticated as. Building the
// name from the payload would be redundant-but-harmless today and would become the routing key
// the moment the drop rule was relaxed.
func (f RelayFrame) Room(machineID string) string {
	if f.Scope == ScopeMachine {
		return "machine:" + machineID
	}
	return "session:" + *f.SessionID
}

// SignalBody is the SDP/ICE half of a signal: an offer, an answer, or one ICE candidate.
type SignalBody struct {
	Kind string `json:"kind"`
	// SDP is required for offer and answer, and absent on ice.
	SDP string `json:"sdp,omitempty"`
	// Candidate is required for ice and may be "" -- end-of-candidates -- which is why it is a
	// pointer.
	Candidate     *string `json:"candidate,omitempty"`
	SDPMid        *string `json:"sdpMid,omitempty"`
	SDPMLineIndex *int    `json:"sdpMLineIndex,omitempty"`
}

// SignalMessage is routed like a RelayFrame: pair-scoped, relay-stamped sender, daemon-targeted
// reply.
type SignalMessage struct {
	Type      string `json:"type"`
	MachineID string `json:"machineId"`
	// PeerID is a per-connection id chosen by the offering client.
	PeerID       string  `json:"peerId"`
	SenderUserID *string `json:"senderUserId,omitempty"`
	TargetUserID *string `json:"targetUserId,omitempty"`
	// RelayOnly is the IP-privacy hint of Phase 4c. Carried, not interpreted.
	RelayOnly *bool      `json:"relayOnly,omitempty"`
	Body      SignalBody `json:"body"`
}

// DecodeSignal parses and validates a `signal` payload.
func DecodeSignal(data json.RawMessage) (SignalMessage, error) {
	members, err := objectMembers(data)
	if err != nil {
		return SignalMessage{}, err
	}

	signalType, ok := requiredString(members, "type", 1)
	if !ok || signalType != "relay.signal" {
		return SignalMessage{}, ErrMalformedPayload
	}
	machineID, ok := requiredString(members, "machineId", 1)
	if !ok {
		return SignalMessage{}, ErrMalformedPayload
	}
	peerID, ok := requiredString(members, "peerId", 1)
	if !ok {
		return SignalMessage{}, ErrMalformedPayload
	}
	senderUserID, ok := optionalString(members, "senderUserId", 1)
	if !ok {
		return SignalMessage{}, ErrMalformedPayload
	}
	targetUserID, ok := optionalString(members, "targetUserId", 1)
	if !ok {
		return SignalMessage{}, ErrMalformedPayload
	}
	relayOnly, ok := optionalBool(members, "relayOnly")
	if !ok {
		return SignalMessage{}, ErrMalformedPayload
	}
	body, err := decodeSignalBody(members["body"])
	if err != nil {
		return SignalMessage{}, err
	}

	return SignalMessage{
		Type: signalType, MachineID: machineID, PeerID: peerID,
		SenderUserID: senderUserID, TargetUserID: targetUserID, RelayOnly: relayOnly, Body: body,
	}, nil
}

// decodeSignalBody reads the discriminated union, keeping only the arm's own members.
//
// An offer that also carried ICE members would keep them through a pass-through forwarder; the
// union drops them, so this does too.
func decodeSignalBody(raw json.RawMessage) (SignalBody, error) {
	members, err := objectMembers(raw)
	if err != nil {
		return SignalBody{}, err
	}
	kind, ok := requiredString(members, "kind", 1)
	if !ok {
		return SignalBody{}, ErrMalformedPayload
	}
	switch kind {
	case "offer", "answer":
		sdp, ok := requiredString(members, "sdp", 1)
		if !ok {
			return SignalBody{}, ErrMalformedPayload
		}
		return SignalBody{Kind: kind, SDP: sdp}, nil
	case "ice":
		// `z.string()` with no minimum: "" is end-of-candidates and is a real message.
		candidate, ok := requiredString(members, "candidate", 0)
		if !ok {
			return SignalBody{}, ErrMalformedPayload
		}
		sdpMid, ok := optionalString(members, "sdpMid", 0)
		if !ok {
			return SignalBody{}, ErrMalformedPayload
		}
		index, ok := optionalNonNegativeInt(members, "sdpMLineIndex")
		if !ok {
			return SignalBody{}, ErrMalformedPayload
		}
		return SignalBody{Kind: kind, Candidate: &candidate, SDPMid: sdpMid, SDPMLineIndex: index}, nil
	default:
		return SignalBody{}, ErrMalformedPayload
	}
}

// RoomRequest is one of `machine.join`, `session.join`, `session.leave` (§4.1).
//
// A discriminated union in zod; here one struct with the discriminant checked, because the three
// arms differ only in which id they carry and an unknown `type` has to be one answer:
// `{ok:false}`. Fail closed -- a request naming a scope this relay does not serve is denied, not
// silently accepted.
type RoomRequest struct {
	Type      string `json:"type"`
	MachineID string `json:"machineId,omitempty"`
	SessionID string `json:"sessionId,omitempty"`
}

const (
	RoomMachineJoin  = "machine.join"
	RoomSessionJoin  = "session.join"
	RoomSessionLeave = "session.leave"
)

// DecodeRoomRequest parses a `room` payload.
func DecodeRoomRequest(data json.RawMessage) (RoomRequest, error) {
	members, err := objectMembers(data)
	if err != nil {
		return RoomRequest{}, err
	}
	requestType, ok := requiredString(members, "type", 1)
	if !ok {
		return RoomRequest{}, ErrMalformedPayload
	}
	switch requestType {
	case RoomMachineJoin:
		machineID, ok := requiredString(members, "machineId", 1)
		if !ok {
			return RoomRequest{}, ErrMalformedPayload
		}
		return RoomRequest{Type: requestType, MachineID: machineID}, nil
	case RoomSessionJoin, RoomSessionLeave:
		sessionID, ok := requiredString(members, "sessionId", 1)
		if !ok {
			return RoomRequest{}, ErrMalformedPayload
		}
		return RoomRequest{Type: requestType, SessionID: sessionID}, nil
	default:
		return RoomRequest{}, ErrMalformedPayload
	}
}

// RevokedEvent is the terminal `revoked` payload of §4.3, and it is a copy of the TypeScript
// relay's `AuthorizationRevokedEvent` down to the member names -- the protocol document's rule
// for every relay->client event is that "the name and payload are identical to the socket.io
// event of the same name", so a client that already handles one must handle this.
//
// `Epoch` is the floor the relay now enforces, not the epoch the dropped connection held: it is
// what a client needs to know its old token is refused, and it is the number this relay actually
// swept against (see RevocationWatcher.sweep).
type RevokedEvent struct {
	// Type is the payload's own discriminator, which is `authorization.revoked` rather than
	// `revoked`: the envelope carries the event name and the payload carries the domain type,
	// exactly as on the socket.io side.
	Type          string `json:"type"`
	PrincipalKind string `json:"principalKind"`
	PrincipalID   string `json:"principalId"`
	Epoch         int64  `json:"epoch"`
	Reason        string `json:"reason"`
}

// pointer is a one-line helper for the optional members above, so a call site can say what it
// means rather than allocating a named local.
func pointer[T any](value T) *T { return &value }

// derefString is its inverse for a member whose absence and whose zero value are the same state --
// `granteeDeviceId`, whose column defaults to `""`. Not used for members where the distinction is
// real: `sessionId` must serialise back to absent, and collapsing it here would be wrong.
func derefString(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}
