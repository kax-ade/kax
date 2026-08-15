package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"strconv"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/auth"
	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/recovery"
)

/*
The six mutating recovery routes (§10.1), each gated by the writer generation.

Every rule below is the relay's, reproduced from `app.ts:604-670`, `recovery.routes.ts` and
`org-recovery.routes.ts`. The read side's preamble applies here too and is not repeated; what
follows is what is *different* about serving a write.

# 1. Why a refusal is 501 and not 4xx, 409 or 503

A refused write means "the generation row does not name this service", and the caller is
answered by notServedHere -- the same status and the same bytes as a deployment that serves no
writes at all. Each alternative leaks or misleads:

  - **4xx** says the client did something wrong. It did not. Nothing about the request, the
    token or the payload would change the outcome, so an error class that invites the client to
    fix its request is a lie that produces retries with edited bodies.
  - **409 Conflict** is the tempting one, because a generation mismatch really is a conflict.
    It also announces that the request was understood, evaluated against state, and rejected --
    which is precisely the fact that must not escape. A prober could then map which services
    hold which table groups by POSTing to them.
  - **503** invites retry-with-backoff against *this* service, and the correct action is to use
    the relay instead. A pre-flip deployment answering 503 to every recovery write for weeks
    would also read as an outage to every uptime check pointed at it.
  - **500** would be a lie in the other direction: nothing failed.

501 already means "this service does not implement this", and after the bump it stops appearing
at all. A refusal and an unconfigured deployment being byte-identical is the property, not a
coincidence -- see TestARefusedWriteIsIndistinguishableFromAnUnservedRoute, which asserts it for
an anonymous caller, a user token and a machine token.

What that property covers is the **response**: status, body and content type. It does not cover
*timing*, and cannot: a refused deployment opens a transaction and does two round trips to
Postgres before answering, and an unconfigured one answers from memory. Equalising that would
mean making a deployment with no write path query the database on every POST it is going to
refuse anyway. Raised in review and accepted deliberately, because what the timing reveals is
which of two deployment configurations is in force -- not the outcome of anyone's request, and
not anything about the account or workspace named in it.

# 2. Nothing observable happens before the gate

Every handler below reads and parses its body *first* and reports the result *last*: parse
failures, authorization decisions and validation errors are all raised from inside the callback
Writer.Do runs after asserting the generation. So a caller cannot tell a 400-worthy body from a
valid one, or an admin from a non-admin, while this service is not the writer -- they all get
the same 501. Ordering the checks the way the relay orders them would otherwise leak the rules
of a route this service is not yet serving.

The one thing that does run first is authentication, and the read side's registerRecoveryWrites
says why: the gate costs a database transaction, and an anonymous caller must not be able to
buy one.

# 3. The relay's own check order is preserved *within* the callback

Once the gate passes, the sequence has to match the relay exactly, because the status codes
differ by position:

  - shares:       parse (400) -> userId is the caller (403) -> threshold/count (400)
  - org-recovery: admin (403) -> parse (400) -> threshold/count (400)

Those two are in the opposite order to each other in the relay, and reproducing that faithfully
matters more than making them consistent: a non-admin sending a malformed org-recovery body
gets 403 from the relay and must get 403 from here.

# 4. Authorization is not uniform, and one route deliberately has almost none

`POST /auth/recovery/shares` deposits guardian shares and its only check is that the payload's
`userId` is the caller's own -- there is no consent step from the guardians whose devices the
shares are sealed to, because a share is ciphertext only that device can open. `DELETE
/auth/recovery/shares` has no check beyond authentication: it deletes the caller's own quorum.
The two org routes are workspace-admin gated through the same one membership read the org read
routes use (recovery.workspaceRoleQuery), so the four cannot drift apart.

# 5. Where `encoding/json` is looser than zod, and why that is left alone

Four divergences were found in review, all of them this service **accepting** something Fastify
plus zod refuses. Each is recorded rather than fixed, and the common reason is that closing them
means writing a second JSON layer whose job is to imitate a first one -- which is a larger and
more permanent drift risk than the thing it closes. None of them lets a caller reach a state
they could not reach through the relay with a canonical request.

  - **`"deviceWraps": null`.** zod's `.default([])` applies to an absent field, not to an
    explicit null, so the relay 400s. Go cannot tell the two apart for a slice, and treats both
    as none. The resulting state -- provisioned, no device wraps -- is exactly what omitting the
    field produces, and the wraps can still be added afterwards through `POST
    /auth/recovery/wrap`, which is the route that exists for it.
  - **Field names are matched case-insensitively.** `{"RecoveryPublicKey": ...}` is accepted here
    and stripped-then-rejected by zod. Making it case-sensitive means decoding into a map first
    and re-checking every key, i.e. a hand-rolled object validator.
  - **A duplicated key whose last value is null** keeps the earlier value here (a JSON null does
    not clear a Go `string`), where JavaScript keeps the null and zod rejects it.
  - **Content-Type is not checked.** Fastify parses only its registered types and answers 415
    otherwise. Reproducing that would mean reproducing Fastify's *error envelope*
    (`{statusCode, code, error, message}`), which is framework default rather than anything
    written in `packages/relay`, so an approximation would introduce a new divergence in the
    response body to remove one in the request handling. These routes are Bearer-authenticated,
    so nothing about content-type sniffing has a CSRF consequence here.

The oversized-body case belongs in the same bucket: Fastify answers 413 for a body over its 1
MiB limit and this answers 400, for the same "cannot read the envelope from the relay's source"
reason.
*/

