// Package rolelattice is the role lattice, and the only implementation of it.
//
// `packages/relay/src/effective-role.ts`, layer for layer and short-circuit for short-circuit.
// Two services resolve roles -- `cadre-api`'s org surface (internal/org) and the relay
// (internal/relay) -- and each of them used to carry its own transcription of this algorithm,
// deliberately, because the objection to sharing was real: the two become two binaries (spec §3)
// and they resolve against different stores, one of them a connection-plane interface holding
// uplinks, fences and rooms. Issue #164 is the cost of that: a rule implemented twice, where
// weakening either copy left every test green.
//
// # What this package does and does not couple
//
// Nothing here names a store, a connection, a transaction or a row. The only thing either service
// hands over is a Reader -- five reads it already performs, restated as plain strings -- and the
// only thing it gets back is a role string. So the store objection does not reach this package:
// internal/org depends on it, internal/relay depends on it, and neither depends on the other. The
// reads themselves stay where they were, one set per service, with their own SQL, their own
// not-found sentinel and (on `cadre-api`'s write path) their own `FOR UPDATE`.
//
// # Why the shared part is the resolver and not a `Decide(facts) Role`
//
// A pure decision over already-resolved facts was the obvious shape and it does not fit, for a
// reason the algorithm makes unavoidable: **which rows get read is itself part of the lattice.**
// The workspace layer is asked about a workspace that the machine and project layers derive, so
// "the facts" cannot be gathered before the decision runs without reading `WorkspaceMember` for
// every candidate workspace instead of the one the lattice actually selects. Eager reads would
// also take row locks no request takes today -- internal/org's Session reads
// `WorkspaceMember` and `WorkspaceProjectMember` `FOR UPDATE` -- and would surface read failures
// on paths that currently never touch those tables. And a lazy caller-driven form would leave the
// short-circuits on both sides, which is precisely where corners 1 and 3 below live.
//
// Sharing the resolver instead shares the ordering, the short-circuits and the arithmetic
// together. What is left duplicated is the reads, which is what the differential test in
// internal/relay/role_agreement_test.go exists to watch.
//
// # The four corners a fresh implementation would get wrong
//
// Each is pinned by a test in internal/org/lattice_test.go and in internal/relay/role_test.go:
//
//  1. **The machine layer unions two sources and is terminal.** It was once true that "a share
//     shadows the machine owner" -- the share lookup ran first and returned unconditionally, which
//     made a share a ceiling as well as a floor. That is gone. A machine's permissions are now the
//     union of the per-machine role grid and the explicit share, ownership is checked before
//     either, and a `denied` share is the only thing that still short-circuits. The layer returns
//     whatever it computed, `None` included, instead of falling through to the workspace layer --
//     which would return the raw role and undo every demotion the grid had just applied.
//  2. **A share's role maps through a three-value table**: `collaborator` -> `member`, `denied` ->
//     `None`, and *everything else* -> `viewer`, including a string the vocabulary does not
//     contain. `Share.role` is free `text` with no CHECK, so that is reachable rather than
//     theoretical.
//  3. **A live machine belongs to its current workspace.** An explicit workspace must match.
//     Persisted archives use their historical workspace through ResolveArchive.
//  4. **A missing live machine grants nothing.** An unknown project can fall through to an
//     explicit workspace. An archive whose machine is gone can still use its stored workspace.
//  5. **The sharing switch gates the machine layer, and it is not one of its terms.** A machine
//     that is not shared resolves to None for everybody but its owner, before the share, the grid
//     and the membership are read at all. It is a boolean on the machine row rather than a
//     permission value precisely so that nothing can union it upwards. See the machine layer.
//
// # Layer 1, the session layer, does not exist
//
// The TypeScript resolver's comment says so: session-layer grants live on the daemon, and the
// relay consults layers 2-4 only. internal/relay's RoleScope carries a SessionID because its
// callers have one; it is not a field here, because adding one would advertise a layer this
// resolver does not have.
//
// # Errors deny, and they are returned
//
// A read failure is an error rather than None, and every caller turns it into a 500 or an
// `{"ok":false}`. "Could not tell" is not "denied": a route that silently mapped a dead
// connection onto a 401 would log the fleet out during a Postgres blip, and a route that mapped
// it onto a grant would be worse. The error still travels so the caller can log the difference,
// which the wire cannot express.
package rolelattice

