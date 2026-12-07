package server

import (
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/accountexport"
	"github.com/AlayaGear/gear-cadre/services/api/internal/accounts"
	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/challenge"
	"github.com/AlayaGear/gear-cadre/services/api/internal/clerk"
	"github.com/AlayaGear/gear-cadre/services/api/internal/email"
	"github.com/AlayaGear/gear-cadre/services/api/internal/identity"
	"github.com/AlayaGear/gear-cadre/services/api/internal/lifecycle"
	"github.com/AlayaGear/gear-cadre/services/api/internal/org"
	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

/*
The account routes: registration, login, refresh, logout, devices and challenge/verify.

This file is the ungated half -- the reads and the token mints -- and accounts_writes.go is the
six that write. The split is the same one recovery.go and recovery_writes.go make, and the same
rule decides which side a route lands on: **a route that writes an identity table is gated by
the writer generation and answers 501 until the bump; a route that only reads or mints is
served unconditionally.**

# Which routes are gated, and why challenge/verify is not

	POST   /auth/register        gated -- INSERT public."User" (+ "EmailVerification")
	GET    /auth/verify?token=   gated -- UPDATE "EmailVerification" + "User"."emailVerifiedAt"
	POST   /auth/login           gated -- INSERT public."RefreshToken"
	POST   /auth/refresh         gated -- UPDATE + INSERT public."RefreshToken"
	POST   /auth/logout          gated -- UPDATE public."RefreshToken"
	POST   /auth/devices         gated -- INSERT public."Device"
	DELETE /auth/devices/{id}    gated -- UPDATE public."Device"."revokedAt"
	GET    /auth/devices         served -- one SELECT
	POST   /auth/challenge       served -- in-process state only
	POST   /auth/verify          served -- two SELECTs and a mint

The two `/auth/verify` entries are different routes that share a path, which the relay gave them:
the GET confirms an email address and the POST verifies a signed challenge. `http.ServeMux`'s
method-prefixed patterns keep them apart, so one is gated and the other is not.

`POST /auth/login` is a *write* and it is worth saying why, because it reads like a read: it
issues a refresh token, and a refresh token is a row. That is the whole reason the cutover was
not survivable before this slice -- every login performs `createRefreshToken`, which the fence
refuses to the relay the moment the generation moves.

The last two being ungated is a decision, not an oversight. See internal/challenge for the
argument: a table-backed challenge store would make `POST /auth/challenge` a write, and a
gated `/auth/challenge` answers 501 before the bump -- so the deploy intended to make the flip
survivable would itself break device and machine authentication.

# The `aze` claim

Every token minted here carries the principal's current authorization epoch (§4.3), read from
`authorization_epoch`. The relay's `EpochFloor` rejects a token whose `aze` is below the floor
**and rejects one with no `aze` at all** once a floor exists -- so omitting the claim is not a
smaller version of stamping it, it is a token that stops working the first time anything is
revoked for that principal.

On the gated routes the epoch is read on the write transaction (§4.2's "all claims plus `aze`
in a single transaction"); on `POST /auth/verify` there is no write transaction, so it is read
through the same LifecycleFloor the verifier uses.

# What is not served here

Nothing in this group. `POST /auth/device/start` and `/auth/device/approve` were the last two
still on the relay and came across with the org surface; see accounts_writes.go's section 5 for
why they are gated even though `DeviceAuthRequest` does not flip with the `identity` group.

The relay's boot-time `bootstrapAdmin` is not a route and is not here, but the *capability* is:
`accounts.BootstrapFirstAdmin` performs the same seed from `CADRE_BOOTSTRAP_ADMIN_PUBKEY` on this
service's startup path, so the flip does not take it away. See internal/accounts/bootstrap.go.

*/

// AccountRoutes is what the account surface needs. Nil in Config leaves the group unmounted.
type AccountRoutes struct {
	Clerk *clerk.Client
	// ClerkOnly withdraws every local password acquisition route. Device-key
	// authentication, refresh and machine enrollment remain CADRE's own flows.
	ClerkOnly bool
	// Verifier authenticates the caller on the three device routes. The other six are
	// unauthenticated by design -- they are how a caller gets a token in the first place.
	Verifier *auth.Verifier
	// Identity reads devices, and resolves a machine's public key on `POST /auth/verify`.
	Identity *identity.Repository
	// Issuer mints the access tokens `POST /auth/login` and `POST /auth/verify` return.
	Issuer *tokens.Issuer
	// Epoch reads §4.3's authorization epoch for the ungated mint. The gated routes read it on
	// their own write transaction instead, through Lifecycle.
	Epoch *auth.LifecycleFloor
	// Lifecycle is the same table Epoch reads, reachable for a read on a write transaction.
	// Two handles rather than one because the *connection* is what differs and it is the whole
	// point: §4.2 requires the epoch a token carries to be read in the same transaction as the
	// write that token accompanies.
	Lifecycle *lifecycle.Store
	// Challenges is the in-process pending-challenge store. See internal/challenge.
	Challenges *challenge.Store
	// Writes serves the six mutating routes, gated by the writer generation.
	//
	// **Nil is the correct value until the cutover**, and is what a deployment that has not set
	// CADRE_API_IDENTITY_WRITER_GENERATION gets: those six are then registered and answer 501
	// unconditionally. Non-nil does not mean "this service writes" either -- it means "this
	// service will write once the generation row says so".
	Writes *accounts.Writer
	// Erase serves `DELETE /auth/account` (account_delete.go). It is the org writer because the
	// deletion spans workspaces, memberships and machines in one transaction. Nil mounts the
	// route answering 501, as every unconfigured write does.
	Erase *org.Writer
	// Export serves `GET /auth/account/export` (account_export.go), over the read-only pool. Nil
	// mounts the route answering 501.
	Export *accountexport.Exporter
	// Events carries a deletion's notices to the relay: the same sink OrgRoutes sends through.
	// Nil drops them, with the cost OrgEventSink's doc states.
	Events OrgEventSink
	// RefreshTokenTTL is how long an issued refresh token lasts.
	RefreshTokenTTL time.Duration
	// RequireEmailVerification mirrors the relay's flag. True makes `POST /auth/register` create
	// an **unverified** account and mail a confirmation link, and turns on login's 403 for an
	// address that has not been confirmed.
	//
	// It used to *withdraw* the register route, because this service could not send the mail.
	// That is what internal/email changed. See registerAccountWrites.
	RequireEmailVerification bool
	// Reclaims tracks post-response email reclaim work. Nil creates a tracker for this handler.
	Reclaims *ReclaimWorkers
	// Email delivers the confirmation link. Required when RequireEmailVerification is true, and
	// unused otherwise -- internal/config enforces that pairing, so a nil here in a verifying
	// deployment is a wire-up bug rather than a configuration one.
	Email email.Transport
	// WebBaseURL is the origin the confirmation link points at, with no trailing slash. Same
	// pairing as Email.
	WebBaseURL string
	// AltchaHMACKey signs the proof-of-work challenges on `POST /auth/register`. Empty
	// withdraws `GET /auth/altcha/challenge` and makes register ask for no proof; altcha.go
	// argues that default and what it costs.
	AltchaHMACKey []byte
	// RequireKeyProof refuses to bind a device key to an account -- `POST /auth/devices` and
	// `POST /auth/device/start` -- without proof that the caller holds it (#871). A proof that is
	// sent is checked either way; this decides only whether one may be *omitted*.
	//
	// A switch, and off by default, because clients released before #871 send no proof: turning
	// it on refuses their sign-in. Machine/device key disjointness (migration 00017) is what closes
	// #871's lock-out, and does not depend on this; the proof additionally stops an account
	// claiming a key it does not hold that is in neither table, such as one freed by a deletion.
	// Turn it on once the clients that send a proof are what users run.
	RequireKeyProof bool
	// RefuseLegacyKeyProof ends the compatibility window for key-binding proofs (#995 §2): when
	// true, a proof signed over the bare nonce -- what clients before KeyBindingProofSince send --
	// is refused, and only the `cadre-key-binding:v1:` transcript is accepted. cadre-api derives it
	// from MinClientVersion, so raising the floor past KeyBindingProofSince is the one edit that
	// ends the window.
	RefuseLegacyKeyProof bool

	// Now is a seam for tests (the export's per-account window). Nil reads the wall clock.
	Now func() time.Time

	// Logger receives the account surface's security events -- today, one warn line per
	// refused refresh-token reuse (issue #95). Nil discards them, which is what a test that
	// does not care gets.
	Logger *slog.Logger
}

// registerAccounts mounts the group.
func registerAccounts(mux *http.ServeMux, routes *AccountRoutes, trust ratelimit.Trust) {
	if routes.Verifier == nil || routes.Identity == nil || routes.Issuer == nil ||
		routes.Epoch == nil || routes.Lifecycle == nil || routes.Challenges == nil {
		// A programming error at wire-up, not a configuration one: a partially built
		// AccountRoutes produces a mux that starts, serves health, and nil-derefs on the first
		// login.
		panic("server.New: Config.Accounts needs a Verifier, an Identity repository, an Issuer, " +
			"an Epoch reader, a Lifecycle store and a Challenges store")
	}
	handlers := &accountHandlers{routes: routes}

	// Unauthenticated. These are how a caller obtains a token, so a token cannot be the price
	// of reaching them.
	mux.HandleFunc("POST /auth/challenge", handlers.challenge)
	mux.HandleFunc("POST /auth/verify", handlers.verify)

	// The proof-of-work challenge, when this deployment has a key to sign one with. Withdrawn
	// rather than served-and-useless otherwise: a client that gets 501 here knows registration
	// wants no proof, which is a thing it can act on, where an unsigned challenge would be a
	// puzzle whose solution nothing checks. See altcha.go.
	if routes.ClerkOnly {
		mux.HandleFunc("GET /auth/altcha/challenge", localLoginDisabled)
	} else if len(routes.AltchaHMACKey) > 0 {
		mux.HandleFunc("GET /auth/altcha/challenge", handlers.altchaChallenge)
	} else {
		mux.HandleFunc("GET /auth/altcha/challenge", notServedHere)
	}

	// What a sign-in page needs to know about this deployment before it registers anyone. See
	// authConfig.
	mux.HandleFunc("GET /auth/config", handlers.authConfig)

	// Authenticated reads.
	mux.Handle("GET /auth/devices", routes.Verifier.RequireUser(http.HandlerFunc(handlers.listDevices)))

	registerAccountWrites(mux, routes, trust)
	registerClerk(mux, routes)
	// The two profile-picture writes. Their own file, and their own registration, because their
	// refusal set is different -- 413 for an oversized image is not something the seven account
	// writes can produce. See avatar.go.
	registerAvatarRoutes(mux, routes)
	// Self-service deletion (#747). Its own file for the same reason: its refusals (403 on the
	// password, 409 naming the workspaces it would orphan) are its own.
	registerAccountDeletion(mux, routes)
	// Self-service data export (#992 §5): a read, but with its own per-account limit.
	registerAccountExport(mux, routes)
}

type accountHandlers struct {
	routes *AccountRoutes
}

// authConfigResponse is `AuthConfigResponse`.
type authConfigResponse struct {
	EmailVerificationRequired bool `json:"emailVerificationRequired"`
	LocalLoginEnabled         bool `json:"localLoginEnabled"`
	ClerkEnabled              bool `json:"clerkEnabled"`
}

// authConfig serves `GET /auth/config`: whether this deployment verifies email, which a public
// deployment with no mail server does not (owner decision, 2026-09-26). The web pages read it to
// withhold address reclaim (#880), which needs mail and is inert without verification. Nothing in
// it is secret -- `POST /auth/register` states the same fact to anyone who registers.
func (h *accountHandlers) authConfig(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, authConfigResponse{
		EmailVerificationRequired: h.routes.RequireEmailVerification,
		LocalLoginEnabled:         !h.routes.ClerkOnly,
		ClerkEnabled:              h.routes.Clerk != nil,
	})
}

