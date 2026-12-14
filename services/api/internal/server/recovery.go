package server

import (
	"errors"
	"io"
	"net/http"
	"sort"

	"github.com/kax-ade/kax/services/api/internal/auth"
	"github.com/kax-ade/kax/services/api/internal/identity"
	"github.com/kax-ade/kax/services/api/internal/lifecycle"
	"github.com/kax-ade/kax/services/api/internal/recovery"
)

/*
The recovery routes (§10.1). This file is the read side; recovery_writes.go is the other seven.

§10.1's ownership transfer is "`kax-api` deploys read-only against it -> verify equivalence
-> transfer the writer generation". The seven GETs below are served against the relay's tables
unconditionally. The seven mutating ones are served **only when the generation row says this
service holds the identity group**, and answer notServedHere's 501 until it does -- so the
transfer is a bump rather than a deploy of this file.

Every rule below is the relay's, reproduced from `app.ts:604-670`, `recovery.routes.ts` and
`org-recovery.routes.ts` rather than reasoned about afresh. Where a rule looks wrong it is
still reproduced, with a comment saying so: a recovery route that behaves subtly differently
from the one it is shadowing is worse than one that is missing, because the divergence surfaces
during someone's account recovery.

# Authorization is not uniform across these seven routes

Worth stating up front, because it is the thing a reader is most likely to assume away:

  - Five routes are "the caller, about themselves": status, code-wrap, wrap/:deviceId, and the
    caller's own shares. The principal's id *is* the scope, and there is nothing further to
    check.
  - `GET /auth/recovery/shares/:userId` is a **guardian** reading a share held for somebody
    else, and requires no relationship to that user whatsoever. Holding a device that a share
    was sealed to is the authorization; that is what a guardian scheme means. The filter is the
    check.
  - The two org-recovery routes are **workspace-admin gated**, and `/shares/me` is *both*
    admin-gated and device-filtered.

Wherever one of these routes asks "is this one of your devices", a **revoked device is not**.
That is uniform across the accounts and recovery routes and it was *decided* rather than
inherited -- see callerDeviceIDs and issue #97. `GET /auth/devices` is the one deliberate
exception, because reporting revocation is what that route is for.

# 404 versus 403, deliberately

The guardian route answers 404 when the caller holds no matching share, and the org routes
answer 403 when the caller cannot manage the workspace. Both are the relay's choices and both
carry information: a 403 on the guardian route would confirm that the target user has a quorum,
and a 404 on the org route would tell a non-admin whether the workspace has an org key.
*/

// RecoveryRoutes is what the recovery surface needs. Nil in Config leaves the routes unmounted
// entirely, which is the honest state for a deployment with no database wired up.
type RecoveryRoutes struct {
	// Verifier authenticates the caller. Every route below is behind RequireUser, so a machine
	// token is refused before any handler runs (§4.1).
	Verifier *auth.Verifier
	// Recovery reads the recovery tables. Read-only by construction.
	Recovery *recovery.Repository
	// Identity reads devices. Three routes need the caller's device list, and internal/identity
	// already owns that query -- a second copy here could drift from the first.
	Identity *identity.Repository
	// Writes serves the seven mutating routes, gated by the writer generation.
	//
	// **Nil is the correct value until the cutover**, and is what a deployment that has not set
	// KAX_API_IDENTITY_WRITER_GENERATION gets: the seven routes are then registered and answer
	// 501 unconditionally, exactly as they did before this field existed. Non-nil does not mean
	// "this service writes" either -- it means "this service will write once the generation row
	// says so", and until then every one of those routes answers the same 501 for the same
	// reason. See TestARefusedWriteIsIndistinguishableFromAnUnservedRoute.
	Writes *recovery.Writer
	// Lifecycle records device/machine/archive tombstones and bumps the user epoch during rung-4
	// account reset (`POST /auth/recovery/reset`, #996 §4). Optional in unit tests without a
	// lifecycle schema; always wired in kax-api.
	Lifecycle *lifecycle.Store
}