import "context"

// The role vocabulary, as strings.
//
// Not a defined type, and that is the decoupling: internal/org's Role is a *column* vocabulary
// read straight off a row and internal/relay's is the room lattice's *decision* vocabulary, both
// spelled with these four strings. A shared defined type would make this package part of both
// services' public surfaces; a string keeps it an implementation detail that each side converts
// at its own boundary. Only the values this resolver actually produces or compares are named --
// `admin` is a role it returns verbatim from a row and never writes, so it is not a constant here.
const (
	// None is "no layer granted": the `null` of `effective-role.ts`, spelled as a zero value.
	None = ""
	// Owner is what the machine layer grants its owner. Never read from a row here.
	Owner = "owner"
	// Admin is read from a row and returned verbatim, never written. It was deliberately not a
	// constant while nothing compared against it; the role grid ranks roles, and a rank needs to
	// name every rung it orders.
	Admin = "admin"
	// Member and Viewer are the two values a share collapses to. See ShareToRole.
	Member = "member"
	Viewer = "viewer"
	// Collaborator is the one `Share.role` value that is not a viewer.
	Collaborator = "collaborator"
	// Denied is a `Share.role` that means "no access to this machine, whatever any other layer
	// says". It is **stored only**: it never reaches a daemon, because a denial is expressed on the
	// wire by the user's *absence* from the derived share set rather than by a role nothing can
	// enforce. `ShareRole` in the schema is still exactly `collaborator | observer`.
	Denied = "denied"
)

// The permission vocabulary of the per-machine role grid: what a machine's owner assigns to each
// workspace role. Free text in the column, so every read of it is total and unknown reads as
// PermissionNone -- the restrictive direction, matching ShareToRole's posture.
const (
	PermissionNone  = "none"
	PermissionRead  = "read"
	PermissionWrite = "write"
)

// DefaultGrid is what a machine whose owner has never set a grid resolves against.
//
// It lives here, once, and is deliberately not repeated in the migration: a default duplicated
// between a schema and a resolver is a default that will disagree with itself. `member` is `read`
// rather than `write`, which is the one place this differs from the behaviour `toDaemonShareRole`
// hardcoded, and the reason the grid exists at all -- a plain workspace member used to hold write
// access on every machine in the workspace, granted by whoever administers the workspace rather
// than by whoever owns the host.
var DefaultGrid = map[string]string{
	Owner:  PermissionWrite,
	Admin:  PermissionWrite,
	Member: PermissionRead,
	Viewer: PermissionRead,
}

// GridPermission reads one role's permission out of a machine's stored grid.
//
// # An absent row is the default; a *present* unreadable one is `none`
//
// The two are different states and must not share an arm. Absence is the ordinary case -- most
// machines have no grid at all -- and means DefaultGrid. A row that exists and holds something
// outside the vocabulary is corruption, and falling back to the default for it would make a
// mangled `admin` row grant `write`: a fail-open on exactly the value an owner set out to
// restrict. The CHECK constraint on `MachineRolePolicy` makes that unreachable through this
// database, which is a reason to expect it never happens and not a reason for the resolver to
// behave badly if it does -- a replica restored from elsewhere carries no constraint with it.
//
// A workspace role outside the four is `none` for the same reason: it must not inherit a
// neighbour's permission.
func GridPermission(grid map[string]string, workspaceRole string) string {
	if permission, present := grid[workspaceRole]; present {
		switch permission {
		case PermissionNone, PermissionRead, PermissionWrite:
			return permission
		default:
			return PermissionNone
		}
	}
	if permission, ok := DefaultGrid[workspaceRole]; ok {
		return permission
	}
	return PermissionNone
}

