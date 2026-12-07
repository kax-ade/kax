package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/AlayaGear/gear-cadre/services/api/internal/challenge"
	"net/http"
	"strings"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/org"
)

/*
The 22 mutating org routes, each gated by the writer generation.

Everything recovery_writes.go's preamble says about the shape applies here unchanged and is not
repeated: why a refusal is 501 and byte-identical to an unserved route, and why **nothing
observable happens before the gate**. That last rule is why every check in this file -- the body
parse, the role resolution, the owner-target refusal -- lives *inside* the write callback rather
than in front of it. A pre-cutover deployment must not tell a caller whether their token would have
been accepted.

What follows is what is different about these.

# 1. Authorization runs on the write's own transaction

`org.EffectiveRole` is resolved through the *Session, not through the read pool. The relay resolves
its role on one connection and writes on another, which leaves a window: a manager demoted between
the check and the write still performs it. Session's membership reads additionally take
`FOR UPDATE`, so two managers acting on one member serialise instead of interleaving past the
owner-target 409.

That is also why the reads a decision depends on are Session methods (org/lattice.go) rather than
Repository ones. A handler that mixed the two would look symmetrical and would have the race back.

# 2. Concealment is a function, not a habit

Every authorization refusal in this file returns errOrgConceal, which `write` turns into the same
401 `{"error":"unauthorized"}` `auth.RequireUser` writes for a bad token. Both the "no such
workspace" and the "not your workspace" paths return it, so the two are byte-identical rather than
merely both-401 -- the property TestTheRefusalsAreByteIdentical pins per route.

The exceptions are exactly the ones the authorization matrix records, and each is commented at its
site: `POST /invites` answers 410 (after a 401 and a 400 that both precede it),
`POST /enroll/machine` answers 400/409 to an invalid or spent key, and
`PUT /workspaces/{id}/archive-settings` answers 404 to a caller who has **already passed**
`canManage` -- which is not an enumeration oracle, because a stranger is concealed first.

# 3. The schema bounds are re-stated, because they were Zod refusals

Matrix class 13: `RedeemableRole` on invites, auth keys and project members; `maxUses <= INT32_MAX`;
`ttlSeconds <= AUTH_KEY_MAX_TTL_SECONDS`. None of these ever reached a TypeScript handler, so a
reader of `app.ts` cannot see them, and a hand-written Go binding loses all of them silently. They
are decoder-level here -- a body that violates one is a 400 before any role is resolved, which is
where zod put it.

# 4. The containment checks are in the store signatures

`org.RevokeAuthKey(ctx, workspaceID, keyID, at)` and `org.CreateCheckout` carry their own
predicates, and `org.UpsertProjectMember` carries the workspace-membership requirement. Nothing in
this file re-derives them and nothing calls a wider method; see internal/org's package doc for the
argument.
*/

// --- error bodies -------------------------------------------------------------------------------
//
// The relay's exact strings. Clients already parse them and §3.2 moves these routes with no client
// change.

func writeForbiddenConflict(w http.ResponseWriter) {
	// **409 with a `forbidden` body**, which reads like a mistake and is not: the owner-target
	// refusal on the member routes is a refusal about *state* rather than about the caller, so the
	// relay gives it a conflict status and a forbidden body (matrix §A.3).
	writeJSON(w, http.StatusConflict, map[string]string{"error": "forbidden"})
}

func writeWorkspaceHasMachines(w http.ResponseWriter) {
	writeJSON(w, http.StatusConflict, map[string]string{"error": "workspace has machines"})
}

func writeMachineNotInWorkspace(w http.ResponseWriter) {
	writeJSON(w, http.StatusBadRequest, map[string]string{"error": "machine not in this workspace"})
}

func writeUserNotInWorkspace(w http.ResponseWriter) {
	writeJSON(w, http.StatusBadRequest, map[string]string{"error": "user not in this workspace"})
}

func writeInvalidInvite(w http.ResponseWriter) {
	writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid invite"})
}

func writeInvalidAuthKey(w http.ResponseWriter) {
	writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid auth key"})
}

func writeKeyAlreadyEnrolled(w http.ResponseWriter) {
	writeJSON(w, http.StatusConflict, map[string]string{"error": "key already enrolled"})
}

// writeFolderAlreadyCheckedOut is the one body on this surface that carries more than `error`.
//
// **409, and it names the holder when it may.** The client's answer to this collision is an offer to
// move the folder -- confirm, delete the old checkout, create the new one
// (`packages/client/src/components/addFolder.ts`) -- and it needs a project to put in the prompt and
// a checkout id to delete. A bare 409 would cost a second round trip to find out what it already
// asked about. `projectId`/`projectName`/`checkoutId` are therefore *optional* members.
//
// **When they are absent changed with 00008.** They used to be withheld for a holder in another
// workspace, which the caller had no membership of and must not be able to enumerate. Since the
// unique index is scoped to a workspace, a checkout elsewhere is not a conflict at all and that case
// cannot reach here -- every holder this route can report is one the caller could already see
// through `GET /checkouts`. What remains unnamed is the race: the holder was deleted or re-pointed
// between the insert skipping and `explainUninsertedCheckout` reading it. So a client must still
// handle both shapes, for a much rarer reason.
//
// No relay precedent to copy: the TypeScript relay had no unique index here, so this collision was a
// 500 in Go and a silently duplicated row before that. The string is new.
func writeFolderAlreadyCheckedOut(w http.ResponseWriter, held *org.CheckoutHeldError) {
	body := map[string]string{"error": "folder already checked out"}
	if held != nil && held.Named() {
		body["projectId"] = held.ProjectID
		body["projectName"] = held.ProjectName
		body["checkoutId"] = held.CheckoutID
	}
	writeJSON(w, http.StatusConflict, body)
}

func writeStorageUnconfigured(w http.ResponseWriter) {
	writeJSON(w, http.StatusConflict, map[string]string{"error": "archive storage not configured"})
}

func writeOrgKeyRequiresPublicKey(w http.ResponseWriter) {
	writeJSON(w, http.StatusBadRequest, map[string]string{"error": "org-key mode requires orgRecoveryPublicKey"})
}

// trustedConsentRequiredError is returned by `POST /enroll/machine` when `requirePrivate: true`
// targets a `trusted` workspace. Answering 409 before spending the auth key lets the CLI prompt
// the machine owner for explicit trusted-relay consent without wasting single-use keys (#981).
type trustedConsentRequiredError struct {
	WorkspaceID   string
	WorkspaceName string
	TrustMode     string
}

func (e *trustedConsentRequiredError) Error() string {
	return "trusted workspace requires consent"
}

func writeTrustedConsentRequired(w http.ResponseWriter, req *trustedConsentRequiredError) {
	writeJSON(w, http.StatusConflict, map[string]string{
		"error":         req.Error(),
		"trustMode":     req.TrustMode,
		"workspaceId":   req.WorkspaceID,
		"workspaceName": req.WorkspaceName,
	})
}

// The route-level outcomes, as sentinels the write callback returns.
//
// Sentinels rather than each handler writing its response inline, for recovery_writes.go's reason:
// the response must not be written until the transaction has been rolled back or committed.
var (
	// errOrgConceal is every authorization refusal on this surface -- including "no such row".
	errOrgConceal                 = errors.New("unauthorized")
	errOrgBadRequest              = errors.New("bad request")
	errOrgOwnerTarget             = errors.New("the target is an owner")
	errOrgWorkspaceHasMachines    = errors.New("workspace has machines")
	errOrgMachineNotInScope       = errors.New("machine not in this workspace")
	errOrgUserNotInWorkspace      = errors.New("user not in this workspace")
	errOrgInvalidInvite           = errors.New("invalid invite")
	errOrgInvalidAuthKey          = errors.New("invalid auth key")
	errOrgKeyAlreadyEnrolled      = errors.New("key already enrolled")
	errOrgStorageUnconfigured     = errors.New("archive storage not configured")
	errOrgEncryptedToRawForbidden = errors.New("cannot switch an encrypted workspace to raw archive mode")
	errOrgKeyRequiresPublicKey    = errors.New("org-key mode requires orgRecoveryPublicKey")
	errOrgPrivateCannotBePublic   = errors.New("private workspaces cannot be public")
	errOrgNotFound                = errors.New("not found")
	// The enrolment proof's two refusals (#995 §2), with the device routes' strings so a client
	// branches on one vocabulary.
	errOrgKeyProofRequired = errors.New("key proof required")
	errOrgKeyProofInvalid  = errors.New("key proof invalid")
	// Addressed invitations and public workspaces (#999 §1).
	errOrgPublicWorkspacesDisabled = errors.New("public workspaces are not enabled on this server")
	errOrgAlreadyMember            = errors.New("user is already a member of this workspace")
	errOrgDuplicateInvitation      = errors.New("invitation already pending")
	errOrgDuplicateJoinRequest     = errors.New("join request already pending")
	errOrgJoinRequestCooldown      = errors.New("join request cooldown active")
	errOrgWorkspaceNotPublic       = errors.New("workspace is not public")
)

// AuthKeyMaxTTL is `AUTH_KEY_MAX_TTL_SECONDS` (`packages/protocol/src/relay.ts:564`): 30 days.
//
// An auth key is a bearer secret handed over out of band, so "expiring" has to be a property of the
// credential rather than of the minter's good intentions. The bound applies to the operator's
// configured fallback as well as to a requested TTL -- see mintAuthKey.
const AuthKeyMaxTTL = 30 * 24 * time.Hour

// DefaultInviteTTL is `server.ts`'s literal `inviteTtlMs: 15 * 60 * 1000`.
//
// A constant rather than an environment variable, because the relay has none: the value is passed
// at the one construction site. An operator who wants a different one sets OrgRoutes.InviteTTL.
const DefaultInviteTTL = 15 * time.Minute

// --- registration -------------------------------------------------------------------------------

type orgWriteHandlers struct {
	routes *OrgRoutes
}

// registerOrgWrites mounts the mutating routes, or refuses them.
//
// Registered either way, never left out, for the reason registerRecoveryWrites gives: 404 is a
// meaningful answer on some of these paths and 501 cannot be misread as one. All of them are behind
// RequireUser on both branches **except** `POST /enroll/machine`, whose admission rule is its own
// (see enrollMachine) -- so an anonymous `POST /workspaces` answers 401 whether or not a writer is
// configured.
func registerOrgWrites(mux *http.ServeMux, routes *OrgRoutes) {
	handlers := &orgWriteHandlers{routes: routes}
	guarded := func(pattern string, handler http.HandlerFunc) {
		mux.Handle(pattern, routes.Verifier.RequireUser(handler))
	}

	// `POST /invites` is a tombstone rather than a write: it touches no table, so it is served
	// whether or not this deployment holds the generation. Its 410 is still behind the 401 and the
	// 400, which is the observable the matrix records.
	guarded("POST /invites", handlers.tombstonedInvite)

	if routes.Writes == nil {
		for _, pattern := range orgWritePatterns {
			guarded(pattern, notServedHere)
		}
		mux.HandleFunc("POST /enroll/machine", notServedHere)
		return
	}

	guarded("POST /workspaces", handlers.createWorkspace)
	guarded("PATCH /workspaces/{id}", handlers.renameWorkspace)
	guarded("DELETE /workspaces/{id}", handlers.deleteWorkspace)
	guarded("PUT /workspaces/{id}/archive-settings", handlers.updateArchiveSettings)
	guarded("POST /workspaces/{id}/members", handlers.addWorkspaceMember)
	guarded("PATCH /workspaces/{id}/members/{userId}", handlers.setWorkspaceMemberRole)
	guarded("DELETE /workspaces/{id}/members/{userId}", handlers.removeWorkspaceMember)
	guarded("POST /workspaces/{id}/projects", handlers.createProject)
	guarded("PATCH /projects/{id}", handlers.renameProject)
	guarded("DELETE /projects/{id}", handlers.deleteProject)
	guarded("POST /projects/{id}/members", handlers.addProjectMember)
	guarded("PATCH /projects/{id}/members/{userId}", handlers.setProjectMemberRole)
	guarded("DELETE /projects/{id}/members/{userId}", handlers.removeProjectMember)
	guarded("POST /projects/{id}/transfer-ownership", handlers.transferProjectOwnership)
	guarded("POST /projects/{id}/checkouts", handlers.createCheckout)
	guarded("DELETE /checkouts/{id}", handlers.deleteCheckout)
	guarded("POST /workspaces/{id}/invites", handlers.createInvite)
	guarded("POST /workspaces/{id}/invite-links", handlers.createInviteLink)
	guarded("DELETE /workspaces/{id}/invite-links/{linkId}", handlers.revokeInviteLink)
	guarded("POST /invites/workspace/consume", handlers.consumeInvite)
	guarded("POST /workspaces/{id}/invitations", handlers.createInvitation)
	guarded("POST /invitations/{id}/accept", handlers.acceptInvitation)
	guarded("POST /invitations/{id}/decline", handlers.declineInvitation)
	guarded("POST /workspaces/{id}/join-requests", handlers.createJoinRequest)
	guarded("PATCH /workspaces/{id}/join-requests/{userId}", handlers.decideJoinRequest)
	guarded("POST /workspaces/{id}/auth-keys", handlers.createAuthKey)
	guarded("DELETE /workspaces/{id}/auth-keys/{keyId}", handlers.revokeAuthKey)
	guarded("PUT /users/me/selection-memory", handlers.putSelectionMemory)
	mux.HandleFunc("POST /enroll/machine", handlers.enrollMachine)
}