// --- response bodies -------------------------------------------------------------------------
//
// Shaped to match the relay's byte for byte (`packages/protocol/src/relay.ts`), because §3.2
// puts both services behind one origin specifically so that moving a route needs no client
// change.

// deviceInfoResponse is `toDeviceInfo`.
//
// The timestamps are RFC 3339 with a `Z`, which is what `new Date(...).toISOString()` produces.
// `RevokedAt` is a pointer with no `omitempty`: the relay sends `revokedAt: null` for a live
// device and a client should not have to tell absent from null.
type deviceInfoResponse struct {
	DeviceID   string  `json:"deviceId"`
	PublicKey  string  `json:"publicKey"`
	Kind       string  `json:"kind"`
	Name       string  `json:"name"`
	CreatedAt  string  `json:"createdAt"`
	LastSeenAt string  `json:"lastSeenAt"`
	RevokedAt  *string `json:"revokedAt"`
}

func toDeviceInfo(device identity.Device) deviceInfoResponse {
	body := deviceInfoResponse{
		DeviceID:   device.ID,
		PublicKey:  device.PublicKey,
		Kind:       device.Kind,
		Name:       device.Name,
		CreatedAt:  isoTimestamp(device.CreatedAt),
		LastSeenAt: isoTimestamp(device.LastSeenAt),
	}
	if device.RevokedAt.Valid {
		revokedAt := isoTimestamp(device.RevokedAt.Time)
		body.RevokedAt = &revokedAt
	}
	return body
}

