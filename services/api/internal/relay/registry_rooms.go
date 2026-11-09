package relay

import "context"

// Which sockets may hear about which registry subject, ported from
// `packages/relay/src/registry-rooms.ts`.
//
// # The defect this is a port *of*, and why it must not be reintroduced here
//
// The TypeScript relay's `broadcast()` used to be one room every user socket joined at connect,
// before any workspace membership or machine share had been consulted. Two defects in one call:
// **cost**, one socket write per connected user per registry event regardless of who could see the
// subject; and **privacy**, a user with no workspace, no share and a *denied* `machine.join` still
// received `registry.machine.online` carrying that machine's id and name, and every
// `registry.session.upsert` anywhere in the deployment carrying session ids in the clear. That was
// fixed and measured. A Go relay that shipped a global registry room would reintroduce it.
//
// # The rule is not restated here, it is decomposed
//
// EffectiveRole stays the only place the authorization rule is written. For a **machine** scope it
// consults exactly three layers, most-specific-wins: an explicit `Share`, `machine.ownerUserId`,
// and membership of `machine.workspaceId`. A room is one of those layers turned inside out --
// instead of asking per (user, machine), each socket joins the rooms *its* layers put it in and
// each event is addressed to the rooms *its* subject belongs to:
//
//	| layer          | socket joins             | machine event addressed to |
//	| -------------- | ------------------------ | -------------------------- |
//	| explicit share | `share:<machineId>`      | `share:<machineId>`        |
//	| machine owner  | `user:<userId>` (exists) | `user:<ownerUserId>`       |
//	| workspace      | `ws:<workspaceId>`       | `ws:<workspaceId>`         |
//
// The owner layer needs no derivation: `user:<id>` is already joined for every user socket, so
// addressing the machine's owner directly can never go stale however the machine is reassigned.
// `share:<machineId>` exists because a user granted a `Share` may belong to none of the machine's
// workspaces -- which the 3R sharing model explicitly allows, and which workspace rooms alone would
// deny.
//
// registry_rooms_test.go asserts the intersection is `CanRead(EffectiveRole(...))` **by calling
// EffectiveRole**, over every (user, machine) pair of a fixture, rather than by trusting this
// comment. That test is what makes this a decomposition rather than a second lattice.

// The room-name prefixes, written once because two things now need them as *prefixes* rather than
// as constructors: the sweep that re-derives a socket's visibility matches on them, and the
// departure announcement reads workspace ids back out of the rooms a connection holds.
const (
	userRoomPrefix      = "user:"
	workspaceRoomPrefix = "ws:"
	shareRoomPrefix     = "share:"
)

// userRoom is joined by every user socket, and is also the machine-owner layer's address.
func userRoom(userID string) string { return userRoomPrefix + userID }

// workspaceRoom is joined per workspace membership.
func workspaceRoom(workspaceID string) string { return workspaceRoomPrefix + workspaceID }

// shareRoom is joined per explicit `Share`. One room per machine, not per (machine, user).
func shareRoom(machineID string) string { return shareRoomPrefix + machineID }

// Visibility is what one user may hear about, as ids rather than room names.
type Visibility struct {
	// WorkspaceIDs are the workspaces this user is a member of, in any role.
	WorkspaceIDs []string
	// SharedMachineIDs are the machines shared with this user explicitly, independent of any
	// workspace.
	SharedMachineIDs []string
}

// readVisibility reads one principal's visibility.
//
// Two queries, both indexed by `userId`, both returning O(this user's memberships) rows --
// deliberately not the shape of a per-machine sweep, so the cost of a socket connecting is
// independent of how many machines the deployment has.
//
// All-or-nothing: a failure in either query fails the whole read, because the caller is the
// handshake and a connection admitted with half its rooms is registry-blind for the half it lost,
// permanently and invisibly. visibility.go re-reads the same two queries on a live socket and
// treats them *independently* instead, for the opposite reason -- see sweepUser.
func readVisibility(ctx context.Context, store Store, userID string) (Visibility, error) {
	workspaces, err := store.ListWorkspacesForUser(ctx, userID)
	if err != nil {
		return Visibility{}, err
	}
	shares, err := store.ListSharedMachinesForUser(ctx, userID)
	if err != nil {
		return Visibility{}, err
	}
	return Visibility{WorkspaceIDs: workspaces, SharedMachineIDs: shares}, nil
}