// orgWritePatterns is the authenticated half, in one place so the served and the refused
// registrations cannot disagree about which paths exist.
var orgWritePatterns = []string{
	"POST /workspaces",
	"PATCH /workspaces/{id}",
	"DELETE /workspaces/{id}",
	"PUT /workspaces/{id}/archive-settings",
	"POST /workspaces/{id}/members",
	"PATCH /workspaces/{id}/members/{userId}",
	"DELETE /workspaces/{id}/members/{userId}",
	"POST /workspaces/{id}/projects",
	"PATCH /projects/{id}",
	"DELETE /projects/{id}",
	"POST /projects/{id}/members",
	"PATCH /projects/{id}/members/{userId}",
	"DELETE /projects/{id}/members/{userId}",
	"POST /projects/{id}/transfer-ownership",
	"POST /projects/{id}/checkouts",
	"DELETE /checkouts/{id}",
	"POST /workspaces/{id}/invites",
	"POST /workspaces/{id}/invite-links",
	"DELETE /workspaces/{id}/invite-links/{linkId}",
	"POST /invites/workspace/consume",
	"POST /workspaces/{id}/invitations",
	"POST /invitations/{id}/accept",
	"POST /invitations/{id}/decline",
	"POST /workspaces/{id}/join-requests",
	"PATCH /workspaces/{id}/join-requests/{userId}",
	"POST /workspaces/{id}/auth-keys",
	"DELETE /workspaces/{id}/auth-keys/{keyId}",
	"PUT /users/me/selection-memory",
}

// write runs one gated write transaction and maps its outcome onto a response.
//
// The refusal branch answers notServedHere -- the *same function* an unconfigured deployment's
// routes are registered with -- so the two cannot drift into distinguishable responses.
func (h *orgWriteHandlers) write(w http.ResponseWriter, r *http.Request,
	fn func(context.Context, *org.Session) error, onSuccess func()) {
	err := h.routes.Writes.Do(r.Context(), fn)

	switch {
	case err == nil:
		onSuccess()
	case errors.Is(err, errOrgConceal):
		conceal(w)
	case errors.Is(err, errOrgBadRequest):
		writeBadRequest(w)
	case errors.Is(err, errOrgOwnerTarget):
		writeForbiddenConflict(w)
	case errors.Is(err, errOrgWorkspaceHasMachines):
		writeWorkspaceHasMachines(w)
	case errors.Is(err, errOrgMachineNotInScope):
		writeMachineNotInWorkspace(w)
	case errors.Is(err, errOrgUserNotInWorkspace):
		writeUserNotInWorkspace(w)
	case errors.Is(err, errOrgInvalidInvite):
		writeInvalidInvite(w)
	case errors.Is(err, errOrgInvalidAuthKey):
		writeInvalidAuthKey(w)
	case errors.Is(err, errOrgKeyAlreadyEnrolled):
		writeKeyAlreadyEnrolled(w)
	case errors.Is(err, errOrgStorageUnconfigured):
		writeStorageUnconfigured(w)
	case errors.Is(err, errOrgEncryptedToRawForbidden):
		writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error()})
	case errors.Is(err, errOrgKeyRequiresPublicKey):
		writeOrgKeyRequiresPublicKey(w)
	case errors.Is(err, errOrgPrivateCannotBePublic):
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
	case errors.As(err, new(*trustedConsentRequiredError)):
		var consent *trustedConsentRequiredError
		_ = errors.As(err, &consent)
		writeTrustedConsentRequired(w, consent)
	case errors.Is(err, errOrgNotFound):
		writeNotFound(w)
	case errors.Is(err, errOrgKeyProofRequired), errors.Is(err, errOrgKeyProofInvalid):
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
	case errors.Is(err, errOrgPublicWorkspacesDisabled):
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
	case errors.Is(err, errOrgAlreadyMember), errors.Is(err, errOrgDuplicateInvitation),
		errors.Is(err, errOrgDuplicateJoinRequest), errors.Is(err, errOrgWorkspaceNotPublic):
		writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error()})
	case errors.Is(err, errOrgJoinRequestCooldown):
		writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": err.Error()})
	case errors.As(err, new(*machineQuotaError)):
		var quota *machineQuotaError
		_ = errors.As(err, &quota)
		writeMachineQuotaExceeded(w, quota.limit)
	case errors.Is(err, errSelectionMemoryTooLarge):
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": err.Error()})
	case errors.Is(err, org.ErrSelectionMemoryConflict):
		var conflict *org.SelectionMemoryConflictError
		_ = errors.As(err, &conflict)
		if conflict != nil && conflict.Current != nil {
			ts := formatSelectionMemoryTimestamp(conflict.Current.UpdatedAt)
			writeJSON(w, http.StatusConflict, selectionMemoryConflictResponse{
				Error:     org.ErrSelectionMemoryConflict.Error(),
				Version:   conflict.Current.Version,
				State:     conflict.Current.State,
				UpdatedAt: &ts,
			})
		} else {
			writeJSON(w, http.StatusConflict, selectionMemoryConflictResponse{
				Error:     org.ErrSelectionMemoryConflict.Error(),
				Version:   selectionMemorySchemaVersion,
				State:     json.RawMessage(`{"projects":{},"machines":{},"sessions":{}}`),
				UpdatedAt: nil,
			})
		}
	case errors.Is(err, org.ErrCheckoutFolderHeld):
		// The one outcome that travels as a store error rather than as a route sentinel, because
		// the body carries fields only the store can fill. `errors.As` may leave `held` nil -- the
		// sentinel can arrive bare from SetCheckoutDaemonProjectID -- and the writer handles that.
		var held *org.CheckoutHeldError
		_ = errors.As(err, &held)
		writeFolderAlreadyCheckedOut(w, held)
	default:
		// A driver error, a failed commit, a missing generation row, an entropy failure. Fixed
		// string with no detail: a driver error quotes the statement and sometimes the connection
		// string.
		writeInternalError(w)
	}
}

// events returns the sink, or a sink that drops. See OrgEventSink for what a nil one costs.
func (h *orgWriteHandlers) events() OrgEventSink {
	if h.routes.Events == nil {
		return droppedEvents{}
	}
	return h.routes.Events
}

type droppedEvents struct{}

func (droppedEvents) Org(context.Context, OrgEvent, []string)      {}
func (droppedEvents) Share(context.Context, MachineShare)          {}
func (droppedEvents) ShareRevoked(context.Context, string, string) {}

// inviteTTL is the configured lifetime, or the relay's literal.
func (h *orgWriteHandlers) inviteTTL() time.Duration {
	if h.routes.InviteTTL <= 0 {
		return DefaultInviteTTL
	}
	return h.routes.InviteTTL
}

func (h *orgWriteHandlers) now() time.Time {
	if h.routes.Now != nil {
		return h.routes.Now()
	}
	return time.Now()
}

// --- request bodies -----------------------------------------------------------------------------
//
// Transcribed from packages/protocol/src/relay.ts. Each type is read by its own decoder rather than
// by its `json:` tags, which are descriptive only -- see requestbody.go. The `role` members are the
// place that matters most: `{"role":"member","ROLE":"owner"}` decodes to `owner` through
// `encoding/json` and to `member` through zod, so a struct decode behind a clamp written as
// `if role == "owner"` would pass the clamp and execute the escalation (issue #105).

type nameRequest struct {
	Name string `json:"name"`
}

// decodeNameRequest is `WorkspaceUpdateRequest` and `OrgProjectCreateRequest` -- two schemas that
// are the same `z.object({ name: z.string().min(1) })` -- and the project *rename* body, which is that same shape and has no zod twin because
// `PATCH /projects/{id}` had no relay predecessor.
//
// `min(1)` and **no trim**: `"   "` is a valid name to the three routes that have a zod twin. That
// is zod's behaviour rather than an oversight here, and it is left alone deliberately -- trimming in
// `valid()` would silently change what `POST /workspaces`, `PATCH /workspaces/{id}` and
// `POST /workspaces/{id}/projects` accept, which is behaviour `org.routes.test.ts` pins on the relay.
// renameProject adds the trim **at its own site** for exactly that reason; see it.
func decodeNameRequest(raw []byte) (nameRequest, error) {
	return decodeObject(raw, func(r reader) nameRequest {
		return nameRequest{Name: r.str("name")}
	})
}

func (b nameRequest) valid() bool { return b.Name != "" }

type workspaceCreateRequest struct {
	Name      string
	TrustMode *string
}

// decodeWorkspaceCreateRequest is `WorkspaceCreateRequest`: decodeNameRequest's name rule, plus an
// optional `trustMode`.
func decodeWorkspaceCreateRequest(raw []byte) (workspaceCreateRequest, error) {
	return decodeObject(raw, func(r reader) workspaceCreateRequest {
		return workspaceCreateRequest{Name: r.str("name"), TrustMode: r.optionalStr("trustMode", 1)}
	})
}

// valid is the schema: a non-empty name, and a valid `WorkspaceTrustMode` if a trust mode is given.
func (b workspaceCreateRequest) valid() bool {
	if b.Name == "" {
		return false
	}
	if b.TrustMode != nil {
		switch org.TrustMode(*b.TrustMode) {
		case org.TrustModeTrusted, org.TrustModePrivate:
		default:
			return false
		}
	}
	return true
}

// trustMode returns the requested trust mode, defaulting to `trusted` when omitted.
func (b workspaceCreateRequest) trustMode() org.TrustMode {
	if b.TrustMode != nil && org.TrustMode(*b.TrustMode) == org.TrustModePrivate {
		return org.TrustModePrivate
	}
	return org.TrustModeTrusted
}

type workspaceMemberRequest struct {
	UserID string `json:"userId"`
	Role   string `json:"role"`
}

// decodeWorkspaceMemberRequest is `WorkspaceMemberRequest`: `role` is the **full** `WorkspaceRole`
// here, `owner` included, and the handler clamps it separately with a 400.
//
// That is a different rule from `RedeemableRole` even though it forbids the same value: this one
// lives in the handler, runs *before* the role check, and coexists with a 409 for an existing owner
// target. See addWorkspaceMember.
func decodeWorkspaceMemberRequest(raw []byte) (workspaceMemberRequest, error) {
	return decodeObject(raw, func(r reader) workspaceMemberRequest {
		return workspaceMemberRequest{UserID: r.str("userId"), Role: r.str("role")}
	})
}