// isoTimestamp formats a `timestamp(3) without time zone` the way JavaScript does.
//
// Prisma's `DateTime` has no zone and the relay writes UTC, so pgx scans these with a zero
// offset and the value must be *labelled* UTC rather than converted -- `time.UTC` on a zero-
// offset instant is a relabelling and leaves the wall clock alone, which is the intent.
// Millisecond precision, again matching `toISOString()`: the column stores three fractional
// digits, and printing six would be a field a client's parser has never seen before.
func isoTimestamp(at time.Time) string {
	return at.UTC().Format("2006-01-02T15:04:05.000Z")
}

// --- handlers ---------------------------------------------------------------------------------

type challengeRequest struct {
	PublicKey string `json:"publicKey"`
}

// decodeChallengeRequest is `AuthChallengeRequest`. The `.min(1)` is the handler's, so that an
// empty key is refused where the relay refuses it.
func decodeChallengeRequest(raw []byte) (challengeRequest, error) {
	return decodeObject(raw, func(r reader) challengeRequest {
		return challengeRequest{PublicKey: r.str("publicKey")}
	})
}

// challenge reproduces `POST /auth/challenge` (app.ts:722): a nonce to sign.
//
// The public key is stored unvalidated, matching `createChallenge` -- see internal/challenge
// for why validating it here would make the route an oracle for key well-formedness.
//
// There is no "too many pending" answer, and that is the fix for #873 rather than an omission:
// issuance writes nothing (see internal/challenge), so no flood of challenge requests, from however
// many addresses, can make this route refuse the next caller.
func (h *accountHandlers) challenge(w http.ResponseWriter, r *http.Request) {
	body, parseErr := decodeBody(r, decodeChallengeRequest)
	if parseErr != nil || body.PublicKey == "" {
		writeBadRequest(w)
		return
	}
	issued, err := h.routes.Challenges.Create(body.PublicKey)
	if errors.Is(err, challenge.ErrPublicKeyTooLong) {
		// A divergence from the relay, which stores any string and fails the verification a
		// request later. See challenge.MaxPublicKeyLength: the key travels inside the challenge id,
		// so the bound is on what a caller is handed and presents back. Nothing in the permitted
		// range is refused that any real client sends.
		writeBadRequest(w)
		return
	}
	if err != nil {
		writeInternalError(w)
		return
	}
	writeJSON(w, http.StatusOK, issued)
}

