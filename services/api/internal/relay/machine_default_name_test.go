package relay

import (
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/tokens"
)

// What a daemon says its own name is, on the two paths it can say it: `uplink.hello` on connect and
// `uplink.machine.name` while it is up.
//
// The fixture is registry_test.go's, where `m-1` is testOwner's and enrols under "dev-box".

func TestAHelloThatAdvertisesADefaultNameRenamesTheMachine(t *testing.T) {
	t.Parallel()
	h := newHarness(t, registryFixture(), nil)

	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.expectEvent(2*time.Second, "registry") // its own registry.user.online

	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	// The connect announcement, still under the enrolled name -- nothing has advertised yet.
	online := expectRegistry(t, owner, "registry.machine.online")
	info, _ := online["machine"].(map[string]any)
	if info["name"] != "dev-box" {
		t.Fatalf("name before any advertisement = %v, want the enrolled one", info["name"])
	}

	machine.sendJSON("uplink", "", map[string]any{
		"type": "uplink.hello", "sessions": []any{}, "capabilities": []string{},
		"defaultName": "build box",
	})

	// One event, not two: the reconcile runs *before* the announce, so the machine never appears
	// under its old name on a reconnect that renamed it.
	online = expectRegistry(t, owner, "registry.machine.online")
	info, _ = online["machine"].(map[string]any)
	if info["name"] != "build box" {
		t.Errorf("name = %v, want the advertised default", info["name"])
	}
	if info["defaultName"] != "build box" {
		t.Errorf("defaultName = %v, want the advertised default", info["defaultName"])
	}
	if info["nameOverridden"] != false {
		t.Errorf("nameOverridden = %v, want false -- nobody renamed it here", info["nameOverridden"])
	}
	owner.expectNoEvent(200 * time.Millisecond)
}

// The backwards-compatibility rule, and the one worth breaking the build over: a hello with no
// `defaultName` leaves the stored name alone. Every daemon that exists today sends none, and every
// operator who has not configured one sends none -- reading that silence as "call me by my
// hostname" would rename every machine enrolled with `--name`.
func TestAHelloWithNoDefaultNameLeavesTheNameAlone(t *testing.T) {
	t.Parallel()
	h := newHarness(t, registryFixture(), nil)

	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.expectEvent(2*time.Second, "registry")

	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	expectRegistry(t, owner, "registry.machine.online")

	machine.sendJSON("uplink", "", map[string]any{
		"type": "uplink.hello", "sessions": []any{}, "capabilities": []string{},
	})

	online := expectRegistry(t, owner, "registry.machine.online")
	info, _ := online["machine"].(map[string]any)
	if info["name"] != "dev-box" {
		t.Errorf("name = %v after a hello that advertised nothing, want the enrolled name", info["name"])
	}
}

// A daemon whose operator changes the setting while it is connected says so on its own frame, and
// the relay tells everybody who can see the machine.
func TestAMachineNameFrameIsBroadcastToTheMachinesAudience(t *testing.T) {
	t.Parallel()
	h := newHarness(t, registryFixture(), nil)

	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.expectEvent(2*time.Second, "registry")

	stranger := h.dial(t)
	stranger.hello(h.token(t, tokens.KindUser, testStranger), "h")
	stranger.expectEvent(2*time.Second, "registry")

	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	expectRegistry(t, owner, "registry.machine.online")

	machine.sendJSON("uplink", "", map[string]any{"type": "uplink.machine.name", "name": "ci-01"})

	updated := expectRegistry(t, owner, "registry.machine.updated")
	info, _ := updated["machine"].(map[string]any)
	if info["name"] != "ci-01" || info["defaultName"] != "ci-01" {
		t.Errorf("the update carried %v, want the new default", info)
	}
	// The event says nothing about liveness, and it must not *assert* liveness either: this machine
	// is up, so `online` is true because it is true, not because the event hardcodes it.
	if info["online"] != true {
		t.Errorf("online = %v, want the machine's real state", info["online"])
	}
	// Re-sending the same name changes nothing, so nothing is announced.
	machine.sendJSON("uplink", "", map[string]any{"type": "uplink.machine.name", "name": "ci-01"})
	owner.expectNoEvent(200 * time.Millisecond)
	// And it was never addressed to anybody outside the machine's audience.
	stranger.expectNoEvent(200 * time.Millisecond)
}

// `null` on the frame is "the operator cleared the setting", and it must not blank the machine's
// name: the relay keeps the last default it was told, so an inheriting workspace still has
// something to call the machine.
func TestClearingTheDefaultNameKeepsTheLastOneTheRelayWasTold(t *testing.T) {
	t.Parallel()
	h := newHarness(t, registryFixture(), nil)

	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h")
	owner.expectEvent(2*time.Second, "registry")

	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	expectRegistry(t, owner, "registry.machine.online")

	machine.sendJSON("uplink", "", map[string]any{"type": "uplink.machine.name", "name": "ci-01"})
	expectRegistry(t, owner, "registry.machine.updated")

	machine.sendJSON("uplink", "", map[string]any{"type": "uplink.machine.name", "name": nil})
	owner.expectNoEvent(200 * time.Millisecond)

	stored, err := h.relay.store.FindMachine(t.Context(), testMachine)
	if err != nil {
		t.Fatalf("FindMachine: %v", err)
	}
	if stored.Name != "ci-01" {
		t.Errorf("name = %q after the setting was cleared, want the last advertised default", stored.Name)
	}
}

