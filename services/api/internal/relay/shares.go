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
//  1. **Every workspace member of the machine's workspace is a share.** A machine in no workspace
//     derives nothing and the explicit rows are its whole answer -- the personal-machine case.
//  2. **The role maps through `toDaemonShareRole`**: `viewer` becomes `observer` and *everything
//     else* becomes `collaborator`, including a role outside the vocabulary. Losing the default
//     direction promotes strangers; losing the `viewer` arm promotes every workspace viewer to
//     write access on every machine in their workspace.
//  3. **The owner is excluded.** They are usually a workspace member too, and `Share`-shaped entries
//     shadow ownership in EffectiveRole -- which is precisely why `POST /machines/{id}/shares`
//     refuses a self-share (`app.ts:1734`). Including them here would do by derivation what that
//     handler refuses to do by request.
//  4. **A user with no public key is dropped.** `MachineShareInfo.publicKey` is
//     `z.string().min(1)`, and a daemon told about somebody it cannot box a key for has been told
//     nothing it can act on.
//  5. **Explicit `Share` rows are applied last and overwrite.** An `observer` share on a workspace
//     admin must leave them an observer. Seeding the map from the shares first and layering the
//     workspace over it -- the natural way to write it if the order is not stated -- silently
//     promotes every downgrade in the fleet back to `collaborator`.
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

	shares := []MachineShareInfo{}
	positions := map[string]int{}
	put := func(share MachineShareInfo) {
		if at, ok := positions[share.UserID]; ok {
			shares[at] = share
			return
		}
		positions[share.UserID] = len(shares)
		shares = append(shares, share)
	}

	if machine.WorkspaceID != "" {
		members, err := store.ListWorkspaceMembers(ctx, machine.WorkspaceID)
		if err != nil {
			return nil, err
		}
		for _, member := range members {
			if member.UserID == machine.OwnerUserID {
				continue
			}
			user, ok, err := lookupShareUser(ctx, store, member.UserID)
			if err != nil {
				return nil, err
			}
			if !ok {
				continue
			}
			put(MachineShareInfo{
				MachineID: machineID, UserID: member.UserID,
				Role:        string(toDaemonShareRole(member.Role)),
				PublicKey:   user.PublicKey(),
				Devices:     user.Devices,
				DisplayName: user.DisplayName,
			})
		}
	}

	explicit, err := store.ListShares(ctx, machineID)
	if err != nil {
		return nil, err
	}
	for _, share := range explicit {
		user, ok, err := lookupShareUser(ctx, store, share.UserID)
		if err != nil {
			return nil, err
		}
		if !ok {
			continue
		}
		// The role travels verbatim, *not* through toDaemonShareRole: the column already holds the
		// daemon's vocabulary, and mapping it a second time would be a no-op for the two legal
		// values and would rewrite an illegal one into `collaborator` -- turning a corrupt row into a
		// grant. TypeScript passes `s.role` straight through for the same reason.
		put(MachineShareInfo{
			MachineID: machineID, UserID: share.UserID, Role: string(share.Role),
			PublicKey: user.PublicKey(), Devices: user.Devices, DisplayName: user.DisplayName,
		})
	}
	return shares, nil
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

// toDaemonShareRole maps the four-tier workspace role onto the daemon's two.
//
// `toDaemonShareRole` (`effective-role.ts:43-48`): `viewer` -> `observer`, **default** ->
// `collaborator`. The default arm is what an unrecognised role hits, and it is the permissive one --
// which is the shipped behaviour and is reproduced rather than tightened, because the Go and
// TypeScript relays run side by side and a Go relay that granted *less* would show up as a machine
// that stops accepting a collaborator halfway through a migration.
func toDaemonShareRole(role Role) ShareRole {
	if role == RoleViewer {
		return ShareObserver
	}
	return ShareCollaborator
}
