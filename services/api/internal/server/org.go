package server

import (
	"context"
	"errors"
	"github.com/AlayaGear/gear-cadre/services/api/internal/challenge"
	"net/http"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/org"
)

/*
The org surface: the 31 routes spec §3 moves off the TypeScript relay.

	workspaces         POST /workspaces, GET /workspaces, GET|PATCH|DELETE /workspaces/{id},
	                   GET /org, PUT /workspaces/{id}/archive-settings
	workspace members  GET|POST /workspaces/{id}/members, PATCH|DELETE .../{userId}
	projects           GET|POST /workspaces/{id}/projects, GET|DELETE /projects/{id}
	project members    GET|POST /projects/{id}/members, PATCH|DELETE .../{userId}
	checkouts          POST /projects/{id}/checkouts, DELETE /checkouts/{id}
	invites            POST /workspaces/{id}/invites, POST /invites/workspace/consume, POST /invites
	auth keys          POST|GET /workspaces/{id}/auth-keys, DELETE .../{keyId}
	enrolment          POST /enroll/machine
	directory          GET /users

`POST /auth/device/start` and `POST /auth/device/approve` complete the 31 and are **not** here:
they read and write `DeviceAuthRequest`, which internal/accounts owns, so they live in
accounts_writes.go beside `/auth/device/poll`.

This file is the reads; org_writes.go is the writes, gated by the writer generation. The split is
recovery.go/recovery_writes.go's and the rule deciding it is the same.

# The authorization rules are not restated per handler

`docs/superpowers/notes/2026-08-16-authorization-matrix.md` is the specification for these routes,
and the two things it warns will be lost in a port are the two things this file spends its length
on:

  - **Concealment.** 29 of the 40 routes answer **401** where 403 or 404 is the naive choice, so a
    caller with a perfectly valid token cannot enumerate workspace, project, checkout or auth-key
    ids. `conceal` is the single place that decides it, and every route that conceals goes through
    it -- including the two the matrix records as recently *changed* to 401
    (`PUT /workspaces/{id}/archive-settings`, and `POST /machines/{id}/key-grants` on the relay
    side). What must hold is not merely "the status is 401" but that the refusals are **byte
    identical**: an unknown id and a known-but-unauthorised id produce the same response down to
    the body, which is what TestTheRefusalsAreByteIdentical asserts per route.
  - **The lattice.** `org.EffectiveRole` is the resolver and no handler re-derives a role from a
    membership row. The four corners it reproduces are in its own doc.

# What is deliberately not reproduced

`GET /users` used to be unscoped -- §C-6 of the matrix describes exactly that -- and the relay has
since narrowed it to `listUsersVisibleTo`. The narrowed version is what is ported; see
org.ListUsersVisibleTo.

That narrowing is now a **decision** rather than an inherited state: issue #104 item 1 settles the
directory as the users the caller shares a workspace with, machine principals refused outright, on
the same reasoning that narrowed `GET /machines`. The unscoped whole-relay read the port first
transcribed has been deleted rather than left unused, so re-publishing the directory takes writing
the query back rather than changing one call. The two halves are separately fenced:
`org.ListUsersVisibleTo` is the filter (the membership join *is* the scope, so no handler can forget
a `continue`), and `RequireUser` above is the refusal. Mutating either turns the suite red --
TestTheUserDirectoryIsScopedToSharedWorkspaces and the `directory` group of
TestTheOrgAuthorizationMatrix respectively.
*/

