package protocol

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"
)

// TestGeneratedGoIsFresh mirrors crates/cadre-protocol/tests/generated_fresh.rs: the committed
// generated.go must be byte-identical to a fresh run of Generate against protocol.schema.json.
func TestGeneratedGoIsFresh(t *testing.T) {
	artifact, err := os.ReadFile(artifactPath)
	if err != nil {
		t.Fatalf("reading schema artifact %s: %v", artifactPath, err)
	}
	want, err := Generate(artifact)
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}
	got, err := os.ReadFile("generated.go")
	if err != nil {
		t.Fatalf("reading generated.go: %v", err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("generated.go is out of date with %s; regenerate with: (cd packages/protocol/go && go run ./cmd/gen)", artifactPath)
	}
}

// TestDegradingUnmarshallerRoundTrip exercises the generated Go structs' .catch(undefined)
// behavior across every JSON value class, valid enum preservation, and wire omission on marshal.
func TestDegradingUnmarshallerRoundTrip(t *testing.T) {
	cases := []struct {
		name         string
		raw          string
		wantPresent  bool
		wantValid    bool
		wantDegraded bool
		wantValue    PathStyle
		wantWireKey  bool
	}{
		{
			name:         "absent pathStyle stays absent and non-degraded",
			raw:          `{"type":"uplink.hello","sessions":[],"capabilities":["claude"]}`,
			wantPresent:  false,
			wantValid:    false,
			wantDegraded: false,
			wantWireKey:  false,
		},
		{
			name:         "known windows style survives round-trip",
			raw:          `{"type":"uplink.hello","sessions":[],"capabilities":["claude"],"pathStyle":"windows"}`,
			wantPresent:  true,
			wantValid:    true,
			wantDegraded: false,
			wantValue:    PathStyleWindows,
			wantWireKey:  true,
		},
		{
			name:         "known posix style survives round-trip",
			raw:          `{"type":"uplink.hello","sessions":[],"capabilities":["claude"],"pathStyle":"posix"}`,
			wantPresent:  true,
			wantValid:    true,
			wantDegraded: false,
			wantValue:    PathStylePosix,
			wantWireKey:  true,
		},
		{
			name:         "unknown string degrades and disappears from wire JSON",
			raw:          `{"type":"uplink.hello","sessions":[],"capabilities":["claude"],"pathStyle":"plan9"}`,
			wantPresent:  true,
			wantValid:    false,
			wantDegraded: true,
			wantWireKey:  false,
		},
		{
			name:         "explicit null degrades and disappears from wire JSON",
			raw:          `{"type":"uplink.hello","sessions":[],"capabilities":["claude"],"pathStyle":null}`,
			wantPresent:  true,
			wantValid:    false,
			wantDegraded: true,
			wantWireKey:  false,
		},
		{
			name:         "number degrades and disappears from wire JSON",
			raw:          `{"type":"uplink.hello","sessions":[],"capabilities":["claude"],"pathStyle":7}`,
			wantPresent:  true,
			wantValid:    false,
			wantDegraded: true,
			wantWireKey:  false,
		},
		{
			name:         "object degrades and disappears from wire JSON",
			raw:          `{"type":"uplink.hello","sessions":[],"capabilities":["claude"],"pathStyle":{"name":"plan9"}}`,
			wantPresent:  true,
			wantValid:    false,
			wantDegraded: true,
			wantWireKey:  false,
		},
		{
			name:         "boolean degrades and disappears from wire JSON",
			raw:          `{"type":"uplink.hello","sessions":[],"capabilities":["claude"],"pathStyle":true}`,
			wantPresent:  true,
			wantValid:    false,
			wantDegraded: true,
			wantWireKey:  false,
		},
		{
			name:         "array degrades and disappears from wire JSON",
			raw:          `{"type":"uplink.hello","sessions":[],"capabilities":["claude"],"pathStyle":["windows"]}`,
			wantPresent:  true,
			wantValid:    false,
			wantDegraded: true,
			wantWireKey:  false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var u UplinkHello
			if err := json.Unmarshal([]byte(tc.raw), &u); err != nil {
				t.Fatalf("Unmarshal: %v", err)
			}
			if u.Type != "uplink.hello" {
				t.Errorf("Type = %q, want uplink.hello", u.Type)
			}
			if u.Capabilities == nil || len(*u.Capabilities) != 1 || (*u.Capabilities)[0] != "claude" {
				t.Errorf("Capabilities = %v, want [claude]", u.Capabilities)
			}
			st := u.PathStyle.State
			if st.Present != tc.wantPresent || st.Valid != tc.wantValid || st.Degraded != tc.wantDegraded {
				t.Errorf("State = %+v, want {Present:%v Valid:%v Degraded:%v}",
					st, tc.wantPresent, tc.wantValid, tc.wantDegraded)
			}
			if u.PathStyle.Value != tc.wantValue {
				t.Errorf("Value = %q, want %q", u.PathStyle.Value, tc.wantValue)
			}
			wire, err := json.Marshal(u)
			if err != nil {
				t.Fatalf("Marshal: %v", err)
			}
			var decoded map[string]any
			if err := json.Unmarshal(wire, &decoded); err != nil {
				t.Fatalf("unmarshal wire: %v", err)
			}
			gotVal, hasKey := decoded["pathStyle"]
			if hasKey != tc.wantWireKey {
				t.Errorf("wire JSON has pathStyle=%v (%v), want %v; wire=%s", hasKey, gotVal, tc.wantWireKey, wire)
			}
			if tc.wantWireKey && gotVal != string(tc.wantValue) {
				t.Errorf("wire pathStyle = %v, want %q", gotVal, tc.wantValue)
			}
		})
	}

	t.Run("optional empty slice survives round-trip beside degraded field", func(t *testing.T) {
		var u UplinkHello
		if err := json.Unmarshal([]byte(`{"type":"uplink.hello","sessions":[],"capabilities":[],"pathStyle":"plan9"}`), &u); err != nil {
			t.Fatalf("Unmarshal: %v", err)
		}
		if u.Capabilities == nil || len(*u.Capabilities) != 0 {
			t.Fatalf("Capabilities = %v, want non-nil empty slice", u.Capabilities)
		}
		wire, err := json.Marshal(u)
		if err != nil {
			t.Fatalf("Marshal: %v", err)
		}
		var decoded map[string]any
		if err := json.Unmarshal(wire, &decoded); err != nil {
			t.Fatalf("unmarshal wire: %v", err)
		}
		if _, ok := decoded["capabilities"]; !ok {
			t.Errorf("explicit empty capabilities slice was dropped from wire JSON: %s", wire)
		}
		if _, ok := decoded["pathStyle"]; ok {
			t.Errorf("degraded pathStyle must be omitted from wire JSON: %s", wire)
		}
	})

	t.Run("Go-constructed struct marshals valid enum without manually setting State", func(t *testing.T) {
		u := UplinkHello{
			Type:      "uplink.hello",
			Sessions:  []json.RawMessage{},
			PathStyle: PathStyleField{Value: PathStyleWindows},
		}
		wire, err := json.Marshal(u)
		if err != nil {
			t.Fatalf("Marshal: %v", err)
		}
		var decoded map[string]any
		if err := json.Unmarshal(wire, &decoded); err != nil {
			t.Fatalf("unmarshal wire: %v", err)
		}
		if got := decoded["pathStyle"]; got != "windows" {
			t.Errorf("wire pathStyle = %v, want windows; wire=%s", got, wire)
		}
	})
}
