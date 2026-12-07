package relay

import (
	"context"
	"errors"
	"net/http"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/jsonx"
)

// The owner-facing permissions surface: the role grid, the people list, and the two writes.
//
// All three are **machine-owner-only**, through the same `ownerOnly` predicate `/owner`, `/fence`
// and `GET /shares` use, and refuse everything else with the byte-identical 401 `conceal` writes.
// A workspace admin is not sufficient, for the reason the share write it replaces gave: a
// permission on this plane is what lets somebody run commands on a host.
//
// # Why the read returns the answer and not just the inputs
//
// `effective` is authorization. The ladder that resolves it -- deny beats everything, then the
// union of the grid and the grant -- is implemented in `rolelattice` and walked by
// `computeMachineShares`, and a pane that recomputed it from `roles` and `grant` would be a second
// implementation, disagreeing the moment either changed. So the relay resolves and the client
// renders.
//
// # Why the pane lists people the derived share set drops
//
// `computeMachineShares` skips a user with no live device, because `MachineShareInfo.publicKey` is
// `z.string().min(1)` and a daemon told about somebody it cannot box a key for has been told
// nothing it can act on. That is right for a daemon roster and wrong for a settings pane: an owner
// must be able to set a permission for a colleague who has not signed in on a device yet, and the
// grant simply starts having an effect when they do. So this route reads display names directly
// rather than through `lookupShareUser`.

// ---- GET /machines/{id}/permissions ----

type machinePermissionUser struct {
	UserID      string `json:"userId"`
	DisplayName string `json:"displayName"`
	// Pointers because `null` is a distinct, meaningful state in both cases and `omitempty` would
	// erase it: a null `workspaceRole` is "holds a grant but is not a member of this machine's
	// workspace", and a null `grant` is "inherit". A missing member would read as neither.
	WorkspaceRole *string `json:"workspaceRole"`
	Grant         *string `json:"grant"`
	Effective     string  `json:"effective"`
	// UPK is the user's account root public key (`User.recoveryPublicKey`), when provisioned, so
	// the machine owner can include them in a signed share manifest for a private workspace (#981).
	UPK string `json:"upk,omitempty"`
}

type machinePermissionsResponse struct {
	MachineID   string  `json:"machineId"`
	WorkspaceID *string `json:"workspaceId"`
	// Shared is the sharing switch. **Not** a pointer, unlike its twin on MachineAccess: this route
	// is owner-only, so the answer always exists and there is no "not yours" to express.
	//
	// It travels with the grid rather than on a route of its own because the settings page renders
	// the two together and the relationship between them is the thing a reader needs to see -- the
	// grid below the switch is inert while the switch is off. A second fetch for one boolean would
	// also open a window where the page shows a grid and does not yet know whether it applies.
	Shared        bool                    `json:"shared"`
	Roles         map[string]string       `json:"roles"`
	Users         []machinePermissionUser `json:"users"`
	TrustMode     string                  `json:"trustMode,omitempty"`
	ShareManifest *SignedShareManifest    `json:"shareManifest,omitempty"`
}

