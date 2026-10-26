package relay

import (
	"context"
	"net/http"
	"testing"
)

// Issue #875: `POST /archives/{id}/fork` asks a named machine to start an agent, so it is authorized
// against that machine -- its role grid, its sharing switch and its explicit `denied` overrides --
// and not against the workspace the machine sits in.

func forkAs(t *testing.T, harness *archiveHarness, caller, newSessionID string) int {
	t.Helper()
	status, _ := harness.call(t, http.MethodPost, "/archives/"+testSession+"/fork", caller,
		map[string]any{"targetMachineId": testMachine, "newSessionId": newSessionID, "cwd": "/repo"})
	return status
}

// TestAForkIsRefusedToAnAdminTheMachineDenies is the exploit case. Before the fix the workspace
// admin's workspace-scope write was enough, and `session.fork` reached the machine the owner had
// explicitly shut them out of.
func TestAForkIsRefusedToAnAdminTheMachineDenies(t *testing.T) {
	harness := newArchiveHarness(t, true)
	harness.createArchive(t, pointer(testMachine))
	if err := harness.fence.UpsertShare(context.Background(), testMachine, testAdmin, ShareDenied); err != nil {
		t.Fatalf("cannot deny the admin: %v", err)
	}
	// 404, not 403: the archive came from the machine that denies them, so since #139 the archive
	// itself is concealed from them before the target is considered.
	if status := forkAs(t, harness, testAdmin, "s-fork-denied"); status != http.StatusNotFound {
		t.Fatalf("a fork by an admin the machine denies = %d, want 404", status)
	}
	if forks := harness.emitter.seen("session.fork"); len(forks) != 0 {
		t.Fatalf("a refused fork still reached the machine: %+v", forks)
	}
}

// TestAForkNeedsWriteOnTheMachineNotRead is the grid half: a role the machine's owner set to `read`
// may watch the machine and may not start an agent on it.
func TestAForkNeedsWriteOnTheMachineNotRead(t *testing.T) {
	harness := newArchiveHarness(t, true)
	harness.createArchive(t, pointer(testMachine))
	if err := harness.fence.ReplaceMachineRoleGrid(context.Background(), testMachine,
		map[Role]Permission{RoleAdmin: PermissionRead}); err != nil {
		t.Fatalf("cannot set the grid: %v", err)
	}
	if status := forkAs(t, harness, testAdmin, "s-fork-read"); status != http.StatusForbidden {
		t.Fatalf("a fork by an admin the grid gives read = %d, want 403", status)
	}
	if forks := harness.emitter.seen("session.fork"); len(forks) != 0 {
		t.Fatalf("a refused fork still reached the machine: %+v", forks)
	}
}

// TestAForkByTheOwnerCarriesWhoAsked is the guard case: the machine's owner still forks, and the
// event names them, which is what the daemon's own role gate reads.
func TestAForkByTheOwnerCarriesWhoAsked(t *testing.T) {
	harness := newArchiveHarness(t, true)
	harness.createArchive(t, pointer(testMachine))
	if status := forkAs(t, harness, testOwner, "s-fork-owner"); status != http.StatusOK {
		t.Fatalf("the owner's fork = %d, want 200", status)
	}
	forks := harness.emitter.seen("session.fork")
	if len(forks) != 1 {
		t.Fatalf("fork emitted %+v", forks)
	}
	if event, _ := forks[0].Payload.(sessionForkEvent); event.RequestedBy != testOwner {
		t.Fatalf("the fork event names %q as the requester, want %q", event.RequestedBy, testOwner)
	}
}

// TestAForkCannotReadHistoryTheSourceMachineDenies is the source half, raised by the independent
// review. Exploit case: the source check resolved a workspace scope only, so a user the *source*
// machine denied could still fork its archive onto another machine they may write to, and read the
// history back out there.
func TestAForkCannotReadHistoryTheSourceMachineDenies(t *testing.T) {
	harness := newArchiveHarness(t, true)
	harness.createArchive(t, pointer(testMachine))
	store := NewFixtureStore(Fixture{
		Machines: []FixtureMachine{
			{ID: testMachine, OwnerUserID: testOwner, WorkspaceID: testWorkspace, Shared: true},
			{ID: testOtherMachine, OwnerUserID: testOwner, WorkspaceID: testWorkspace, Shared: true},
		},
		Sessions: []FixtureSession{{ID: testSession, MachineID: testMachine}},
		WorkspaceMembers: []FixtureMember{
			{WorkspaceID: testWorkspace, UserID: testOwner, Role: "member"},
			{WorkspaceID: testWorkspace, UserID: testAdmin, Role: "admin"},
		},
		Shares: []FixtureShare{{MachineID: testMachine, UserID: testAdmin, Role: ShareDenied}},
	})
	harness.replaceStore(t, store)
	status, _ := harness.call(t, http.MethodPost, "/archives/"+testSession+"/fork", testAdmin,
		map[string]any{"targetMachineId": testOtherMachine, "newSessionId": "s-fork-elsewhere", "cwd": "/repo"})
	// The concealing 404 every archive route gives a caller the producing machine denies (#139).
	if status != http.StatusNotFound {
		t.Fatalf("a fork of an archive whose machine denies the caller = %d, want 404", status)
	}
	if forks := harness.emitter.seen("session.fork"); len(forks) != 0 {
		t.Fatalf("a refused fork still reached a machine: %+v", forks)
	}
}

// TestAForkRefusesANewSessionIDThatIsAPath is the file-name half, raised by the independent review.
// Exploit case: the new id names the transcript the daemon writes, so a separator or `..` in it is
// a write outside the vendor's session directory.
func TestAForkRefusesANewSessionIDThatIsAPath(t *testing.T) {
	harness := newArchiveHarness(t, true)
	harness.createArchive(t, pointer(testMachine))
	for _, id := range []string{"../escape", "/abs/path", "a/b", `a\b`, "..", ".hidden", "-flag"} {
		if status := forkAs(t, harness, testOwner, id); status != http.StatusBadRequest {
			t.Errorf("newSessionId %q = %d, want 400", id, status)
		}
	}
	if forks := harness.emitter.seen("session.fork"); len(forks) != 0 {
		t.Fatalf("a refused fork still reached the machine: %+v", forks)
	}
	if status := forkAs(t, harness, testOwner, "3f2b8c1e-9a4d-4c2b-8e7f-0a1b2c3d4e5f"); status != http.StatusOK {
		t.Fatalf("a UUID new session id = %d, want 200", status)
	}
}