type verifyRequest struct {
	ChallengeID string `json:"challengeId"`
	Signature   string `json:"signature"`
}

// decodeVerifyRequest is `AuthVerifyRequest`: two required members that may be `""`.
//
// Required is the whole rule here, since there is no length to check: `{"CHALLENGEID":"…"}` has
// no `challengeId` and is a 400, where a struct decode read the variant and reached the challenge
// lookup's 401 instead.
func decodeVerifyRequest(raw []byte) (verifyRequest, error) {
	return decodeObject(raw, func(r reader) verifyRequest {
		return verifyRequest{
			ChallengeID: r.str("challengeId"),
			Signature:   r.str("signature"),
		}
	})
}

type principalResponse struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
}

type verifyResponse struct {
	Token     string            `json:"token"`
	Principal principalResponse `json:"principal"`
}

// verify reproduces `POST /auth/verify` (app.ts:731).
//
//	parse (400) -> consume the challenge (401) -> a live device's user, else a machine, else 401
//
// A public key is looked up as a *device* first, and only then as a machine. The two spaces are
// disjoint for every row written since migration 00017 (#871); a key that is in both from before
// it -- a device, live or revoked, and a machine -- authenticates as neither, rather than as
// whichever lookup ran first.
//
// `AuthVerifyRequest` is `z.object({ challengeId: z.string(), signature: z.string() })` --
// note `.string()` without `.min(1)`, unlike every other schema here, so an empty string is a
// *valid* body and is refused by the challenge lookup rather than by the parse. Reproduced
// exactly: making it stricter would answer 400 where the relay answers 401.
func (h *accountHandlers) verify(w http.ResponseWriter, r *http.Request) {
	body, parseErr := decodeBody(r, decodeVerifyRequest)
	if parseErr != nil {
		writeBadRequest(w)
		return
	}
	publicKey, ok := h.routes.Challenges.Consume(body.ChallengeID, body.Signature)
	// #871: a non-canonical spelling of a key authenticates as nothing. Every lookup below compares
	// strings, so a row stored under an alias (possible before the binding routes refused them) would
	// otherwise be a second principal for one key; refusing the alias leaves the canonical row, if
	// any, as the only thing that key can be. No client this service has shipped spells a key any
	// other way.
	if !ok || aliasedPublicKey(publicKey) {
		writeUnauthorized(w)
		return
	}

	// `findUserByPublicKey`: a device with that key that is not revoked, and then its user.
	// `Device_publicKey_key` is unique, so "find the row, then check revocation" is the same
	// query as the relay's `findFirst({ publicKey, revokedAt: null })`.
	device, err := h.routes.Identity.DeviceByPublicKey(r.Context(), publicKey)
	if err != nil && !errors.Is(err, identity.ErrNotFound) {
		writeInternalError(w)
		return
	}
	if err == nil {
		// #871: fail closed on a key that is both a device's -- live *or revoked* -- and a
		// machine's. Migration 00017 stops new overlaps; one written before it cannot be resolved
		// here without choosing a principal, and choosing the device is exactly how a machine's
		// key was taken over. A revoked device is no evidence either way: before 00017 a device row
		// did not show that anybody held the key, so which row is legitimate is an operator's
		// call, and the startup report is how they learn there is one to make.
		if _, machineErr := h.routes.Identity.MachineIDByPublicKey(r.Context(), publicKey); machineErr == nil {
			writeUnauthorized(w)
			return
		} else if !errors.Is(machineErr, identity.ErrNotFound) {
			writeInternalError(w)
			return
		}
		if !device.Revoked() {
			h.mintDeviceAndWrite(w, r, publicKey, device)
			return
		}
	}
	// Past the block above, a device row here is a revoked one whose key no machine holds (#871
	// refuses the overlap outright). Remembered for the 403 below rather than answered here, so the
	// machine lookup still decides first.
	revokedDevice := err == nil && device.Revoked()

	machineID, err := h.routes.Identity.MachineIDByPublicKey(r.Context(), publicKey)
	switch {
	case err == nil:
		// The key the caller just proved possession of *is* the binding (issue #153). It is
		// taken from the challenge rather than re-read from the row on purpose: the row is what
		// resolved the id, and a second read could resolve a different spelling of the key --
		// whereas this is, byte for byte, the string whose signature was verified a few lines up.
		thumbprint, thumbErr := tokens.KeyThumbprint(publicKey)
		if thumbErr != nil {
			// Unreachable through a real enrolment -- MachineIDByPublicKey matched this exact
			// string against `Machine."publicKey"`, so the row exists and the column holds a
			// base64 Ed25519 key. A 500 rather than a 401 because it means the *stored* key is
			// malformed, which is an operator's problem and not the caller's.
			writeInternalError(w)
			return
		}
		h.mintAndWriteBound(w, r, tokens.KindMachine, machineID, thumbprint)
	case errors.Is(err, identity.ErrNotFound) && revokedDevice:
		// A revoked device's own key (#203 §F). Still no token -- the device stays revoked -- but
		// a 403 that says so, because the bare 401 below made the desktop report "sign in failed"
		// for what is really "this device was signed out of the account from elsewhere", and the
		// remedy differs. This tells nothing to anyone who does not hold that device's secret key:
		// the signature above was verified, so the only caller who can reach this line is the
		// device itself, learning that its own key was revoked. Same reasoning, and the same
		// status, as the suspension answer `mintAndWriteBound` gives a key holder (#747).
		writeDeviceRevoked(w)
	case errors.Is(err, identity.ErrNotFound):
		// A key that is neither a device's nor a machine's. The signature was valid, which is
		// exactly the fact that must not be distinguishable from an invalid one: both are 401, so
		// a caller cannot use this route to test whether a key it does not hold is enrolled.
		writeUnauthorized(w)
	default:
		writeInternalError(w)
	}
}