func (m *MachineRoutes) readPermissions(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	machine, ok := m.ownerOnly(w, r, principal)
	if !ok {
		return
	}
	grid, err := m.deps.Store.MachineRoleGrid(ctx, machine.ID)
	if err != nil {
		m.storeFailure(w, err, "a machine's role grid")
		return
	}
	explicit, err := m.deps.Store.ListShares(ctx, machine.ID)
	if err != nil {
		m.storeFailure(w, err, "a machine's explicit grants")
		return
	}
	grants := make(map[string]ShareRole, len(explicit))
	for _, share := range explicit {
		grants[share.UserID] = share.Role
	}

	manifest, err := m.deps.Store.ReadShareManifest(ctx, machine.ID)
	if err != nil {
		m.storeFailure(w, err, "a machine's share manifest")
		return
	}

	response := machinePermissionsResponse{
		MachineID:     machine.ID,
		Shared:        machine.Shared,
		Roles:         make(map[string]string, len(GridRoles)),
		Users:         []machinePermissionUser{},
		ShareManifest: manifest,
	}
	if machine.WorkspaceID != "" {
		workspaceID := machine.WorkspaceID
		response.WorkspaceID = &workspaceID
		if machine.WorkspaceTrusted {
			response.TrustMode = "trusted"
		} else {
			response.TrustMode = "private"
		}
	}
	for _, role := range GridRoles {
		response.Roles[string(role)] = string(GridPermissionFor(grid, role))
	}

	// row resolves one person. `workspaceRole` is nil for somebody who holds a grant without being
	// a member -- including every row on a machine that belongs to no workspace.
	row := func(userID string, workspaceRole *Role) (machinePermissionUser, bool, error) {
		user, err := m.deps.Store.FindUser(ctx, userID)
		if errors.Is(err, ErrNotFound) {
			// A membership or a grant naming a user row that no longer exists. Skipped rather than
			// failed, matching the derivation's posture toward the same state.
			return machinePermissionUser{}, false, nil
		}
		if err != nil {
			return machinePermissionUser{}, false, err
		}
		fromRole := PermissionNone
		entry := machinePermissionUser{UserID: userID, DisplayName: user.DisplayName, UPK: user.RootPublicKey}
		if workspaceRole != nil {
			name := string(*workspaceRole)
			entry.WorkspaceRole = &name
			fromRole = GridPermissionFor(grid, *workspaceRole)
		}
		effective := fromRole
		if grant, held := grants[userID]; held {
			permission := PermissionOfShare(grant)
			if grant == ShareDenied {
				// A deny is not a zero to be maximised against; it wins outright.
				effective = PermissionNone
			} else {
				effective = MaxPermission(permission, fromRole)
			}
			value := string(permission)
			entry.Grant = &value
		}
		entry.Effective = string(effective)
		return entry, true, nil
	}

	seen := map[string]bool{}
	if machine.WorkspaceID != "" {
		members, err := m.deps.Store.ListWorkspaceMembers(ctx, machine.WorkspaceID)
		if err != nil {
			m.storeFailure(w, err, "a machine's workspace members")
			return
		}
		for _, member := range members {
			if member.UserID == machine.OwnerUserID {
				continue
			}
			seen[member.UserID] = true
			role := member.Role
			entry, ok, err := row(member.UserID, &role)
			if err != nil {
				m.storeFailure(w, err, "a workspace member's identity")
				return
			}
			if ok {
				response.Users = append(response.Users, entry)
			}
		}
	}
	for _, share := range explicit {
		if seen[share.UserID] || share.UserID == machine.OwnerUserID {
			continue
		}
		entry, ok, err := row(share.UserID, nil)
		if err != nil {
			m.storeFailure(w, err, "a grant holder's identity")
			return
		}
		if ok {
			response.Users = append(response.Users, entry)
		}
	}
	writeJSON(w, http.StatusOK, response)
}

// ---- PUT /machines/{id}/permissions/roles ----

// writeRoleGrid replaces a machine's whole role grid.
//
// The body is the grid itself, flat: `{"owner":…,"admin":…,"member":…,"viewer":…}`. All four are
// required, because a partial grid would need a merge rule to distinguish "leave this alone" from
// "put it back to the default", and the whole table is four rows.
//
// Note the order -- authorization first, body second -- which the route this replaces also held: a
// non-owner sending a malformed body gets the concealed 401, not a 400 that would confirm the
// machine exists.
func (m *MachineRoutes) writeRoleGrid(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	machine, ok := m.ownerOnly(w, r, principal)
	if !ok {
		return
	}
	raw, ok := readMachineBody(w, r)
	if !ok {
		return
	}
	members, err := jsonx.Object(raw)
	if err != nil {
		refuseBody(w)
		return
	}
	grid := make(map[Role]Permission, len(GridRoles))
	for _, role := range GridRoles {
		value, ok := jsonx.RequiredString(members, string(role), 1)
		if !ok {
			refuseBody(w)
			return
		}
		permission, ok := ParsePermission(value)
		if !ok {
			refuseBody(w)
			return
		}
		grid[role] = permission
	}

	before, err := computeMachineShares(ctx, m.deps.Store, machine.ID)
	if err != nil {
		m.storeFailure(w, err, "a machine's derived shares")
		return
	}
	if err := m.deps.Writes.ReplaceMachineRoleGrid(ctx, machine.ID, grid); err != nil {
		m.storeFailure(w, err, "writing a role grid")
		return
	}
	m.announceDerivedSet(ctx, machine, before)
	writeJSON(w, http.StatusOK, machineOK)
}

