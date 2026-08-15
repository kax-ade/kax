package relay

import (
	"encoding/json"
	"errors"
)

// The payload schemas of `packages/protocol/src/relay.ts` and `signaling.ts`, in Go.
//
// # Why these are structs and not `json.RawMessage` pass-throughs
//
// Forwarding a frame verbatim would be less code and a different protocol. zod **strips
// unknown keys**, so what the TypeScript relay puts on the wire is exactly the schema's
// members and nothing else -- a client that attaches an extra field to a `relay.frame` finds it
// gone on the far side, and a Go relay that passed it through would be widening a payload the
// daemon parses. Re-marshalling from a struct reproduces the strip.
//
// It also reproduces the *rejections*. `RelayFrame` requires a non-empty `nonce` and
// `ciphertext`, requires `sessionId` when `scope` is `session`, and refuses an unknown scope;
// a pass-through would forward all three.
//
// # Optional members are pointers, and one of them has to be
//
// `SignalIce.candidate` is `z.string()` with `""` explicitly allowed as end-of-candidates, so
// "absent" and "empty" are different messages. `omitempty` on a plain string cannot express
// that. The others are pointers for consistency and because the same argument reaches them the
// moment a schema allows an empty value.

// ErrMalformedPayload is "drop this message in silence" (§2). It never closes a connection and
// it is never acked -- `frame` and `signal` are fire-and-forget on both ingresses (§5).
var ErrMalformedPayload = errors.New("relay: malformed payload")

// FrameScope is `RelayFrame.scope`.
type FrameScope string

const (
	ScopeMachine FrameScope = "machine"
	ScopeSession FrameScope = "session"
)

// RelayFrame is the one envelope all forwarded traffic rides in. The relay routes it; it
// cannot read it.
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

// DecodeFrame parses and validates a `frame` payload against the schema in
// `packages/protocol/src/relay.ts`.
func DecodeFrame(data json.RawMessage) (RelayFrame, error) {
	var frame RelayFrame
	if err := json.Unmarshal(data, &frame); err != nil {
		return RelayFrame{}, ErrMalformedPayload
	}
	switch {
	case frame.Type != "relay.frame":
		return RelayFrame{}, ErrMalformedPayload
	case frame.Scope != ScopeMachine && frame.Scope != ScopeSession:
		return RelayFrame{}, ErrMalformedPayload
	case frame.MachineID == "":
		return RelayFrame{}, ErrMalformedPayload
	case frame.Nonce == "" || frame.Ciphertext == "":
		return RelayFrame{}, ErrMalformedPayload
	// The `.refine` on the schema. Without it a session-scoped frame with no session id would
	// be routed to `session:` -- a room name shared by every such frame, which is a
	// cross-session delivery rather than a dropped message.
	case frame.Scope == ScopeSession && (frame.SessionID == nil || *frame.SessionID == ""):
		return RelayFrame{}, ErrMalformedPayload
	}
	return frame, nil
}

// Room is the room a frame addresses, given the machine it belongs to.
//
// The machine id is a parameter rather than read from the frame because the two directions
// disagree about which one is authoritative: a client's frame is checked against the rooms
// *that connection* holds, and a machine's is forced to the machine it authenticated as.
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
	var signal SignalMessage
	if err := json.Unmarshal(data, &signal); err != nil {
		return SignalMessage{}, ErrMalformedPayload
	}
	if signal.Type != "relay.signal" || signal.MachineID == "" || signal.PeerID == "" {
		return SignalMessage{}, ErrMalformedPayload
	}
	switch signal.Body.Kind {
	case "offer", "answer":
		if signal.Body.SDP == "" {
			return SignalMessage{}, ErrMalformedPayload
		}
		// An offer that also carried ICE members would keep them through a pass-through
		// forwarder; the discriminated union drops them, so this does too.
		signal.Body = SignalBody{Kind: signal.Body.Kind, SDP: signal.Body.SDP}
	case "ice":
		if signal.Body.Candidate == nil {
			return SignalMessage{}, ErrMalformedPayload
		}
		if signal.Body.SDPMLineIndex != nil && *signal.Body.SDPMLineIndex < 0 {
			return SignalMessage{}, ErrMalformedPayload
		}
		signal.Body = SignalBody{
			Kind:          "ice",
			Candidate:     signal.Body.Candidate,
			SDPMid:        signal.Body.SDPMid,
			SDPMLineIndex: signal.Body.SDPMLineIndex,
		}
	default:
		return SignalMessage{}, ErrMalformedPayload
	}
	return signal, nil
}

// RoomRequest is one of `machine.join`, `session.join`, `session.leave` (§4.1).
//
// A discriminated union in zod; here one struct with the discriminant checked, because the
// three arms differ only in which id they carry and an unknown `type` has to be one answer:
// `{ok:false}`. Fail closed -- a request naming a scope this relay does not serve is denied,
// not silently accepted.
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
	var request RoomRequest
	if err := json.Unmarshal(data, &request); err != nil {
		return RoomRequest{}, ErrMalformedPayload
	}
	switch request.Type {
	case RoomMachineJoin:
		if request.MachineID == "" {
			return RoomRequest{}, ErrMalformedPayload
		}
	case RoomSessionJoin, RoomSessionLeave:
		if request.SessionID == "" {
			return RoomRequest{}, ErrMalformedPayload
		}
	default:
		return RoomRequest{}, ErrMalformedPayload
	}
	return request, nil
}

// pointer is a one-line helper for the optional members above, so a call site can say what it
// means rather than allocating a named local.
func pointer[T any](value T) *T { return &value }