// mintDeviceAndWrite mints a user token bound to the device whose key just signed (#869).
//
// The device's epoch is read **before** its revocation is re-checked, and the re-check is the
// point: the lookup that resolved the device ran before the epoch read, so a revocation committing
// between them would otherwise stamp the new epoch onto a token for a device that is now revoked --
// a token the floor it was meant to be refused by admits. In this order a revocation is either
// seen by the re-read or lands above the epoch already stamped.
func (h *accountHandlers) mintDeviceAndWrite(w http.ResponseWriter, r *http.Request, publicKey string, device identity.Device) {
	deviceEpoch, err := h.routes.Epoch.DeviceFloor(r.Context(), device.ID)
	if err != nil {
		writeInternalError(w)
		return
	}
	again, err := h.routes.Identity.DeviceByPublicKey(r.Context(), publicKey)
	switch {
	case err == nil && again.ID == device.ID && again.Revoked():
		// Revoked between the two reads: the same answer `verify` gives a revoked device's key
		// (#203 §F), so a sign-in racing its own revocation is not told something different.
		writeDeviceRevoked(w)
		return
	case errors.Is(err, identity.ErrNotFound) || (err == nil && again.ID != device.ID):
		writeUnauthorized(w)
		return
	case err != nil:
		writeInternalError(w)
		return
	}
	h.mint(w, r, tokens.KindUser, device.UserID, "", device.ID, &deviceEpoch)
}

