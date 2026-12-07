package relay

import (
	"context"
	"errors"

	"github.com/AlayaGear/gear-cadre/services/api/internal/rolelattice"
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
// # This is a port, not a re-derivation -- and it is no longer a second copy of one
//
// The rule is `packages/relay/src/effective-role.ts`, layer for layer and short-circuit for
// short-circuit, and it lives once in internal/rolelattice: the four corners a fresh
// implementation would get wrong, the layer order, and the fact that errors deny *as errors* are
// all documented there. `cadre-api`'s org surface resolves the same questions about the same users
// and used to carry its own transcription of it; issue #164 is what that cost, and the shared
// resolver is the answer. The dependency runs from each service to the algorithm and never between
// the two services, so the reason the duplication existed -- `relay.Store` is a connection-plane
// interface holding uplinks, fences and rooms, and `cadre-api` has none of it -- is untouched.
//
// What stays here is this relay's half: the Store, its reads, and its ErrNotFound. That half is
// still duplicated on purpose, and role_agreement_test.go is what watches it.
//
// # Layer 1, the session layer, does not exist
//
// The TypeScript resolver's comment says so: session-layer grants live on the daemon, and the
// relay consults layers 2-4 only. `RoleScope.SessionID` is carried because the caller has it
// and a future session-layer grant would be asked for here, not because anything reads it --
// which is why it is not passed to the resolver below.
//
// # The project layer is skipped entirely when no project is named
//
// Nothing in the room path sets ProjectID, so layer 3 is unreachable from `room` on both relays.
// That is a property of this relay's callers rather than of the lattice, which is why it is
// recorded here and not in internal/rolelattice.
func EffectiveRole(ctx context.Context, store Store, userID string, scope RoleScope) (Role, error) {
	role, err := rolelattice.Resolve(ctx, latticeReader{store: store}, userID, rolelattice.Scope{
		WorkspaceID: scope.WorkspaceID,
		ProjectID:   scope.ProjectID,
		MachineID:   scope.MachineID,
	})
	return Role(role), err
}

// cachedLatticeReader memoizes machine rows (pre-seeded by the caller) and per-workspace membership
// lookups for a single point-in-time HTTP read snapshot (GET /machines/access), eliminating N+1
// FindMachine and FindWorkspaceMember queries while delegating every decision to rolelattice.Resolve.
type cachedLatticeReader struct {
	latticeReader
	machines  map[string]Machine
	wsMembers map[string]wsMemberCacheEntry
}

type wsMemberCacheEntry struct {
	role  string
	found bool
}

func newCachedLatticeReader(store Store, machines []Machine) *cachedLatticeReader {
	byID := make(map[string]Machine, len(machines))
	for _, m := range machines {
		byID[m.ID] = m
	}
	return &cachedLatticeReader{
		latticeReader: latticeReader{store: store},
		machines:      byID,
		wsMembers:     make(map[string]wsMemberCacheEntry),
	}
}

func (c *cachedLatticeReader) Machine(ctx context.Context, machineID string) (string, string, bool, bool, bool, error) {
	if m, ok := c.machines[machineID]; ok {
		return m.OwnerUserID, m.WorkspaceID, m.Shared, m.WorkspacePublic, true, nil
	}
	return c.latticeReader.Machine(ctx, machineID)
}

func (c *cachedLatticeReader) WorkspaceMember(ctx context.Context, workspaceID, userID string) (string, bool, error) {
	key := workspaceID + "\x00" + userID
	if cached, ok := c.wsMembers[key]; ok {
		return cached.role, cached.found, nil
	}
	role, found, err := c.latticeReader.WorkspaceMember(ctx, workspaceID, userID)
	if err != nil {
		return "", false, err
	}
	c.wsMembers[key] = wsMemberCacheEntry{role: role, found: found}
	return role, found, nil
}

// latticeReader adapts a Store to the resolver's five reads.
//
// Every method is the same three-way answer: a row, an absent row, or a failure. ErrNotFound
// becomes `found == false` with a nil error -- "a missing machine narrows nothing and grants
// nothing", as the TypeScript's `machine?.ownerUserId` reads through a null -- and every other
// error travels unwrapped so the caller can log the difference between "denied" and "could not
// tell", which the wire cannot express. Nothing here decides anything.
type latticeReader struct{ store Store }

func (l latticeReader) Share(ctx context.Context, machineID, userID string) (string, bool, error) {
	share, err := l.store.FindShare(ctx, machineID, userID)
	if errors.Is(err, ErrNotFound) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return string(share), true, nil
}

func (l latticeReader) Machine(ctx context.Context, machineID string) (string, string, bool, bool, bool, error) {
	machine, err := l.store.FindMachine(ctx, machineID)
	if errors.Is(err, ErrNotFound) {
		return "", "", false, false, false, nil
	}
	if err != nil {
		return "", "", false, false, false, err
	}
	// Machine.WorkspaceID is already "" for a machine in no workspace: PostgresStore scans the
	// nullable column through a sql.NullString so a NULL never becomes a workspace id.
	return machine.OwnerUserID, machine.WorkspaceID, machine.Shared, machine.WorkspacePublic, true, nil
}

// MachineRoleGrid has no ErrNotFound arm, and that is not an omission: "this machine has no stored
// grid" is an empty map, which GridPermission reads as the default for every role. A grid is a set
// of rows rather than one row, so its absence is emptiness rather than a missing presence.
func (l latticeReader) MachineRoleGrid(ctx context.Context, machineID string) (map[string]string, error) {
	return l.store.MachineRoleGrid(ctx, machineID)
}

func (l latticeReader) ProjectMember(ctx context.Context, projectID, userID string) (string, bool, error) {
	role, err := l.store.FindProjectMember(ctx, projectID, userID)
	if errors.Is(err, ErrNotFound) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return string(role), true, nil
}

func (l latticeReader) ProjectWorkspace(ctx context.Context, projectID string) (string, bool, error) {
	workspaceID, err := l.store.FindProjectWorkspace(ctx, projectID)
	if errors.Is(err, ErrNotFound) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return workspaceID, true, nil
}

func (l latticeReader) WorkspaceMember(ctx context.Context, workspaceID, userID string) (string, bool, error) {
	role, err := l.store.FindWorkspaceMember(ctx, workspaceID, userID)
	if errors.Is(err, ErrNotFound) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return string(role), true, nil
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