// valid checks the enum membership zod's `z.enum` performs. A role outside the four-value
// vocabulary is a 400, not a stored row: every `role` column is free `text`, so an unchecked write
// would put an unresolvable role into the lattice.
func (b workspaceMemberRequest) valid() bool { return b.UserID != "" && isWorkspaceRole(b.Role) }

type roleOnlyRequest struct {
	Role string `json:"role"`
}

// decodeRoleOnlyRequest is `WorkspaceMemberRequest.pick({ role: true })`, the PATCH body.
func decodeRoleOnlyRequest(raw []byte) (roleOnlyRequest, error) {
	return decodeObject(raw, func(r reader) roleOnlyRequest {
		return roleOnlyRequest{Role: r.str("role")}
	})
}

func (b roleOnlyRequest) valid() bool { return isWorkspaceRole(b.Role) }

type projectMemberRequest struct {
	UserID string `json:"userId"`
	Role   string `json:"role"`
}

// decodeProjectMemberRequest is `OrgProjectMemberRequest`: `role` is **`RedeemableRole`**, so
// `owner` fails the schema here rather than being clamped by the handler (issue #102).
//
// The difference from the workspace-member body is observable in check order: an `owner` role is a
// 400 on both, but here it is refused by the decoder and there by a handler line that runs before
// the role check. Both land in the same place today; stating which rule is which is what keeps a
// later edit from moving one of them.
func decodeProjectMemberRequest(raw []byte) (projectMemberRequest, error) {
	return decodeObject(raw, func(r reader) projectMemberRequest {
		return projectMemberRequest{UserID: r.str("userId"), Role: r.str("role")}
	})
}

func (b projectMemberRequest) valid() bool { return b.UserID != "" && isRedeemableRole(b.Role) }

func (b roleOnlyRequest) validRedeemable() bool { return isRedeemableRole(b.Role) }

type checkoutCreateRequest struct {
	MachineID       string  `json:"machineId"`
	Path            string  `json:"path"`
	DaemonProjectID *string `json:"daemonProjectId"`
}

// decodeCheckoutCreateRequest is `CheckoutCreateRequest`. `daemonProjectId` is
// `z.string().min(1).optional()`, so an explicit `null` and an empty string are both 400 -- which
// is why it is read through optionalStr rather than as a plain member.
func decodeCheckoutCreateRequest(raw []byte) (checkoutCreateRequest, error) {
	return decodeObject(raw, func(r reader) checkoutCreateRequest {
		return checkoutCreateRequest{
			MachineID:       r.str("machineId"),
			Path:            r.str("path"),
			DaemonProjectID: r.optionalStr("daemonProjectId", 1),
		}
	})
}

func (b checkoutCreateRequest) valid() bool { return b.MachineID != "" && b.Path != "" }

type inviteCreateRequest struct {
	Role string `json:"role"`
}

// decodeInviteCreateRequest is `WorkspaceInviteRequest`: `RedeemableRole.default("member")`.
//
// The default is applied to an **absent** member only. `{"role":null}` is a schema failure to zod
// and must not read as the default, which is what optionalStr gives.
func decodeInviteCreateRequest(raw []byte) (inviteCreateRequest, error) {
	return decodeObject(raw, func(r reader) inviteCreateRequest {
		body := inviteCreateRequest{Role: string(org.RoleMember)}
		if role := r.optionalStr("role", 1); role != nil {
			body.Role = *role
		}
		return body
	})
}

func (b inviteCreateRequest) valid() bool { return isRedeemableRole(b.Role) }

type inviteConsumeRequest struct {
	Code string `json:"code"`
}

func decodeInviteConsumeRequest(raw []byte) (inviteConsumeRequest, error) {
	return decodeObject(raw, func(r reader) inviteConsumeRequest {
		return inviteConsumeRequest{Code: r.str("code")}
	})
}

func (b inviteConsumeRequest) valid() bool { return b.Code != "" }

type inviteKindRequest struct {
	Kind string `json:"kind"`
}

func decodeInviteKindRequest(raw []byte) (inviteKindRequest, error) {
	return decodeObject(raw, func(r reader) inviteKindRequest {
		return inviteKindRequest{Kind: r.str("kind")}
	})
}

func (b inviteKindRequest) valid() bool { return b.Kind == "user" || b.Kind == "machine" }

type authKeyCreateRequest struct {
	Name       string   `json:"name"`
	Role       string   `json:"role"`
	MaxUses    int      `json:"maxUses"`
	TTLSeconds *jsonInt `json:"ttlSeconds"`
}

// decodeAuthKeyCreateRequest is `AuthKeyCreateRequest`, and it carries three of matrix class 13's
// four schema-level privilege bounds:
//
//   - `role` is `AuthKeyRole = RedeemableRole`, so `owner` is a 400 and never a stored key.
//   - `maxUses` is `.int().nonnegative().max(INT32_MAX).default(1)`. The upper bound is jsonInt's,
//     which refuses anything outside `integer` -- past it the relay's insert 500s instead of 400ing.
//   - `ttlSeconds` is `.int().positive().max(AUTH_KEY_MAX_TTL_SECONDS).optional()`.
//
// None of them was ever visible in `app.ts`.
func decodeAuthKeyCreateRequest(raw []byte) (authKeyCreateRequest, error) {
	return decodeObject(raw, func(r reader) authKeyCreateRequest {
		body := authKeyCreateRequest{
			Name:    r.str("name"),
			Role:    string(org.RoleMember),
			MaxUses: 1,
		}
		if role := r.optionalStr("role", 1); role != nil {
			body.Role = *role
		}
		if maxUses := r.optionalInteger("maxUses"); maxUses != nil {
			body.MaxUses = int(*maxUses)
		}
		body.TTLSeconds = r.optionalInteger("ttlSeconds")
		return body
	})
}

func (b authKeyCreateRequest) valid() bool {
	if b.Name == "" || !isRedeemableRole(b.Role) || b.MaxUses < 0 {
		return false
	}
	if b.TTLSeconds != nil {
		seconds := int64(*b.TTLSeconds)
		if seconds <= 0 || seconds > int64(AuthKeyMaxTTL/time.Second) {
			return false
		}
	}
	return true
}

type enrollMachineRequest struct {
	AuthKey   string `json:"authKey"`
	PublicKey string `json:"publicKey"`
	Name      string `json:"name"`
	// Proof is the optional proof of possession of PublicKey (#995 §2), over the
	// `enroll-machine` key-binding transcript.
	Proof *keyProof
	// RequirePrivate causes `POST /enroll/machine` to answer 409 before spending `AuthKey` if the
	// target workspace is not `private` (#981).
	RequirePrivate bool
}

func decodeEnrollMachineRequest(raw []byte) (enrollMachineRequest, error) {
	return decodeObject(raw, func(r reader) enrollMachineRequest {
		req := enrollMachineRequest{
			AuthKey:   r.str("authKey"),
			PublicKey: r.str("publicKey"),
			Name:      r.str("name"),
			Proof:     r.optionalKeyProof("proof"),
		}
		if rp := r.optionalBool("requirePrivate"); rp != nil {
			req.RequirePrivate = *rp
		}
		return req
	})
}

func (b enrollMachineRequest) valid() bool {
	return b.AuthKey != "" && b.PublicKey != "" && b.Name != ""
}

type archiveSettingsRequest struct {
	ArchiveEnabled       *bool
	ArchiveMode          *string
	ArchiveRetentionDays *jsonInt
	ArchiveQuotaBytes    *jsonInt
	RecoveryMode         *string
	OrgRecoveryPublicKey *string
	ClearOrgRecoveryKey  bool
}

// decodeArchiveSettingsRequest is `WorkspaceArchiveSettingsRequest`.
//
// Every member is optional, and `orgRecoveryPublicKey` is the one genuine tri-state on this
// service: absent leaves the value alone, `null` clears it, a string sets it. Collapsing null onto
// absent would make the request that turns org recovery off do nothing at all.
func decodeArchiveSettingsRequest(raw []byte) (archiveSettingsRequest, error) {
	return decodeObject(raw, func(r reader) archiveSettingsRequest {
		body := archiveSettingsRequest{
			ArchiveEnabled:       r.optionalBool("archiveEnabled"),
			ArchiveMode:          r.optionalStr("archiveMode", 1),
			ArchiveRetentionDays: r.optionalInteger("archiveRetentionDays"),
			ArchiveQuotaBytes:    r.optionalInteger("archiveQuotaBytes"),
			RecoveryMode:         r.optionalStr("recoveryMode", 1),
		}
		body.OrgRecoveryPublicKey, body.ClearOrgRecoveryKey = r.nullableStr("orgRecoveryPublicKey", 1)
		return body
	})
}

func (b archiveSettingsRequest) valid() bool {
	if b.ArchiveRetentionDays != nil && *b.ArchiveRetentionDays < 0 {
		return false
	}
	if b.ArchiveQuotaBytes != nil && *b.ArchiveQuotaBytes < 0 {
		return false
	}
	if b.ArchiveMode != nil {
		switch org.ArchiveMode(*b.ArchiveMode) {
		case org.ArchiveModeRaw, org.ArchiveModeEncrypted:
		default:
			return false
		}
	}
	if b.RecoveryMode != nil {
		switch *b.RecoveryMode {
		case "none", "guardians", "org-key":
		default:
			return false
		}
	}
	return true
}

// isWorkspaceRole is `WorkspaceRole`'s `z.enum`. isRedeemableRole is `RedeemableRole`, the same
// enum minus `owner` -- and it is `WorkspaceRole.exclude(["owner"])` rather than `!= "owner"`, so a
// role outside the vocabulary is refused too. See org.IsRedeemable for why that difference is the
// whole rule.
func isWorkspaceRole(role string) bool {
	switch org.Role(role) {
	case org.RoleOwner, org.RoleAdmin, org.RoleMember, org.RoleViewer:
		return true
	}
	return false
}

func isRedeemableRole(role string) bool { return org.IsRedeemable(org.Role(role)) }

// --- workspaces ---------------------------------------------------------------------------------

// createWorkspace reproduces `POST /workspaces` (app.ts:816).
//
// No capability at all: any authenticated user may create any number of workspaces. The creator's
// `owner` membership is written by the store in the same transaction -- a workspace without it is
// one nobody can rename, delete or add anyone to.
//
// `trustMode` defaults to `trusted`; `private` creates a zero-trust, E2E-encrypted workspace
// (DESIGN.md §10, issue #981).
func (h *orgWriteHandlers) createWorkspace(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	body, parseErr := decodeBody(r, decodeWorkspaceCreateRequest)

	var response workspaceInfoResponse
	var audience []string
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		if parseErr != nil || !body.valid() {
			return errOrgBadRequest
		}
		workspace, err := session.CreateWorkspaceWithTrustMode(ctx, body.Name, principal.ID, body.trustMode())
		if err != nil {
			return err
		}
		response = toWorkspaceInfo(workspace, org.RoleOwner)
		audience = []string{principal.ID}
		return nil
	}, func() {
		h.events().Org(r.Context(),
			OrgEvent{Change: orgWorkspaceCreated, WorkspaceID: response.WorkspaceID}, audience)
		writeJSON(w, http.StatusOK, response)
	})
}