// registerRecovery mounts the group on the mux.
//
// Method-qualified patterns, so `http.ServeMux` answers 405 with an `Allow` header for a wrong
// method rather than 404 -- and so that the seven unserved mutating routes can be registered on
// the same paths as their read counterparts.
func registerRecovery(mux *http.ServeMux, routes *RecoveryRoutes) {
	if routes.Verifier == nil || routes.Recovery == nil || routes.Identity == nil {
		// A programming error at wire-up, not a configuration one: a partially built
		// RecoveryRoutes would produce a mux that starts, serves health, and nil-derefs on the
		// first authenticated request.
		panic("server.New: Config.Recovery needs a Verifier, a Recovery repository and an Identity repository")
	}
	handlers := &recoveryHandlers{routes: routes}

	// Guarded reads. RequireUser is applied once per route rather than to a subtree, because
	// `http.ServeMux` has no subtree middleware and a hand-rolled prefix check is exactly the
	// kind of thing that grows an exception.
	guarded := func(pattern string, handler http.HandlerFunc) {
		mux.Handle(pattern, routes.Verifier.RequireUser(handler))
	}
	guarded("GET /auth/recovery/status", handlers.status)
	guarded("GET /auth/recovery/code-wrap", handlers.codeWrap)
	guarded("GET /auth/recovery/root-wrap/{kind}", handlers.rootWrap)
	guarded("GET /auth/recovery/wrap/{deviceId}", handlers.wrapForDevice)
	guarded("GET /auth/recovery/shares", handlers.ownShares)
	guarded("GET /auth/recovery/shares/{userId}", handlers.guardianShares)
	guarded("GET /workspaces/{id}/org-recovery/shares", handlers.orgShares)
	guarded("GET /workspaces/{id}/org-recovery/shares/me", handlers.orgSharesForMe)

	registerRecoveryWrites(mux, routes, guarded)
}

// registerRecoveryWrites mounts the seven mutating routes, or refuses them.
//
// # Registered either way, never left out
//
// Leaving them unregistered would make them 404, and 404 is a *meaningful* answer on two of
// these paths already -- `/auth/recovery/shares` 404s on the read side when the caller holds no
// share. A client that got 404 from a POST could not tell "this service does not serve writes"
// from "your request was understood and found nothing". 501 with an explicit body cannot be
// read as either.
//
// # With no writer configured, the routes are authenticated anyway
//
// `Writes == nil` mounts notServedHere **behind RequireUser**, which is a change from the
// version of this file that served no writes at all. That version reasoned that there was
// nothing to authenticate for, so authenticating would only tell an anonymous caller the route
// exists. The reasoning inverted once a writer could be configured: with the guard on one branch
// and not the other, an anonymous POST answered 501 from an unconfigured deployment and 401
// from a configured-but-refused one, which is a prober's read on whether a cutover is pending.
// Found in review.
//
// So both branches authenticate, and the two states answer identically to every class of
// caller: 401 anonymous, 401 with a machine token, 501 with a user token. The cost is that a
// deployment with no write path now requires a token to be told so, which is a fact about the
// route rather than about the deployment.
func registerRecoveryWrites(mux *http.ServeMux, routes *RecoveryRoutes, guarded func(string, http.HandlerFunc)) {
	if routes.Writes == nil {
		for _, route := range writeRoutePatterns {
			guarded(route, notServedHere)
		}
		return
	}

	handlers := &recoveryWriteHandlers{routes: routes}
	// Authentication runs *before* the generation gate, and that ordering is deliberate: the
	// gate costs a transaction and a locking read, and an unauthenticated caller must not be
	// able to make this service open one. An anonymous POST is answered from memory.
	//
	// What that ordering does not cost, since the branch above authenticates too, is a
	// distinguisher: 401 is the answer to an anonymous caller whether or not a writer is
	// configured, and whether or not the cutover has happened.
	guarded("POST /auth/recovery/provision", handlers.provision)
	guarded("POST /auth/recovery/reset", handlers.reset)
	// The PUT that pairs with the GET registered above. Method-qualified patterns are what let one
	// path carry a read and a write with different handlers.
	guarded("PUT /auth/recovery/code-wrap", handlers.replaceCodeWrap)
	guarded("PUT /auth/recovery/code-wrap/conditional", handlers.replaceCodeWrapConditional)
	guarded("PUT /auth/recovery/root-wrap/{kind}", handlers.putRootWrap)
	guarded("DELETE /auth/recovery/root-wrap/{kind}", handlers.deleteRootWrap)
	guarded("POST /auth/recovery/wrap", handlers.wrap)
	guarded("POST /auth/recovery/shares", handlers.provisionShares)
	guarded("DELETE /auth/recovery/shares", handlers.deleteShares)
	guarded("POST /workspaces/{id}/org-recovery", handlers.provisionOrgRecovery)
	guarded("DELETE /workspaces/{id}/org-recovery", handlers.clearOrgRecovery)
}

