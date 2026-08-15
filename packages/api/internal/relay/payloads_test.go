package relay

import (
	"encoding/json"
	"testing"
)

// The payload decoders, against the inputs an independent review found them accepting.
//
// Each case below is a payload the TypeScript relay drops and an earlier version of this package
// accepted, because `encoding/json` reads a JSON object differently from JavaScript in two ways
// (jsonmembers.go). They are regression tests in the literal sense: every one of them passed
// before the fix, which is what made them worth writing down.

func TestDecodeFrameRefusesWhatZodRefuses(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		raw  string
	}{
		{
			// The delivery bug. zod's `.optional()` accepts `undefined` and rejects `null`, so
			// this drops there; here it decoded to a nil pointer, was read as "no target", and
			// the frame went to the whole scope room instead of being dropped.
			name: "a null targetUserId",
			raw:  `{"type":"relay.frame","scope":"machine","machineId":"m-1","nonce":"n","ciphertext":"c","targetUserId":null}`,
		},
		{
			// `UserId` is `z.string().min(1)`, so an empty target fails the schema and drops the
			// payload -- it is not "no target".
			name: "an empty targetUserId",
			raw:  `{"type":"relay.frame","scope":"machine","machineId":"m-1","nonce":"n","ciphertext":"c","targetUserId":""}`,
		},
		{
			name: "a case-variant type",
			raw:  `{"TYPE":"relay.frame","scope":"machine","machineId":"m-1","nonce":"n","ciphertext":"c"}`,
		},
		{
			name: "a case-variant machineId",
			raw:  `{"type":"relay.frame","scope":"machine","MACHINEID":"m-1","nonce":"n","ciphertext":"c"}`,
		},
		{
			name: "a null nonce",
			raw:  `{"type":"relay.frame","scope":"machine","machineId":"m-1","nonce":null,"ciphertext":"c"}`,
		},
		{
			name: "a session scope with a null sessionId",
			raw:  `{"type":"relay.frame","scope":"session","machineId":"m-1","sessionId":null,"nonce":"n","ciphertext":"c"}`,
		},
		{
			name: "a session scope with an empty sessionId",
			raw:  `{"type":"relay.frame","scope":"session","machineId":"m-1","sessionId":"","nonce":"n","ciphertext":"c"}`,
		},
		{name: "an array", raw: `[]`},
		{name: "null", raw: `null`},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			t.Parallel()
			if _, err := DecodeFrame(json.RawMessage(testCase.raw)); err == nil {
				t.Fatalf("DecodeFrame(%s) decoded, want it dropped", testCase.raw)
			}
		})
	}
}

func TestDecodeFrameKeepsOnlyTheSchemasMembers(t *testing.T) {
	t.Parallel()
	frame, err := DecodeFrame(json.RawMessage(
		`{"type":"relay.frame","scope":"session","machineId":"m-1","sessionId":"s-1",` +
			`"nonce":"n","ciphertext":"c","debug":true}`))
	if err != nil {
		t.Fatalf("DecodeFrame: %v", err)
	}
	encoded, err := json.Marshal(frame)
	if err != nil {
		t.Fatalf("cannot re-encode: %v", err)
	}
	// zod strips unknown keys, so a forwarded frame carries the schema's members and nothing
	// else. A pass-through forwarder would widen the payload the daemon parses.
	want := `{"type":"relay.frame","scope":"session","machineId":"m-1","sessionId":"s-1","nonce":"n","ciphertext":"c"}`
	if string(encoded) != want {
		t.Errorf("re-encoded = %s, want %s", encoded, want)
	}
}

func TestDecodeRoomRequestRefusesCaseVariants(t *testing.T) {
	t.Parallel()
	for _, raw := range []string{
		`{"TYPE":"machine.join","machineId":"m-1"}`,
		`{"type":"machine.join","MACHINEID":"m-1"}`,
		`{"type":"machine.join","machineId":null}`,
		`{"type":"machine.join","machineId":""}`,
		`{"type":"session.join","SESSIONID":"s-1"}`,
	} {
		if _, err := DecodeRoomRequest(json.RawMessage(raw)); err == nil {
			t.Errorf("DecodeRoomRequest(%s) decoded, want it denied", raw)
		}
	}
}

// A credential spelled in a case the other relay refuses must not authenticate here.
func TestDecodeHelloRefusesACaseVariantToken(t *testing.T) {
	t.Parallel()
	for _, raw := range []string{`{"Token":"eyJ"}`, `{"TOKEN":"eyJ"}`, `{"token":null}`} {
		if _, ok := DecodeHello(json.RawMessage(raw)); ok {
			t.Errorf("DecodeHello(%s) found a token, want none", raw)
		}
	}
}

// An ICE candidate of "" is end-of-candidates and is a real message, so it must survive the
// round trip that drops absent members.
func TestDecodeSignalKeepsAnEmptyIceCandidate(t *testing.T) {
	t.Parallel()
	signal, err := DecodeSignal(json.RawMessage(
		`{"type":"relay.signal","machineId":"m-1","peerId":"p-1","body":{"kind":"ice","candidate":""}}`))
	if err != nil {
		t.Fatalf("DecodeSignal: %v", err)
	}
	if signal.Body.Candidate == nil || *signal.Body.Candidate != "" {
		t.Fatalf("candidate = %v, want an empty string that is present", signal.Body.Candidate)
	}
	encoded, err := json.Marshal(signal)
	if err != nil {
		t.Fatalf("cannot re-encode: %v", err)
	}
	want := `{"type":"relay.signal","machineId":"m-1","peerId":"p-1","body":{"kind":"ice","candidate":""}}`
	if string(encoded) != want {
		t.Errorf("re-encoded = %s, want %s", encoded, want)
	}
}

func TestDecodeSignalRefusesWhatZodRefuses(t *testing.T) {
	t.Parallel()
	for _, raw := range []string{
		`{"type":"relay.signal","machineId":"m-1","peerId":"p-1","body":{"kind":"ice"}}`,
		`{"type":"relay.signal","machineId":"m-1","peerId":"p-1","body":{"kind":"offer"}}`,
		`{"type":"relay.signal","machineId":"m-1","peerId":"p-1","body":{"kind":"wat","sdp":"v=0"}}`,
		`{"type":"relay.signal","machineId":"m-1","peerId":"p-1","body":null}`,
		`{"type":"relay.signal","machineId":"m-1","peerId":"p-1","targetUserId":null,"body":{"kind":"answer","sdp":"v=0"}}`,
		`{"type":"relay.signal","machineId":"m-1","peerId":"p-1","relayOnly":"yes","body":{"kind":"answer","sdp":"v=0"}}`,
		`{"type":"relay.signal","machineId":"m-1","peerId":"p-1","body":{"kind":"ice","candidate":"c","sdpMLineIndex":-1}}`,
		`{"type":"relay.signal","machineId":"m-1","peerId":"p-1","body":{"kind":"ice","candidate":"c","sdpMLineIndex":1.5}}`,
	} {
		if _, err := DecodeSignal(json.RawMessage(raw)); err == nil {
			t.Errorf("DecodeSignal(%s) decoded, want it dropped", raw)
		}
	}
}