// renameWorkspace reproduces `PATCH /workspaces/{id}` (app.ts:894): `canManage`.
//
// The body is parsed before the role is resolved, matching the relay, so a malformed body is a 400
// to authorized and unauthorized callers alike -- which is the absence of an oracle rather than an
// ordering accident.
func (h *orgWriteHandlers) renameWorkspace(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID := r.PathValue("id")
	body, parseErr := decodeBody(r, decodeWorkspaceUpdateRequest)

	var response workspaceInfoResponse
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		if parseErr != nil || !body.valid() {
			return errOrgBadRequest
		}
		if body.wantsPublic() && !h.routes.AllowPublicWorkspaces {
			return errOrgPublicWorkspacesDisabled
		}
		role, err := requireManage(ctx, session, principal.ID, org.RoleScope{WorkspaceID: workspaceID})
		if err != nil {
			return err
		}
		if body.wantsPublic() {
			existing, err := session.FindWorkspace(ctx, workspaceID)
			if errors.Is(err, org.ErrNotFound) {
				return errOrgConceal
			}
			if err != nil {
				return err
			}
			if existing.TrustMode == org.TrustModePrivate {
				return errOrgPrivateCannotBePublic
			}
		}
		update := org.WorkspaceUpdate{
			Name:             body.Name,
			Description:      body.Description,
			ClearDescription: body.ClearDescription,
		}
		if body.Visibility != nil {
			vis := org.Visibility(*body.Visibility)
			update.Visibility = &vis
		}
		workspace, err := session.UpdateWorkspace(ctx, workspaceID, update)
		if errors.Is(err, org.ErrNotFound) {
			return errOrgConceal
		}
		if err != nil {
			return err
		}
		response = toWorkspaceInfo(workspace, role)
		return nil
	}, func() { writeJSON(w, http.StatusOK, response) })
}

// deleteWorkspace reproduces `DELETE /workspaces/{id}` (app.ts:919): `canManage`, and a 409 while
// any machine remains.
//
// # The 409 is a guard the store does not have, and the audience is captured before the delete
//
// `deleteWorkspace` would happily null out every `machine.workspaceId`, silently orphaning the
// fleet, so "refuse while machines remain" is the handler's and is checked on the write's own
// transaction -- through Session, so a machine cannot be enrolled into the workspace between the
// check and the cascade.
//
// The member list is read *before* the delete for the obvious reason: afterwards there is nobody
// left to tell.
func (h *orgWriteHandlers) deleteWorkspace(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID := r.PathValue("id")

	var audience []string
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		if _, err := requireManage(ctx, session, principal.ID, org.RoleScope{WorkspaceID: workspaceID}); err != nil {
			return err
		}
		machines, err := session.ListMachinesInWorkspace(ctx, workspaceID)
		if err != nil {
			return err
		}
		if len(machines) > 0 {
			return errOrgWorkspaceHasMachines
		}
		userIDs, err := session.ListWorkspaceMemberIDs(ctx, workspaceID)
		if err != nil {
			return err
		}
		switch err := session.DeleteWorkspace(ctx, workspaceID); {
		case err == nil:
		case errors.Is(err, org.ErrNotFound):
			return errOrgConceal
		case errors.Is(err, org.ErrWorkspaceInUse):
			// A divergence from the relay, which answers 500 here: `SessionArchive` and
			// `OrgRecoveryShare` are `ON DELETE RESTRICT`, so the cascade raises 23503. Answered
			// as the 409 the route already gives for machines, which is the same shape of refusal
			// -- "something worth keeping still references this". See org.DeleteWorkspace.
			return errOrgWorkspaceHasMachines
		default:
			return err
		}
		audience = userIDs
		return nil
	}, func() {
		h.events().Org(r.Context(),
			OrgEvent{Change: orgWorkspaceRemoved, WorkspaceID: workspaceID}, audience)
		writeOK(w)
	})
}

// updateArchiveSettings reproduces `PUT /workspaces/{id}/archive-settings`
// (`archive/routes.ts:234`): `canManage`.
//
// # This route's concealment changed, and the matrix records it
//
// It answered **403** where all ten other `/workspaces/{id}*` routes answer 401, which made
// "authenticated and refused" distinguishable here and nowhere else. Issue #104 item 3 unified it
// to 401 for this route only -- the archive's own routes keep 403/404, because they are addressed
// by session or chunk id, which the caller already holds. The port reproduces the *fixed*
// behaviour, and the 404s below are reachable only by a caller who has already passed `canManage`,
// so they disclose nothing a member does not already know.
//
// The org-key rule is evaluated against the **merged** next state, not against the request: a
// request that only sets `recoveryMode: "org-key"` on a workspace that already has a key is valid,
// and one that clears the key while leaving the mode alone is not.
func (h *orgWriteHandlers) updateArchiveSettings(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID := r.PathValue("id")
	body, parseErr := decodeBody(r, decodeArchiveSettingsRequest)

	var response archiveSettingsResponse
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		if parseErr != nil || !body.valid() {
			return errOrgBadRequest
		}
		// The schema's own `superRefine` fires when the *request* says `org-key` with no key on
		// it, and reports a distinct message; reproduced as a distinct 400 body before the role
		// check, exactly where zod put it.
		if body.RecoveryMode != nil && *body.RecoveryMode == "org-key" &&
			(body.OrgRecoveryPublicKey == nil || strings.TrimSpace(*body.OrgRecoveryPublicKey) == "") {
			return errOrgKeyRequiresPublicKey
		}
		if _, err := requireManage(ctx, session, principal.ID, org.RoleScope{WorkspaceID: workspaceID}); err != nil {
			return err
		}
		if body.ArchiveEnabled != nil && *body.ArchiveEnabled && !h.routes.ArchiveConfigured {
			return errOrgStorageUnconfigured
		}
		current, err := session.FindWorkspace(ctx, workspaceID)
		if errors.Is(err, org.ErrNotFound) {
			return errOrgNotFound
		}
		if err != nil {
			return err
		}

		nextMode := current.RecoveryMode
		if body.RecoveryMode != nil {
			nextMode = *body.RecoveryMode
		}
		if nextMode == "" {
			nextMode = "none"
		}
		nextKey := ""
		if current.OrgRecoveryPublicKey.Valid {
			nextKey = current.OrgRecoveryPublicKey.String
		}
		if body.ClearOrgRecoveryKey {
			nextKey = ""
		} else if body.OrgRecoveryPublicKey != nil {
			nextKey = *body.OrgRecoveryPublicKey
		}
		if nextMode == "org-key" && strings.TrimSpace(nextKey) == "" {
			return errOrgKeyRequiresPublicKey
		}

		// Issue #169 §4.2: `encrypted -> raw` is refused as a product policy (409). A workspace
		// already running in encrypted mode, or one that already holds sealed archives from a
		// previous encrypted run, may not flip to raw because its sealed history would stay
		// unreadable without the original grants under a setting claiming "raw".
		if body.ArchiveMode != nil && org.ArchiveMode(*body.ArchiveMode) == org.ArchiveModeRaw {
			if current.ArchiveEnabled && current.ArchiveMode == org.ArchiveModeEncrypted {
				return errOrgEncryptedToRawForbidden
			}
			hasSealed, err := session.WorkspaceHasSealedArchives(ctx, workspaceID)
			if err != nil {
				return err
			}
			if hasSealed {
				return errOrgEncryptedToRawForbidden
			}
		}

		settings := org.ArchiveSettings{
			ArchiveEnabled:            body.ArchiveEnabled,
			RecoveryMode:              body.RecoveryMode,
			OrgRecoveryPublicKey:      body.OrgRecoveryPublicKey,
			ClearOrgRecoveryPublicKey: body.ClearOrgRecoveryKey,
		}
		if body.ArchiveMode != nil {
			mode := org.ArchiveMode(*body.ArchiveMode)
			settings.ArchiveMode = &mode
		}
		if body.ArchiveRetentionDays != nil {
			days := int(*body.ArchiveRetentionDays)
			settings.ArchiveRetentionDays = &days
		}
		if body.ArchiveQuotaBytes != nil {
			quota := int64(*body.ArchiveQuotaBytes)
			settings.ArchiveQuotaBytes = &quota
		}
		updated, err := session.UpdateWorkspaceArchiveSettings(ctx, workspaceID, settings)
		if errors.Is(err, org.ErrNotFound) {
			return errOrgNotFound
		}
		if err != nil {
			return err
		}
		response = toArchiveSettings(updated, h.routes.ArchiveConfigured)
		return nil
	}, func() { writeJSON(w, http.StatusOK, response) })
}

// archiveSettingsResponse is the body `archive/routes.ts:270` returns -- note `id`, not
// `workspaceId`, and the nulls the relay coalesces.
type archiveSettingsResponse struct {
	ID                   string  `json:"id"`
	Name                 string  `json:"name"`
	ArchiveEnabled       bool    `json:"archiveEnabled"`
	ArchiveMode          string  `json:"archiveMode"`
	ArchiveRetentionDays int     `json:"archiveRetentionDays"`
	ArchiveQuotaBytes    int64   `json:"archiveQuotaBytes"`
	RecoveryMode         string  `json:"recoveryMode"`
	OrgRecoveryPublicKey *string `json:"orgRecoveryPublicKey"`
	StorageConfigured    bool    `json:"storageConfigured"`
}

func toArchiveSettings(workspace org.Workspace, storageConfigured bool) archiveSettingsResponse {
	mode := workspace.ArchiveMode
	if mode == "" {
		mode = org.ArchiveModeEncrypted
	}
	body := archiveSettingsResponse{
		ID:                   workspace.ID,
		Name:                 workspace.Name,
		ArchiveEnabled:       workspace.ArchiveEnabled,
		ArchiveMode:          string(mode),
		ArchiveRetentionDays: workspace.ArchiveRetentionDays,
		ArchiveQuotaBytes:    workspace.ArchiveQuotaBytes,
		RecoveryMode:         workspace.RecoveryMode,
		StorageConfigured:    storageConfigured,
	}
	if body.RecoveryMode == "" {
		body.RecoveryMode = "none"
	}
	if workspace.OrgRecoveryPublicKey.Valid {
		key := workspace.OrgRecoveryPublicKey.String
		body.OrgRecoveryPublicKey = &key
	}
	return body
}

// --- workspace members --------------------------------------------------------------------------

// addWorkspaceMember reproduces `POST /workspaces/{id}/members` (app.ts:969): `canManage`.
//
// Five rules in the relay's order, and the order is observable:
//
//  1. `role === "owner"` in the body is a **400 before the role check**, so it answers the same to
//     a manager and to a stranger.
//  2. `canManage` on the workspace, concealed.
//  3. The target must be a real user -- 400.
//  4. An existing `owner` target is a **409 with a `forbidden` body**.
//  5. The upsert **overwrites** an existing role, unlike the redemption paths.
//
// The fan-out is a `share` per machine in the workspace (only when the target has a public key) and
// one `member.changed` naming the target alone.
func (h *orgWriteHandlers) addWorkspaceMember(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID := r.PathValue("id")
	body, parseErr := decodeBody(r, decodeWorkspaceMemberRequest)

	var response memberInfoResponse
	var fanout memberFanout
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		if parseErr != nil || !body.valid() || body.Role == string(org.RoleOwner) {
			return errOrgBadRequest
		}
		member, shares, err := h.setWorkspaceMember(ctx, session, principal.ID, workspaceID,
			body.UserID, org.Role(body.Role))
		if err != nil {
			return err
		}
		response, fanout = member, shares
		return nil
	}, func() {
		h.emitMemberChange(r.Context(), workspaceID, response.UserID, fanout)
		writeJSON(w, http.StatusOK, response)
	})
}

// setWorkspaceMemberRole reproduces `PATCH /workspaces/{id}/members/{userId}` (app.ts:1016).
//
// The same rules as POST plus one: the target must **already be a member**, and a target who is not
// is concealed (401, not 404) -- one of the non-obvious concealment cases §A.1 calls out.
func (h *orgWriteHandlers) setWorkspaceMemberRole(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID, targetID := r.PathValue("id"), r.PathValue("userId")
	body, parseErr := decodeBody(r, decodeRoleOnlyRequest)

	var response memberInfoResponse
	var fanout memberFanout
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		if parseErr != nil || !body.valid() || body.Role == string(org.RoleOwner) {
			return errOrgBadRequest
		}
		if _, err := requireManage(ctx, session, principal.ID, org.RoleScope{WorkspaceID: workspaceID}); err != nil {
			return err
		}
		// Ordered exactly as the relay: existing-member (401) before owner-target (409) before
		// target-exists (400). Moving the 400 earlier would tell a non-manager... nothing, since
		// they are already concealed -- but it would tell a *manager* that a user id exists
		// without saying whether they are in this workspace, which is the fact the 401 conceals.
		existing, err := session.FindWorkspaceMember(ctx, workspaceID, targetID)
		if errors.Is(err, org.ErrNotFound) {
			return errOrgConceal
		}
		if err != nil {
			return err
		}
		if existing == org.RoleOwner {
			return errOrgOwnerTarget
		}
		member, shares, err := h.writeWorkspaceMember(ctx, session, workspaceID, targetID, org.Role(body.Role))
		if err != nil {
			return err
		}
		response, fanout = member, shares
		return nil
	}, func() {
		h.emitMemberChange(r.Context(), workspaceID, targetID, fanout)
		writeJSON(w, http.StatusOK, response)
	})
}

