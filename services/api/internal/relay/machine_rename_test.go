package relay

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
)

// `PATCH /machines/{id}`, and the inherit-versus-override rule underneath it.
//
// The world is machines_test.go's: `m-1` is owned by testOwner, lives in ws-1 where testAdmin is an
// admin and u-viewer is a viewer, and enrols under the default name "desk".

// renamingAnnouncer records the roster broadcasts the route asks for.
//
// Counting them is the point rather than decoration: the route must announce a rename and stay
// silent for a write that changed nothing, and only the count can tell those apart.
type renamingAnnouncer struct{ machines []string }

func (r *renamingAnnouncer) announceMachineUpdated(_ context.Context, machineID string) {
	r.machines = append(r.machines, machineID)
}

// withRosterAnnouncer swaps the harness's roster announcer for one that records. The harness builds
// its plane with a nil Roster, which is the "no Server behind this plane" case.
func withRosterAnnouncer(harness *machineHarness) *renamingAnnouncer {
	announcer := &renamingAnnouncer{}
	harness.deps.Roster = announcer
	return announcer
}

func TestRenamingAMachineOverridesItsDefault(t *testing.T) {
	harness := newMachineHarness(t)
	announcer := withRosterAnnouncer(harness)

	answer := harness.call(t, http.MethodPatch, "/machines/"+testMachine, testOwner,
		map[string]any{"name": "build box"})
	if answer.Status != http.StatusOK {
		t.Fatalf("PATCH status = %d, want 200; body %s", answer.Status, answer.Body)
	}

	var info MachineInfo
	answer.json(t, &info)
	// The answer describes the state *after* the write, so a caller never re-reads.
	if info.Name != "build box" {
		t.Errorf("name = %q, want the override", info.Name)
	}
	if info.DefaultName != "desk" {
		t.Errorf("defaultName = %q, want the daemon's default to survive the override", info.DefaultName)
	}
	if !info.NameOverridden {
		t.Error("nameOverridden = false, want true after a rename")
	}
	if len(announcer.machines) != 1 || announcer.machines[0] != testMachine {
		t.Errorf("roster announcements = %v, want exactly one for %s", announcer.machines, testMachine)
	}

	// And the row itself moved, not merely the response.
	machine, err := harness.store.FindMachine(t.Context(), testMachine)
	if err != nil {
		t.Fatalf("FindMachine: %v", err)
	}
	if machine.Name != "desk" || machine.NameOverride != "build box" {
		t.Errorf("row = (name %q, override %q), want (desk, build box)", machine.Name, machine.NameOverride)
	}
}

// A null name is the reset, and it puts the machine back on its daemon's default.
func TestResettingAMachineNameRestoresTheDefault(t *testing.T) {
	harness := newMachineHarness(t)
	withRosterAnnouncer(harness)

	if answer := harness.call(t, http.MethodPatch, "/machines/"+testMachine, testOwner,
		map[string]any{"name": "build box"}); answer.Status != http.StatusOK {
		t.Fatalf("the rename that sets up the reset failed: %d %s", answer.Status, answer.Body)
	}

	answer := harness.call(t, http.MethodPatch, "/machines/"+testMachine, testOwner,
		map[string]any{"name": nil})
	if answer.Status != http.StatusOK {
		t.Fatalf("reset status = %d, want 200; body %s", answer.Status, answer.Body)
	}
	var info MachineInfo
	answer.json(t, &info)
	if info.Name != "desk" {
		t.Errorf("name = %q, want the default back", info.Name)
	}
	if info.NameOverridden {
		t.Error("nameOverridden = true after a reset, want false")
	}
}

// A rename that changes nothing must not be broadcast: a client that re-sends the name it already
// has would otherwise make every other client redraw the roster.
func TestRenamingToTheCurrentNameAnnouncesNothing(t *testing.T) {
	harness := newMachineHarness(t)
	announcer := withRosterAnnouncer(harness)

	for range 2 {
		if answer := harness.call(t, http.MethodPatch, "/machines/"+testMachine, testOwner,
			map[string]any{"name": "build box"}); answer.Status != http.StatusOK {
			t.Fatalf("rename: %d %s", answer.Status, answer.Body)
		}
	}
	if len(announcer.machines) != 1 {
		t.Errorf("announcements = %d, want 1 -- the second write changed nothing", len(announcer.machines))
	}
}