// maxWriteBody bounds a request body.
//
// The relay has no equivalent limit -- Fastify's default `bodyLimit` is 1 MiB and it is not
// configured here -- so this matches that default rather than inventing a stricter one. It
// exists because these payloads are opaque strings with no schema-level length: without a bound,
// a single request could ask this process to buffer an unbounded body and then hand it to
// Postgres inside a transaction holding the generation lock, which is a cutover-blocking DoS
// rather than merely a memory one.
const maxWriteBody = 1 << 20

// The relay's error bodies, byte for byte, because §3.2 moves these routes with no client
// change and clients already parse these strings.
func writeBadRequest(w http.ResponseWriter) {
	writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bad request"})
}

func writeAlreadyProvisioned(w http.ResponseWriter) {
	// `ALREADY_PROVISIONED` in app.ts, not a generic conflict message.
	writeJSON(w, http.StatusConflict, map[string]string{"error": "recovery already provisioned"})
}

func writeOK(w http.ResponseWriter) {
	// `{ ok: true }`. Fastify sends 200 with this body for all six routes on success.
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// The route-level outcomes, as sentinels the write callback returns.
//
// Sentinels rather than each handler writing its response inline, because the response must not
// be written until the transaction has been rolled back or committed -- a handler that wrote a
// 403 from inside the callback and then hit a commit failure would have already answered.
// Returning them also guarantees the rollback: Writer.Do rolls back on any callback error, so
// "the relay would have answered 403 here" and "nothing was written" are the same statement.
var (
	errRouteBadRequest         = errors.New("bad request")
	errRouteForbidden          = errors.New("forbidden")
	errRouteNotFound           = errors.New("not found")
	errRouteAlreadyProvisioned = errors.New("recovery already provisioned")
)

type recoveryWriteHandlers struct {
	routes *RecoveryRoutes
}

// --- request bodies -------------------------------------------------------------------------
//
// The protocol schemas, transcribed from packages/protocol/src/relay.ts. Every string is
// `z.string().min(1)`, which is the *only* validation the relay performs on these payloads --
// they are client-side ciphertext neither service can open, so a length or format check here
// would refuse data the relay accepts. See internal/recovery's package doc.

type wrapEntryRequest struct {
	DeviceID        string `json:"deviceId"`
	Boxed           string `json:"boxed"`
	Nonce           string `json:"nonce"`
	SenderPublicKey string `json:"senderPublicKey"`
}

// valid is `RecoveryWrapEntry`: four non-empty strings.
func (r wrapEntryRequest) valid() bool {
	return r.DeviceID != "" && r.Boxed != "" && r.Nonce != "" && r.SenderPublicKey != ""
}

type provisionRequest struct {
	RecoveryPublicKey string             `json:"recoveryPublicKey"`
	RecoveryCodeWrap  string             `json:"recoveryCodeWrap"`
	DeviceWraps       []wrapEntryRequest `json:"deviceWraps"`
}

// valid is `RecoveryProvisionRequest`. `deviceWraps` is `.default([])`, so an absent array is
// valid and means none -- which a nil slice already expresses.
func (r provisionRequest) valid() bool {
	if r.RecoveryPublicKey == "" || r.RecoveryCodeWrap == "" {
		return false
	}
	for _, wrap := range r.DeviceWraps {
		if !wrap.valid() {
			return false
		}
	}
	return true
}

// jsonInt is `z.number().int()`: any JSON number with no fractional part.
//
// A plain Go `int` is **stricter than zod**, which is the direction this slice must not go.
// `encoding/json` refuses `2.0` and `2e0` into an `int` ("cannot unmarshal number 2.0"), while
// JavaScript parses both as the number 2 and `Number.isInteger(2)` is true, so the relay accepts
// them. A client that spells its counts that way is provisioned by the relay and rejected here.
//
// Worse than the rejection itself is where it lands: a parse failure is reported as 400 from the
// first line of every handler's callback, so a request with `threshold: 2.0` *and* another user's
// `userId` would answer 400 where the relay answers 403 -- a divergence in the check order the
// routes take care to reproduce. Found in review.
//
// The bound is left to the callers' own `>= 2` checks and to Postgres's `integer` column, exactly
// as it is for the relay: zod's `.int()` does not bound magnitude either, and a value too large
// for the column is a database error on both services rather than a validation rule on one.
type jsonInt int

func (v *jsonInt) UnmarshalJSON(raw []byte) error {
	number, err := strconv.ParseFloat(string(raw), 64)
	if err != nil {
		return fmt.Errorf("not a JSON number: %q", raw)
	}
	if math.IsInf(number, 0) || math.IsNaN(number) || number != math.Trunc(number) {
		return fmt.Errorf("not an integer: %q", raw)
	}
	if number > math.MaxInt32 || number < math.MinInt32 {
		// Refused rather than truncated. The columns are `integer`, so anything outside this
		// range fails at the database on both services; failing here keeps a silently wrapped
		// count from ever reaching the cross-field checks that decide whether a quorum is
		// consistent.
		return fmt.Errorf("out of range for an integer column: %q", raw)
	}
	*v = jsonInt(number)
	return nil
}

type shareEntryRequest struct {
	GuardianDeviceID string `json:"guardianDeviceId"`
	SealedShare      string `json:"sealedShare"`
	Nonce            string `json:"nonce"`
	SenderPublicKey  string `json:"senderPublicKey"`
}

type shareProvisionRequest struct {
	UserID      string              `json:"userId"`
	Threshold   jsonInt             `json:"threshold"`
	TotalShares jsonInt             `json:"totalShares"`
	Shares      []shareEntryRequest `json:"shares"`
}

// valid is `RecoveryShareProvisionRequest`'s *schema* half only: non-empty strings, both counts
// integers >= 2, and at least two shares.
//
// The `threshold > totalShares` and `shares.length !== totalShares` checks are deliberately
// **not** here: the relay performs them in the handler, after the 403 on a mismatched `userId`,
// so folding them into the schema check would move a 400 in front of a 403. See provisionShares.
func (r shareProvisionRequest) valid() bool {
	if r.UserID == "" || r.Threshold < 2 || r.TotalShares < 2 || len(r.Shares) < 2 {
		return false
	}
	for _, share := range r.Shares {
		if share.GuardianDeviceID == "" || share.SealedShare == "" ||
			share.Nonce == "" || share.SenderPublicKey == "" {
			return false
		}
	}
	return true
}

type orgShareEntryRequest struct {
	AdminDeviceID   string `json:"adminDeviceId"`
	SealedShare     string `json:"sealedShare"`
	Nonce           string `json:"nonce"`
	SenderPublicKey string `json:"senderPublicKey"`
}

type orgProvisionRequest struct {
	OrgRecoveryPublicKey string                 `json:"orgRecoveryPublicKey"`
	Threshold            jsonInt                `json:"threshold"`
	TotalShares          jsonInt                `json:"totalShares"`
	Shares               []orgShareEntryRequest `json:"shares"`
}

// valid is `OrgRecoveryProvisionRequest`'s schema half. Same split as above: the cross-field
// count checks live in the handler, where the relay has them.
func (r orgProvisionRequest) valid() bool {
	if r.OrgRecoveryPublicKey == "" || r.Threshold < 2 || r.TotalShares < 2 || len(r.Shares) < 2 {
		return false
	}
	for _, share := range r.Shares {
		if share.AdminDeviceID == "" || share.SealedShare == "" ||
			share.Nonce == "" || share.SenderPublicKey == "" {
			return false
		}
	}
	return true
}

// --- handlers ---------------------------------------------------------------------------------

// provision reproduces `POST /auth/recovery/provision` (app.ts:604).
//
//	parse (400) -> already provisioned (409) -> write the key -> wrap the caller's own devices
//
// Two details of the relay's that look like oversights and are reproduced anyway:
//
//   - A wrap naming a device the caller does not own is **skipped silently** (`continue`), not
//     rejected. Answering 400 instead would refuse a whole provisioning that the relay accepts
//     partially, during account setup.
//   - The key write's result is not checked. `setUserRecoveryKey` returns null for a user id
//     that matches nothing and the relay still answers `{ok:true}`; behind an authenticated
//     route that cannot happen, and inventing a 404 would be a client-visible divergence.
//
// One divergence is deliberate and worth naming, because it is a *strengthening*: the relay
// commits the key before it upserts each wrap, so a failure part-way through the loop leaves the
// key committed and some wraps missing. Here the whole thing is one transaction. Raised in
// review as a compatibility question; the answer is that the failure it changes the shape of is
// not reachable -- `UserRecoveryWrap` carries a foreign key on `userId` only, verified against
// the live schema, so a device disappearing mid-request cannot fail an upsert. What remains is
// that a genuine database failure rolls back rather than half-commits, and a half-provisioned
// account is precisely the state UserKey has to treat as un-provisioned.
//
// The 409 read happens *inside* the write transaction and takes a row lock, which the relay's
// does not. Being inside the transaction is not by itself enough -- the generation row's lock is
// a *share* lock and does not serialise two `cadre-api` writers -- so Session.HasRecoveryKey
// locks the user row; see its comment for the un-recoverable account that results without it.
// Stricter than the relay, in the direction "provisions once" already promises.
func (h *recoveryWriteHandlers) provision(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	body, parseErr := decodeBody[provisionRequest](r)

	h.write(w, r, func(ctx context.Context, session *recovery.Session) error {
		if parseErr != nil || !body.valid() {
			return errRouteBadRequest
		}
		provisioned, err := session.HasRecoveryKey(ctx, principal.ID)
		if err != nil {
			return err
		}
		if provisioned {
			return errRouteAlreadyProvisioned
		}
		ownDevices, err := session.OwnDeviceIDs(ctx, principal.ID)
		if err != nil {
			return err
		}
		if err := session.SetUserRecoveryKey(ctx, principal.ID,
			body.RecoveryPublicKey, body.RecoveryCodeWrap); err != nil {
			return err
		}
		for _, wrap := range body.DeviceWraps {
			if !ownDevices[wrap.DeviceID] {
				continue // only wrap own devices -- the relay's own comment
			}
			if err := session.UpsertUserRecoveryWrap(ctx, principal.ID,
				wrap.DeviceID, wrap.Boxed, wrap.Nonce, wrap.SenderPublicKey); err != nil {
				return err
			}
		}
		return nil
	})
}

// wrap reproduces `POST /auth/recovery/wrap` (app.ts:649): an existing device fulfils a
// sibling's missing wrap.
//
//	parse (400) -> the device is the caller's (400, not 403) -> upsert
//
// 400 rather than 403 for a device the caller does not own is the relay's choice and is
// reproduced: it does not distinguish "no such device" from "somebody else's device", so a
// probe cannot enumerate device ids.
//
// The ownership set includes revoked devices, matching `store.listDevices` -- see
// Session.OwnDeviceIDs.
func (h *recoveryWriteHandlers) wrap(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	body, parseErr := decodeBody[wrapEntryRequest](r)

	h.write(w, r, func(ctx context.Context, session *recovery.Session) error {
		if parseErr != nil || !body.valid() {
			return errRouteBadRequest
		}
		ownDevices, err := session.OwnDeviceIDs(ctx, principal.ID)
		if err != nil {
			return err
		}
		if !ownDevices[body.DeviceID] {
			return errRouteBadRequest
		}
		return session.UpsertUserRecoveryWrap(ctx, principal.ID,
			body.DeviceID, body.Boxed, body.Nonce, body.SenderPublicKey)
	})
}

// provisionShares reproduces `POST /auth/recovery/shares` (recovery.routes.ts).
//
//	parse (400) -> userId is the caller (403) -> threshold/count (400) -> replace the quorum
//
// The order is the relay's and the middle step is the whole authorization rule: a caller may
// only deposit shares of *their own* secret. There is no check on the guardian devices at all --
// not that they exist, not that they belong to anyone in particular -- because a share is
// ciphertext only the holder of that device can open, and `RecoveryShare` carries no foreign
// key on `guardianDeviceId` to check against even if there were a rule to enforce.
//
// The two count checks are cross-field, so they sit here rather than in the schema half: the
// relay evaluates them *after* the 403, and a schema that folded them in would answer 400 to a
// caller who should be told 403.
func (h *recoveryWriteHandlers) provisionShares(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	body, parseErr := decodeBody[shareProvisionRequest](r)

	h.write(w, r, func(ctx context.Context, session *recovery.Session) error {
		if parseErr != nil || !body.valid() {
			return errRouteBadRequest
		}
		if body.UserID != principal.ID {
			return errRouteForbidden
		}
		if body.Threshold > body.TotalShares || len(body.Shares) != int(body.TotalShares) {
			return errRouteBadRequest
		}
		shares := make([]recovery.NewShare, 0, len(body.Shares))
		for _, share := range body.Shares {
			shares = append(shares, recovery.NewShare{
				GuardianDeviceID: share.GuardianDeviceID,
				Threshold:        int(body.Threshold),
				TotalShares:      int(body.TotalShares),
				SealedShare:      share.SealedShare,
				Nonce:            share.Nonce,
				SenderPublicKey:  share.SenderPublicKey,
			})
		}
		return session.ReplaceRecoveryShares(ctx, principal.ID, shares)
	})
}

// deleteShares reproduces `DELETE /auth/recovery/shares`: `replaceRecoveryShares(id, [])`.
//
// No body, no check beyond authentication, and 200 even when there was nothing to delete -- the
// caller is deleting their own quorum, and reporting 404 for an already-empty one would tell a
// client to handle a case that is not an error.
func (h *recoveryWriteHandlers) deleteShares(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())

	h.write(w, r, func(ctx context.Context, session *recovery.Session) error {
		return session.ReplaceRecoveryShares(ctx, principal.ID, nil)
	})
}

