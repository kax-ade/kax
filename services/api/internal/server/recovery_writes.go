package server

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strconv"

	"github.com/kax-ade/kax/services/api/internal/auth"
	"github.com/kax-ade/kax/services/api/internal/recovery"
)

/*
The seven mutating recovery routes (§10.1), each gated by the writer generation.

Six of the seven reproduce the relay's rules exactly, from `app.ts:604-670`, `recovery.routes.ts`
and `org-recovery.routes.ts`. The read side's preamble applies here too and is not repeated; what
follows is what is *different* about serving a write.

The seventh, `PUT /auth/recovery/code-wrap` (replaceCodeWrap), has **no relay counterpart**: it is
new surface for recovery-code rotation, so it is the one route here answering a status the relay
never sent (204) and the one whose shape was chosen rather than transcribed. Everything else about
it -- the writer gate, the 501, reading the body before the gate, the strict member decode -- is
the same as its six neighbours, because those properties are about serving a write here and not
about which relay route is being shadowed.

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

# 5. Where `encoding/json` was looser than zod

Four divergences were found in review, all of them this service **accepting** something Fastify
plus zod refuses. Three were closed by reading bodies member by member instead of into struct
tags -- see requestbody.go and internal/jsonx, and issue #105 for why a second answer to that
question was not an option:

  - **`"deviceWraps": null`.** zod's `.default([])` applies to an absent field, not to an
    explicit null. A Go slice cannot tell the two apart; jsonx.OptionalArray can.
  - **Field names were matched case-insensitively**, so `{"RecoveryPublicKey": ...}` was accepted
    here and stripped-then-rejected by zod. Members are now found by exact name.
  - **A duplicated key whose last value is null** kept the earlier value here, because a JSON
    null does not clear a Go `string`. A map decode takes the last occurrence, as JavaScript
    does, and a null is then refused.

The fourth is still open and is recorded in requestbody.go with the oversized-body case:
Content-Type is not checked, because reproducing Fastify's 415 means reproducing its error
envelope.
*/

// The relay's error bodies, byte for byte, because §3.2 moves these routes with no client
// change and clients already parse these strings.
func writeBadRequest(w http.ResponseWriter) {
	writeJSON(w, http.StatusBadRequest, map[string]string{"error": "bad request"})
}

func writeAlreadyProvisioned(w http.ResponseWriter) {
	// `ALREADY_PROVISIONED` in app.ts, not a generic conflict message.
	writeJSON(w, http.StatusConflict, map[string]string{"error": "recovery already provisioned"})
}

func writeLastRootWrap(w http.ResponseWriter) {
	// Says what to do about it, unlike the generic conflicts: the remedy is a specific ordering
	// (add the other wrap, then remove this one) and a user who is only told "conflict" will
	// reasonably retry the same request.
	writeJSON(w, http.StatusConflict, map[string]string{
		"error": "that wrap of this account's root key has to stay; add another kind first, and note " +
			"that a recovery-code wrap cannot be removed at all in this release",
	})
}