// writeRoutePatterns lists the mutating routes, in one place so the served and the refused
// registration cannot disagree about which paths exist.
//
// A route missing from this list is a route that 404s on a deployment with no writer -- and on
// `/auth/recovery/code-wrap` that is worse than on the others, because 404 is what the *GET* on the
// same path answers for an un-provisioned account. A client could not tell "this deployment does
// not write" from "you have no recovery key".
var writeRoutePatterns = []string{
	"POST /auth/recovery/provision",
	"POST /auth/recovery/reset",
	"PUT /auth/recovery/code-wrap",
	"PUT /auth/recovery/code-wrap/conditional",
	// Both methods on the root-wrap path, for the reason the comment above gives about
	// `/auth/recovery/code-wrap`: the GET on this same path answers 404 for a wrap that does not
	// exist, so a missing write registration would be indistinguishable from "you have no wrap of
	// that kind".
	"PUT /auth/recovery/root-wrap/{kind}",
	"DELETE /auth/recovery/root-wrap/{kind}",
	"POST /auth/recovery/wrap",
	"POST /auth/recovery/shares",
	"DELETE /auth/recovery/shares",
	"POST /workspaces/{id}/org-recovery",
	"DELETE /workspaces/{id}/org-recovery",
}

// notServedHere answers a mutating route this service is not the writer for.
//
// The body names the situation rather than an error condition, because this is not a failure:
// the relay is serving these routes correctly right now, and this service is the read-only half
// of an ownership transfer that has not happened. §10.1 point 3 keeps the relay's routes in
// place for at least one rollback window after the write flip, so this state is the design.
//
// It is one function with one body for two situations on purpose -- no writer configured at all,
// and a writer configured whose generation claim the database refused. See TestARefusedWriteIsIndistinguishableFromAnUnservedRoute
// for why those must be indistinguishable.
//
// # Why it reads a body it has no use for
//
// A *configured* route parses its body before it reaches the gate, and an unserved one used not
// to read it at all. That difference is visible on the wire, not merely in timing: `net/http`
// emits `100 Continue` when a handler first reads the body, so a client sending `Expect:
// 100-continue` saw the interim response from a refused deployment and no interim response from
// an unconfigured one -- a probe for whether a cutover is pending, with no timing measurement
// required. Found in review.
//
// Draining here equalises both the interim response and the "how long until the body is
// consumed" signal. The read is bounded by maxWriteBody exactly as decodeBody's is, so this is
// not a way to make an unserved route buffer more than a served one would.
func notServedHere(w http.ResponseWriter, r *http.Request) {
	if r.Body != nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(r.Body, maxWriteBody+1))
	}
	writeJSON(w, http.StatusNotImplemented, map[string]string{
		"error": "not served here",
		"detail": "kax-api reads the recovery tables and does not write them; the relay holds " +
			"the writer generation for this table group and still serves this route",
	})
}

type recoveryHandlers struct {
	routes *RecoveryRoutes
}

// --- response bodies -----------------------------------------------------------------------
//
// Shaped to match the relay's byte for byte, because §3.2 puts both services behind one origin
// specifically so that moving a route needs no client change. A field renamed or a null turned
// into an omission would be a client change smuggled in as a refactor.

type statusResponse struct {
	Provisioned bool `json:"provisioned"`
	// A pointer with no `omitempty`: the relay sends `recoveryPublicKey: null` for an
	// un-provisioned account, and a client should not have to tell absent from null.
	RecoveryPublicKey *string `json:"recoveryPublicKey"`
	// Never nil -- see devicesMissingWrap. A nil slice marshals to `null`, and the relay sends
	// `[]`.
	DevicesMissingWrap []string `json:"devicesMissingWrap"`
	// RootWrapKinds names the passphrases that can reach this user's root, sorted. Added rather
	// than a `secure` boolean because a client needs the set anyway -- to decide whether to offer
	// "set a recovery code" beside "switch to secure" -- and a boolean derived server-side would
	// have to be recomputed client-side the moment the UI wants more than one sentence.
	//
	// Never nil, for the same reason `devicesMissingWrap` is not: `[]` is a client that must
	// re-provision, `null` is a client that cannot tell whether the field was understood.
	RootWrapKinds []string `json:"rootWrapKinds"`
	// Secure is `rootWrapKinds` with no "password" in it, computed here so the security claim has
	// exactly one definition (recovery.SecureTier) rather than one per caller.
	Secure bool `json:"secure"`
	// SecureTierChosen is true when the user switched to secure tier on purpose (#872), so a
	// client must not adopt normal tier on its own: the relay refuses that write anyway, and this
	// is what lets the client not try. False for an account that is secure only by default.
	SecureTierChosen bool `json:"secureTierChosen"`
}