// OrgRoutes is what the org surface needs. Nil in Config leaves the whole group unmounted, for the
// reason Recovery and Accounts are: a deployment with no database should 404 these paths rather
// than answer 500 to each.
type OrgRoutes struct {
	// Verifier authenticates the caller. Every route here except `POST /enroll/machine` and the
	// two device-authorization routes stands behind RequireUser, which is also what refuses a
	// machine token -- `readUserPrincipal` in the relay, and the same refusal.
	Verifier *auth.Verifier
	// Org reads the org tables through the read-only pool.
	Org *org.Repository
	// Writes serves the mutating routes, gated by the writer generation. **Nil is the correct
	// value until the cutover**: those routes are then registered and answer 501 unconditionally,
	// byte-identically to a deployment that has no write path at all.
	Writes *org.Writer
	// Events carries the `org` and `share` decisions that leave the request (matrix class 14).
	// Nil drops them -- see OrgEventSink for why that is a deployment state rather than a bug, and
	// what it costs.
	Events OrgEventSink
	// MaxMachinesPerAccount is the soft quota on `POST /enroll/machine` (#747). Zero takes
	// DefaultMaxMachinesPerAccount.
	MaxMachinesPerAccount int
	// Challenges verifies the optional enrolment `proof` (#995 §2): a challenge issued for the
	// machine key, signed over the `enroll-machine` key-binding transcript. Nil refuses any proof
	// that is sent (it cannot be checked) and, with RequireEnrollProof, every enrolment. cadre-api
	// shares the account routes' store, so a challenge from `POST /auth/challenge` redeems here.
	Challenges *challenge.Store
	// RequireEnrollProof refuses an enrolment that sends no proof. A proof that is sent is checked
	// either way. Off by default: clients before #995 send none.
	RequireEnrollProof bool
	// AllowPublicWorkspaces enables public workspace discovery and join requests (#999 §1).
	// Off by default so deployments must explicitly opt in.
	AllowPublicWorkspaces bool
	// JoinRequestCooldown is how long a denied requester must wait before re-requesting access to
	// the same public workspace. Zero takes DefaultJoinRequestCooldown (24h).
	JoinRequestCooldown time.Duration
	// InviteTTL is `deps.inviteTtlMs`: how long a minted workspace invite lasts, and the fallback
	// lifetime of an auth key whose request names none. **The fallback is clamped** to
	// AuthKeyMaxTTL; see createAuthKey.
	//
	// Zero takes DefaultInviteTTL rather than meaning "already expired". The relay has no
	// environment variable for this -- `server.ts` passes a literal 15 minutes -- so a zero value
	// here is an unset field rather than an operator's decision, and reading it literally would
	// mint credentials that are dead on arrival.
	InviteTTL time.Duration
	// ArchiveConfigured mirrors `deps.archive !== undefined`. False makes
	// `PUT /workspaces/{id}/archive-settings` answer 409 to a request that enables the archive,
	// because a workspace with archiving on and no storage behind it accepts sessions it cannot
	// store.
	ArchiveConfigured bool
	// Presence answers "who is online" for `GET /users`. Nil reports everyone offline.
	Presence OnlineUsers
	// Now is a seam for tests. Nil reads the wall clock.
	Now func() time.Time
}

// OnlineUsers is the liveness half of `GET /users`.
//
// # Why this is an interface and why nil is tolerated
//
// The relay answers it from `presence.listOnline()`, an in-process (or Redis-backed) view of who
// holds a socket. `cadre-api` holds no sockets, so it cannot answer the question itself: after the
// split, presence lives in the other binary. The dependency is stated as one method that a
// deployment supplies -- and a nil one reports everybody offline, which is the honest answer for a
// service with no view of connections.
//
// # What supplies it, and why this is *shared state* rather than a message
//
// `*relay.RedisCluster` satisfies this interface directly: the relay writes `online:<userId>` into
// Redis while any node holds a socket for that user and deletes it on the last departure, and this
// read is one pipelined EXISTS per user. Presence deliberately does **not** travel over the org
// bus, unlike the three OrgEventSink decisions: "who is online" is a set, and a set rebuilt from
// published transitions is one lost message away from a ghost that never leaves, because the fact
// that would correct a missed `offline` is the *absence* of a later fact. See
// internal/relay/redisbus.go's OnlineUsers for the full argument and for what the answer is allowed
// to be wrong about.
//
// A deployment with no Redis therefore still reports everybody offline. That is a real degradation
// and `/health` says so through `checks.orgbus`, rather than leaving a client to look broken.
type OnlineUsers interface {
	// OnlineUsers reports which of these users are currently connected.
	//
	// The ids are an argument rather than the method returning the whole online set, and that is
	// what makes a Redis-backed implementation possible: enumerating the online set would mean a
	// SCAN over a shared key space, which internal/relay never issues. The caller passes the
	// directory it is about to serve, which is already scoped by ListUsersVisibleTo.
	//
	// An error is not fatal to the route: the directory is served with everyone offline, since a
	// presence outage must not take out the member picker. It must still be *reported* rather than
	// answered as an empty map, so the caller can tell "nobody is online" from "I could not ask".
	OnlineUsers(ctx context.Context, userIDs []string) (map[string]bool, error)
}