func writeOK(w http.ResponseWriter) {
	// `{ ok: true }`. Fastify sends 200 with this body for all six routes it serves. The seventh,
	// `PUT /auth/recovery/code-wrap`, is not one of them and answers 204 -- see writeNoContent.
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
	errCodeWrapChanged         = errors.New("recovery code changed")
	errRouteForbidden          = errors.New("forbidden")
	errRouteNotFound           = errors.New("not found")
	errRouteAlreadyProvisioned = errors.New("recovery already provisioned")
	// errRouteLastRootWrap is the refusal to delete an account's only remaining root wrap, which
	// would destroy every archive it owns. A 409 rather than a 403: the caller is allowed to do
	// this in general, and the state is what refuses -- so the remedy is "add the other wrap
	// first", which is a conflict's sentence and not a permission's.
	errRouteLastRootWrap = errors.New("that is the last root wrap")
	// errRouteSecureTierChosen refuses a password wrap to an account that chose secure tier, unless
	// the write is the explicit switch back (#872). 409 with its own text, so a client can tell it
	// from a failure: the state refuses, and the remedy is the Settings switch.
	errRouteSecureTierChosen = errors.New("secure tier chosen")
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
//
// The `json:` tags are **descriptive, not load-bearing**: each decoder below names the members it
// reads, because struct-tag matching is case-insensitive. The tags keep the wire name next to the
// field it fills, and TestTheDecodedShapeIsStillTheProtocolShape holds the two together.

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

// readWrapEntry is `RecoveryWrapEntry`'s members. Shared by the body of `POST
// /auth/recovery/wrap` and the elements of `deviceWraps`, which are the same schema.
func readWrapEntry(r reader) wrapEntryRequest {
	return wrapEntryRequest{
		DeviceID:        r.str("deviceId"),
		Boxed:           r.str("boxed"),
		Nonce:           r.str("nonce"),
		SenderPublicKey: r.str("senderPublicKey"),
	}
}

func decodeWrapEntryRequest(raw []byte) (wrapEntryRequest, error) {
	return decodeObject(raw, readWrapEntry)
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

func decodeProvisionRequest(raw []byte) (provisionRequest, error) {
	return decodeObject(raw, func(r reader) provisionRequest {
		body := provisionRequest{
			RecoveryPublicKey: r.str("recoveryPublicKey"),
			RecoveryCodeWrap:  r.str("recoveryCodeWrap"),
		}
		// `.default([])`: absent is none, and an explicit null is a schema failure rather than
		// another spelling of absent. See jsonx.OptionalArray.
		for _, element := range r.optionalArray("deviceWraps") {
			body.DeviceWraps = append(body.DeviceWraps, readWrapEntry(r.object(element)))
		}
		return body
	})
}

type resetRecoveryRequest struct {
	RecoveryPublicKey   string             `json:"recoveryPublicKey"`
	RecoveryCodeWrap    string             `json:"recoveryCodeWrap"`
	ConfirmReset        bool               `json:"confirmReset"`
	KeepCurrentDeviceID string             `json:"keepCurrentDeviceId,omitempty"`
	DeviceWraps         []wrapEntryRequest `json:"deviceWraps"`
}

func (r resetRecoveryRequest) valid() bool {
	if !r.ConfirmReset || r.RecoveryPublicKey == "" || r.RecoveryCodeWrap == "" {
		return false
	}
	for _, wrap := range r.DeviceWraps {
		if !wrap.valid() {
			return false
		}
	}
	return true
}

func decodeResetRecoveryRequest(raw []byte) (resetRecoveryRequest, error) {
	return decodeObject(raw, func(r reader) resetRecoveryRequest {
		confirm := r.optionalBool("confirmReset")
		keep := r.optionalStr("keepCurrentDeviceId", 1)
		body := resetRecoveryRequest{
			RecoveryPublicKey: r.str("recoveryPublicKey"),
			RecoveryCodeWrap:  r.str("recoveryCodeWrap"),
			ConfirmReset:      confirm != nil && *confirm,
		}
		if keep != nil {
			body.KeepCurrentDeviceID = *keep
		}
		for _, element := range r.optionalArray("deviceWraps") {
			body.DeviceWraps = append(body.DeviceWraps, readWrapEntry(r.object(element)))
		}
		return body
	})
}

type codeWrapReplaceRequest struct {
	RecoveryCodeWrap string `json:"recoveryCodeWrap"`
}

// valid is `RecoveryCodeWrapReplaceRequest`: one non-empty string.
func (r codeWrapReplaceRequest) valid() bool {
	return r.RecoveryCodeWrap != ""
}

// decodeReplaceCodeWrapRequest reads `PUT /auth/recovery/code-wrap`'s body.
//
// One member, and it is the *only* member -- see replaceCodeWrap for why a `recoveryPublicKey`
// must never be added here. Read through the same decodeObject the others use, so a body spelling
// the member as a case variant beside the real one (`{"recoveryCodeWrap":"new","RECOVERYCODEWRAP":
// "..."}`) cannot choose which string gets written; a struct decode would take the variant. See
// decodebody_test.go.
func decodeReplaceCodeWrapRequest(raw []byte) (codeWrapReplaceRequest, error) {
	return decodeObject(raw, func(r reader) codeWrapReplaceRequest {
		return codeWrapReplaceRequest{RecoveryCodeWrap: r.str("recoveryCodeWrap")}
	})
}

type rootWrapPutRequest struct {
	Wrap string `json:"wrap"`
	// ChooseNormalTier marks the write as the user's explicit switch to normal tier (#872): the
	// only password-wrap write an account that chose secure tier accepts. Optional boolean.
	ChooseNormalTier bool `json:"chooseNormalTier"`
}

// valid is one non-empty opaque string, as every blob on this path is. The *kind* is not in the
// body -- it is the path segment, so a request cannot name one kind in its URL and another in its
// payload and leave the two writers to disagree about which was meant.
func (r rootWrapPutRequest) valid() bool {
	return r.Wrap != ""
}

func decodeRootWrapPutRequest(raw []byte) (rootWrapPutRequest, error) {
	return decodeObject(raw, func(r reader) rootWrapPutRequest {
		choose := r.optionalBool("chooseNormalTier")
		return rootWrapPutRequest{Wrap: r.str("wrap"), ChooseNormalTier: choose != nil && *choose}
	})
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

func decodeShareProvisionRequest(raw []byte) (shareProvisionRequest, error) {
	return decodeObject(raw, func(r reader) shareProvisionRequest {
		body := shareProvisionRequest{
			UserID:      r.str("userId"),
			Threshold:   r.integer("threshold"),
			TotalShares: r.integer("totalShares"),
		}
		// `.min(2)` is valid()'s, and the cross-field count checks are the handler's -- see
		// provisionShares for why folding either in here would move a 400 in front of a 403.
		for _, element := range r.array("shares") {
			share := r.object(element)
			body.Shares = append(body.Shares, shareEntryRequest{
				GuardianDeviceID: share.str("guardianDeviceId"),
				SealedShare:      share.str("sealedShare"),
				Nonce:            share.str("nonce"),
				SenderPublicKey:  share.str("senderPublicKey"),
			})
		}
		return body
	})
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

func decodeOrgProvisionRequest(raw []byte) (orgProvisionRequest, error) {
	return decodeObject(raw, func(r reader) orgProvisionRequest {
		body := orgProvisionRequest{
			OrgRecoveryPublicKey: r.str("orgRecoveryPublicKey"),
			Threshold:            r.integer("threshold"),
			TotalShares:          r.integer("totalShares"),
		}
		for _, element := range r.array("shares") {
			share := r.object(element)
			body.Shares = append(body.Shares, orgShareEntryRequest{
				AdminDeviceID:   share.str("adminDeviceId"),
				SealedShare:     share.str("sealedShare"),
				Nonce:           share.str("nonce"),
				SenderPublicKey: share.str("senderPublicKey"),
			})
		}
		return body
	})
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
// a *share* lock and does not serialise two `kax-api` writers -- so Session.HasRecoveryKey
// locks the user row; see its comment for the un-recoverable account that results without it.
// Stricter than the relay, in the direction "provisions once" already promises.
func (h *recoveryWriteHandlers) provision(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	body, parseErr := decodeBody(r, decodeProvisionRequest)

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
				// Only wrap own devices -- the relay's own comment. "Own" excludes revoked ones
				// (#97), so a wrap for the caller's revoked device is skipped here too, rather
				// than stored where `/auth/recovery/status` would never report it.
				continue
			}
			if err := session.UpsertUserRecoveryWrap(ctx, principal.ID,
				wrap.DeviceID, wrap.Boxed, wrap.Nonce, wrap.SenderPublicKey); err != nil {
				return err
			}
		}
		return nil
	})
}

// A separate route fails closed against older servers that ignore If-Match.
func (h *recoveryWriteHandlers) replaceCodeWrapConditional(w http.ResponseWriter, r *http.Request) {
	if len(r.Header.Values("If-Match")) != 1 || r.Header.Get("If-Match") == "" {
		writeBadRequest(w)
		return
	}
	h.replaceCodeWrap(w, r)
}

// replaceCodeWrap serves `PUT /auth/recovery/code-wrap`: re-seal the existing recovery secret
// under a freshly generated code.
//
//	parse (400) -> replace the wrap where the account is provisioned (404 if it is not) -> 204
//
// The only route in this file that is not a reproduction of a relay route, so it answers **204 with
// no body** rather than the relay's `{ok:true}`: there is no existing client parsing a response
// here, and a resource replace that returns nothing has nothing for an envelope to wrap.
//
// # `recoveryPublicKey` is absent from the request by design
//
// Rotating the code re-wraps the same secret. `recoveryPublicKey` is unchanged, so every
// `ArchiveKeyWrap`, every other device's `UserRecoveryWrap` and every guardian `RecoveryShare`
// still open -- which is exactly what makes this safe where re-minting a key is not. Accepting a
// public key here would demote "must not change the key" to a comparison a future diff can get
// wrong, and getting it wrong orphans every archive wrap the account owns. Neither
// codeWrapReplaceRequest nor Session.ReplaceUserRecoveryCodeWrap has a field or a column for one:
// do not add either. Leak containment is a different feature (design §1).
//
// # No pre-read, and no lock
//
// The provisioned check is the writer's `WHERE` clause, not a HasRecoveryKey call. `provision`
// needs that read (and its `FOR UPDATE`) because it chooses between writing and answering 409
// across two statements; one conditional UPDATE has no read-then-write window to protect. See
// Session.ReplaceUserRecoveryCodeWrap, which also records why two concurrent rotations are
// allowed to race.
func (h *recoveryWriteHandlers) replaceCodeWrap(w http.ResponseWriter, r *http.Request) {
	if tags := r.Header.Values("If-Match"); len(tags) > 1 || (len(tags) == 1 && tags[0] == "") {
		writeBadRequest(w)
		return
	}
	principal, _ := auth.PrincipalFrom(r.Context())
	body, parseErr := decodeBody(r, decodeReplaceCodeWrapRequest)

	h.writeNoContent(w, r, func(ctx context.Context, session *recovery.Session) error {
		if parseErr != nil || !body.valid() {
			return errRouteBadRequest
		}
		if tag := r.Header.Get("If-Match"); tag != "" {
			match, err := session.LockCodeWrap(ctx, principal.ID, tag)
			if err != nil {
				return err
			}
			if !match {
				return errCodeWrapChanged
			}
		}
		err := session.ReplaceUserRecoveryCodeWrap(ctx, principal.ID, body.RecoveryCodeWrap)
		if errors.Is(err, recovery.ErrNotFound) {
			// Nothing to re-wrap. Same 404 `GET /auth/recovery/code-wrap` answers for the same
			// account, so the pair on this path agrees about what "provisioned" means -- both
			// reduce to recovery.userKeyProvisioned.
			return errRouteNotFound
		}
		return err
	})
}

// putRootWrap serves `PUT /auth/recovery/root-wrap/{kind}`: add or replace one wrap of the root.
//
// New surface with no relay counterpart, so it answers 204 like its neighbour replaceCodeWrap
// rather than the `{ok:true}` the transcribed six send.
//
// # What this route cannot do, by construction
//
// It carries **no `recoveryPublicKey`**, for the reason spelled out on
// `Session.ReplaceUserRecoveryCodeWrap`: a new public key written beside a new wrap orphans every
// `ArchiveKeyWrap`, `UserRecoveryWrap` and `RecoveryShare` sealed to the old one, silently and
// unrecoverably. `rootWrapPutRequest` has no field that could carry one and the store's statement
// has no column for one, so the mistake is unrepresentable rather than guarded against.
//
// It also cannot *create* a root. An un-provisioned account takes the same 404 that
// `GET /auth/recovery/root-wrap/{kind}` answers, so the pair agrees about what provisioned means.
func (h *recoveryWriteHandlers) putRootWrap(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	kind := recovery.RootWrapKind(r.PathValue("kind"))
	body, parseErr := decodeBody(r, decodeRootWrapPutRequest)

	h.writeNoContent(w, r, func(ctx context.Context, session *recovery.Session) error {
		if parseErr != nil || !body.valid() {
			return errRouteBadRequest
		}
		// Checked after the gate like every other validation here, so a caller cannot learn from
		// a 400-vs-501 which deployment serves this table group. See §2 of the package doc.
		if kind != recovery.RootWrapPassword && kind != recovery.RootWrapCode {
			return errRouteBadRequest
		}
		err := session.UpsertRootWrap(ctx, principal.ID, kind, body.Wrap, body.ChooseNormalTier)
		if errors.Is(err, recovery.ErrNotFound) {
			return errRouteNotFound
		}
		if errors.Is(err, recovery.ErrSecureTierChosen) {
			return errRouteSecureTierChosen
		}
		return err
	})
}

// deleteRootWrap serves `DELETE /auth/recovery/root-wrap/{kind}`.
//
// Refuses the last wrap with a 409 -- see `Session.DeleteRootWrap`, which is where the refusal
// lives so that it holds for every caller rather than for this route only. A tier switch adds the
// incoming wrap *before* dropping the outgoing one, and the reverse order is not equivalent: it
// passes through a state where the account's root is unreachable, and a crash in that window is
// permanent data loss.
func (h *recoveryWriteHandlers) deleteRootWrap(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	kind := recovery.RootWrapKind(r.PathValue("kind"))

	h.writeNoContent(w, r, func(ctx context.Context, session *recovery.Session) error {
		if kind != recovery.RootWrapPassword && kind != recovery.RootWrapCode {
			return errRouteBadRequest
		}
		err := session.DeleteRootWrap(ctx, principal.ID, kind)
		switch {
		case errors.Is(err, recovery.ErrLastRootWrap), errors.Is(err, recovery.ErrUndeletableRootWrap):
			// One status for both, and the shared body says what to do. They are the same sentence
			// from the caller's side -- "that wrap has to stay" -- and distinguishing them would
			// tell an unauthenticated prober which kinds exist for this account.
			return errRouteLastRootWrap
		case errors.Is(err, recovery.ErrNotFound):
			return errRouteNotFound
		}
		return err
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
// The ownership set **excludes** revoked devices (issue #97), so the caller's own revoked
// device takes the same 400 a stranger's does -- see Session.OwnDeviceIDs for the decision and
// for the unreconcilable wrap the old behaviour stored.
func (h *recoveryWriteHandlers) wrap(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	body, parseErr := decodeBody(r, decodeWrapEntryRequest)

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
	body, parseErr := decodeBody(r, decodeShareProvisionRequest)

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
	body, parseErr := decodeBody(r, decodeOrgProvisionRequest)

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

// validateKeepCurrentDevice ensures that when a caller asks to preserve the current device during
// rung-4 account reset, the request actually came from a device-bound token for that exact device.
// An arbitrary device ID or a password-login token (empty DeviceID) is refused.
func validateKeepCurrentDevice(principal auth.Principal, keepCurrentDeviceID string) error {
	if keepCurrentDeviceID == "" {
		return nil
	}
	if principal.DeviceID == "" || principal.DeviceID != keepCurrentDeviceID {
		return errRouteForbidden
	}
	return nil
}

// reset implements `POST /auth/recovery/reset` (rung 4 account reset, #996 §4).
//
// Replaces the account's lost root key with a newly minted root, revokes all other devices,
// de-registers owned machines, bumps the user's authorization epoch, and tombstones existing
// unopenable archives via `api.resource_tombstone` ("encrypted with a key that no longer exists").
func (h *recoveryWriteHandlers) reset(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	body, parseErr := decodeBody(r, decodeResetRecoveryRequest)
	var report recovery.AccountResetReport
	h.writeThen(w, r, func(w http.ResponseWriter) {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":                   true,
			"revokedDevices":       report.RevokedDevices,
			"deregisteredMachines": report.DeregisteredMachines,
			"tombstonedArchives":   report.TombstonedArchives,
		})
	}, func(ctx context.Context, s *recovery.Session) error {
		if parseErr != nil || !body.valid() {
			return errRouteBadRequest
		}
		if err := validateKeepCurrentDevice(principal, body.KeepCurrentDeviceID); err != nil {
			return err
		}
		if h.routes.Lifecycle == nil {
			return recovery.ErrLifecycleRequired
		}
		wraps := make([]recovery.DeviceWrapInput, 0, len(body.DeviceWraps))
		for _, entry := range body.DeviceWraps {
			wraps = append(wraps, recovery.DeviceWrapInput{
				DeviceID:        entry.DeviceID,
				Boxed:           entry.Boxed,
				Nonce:           entry.Nonce,
				SenderPublicKey: entry.SenderPublicKey,
			})
		}
		var err error
		report, err = s.ResetAccountRecovery(
			ctx,
			h.routes.Lifecycle,
			principal.ID,
			body.RecoveryPublicKey,
			body.RecoveryCodeWrap,
			body.KeepCurrentDeviceID,
			wraps,
		)
		if errors.Is(err, recovery.ErrNotFound) {
			return errRouteNotFound
		}
		return err
	})
}

// write runs one gated write and maps its outcome to the relay's status code, answering
// `{ok:true}` on success -- which is what Fastify sends for all six routes it reproduces.
//
// The refusal branch is the load-bearing one: it answers notServedHere, which is the *same
// function* an unconfigured deployment's routes are registered with, so the two cannot drift
// into distinguishable responses. See TestARefusedWriteIsIndistinguishableFromAnUnservedRoute.
func (h *recoveryWriteHandlers) write(w http.ResponseWriter, r *http.Request, fn func(context.Context, *recovery.Session) error) {
	h.writeThen(w, r, writeOK, fn)
}

// writeNoContent is write with a 204 success instead of `{ok:true}`.
//
// Only `PUT /auth/recovery/code-wrap` uses it, because it is the only route here that is not
// reproducing a relay response: there is no client already parsing `{ok:true}` from it, and a
// resource replace has no document to return. The **failure** mapping is shared rather than copied,
// deliberately -- a second switch over the sentinels is a second place the same sentinel could
// start meaning a different status.
func (h *recoveryWriteHandlers) writeNoContent(w http.ResponseWriter, r *http.Request, fn func(context.Context, *recovery.Session) error) {
	h.writeThen(w, r, func(w http.ResponseWriter) { w.WriteHeader(http.StatusNoContent) }, fn)
}

// writeThen is write's body, with the success response as a parameter.
func (h *recoveryWriteHandlers) writeThen(w http.ResponseWriter, r *http.Request,
	success func(http.ResponseWriter), fn func(context.Context, *recovery.Session) error,
) {
	err := h.routes.Writes.Do(r.Context(), fn)

	switch {
	case err == nil:
		success(w)
	case errors.Is(err, errRouteBadRequest):
		writeBadRequest(w)
	case errors.Is(err, errCodeWrapChanged):
		writeJSON(w, http.StatusPreconditionFailed, map[string]string{"error": errCodeWrapChanged.Error()})
	case errors.Is(err, errRouteForbidden):
		writeForbidden(w)
	case errors.Is(err, errRouteNotFound):
		writeNotFound(w)
	case errors.Is(err, errRouteAlreadyProvisioned):
		writeAlreadyProvisioned(w)
	case errors.Is(err, errRouteLastRootWrap):
		writeLastRootWrap(w)
	case errors.Is(err, errRouteSecureTierChosen):
		writeJSON(w, http.StatusConflict, map[string]string{"error": errRouteSecureTierChosen.Error()})
	default:
		// A driver error, a failed commit, a missing generation row. Fixed string with no
		// detail, for the reason writeInternalError gives: a driver error quotes the statement
		// and sometimes the connection string.
		writeInternalError(w)
	}
}