type rootWrapResponse struct {
	RecoveryPublicKey string `json:"recoveryPublicKey"`
	Kind              string `json:"kind"`
	Wrap              string `json:"wrap"`
}

type codeWrapResponse struct {
	RecoveryPublicKey string `json:"recoveryPublicKey"`
	RecoveryCodeWrap  string `json:"recoveryCodeWrap"`
}

type wrapResponse struct {
	RecoveryPublicKey string `json:"recoveryPublicKey"`
	Boxed             string `json:"boxed"`
	Nonce             string `json:"nonce"`
	SenderPublicKey   string `json:"senderPublicKey"`
}

type shareResponse struct {
	ID               string `json:"id"`
	UserID           string `json:"userId"`
	GuardianDeviceID string `json:"guardianDeviceId"`
	Threshold        int    `json:"threshold"`
	TotalShares      int    `json:"totalShares"`
	SealedShare      string `json:"sealedShare"`
	Nonce            string `json:"nonce"`
	SenderPublicKey  string `json:"senderPublicKey"`
}

type orgShareResponse struct {
	ID          string `json:"id"`
	WorkspaceID string `json:"workspaceId"`
	// `omitempty` on a pointer omits the field when nil, which is what
	// `toOrgRecoveryShareInfo`'s conditional spread does for a NULL generation -- and what the
	// protocol schema expects, since it types this as `.optional()` rather than nullable.
	OrgRecoveryPublicKey *string `json:"orgRecoveryPublicKey,omitempty"`
	AdminDeviceID        string  `json:"adminDeviceId"`
	Threshold            int     `json:"threshold"`
	TotalShares          int     `json:"totalShares"`
	SealedShare          string  `json:"sealedShare"`
	Nonce                string  `json:"nonce"`
	SenderPublicKey      string  `json:"senderPublicKey"`
}

func toShareResponse(share recovery.Share) shareResponse {
	return shareResponse{
		ID: share.ID, UserID: share.UserID, GuardianDeviceID: share.GuardianDeviceID,
		Threshold: share.Threshold, TotalShares: share.TotalShares,
		SealedShare: share.SealedShare, Nonce: share.Nonce, SenderPublicKey: share.SenderPublicKey,
	}
}

func toOrgShareResponse(share recovery.OrgShare) orgShareResponse {
	body := orgShareResponse{
		ID: share.ID, WorkspaceID: share.WorkspaceID, AdminDeviceID: share.AdminDeviceID,
		Threshold: share.Threshold, TotalShares: share.TotalShares,
		SealedShare: share.SealedShare, Nonce: share.Nonce, SenderPublicKey: share.SenderPublicKey,
	}
	if share.OrgRecoveryPublicKey.Valid {
		generation := share.OrgRecoveryPublicKey.String
		body.OrgRecoveryPublicKey = &generation
	}
	return body
}

// --- handlers -------------------------------------------------------------------------------