// mintAndWriteBound stamps the epoch, binds the token to a key when there is one, and answers.
func (h *accountHandlers) mintAndWriteBound(
	w http.ResponseWriter, r *http.Request, kind tokens.Kind, id, keyThumbprint string,
) {
	h.mint(w, r, kind, id, keyThumbprint, "", nil)
}

// mint is the whole of every `/auth/verify` mint: epoch, suspension, issue, answer. `deviceID`
// and `deviceEpoch` bind a user token to a device (#869) and are empty/nil otherwise.
func (h *accountHandlers) mint(
	w http.ResponseWriter, r *http.Request, kind tokens.Kind, id, keyThumbprint, deviceID string,
	deviceEpoch *int64,
) {
	epoch, err := h.routes.Epoch.FloorFor(r.Context(), kind, id)
	if err != nil {
		// Fails closed. A token minted without the epoch is a token the relay accepts *until*
		// something is revoked for this principal and then rejects forever, so a floor that
		// cannot be read is a reason not to mint rather than a reason to mint without it.
		writeInternalError(w)
		return
	}
	// A suspended user, or a machine whose owner is suspended, is issued nothing (#747). Read
	// *after* the epoch, for the reason accountWriteHandlers.mint gives: in this order a suspension
	// committing between the two reads is either seen here or leaves the token already below the
	// floor it is about to raise. This is the only mint of a machine token and the device-key mint
	// of a user one.
	suspended, err := h.routes.Epoch.Suspended(r.Context(), kind, id)
	if err != nil {
		writeInternalError(w)
		return
	}
	if suspended {
		writeAccountSuspended(w)
		return
	}
	token, err := h.routes.Issuer.IssueAccessToken(tokens.Principal{
		Kind: kind, ID: id, Aze: &epoch, KeyThumbprint: keyThumbprint,
		DeviceID: deviceID, DeviceAze: deviceEpoch,
	})
	if err != nil {
		writeInternalError(w)
		return
	}
	writeJSON(w, http.StatusOK, verifyResponse{
		Token:     token,
		Principal: principalResponse{Kind: string(kind), ID: id},
	})
}

// listDevices reproduces `GET /auth/devices` (app.ts:626): the caller's devices, revoked ones
// included.
//
// Unfiltered, matching `store.listDevices`. This is a device *management* view -- a user
// revoking a laptop needs to see that it is revoked -- and filtering would make the revocation
// they just performed look like the device disappearing.
//
// **The deliberate exception to issue #97.** Every place that asks "is this one of your
// devices" as an authorization question excludes revoked devices; this route asks a different
// question, reports `revokedAt` per device, and is the surface that keeps revocation history
// visible now that the ownership gates hide it. Do not add a filter here.
//
// Ungated: one SELECT. It is served before the cutover as well as after, which is the same
// posture the recovery read routes already have.
func (h *accountHandlers) listDevices(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())

	devices, err := h.routes.Identity.DevicesByUser(r.Context(), principal.ID)
	if err != nil {
		writeInternalError(w)
		return
	}
	// Never nil: a user with no devices gets `[]`, which is what `.map()` over an empty array
	// produces, rather than the `null` a nil slice would marshal to.
	body := make([]deviceInfoResponse, 0, len(devices))
	for _, device := range devices {
		body = append(body, toDeviceInfo(device))
	}
	writeJSON(w, http.StatusOK, body)
}