// The decoder's own rules, which are zod's and not `encoding/json`'s.
func TestDecodeUplinkMachineName(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name    string
		raw     string
		wantErr bool
		// wantName is compared only when the payload decodes. "" means the pointer must be nil,
		// which is the `null` case -- "stop steering", not "call me nothing".
		wantName string
	}{
		{name: "a name is carried through", raw: `{"type":"uplink.machine.name","name":"ci-01"}`, wantName: "ci-01"},
		{name: "null is a real value", raw: `{"type":"uplink.machine.name","name":null}`},
		{name: "an absent name is refused", raw: `{"type":"uplink.machine.name"}`, wantErr: true},
		{name: "an empty name is refused", raw: `{"type":"uplink.machine.name","name":""}`, wantErr: true},
		{name: "a number is refused", raw: `{"type":"uplink.machine.name","name":7}`, wantErr: true},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			t.Parallel()
			message, err := DecodeUplinkMessage([]byte(testCase.raw))
			if testCase.wantErr {
				if err == nil {
					t.Fatalf("decoded %s, want a refusal", testCase.raw)
				}
				return
			}
			if err != nil {
				t.Fatalf("DecodeUplinkMessage(%s): %v", testCase.raw, err)
			}
			if message.Kind != UplinkMachineNameKind {
				t.Fatalf("kind = %q", message.Kind)
			}
			switch {
			case testCase.wantName == "" && message.DefaultName != nil:
				t.Errorf("name = %q, want nil for null", *message.DefaultName)
			case testCase.wantName != "" && message.DefaultName == nil:
				t.Errorf("name = nil, want %q", testCase.wantName)
			case testCase.wantName != "" && *message.DefaultName != testCase.wantName:
				t.Errorf("name = %q, want %q", *message.DefaultName, testCase.wantName)
			}
		})
	}
}

// `defaultName` on a hello is `.optional()` and strict: absent is fine, present-and-wrong fails the
// whole hello rather than being read as absent. Same rule every other optional member here has.
func TestDecodeHelloDefaultName(t *testing.T) {
	t.Parallel()
	base := `{"type":"uplink.hello","sessions":[],"capabilities":[]`
	cases := []struct {
		name     string
		raw      string
		wantErr  bool
		wantName string
	}{
		{name: "absent is fine", raw: base + `}`},
		{name: "a name is carried", raw: base + `,"defaultName":"ci-01"}`, wantName: "ci-01"},
		{name: "an empty name fails the hello", raw: base + `,"defaultName":""}`, wantErr: true},
		{name: "null fails the hello", raw: base + `,"defaultName":null}`, wantErr: true},
		{name: "a number fails the hello", raw: base + `,"defaultName":7}`, wantErr: true},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			t.Parallel()
			message, err := DecodeUplinkMessage([]byte(testCase.raw))
			if testCase.wantErr {
				if err == nil {
					t.Fatalf("decoded %s, want a refusal", testCase.raw)
				}
				return
			}
			if err != nil {
				t.Fatalf("DecodeUplinkMessage(%s): %v", testCase.raw, err)
			}
			switch {
			case testCase.wantName == "" && message.DefaultName != nil:
				t.Errorf("defaultName = %q, want nil", *message.DefaultName)
			case testCase.wantName != "" && message.DefaultName == nil:
				t.Errorf("defaultName = nil, want %q", testCase.wantName)
			case testCase.wantName != "" && *message.DefaultName != testCase.wantName:
				t.Errorf("defaultName = %q, want %q", *message.DefaultName, testCase.wantName)
			}
		})
	}
}

// An override survives the default moving underneath it. This is the whole inherit-versus-override
// rule, and it is the one a future change to the UPDATE statement would silently break.
func TestADefaultNameDoesNotDisturbAWorkspacesOwnName(t *testing.T) {
	t.Parallel()
	h := newHarness(t, registryFixture(), nil)
	ctx := t.Context()

	if _, err := h.relay.registry.SetMachineNameOverride(ctx, testMachine, "the loud one"); err != nil {
		t.Fatalf("SetMachineNameOverride: %v", err)
	}
	changed, err := h.relay.registry.SetMachineDefaultName(ctx, testMachine, "build box")
	if err != nil {
		t.Fatalf("SetMachineDefaultName: %v", err)
	}
	if !changed {
		t.Fatal("the default did not change, but it was different from the enrolled one")
	}

	machine, err := h.relay.store.FindMachine(ctx, testMachine)
	if err != nil {
		t.Fatalf("FindMachine: %v", err)
	}
	if machine.EffectiveName() != "the loud one" {
		t.Errorf("effective name = %q, want the override to survive the default moving",
			machine.EffectiveName())
	}
	if machine.Name != "build box" {
		t.Errorf("default = %q, want the advertised one stored underneath", machine.Name)
	}

	// Re-advertising the same default is not a change, which is what keeps a reconnect quiet.
	if changed, err := h.relay.registry.SetMachineDefaultName(ctx, testMachine, "build box"); err != nil || changed {
		t.Errorf("re-advertising the same default reported changed=%v err=%v, want false/nil", changed, err)
	}
}