// OrgEventSink receives the decisions that leave a request (matrix class 14 -- "derived and
// propagated authorization").
//
// Three events, and each is an authorization change somewhere else:
//
//   - `Org` re-derives a user's live registry visibility rooms. Its `userIDs` argument is itself an
//     authorization decision: who is allowed to learn that this happened.
//   - `Share` tells a daemon what role a user holds on its machine, which is what the daemon's
//     own authorizer reads. It is not advisory -- issue #103 established that the daemon treats
//     `setDefaultRole` as authoritative and never re-checks with the relay.
//   - `ShareRevoked` is the retraction half, added with the same issue. A bare delete of the
//     daemon's entry would have let its `?? "collaborator"` fallback *promote* a revoked observer,
//     so revocation is an event rather than an omission.
//
// # Nil is a real deployment state, and what it costs
//
// `cadre-api` and `cadre-relay` are separate processes, and no cross-process carrier for these
// events exists yet -- the Go relay has no inbound org-event path. A nil sink drops them, which
// means a daemon keeps the role it was last told until it reconnects. That is the pre-#103
// behaviour and it is a real gap; it is an interface rather than a stub so that the ordering the
// routes owe (see removeWorkspaceMember) is written, tested and ready for the carrier rather than
// invented afterwards.
type OrgEventSink interface {
	Org(ctx context.Context, event OrgEvent, userIDs []string)
	Share(ctx context.Context, share MachineShare)
	ShareRevoked(ctx context.Context, machineID, userID string)
}

// OrgEvent is `OrgEvent` (`packages/protocol/src/relay.ts:990`).
type OrgEvent struct {
	Change      string `json:"change"`
	WorkspaceID string `json:"workspaceId"`
	ProjectID   string `json:"projectId,omitempty"`
	CheckoutID  string `json:"checkoutId,omitempty"`
}

// The `change` vocabulary, spelled once.
const (
	orgWorkspaceCreated = "workspace.created"
	orgWorkspaceRemoved = "workspace.removed"
	orgProjectCreated   = "project.created"
	orgProjectRemoved   = "project.removed"
	orgCheckoutCreated  = "checkout.created"
	orgCheckoutRemoved  = "checkout.removed"
	orgMemberChanged    = "member.changed"
)

// MachineShare is `MachineShareInfo`: what a daemon is told about who may talk to it.
//
// `Devices` is every live device the user holds and `PublicKey` is the oldest of them. Both are
// set, from one read: a daemon that predates issue #180's fix reads only the scalar, and one that
// has the fix seals a box per device. See relay.MachineShareInfo for why neither member is
// redundant.
type MachineShare struct {
	MachineID   string          `json:"machineId"`
	UserID      string          `json:"userId"`
	Role        string          `json:"role"`
	PublicKey   string          `json:"publicKey"`
	Devices     []org.DeviceKey `json:"devices"`
	DisplayName string          `json:"displayName"`
}

// registerOrg mounts the group.
func registerOrg(mux *http.ServeMux, routes *OrgRoutes) {
	if routes.Verifier == nil || routes.Org == nil {
		// A programming error at wire-up: a partially built OrgRoutes produces a mux that starts,
		// serves health, and nil-derefs on the first `GET /org`.
		panic("server.New: Config.Org needs a Verifier and an org repository")
	}
	handlers := &orgHandlers{routes: routes}
	guarded := func(pattern string, handler http.HandlerFunc) {
		mux.Handle(pattern, routes.Verifier.RequireUser(handler))
	}

	guarded("GET /org", handlers.orgTree)
	guarded("GET /workspaces", handlers.listWorkspaces)
	// Literal `/workspaces/public` precedes wildcard `/workspaces/{id}` in Go 1.22+ ServeMux.
	// Still behind RequireUser (#999 §1 decision 2): never anonymous.
	guarded("GET /workspaces/public", handlers.listPublicWorkspaces)
	guarded("GET /workspaces/{id}", handlers.getWorkspace)
	guarded("GET /workspaces/{id}/archive-settings", handlers.getArchiveSettings)
	guarded("GET /workspaces/{id}/members", handlers.listWorkspaceMembers)
	guarded("GET /workspaces/{id}/projects", handlers.listWorkspaceProjects)
	guarded("GET /workspaces/{id}/auth-keys", handlers.listAuthKeys)
	guarded("GET /workspaces/{id}/invite-links", handlers.listInviteLinks)
	guarded("GET /workspaces/{id}/invitations", handlers.listWorkspaceInvitations)
	guarded("GET /workspaces/{id}/join-requests", handlers.listWorkspaceJoinRequests)
	guarded("GET /invitations", handlers.listMyInvitations)
	guarded("GET /projects/{id}", handlers.getProject)
	guarded("GET /projects/{id}/members", handlers.listProjectMembers)
	guarded("GET /users", handlers.listUsers)
	guarded("GET /users/me/selection-memory", handlers.getSelectionMemory)
	// One person's profile picture, by id. Here rather than beside the `/auth/avatar` writes because
	// this is the only read path with the reader pool on it; the writes need the writer generation.
	// See avatar.go for the caching contract and for who may read whose face.
	guarded("GET /users/{userId}/avatar", handlers.serveAvatar)

	registerOrgWrites(mux, routes)
}

