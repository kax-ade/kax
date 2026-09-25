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
	if status := forkAs(t, harness, testAdmin, "s-fork-denied"); status != http.StatusForbidden {
		t.Fatalf("a fork by an admin the machine denies = %d, want 403", status)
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