// visibilityRooms is the set of rooms a socket with this visibility joins.
func visibilityRooms(visibility Visibility) []string {
	rooms := make([]string, 0, len(visibility.WorkspaceIDs)+len(visibility.SharedMachineIDs))
	for _, workspaceID := range visibility.WorkspaceIDs {
		rooms = append(rooms, workspaceRoom(workspaceID))
	}
	for _, machineID := range visibility.SharedMachineIDs {
		rooms = append(rooms, shareRoom(machineID))
	}
	return rooms
}

// machineAudience is where an event about one machine -- or about a session on it -- is addressed:
// the `user:` room of its owner and of every person the machine's own permissions admit.
//
// # Why per-user rooms and not `ws:` / `share:`
//
// Those two rooms are joined by *membership* and by *any* `Share` row, so addressing them reaches
// people the lattice refuses: a workspace member the owner denied by name, and every holder of a
// workspace role the grid sets to `none` (issue #139: deny wins). The lattice's machine layer is a
// union with a short-circuit, which a room intersection cannot express. So the audience is
// resolved per event through machinePermissions -- the same fold the daemon roster uses -- and a
// person the daemon is not told about is not told about the machine either.
//
// `user:<id>` is joined by every user socket at connect and is published across the cluster like
// any other room, so nothing about joining or the sweep changes. The `ws:` and `share:` rooms are
// still joined (presence and the departure announcement read them) but no machine event is
// addressed to them any more.
//
// An unshared machine resolves to its owner alone, because machinePermissions names nobody for it.
//
// # A failed read addresses the owner alone
//
// The owner is entitled whatever the grid and the shares say, so they are the one address that is
// not a guess. Everybody else is dropped rather than guessed at -- the cost is a roster that lags
// until the next REST snapshot, which is the direction to lose in.
func machineAudience(ctx context.Context, store Store, machine Machine) ([]string, error) {
	rooms := []string{userRoom(machine.OwnerUserID)}
	permissions, err := machinePermissions(ctx, store, machine)
	if err != nil {
		return rooms, err
	}
	for _, held := range permissions {
		if held.Permission != PermissionNone {
			rooms = append(rooms, userRoom(held.UserID))
		}
	}
	return rooms, nil
}

// machineRoomsUnknown is where a machine event goes when the machine row cannot be read:
// **nowhere**.
//
// Every layer of the lattice is a property of that row -- owner, workspace, and the shares that
// hang off the machine id. Without it there is no entitled audience to derive, so there is no
// address that is not a guess. `share:<machineId>` is the tempting one and it is wrong: a socket
// can still be holding that room from a grant that no longer exists, so addressing it delivers
// precisely to the people whose entitlement can no longer be confirmed.
//
// The cost of failing closed is a client that keeps showing a machine online until its next REST
// snapshot. That is the direction to lose in.
func machineRoomsUnknown(_ string) []string { return nil }

// userPresenceRooms is where one user's own online/offline transition is addressed: themselves,
// plus the workspaces they belong to.
//
// Not the sharees of their machines. A `Share` grants sight of *a machine*, and the relay already
// reports a machine's liveness through `registry.machine.online`/`.offline`; it does not follow
// that the grantee should also be told when the grantor opens a laptop.
func userPresenceRooms(userID string, workspaceIDs []string) []string {
	rooms := make([]string, 0, len(workspaceIDs)+1)
	rooms = append(rooms, userRoom(userID))
	for _, workspaceID := range workspaceIDs {
		rooms = append(rooms, workspaceRoom(workspaceID))
	}
	return rooms
}