// removeWorkspaceMember reproduces `DELETE /workspaces/{id}/members/{userId}` (app.ts:1066).
//
// # The event ordering is load-bearing and is stated in the relay's own comment
//
// `member.changed` is emitted **before** the machine fan-out, unlike POST and PATCH which emit it
// last. The row is already gone by then, so both halves of the revocation are owed; this one needs
// no further reads and must not be lost to a failure in the half that does. It is what re-derives
// the removed user's visibility rooms.
//
// The fan-out itself is issue #103's fix: for every machine in the workspace, the user's role is
// **re-derived** (an explicit `Share` or machine ownership can survive the removal) and the daemon
// is told either the surviving role or, when nothing survives, `share.revoked`. Without it the
// relay stopped routing this user's traffic while every daemon kept the role it was last told, with
// no mechanism that could retract it -- and the daemon treats that role as authoritative.
func (h *orgWriteHandlers) removeWorkspaceMember(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID, targetID := r.PathValue("id"), r.PathValue("userId")

	var surviving []MachineShare
	var revoked []string
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		surviving, revoked = nil, nil
		if _, err := requireManage(ctx, session, principal.ID, org.RoleScope{WorkspaceID: workspaceID}); err != nil {
			return err
		}
		existing, err := session.FindWorkspaceMember(ctx, workspaceID, targetID)
		if errors.Is(err, org.ErrNotFound) {
			return errOrgConceal
		}
		if err != nil {
			return err
		}
		if existing == org.RoleOwner {
			return errOrgOwnerTarget
		}
		if _, err := session.RemoveWorkspaceMember(ctx, workspaceID, targetID); err != nil {
			return err
		}

		// `emitDerivedMachineRole`, computed on the transaction that performed the removal so the
		// roles it derives are the post-removal ones.
		machines, err := session.ListMachinesInWorkspace(ctx, workspaceID)
		if err != nil {
			return err
		}
		target, err := session.FindUserByID(ctx, targetID)
		if err != nil && !errors.Is(err, org.ErrNotFound) {
			return err
		}
		for _, machine := range machines {
			if machine.OwnerUserID == targetID {
				// The owner of a machine keeps it, so there is nothing to tell its daemon.
				continue
			}
			role, err := org.EffectiveRole(ctx, session, targetID, org.RoleScope{MachineID: machine.ID})
			if err != nil {
				return err
			}
			if org.CanRead(role) && len(target.Devices) > 0 {
				surviving = append(surviving, MachineShare{
					MachineID:   machine.ID,
					UserID:      targetID,
					Role:        string(org.ToDaemonShareRole(role)),
					PublicKey:   target.PublicKey(),
					Devices:     target.Devices,
					DisplayName: target.DisplayName,
				})
				continue
			}
			revoked = append(revoked, machine.ID)
		}
		return nil
	}, func() {
		// Before the machine fan-out. See the doc comment.
		h.events().Org(r.Context(),
			OrgEvent{Change: orgMemberChanged, WorkspaceID: workspaceID}, []string{targetID})
		for _, share := range surviving {
			h.events().Share(r.Context(), share)
		}
		for _, machineID := range revoked {
			h.events().ShareRevoked(r.Context(), machineID, targetID)
		}
		writeOK(w)
	})
}

// setWorkspaceMember is the shared tail of POST: gate, target checks, write.
func (h *orgWriteHandlers) setWorkspaceMember(ctx context.Context, session *org.Session,
	callerID, workspaceID, targetID string, role org.Role) (memberInfoResponse, memberFanout, error) {
	if _, err := requireManage(ctx, session, callerID, org.RoleScope{WorkspaceID: workspaceID}); err != nil {
		return memberInfoResponse{}, memberFanout{}, err
	}
	if _, err := session.FindUserByID(ctx, targetID); errors.Is(err, org.ErrNotFound) {
		return memberInfoResponse{}, memberFanout{}, errOrgBadRequest
	} else if err != nil {
		return memberInfoResponse{}, memberFanout{}, err
	}
	existing, err := session.FindWorkspaceMember(ctx, workspaceID, targetID)
	switch {
	case err == nil && existing == org.RoleOwner:
		return memberInfoResponse{}, memberFanout{}, errOrgOwnerTarget
	case err != nil && !errors.Is(err, org.ErrNotFound):
		return memberInfoResponse{}, memberFanout{}, err
	}
	return h.writeWorkspaceMember(ctx, session, workspaceID, targetID, role)
}

// memberFanout is what a membership write has to tell the daemons: some machines grant this person
// a role and some do not.
//
// Both halves are needed because a machine's owner can set their grid to `none` for a role. Before
// the grid existed every machine in the workspace granted *something* -- `toDaemonShareRole`'s
// default is `collaborator` and it has no way to say "nothing" -- so one slice was enough.
type memberFanout struct {
	shares  []MachineShare
	revoked []string
}

// writeWorkspaceMember performs the upsert and computes the fan-out.
//
// The target is re-read after the write rather than before, because the display name and public key
// the daemons are told must be the ones committed alongside the role.
//
// # The role is derived per machine, not mapped once
//
// `ToDaemonShareRole(member.Role)` was one mapping applied to every machine in the workspace, which
// is exactly the hardcoding the per-machine role grid replaces: a member added after an owner set
// `member: none` would otherwise be announced to that machine as a `collaborator`. So this walks the
// same ladder the removal path walks, on the same transaction, and splits the result -- which also
// picks up any explicit grant or denial the person already holds on a particular machine.
func (h *orgWriteHandlers) writeWorkspaceMember(ctx context.Context, session *org.Session,
	workspaceID, targetID string, role org.Role) (memberInfoResponse, memberFanout, error) {
	machines, err := session.ListMachinesInWorkspace(ctx, workspaceID)
	if err != nil {
		return memberInfoResponse{}, memberFanout{}, err
	}
	// What this person could reach **before** the write, machine by machine.
	//
	// Read first, on the same transaction, because a revocation is only honest if there was
	// something to revoke. Deriving only afterwards and sending `share.revoked` for every machine
	// the new role cannot reach announces a retraction for somebody who never had access there --
	// on a grid set to `none`, that is every machine in the workspace every time a member is added.
	// The permission routes diff before against after for the same reason.
	had := make(map[string]bool, len(machines))
	for _, machine := range machines {
		if machine.OwnerUserID == targetID {
			continue
		}
		previous, err := org.EffectiveRole(ctx, session, targetID, org.RoleScope{MachineID: machine.ID})
		if err != nil {
			return memberInfoResponse{}, memberFanout{}, err
		}
		had[machine.ID] = org.CanRead(previous)
	}

	member, err := session.UpsertWorkspaceMember(ctx, workspaceID, targetID, role)
	if err != nil {
		return memberInfoResponse{}, memberFanout{}, err
	}
	target, err := session.FindUserByID(ctx, targetID)
	if err != nil {
		return memberInfoResponse{}, memberFanout{}, err
	}
	var fanout memberFanout
	for _, machine := range machines {
		if machine.OwnerUserID == targetID {
			// A machine's owner keeps it whatever their workspace role becomes, so its daemon has
			// nothing to be told.
			continue
		}
		derived, err := org.EffectiveRole(ctx, session, targetID, org.RoleScope{MachineID: machine.ID})
		if err != nil {
			return memberInfoResponse{}, memberFanout{}, err
		}
		// The two "nothing to send" cases are **not** the same thing, and collapsing them would
		// turn a promotion into a revocation.
		//
		// No access is a revocation: the person may be holding a role this daemon was told about
		// earlier, and a revocation carries no key so it can always be sent. No *device* is
		// silence: a daemon cannot be told about somebody it has no way to box a key for, and the
		// role it is being told about here is one they are gaining. Guarding both with one
		// condition emits `share.revoked` when a keyless member is promoted.
		if !org.CanRead(derived) {
			// Only if they could reach it a moment ago. Otherwise there is nothing to retract and
			// the frame would be noise a daemon has to reason about.
			if had[machine.ID] {
				fanout.revoked = append(fanout.revoked, machine.ID)
			}
			continue
		}
		if len(target.Devices) == 0 {
			continue
		}
		fanout.shares = append(fanout.shares, MachineShare{
			MachineID:   machine.ID,
			UserID:      member.UserID,
			Role:        string(org.ToDaemonShareRole(derived)),
			PublicKey:   target.PublicKey(),
			Devices:     target.Devices,
			DisplayName: target.DisplayName,
		})
	}
	return toWorkspaceMemberInfo(member, target.DisplayName), fanout, nil
}

// emitMemberChange is POST's and PATCH's fan-out order: the shares, then `member.changed`.
func (h *orgWriteHandlers) emitMemberChange(ctx context.Context, workspaceID, userID string, fanout memberFanout) {
	for _, share := range fanout.shares {
		h.events().Share(ctx, share)
	}
	for _, machineID := range fanout.revoked {
		h.events().ShareRevoked(ctx, machineID, userID)
	}
	h.events().Org(ctx, OrgEvent{Change: orgMemberChanged, WorkspaceID: workspaceID}, []string{userID})
}

// --- projects -----------------------------------------------------------------------------------

// createProject reproduces `POST /workspaces/{id}/projects` (app.ts:1106): `canWrite`, not
// `canManage` -- a `member` may create a project.
func (h *orgWriteHandlers) createProject(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID := r.PathValue("id")
	body, parseErr := decodeBody(r, decodeNameRequest)

	var response projectInfoResponse
	var audience []string
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		if parseErr != nil || !body.valid() {
			return errOrgBadRequest
		}
		role, err := org.EffectiveRole(ctx, session, principal.ID, org.RoleScope{WorkspaceID: workspaceID})
		if err != nil {
			return err
		}
		if !org.CanWrite(role) {
			return errOrgConceal
		}
		project, err := session.CreateWorkspaceProject(ctx, workspaceID, body.Name)
		if err != nil {
			return err
		}
		if _, err := session.UpsertProjectMember(ctx, project.ID, principal.ID, org.RoleOwner); err != nil {
			return err
		}
		userIDs, err := session.ListWorkspaceMemberIDs(ctx, workspaceID)
		if err != nil {
			return err
		}
		response, audience = toProjectInfo(project), userIDs
		return nil
	}, func() {
		h.events().Org(r.Context(), OrgEvent{
			Change: orgProjectCreated, WorkspaceID: workspaceID, ProjectID: response.ProjectID,
		}, audience)
		writeJSON(w, http.StatusOK, response)
	})
}

