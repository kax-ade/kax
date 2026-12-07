package rolelattice

import (
	"context"
	"testing"
)

type stubReader struct {
	ownerUserID     string
	workspaceID     string
	shared          bool
	workspacePublic bool
	machineFound    bool
	share           string
	shareFound      bool
	workspaceRole   string
	memberFound     bool
	grid            map[string]string
}

func (s stubReader) Share(context.Context, string, string) (string, bool, error) {
	return s.share, s.shareFound, nil
}

func (s stubReader) Machine(context.Context, string) (string, string, bool, bool, bool, error) {
	return s.ownerUserID, s.workspaceID, s.shared, s.workspacePublic, s.machineFound, nil
}

func (s stubReader) MachineRoleGrid(context.Context, string) (map[string]string, error) {
	return s.grid, nil
}

func (s stubReader) ProjectMember(context.Context, string, string) (string, bool, error) {
	return "", false, nil
}

func (s stubReader) ProjectWorkspace(context.Context, string) (string, bool, error) {
	return "", false, nil
}

func (s stubReader) WorkspaceMember(context.Context, string, string) (string, bool, error) {
	return s.workspaceRole, s.memberFound, nil
}

// TestPublicWorkspaceViewerNeverDerivesWriteFromGrid pins #999 §1 decision 4: even when a machine
// owner configures `viewer: write` on their role grid, a viewer in a public workspace cannot derive
// write access (`member` / `collaborator`) on that machine.
func TestPublicWorkspaceViewerNeverDerivesWriteFromGrid(t *testing.T) {
	grid := map[string]string{
		Owner:  PermissionWrite,
		Admin:  PermissionWrite,
		Member: PermissionWrite,
		Viewer: PermissionWrite,
	}

	if got := EffectiveGridPermission(grid, Viewer, true); got != PermissionRead {
		t.Fatalf("EffectiveGridPermission(public, viewer) = %q, want %q", got, PermissionRead)
	}
	if got := EffectiveGridPermission(grid, Viewer, false); got != PermissionWrite {
		t.Fatalf("EffectiveGridPermission(private, viewer) = %q, want %q", got, PermissionWrite)
	}
	if got := EffectiveGridPermission(grid, Member, true); got != PermissionWrite {
		t.Fatalf("EffectiveGridPermission(public, promoted member) = %q, want %q", got, PermissionWrite)
	}

	reader := stubReader{
		ownerUserID:     "u-owner",
		workspaceID:     "ws-public",
		shared:          true,
		workspacePublic: true,
		machineFound:    true,
		workspaceRole:   Viewer,
		memberFound:     true,
		grid:            grid,
	}
	role, err := Resolve(context.Background(), reader, "u-joiner", Scope{MachineID: "m-1"})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if role != Viewer {
		t.Fatalf("Resolve(public workspace viewer with viewer:write grid) = %q, want %q", role, Viewer)
	}

	// An explicit per-user collaborator grant from the machine owner still works.
	reader.share = Collaborator
	reader.shareFound = true
	role, err = Resolve(context.Background(), reader, "u-joiner", Scope{MachineID: "m-1"})
	if err != nil {
		t.Fatalf("Resolve with explicit share: %v", err)
	}
	if role != Member {
		t.Fatalf("Resolve with explicit collaborator share = %q, want %q", role, Member)
	}
}