// EffectiveGridPermission returns the grid permission for a workspace role with the
// public-workspace composition guard applied (#999 §1): in a public workspace, a viewer's
// grid-derived permission is capped at PermissionRead so joining a public workspace (which
// always lands at viewer) can never produce a write / collaborator grant on any daemon,
// even when a machine owner configured `viewer: write` in their role grid.
//
// An explicit per-user Share row or an explicit admin promotion out of `viewer` is unaffected.
func EffectiveGridPermission(grid map[string]string, workspaceRole string, workspacePublic bool) string {
	permission := GridPermission(grid, workspaceRole)
	if workspacePublic && workspaceRole == Viewer && permission == PermissionWrite {
		return PermissionRead
	}
	return permission
}

// GridRole applies a grid permission to the role a user actually holds in the workspace.
//
// # Why `write` returns the role verbatim instead of a fixed one
//
// Because a machine-scoped question is asked by callers that go on to test `CanManage`, and
// collapsing every writer onto `member` would quietly strip a workspace admin of management on
// machine scopes. Returning the row's own role keeps the four-tier vocabulary intact, so this
// function changes exactly one thing at the default grid -- `member` becomes a `viewer` -- and
// leaves owner, admin and viewer resolving as they always did.
//
// The two adjustments it does make are the ones the permission is *for*: `write` lifts a `viewer`
// to `member`, because a grid that grants write to viewers means it, and `read` demotes anything
// above `viewer` down to it. An unrecognised role travels verbatim in both directions, which is
// what it did before this function existed: `CanRead` accepts it and `CanWrite` does not.
func GridRole(permission, workspaceRole string) string {
	switch permission {
	case PermissionWrite:
		if workspaceRole == Viewer {
			return Member
		}
		return workspaceRole
	case PermissionRead:
		switch workspaceRole {
		case Owner, Admin, Member:
			return Viewer
		}
		return workspaceRole
	default:
		return None
	}
}

// rank orders the role vocabulary so two layers can be unioned.
//
// An unrecognised role ranks with `viewer` rather than with `none`, because that is how the rest of
// the system already treats it: `CanRead` says yes to any non-empty string and `CanWrite` says no.
// Ranking it at zero would turn a corrupt row into a revocation, which is a decision this function
// has no business making.
func rank(role string) int {
	switch role {
	case None:
		return 0
	case Viewer:
		return 1
	case Member:
		return 2
	case Admin:
		return 3
	case Owner:
		return 4
	default:
		return 1
	}
}

// MaxRole is the union of two layers: the more permissive of the two, ties going to the first.
func MaxRole(a, b string) string {
	if rank(a) >= rank(b) {
		return a
	}
	return b
}

// Scope is what a role question is asked about. Every field is optional and the resolver widens
// it as it goes -- a machine names a workspace, a project names a workspace -- which is what makes
// "most-specific-wins" a single pass rather than four queries and a comparison.
type Scope struct {
	WorkspaceID string
	ProjectID   string
	MachineID   string
}

