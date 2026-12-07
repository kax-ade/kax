package relay

import (
	"context"
	"errors"
	"fmt"
)

// The derived answer to "who may talk to this machine, at what role" -- served by
// `GET /machines/{id}/shares` and pushed to daemons, which is why one function answers both.
//
// # This is authorization, not a listing
//
// The authorization matrix classes it as rule class 14, *derived and propagated authorization*: the
// result is what a daemon hands to `forwarder.setDefaultRole`, and issue #103 established that the
// daemon treats that as **authoritative and never re-checks with the relay**. So a role this
// function gets wrong is a role the daemon enforces, on its own filesystem and its own sessions,
// until something tells it otherwise. That is a stronger obligation than the REST body carries and
// it is the reason the derivation lives here rather than inside the handler that happens to serve it.
//
// # The five rules, and what each one costs if it is lost
//
// Ported from `computeMachineShares` (`packages/relay/src/effective-role.ts:61-86`):
//
//  1. **Every workspace member of the machine's workspace is a candidate.** A machine in no
//     workspace derives nothing from this layer and the explicit rows are its whole answer -- the
//     personal-machine case.
//  2. **The role maps through the machine's own grid**, not through `toDaemonShareRole`. That
//     function's `viewer -> observer, everything else -> collaborator` is what gave a plain
//     workspace `member` write access on every machine in the workspace, granted by whoever
//     administers the workspace rather than by whoever owns the host. The grid is that mapping made
//     per-machine and owner-controlled; an absent grid is `rolelattice.DefaultGrid`, which differs
//     from the old hardcoding in exactly one place -- `member` is `read`.
//  3. **The owner is excluded, from both loops.** They are usually a workspace member too, and
//     `Share`-shaped entries used to shadow ownership -- which is why both write paths refuse a
//     self-share. Including them here would do by derivation what those handlers refuse to do by
//     request, and a `denied` row on an owner would do it destructively.
//  4. **A user with no public key is dropped.** `MachineShareInfo.publicKey` is
//     `z.string().min(1)`, and a daemon told about somebody it cannot box a key for has been told
//     nothing it can act on.
//  5. **Explicit `Share` rows union with the grid; they no longer overwrite it.** The two sections
//     of the permissions pane add, so a user's access is the more permissive of what their role
//     earns and what they were granted by name. The order still matters -- workspace first,
//     explicit second -- because the fold reads the grant while walking the members.
//  6. **A `denied` row removes the user from the set entirely**, and it is the one thing that beats
//     the grid. It must be an explicit branch rather than a maximum against zero (a maximum can
//     only raise) *and* it must never travel verbatim: `denied` is not a `ShareRole`, so putting it
//     in a `MachineShareInfo` would emit a value the schema refuses. The Rust client happens to
//     `filter_map` such an element away, which would make this right by accident on one path and
//     wrong on the socket path.
//
// # Reads fail rather than answering "nobody"
//
// Every store error is returned. The temptation is to skip the layer that failed and answer with
// what was read, and it is exactly wrong here: the result is *diffed* by the share sweep, so a
// partial answer is a revocation of everything missing from it. An unreachable database must produce
// no verdict at all, which is the same posture visibility.go takes for the same reason.
//
// The one absence that is *not* an error is a missing row: an unknown machine derives an empty set
// (matching `if (!machine) return []`), and a membership naming a user row that no longer exists is
// skipped rather than failing the whole derivation.

// computeMachineShares derives the share set of one machine.
//
// The order of the result is the TypeScript Map's insertion order: workspace-derived entries in the
// order the membership list returns them, then any explicit share for somebody not already listed.
// An explicit share for somebody who *is* already listed updates in place rather than moving them,
// which is what `Map.set` does. Held to deliberately -- it is the body of a REST route a client
// renders, and the sweep diffs consecutive derivations, so an unstable order would make every tick
// look like a change.
func computeMachineShares(ctx context.Context, store Store, machineID string) ([]MachineShareInfo, error) {
	machine, err := store.FindMachine(ctx, machineID)
	if errors.Is(err, ErrNotFound) {
		return []MachineShareInfo{}, nil
	}
	if err != nil {
		return nil, err
	}
	permissions, err := machinePermissions(ctx, store, machine)
	if err != nil {
		return nil, err
	}
	shares := []MachineShareInfo{}
	for _, held := range permissions {
		// A `none` is the absence of an entry rather than an entry saying nothing: that is how a
		// denial is expressed on the wire.
		role, granted := held.Permission.DerivedShareRole()
		if !granted {
			continue
		}
		user, ok, err := lookupShareUser(ctx, store, held.UserID)
		if err != nil {
			return nil, err
		}
		if !ok {
			continue
		}
		shares = append(shares, MachineShareInfo{
			MachineID: machineID, UserID: held.UserID, Role: string(role),
			PublicKey: user.PublicKey(), Devices: user.Devices, DisplayName: user.DisplayName,
			UPK: user.RootPublicKey,
		})
	}
	return shares, nil
}