// provisionOrgRecovery reproduces `POST /workspaces/:id/org-recovery` (org-recovery.routes.ts).
//
//	admin (403) -> parse (400) -> threshold/count (400) -> set the key and replace this
//	generation's shares (404 if no such workspace)
//
// Admin **before** parse, which is the opposite of the guardian route above. That is the relay's
// order and it is the safer one anyway: a non-admin learns nothing about the payload schema.
func (h *recoveryWriteHandlers) provisionOrgRecovery(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID := r.PathValue("id")
	body, parseErr := decodeBody[orgProvisionRequest](r)

	h.write(w, r, func(ctx context.Context, session *recovery.Session) error {
		if err := requireWorkspaceAdmin(ctx, session, workspaceID, principal.ID); err != nil {
			return err
		}
		if parseErr != nil || !body.valid() {
			return errRouteBadRequest
		}
		if body.Threshold > body.TotalShares || len(body.Shares) != int(body.TotalShares) {
			return errRouteBadRequest
		}
		shares := make([]recovery.NewOrgShare, 0, len(body.Shares))
		for _, share := range body.Shares {
			shares = append(shares, recovery.NewOrgShare{
				AdminDeviceID:   share.AdminDeviceID,
				Threshold:       int(body.Threshold),
				TotalShares:     int(body.TotalShares),
				SealedShare:     share.SealedShare,
				Nonce:           share.Nonce,
				SenderPublicKey: share.SenderPublicKey,
			})
		}
		found, err := session.ProvisionOrgRecovery(ctx, workspaceID,
			body.OrgRecoveryPublicKey, shares)
		if err != nil {
			return err
		}
		if !found {
			// `provisionOrgRecovery` returning null. Unreachable in practice -- the admin gate
			// above already required a membership row, which has a foreign key into Workspace --
			// but reproduced because the relay reproduces it and a future scope change could
			// make it reachable.
			return errRouteNotFound
		}
		return nil
	})
}