// ---- PUT /machines/{id}/permissions/users/{userId} ----

// writeUserPermission sets or clears one person's grant.
//
// # `inherit` deletes, and deleting nothing is not an error
//
// The route this replaces answered 401 for "no such share", to keep a caller from learning whether
// an id is a machine at all from the difference between two answers. That argument does not reach
// here: `ownerOnly` has already confirmed this caller owns this machine, so there is nothing left
// to conceal from them, and `inherit` is the *absence* of a row -- an operation whose end state is
// the same whether or not it had to do anything. Answering 401 would make a pane that sets three
// rows to `inherit` fail on the two that were already inherited.
//
// # The three refusals
//
// The target must exist and **must not be the machine's owner** -- the resolver consults ownership
// before the grant now, but a `denied` row on an owner is still a row nothing should be able to
// write. The third is the body. Unlike the route it replaces, a target with **no device** is
// accepted: the grant is stored and starts having an effect when they sign in, and until then the
// derivation drops them for want of a public key.
func (m *MachineRoutes) writeUserPermission(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	machine, ok := m.ownerOnly(w, r, principal)
	if !ok {
		return
	}
	raw, ok := readMachineBody(w, r)
	if !ok {
		return
	}
	members, err := jsonx.Object(raw)
	if err != nil {
		refuseBody(w)
		return
	}
	setting, ok := jsonx.RequiredString(members, "permission", 1)
	if !ok {
		refuseBody(w)
		return
	}
	userID := r.PathValue("userId")
	if userID == "" || userID == machine.OwnerUserID {
		refuseBody(w)
		return
	}

	before, err := computeMachineShares(ctx, m.deps.Store, machine.ID)
	if err != nil {
		m.storeFailure(w, err, "a machine's derived shares")
		return
	}

	if setting == permissionInherit {
		if _, err := m.deps.Writes.DeleteShare(ctx, machine.ID, userID); err != nil {
			m.storeFailure(w, err, "clearing a grant")
			return
		}
		m.announceDerivedSet(ctx, machine, before)
		writeJSON(w, http.StatusOK, machineOK)
		return
	}

	permission, ok := ParsePermission(setting)
	if !ok {
		refuseBody(w)
		return
	}
	if _, err := m.deps.Store.FindUserDisplayName(ctx, userID); err != nil {
		if errors.Is(err, ErrNotFound) {
			refuseBody(w)
			return
		}
		m.storeFailure(w, err, "the identity behind a grant")
		return
	}
	if err := m.deps.Writes.UpsertShare(ctx, machine.ID, userID, permission.StoredShare()); err != nil {
		m.storeFailure(w, err, "writing a grant")
		return
	}
	m.announceDerivedSet(ctx, machine, before)
	writeJSON(w, http.StatusOK, machineOK)
}

// permissionInherit is the fourth value of the user write, and the only one that is not a
// Permission: it removes the row rather than storing one.
const permissionInherit = "inherit"

// ---- PUT /machines/{id}/sharing ----