type orgHandlers struct {
	routes *OrgRoutes
}

// --- concealment ------------------------------------------------------------------------------

// conceal is the answer 29 of the 40 routes give to every authorization refusal, including "the
// object does not exist".
//
// One function rather than a `writeUnauthorized` at each site, because the property being defended
// is that the refusals are *indistinguishable*: same status, same body, same headers, for an
// unknown id and for a known id the caller may not touch. A per-site 401 satisfies the status half
// and drifts on the body half the moment somebody adds a `detail` to one of them.
//
// It is the same bytes `auth.RequireUser` writes for a bad token, and that is also deliberate --
// §A of the authorization matrix records that `POST /enroll/machine` conceals even the fact that a
// *present* `authorization` header was rejected.
func conceal(w http.ResponseWriter) { writeUnauthorized(w) }

// --- response bodies --------------------------------------------------------------------------
//
// Shaped to match the relay's byte for byte (`packages/protocol/src/relay.ts`), because §3.2 puts
// both services behind one origin specifically so that moving a route needs no client change.

type workspaceInfoResponse struct {
	WorkspaceID string `json:"workspaceId"`
	Name        string `json:"name"`
	CreatedAt   string `json:"createdAt"`
	// Role is **the caller's** effective role, not a property of the workspace.
	Role        string  `json:"role"`
	TrustMode   string  `json:"trustMode"`
	Visibility  string  `json:"visibility,omitempty"`
	Description *string `json:"description,omitempty"`
}

func toWorkspaceInfo(workspace org.Workspace, role org.Role) workspaceInfoResponse {
	visibility := string(workspace.Visibility)
	if visibility == "" {
		visibility = string(org.VisibilityPrivate)
	}
	resp := workspaceInfoResponse{
		WorkspaceID: workspace.ID,
		Name:        workspace.Name,
		CreatedAt:   isoTimestamp(workspace.CreatedAt),
		Role:        string(role),
		TrustMode:   string(workspace.TrustMode),
		Visibility:  visibility,
	}
	if workspace.Description.Valid {
		desc := workspace.Description.String
		resp.Description = &desc
	}
	return resp
}

type memberInfoResponse struct {
	UserID      string `json:"userId"`
	DisplayName string `json:"displayName"`
	Role        string `json:"role"`
	CreatedAt   string `json:"createdAt"`
}

func toWorkspaceMemberInfo(member org.WorkspaceMember, displayName string) memberInfoResponse {
	return memberInfoResponse{
		UserID:      member.UserID,
		DisplayName: displayName,
		Role:        string(member.Role),
		CreatedAt:   isoTimestamp(member.CreatedAt),
	}
}

// toProjectMemberInfo is `toProjectMemberInfo` (`app.ts:232`), epoch timestamp included.
//
// `WorkspaceProjectMember` has no `createdAt` column, and the relay fills the field with
// `new Date(0).toISOString()` rather than omitting it -- the response schema requires a timestamp.
// Reproduced exactly: a client parsing `WorkspaceMemberInfo` for both lists would reject an absent
// member, and inventing "now" would make a project grant look freshly made on every read.
func toProjectMemberInfo(member org.ProjectMember, displayName string) memberInfoResponse {
	return memberInfoResponse{
		UserID:      member.UserID,
		DisplayName: displayName,
		Role:        string(member.Role),
		CreatedAt:   isoTimestamp(time.Unix(0, 0)),
	}
}

type projectInfoResponse struct {
	ProjectID   string `json:"projectId"`
	WorkspaceID string `json:"workspaceId"`
	Name        string `json:"name"`
	CreatedAt   string `json:"createdAt"`
}

