package relay

import (
	"context"
	"errors"
)

// Role is the four-tier workspace role. The empty string is "no layer granted" -- the `null`
// of `packages/relay/src/effective-role.ts`, spelled as a zero value so a caller cannot
// dereference it by accident.
type Role string

const (
	RoleNone   Role = ""
	RoleOwner  Role = "owner"
	RoleAdmin  Role = "admin"
	RoleMember Role = "member"
	RoleViewer Role = "viewer"
)

// RoleScope is what a question is asked about. Every field is optional and the resolver
// widens it as it goes -- a machine names a workspace, a project names a workspace -- which is
// what makes "most-specific-wins" a single pass rather than four queries and a comparison.
type RoleScope struct {
	WorkspaceID string
	ProjectID   string
	MachineID   string
	// SessionID is carried and deliberately unused. See the layer-1 note in EffectiveRole.
	SessionID string
}

// EffectiveRole resolves a user's role over a scope. Most-specific-wins; RoleNone when no
// layer grants.
//
// # This is a port, not a re-derivation
//
// `packages/relay/src/effective-role.ts`, layer for layer and short-circuit for short-circuit.
// The rule set is small enough that writing it afresh from the prose would have produced
// something *plausible*, and a plausible authorization lattice that differs from the shipped
// one in a corner is the worst possible outcome of this migration. The corners that a fresh
// implementation would have got wrong, and that are therefore load-bearing:
//
//  1. **A share shadows the machine owner.** The share lookup runs first and returns
//     unconditionally, so a machine's owner who also holds an `observer` share on their own
//     machine resolves to `viewer`, not `owner`. That looks like a bug and is the shipped
//     behaviour; changing it here would make the Go relay grant *more* than the TypeScript one
//     in the one case the two would be run side by side.
//  2. **A share's role maps through a two-value table**: `collaborator` -> `member`, and
//     *everything else* -> `viewer`, including a role string the vocabulary does not contain.
//     `Share.role` is free text in the schema, so this is reachable.
//  3. **The machine layer widens the scope only when no workspace was named.** An explicit
//     `WorkspaceID` in the scope wins over the machine's own, so a caller asking "may this
//     user see this machine *as part of that workspace*" gets that question answered.
//  4. **The project layer is skipped entirely when no project is named**, even for a machine
//     whose sessions belong to projects. Nothing in the room path sets ProjectID, so layer 3
//     is unreachable from `room` on both relays -- see the note on the session layer below.
//
// # Layer 1, the session layer, does not exist
//
// The TypeScript resolver's comment says so: session-layer grants live on the daemon, and the
// relay consults layers 2-4 only. `RoleScope.SessionID` is carried because the caller has it
// and a future session-layer grant would be asked for here, not because anything reads it.
//
// # Errors deny
//
// A store failure returns an error, and every caller turns that into `{"ok":false}` -- the same
// place the TypeScript `try/catch` around `onRoom` lands. The error still travels so the caller
// can log the difference between "denied" and "could not tell", which the wire cannot express.
func EffectiveRole(ctx context.Context, store Store, userID string, scope RoleScope) (Role, error) {
	if scope.MachineID != "" {
		share, err := store.FindShare(ctx, scope.MachineID, userID)
		if err == nil {
			return shareToRole(share), nil
		}
		if !errors.Is(err, ErrNotFound) {
			return RoleNone, err
		}

		machine, err := store.FindMachine(ctx, scope.MachineID)
		switch {
		case err == nil:
			if machine.OwnerUserID == userID {
				return RoleOwner, nil
			}
			if machine.WorkspaceID != "" && scope.WorkspaceID == "" {
				scope.WorkspaceID = machine.WorkspaceID
			}
		case errors.Is(err, ErrNotFound):
			// Fall through to the remaining layers with the scope unchanged. The TypeScript
			// `machine?.ownerUserId` reads through a null the same way; a missing machine
			// narrows nothing and grants nothing.
		default:
			return RoleNone, err
		}
	}

	if scope.ProjectID != "" {
		role, err := store.FindProjectMember(ctx, scope.ProjectID, userID)
		if err == nil {
			return role, nil
		}
		if !errors.Is(err, ErrNotFound) {
			return RoleNone, err
		}
		if scope.WorkspaceID == "" {
			workspaceID, err := store.FindProjectWorkspace(ctx, scope.ProjectID)
			switch {
			case err == nil:
				scope.WorkspaceID = workspaceID
			case errors.Is(err, ErrNotFound):
			default:
				return RoleNone, err
			}
		}
	}

	if scope.WorkspaceID != "" {
		role, err := store.FindWorkspaceMember(ctx, scope.WorkspaceID, userID)
		if err == nil {
			return role, nil
		}
		if !errors.Is(err, ErrNotFound) {
			return RoleNone, err
		}
	}
	return RoleNone, nil
}

// shareToRole is `shareToWorkspaceRole`: two values, and everything that is not `collaborator`
// is a viewer.
func shareToRole(role ShareRole) Role {
	if role == ShareCollaborator {
		return RoleMember
	}
	return RoleViewer
}

// CanRead is the predicate the room path uses: any granted layer may read.
//
// `registry-rooms.ts` proved the visibility rooms equivalent to `canRead(effectiveRole(...))`,
// which is why this one predicate is the whole of the authorization surface **on the room path**.
// It is not the whole of it in this package: see CanWrite below.
func CanRead(role Role) bool { return role != RoleNone }

// CanWrite and CanManage complete the lattice's predicates, and both are load-bearing.
//
// They had no caller when this file landed (`c6c010f`) and the comment said so. The archive plane
// (`614dcd6`) and the machine plane (`cb4b5da`) both came after it and now decide their writes
// with these two -- `POST /machines/{id}/key-grants` alone needs both: CanWrite on the machine's
// *workspace*, and CanManage to deposit a grant on somebody else's behalf. What replaced the stale
// "nothing calls them" is the *shape* of the dependency and not a count of call sites, because a
// count is the same claim with the same expiry date: `grep -rn 'CanWrite(\|CanManage('` answers
// that question correctly forever and this comment cannot.
func CanWrite(role Role) bool {
	return role == RoleOwner || role == RoleAdmin || role == RoleMember
}

func CanManage(role Role) bool { return role == RoleOwner || role == RoleAdmin }