// status reproduces `GET /auth/recovery/status` (app.ts).
//
//	provisioned:        the user has both recovery blobs
//	recoveryPublicKey:  that key, or null
//	devicesMissingWrap: [] when unprovisioned, else the *live* devices with no wrap
//
// The revocation filter is load-bearing: without it a user who revoked a laptop is told forever
// that it needs a wrap it can never receive. This is the site issue #97 made the rule for the
// other five -- see callerDeviceIDs for the decision.
func (h *recoveryHandlers) status(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())

	key, err := h.routes.Recovery.UserKey(r.Context(), principal.ID)
	provisioned := err == nil
	if err != nil && !errors.Is(err, recovery.ErrNotFound) {
		writeInternalError(w)
		return
	}

	body := statusResponse{
		Provisioned: provisioned,
		// Non-nil, always: an un-provisioned account still gets `[]` rather than `null`.
		DevicesMissingWrap: []string{},
		RootWrapKinds:      []string{},
		// Vacuously true for an un-provisioned account: nothing can reach a root that does not
		// exist. `provisioned` is the field that distinguishes that from a real secure account,
		// and a client must read both -- see recovery.SecureTier.
		Secure: true,
	}
	if provisioned {
		publicKey := key.RecoveryPublicKey
		body.RecoveryPublicKey = &publicKey

		wraps, err := h.routes.Recovery.RootWraps(r.Context(), principal.ID)
		if err != nil {
			writeInternalError(w)
			return
		}
		for _, wrap := range wraps {
			body.RootWrapKinds = append(body.RootWrapKinds, string(wrap.Kind))
		}
		body.Secure = recovery.SecureTier(wraps)
		chosen, err := h.routes.Recovery.SecureTierChosen(r.Context(), principal.ID)
		if err != nil {
			writeInternalError(w)
			return
		}
		body.SecureTierChosen = chosen

		devices, err := h.routes.Identity.DevicesByUser(r.Context(), principal.ID)
		if err != nil {
			writeInternalError(w)
			return
		}
		wrapped, err := h.routes.Recovery.WrappedDeviceIDs(r.Context(), principal.ID)
		if err != nil {
			writeInternalError(w)
			return
		}
		missing := make([]identity.Device, 0, len(devices))
		for _, device := range devices {
			if !device.Revoked() && !wrapped[device.ID] {
				missing = append(missing, device)
			}
		}
		// Sorted oldest-first, which the relay does not do: its `listDevices` has no `orderBy`
		// at all, so Prisma returns whatever order Postgres finds the rows in. That is a real
		// difference in *behaviour* and not in *rule*, and deterministic is the safe direction
		// -- a client rendering a checklist against a list that reshuffles between requests is
		// a bug this cannot have. Oldest-first rather than newest, since it is the closest
		// stable analogue of the insertion order the relay usually happens to return.
		sort.Slice(missing, func(i, j int) bool {
			if !missing[i].CreatedAt.Equal(missing[j].CreatedAt) {
				return missing[i].CreatedAt.Before(missing[j].CreatedAt)
			}
			return missing[i].ID < missing[j].ID
		})
		for _, device := range missing {
			body.DevicesMissingWrap = append(body.DevicesMissingWrap, device.ID)
		}
	}
	writeJSON(w, http.StatusOK, body)
}

// codeWrap reproduces `GET /auth/recovery/code-wrap`: the key pair of blobs, or 404.
func (h *recoveryHandlers) codeWrap(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())

	key, err := h.routes.Recovery.UserKey(r.Context(), principal.ID)
	if errors.Is(err, recovery.ErrNotFound) {
		writeNotFound(w)
		return
	}
	if err != nil {
		writeInternalError(w)
		return
	}
	w.Header().Set("ETag", key.CodeWrapETag())
	writeJSON(w, http.StatusOK, codeWrapResponse{
		RecoveryPublicKey: key.RecoveryPublicKey,
		RecoveryCodeWrap:  key.RecoveryCodeWrap,
	})
}

// rootWrap answers `GET /auth/recovery/root-wrap/{kind}`: one wrap of the user's root, or 404.
//
// Scoped to the caller's own id from the token, never a path parameter -- a route that took a user
// id would be an oracle handing one account's key material to another. Same shape as
// [recoveryHandlers.codeWrap], which it generalises; that route stays for the release in which
// older clients are still asking for it.
//
// The kind is validated against the closed set here rather than passed to the store, so an
// unknown kind is a 404 (that wrap does not exist) rather than a database error. `password` and
// `code` are the two migration 00013 admits.
func (h *recoveryHandlers) rootWrap(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	kind := recovery.RootWrapKind(r.PathValue("kind"))
	if kind != recovery.RootWrapPassword && kind != recovery.RootWrapCode {
		writeNotFound(w)
		return
	}

	key, err := h.routes.Recovery.UserKey(r.Context(), principal.ID)
	if errors.Is(err, recovery.ErrNotFound) {
		writeNotFound(w)
		return
	}
	if err != nil {
		writeInternalError(w)
		return
	}
	wraps, err := h.routes.Recovery.RootWraps(r.Context(), principal.ID)
	if err != nil {
		writeInternalError(w)
		return
	}
	for _, wrap := range wraps {
		if wrap.Kind == kind {
			writeJSON(w, http.StatusOK, rootWrapResponse{
				RecoveryPublicKey: key.RecoveryPublicKey,
				Kind:              string(wrap.Kind),
				Wrap:              wrap.Wrap,
			})
			return
		}
	}
	writeNotFound(w)
}

