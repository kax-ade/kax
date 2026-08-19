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
//  1. **A share shadows the machine owner.** The share lookup runs first and returns
//     unconditionally, so an owner who also holds an `observer` share on their own machine
//     resolves to `viewer`. That looks like a bug and is the shipped behaviour; changing it would
//     grant *more* than the TypeScript relay in the one case the two would be compared.
//     `POST /machines/:id/shares` refuses to create that row and nothing else does, so rows
//     already in the table reach here.
//  2. **A share's role maps through a two-value table**: `collaborator` -> `member`, and
//     *everything else* -> `viewer`, including a string the vocabulary does not contain.
//     `Share.role` is free `text` with no CHECK, so that is reachable rather than theoretical.
//  3. **The machine layer widens the scope only when no workspace was named.** An explicit
//     workspace in the scope wins over the machine's own, so a caller asking "may this user see
//     this machine *as part of that workspace*" gets that question answered.
//  4. **A missing row narrows nothing.** An unknown machine, project or workspace falls through
//     to the remaining layers exactly as `machine?.ownerUserId` reads through a null, and ends at
//     None.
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
	// Member and Viewer are the two values a share collapses to. See ShareToRole.
	Member = "member"
	Viewer = "viewer"
	// Collaborator is the one `Share.role` value that is not a viewer.
	Collaborator = "collaborator"
)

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
	// Machine reads the two facts the machine layer needs. An empty workspaceID is "this machine
	// belongs to no workspace", which must not be confused with membership of a workspace named
	// "" -- so an implementation over a nullable column reports NULL as "".
	Machine(ctx context.Context, machineID string) (ownerUserID, workspaceID string, found bool, err error)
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
	if scope.MachineID != "" {
		share, found, err := reader.Share(ctx, scope.MachineID, userID)
		if err != nil {
			return None, err
		}
		if found {
			// Returns unconditionally -- corner 1. The owner check below never runs for a user
			// who holds an explicit share, which is what makes a share a ceiling as well as a
			// floor.
			return ShareToRole(share), nil
		}

		ownerUserID, machineWorkspaceID, found, err := reader.Machine(ctx, scope.MachineID)
		if err != nil {
			return None, err
		}
		if found {
			if ownerUserID == userID {
				return Owner, nil
			}
			// Corner 3: only when the caller named no workspace of their own.
			if machineWorkspaceID != "" && scope.WorkspaceID == "" {
				scope.WorkspaceID = machineWorkspaceID
			}
		}
		// Corner 4 otherwise: fall through with the scope unchanged.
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
// role grants the lesser of the two rather than revoking access. Note the asymmetry with the
// inverse mapping (org.ToDaemonShareRole), whose default is `collaborator`; both defaults are the
// TypeScript's, and swapping either changes what a daemon is told a user may do.
func ShareToRole(share string) string {
	if share == Collaborator {
		return Member
	}
	return Viewer
}