// Reader is the read surface Resolve needs, and nothing more.
//
// Deliberately narrow: a resolver that could reach a whole store would eventually grow a rule that
// read something else, and the set of rows an authorization decision depends on would stop being
// enumerable from a type.
//
// # `found bool` rather than a sentinel error
//
// Each service has its own `ErrNotFound`, and neither can be named here without importing the
// other's package. So "there is no such row" travels as a boolean and each adapter maps its own
// sentinel onto it. The contract every implementation owes: **`found` is true only when `err` is
// nil**, and an absent row is `(zero, false, nil)` rather than an error. An adapter that returned
// an error for an absent row would turn corner 4 into a 500; one that returned `(zero, true, nil)`
// for a failed read would fail open, which is why the boolean is the narrow half and the error is
// checked first.
type Reader interface {
	// Share reads an explicit machine share, verbatim: the column is free text, and ShareToRole
	// is where the mapping lives. Normalising in a Reader would put the rule in two places.
	Share(ctx context.Context, machineID, userID string) (role string, found bool, err error)
	// Machine reads the three facts the machine layer needs. An empty workspaceID is "this machine
	// belongs to no workspace", which must not be confused with membership of a workspace named
	// "" -- so an implementation over a nullable column reports NULL as "".
	//
	// `shared` is the sharing switch, and it is read here rather than by a separate method because
	// it qualifies this same row and must not be readable without it: a caller that could ask for
	// the owner and forget the switch is a caller that resolves against a machine's grid while the
	// machine is not on offer. See the note on Resolve's machine layer for what it gates.
	// `workspacePublic` is whether the machine's workspace currently has `visibility = 'public'`
	// (#999 §1). Used by the composition guard (`EffectiveGridPermission`) so a viewer in a public
	// workspace can never derive write access through a machine role grid.
	Machine(ctx context.Context, machineID string) (ownerUserID, workspaceID string, shared bool, workspacePublic bool, found bool, err error)
	// MachineRoleGrid reads one machine's stored role grid, keyed by workspace role. A machine
	// whose owner has never set one is an **empty map and a nil error**, not a failure: an absent
	// row means DefaultGrid, and GridPermission is what applies that.
	//
	// This is the read that widens the interface past the five it was designed around, and the
	// doc above says why that was resisted. It is admitted because the alternative is worse than
	// the precedent it breaks: without it the grid governs what a daemon enforces but not who the
	// relay lets into a room, so an owner who set `member: none` would still find members joining.
	// A rule that applies in one of the two places it is checked is a hole, not a simplification.
	// The surface is still enumerable from this type, which is the property that mattered.
	MachineRoleGrid(ctx context.Context, machineID string) (map[string]string, error)
	// ProjectMember reads a user's role in a project, verbatim, `owner` included: rows predating
	// the mint-time bound exist and the resolver must report what is there.
	ProjectMember(ctx context.Context, projectID, userID string) (role string, found bool, err error)
	// ProjectWorkspace reads which workspace a project belongs to.
	ProjectWorkspace(ctx context.Context, projectID string) (workspaceID string, found bool, err error)
	// WorkspaceMember reads a user's role in a workspace, verbatim.
	WorkspaceMember(ctx context.Context, workspaceID, userID string) (role string, found bool, err error)
}

// Resolve resolves a user's role over a scope. Most-specific-wins; None when no layer grants.
func Resolve(ctx context.Context, reader Reader, userID string, scope Scope) (string, error) {
	return resolve(ctx, reader, userID, scope, false)
}

// ResolveArchive resolves access to a persisted archive. The workspace and machine must come
// from the stored archive and its producing session. A machine move leaves the archive in the
// original workspace, where the machine's sharing switch, share and grid still govern access.
// Any operation on a live machine requires its own Resolve call.
func ResolveArchive(ctx context.Context, reader Reader, userID, workspaceID, machineID string) (string, error) {
	return resolve(ctx, reader, userID, Scope{WorkspaceID: workspaceID, MachineID: machineID}, true)
}