// renameProject serves `PATCH /projects/{id}`: `canManageProject`.
//
// **New surface, with no relay predecessor** -- the TypeScript relay never had this route, so there
// is no `app.ts` line to cite and the three decisions below are this port's own. Each is taken from
// the nearest existing rule rather than invented:
//
//   - **The gate is DELETE's, not POST's.** Creating a project is `canWrite` (a `member` may), and
//     renaming one is not the same act: the name is what every other member sees the project as, so
//     it belongs with the verbs that act *on* an existing project. `requireProjectManager` is
//     therefore the whole gate, and -- as on DELETE -- the workspace it evaluates against is the
//     fetched row's, never a path parameter, because this path has no workspace in it.
//   - **The body is parsed before the role is resolved**, exactly as on `PATCH /workspaces/{id}`, so
//     a malformed body is a 400 to a manager and to a stranger alike. Ordering it the other way
//     would make the 400/401 split an existence oracle for project ids.
//   - **The name is trimmed, and a whitespace-only one is a 400** -- which its three name-shaped
//     siblings are *not*. `decodeNameRequest.valid()` is `Name != ""` because that is
//     `z.string().min(1)`, and the three routes that have a zod twin are pinned to it; this one has
//     none, so it is free to refuse a name that renders as nothing at all and to store the trimmed
//     form rather than `"  Ledger  "`. The rule is here rather than in the shared decoder precisely
//     so that freedom does not leak into the pinned three. It is not the client's job either: the
//     GUI trims before sending, but the CLI and any direct caller reach this route too, and a
//     client-side check is not a contract.
//   - **No org event.** `renameWorkspace` emits none either, and the two are the same act at two
//     scopes; the client that performed the rename refreshes its own tree. The consequence is that
//     a colleague's switcher keeps the old name until their next `GET /org`, which is exactly the
//     existing behaviour for a workspace rename and is not made worse here. Emitting one would mean
//     a new `OrgEvent.change` member, i.e. a protocol change, for a gap that is not this route's.
func (h *orgWriteHandlers) renameProject(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	projectID := r.PathValue("id")
	body, parseErr := decodeBody(r, decodeNameRequest)

	var response projectInfoResponse
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		name := strings.TrimSpace(body.Name)
		if parseErr != nil || !body.valid() || name == "" {
			return errOrgBadRequest
		}
		if _, err := h.requireProjectManager(ctx, session, principal.ID, projectID); err != nil {
			return err
		}
		project, err := session.RenameWorkspaceProject(ctx, projectID, name)
		if errors.Is(err, org.ErrNotFound) {
			// Unreachable behind the read `requireProjectManager` just did on this transaction, and
			// answered anyway -- as the same concealed 401, so a project deleted in the gap cannot
			// be told apart from one this caller may not manage.
			return errOrgConceal
		}
		if err != nil {
			return err
		}
		response = toProjectInfo(project)
		return nil
	}, func() { writeJSON(w, http.StatusOK, response) })
}

// deleteProject reproduces `DELETE /projects/{id}` (app.ts:1148): `canManageProject`.
//
// The workspace argument is the **fetched row's** `project.workspaceId` and never a path parameter
// -- there is no workspace in this path at all, which is precisely why a port that reached for one
// would have to invent it, and why the matrix records this call site.
func (h *orgWriteHandlers) deleteProject(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	projectID := r.PathValue("id")

	var workspaceID string
	var audience []string
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		project, err := h.requireProjectManager(ctx, session, principal.ID, projectID)
		if err != nil {
			return err
		}
		userIDs, err := session.ListWorkspaceMemberIDs(ctx, project.WorkspaceID)
		if err != nil {
			return err
		}
		if err := session.DeleteWorkspaceProject(ctx, projectID); errors.Is(err, org.ErrNotFound) {
			return errOrgConceal
		} else if err != nil {
			return err
		}
		workspaceID, audience = project.WorkspaceID, userIDs
		return nil
	}, func() {
		h.events().Org(r.Context(), OrgEvent{
			Change: orgProjectRemoved, WorkspaceID: workspaceID, ProjectID: projectID,
		}, audience)
		writeOK(w)
	})
}

// --- project members ------------------------------------------------------------------------------

// addProjectMember reproduces `POST /projects/{id}/members` (app.ts:1267).
//
// # Three rules that did not exist when the matrix was written
//
// §C-4 describes this route as having neither the `owner` body clamp nor the owner-target refusal
// nor a workspace-membership requirement, and calls the combination an escalation by oversight.
// Issue #102 fixed all three in the relay and the port reproduces the **fixed** behaviour:
//
//  1. `role: "owner"` is a 400, from the schema (`OrgProjectMemberRequest.role` is
//     `RedeemableRole`) rather than from a handler line.
//  2. An existing `owner` target is a 409, **before** the workspace-membership check -- a row left
//     over from before either guard can fail both, and answering 400 there would report the lesser
//     problem and hide the greater one.
//  3. The target must already be a member of the project's workspace: 400
//     `user not in this workspace`. That bound is enforced by org.UpsertProjectMember's own
//     statement, not by a read here, so it cannot be left behind by a handler rewrite.
func (h *orgWriteHandlers) addProjectMember(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	projectID := r.PathValue("id")
	body, parseErr := decodeBody(r, decodeProjectMemberRequest)

	var response memberInfoResponse
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		if parseErr != nil || !body.valid() {
			return errOrgBadRequest
		}
		if _, err := h.requireProjectManager(ctx, session, principal.ID, projectID); err != nil {
			return err
		}
		target, err := session.FindUserByID(ctx, body.UserID)
		if errors.Is(err, org.ErrNotFound) {
			return errOrgBadRequest
		}
		if err != nil {
			return err
		}
		if err := refuseOwnerProjectMember(ctx, session, projectID, body.UserID); err != nil {
			return err
		}
		member, err := session.UpsertProjectMember(ctx, projectID, body.UserID, org.Role(body.Role))
		if errors.Is(err, org.ErrScopeMismatch) {
			return errOrgUserNotInWorkspace
		}
		if err != nil {
			return err
		}
		response = toProjectMemberInfo(member, target.DisplayName)
		return nil
	}, func() { writeJSON(w, http.StatusOK, response) })
}

// setProjectMemberRole reproduces `PATCH /projects/{id}/members/{userId}` (app.ts:1297).
//
// Same bounds as POST, plus the existing-member requirement, which is concealed rather than 404ed.
// The workspace-membership bound applies here too and for one more reason than on POST: a row
// predating it must not be *promotable*.
func (h *orgWriteHandlers) setProjectMemberRole(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	projectID, targetID := r.PathValue("id"), r.PathValue("userId")
	body, parseErr := decodeBody(r, decodeRoleOnlyRequest)

	var response memberInfoResponse
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		if parseErr != nil || !body.validRedeemable() {
			return errOrgBadRequest
		}
		if _, err := h.requireProjectManager(ctx, session, principal.ID, projectID); err != nil {
			return err
		}
		existing, err := session.FindProjectMember(ctx, projectID, targetID)
		if errors.Is(err, org.ErrNotFound) {
			return errOrgConceal
		}
		if err != nil {
			return err
		}
		if existing == org.RoleOwner {
			return errOrgOwnerTarget
		}
		target, err := session.FindUserByID(ctx, targetID)
		if errors.Is(err, org.ErrNotFound) {
			return errOrgBadRequest
		}
		if err != nil {
			return err
		}
		member, err := session.UpsertProjectMember(ctx, projectID, targetID, org.Role(body.Role))
		if errors.Is(err, org.ErrScopeMismatch) {
			return errOrgUserNotInWorkspace
		}
		if err != nil {
			return err
		}
		response = toProjectMemberInfo(member, target.DisplayName)
		return nil
	}, func() { writeJSON(w, http.StatusOK, response) })
}

// removeProjectMember reproduces `DELETE /projects/{id}/members/{userId}` (app.ts:1332).
//
// **No workspace-membership check**, deliberately, and it is the asymmetry that makes the bound on
// POST/PATCH safe: a legacy row for somebody who is in no workspace must always be clearable, or
// refusing every verb would strand it. The owner-target 409 does apply, as it does on the
// workspace-member routes -- removing an owner is the same escalation as demoting one, and the
// escape hatch for a legacy owner row is deleting the project.
func (h *orgWriteHandlers) removeProjectMember(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	projectID, targetID := r.PathValue("id"), r.PathValue("userId")

	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		if _, err := h.requireProjectManager(ctx, session, principal.ID, projectID); err != nil {
			return err
		}
		existing, err := session.FindProjectMember(ctx, projectID, targetID)
		if errors.Is(err, org.ErrNotFound) {
			return errOrgConceal
		}
		if err != nil {
			return err
		}
		if existing == org.RoleOwner {
			return errOrgOwnerTarget
		}
		if err := session.RemoveProjectMember(ctx, projectID, targetID); errors.Is(err, org.ErrNotFound) {
			return errOrgConceal
		} else if err != nil {
			return err
		}
		return nil
	}, func() { writeOK(w) })
}

// refuseOwnerProjectMember is the owner-target 409, checked before the workspace-membership bound.
func refuseOwnerProjectMember(ctx context.Context, session *org.Session, projectID, userID string) error {
	existing, err := session.FindProjectMember(ctx, projectID, userID)
	switch {
	case errors.Is(err, org.ErrNotFound):
		return nil
	case err != nil:
		return err
	case existing == org.RoleOwner:
		return errOrgOwnerTarget
	}
	return nil
}

// --- checkouts ------------------------------------------------------------------------------------

// createCheckout reproduces `POST /projects/{id}/checkouts` (app.ts:1252): **three** questions.
//
//  1. `canWrite` on the project scope, concealed.
//  2. The machine is in the project's workspace -- 400 `machine not in this workspace`, which is
//     also the answer for a machine that does not exist, so machine ids are not enumerable here.
//  3. `canRead` on the *machine* scope, concealed. This is the check an `observer` share fails: a
//     project writer who has been explicitly downgraded on a host cannot point the project at it.
//
// Question 2's containment lives in org.CreateCheckout's own INSERT, so ErrScopeMismatch *is* the
// answer rather than a Go-side comparison of two nullable workspace ids -- which is the comparison
// that reads two absent values as equal and attaches a loose machine to anything.
//
// **A fourth answer since #368**: 409 `folder already checked out` when another project already
// holds the folder, naming the holder when the caller may be told. It is not a fourth *question* --
// nothing here checks it -- because the check that matters is a unique index (migration 00006), and
// a Go-side pre-read could not close the concurrent case that made the rule a convention in the
// first place. See writeFolderAlreadyCheckedOut.
func (h *orgWriteHandlers) createCheckout(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	projectID := r.PathValue("id")
	body, parseErr := decodeBody(r, decodeCheckoutCreateRequest)

	var response checkoutInfoResponse
	var workspaceID string
	var audience []string
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		if parseErr != nil || !body.valid() {
			return errOrgBadRequest
		}
		project, err := session.FindWorkspaceProject(ctx, projectID)
		if err != nil && !errors.Is(err, org.ErrNotFound) {
			return err
		}
		role, roleErr := org.EffectiveRole(ctx, session, principal.ID, org.RoleScope{ProjectID: projectID})
		if roleErr != nil {
			return roleErr
		}
		if errors.Is(err, org.ErrNotFound) || !org.CanWrite(role) {
			return errOrgConceal
		}

		// The machine check is split the relay's way: containment first (400), then `canRead`
		// (401). Resolving the role first would tell a caller with no relationship to a machine
		// whether it is in this workspace.
		machine, err := session.FindMachine(ctx, body.MachineID)
		if errors.Is(err, org.ErrNotFound) {
			return errOrgMachineNotInScope
		}
		if err != nil {
			return err
		}
		if !machine.WorkspaceID.Valid || machine.WorkspaceID.String != project.WorkspaceID {
			return errOrgMachineNotInScope
		}
		machineRole, err := org.EffectiveRole(ctx, session, principal.ID, org.RoleScope{MachineID: machine.ID})
		if err != nil {
			return err
		}
		if !org.CanRead(machineRole) {
			return errOrgConceal
		}

		daemonProjectID := ""
		if body.DaemonProjectID != nil {
			daemonProjectID = *body.DaemonProjectID
		}
		checkout, err := session.CreateCheckout(ctx, org.NewCheckout{
			ProjectID: projectID, MachineID: machine.ID, Path: body.Path,
			DaemonProjectID: daemonProjectID,
		})
		if errors.Is(err, org.ErrScopeMismatch) {
			// Unreachable behind the check above and answered anyway: the store's predicate is the
			// authoritative one and this is what it says.
			return errOrgMachineNotInScope
		}
		if err != nil {
			return err
		}
		userIDs, err := session.ListWorkspaceMemberIDs(ctx, project.WorkspaceID)
		if err != nil {
			return err
		}
		response, workspaceID, audience = toCheckoutInfo(checkout), project.WorkspaceID, userIDs
		return nil
	}, func() {
		h.events().Org(r.Context(), OrgEvent{
			Change: orgCheckoutCreated, WorkspaceID: workspaceID,
			ProjectID: projectID, CheckoutID: response.CheckoutID,
		}, audience)
		writeJSON(w, http.StatusOK, response)
	})
}