func toProjectInfo(project org.Project) projectInfoResponse {
	return projectInfoResponse{
		ProjectID:   project.ID,
		WorkspaceID: project.WorkspaceID,
		Name:        project.Name,
		CreatedAt:   isoTimestamp(project.CreatedAt),
	}
}

type checkoutInfoResponse struct {
	CheckoutID string `json:"checkoutId"`
	ProjectID  string `json:"projectId"`
	MachineID  string `json:"machineId"`
	Path       string `json:"path"`
	// DaemonProjectID is a pointer with no `omitempty`: the relay sends `daemonProjectId: null`
	// for a checkout the daemon has not mapped yet, and a client should not have to tell absent
	// from null.
	DaemonProjectID *string `json:"daemonProjectId"`
	CreatedAt       string  `json:"createdAt"`
}

func toCheckoutInfo(checkout org.Checkout) checkoutInfoResponse {
	body := checkoutInfoResponse{
		CheckoutID: checkout.ID,
		ProjectID:  checkout.ProjectID,
		MachineID:  checkout.MachineID,
		Path:       checkout.Path,
		CreatedAt:  isoTimestamp(checkout.CreatedAt),
	}
	if checkout.DaemonProjectID.Valid {
		value := checkout.DaemonProjectID.String
		body.DaemonProjectID = &value
	}
	return body
}

// authKeyInfoResponse is `toAuthKeyInfo` (`app.ts:247`).
//
// **`tokenHash` is absent, and its absence is the point.** The stored hash is the verifier for a
// bearer credential; a port that serialised the row wholesale would publish it to every workspace
// manager on a route whose whole purpose is to *list* keys they cannot otherwise read.
type authKeyInfoResponse struct {
	ID              string  `json:"id"`
	WorkspaceID     string  `json:"workspaceId"`
	Role            string  `json:"role"`
	Name            string  `json:"name"`
	MaxUses         int     `json:"maxUses"`
	Uses            int     `json:"uses"`
	CreatedByUserID string  `json:"createdByUserId"`
	ExpiresAt       string  `json:"expiresAt"`
	RevokedAt       *string `json:"revokedAt"`
	CreatedAt       string  `json:"createdAt"`
}

func toAuthKeyInfo(key org.AuthKey) authKeyInfoResponse {
	body := authKeyInfoResponse{
		ID:              key.ID,
		WorkspaceID:     key.WorkspaceID,
		Role:            string(key.Role),
		Name:            key.Name,
		MaxUses:         key.MaxUses,
		Uses:            key.Uses,
		CreatedByUserID: key.CreatedByUserID,
		ExpiresAt:       isoTimestamp(key.ExpiresAt),
		CreatedAt:       isoTimestamp(key.CreatedAt),
	}
	if key.RevokedAt.Valid {
		revoked := isoTimestamp(key.RevokedAt.Time)
		body.RevokedAt = &revoked
	}
	return body
}

type orgProjectNode struct {
	ProjectID   string                 `json:"projectId"`
	WorkspaceID string                 `json:"workspaceId"`
	Name        string                 `json:"name"`
	CreatedAt   string                 `json:"createdAt"`
	Checkouts   []checkoutInfoResponse `json:"checkouts"`
}

type orgWorkspaceNode struct {
	WorkspaceID string           `json:"workspaceId"`
	Name        string           `json:"name"`
	Role        string           `json:"role"`
	CreatedAt   string           `json:"createdAt"`
	TrustMode   string           `json:"trustMode"`
	Visibility  string           `json:"visibility,omitempty"`
	Description *string          `json:"description,omitempty"`
	Projects    []orgProjectNode `json:"projects"`
}

type orgTreeResponse struct {
	Workspaces []orgWorkspaceNode `json:"workspaces"`
}

type userDirectoryEntry struct {
	UserID      string `json:"userId"`
	DisplayName string `json:"displayName"`
	Online      bool   `json:"online"`
}

// --- read handlers ------------------------------------------------------------------------------