func resolve(ctx context.Context, reader Reader, userID string, scope Scope, archive bool) (string, error) {
	if scope.MachineID != "" {
		ownerUserID, machineWorkspaceID, shared, workspacePublic, found, err := reader.Machine(ctx, scope.MachineID)
		if err != nil {
			return None, err
		}
		if found {
			if !archive && scope.WorkspaceID != "" && scope.WorkspaceID != machineWorkspaceID {
				return None, nil
			}
			// Ownership is checked **first**, and the order is load-bearing. A `denied` share on
			// the machine's own owner is data corruption -- no route can write one -- but it is
			// reachable, and resolving it before ownership would lock an owner out of their own
			// host with no way back. The daemon guards the same way round (`machine_role_for`).
			if ownerUserID == userID {
				return Owner, nil
			}

			// **The sharing switch, and it is a precondition rather than a term.**
			//
			// Second, so it precedes everything this layer would otherwise union: while a machine
			// is not shared, the grid, the explicit share and the workspace membership are all
			// irrelevant to everybody but the owner, and reading any of them would be asking who
			// may use a machine that is not on offer. That is why the whole thing is one boolean on
			// the machine row instead of a fifth value in the permission vocabulary -- a value
			// would sit inside MaxRole, where it could be *raised* by a grant, and this cannot be.
			//
			// After ownership rather than before it, for the reason ownership is first at all: an
			// owner must never be locked out of their own host, and an owner whose machine is not
			// shared is the ordinary case rather than an edge one -- it is the state every machine
			// starts in (`00011_machine_sharing.sql`).
			//
			// Returning here is also what gates every caller at once. `EffectiveRole` is what
			// `GET /machines/access`, `/sessions`, `/keys`, `session.join` and the room
			// decomposition all ask, so there is one edit rather than six -- and
			// `internal/relay/registry_rooms_test.go` asserts the rooms equal
			// `CanRead(EffectiveRole(...))` by *calling* it, which is what keeps them in step.
			if !shared {
				return None, nil
			}

			share, shareFound, err := reader.Share(ctx, scope.MachineID, userID)
			if err != nil {
				return None, err
			}
			if shareFound && share == Denied {
				// A deny floors, and it is the one thing that still short-circuits: it must beat
				// the grid, or naming a person would be unable to overrule their role.
				return None, nil
			}

			granted := None
			if shareFound {
				granted = ShareToRole(share)
			}
			workspaceID := machineWorkspaceID
			if archive && scope.WorkspaceID != "" {
				workspaceID = scope.WorkspaceID
			}
			if workspaceID != "" {
				workspaceRole, memberFound, err := reader.WorkspaceMember(ctx, workspaceID, userID)
				if err != nil {
					return None, err
				}
				if memberFound {
					grid, err := reader.MachineRoleGrid(ctx, scope.MachineID)
					if err != nil {
						return None, err
					}
					granted = MaxRole(granted,
						GridRole(EffectiveGridPermission(grid, workspaceRole, workspacePublic), workspaceRole))
				}
			}
			// **Terminal**, where this layer used to fall through, and that is corner 1's
			// replacement. A share is no longer a ceiling -- the two layers union -- so the
			// workspace layer must not also answer for a machine scope: it would return the raw
			// role and undo every `none` and every demotion the grid just applied. Safe because
			// the machine layer has already consulted the workspace layer through the grid, and
			// because no caller names a machine and a project together (checked: every
			// `RoleScope{MachineID: ...}` in this tree sets that field alone).
			return granted, nil
		}
		if !archive {
			return None, nil
		}
	}

	if scope.ProjectID != "" {
		role, found, err := reader.ProjectMember(ctx, scope.ProjectID, userID)
		if err != nil {
			return None, err
		}
		if found {
			return role, nil
		}
		if scope.WorkspaceID == "" {
			workspaceID, found, err := reader.ProjectWorkspace(ctx, scope.ProjectID)
			if err != nil {
				return None, err
			}
			if found {
				scope.WorkspaceID = workspaceID
			}
		}
	}

	if scope.WorkspaceID != "" {
		role, found, err := reader.WorkspaceMember(ctx, scope.WorkspaceID, userID)
		if err != nil {
			return None, err
		}
		if found {
			return role, nil
		}
	}
	return None, nil
}

// ShareToRole is `shareToWorkspaceRole`: corner 2, total over every string.
//
// The default is the *restrictive* value, which is the safe direction -- an unrecognised stored
// role grants the lesser of the two rather than escalating to write or revoking access. The
// inverse mapping (`org.ToDaemonShareRole`) follows the same fail-closed rule (#139): only
// explicit write roles become `collaborator`, and anything else becomes `observer`.
func ShareToRole(share string) string {
	switch share {
	case Collaborator:
		return Member
	case Denied:
		// A deny grants nothing. Resolve short-circuits before reaching here, so this arm exists
		// for every *other* caller: without it a denial would fall into the `viewer` default and
		// read as read-access, which is the exact inversion the restrictive default is meant to
		// prevent.
		return None
	default:
		return Viewer
	}
}