// deleteCheckout reproduces `DELETE /checkouts/{id}` (app.ts:1302): project `canWrite` and
// **nothing about the machine**.
//
// Deliberately narrower than creation (issue #104 item 5). A checkout is the project's own record
// of where its code sits, so removing a stale row is a project act -- the machine may have moved
// workspace, been deleted, or never have been visible to the person tidying up, and none of that
// should strand the row. The consequence is that one caller can be refused the creation and allowed
// the deletion; `org.routes.test.ts` pins it on the relay and TestAProjectWriterMayDeleteACheckout…
// pins it here. Do not "fix" it in either direction.
func (h *orgWriteHandlers) deleteCheckout(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	checkoutID := r.PathValue("id")

	var workspaceID, projectID string
	var audience []string
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		checkout, err := session.FindCheckout(ctx, checkoutID)
		if errors.Is(err, org.ErrNotFound) {
			return errOrgConceal
		}
		if err != nil {
			return err
		}
		project, err := session.FindWorkspaceProject(ctx, checkout.ProjectID)
		if err != nil && !errors.Is(err, org.ErrNotFound) {
			return err
		}
		role, roleErr := org.EffectiveRole(ctx, session, principal.ID,
			org.RoleScope{ProjectID: checkout.ProjectID})
		if roleErr != nil {
			return roleErr
		}
		if errors.Is(err, org.ErrNotFound) || !org.CanWrite(role) {
			return errOrgConceal
		}
		userIDs, err := session.ListWorkspaceMemberIDs(ctx, project.WorkspaceID)
		if err != nil {
			return err
		}
		if _, err := session.DeleteCheckout(ctx, checkoutID); errors.Is(err, org.ErrNotFound) {
			return errOrgConceal
		} else if err != nil {
			return err
		}
		workspaceID, projectID, audience = project.WorkspaceID, project.ID, userIDs
		return nil
	}, func() {
		h.events().Org(r.Context(), OrgEvent{
			Change: orgCheckoutRemoved, WorkspaceID: workspaceID,
			ProjectID: projectID, CheckoutID: checkoutID,
		}, audience)
		writeOK(w)
	})
}

// --- invites --------------------------------------------------------------------------------------

// createInvite reproduces `POST /workspaces/{id}/invites` (app.ts:1353): `canManage`.
//
// The TTL is `deps.inviteTtlMs` and is **not** clamped, unlike the auth-key route's -- an invite
// grants a workspace role to one person and is single-use, where an auth key enrols hosts and may
// be multi-use. The relay makes the same distinction.
func (h *orgWriteHandlers) createInvite(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID := r.PathValue("id")
	body, parseErr := decodeBody(r, decodeInviteCreateRequest)

	var response workspaceInviteResponse
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		if parseErr != nil || !body.valid() {
			return errOrgBadRequest
		}
		if _, err := requireManage(ctx, session, principal.ID, org.RoleScope{WorkspaceID: workspaceID}); err != nil {
			return err
		}
		invite, err := session.CreateWorkspaceInvite(ctx, org.NewInvite{
			WorkspaceID:     workspaceID,
			Role:            org.Role(body.Role),
			CreatedByUserID: principal.ID,
			ExpiresAt:       h.now().Add(h.inviteTTL()),
		})
		if err != nil {
			return err
		}
		response = workspaceInviteResponse{
			Code: invite.Code, WorkspaceID: invite.WorkspaceID,
			Role: string(invite.Role), ExpiresAt: isoTimestamp(invite.ExpiresAt),
		}
		return nil
	}, func() { writeJSON(w, http.StatusOK, response) })
}

type workspaceInviteResponse struct {
	Code        string `json:"code"`
	WorkspaceID string `json:"workspaceId"`
	Role        string `json:"role"`
	ExpiresAt   string `json:"expiresAt"`
}

// consumeInvite reproduces `POST /invites/workspace/consume` (app.ts:1379).
//
// **No capability check**: the code *is* the authorization. Every precondition is in the store --
// the redeemable-role re-check runs before the claim, so an `owner` invite is refused without being
// burned; the claim is one conditional UPDATE, which is the whole of single-use; and the membership
// is written with a no-op conflict clause, so an existing role is never rewritten.
//
// One status for five outcomes -- unknown, used, expired, `owner`-roled, dangling workspace -- so
// there is no oracle distinguishing "no such code" from "already used".
func (h *orgWriteHandlers) consumeInvite(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	body, parseErr := decodeBody(r, decodeInviteConsumeRequest)

	var response workspaceInfoResponse
	var fanout memberFanout
	var membershipAdded bool
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		if parseErr != nil || !body.valid() {
			return errOrgBadRequest
		}
		now := h.now()
		var workspaceID string
		var member org.WorkspaceMember
		var inserted bool
		invite, m, ins, err := session.ConsumeWorkspaceInviteWithMember(ctx, body.Code, principal.ID, now)
		if errors.Is(err, org.ErrNotFound) {
			link, lm, lins, linkErr := session.ConsumeWorkspaceInviteLinkWithMember(ctx, body.Code, principal.ID, now)
			if errors.Is(linkErr, org.ErrNotFound) {
				return errOrgInvalidInvite
			}
			if linkErr != nil {
				return linkErr
			}
			workspaceID, member, inserted = link.WorkspaceID, lm, lins
		} else if err != nil {
			return err
		} else {
			workspaceID, member, inserted = invite.WorkspaceID, m, ins
		}
		workspace, err := session.FindWorkspace(ctx, workspaceID)
		if errors.Is(err, org.ErrNotFound) {
			return errOrgInvalidInvite
		}
		if err != nil {
			return err
		}
		response = toWorkspaceInfo(workspace, member.Role)
		membershipAdded = inserted
		if !inserted {
			return nil
		}
		fanout, err = computeNewMemberFanout(ctx, session, workspaceID, principal.ID)
		return err
	}, func() {
		if membershipAdded {
			h.emitMemberChange(r.Context(), response.WorkspaceID, principal.ID, fanout)
		}
		writeJSON(w, http.StatusOK, response)
	})
}

// tombstonedInvite reproduces `POST /invites` (app.ts:1596): a permanent 410 with no table behind
// it.
//
// **The 401 and the 400 both precede the 410**, which is the whole of what this route observably
// does: an unauthenticated caller is told 401 and one with a bad body is told 400, so a port that
// short-circuited to 410 would change two behaviours to save four lines. The two 410 bodies differ
// by kind, and both are the relay's strings.
func (h *orgWriteHandlers) tombstonedInvite(w http.ResponseWriter, r *http.Request) {
	body, parseErr := decodeBody(r, decodeInviteKindRequest)
	if parseErr != nil || !body.valid() {
		writeBadRequest(w)
		return
	}
	if body.Kind == "user" {
		writeJSON(w, http.StatusGone, map[string]string{
			"error": "user invites have been replaced by open signup"})
		return
	}
	writeJSON(w, http.StatusGone, map[string]string{
		"error": "machine invites have been replaced by auth keys"})
}

// --- auth keys ------------------------------------------------------------------------------------

// createAuthKey reproduces `POST /workspaces/{id}/auth-keys` (app.ts:1520): `canManage`.
//
// The TTL clamp is the handler's and applies to the **operator's configured fallback** as well as
// to a requested value: `min(requested ?? inviteTtlMs, AUTH_KEY_MAX_TTL)`. Clamping only the
// request would let one line in `.env` mint enrolment secrets that outlive the deployment.
//
// The raw token is returned exactly once; only its hash is stored.
func (h *orgWriteHandlers) createAuthKey(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID := r.PathValue("id")
	body, parseErr := decodeBody(r, decodeAuthKeyCreateRequest)

	var response authKeyCreateResponse
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		if parseErr != nil || !body.valid() {
			return errOrgBadRequest
		}
		if _, err := requireManage(ctx, session, principal.ID, org.RoleScope{WorkspaceID: workspaceID}); err != nil {
			return err
		}
		token, err := newBearerToken()
		if err != nil {
			return err
		}
		ttl := h.inviteTTL()
		if body.TTLSeconds != nil {
			ttl = time.Duration(*body.TTLSeconds) * time.Second
		}
		if ttl > AuthKeyMaxTTL {
			ttl = AuthKeyMaxTTL
		}
		key, err := session.CreateAuthKey(ctx, org.NewAuthKey{
			TokenHash:       hashAuthKey(token),
			WorkspaceID:     workspaceID,
			CreatedByUserID: principal.ID,
			Role:            org.Role(body.Role),
			Name:            body.Name,
			MaxUses:         body.MaxUses,
			ExpiresAt:       h.now().Add(ttl),
		})
		if err != nil {
			return err
		}
		response = authKeyCreateResponse{AuthKey: token, Info: toAuthKeyInfo(key)}
		return nil
	}, func() { writeJSON(w, http.StatusOK, response) })
}

type authKeyCreateResponse struct {
	AuthKey string              `json:"authKey"`
	Info    authKeyInfoResponse `json:"info"`
}

// revokeAuthKey reproduces `DELETE /workspaces/{id}/auth-keys/{keyId}` (app.ts:1573): `canManage`,
// **and the key must belong to this workspace**.
//
// §C-7 calls that containment the highest-probability porting hole in the whole matrix: the relay's
// `revokeAuthKey` is `updateMany where: { id }` with no workspace predicate, and the only guard is
// a list-scan in the handler. Here the predicate is in org.RevokeAuthKey's own signature and
// statement, so a key from another workspace is ErrNotFound -- indistinguishable from a key that
// does not exist, which is the same 401 as a caller who may not manage this workspace at all.
func (h *orgWriteHandlers) revokeAuthKey(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID, keyID := r.PathValue("id"), r.PathValue("keyId")

	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		if _, err := requireManage(ctx, session, principal.ID, org.RoleScope{WorkspaceID: workspaceID}); err != nil {
			return err
		}
		if err := session.RevokeAuthKey(ctx, workspaceID, keyID, h.now()); errors.Is(err, org.ErrNotFound) {
			return errOrgConceal
		} else if err != nil {
			return err
		}
		return nil
	}, func() { writeOK(w) })
}

// --- enrolment ------------------------------------------------------------------------------------

