package server

import "testing"

// TestBothDeviceKindSwitchesAcceptEveryProtocolKind keeps the two hand-written switches in step
// with `DeviceKind` in packages/protocol/src/relay.ts. The column is a bare `text`, so these
// switches are the whole guard, and a kind the protocol admits but one switch refuses is a client
// that typechecks and a device the API turns away at runtime -- how the first `"mobile"` attempt
// failed against the old relay. Pure, so it runs without DATABASE_URL.
func TestBothDeviceKindSwitchesAcceptEveryProtocolKind(t *testing.T) {
	for _, kind := range []string{"cli", "desktop", "web", "mobile"} {
		if !(deviceStartRequest{DeviceKind: kind}).valid() {
			t.Errorf("deviceStartRequest refuses %q", kind)
		}
		if !(deviceRegisterRequest{PublicKey: "pk", Kind: kind, Name: "n"}).valid() {
			t.Errorf("deviceRegisterRequest refuses %q", kind)
		}
	}
	for _, kind := range []string{"", "invented", "Mobile", "phone"} {
		if (deviceStartRequest{DeviceKind: kind}).valid() {
			t.Errorf("deviceStartRequest accepts %q", kind)
		}
		if (deviceRegisterRequest{PublicKey: "pk", Kind: kind, Name: "n"}).valid() {
			t.Errorf("deviceRegisterRequest accepts %q", kind)
		}
	}
}