// orgTree reproduces `GET /org` (app.ts:832): every workspace the caller belongs to, with its
// projects and their checkouts.
//
// # The membership join is the whole of the authorization, and the nesting is unfiltered
//
// The workspace list is `listWorkspacesForUser`, i.e. exactly the caller's `WorkspaceMember` rows.
// The projects and checkouts below each one are then **not** filtered: a `viewer` sees every
// project in the workspace and every checkout of every project, including projects they hold no
// project-member row on. That is the relay's behaviour and it is load-bearing rather than
// incidental -- `GET /workspaces/{id}/projects` says the same thing, and a port that filtered here
// would make the tree and the list disagree about what a workspace contains.
func (h *orgHandlers) orgTree(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())

	memberships, err := h.routes.Org.ListWorkspacesForUser(r.Context(), principal.ID)
	if err != nil {
		writeInternalError(w)
		return
	}
	// Never nil: a user in no workspace gets `{"workspaces":[]}`, which is what `.map()` over an
	// empty array produces, rather than the `null` a nil slice would marshal to.
	tree := orgTreeResponse{Workspaces: make([]orgWorkspaceNode, 0, len(memberships))}
	for _, membership := range memberships {
		projects, err := h.routes.Org.ListWorkspaceProjects(r.Context(), membership.Workspace.ID)
		if err != nil {
			writeInternalError(w)
			return
		}
		nodes := make([]orgProjectNode, 0, len(projects))
		for _, project := range projects {
			checkouts, err := h.routes.Org.ListCheckoutsForProject(r.Context(), project.ID)
			if err != nil {
				writeInternalError(w)
				return
			}
			node := orgProjectNode{
				ProjectID:   project.ID,
				WorkspaceID: project.WorkspaceID,
				Name:        project.Name,
				CreatedAt:   isoTimestamp(project.CreatedAt),
				Checkouts:   make([]checkoutInfoResponse, 0, len(checkouts)),
			}
			for _, checkout := range checkouts {
				node.Checkouts = append(node.Checkouts, toCheckoutInfo(checkout))
			}
			nodes = append(nodes, node)
		}
		visibility := string(membership.Workspace.Visibility)
		if visibility == "" {
			visibility = string(org.VisibilityPrivate)
		}
		node := orgWorkspaceNode{
			WorkspaceID: membership.Workspace.ID,
			Name:        membership.Workspace.Name,
			Role:        string(membership.Role),
			CreatedAt:   isoTimestamp(membership.Workspace.CreatedAt),
			TrustMode:   string(membership.Workspace.TrustMode),
			Visibility:  visibility,
			Projects:    nodes,
		}
		if membership.Workspace.Description.Valid {
			desc := membership.Workspace.Description.String
			node.Description = &desc
		}
		tree.Workspaces = append(tree.Workspaces, node)
	}
	writeJSON(w, http.StatusOK, tree)
}

// listWorkspaces reproduces `GET /workspaces` (app.ts:864): the same filter as `/org`, flat.
func (h *orgHandlers) listWorkspaces(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())

	memberships, err := h.routes.Org.ListWorkspacesForUser(r.Context(), principal.ID)
	if err != nil {
		writeInternalError(w)
		return
	}
	body := make([]workspaceInfoResponse, 0, len(memberships))
	for _, membership := range memberships {
		body = append(body, toWorkspaceInfo(membership.Workspace, membership.Role))
	}
	writeJSON(w, http.StatusOK, body)
}

// getWorkspace reproduces `GET /workspaces/{id}` (app.ts:874): `canRead` on the workspace.
//
// Both refusals conceal: "you hold no role here" and "there is no such workspace" are the same
// 401, so a caller cannot enumerate workspace ids with a valid token.
func (h *orgHandlers) getWorkspace(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID := r.PathValue("id")

	role, err := org.EffectiveRole(r.Context(), h.routes.Org, principal.ID,
		org.RoleScope{WorkspaceID: workspaceID})
	if err != nil {
		writeInternalError(w)
		return
	}
	if !org.CanRead(role) {
		conceal(w)
		return
	}
	workspace, err := h.routes.Org.FindWorkspace(r.Context(), workspaceID)
	if errors.Is(err, org.ErrNotFound) {
		// Unreachable in practice -- a role implies a membership row whose foreign key names a
		// workspace -- and checked anyway, because "unreachable" here rests on a constraint this
		// service does not own. The relay's `findWorkspace === null` lands on the same 401.
		conceal(w)
		return
	}
	if err != nil {
		writeInternalError(w)
		return
	}
	writeJSON(w, http.StatusOK, toWorkspaceInfo(workspace, role))
}

