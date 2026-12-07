package relay

import "github.com/AlayaGear/gear-cadre/services/api/internal/rolelattice"

// Permission is the **policy** vocabulary: what a machine's owner assigns, in either section of
// machine settings -> Permissions.
//
// # Why this is not ShareRole
//
// ShareRole is the **derived** vocabulary -- what a daemon is told and enforces -- and it has no
// way to spell "no access", because absence from the derived share set is what says it. Widening
// it so that it could would put a value in `MachineShareInfo` and in the `share` frame that no
// daemon can act on, and `packages/protocol/src/relay.test.ts` holds it closed against exactly
// these three strings.
//
// So the two vocabularies meet in one place, here, and the mapping is total in both directions:
//
//	policy    stored `Share.role`    derived (what a daemon sees)
//	write     collaborator          collaborator
//	read      observer              observer
//	none      denied                -- the user is omitted from the set --
//
// The values are `rolelattice`'s, taken rather than re-spelled: the resolver reads the same grid
// this writes, and two transcriptions of one vocabulary is how #164 happened.
type Permission string

const (
	PermissionNone  Permission = Permission(rolelattice.PermissionNone)
	PermissionRead  Permission = Permission(rolelattice.PermissionRead)
	PermissionWrite Permission = Permission(rolelattice.PermissionWrite)
)

// GridRoles is the grid's key space, in the order it is written and served.
//
// Fixed and complete, which is what lets the write be one statement with no DELETE: every row the
// table may hold for a machine is in this list, the request schema requires all four, and the CHECK
// constraint refuses a fifth. Iterating a map instead would order the parameters differently on
// every call for no reason and make the statement unreadable in a log.
var GridRoles = []Role{RoleOwner, RoleAdmin, RoleMember, RoleViewer}

// ParsePermission admits exactly the three policy values. This is the mint-time bound for both
// write routes, the way ParseShareRole was for the share route it replaces.
func ParsePermission(value string) (Permission, bool) {
	switch Permission(value) {
	case PermissionNone:
		return PermissionNone, true
	case PermissionRead:
		return PermissionRead, true
	case PermissionWrite:
		return PermissionWrite, true
	default:
		return "", false
	}
}

// StoredShare is the `public."Share".role` value that expresses this permission.
//
// `none` becomes ShareDenied rather than "delete the row": the two are different states. A deleted
// row is *inherit* -- the grid answers -- and a `denied` row is an override that beats the grid.
// Conflating them would make it impossible to exclude one person from a role that grants access.
func (p Permission) StoredShare() ShareRole {
	switch p {
	case PermissionWrite:
		return ShareCollaborator
	case PermissionRead:
		return ShareObserver
	default:
		return ShareDenied
	}
}

// DerivedShareRole is what a daemon should be told, and whether it should be told anything.
//
// `ok == false` for `none`: the user is left **out** of the derived set. Returning a role here for
// a denial and filtering later would put the filter somewhere a future caller can forget it.
func (p Permission) DerivedShareRole() (ShareRole, bool) {
	switch p {
	case PermissionWrite:
		return ShareCollaborator, true
	case PermissionRead:
		return ShareObserver, true
	default:
		return "", false
	}
}

// PermissionOfShare reads a stored `Share.role` as a permission, and is **total over every
// string**.
//
// # The default is `read`, and it must stay that way
//
// The column is free `text` with no CHECK, so an unrecognised value is reachable rather than
// theoretical. It reads as `read` because that is what `rolelattice.ShareToRole` has always done
// with one -- "an unrecognised stored role grants the *lesser* of the two rather than revoking
// access", so that a role string somebody renames does not silently lock people out.
//
// **This function and ShareToRole must agree**, arm for arm, and an earlier version of it did not:
// it defaulted an unknown value to `none`, so a corrupt row made `Resolve` grant `viewer` (the
// caller may join the room) while `computeMachineShares` dropped them from the daemon's roster (the
// daemon will not let them do anything). Two resolvers disagreeing about one row is the failure
// `role_agreement_test.go` exists to catch and the reason the lattice is shared at all.
//
// The one value that means "no access" is the `denied` sentinel, which is written by exactly one
// route and is not something a rename can produce.
func PermissionOfShare(role ShareRole) Permission {
	switch role {
	case ShareCollaborator:
		return PermissionWrite
	case ShareDenied:
		return PermissionNone
	default:
		// `observer`, and anything the vocabulary does not contain.
		return PermissionRead
	}
}

// MaxPermission is the union of the two sections: the more permissive of the two.
//
// Deny is **not** expressed here. A denial short-circuits before any union happens, because a
// maximum can only ever raise and the whole point of naming a person is to be able to overrule the
// role they hold.
func MaxPermission(a, b Permission) Permission {
	if permissionRank(a) >= permissionRank(b) {
		return a
	}
	return b
}

func permissionRank(p Permission) int {
	switch p {
	case PermissionWrite:
		return 2
	case PermissionRead:
		return 1
	default:
		return 0
	}
}

// GridPermissionFor reads one workspace role's permission out of a machine's stored grid, falling
// back to `rolelattice.DefaultGrid`. The default lives there and only there.
func GridPermissionFor(grid map[string]string, workspaceRole Role) Permission {
	return Permission(rolelattice.GridPermission(grid, string(workspaceRole)))
}

// EffectiveGridPermissionFor applies the public-workspace composition guard (#999 §1) on top of
// GridPermissionFor so a viewer in a public workspace never derives PermissionWrite from a grid.
func EffectiveGridPermissionFor(grid map[string]string, workspaceRole Role, workspacePublic bool) Permission {
	return Permission(rolelattice.EffectiveGridPermission(grid, string(workspaceRole), workspacePublic))
}