// writeSharing flips the machine's sharing switch.
//
// # Machine-owner-only, and this is the route that most needs to be
//
// Same `ownerOnly` predicate as everything else on this page, and here a workspace admin is not
// merely insufficient but exactly the party the switch exists to hold off: the whole point is that
// whether a host is on offer to a workspace is the host owner's decision rather than the workspace
// administrator's. The concealed 401 means a non-owner cannot even learn the machine exists.
//
// # The announcement is `writeRoleGrid`'s, with no code of its own
//
// Derive, write, diff. `computeMachineShares` returns an empty set for an unshared machine, so
// switching off emits `share.revoked` for every user who had access and switching on re-emits
// `share` for each of them -- and it does so through the same diff `sharesweep.go` performs on its
// tick, which is what keeps the live signal and the reconciliation from converging on two different
// answers. A daemon needs no new frame and no new field to honour this.
//
// # The body is `{"shared": true|false}`
//
// A boolean member rather than a bare `true`/`false` document or two verbs (`/share`, `/unshare`),
// because the client sets a state it read: a toggle that sends "the opposite of what I last saw" is
// a lost-update against a second window, and naming the target state makes the write idempotent.
// Read through `jsonx` like every other body on this plane -- `encoding/json` matches member names
// case-insensitively, and on these routes that difference is a privilege level (issue #105).
//
// Writing the value it already has is accepted and does the work anyway: `announceDerivedSet` finds
// no difference and announces nothing, so the cost is two derivations and the caller is spared a
// conflict it cannot act on.
func (m *MachineRoutes) writeSharing(w http.ResponseWriter, r *http.Request, principal auth.Principal) {
	ctx := r.Context()
	// Authorization first, body second -- the order the two permission writes hold, so a non-owner
	// sending a malformed body gets the concealed 401 rather than a 400 confirming the machine exists.
	machine, ok := m.ownerOnly(w, r, principal)
	if !ok {
		return
	}
	raw, ok := readMachineBody(w, r)
	if !ok {
		return
	}
	members, err := jsonx.Object(raw)
	if err != nil {
		refuseBody(w)
		return
	}
	shared, ok := jsonx.RequiredBool(members, "shared")
	if !ok {
		refuseBody(w)
		return
	}

	before, err := computeMachineShares(ctx, m.deps.Store, machine.ID)
	if err != nil {
		m.storeFailure(w, err, "a machine's derived shares")
		return
	}
	if err := m.deps.Writes.SetMachineShared(ctx, machine.ID, shared); err != nil {
		m.storeFailure(w, err, "writing a machine's sharing switch")
		return
	}
	m.announceDerivedSet(ctx, machine, before)
	writeJSON(w, http.StatusOK, machineOK)
}

// announceDerivedSet tells a machine's daemon what changed, by re-deriving and diffing.
//
// # Why a diff, where the share write it replaces announced verbatim
//
// `createShare` could announce the row it had just written, because "an explicit share is the most
// specific layer there is" -- what was written *was* the answer. Neither is true now. A grid write
// can move many users at once and in both directions, and an explicit grant unions with the grid
// rather than overriding it, so the only way to know what a user's role became is to ask the same
// function the daemon's next reconnect will ask.
//
// The comparison is the one `sharesweep.go` performs on its tick, deliberately: the sweep is what
// makes a dropped announcement late rather than never, and a live signal that diffed differently
// from the reconciliation would converge on two different answers.
//
// A failure is **logged and swallowed**, exactly as the delete route's was: the write has already
// committed, so returning 500 would invite a retry that finds the new state and does nothing, and
// the sweep will correct the daemon on its next tick.
func (m *MachineRoutes) announceDerivedSet(ctx context.Context, machine Machine, before []MachineShareInfo) {
	after, err := computeMachineShares(ctx, m.deps.Store, machine.ID)
	if err != nil {
		m.deps.Logger.Warn("relay: a machine's permissions changed but its daemon could not be "+
			"told; the share sweep will correct it on its next tick",
			"machine", machine.ID, "error", err)
		return
	}
	previous := make(map[string]MachineShareInfo, len(before))
	for _, share := range before {
		previous[share.UserID] = share
	}
	current := make(map[string]bool, len(after))
	for _, share := range after {
		current[share.UserID] = true
		// Unchanged entries are not re-announced. A daemon applying one is idempotent, but the
		// uplink is shared with session traffic and a four-role grid write would otherwise emit a
		// frame per member of the workspace every time an owner touched one row.
		if prior, held := previous[share.UserID]; !held || !sameShare(prior, share) {
			m.announce(machineShareEvent, share, machine.ID)
		}
	}
	for _, share := range before {
		if !current[share.UserID] {
			m.announce(machineRevokedEvent, ShareRevoked{MachineID: machine.ID, UserID: share.UserID},
				machine.ID)
		}
	}
}