// getArchiveSettings serves `GET /workspaces/{id}/archive-settings` (#169 §5 decision 4).
// Any member with `canRead` on the workspace may read its archive mode and retention/quota
// posture so clients can honestly disclose whether sessions are distributed, raw, or encrypted.
// Unauthorized callers and missing workspace IDs receive the same concealing 401 as `getWorkspace`.
func (h *orgHandlers) getArchiveSettings(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID := r.PathValue("id")

	role, err := org.EffectiveRole(r.Context(), h.routes.Org, principal.ID,
		org.RoleScope{WorkspaceID: workspaceID})
	if err != nil {
		writeInternalError(w)
		return
	}
	if !org.CanRead(role) {
		conceal(w)
		return
	}
	workspace, err := h.routes.Org.FindWorkspace(r.Context(), workspaceID)
	if errors.Is(err, org.ErrNotFound) {
		conceal(w)
		return
	}
	if err != nil {
		writeInternalError(w)
		return
	}
	writeJSON(w, http.StatusOK, toArchiveSettings(workspace, h.routes.ArchiveConfigured))
}

// listWorkspaceMembers reproduces `GET /workspaces/{id}/members` (app.ts:946): `canRead`.
//
// A `viewer` sees the full list including roles, which is the relay's behaviour. The N+1
// `findUserById` per member is not reproduced -- org.ListWorkspaceMembers joins -- and the INNER
// JOIN reproduces the relay's silent drop of a member whose `User` row has gone.
func (h *orgHandlers) listWorkspaceMembers(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID := r.PathValue("id")

	role, err := org.EffectiveRole(r.Context(), h.routes.Org, principal.ID,
		org.RoleScope{WorkspaceID: workspaceID})
	if err != nil {
		writeInternalError(w)
		return
	}
	if !org.CanRead(role) {
		conceal(w)
		return
	}
	members, err := h.routes.Org.ListWorkspaceMembers(r.Context(), workspaceID)
	if err != nil {
		writeInternalError(w)
		return
	}
	body := make([]memberInfoResponse, 0, len(members))
	for _, member := range members {
		body = append(body, toWorkspaceMemberInfo(member.WorkspaceMember, member.DisplayName))
	}
	writeJSON(w, http.StatusOK, body)
}

// listWorkspaceProjects reproduces `GET /workspaces/{id}/projects` (app.ts:1091): `canRead` on the
// workspace, and **no** row-level filtering -- every project is returned to any member, project
// membership included or not.
func (h *orgHandlers) listWorkspaceProjects(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID := r.PathValue("id")

	role, err := org.EffectiveRole(r.Context(), h.routes.Org, principal.ID,
		org.RoleScope{WorkspaceID: workspaceID})
	if err != nil {
		writeInternalError(w)
		return
	}
	if !org.CanRead(role) {
		conceal(w)
		return
	}
	projects, err := h.routes.Org.ListWorkspaceProjects(r.Context(), workspaceID)
	if err != nil {
		writeInternalError(w)
		return
	}
	body := make([]projectInfoResponse, 0, len(projects))
	for _, project := range projects {
		body = append(body, toProjectInfo(project))
	}
	writeJSON(w, http.StatusOK, body)
}

// getProject reproduces `GET /projects/{id}` (app.ts:1128): `canRead` on the **project** scope,
// which resolves a project-member row first and falls through to the project's workspace.
func (h *orgHandlers) getProject(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	projectID := r.PathValue("id")

	role, err := org.EffectiveRole(r.Context(), h.routes.Org, principal.ID,
		org.RoleScope{ProjectID: projectID})
	if err != nil {
		writeInternalError(w)
		return
	}
	if !org.CanRead(role) {
		conceal(w)
		return
	}
	project, err := h.routes.Org.FindWorkspaceProject(r.Context(), projectID)
	if errors.Is(err, org.ErrNotFound) {
		conceal(w)
		return
	}
	if err != nil {
		writeInternalError(w)
		return
	}
	writeJSON(w, http.StatusOK, toProjectInfo(project))
}

// listProjectMembers reproduces `GET /projects/{id}/members` (app.ts:1244): `canRead` on the
// project scope.
func (h *orgHandlers) listProjectMembers(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	projectID := r.PathValue("id")

	role, err := org.EffectiveRole(r.Context(), h.routes.Org, principal.ID,
		org.RoleScope{ProjectID: projectID})
	if err != nil {
		writeInternalError(w)
		return
	}
	if !org.CanRead(role) {
		conceal(w)
		return
	}
	members, err := h.routes.Org.ListProjectMembers(r.Context(), projectID)
	if err != nil {
		writeInternalError(w)
		return
	}
	body := make([]memberInfoResponse, 0, len(members))
	for _, member := range members {
		body = append(body, toProjectMemberInfo(member.ProjectMember, member.DisplayName))
	}
	writeJSON(w, http.StatusOK, body)
}