// clearOrgRecovery reproduces `DELETE /workspaces/:id/org-recovery`.
//
//	admin (403) -> clear the key and delete *every* generation's shares (404 if no such workspace)
//
// The relay's own note, unchanged: existing archives' "org" key wraps are not rewritten here, so
// this makes them unrecoverable through the org quorum. That is the route's documented
// behaviour and not something reproducing it introduces.
func (h *recoveryWriteHandlers) clearOrgRecovery(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	workspaceID := r.PathValue("id")

	h.write(w, r, func(ctx context.Context, session *recovery.Session) error {
		if err := requireWorkspaceAdmin(ctx, session, workspaceID, principal.ID); err != nil {
			return err
		}
		found, err := session.ClearOrgRecovery(ctx, workspaceID)
		if err != nil {
			return err
		}
		if !found {
			return errRouteNotFound
		}
		return nil
	})
}

// requireWorkspaceAdmin is `canManage(effectiveRole(store, userId, { workspaceId }))`, run on
// the write transaction.
//
// Same reduction, same query and same 403-for-a-missing-workspace as the read routes'
// adminOrgShares -- they share recovery.workspaceRoleQuery so the four org routes cannot end up
// with different ideas of who may manage a workspace.
func requireWorkspaceAdmin(ctx context.Context, session *recovery.Session, workspaceID, userID string) error {
	role, err := session.WorkspaceRole(ctx, workspaceID, userID)
	if errors.Is(err, recovery.ErrNotFound) {
		// Not a member. The relay reaches the same 403 through `effectiveRole` returning null,
		// which is also what a workspace that does not exist produces -- so a probe cannot
		// distinguish "no such workspace" from "not your workspace".
		return errRouteForbidden
	}
	if err != nil {
		return err
	}
	if !recovery.CanManage(role) {
		return errRouteForbidden
	}
	return nil
}

