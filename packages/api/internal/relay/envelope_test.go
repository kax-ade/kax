package relay

import (
	"encoding/json"
	"strings"
	"testing"
)

// The envelope rules of `docs/relay-ws-protocol.md` §2, case for case.
//
// Every rejection here is a message the relay must *ignore* rather than refuse -- the
// distinction the document draws and the one an implementer is most likely to get wrong, since
// dropping a malformed message and closing on it are both defensible in isolation.
func TestDecodeEnvelopeAcceptsTheDocumentsShapes(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name      string
		raw       string
		wantType  string
		wantID    string
		wantHasID bool
		wantData  string
	}{
		{name: "type only", raw: `{"type":"frame"}`, wantType: "frame"},
		{
			name: "the document's worked example", wantType: "room", wantID: "7", wantHasID: true,
			raw:      `{"type":"room","id":"7","data":{"type":"session.join","sessionId":"s-1"}}`,
			wantData: `{"type":"session.join","sessionId":"s-1"}`,
		},
		{name: "data may be any JSON", raw: `{"type":"x","data":[1,2]}`, wantType: "x", wantData: "[1,2]"},
		{name: "an unknown type decodes", raw: `{"type":"from-the-future"}`, wantType: "from-the-future"},
		{
			name: "an id of exactly the limit", wantType: "room", wantHasID: true, wantID: strings.Repeat("i", 64),
			raw: `{"type":"room","id":"` + strings.Repeat("i", 64) + `"}`,
		},
		{
			// An id that is present and empty is *not* absent. The other implementation admits
			// it and answers a `room` carrying it, so a relay that read it as "no id" would
			// leave that client waiting for an ack forever.
			name: "an empty id is present, not absent", raw: `{"type":"room","id":""}`,
			wantType: "room", wantID: "", wantHasID: true,
		},
		{
			// Duplicate keys: JavaScript takes the last occurrence, and so does a Go map
			// decode. Asserted because a struct decode would too, and the *next* case is the
			// one that separates them.
			name: "a duplicated key takes the last", raw: `{"type":"a","type":"b"}`, wantType: "b",
		},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			t.Parallel()
			envelope, err := DecodeEnvelope([]byte(testCase.raw))
			if err != nil {
				t.Fatalf("DecodeEnvelope(%s) = %v, want it to decode", testCase.raw, err)
			}
			if envelope.Type != testCase.wantType {
				t.Errorf("type = %q, want %q", envelope.Type, testCase.wantType)
			}
			if (envelope.ID != nil) != testCase.wantHasID {
				t.Errorf("id present = %v, want %v", envelope.ID != nil, testCase.wantHasID)
			} else if envelope.ID != nil && *envelope.ID != testCase.wantID {
				t.Errorf("id = %q, want %q", *envelope.ID, testCase.wantID)
			}
			if got := string(envelope.Data); got != testCase.wantData {
				t.Errorf("data = %q, want %q", got, testCase.wantData)
			}
		})
	}
}

func TestDecodeEnvelopeIgnoresMalformedMessages(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		raw  string
	}{
		{name: "not JSON", raw: `not json`},
		{name: "an array is not an object", raw: `["type","hello"]`},
		{name: "null is not an object", raw: `null`},
		{name: "a bare string is not an object", raw: `"hello"`},
		{name: "a number is not an object", raw: `7`},
		{name: "no type", raw: `{"data":{}}`},
		{name: "an empty type", raw: `{"type":""}`},
		{name: "a non-string type", raw: `{"type":7}`},
		{name: "a null type", raw: `{"type":null}`},
		{name: "a non-string id", raw: `{"type":"room","id":7}`},
		{name: "a null id", raw: `{"type":"room","id":null}`},
		{name: "an id past the limit", raw: `{"type":"room","id":"` + strings.Repeat("i", 65) + `"}`},
		{
			// The case that separates a map decode from a struct decode. Go's
			// `encoding/json` matches field names case-insensitively, so a struct would read
			// this as `type: "hello"` -- a well-formed hello here and a malformed envelope in
			// TypeScript, where property lookup is exact. internal/auth found the same trap in
			// a JWS header.
			name: "a case-variant key is not the member", raw: `{"TYPE":"hello"}`,
		},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			t.Parallel()
			if _, err := DecodeEnvelope([]byte(testCase.raw)); err == nil {
				t.Fatalf("DecodeEnvelope(%s) decoded, want it ignored", testCase.raw)
			}
		})
	}
}