// listAuthKeys reproduces `GET /workspaces/{id}/auth-keys` (app.ts:1442): `canManage`.
//
// The workspace scoping is the store's (`ListAuthKeys` carries a `workspaceId` predicate), so the
// read path needs no containment check of its own -- unlike the revoke, where the relay's store
// method has none and the handler was the only guard. See org.RevokeAuthKey.
func (h *orgHandlers) listAuthKeys(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID := r.PathValue("id")

	role, err := org.EffectiveRole(r.Context(), h.routes.Org, principal.ID,
		org.RoleScope{WorkspaceID: workspaceID})
	if err != nil {
		writeInternalError(w)
		return
	}
	if !org.CanManage(role) {
		conceal(w)
		return
	}
	keys, err := h.routes.Org.ListAuthKeys(r.Context(), workspaceID)
	if err != nil {
		writeInternalError(w)
		return
	}
	body := make([]authKeyInfoResponse, 0, len(keys))
	for _, key := range keys {
		body = append(body, toAuthKeyInfo(key))
	}
	writeJSON(w, http.StatusOK, body)
}

// listUsers reproduces `GET /users` (app.ts:1860): the caller, plus everyone who shares a
// workspace with them.
//
// # Two divergences from the matrix, both settled by #104 item 1
//
// §C-6 records this route as returning *every* user on the relay to *any* principal, machine
// tokens included, and files it as suspected unfinished tenancy work. Both halves are now decided
// against that: the read is scoped (`ListUsersVisibleTo`) and the gate is `RequireUser`, so a
// machine token is refused. Porting the matrix's description would have re-published the directory.
//
// # Why a machine is refused rather than served an empty list
//
// An empty list is an answer to the question. A machine uplink has no use for "who else exists" --
// nothing in the daemon reads this route -- so a machine asking is a confused deputy, and the
// gate says so. It is 401 rather than 403 because that is what every concealing route *in this
// port* answers -- the relay's two 403/404 exceptions were unified before it was retired -- and
// `conceal` in this file is the single place that decides it.
//
// # What this route does not close
//
// Narrowing the read is a scope control, not an anonymiser. Inside the shared scope a co-member's
// display name, liveness and relative account age are all still visible, which is the route's
// purpose. And `POST /workspaces/{id}/members` still answers 400 for a target user id that does
// not exist (org_writes.go, setWorkspaceMember), so a workspace manager can *test* an id they
// already hold. What this route no longer does is hand them the list to test -- ids are cuids over
// 60 bits of crypto/rand. §C-6 of the matrix records both, so neither reads as overlooked.
func (h *orgHandlers) listUsers(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())

	users, err := h.routes.Org.ListUsersVisibleTo(r.Context(), principal.ID)
	if err != nil {
		writeInternalError(w)
		return
	}
	online := map[string]bool{}
	if h.routes.Presence != nil {
		// Asked about exactly the directory being served. See OnlineUsers for why the ids are an
		// argument rather than the whole online set being returned.
		visible := make([]string, 0, len(users))
		for _, user := range users {
			visible = append(visible, user.ID)
		}
		if reported, err := h.routes.Presence.OnlineUsers(r.Context(), visible); err == nil {
			online = reported
		}
		// A presence failure is swallowed on purpose: the directory is the input to the member
		// pickers, and losing it because the presence store blinked would be a much larger blast
		// radius than a stale `online` flag.
	}
	body := make([]userDirectoryEntry, 0, len(users))
	for _, user := range users {
		body = append(body, userDirectoryEntry{
			UserID: user.ID, DisplayName: user.DisplayName, Online: online[user.ID],
		})
	}
	writeJSON(w, http.StatusOK, body)
}

// DefaultMaxMachinesPerAccount is the machine quota when a deployment names none: well above what
// a person runs (a laptop, a desktop, a few servers) and far below what an automated sign-up would
// want to enrol to farm relay bandwidth. internal/config reads the override.
const DefaultMaxMachinesPerAccount = 25

func (routes *OrgRoutes) maxMachinesPerAccount() int {
	if routes.MaxMachinesPerAccount <= 0 {
		return DefaultMaxMachinesPerAccount
	}
	return routes.MaxMachinesPerAccount
}