// wrapForDevice reproduces `GET /auth/recovery/wrap/:deviceId`.
//
// 404 when *either* the key or the wrap is missing (`if (key === null || wrap === null)`), so
// both lookups happen before the answer. The device is not checked for ownership separately:
// `UserRecoveryWrap`'s primary key is (userId, deviceId), so the caller's own id is the scope.
func (h *recoveryHandlers) wrapForDevice(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	deviceID := r.PathValue("deviceId")

	key, err := h.routes.Recovery.UserKey(r.Context(), principal.ID)
	if errors.Is(err, recovery.ErrNotFound) {
		writeNotFound(w)
		return
	}
	if err != nil {
		writeInternalError(w)
		return
	}
	wrap, err := h.routes.Recovery.WrapForDevice(r.Context(), principal.ID, deviceID)
	if errors.Is(err, recovery.ErrNotFound) {
		writeNotFound(w)
		return
	}
	if err != nil {
		writeInternalError(w)
		return
	}
	writeJSON(w, http.StatusOK, wrapResponse{
		RecoveryPublicKey: key.RecoveryPublicKey,
		Boxed:             wrap.Boxed,
		Nonce:             wrap.Nonce,
		SenderPublicKey:   wrap.SenderPublicKey,
	})
}

// ownShares reproduces `GET /auth/recovery/shares`: the caller's own quorum, 200 even when
// empty. There is no 404 on this route -- the relay returns the mapped list unguarded.
func (h *recoveryHandlers) ownShares(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())

	shares, err := h.routes.Recovery.SharesByUser(r.Context(), principal.ID)
	if err != nil {
		writeInternalError(w)
		return
	}
	body := make([]shareResponse, 0, len(shares))
	for _, share := range shares {
		body = append(body, toShareResponse(share))
	}
	writeJSON(w, http.StatusOK, body)
}

// guardianShares reproduces `GET /auth/recovery/shares/:userId`.
//
// The rule, exactly: take the target user's shares, keep those whose `guardianDeviceId` is one
// of the *caller's* device ids, and 404 if none remain. No relationship to the target user is
// required -- holding a device a share was sealed to is the authorization.
//
// The caller's devices are taken **filtered**: a revoked device does not match, so a guardian
// holding only a revoked device gets the stranger's 404. Decided in issue #97 -- see
// callerDeviceIDs for why, and for why this route is where the looser reading cost the most.
func (h *recoveryHandlers) guardianShares(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	targetUserID := r.PathValue("userId")

	callerDevices, err := h.callerDeviceIDs(r, principal.ID)
	if err != nil {
		writeInternalError(w)
		return
	}
	shares, err := h.routes.Recovery.SharesByUser(r.Context(), targetUserID)
	if err != nil {
		writeInternalError(w)
		return
	}
	body := make([]shareResponse, 0, len(shares))
	for _, share := range shares {
		if callerDevices[share.GuardianDeviceID] {
			body = append(body, toShareResponse(share))
		}
	}
	if len(body) == 0 {
		// 404, not 403 and not an empty list: a 403 would confirm the target user has a quorum
		// at all, and an empty 200 would say the same thing more quietly.
		writeNotFound(w)
		return
	}
	writeJSON(w, http.StatusOK, body)
}

// orgShares reproduces `GET /workspaces/:id/org-recovery/shares`: admin-gated, then every
// share for the workspace across every key generation.
func (h *recoveryHandlers) orgShares(w http.ResponseWriter, r *http.Request) {
	shares, ok := h.adminOrgShares(w, r)
	if !ok {
		return
	}
	body := make([]orgShareResponse, 0, len(shares))
	for _, share := range shares {
		body = append(body, toOrgShareResponse(share))
	}
	writeJSON(w, http.StatusOK, body)
}