// An id is bounded in UTF-16 code units because that is what the other implementation counts.
// 33 astral characters are 66 units, so TypeScript refuses them; a rune count would admit them.
func TestDecodeEnvelopeBoundsCorrelationIDsInUTF16CodeUnits(t *testing.T) {
	t.Parallel()
	astral := strings.Repeat("\U0001F600", 33)
	raw, err := json.Marshal(map[string]string{"type": "room", "id": astral})
	if err != nil {
		t.Fatalf("cannot build the case: %v", err)
	}
	if _, err := DecodeEnvelope(raw); err == nil {
		t.Fatalf("an id of 33 astral characters (66 UTF-16 units) decoded, want it ignored")
	}

	shorter := strings.Repeat("\U0001F600", 32)
	raw, err = json.Marshal(map[string]string{"type": "room", "id": shorter})
	if err != nil {
		t.Fatalf("cannot build the case: %v", err)
	}
	if _, err := DecodeEnvelope(raw); err != nil {
		t.Fatalf("an id of 32 astral characters (64 UTF-16 units) was ignored, want it decoded")
	}
}

// The encoder drops absent members, which is what keeps the envelope inside the framing
// reserve `MAX_RELAY_FRAME_BYTES` already subtracts. The exact byte count is measured on the
// TypeScript side (`ws-envelope.test.ts`); this asserts the shape it measures.
func TestEncodeEnvelopeOmitsAbsentMembers(t *testing.T) {
	t.Parallel()
	encoded, err := EncodeEnvelope(Envelope{Type: "frame", Data: json.RawMessage(`{"a":1}`)})
	if err != nil {
		t.Fatalf("EncodeEnvelope: %v", err)
	}
	if got, want := string(encoded), `{"type":"frame","data":{"a":1}}`; got != want {
		t.Errorf("encoded = %s, want %s", got, want)
	}

	encoded, err = EncodeEnvelope(Envelope{Type: "ack", ID: pointer("7")})
	if err != nil {
		t.Fatalf("EncodeEnvelope: %v", err)
	}
	if got, want := string(encoded), `{"type":"ack","id":"7"}`; got != want {
		t.Errorf("encoded = %s, want %s", got, want)
	}

	// ...and an id that is present and empty survives the round trip, which `omitempty` on a
	// plain string could not express.
	encoded, err = EncodeEnvelope(Envelope{Type: "ack", ID: pointer("")})
	if err != nil {
		t.Fatalf("EncodeEnvelope: %v", err)
	}
	if got, want := string(encoded), `{"type":"ack","id":""}`; got != want {
		t.Errorf("encoded = %s, want %s", got, want)
	}
}

func TestDecodeHelloRefusesEverythingWithoutAUsableToken(t *testing.T) {
	t.Parallel()
	for _, raw := range []string{``, `null`, `{}`, `{"token":""}`, `{"token":7}`, `"a-token"`, `[]`} {
		if _, ok := DecodeHello(json.RawMessage(raw)); ok {
			t.Errorf("DecodeHello(%s) found a token, want none", raw)
		}
	}
	hello, ok := DecodeHello(json.RawMessage(`{"token":"eyJ"}`))
	if !ok || hello.Token != "eyJ" {
		t.Errorf("DecodeHello = %+v, %v; want the token", hello, ok)
	}
}