// --- the gate and the response mapping --------------------------------------------------------

// write runs one gated write and maps its outcome to the relay's status code.
//
// The refusal branch is the load-bearing one: it answers notServedHere, which is the *same
// function* an unconfigured deployment's routes are registered with, so the two cannot drift
// into distinguishable responses. See TestARefusedWriteIsIndistinguishableFromAnUnservedRoute.
func (h *recoveryWriteHandlers) write(w http.ResponseWriter, r *http.Request, fn func(context.Context, *recovery.Session) error) {
	err := h.routes.Writes.Do(r.Context(), fn)

	switch {
	case err == nil:
		writeOK(w)
	case errors.Is(err, recovery.ErrNotWriter):
		// Not a client error and not a server fault: the generation row does not name this
		// service. Answered exactly as "this service does not serve writes here", because those
		// two facts must not be distinguishable from outside -- see the file preamble.
		notServedHere(w, r)
	case errors.Is(err, errRouteBadRequest):
		writeBadRequest(w)
	case errors.Is(err, errRouteForbidden):
		writeForbidden(w)
	case errors.Is(err, errRouteNotFound):
		writeNotFound(w)
	case errors.Is(err, errRouteAlreadyProvisioned):
		writeAlreadyProvisioned(w)
	default:
		// A driver error, a failed commit, a missing generation row. Fixed string with no
		// detail, for the reason writeInternalError gives: a driver error quotes the statement
		// and sometimes the connection string.
		writeInternalError(w)
	}
}

// decodeBody reads and parses a request body, deferring the failure to the caller.
//
// The error is *returned rather than answered*, and every handler above reports it from inside
// the write callback. That is what keeps a malformed body from producing a 400 while this
// service is not the writer -- which would tell a caller that the route parses bodies here, and
// therefore that it is a real write route waiting on a cutover.
//
// An absent body is not an error: `DELETE /auth/recovery/shares` sends none, and Fastify treats
// an empty body as `undefined` which the schemas with no required fields accept. The handlers
// that require fields reject it through their own `valid()`.
func decodeBody[T any](r *http.Request) (T, error) {
	var body T
	if r.Body == nil {
		return body, nil
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxWriteBody+1))
	if err != nil {
		return body, err
	}
	if len(raw) > maxWriteBody {
		return body, errors.New("request body is too large")
	}
	if len(raw) == 0 {
		return body, nil
	}
	// DisallowUnknownFields is deliberately **not** set: zod's default is to strip unknown keys,
	// not to reject them, so refusing an extra field would refuse a request the relay accepts --
	// including every request from a client one version ahead of this service.
	if err := json.Unmarshal(raw, &body); err != nil {
		return body, err
	}
	return body, nil
}