// orgSharesForMe reproduces `GET /workspaces/:id/org-recovery/shares/me`: admin-gated **and**
// filtered to the caller's own devices, 404 when none match.
//
// Both checks, in that order. The gate first is what keeps a non-admin from learning whether
// the workspace has an org key at all.
func (h *recoveryHandlers) orgSharesForMe(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())

	shares, ok := h.adminOrgShares(w, r)
	if !ok {
		return
	}
	callerDevices, err := h.callerDeviceIDs(r, principal.ID)
	if err != nil {
		writeInternalError(w)
		return
	}
	body := make([]orgShareResponse, 0, len(shares))
	for _, share := range shares {
		if callerDevices[share.AdminDeviceID] {
			body = append(body, toOrgShareResponse(share))
		}
	}
	if len(body) == 0 {
		writeNotFound(w)
		return
	}
	writeJSON(w, http.StatusOK, body)
}

// adminOrgShares is the shared prologue of the two org routes: enforce the admin gate, then
// read the workspace's shares. Returns false once it has written a response.
//
// The gate is `canManage(effectiveRole(store, userId, { workspaceId }))`, which for a
// workspace-only scope is exactly one membership read -- see recovery.Repository.WorkspaceRole
// for why that reduction holds and when it would stop holding.
func (h *recoveryHandlers) adminOrgShares(w http.ResponseWriter, r *http.Request) ([]recovery.OrgShare, bool) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID := r.PathValue("id")

	role, err := h.routes.Recovery.WorkspaceRole(r.Context(), workspaceID, principal.ID)
	if errors.Is(err, recovery.ErrNotFound) {
		// Not a member. The relay reaches the same 403 through `effectiveRole` returning null,
		// which is also what a workspace that does not exist produces -- so a probe cannot
		// distinguish "no such workspace" from "not your workspace".
		writeForbidden(w)
		return nil, false
	}
	if err != nil {
		writeInternalError(w)
		return nil, false
	}
	if !recovery.CanManage(role) {
		writeForbidden(w)
		return nil, false
	}
	shares, err := h.routes.Recovery.OrgSharesByWorkspace(r.Context(), workspaceID)
	if err != nil {
		writeInternalError(w)
		return nil, false
	}
	return shares, true
}

// callerDeviceIDs is the caller's **live** device id set, revoked devices excluded.
//
// # Excluded by decision (issue #97)
//
// Six places asked "is this one of your devices" and they disagreed: five ownership gates
// ignored revocation and `/auth/recovery/status` filtered on it. Nothing in the source
// established which was intended, so this was decided rather than discovered -- revocation
// means one thing, and the safer reading is the one where revoking actually removes. Do not
// restore the unfiltered form from the observation that some other gate is looser; there is no
// looser one left.
//
// It matters most on these two routes, because holding a device a share was sealed to *is* the
// authorization: an unfiltered set would leave a revoked device able to unlock a guardian share
// or an org share, which is a credential revocation did not withdraw.
//
// Factored here so the two filters cannot drift apart, which is the failure mode where one of
// them quietly stops filtering revocations and the other does not -- the divergence this issue
// was filed about. Both call sites are pinned by tests; see TestGuardianFetchIgnoresRevokedDevices
// and TestOrgSharesForMeIgnoresRevokedDevices.
func (h *recoveryHandlers) callerDeviceIDs(r *http.Request, userID string) (map[string]bool, error) {
	devices, err := h.routes.Identity.DevicesByUser(r.Context(), userID)
	if err != nil {
		return nil, err
	}
	ids := make(map[string]bool, len(devices))
	for _, device := range devices {
		if device.Revoked() {
			continue
		}
		ids[device.ID] = true
	}
	return ids, nil
}

// --- error bodies ---------------------------------------------------------------------------
//
// The relay's exact strings (`{ error: "not found" }`, `{ error: "forbidden" }`), because
// clients already parse them and §3.2 moves these routes with no client change.

func writeNotFound(w http.ResponseWriter) {
	writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
}

func writeForbidden(w http.ResponseWriter) {
	writeJSON(w, http.StatusForbidden, map[string]string{"error": "forbidden"})
}

// writeInternalError answers a failed read.
//
// A fixed string with no detail: a driver error quotes the statement and sometimes the
// connection string, and these routes are reachable by any authenticated user. The reason
// belongs in a log, and the caller gets a status code.
func writeInternalError(w http.ResponseWriter) {
	writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal error"})
}