// userPermission is one person's resolved permission on one machine.
type userPermission struct {
	UserID     string
	Permission Permission
}

// machinePermissions is the fold behind both the daemon roster (computeMachineShares) and the
// registry audience (machineAudience): every person other than the owner whom the workspace or an
// explicit grant names, with the permission they end up holding -- `none` included, so a caller
// can tell "denied" from "never named".
//
// One fold rather than two because the two answers must agree on *permission*: a person the
// machine denies must be absent from both. They are not identical sets -- the roster additionally
// drops anybody without a live device (it has no key to box for them), while the audience keeps
// them, since a permitted person signing in on a new device must still hear about the machine.
// Before this was shared,
// registry events were addressed to `ws:`/`share:` rooms, which a workspace member and a `denied`
// share holder both join, so a person the owner had denied kept receiving the machine's liveness
// and session ids (issue #139, deny wins).
//
// Order is the TypeScript Map's insertion order: workspace members in the order the membership
// list returns them, then explicit grant holders not already listed. Held to deliberately -- the
// roster is the body of a REST route a client renders, and the sweep diffs consecutive derivations.
//
// **An unshared machine names nobody.** That is the enforcement, not a shortcut: the derived set is
// what a daemon's authorizer keys on, and `announceDerivedSet` diffs the set from before a sharing
// write against the one after, so switching sharing off revokes everybody with no code of its own.
func machinePermissions(ctx context.Context, store Store, machine Machine) ([]userPermission, error) {
	if !machine.Shared {
		return []userPermission{}, nil
	}
	grid, err := store.MachineRoleGrid(ctx, machine.ID)
	if err != nil {
		return nil, err
	}
	explicit, err := store.ListShares(ctx, machine.ID)
	if err != nil {
		return nil, err
	}
	grants := make(map[string]ShareRole, len(explicit))
	for _, share := range explicit {
		grants[share.UserID] = share.Role
	}

	// union folds a user's explicit grant into what their workspace role earned them. A `denied`
	// row is **not** a zero to be maximised against -- a maximum can only raise -- so it
	// short-circuits, which is the whole point of being able to name one person.
	union := func(userID string, fromRole Permission) Permission {
		grant, held := grants[userID]
		if !held {
			return fromRole
		}
		if grant == ShareDenied {
			return PermissionNone
		}
		return MaxPermission(PermissionOfShare(grant), fromRole)
	}

	out := []userPermission{}
	seen := map[string]bool{}
	if machine.WorkspaceID != "" {
		members, err := store.ListWorkspaceMembers(ctx, machine.WorkspaceID)
		if err != nil {
			return nil, err
		}
		for _, member := range members {
			if member.UserID == machine.OwnerUserID || seen[member.UserID] {
				continue
			}
			seen[member.UserID] = true
			// The grid, not toDaemonShareRole. That function's `everything else -> collaborator`
			// default is what gave a plain workspace member write access on every machine in the
			// workspace; the grid is that mapping made per-machine and owner-controlled.
			out = append(out, userPermission{member.UserID, union(member.UserID, EffectiveGridPermissionFor(grid, member.Role, machine.WorkspacePublic))})
		}
	}
	for _, share := range explicit {
		// The owner is skipped here as well as in the workspace loop. No route writes a share on a
		// machine's owner, but the column is reachable by other means, and a `denied` row on an
		// owner must never be the thing that locks them out of their own host.
		if seen[share.UserID] || share.UserID == machine.OwnerUserID {
			continue
		}
		seen[share.UserID] = true
		// Somebody holding a grant without being a member of the machine's workspace -- or on a
		// machine that belongs to no workspace at all, where the explicit rows are the whole answer.
		out = append(out, userPermission{share.UserID, union(share.UserID, PermissionNone)})
	}
	return out, nil
}

// lookupShareUser reads the identity a share carries, reporting `false` for the two states that mean
// "there is nobody here to tell a daemon about": no user row, and no live device key.
//
// The distinction between those two and a *read failure* is the whole of this helper. `user?.publicKey`
// in TypeScript collapses them; in Go they arrive as an error either way unless it is unwrapped, and
// collapsing them would make a database blip look like a fleet-wide revocation.
func lookupShareUser(ctx context.Context, store Store, userID string) (User, bool, error) {
	user, err := store.FindUser(ctx, userID)
	if errors.Is(err, ErrNotFound) {
		return User{}, false, nil
	}
	if err != nil {
		return User{}, false, fmt.Errorf("relay: reading the identity behind a machine share: %w", err)
	}
	if len(user.Devices) == 0 {
		return User{}, false, nil
	}
	return user, true, nil
}