// enrollMachine reproduces `POST /enroll/machine` (app.ts:1645).
//
// # The admission rule is its own, and it fails closed
//
// Anonymous is admitted -- a headless box has no human on it and no identity until this call gives
// it one. But **if an `authorization` header is present at all and does not resolve to a user
// principal, the request is 401** rather than degraded to an anonymous enrolment. A machine token,
// an expired one, or a non-`Bearer` scheme silently spending a single-use key is the failure that
// rule exists to prevent, and it is unrecoverable once the key is spent.
//
// # The order the relay needs, and why it is no longer what protects the key
//
//	validate the key (400) -> duplicate public key (409) -> spend a use -> create the machine
//
// Over there any other order burns a single-use key on a re-enrolment: the checks and the spend
// are separate awaits with no transaction around them, so a 409 raised after the increment leaves
// the key spent and the operator has to mint a new one.
//
// **Here the whole route is one transaction**, so a refusal after the spend rolls the spend back
// and the ordering cannot burn anything. The order is kept anyway -- it is the cheaper path and it
// is what a reader comparing the two services expects -- but the property is now provided by
// Writer.Do rather than by the sequence, and a mutation that swaps the two checks is *correctly*
// undetectable. That is recorded because it looks like a missing test and is not.
//
// The spend itself is a single conditional UPDATE in the store; the handler's identical pre-check
// is advisory, and the store's is what makes "single-use" true for two callers arriving together.
//
// # The role bound is re-checked at redemption
//
// A stored `owner` key still enrols the machine and grants **no** membership, reported as
// `membership: null`. A mint-time bound alone is not a bound: rows predating it, and a database an
// attacker can write to, both reach here.
func (h *orgWriteHandlers) enrollMachine(w http.ResponseWriter, r *http.Request) {
	body, parseErr := decodeBody(r, decodeEnrollMachineRequest)
	redeemerID, admitted := h.enrolmentRedeemer(w, r)
	if !admitted {
		return
	}

	var response enrollMachineResponse
	var membershipUserID, membershipWorkspace string
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		membershipUserID, membershipWorkspace = "", ""
		// #871: one key, one spelling -- see aliasedPublicKey.
		if parseErr != nil || !body.valid() || aliasedPublicKey(body.PublicKey) {
			return errOrgBadRequest
		}
		// #995 §2: checked before the auth key is looked at, so a refused proof spends nothing.
		if err := h.checkEnrollProof(body.PublicKey, body.Proof); err != nil {
			return err
		}
		key, err := session.FindAuthKeyByHash(ctx, hashAuthKey(body.AuthKey))
		if errors.Is(err, org.ErrNotFound) {
			return errOrgInvalidAuthKey
		}
		if err != nil {
			return err
		}
		now := h.now()
		if key.RevokedAt.Valid || !key.ExpiresAt.After(now) ||
			(key.MaxUses != 0 && key.Uses >= key.MaxUses) {
			return errOrgInvalidAuthKey
		}
		if _, err := session.FindMachineByPublicKey(ctx, body.PublicKey); err == nil {
			return errOrgKeyAlreadyEnrolled
		} else if !errors.Is(err, org.ErrNotFound) {
			return err
		}
		workspace, err := session.FindWorkspace(ctx, key.WorkspaceID)
		if errors.Is(err, org.ErrNotFound) {
			return errOrgInvalidAuthKey
		}
		if err != nil {
			return err
		}
		if body.RequirePrivate && workspace.TrustMode != org.TrustModePrivate {
			return &trustedConsentRequiredError{
				WorkspaceID:   workspace.ID,
				WorkspaceName: workspace.Name,
				TrustMode:     string(workspace.TrustMode),
			}
		}
		// Attribution follows the **redeemer**, not the key's minter, when there is one:
		// `EffectiveRole` grants a machine's owner `owner` over it, which is what makes the
		// teammate's `cadre ps` show the laptop they just enrolled.
		ownerUserID := key.CreatedByUserID
		if redeemerID != "" {
			ownerUserID = redeemerID
		}
		// The soft quota (#747), counted against the owner the machine is about to have, under
		// that account's row lock so two concurrent enrolments cannot both fit -- and taken before
		// the key is spent, so an enrolment locks User then AuthKey, as a deletion does. A refusal
		// rolls back with everything else. An owner that no longer exists (a key whose minter was
		// deleted) is the key being unusable, not a server fault.
		owned, err := session.OwnedMachinesLocked(ctx, ownerUserID)
		if errors.Is(err, org.ErrNotFound) {
			return errOrgInvalidAuthKey
		}
		if err != nil {
			return err
		}
		if limit := h.routes.maxMachinesPerAccount(); owned >= limit {
			return &machineQuotaError{limit: limit}
		}
		if _, err := session.IncrementAuthKeyUses(ctx, key.ID, now); errors.Is(err, org.ErrNotFound) {
			return errOrgInvalidAuthKey
		} else if err != nil {
			return err
		}
		machine, err := session.CreateMachine(ctx, org.NewMachine{
			PublicKey: body.PublicKey, Name: body.Name,
			OwnerUserID: ownerUserID, WorkspaceID: key.WorkspaceID,
		})
		if errors.Is(err, org.ErrPublicKeyInUse) {
			// The existence check above cannot close the concurrent case: two enrolments of one
			// key arrive together, both see no machine, and the unique constraint is what stops
			// the second creating a duplicate identity.
			return errOrgKeyAlreadyEnrolled
		}
		if err != nil {
			return err
		}

		response = enrollMachineResponse{
			MachineID: machine.ID, WorkspaceID: key.WorkspaceID,
			Role: string(key.Role), OwnerUserID: ownerUserID,
			TrustMode: string(workspace.TrustMode),
		}
		if redeemerID != "" && org.IsRedeemable(key.Role) {
			member, err := session.AddWorkspaceMemberIfAbsent(ctx, key.WorkspaceID, redeemerID, key.Role)
			if err != nil {
				return err
			}
			response.Membership = &enrollMembership{UserID: member.UserID, Role: string(member.Role)}
			membershipUserID, membershipWorkspace = member.UserID, key.WorkspaceID
		}
		return nil
	}, func() {
		if membershipUserID != "" {
			// The fourth path that changes workspace membership, and the one that used to say
			// nothing: the live layer re-derives a connected socket's visibility rooms from this
			// signal, so a redeemer who joins by enrolling would otherwise hold a socket that never
			// hears about the workspace it just joined.
			h.events().Org(r.Context(),
				OrgEvent{Change: orgMemberChanged, WorkspaceID: membershipWorkspace},
				[]string{membershipUserID})
		}
		writeJSON(w, http.StatusOK, response)
	})
}

// enrolmentRedeemer implements the optional-but-strict admission rule. Returns ("", true) for an
// anonymous caller, (id, true) for a valid user token, and writes a 401 otherwise.
func (h *orgWriteHandlers) enrolmentRedeemer(w http.ResponseWriter, r *http.Request) (string, bool) {
	if r.Header.Get("Authorization") == "" {
		return "", true
	}
	token, ok := bearerCredential(r)
	if !ok {
		conceal(w)
		return "", false
	}
	principal, err := h.routes.Verifier.Verify(r.Context(), token)
	if errors.Is(err, auth.ErrFloorUnavailable) {
		// The one answer that is not 401: a floor that cannot be read is "try again", not "your
		// credential is bad". Matches what auth.RequireUser does with the same error.
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "service unavailable"})
		return "", false
	}
	if err != nil || !principal.IsUser() {
		conceal(w)
		return "", false
	}
	return principal.ID, true
}

// bearerCredential is `readBearerPrincipal`'s presentation check: a literal `Bearer ` prefix and a
// non-empty token. Case-sensitive, matching internal/auth's -- see its bearerPrefix.
func bearerCredential(r *http.Request) (string, bool) {
	header := r.Header.Get("Authorization")
	if !strings.HasPrefix(header, "Bearer ") {
		return "", false
	}
	token := strings.TrimSpace(header[len("Bearer "):])
	return token, token != ""
}

type enrollMembership struct {
	UserID string `json:"userId"`
	Role   string `json:"role"`
}

type enrollMachineResponse struct {
	MachineID   string            `json:"machineId"`
	WorkspaceID string            `json:"workspaceId"`
	Role        string            `json:"role"`
	OwnerUserID string            `json:"ownerUserId"`
	Membership  *enrollMembership `json:"membership"`
	TrustMode   string            `json:"trustMode,omitempty"`
}

// hashAuthKey is `auth-key-token.ts`'s `createHash("sha256").update(token).digest("base64url")`.
//
// Byte-for-byte the same function as hashBearerToken, and named separately rather than aliased
// because the two hash different credentials against different columns: a change to one is not
// automatically right for the other, and a shared name would make it look as though it were.
func hashAuthKey(token string) string { return hashBearerToken(token) }

// --- shared gates ---------------------------------------------------------------------------------

// requireManage resolves the caller's role and refuses unless they may manage the scope, returning
// the role so a handler can echo it.
//
// A helper rather than three lines per site, because the refusal must be errOrgConceal at every one
// of them: the same 401 for "you are not a manager" and for "there is no such workspace".
func requireManage(ctx context.Context, reader org.RoleReader, userID string, scope org.RoleScope) (org.Role, error) {
	role, err := org.EffectiveRole(ctx, reader, userID, scope)
	if err != nil {
		return org.RoleNone, err
	}
	if !org.CanManage(role) {
		return org.RoleNone, errOrgConceal
	}
	return role, nil
}

// requireProjectManager is the `canManageProject` gate plus the project read every call site needs.
//
// The two are one function because they are one rule: the workspace the predicate is evaluated
// against must be **the fetched row's**, and a caller that read the project separately could pass a
// different one. A missing project and a caller who may not manage it are the same concealed 401.
func (h *orgWriteHandlers) requireProjectManager(ctx context.Context, session *org.Session,
	userID, projectID string) (org.Project, error) {
	project, err := session.LockWorkspaceProject(ctx, projectID)
	if errors.Is(err, org.ErrNotFound) {
		return org.Project{}, errOrgConceal
	}
	if err != nil {
		return org.Project{}, err
	}
	allowed, err := org.CanManageProject(ctx, session, userID, project.ID, project.WorkspaceID)
	if err != nil {
		return org.Project{}, err
	}
	if !allowed {
		return org.Project{}, errOrgConceal
	}
	return project, nil
}

func (h *orgWriteHandlers) transferProjectOwnership(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	body, parseErr := decodeBody(r, func(raw []byte) (string, error) {
		return decodeObject(raw, func(r reader) string { return r.str("userId") })
	})
	var response memberInfoResponse
	h.write(w, r, func(ctx context.Context, session *org.Session) error {
		if parseErr != nil || body == "" || body == principal.ID {
			return errOrgBadRequest
		}
		member, err := session.TransferProjectOwnership(ctx, r.PathValue("id"), principal.ID, body)
		switch {
		case errors.Is(err, org.ErrNotFound):
			return errOrgConceal
		case errors.Is(err, org.ErrScopeMismatch):
			return errOrgUserNotInWorkspace
		case err != nil:
			return err
		}
		user, err := session.FindUserByID(ctx, member.UserID)
		if err != nil {
			return err
		}
		response = toProjectMemberInfo(member, user.DisplayName)
		return nil
	}, func() { writeJSON(w, http.StatusOK, response) })
}

// machineQuotaError refuses an enrolment that would take an account past its machine quota.
type machineQuotaError struct{ limit int }

func (e *machineQuotaError) Error() string {
	return fmt.Sprintf("machine quota exceeded (%d per account)", e.limit)
}

// writeMachineQuotaExceeded is the refusal: 409 with the limit, so the CLI can say what it is and a
// person can decide which machine to remove. A clear error rather than a silent cap is the point of
// a soft quota.
func writeMachineQuotaExceeded(w http.ResponseWriter, limit int) {
	writeJSON(w, http.StatusConflict, map[string]any{
		"error": "machine quota exceeded",
		"limit": limit,
		"message": fmt.Sprintf("This account already owns %d machines, the most this relay allows. "+
			"Ask the relay's operator to remove one you no longer use.", limit),
	})
}

// checkEnrollProof is the enrolment proof of possession (#995 §2). A proof that is sent is always
// checked, over the `enroll-machine` key-binding transcript only: no client ever sent a bare-nonce
// enrolment proof, so there is no legacy form to accept. A missing proof is refused only when the
// deployment requires one.
func (h *orgWriteHandlers) checkEnrollProof(publicKey string, proof *keyProof) error {
	if proof == nil {
		if h.routes.RequireEnrollProof {
			return errOrgKeyProofRequired
		}
		return nil
	}
	if h.routes.Challenges == nil {
		return errOrgKeyProofInvalid
	}
	proven, _, ok := h.routes.Challenges.ConsumeFor(
		proof.ChallengeID, proof.Signature, challenge.PurposeEnrollMachine, false)
	if !ok || proven != publicKey {
		return errOrgKeyProofInvalid
	}
	return nil
}