// The authorization matrix for the rename, which is deliberately *not* `ownerOnly`.
func TestWhoMayRenameAMachine(t *testing.T) {
	for _, testCase := range []struct {
		name   string
		token  string
		status int
	}{
		{"the machine's owner", testOwner, http.StatusOK},
		// The whole reason this route does not reuse ownerOnly: a workspace admin can already
		// rewrite everybody's access to this machine, so withholding its name would gate a smaller
		// power more tightly than a larger one.
		{"a workspace admin", testAdmin, http.StatusOK},
		{"a workspace viewer", "u-viewer", http.StatusUnauthorized},
		{"a stranger", testStranger, http.StatusUnauthorized},
		{"nobody", "", http.StatusUnauthorized},
		// A machine token, including the machine's own: `user(...)` refuses it with the same bytes
		// as no credential at all. A daemon renames itself through its uplink, not through REST.
		{"the machine itself", "machine:" + testMachine, http.StatusUnauthorized},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			harness := newMachineHarness(t)
			withRosterAnnouncer(harness)
			answer := harness.call(t, http.MethodPatch, "/machines/"+testMachine, testCase.token,
				map[string]any{"name": "renamed"})
			if answer.Status != testCase.status {
				t.Fatalf("status = %d, want %d; body %s", answer.Status, testCase.status, answer.Body)
			}
			machine, err := harness.store.FindMachine(t.Context(), testMachine)
			if err != nil {
				t.Fatalf("FindMachine: %v", err)
			}
			renamed := machine.NameOverride != ""
			if renamed != (testCase.status == http.StatusOK) {
				t.Errorf("override = %q after a %d; a refusal must not write",
					machine.NameOverride, answer.Status)
			}
		})
	}
}

// A refused rename must be indistinguishable from one aimed at a machine that does not exist.
func TestARefusedRenameIsByteIdenticalToAnUnknownMachine(t *testing.T) {
	harness := newMachineHarness(t)
	withRosterAnnouncer(harness)

	somebodyElses := harness.call(t, http.MethodPatch, "/machines/"+testMachine, testStranger,
		map[string]any{"name": "renamed"})
	nonexistent := harness.call(t, http.MethodPatch, "/machines/no-such-machine", testStranger,
		map[string]any{"name": "renamed"})
	if somebodyElses != nonexistent {
		t.Errorf("the two refusals differ:\n  other's = %+v\n  unknown = %+v", somebodyElses, nonexistent)
	}
}

// An empty name is a 400, not a reset. Reading `""` as "revert" would make a typo and an intent the
// same request.
func TestABlankRenameIsRefusedRatherThanReadAsAReset(t *testing.T) {
	harness := newMachineHarness(t)
	withRosterAnnouncer(harness)

	for _, body := range []any{
		map[string]any{"name": ""},
		map[string]any{},                // the member is required, absent is not null
		map[string]any{"name": 7},       // a number is not a name
		map[string]any{"name": []any{}}, // nor is an array
	} {
		answer := harness.call(t, http.MethodPatch, "/machines/"+testMachine, testOwner, body)
		if answer.Status != http.StatusBadRequest {
			t.Errorf("status for %v = %d, want 400; body %s", body, answer.Status, answer.Body)
		}
	}
	machine, err := harness.store.FindMachine(t.Context(), testMachine)
	if err != nil {
		t.Fatalf("FindMachine: %v", err)
	}
	if machine.NameOverride != "" {
		t.Errorf("override = %q, want a refused body to have written nothing", machine.NameOverride)
	}
}

// `GET /machines` and the rename must agree, which they do by both coming through toMachineInfo.
func TestTheMachineListReportsTheOverride(t *testing.T) {
	harness := newMachineHarness(t)
	withRosterAnnouncer(harness)

	if answer := harness.call(t, http.MethodPatch, "/machines/"+testMachine, testOwner,
		map[string]any{"name": "build box"}); answer.Status != http.StatusOK {
		t.Fatalf("rename: %d %s", answer.Status, answer.Body)
	}

	answer := harness.call(t, http.MethodGet, "/machines", testOwner, nil)
	if answer.Status != http.StatusOK {
		t.Fatalf("GET /machines: %d %s", answer.Status, answer.Body)
	}
	var listed []MachineInfo
	answer.json(t, &listed)
	found := false
	for _, info := range listed {
		if info.MachineID != testMachine {
			continue
		}
		found = true
		if info.Name != "build box" || info.DefaultName != "desk" || !info.NameOverridden {
			t.Errorf("listed = %+v, want the override resolved with the default beside it", info)
		}
	}
	if !found {
		t.Fatalf("%s is not in the list", testMachine)
	}
}

// `nameOverridden: false` must be *sent*, not dropped: a client cannot tell an absent key from a
// relay too old to have the field, and would then never offer "reset to default".
func TestAnUnrenamedMachineStillCarriesItsNameFields(t *testing.T) {
	harness := newMachineHarness(t)
	answer := harness.call(t, http.MethodGet, "/machines", testOwner, nil)

	var raw []map[string]json.RawMessage
	answer.json(t, &raw)
	for _, info := range raw {
		for _, key := range []string{"name", "defaultName", "nameOverridden"} {
			if _, present := info[key]; !present {
				t.Errorf("a machine row is missing %q: %v", key, info)
			}
		}
	}
}
