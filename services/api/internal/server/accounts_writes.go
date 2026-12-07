package server

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/AlayaGear/gear-cadre/services/api/internal/challenge"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/accounts"
	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/email"
	"github.com/AlayaGear/gear-cadre/services/api/internal/lifecycle"
	"github.com/AlayaGear/gear-cadre/services/api/internal/password"
	"github.com/AlayaGear/gear-cadre/services/api/internal/ratelimit"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

/*
The seven mutating account routes, each gated by the writer generation.

Everything recovery_writes.go's preamble says about the shape applies here unchanged and is not
repeated: why a refusal is 501 and byte-identical to an unserved route, why nothing observable
happens before the gate, and where `encoding/json` is looser than zod. What follows is what is
different about *these* seven.

# 1. Five of them are unauthenticated, and that changes where the work goes

`/auth/register`, `/auth/login`, `/auth/refresh`, `/auth/logout` and `/auth/device/poll` have no
bearer token -- they are how a caller gets one. The recovery writes could put authentication in
front of the gate ("an anonymous caller must not be able to buy a transaction"); these cannot.

So the protection is elsewhere and is stated rather than assumed:

  - The **body is bounded** (maxWriteBody) before anything else, as it is for the recovery
    writes.
  - **argon2 is bounded by count, not by rate** (password.MaxConcurrentHashes). One hash holds
    19 MiB; `net/http` has no concurrency limit; the relay's own limiter does not sit in front
    of this service. A semaphore is what makes the worst case a number.
  - **Hashing happens inside the gated callback**, after the 409. Before the bump, a register
    flood costs one refused transaction each and no argon2 at all.

That last point is a deliberate departure from recovery_writes.go's "parse first, report last":
the *parse* still happens first, but the expensive work does not.

# 2. What a caller can learn from a refusal is still nothing

Same property, same reason, and it is worth re-checking here because these routes have richer
outcomes: a pre-flip `POST /auth/login` with a correct password and one with a wrong password
are both 501, because the password is never compared -- Writer.Do refuses before the callback
runs. The same holds for a duplicate email on register and for a valid refresh token.

# 3. `POST /auth/refresh` does not reproduce the relay's rotation defect

Issue #93: `app.ts` discards `revokeRefreshToken`'s return value, and `store-prisma.ts` returns
`null` for a row that was already revoked -- so rotation is not single-use and a stolen refresh
token can be redeemed twice. Here the return value is the decision; see refresh.

# 4. `POST /auth/register` now serves the verifying deployment too, and that is a change

It used to be *withdrawn* when `REQUIRE_EMAIL_VERIFICATION=true` -- answering the same 501 as any
route this service does not serve -- because `cadre-api` had no `EmailVerification` write and no
mail transport. The alternatives then were to create verified accounts in a deployment that
requires verification (a security regression introduced by a routing change) or to create
unverifiable ones (an account nobody can ever log into), and refusing was the only true answer.

internal/email removed that dilemma. The route now creates an **unverified** account, writes an
`EmailVerification` row in the same transaction, and mails the link -- which is what the relay
does, so the property the withdrawal was protecting is preserved by doing the work rather than by
declining it. `POST /auth/login`'s 403 for an unconfirmed address was already here and is what
makes the account genuinely unusable until the link is clicked.

# 5. The whole device-authorization flow is here now

`POST /auth/device/poll` arrived first, because it was the route whose absence broke an ordinary
cutover: a bump left a CLI login reaching "approved" and unable to collect its token. Its two
siblings -- `/auth/device/start` and `/auth/device/approve` -- came with the org surface (spec §3
counts them among the 31), so all three now read and write `DeviceAuthRequest` from one place.

They are **gated like everything else here**, and that is a change worth stating: `DeviceAuthRequest`
is not in the `identity` group, so neither route was a cutover hazard on its own, and a service
that served them ungated would have been defensible. Gating them keeps one rule -- every write on
this service asserts the generation -- instead of an exception a reader has to hold in mind, and
the relay is being deleted rather than run alongside, so there is no window in which the 501
strands a caller who has nowhere else to go.

# 6. What is left for the relay, which is now nothing in the identity group

That list used to have three entries -- `GET /auth/verify`, register under
`REQUIRE_EMAIL_VERIFICATION`, and `bootstrapAdmin` -- and it is empty. The first two are served
here (see register and verifyEmail); the third was never a route, and both halves of it moved:
`app.ts` tolerates a refused bootstrap instead of failing to boot, and the seed itself lives in
`accounts.BootstrapFirstAdmin`.
*/

// The relay's error bodies, byte for byte.

// writeUnauthorized is `sendUnauthorized` (app-helpers.ts).
//
// A second copy of the body internal/auth's middleware writes, and the duplication is
// deliberate: that one is the *gate's* answer to a bad credential and this one is a *route's*
// answer to a bad password or a spent refresh token. They are the same bytes today because a
// client must not be able to tell them apart, and stating that as one shared helper across a
// package boundary would export a function whose only caller is a body-writer.
//
// No `WWW-Authenticate`, for the reason the middleware's copy gives: these are XHR routes and
// the header makes a browser raise a native credential dialog over a failed API call.
func writeUnauthorized(w http.ResponseWriter) {
	writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
}

func writeEmailAlreadyRegistered(w http.ResponseWriter) {
	writeJSON(w, http.StatusConflict, map[string]string{"error": "email already registered"})
}

func writeEmailNotVerified(w http.ResponseWriter) {
	writeJSON(w, http.StatusForbidden, map[string]string{"error": "email not verified"})
}

func writeDeviceKeyInUse(w http.ResponseWriter) {
	writeJSON(w, http.StatusConflict, map[string]string{"error": "device key in use"})
}

// writeInvalidOrExpiredToken is `INVALID_OR_EXPIRED_TOKEN` (app.ts:152).
//
// **One body for three outcomes**, and that is the relay's design rather than a simplification:
// a token that was already spent, one that has expired, and one that never existed all get this.
// Splitting them would tell whoever is holding a link they should not have whether it was ever
// valid -- and telling `used` from `unknown` apart confirms that an address was registered *and*
// confirmed, which is exactly what a prober with a leaked mailbox list wants.
func writeInvalidOrExpiredToken(w http.ResponseWriter) {
	writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid or expired token"})
}

// The route-level outcomes, as sentinels the write callback returns.
//
// Sentinels rather than each handler writing its response inline, for recovery_writes.go's
// reason: the response must not be written until the transaction has been rolled back or
// committed. `errRouteBadRequest` and `errRouteForbidden` are shared with that file.
var (
	errRouteUnauthorized = errors.New("unauthorized")
	errRouteEmailTaken   = errors.New("email already registered")

	// The three proof-of-work refusals on register. Three rather than one because the client
	// has three different things to do about them: send a proof at all, send a correct one,
	// or go and get a fresh challenge.
	errRouteAltchaRequired = errors.New("altcha required")
	errRouteAltchaInvalid  = errors.New("altcha invalid")
	// errRouteAltchaExpired covers a stale challenge *and* a replayed one, deliberately. The
	// remedy is identical -- take a new challenge and solve it -- and separating them would
	// tell a prober whether a particular salt had been spent before, which is the one thing
	// the single-use table knows and has no reason to say.
	errRouteAltchaExpired = errors.New("altcha expired")
	errRouteDeviceKeyUsed = errors.New("device key in use")
	// The two key-proof refusals (#871), 400 with their own text like the altcha ones: a client
	// that sent no proof to a relay that requires one, and a proof that does not prove this key
	// (a wrong, spent or expired challenge, a bad signature, or another key's challenge).
	errRouteKeyProofRequired = errors.New("key proof required")
	errRouteKeyProofInvalid  = errors.New("key proof invalid")
	errRouteInvalidToken     = errors.New("invalid or expired token")
	// errRouteInvalidRequest is `INVALID_REQUEST`, and it is deliberately **400 rather than 404**:
	// `POST /auth/device/approve` answers it for an unknown, expired and non-pending user code
	// alike, so the route does not disclose whether a code exists.
	errRouteInvalidRequest = errors.New("invalid request")
)

type accountWriteHandlers struct {
	routes   *AccountRoutes
	reclaims *ReclaimWorkers
	trust    ratelimit.Trust
	// log is routes.Logger, or a discard handler when that is nil -- normalised once here, as
	// every other optional logger in this service is, so no call site needs a nil check.
	log *slog.Logger
}

// registerAccountWrites mounts the seven mutating routes, or refuses them.
//
// Registered either way, never left out, for the reason registerRecoveryWrites gives: 404 is a
// meaningful answer on some of these paths and 501 cannot be misread as one.
//
// Unlike the recovery writes, the five unauthenticated ones are registered *without* a guard on
// both branches -- there is no token to check, so there is nothing to make identical. The two
// device routes are behind RequireUser on both branches, which is what keeps an anonymous
// `POST /auth/devices` answering 401 whether or not a writer is configured.
func registerAccountWrites(mux *http.ServeMux, routes *AccountRoutes, trust ratelimit.Trust) {
	logger := routes.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	reclaims := routes.Reclaims
	if reclaims == nil {
		reclaims = &ReclaimWorkers{}
	}
	handlers := &accountWriteHandlers{routes: routes, log: logger, reclaims: reclaims, trust: trust}
	guarded := func(pattern string, handler http.HandlerFunc) {
		mux.Handle(pattern, routes.Verifier.RequireUser(handler))
	}

	if routes.Writes == nil {
		for _, pattern := range unauthenticatedWritePatterns {
			mux.HandleFunc(pattern, notServedHere)
		}
		for _, pattern := range authenticatedWritePatterns {
			guarded(pattern, notServedHere)
		}
		return
	}

	local := func(pattern string, handler http.HandlerFunc) {
		if routes.ClerkOnly {
			mux.HandleFunc(pattern, localLoginDisabled)
		} else {
			mux.HandleFunc(pattern, handler)
		}
	}
	local("POST /auth/register", handlers.register)
	// `GET /auth/verify`, which is a different route from the `POST /auth/verify` mounted in
	// accounts.go: one confirms an email address and the other verifies a signed challenge. They
	// share a path because the relay gave them one, and `http.ServeMux`'s method-prefixed
	// patterns keep them apart without a dispatcher.
	local("GET /auth/verify", handlers.verifyEmail)
	local("POST /auth/login", handlers.login)
	mux.HandleFunc("POST /auth/refresh", handlers.refresh)
	mux.HandleFunc("POST /auth/logout", handlers.logout)
	mux.HandleFunc("POST /auth/device/poll", handlers.devicePoll)
	mux.HandleFunc("POST /auth/device/start", handlers.deviceStart)
	// #880: taking an address back from an unconfirmed sign-up. See reclaim.go.
	local("POST /auth/reclaim", handlers.requestReclaim)
	local("POST /auth/reclaim/confirm", handlers.confirmReclaim)
	guarded("POST /auth/device/approve", handlers.deviceApprove)
	// Guarded like approve: deciding a device request is an account action, so it needs the
	// account. An unauthenticated deny would let anyone who learned a user code refuse a login
	// they have nothing to do with.
	guarded("POST /auth/device/deny", handlers.deviceDeny)
	// Guarded like approve/deny and behind CredentialPaths: shows the approving device what is
	// asking to sign in and from where before consent (#140).
	guarded("POST /auth/device/inspect", handlers.deviceInspect)
	guarded("POST /auth/devices", handlers.registerDevice)
	guarded("DELETE /auth/devices/{id}", handlers.revokeDevice)
	guarded("PUT /auth/devices/{id}/cert", handlers.setDeviceCert)
}

// The write routes, split by whether they authenticate, in one place so the served and the
// refused registrations cannot disagree about which paths exist.
var (
	unauthenticatedWritePatterns = []string{
		"POST /auth/register",
		// The confirmation link a user clicks in their mail client, which carries no token but
		// the one in its query string.
		"GET /auth/verify",
		"POST /auth/login",
		"POST /auth/refresh",
		"POST /auth/logout",
		// Unauthenticated on purpose, and the clearest case of the five: the caller is a CLI
		// that has no token, and collecting one is the whole point of the flow.
		"POST /auth/device/poll",
		// Anonymous by the same argument, and the relay does not even *read* an `Authorization`
		// header here: one that is present is ignored rather than rejected, which is the opposite
		// of `POST /enroll/machine`'s rule and is deliberate -- there is no credential to spend.
		"POST /auth/device/start",
		// The address-reclaim pair (#880): the owner of an address has no account to sign in with,
		// which is the whole situation they are in. The confirm route's credential is its token.
		"POST /auth/reclaim",
		"POST /auth/reclaim/confirm",
	}
	authenticatedWritePatterns = []string{
		"POST /auth/devices",
		"DELETE /auth/devices/{id}",
		"PUT /auth/devices/{id}/cert",
		// User-only: the approver's own id is what the device receives a token for.
		"POST /auth/device/approve",
		"POST /auth/device/deny",
		"POST /auth/device/inspect",
	}
)

// --- request bodies -------------------------------------------------------------------------
//
// Transcribed from packages/protocol/src/relay.ts. Each type is read by its own decoder rather
// than by its `json:` tags, which are descriptive only -- see requestbody.go.

type registerRequest struct {
	Email       string `json:"email"`
	Password    string `json:"password"`
	DisplayName string `json:"displayName"`
	// Altcha is the base64 proof of work, when the deployment asks for one. Absent from the
	// relay's RegisterRequest and so absent from valid(): whether it is required is a property
	// of this deployment, not of the request shape, and a client talking to a relay with no key
	// configured correctly sends nothing. The requirement is enforced in register.
	Altcha string `json:"altcha"`
}

// valid is `RegisterRequest`: `z.string().email()`, `z.string().min(8)`, `z.string().min(1)`.
func (r registerRequest) valid() bool {
	return validEmail(r.Email) && jsLength(r.Password) >= 8 && r.DisplayName != ""
}

func decodeRegisterRequest(raw []byte) (registerRequest, error) {
	return decodeObject(raw, func(r reader) registerRequest {
		return registerRequest{
			Email:       r.str("email"),
			Password:    r.str("password"),
			DisplayName: r.str("displayName"),
			// optionalStr, not str: a relay with no key configured asks for no proof, and a
			// client talking to one correctly sends no member. Requiring it here would refuse
			// every registration on exactly the deployments the feature is opt-in for.
			Altcha: derefOr(r.optionalStr("altcha", 0), ""),
		}
	})
}

// jsLength is JavaScript's `String.prototype.length`: **UTF-16 code units**, not bytes and not
// runes.
//
// zod's `.min(8)` counts code units, and `len()` on a Go string counts bytes -- so `"密码密"` is
// three code units and nine bytes, which Go would accept and the relay rejects. That is a
// *weakening* of the password policy introduced by a port, and the direction matters: it creates
// accounts the relay would refuse to create, and would refuse to let log in after a rollback.
// Found in review.
//
// Runes are not the same answer either: an astral character (an emoji) is one rune and two code
// units, so counting runes is short by one per emoji.
func jsLength(text string) int {
	units := 0
	for _, r := range text {
		if r > 0xFFFF {
			units += 2 // a surrogate pair
		} else {
			units++
		}
	}
	return units
}

type loginRequest struct {
	Email    string `json:"email"`
	Password string `json:"password"`
}

// valid is `LoginRequest`: an email, and a password of at least one character. The asymmetry
// with register's `min(8)` is the relay's and is right: a login must accept every password that
// was ever accepted at registration, including under an older policy.
func (r loginRequest) valid() bool {
	return validEmail(r.Email) && r.Password != ""
}

func decodeLoginRequest(raw []byte) (loginRequest, error) {
	return decodeObject(raw, func(r reader) loginRequest {
		return loginRequest{
			Email:    r.str("email"),
			Password: r.str("password"),
		}
	})
}

type refreshTokenRequest struct {
	RefreshToken string `json:"refreshToken"`
}

// valid is `RefreshRequest` and `LogoutRequest`, which are the same schema.
func (r refreshTokenRequest) valid() bool { return r.RefreshToken != "" }

func decodeRefreshTokenRequest(raw []byte) (refreshTokenRequest, error) {
	return decodeObject(raw, func(r reader) refreshTokenRequest {
		return refreshTokenRequest{RefreshToken: r.str("refreshToken")}
	})
}

type devicePollRequest struct {
	DeviceCode string `json:"deviceCode"`
}

// valid is `DeviceAuthPollRequest`: `z.object({ deviceCode: z.string().min(1) })`.
func (r devicePollRequest) valid() bool { return r.DeviceCode != "" }

func decodeDevicePollRequest(raw []byte) (devicePollRequest, error) {
	return decodeObject(raw, func(r reader) devicePollRequest {
		return devicePollRequest{DeviceCode: r.str("deviceCode")}
	})
}

type deviceStartRequest struct {
	DeviceKind      string  `json:"deviceKind"`
	DevicePublicKey *string `json:"devicePublicKey"`
	Proof           *keyProof
}

// valid is `DeviceAuthStartRequest`: `deviceKind` is the closed `DeviceKind` enum and
// `devicePublicKey` is `z.string().min(1).optional()`.
//
// The public key is proven when a `proof` accompanies it (#871), and may be sent without one only
// while the relay does not require it (AccountRoutes.RequireKeyProof). Without a proof it is
// caller-asserted, as it always was: the flow's authorization rests on the user code.
func (r deviceStartRequest) valid() bool {
	switch r.DeviceKind {
	case "cli", "desktop", "web", "mobile":
	default:
		return false
	}
	// A proof of no key proves nothing, and accepting one would consume a challenge for nothing.
	return r.Proof == nil || r.DevicePublicKey != nil
}

func decodeDeviceStartRequest(raw []byte) (deviceStartRequest, error) {
	return decodeObject(raw, func(r reader) deviceStartRequest {
		return deviceStartRequest{
			DeviceKind:      r.str("deviceKind"),
			DevicePublicKey: r.optionalStr("devicePublicKey", 1),
			Proof:           r.optionalKeyProof("proof"),
		}
	})
}

type deviceApproveRequest struct {
	UserCode string `json:"userCode"`
}

// valid is `DeviceAuthApproveRequest`: `z.object({ userCode: z.string().min(1) })`.
func (r deviceApproveRequest) valid() bool { return r.UserCode != "" }

func decodeDeviceApproveRequest(raw []byte) (deviceApproveRequest, error) {
	return decodeObject(raw, func(r reader) deviceApproveRequest {
		return deviceApproveRequest{UserCode: r.str("userCode")}
	})
}

type deviceRegisterRequest struct {
	PublicKey string `json:"publicKey"`
	Kind      string `json:"kind"`
	Name      string `json:"name"`
	Proof     *keyProof
}

// valid is `DeviceRegisterRequest`, including that `kind` is the closed enum
// `["cli","desktop","web","mobile"]` -- the column is a bare `text` with no CHECK, so this validation is
// the only thing keeping an invented kind out of the table.
func (r deviceRegisterRequest) valid() bool {
	switch r.Kind {
	case "cli", "desktop", "web", "mobile":
	default:
		return false
	}
	return r.PublicKey != "" && r.Name != ""
}

func decodeDeviceRegisterRequest(raw []byte) (deviceRegisterRequest, error) {
	return decodeObject(raw, func(r reader) deviceRegisterRequest {
		return deviceRegisterRequest{
			PublicKey: r.str("publicKey"),
			Kind:      r.str("kind"),
			Name:      r.str("name"),
			Proof:     r.optionalKeyProof("proof"),
		}
	})
}

// keyProof is `KeyProof` (#871): a challenge issued for the key being bound, and the key's
// signature over its nonce.
type keyProof struct {
	ChallengeID string
	Signature   string
}

// optionalKeyProof reads an optional `KeyProof` member: absent is nil, anything present must be an
// object with two non-empty strings (`null` included, which `.optional()` refuses).
func (r reader) optionalKeyProof(name string) *keyProof {
	raw, present := r.members[name]
	if !present {
		return nil
	}
	nested := r.object(raw)
	proof := &keyProof{ChallengeID: nested.str("challengeId"), Signature: nested.str("signature")}
	if proof.ChallengeID == "" || proof.Signature == "" {
		r.fail()
	}
	return proof
}

// aliasedPublicKey reports a key that decodes to an Ed25519 public key but is not that key's
// canonical spelling (#871). `encoding/base64` ignores CR/LF and, outside Strict, non-zero trailing
// bits, so one key has several spellings that all verify as it -- and the key-space guard, like
// every unique index on these tables, compares strings. A binding route refuses a non-canonical
// spelling so one key cannot be a device under one spelling and a machine under another. A string
// that does not decode to a key at all is left alone: it can never verify, so it binds nothing.
func aliasedPublicKey(publicKey string) bool {
	raw, err := base64.StdEncoding.DecodeString(publicKey)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return false
	}
	return base64.StdEncoding.EncodeToString(raw) != publicKey
}

// checkKeyProof is #871's proof of possession for a key being bound to an account as a device.
//
// A proof that is present is always checked and must prove *this* key: the challenge is consumed
// (so it is single-use, exactly as a sign-in's is) and must have been issued for `publicKey`. An
// absent proof is refused only when the relay requires one -- see AccountRoutes.RequireKeyProof
// for why that is a switch rather than the rule.
//
// The proof is over the key-binding transcript for `purpose` (#995 §2), so a sign-in signature
// cannot be replayed as one. The bare-nonce form every older client sends is accepted while
// AccountRoutes.RefuseLegacyKeyProof is false, and logged each time it is.
func (h *accountWriteHandlers) checkKeyProof(purpose, publicKey string, proof *keyProof) error {
	if proof == nil {
		if h.routes.RequireKeyProof {
			return errRouteKeyProofRequired
		}
		return nil
	}
	proven, legacy, ok := h.routes.Challenges.ConsumeFor(
		proof.ChallengeID, proof.Signature, purpose, !h.routes.RefuseLegacyKeyProof)
	if !ok || proven != publicKey {
		return errRouteKeyProofInvalid
	}
	if legacy {
		h.log.Warn("legacy key proof accepted", "route", purpose)
	}
	return nil
}

// zodEmail is zod 3's `z.string().email()`, transcribed rather than approximated.
//
// The source is `emailRegex` in `zod/v3/types.js`, which at the version this workspace resolves
// (3.25.76, from protocol's `^3.23.8`) is:
//
//	/^(?!\.)(?!.*\.\.)([A-Z0-9_'+\-\.]*)[A-Z0-9_+-]@([A-Z0-9][A-Z0-9\-]*\.)+[A-Z]{2,}$/i
//
// The two lookaheads are RE2-incompatible and are hoisted into the plain string tests in
// validEmail; everything else is character for character. Go's `^`/`$` are start- and
// end-of-text by default, matching JavaScript's without the `m` flag.
//
// # Why this is transcribed and `net/mail` is not used
//
// An earlier version parsed with `net/mail` and documented the difference as "a small set of
// exotic addresses". Review found that description was wrong in a way that mattered: zod's regex
// **requires a dotted domain with a two-letter-or-longer final label**, so `a@localhost`,
// `a@b` and `a@b.c` are all refused there and were all accepted here. `User.email` is the login
// key and carries a unique index, so an address one service will create and the other will not
// recognise is an account that stops working at a rollback -- not a validation nicety. Measured
// against the live zod, not read from its documentation.
//
// The cost of transcribing is that a zod upgrade can change the rule underneath this. That is
// real, and it is why the version is named above; it is a smaller risk than a login key the two
// services disagree about.
var zodEmail = regexp.MustCompile(`^(?i:([A-Z0-9_'+\-.]*)[A-Z0-9_+-]@([A-Z0-9][A-Z0-9\-]*\.)+[A-Z]{2,})$`)

// validEmail is `z.string().email()`.
func validEmail(address string) bool {
	switch {
	case address == "":
		return false
	case strings.HasPrefix(address, "."): // (?!\.)
		return false
	case strings.Contains(address, ".."): // (?!.*\.\.)
		return false
	}
	return zodEmail.MatchString(address)
}

// --- handlers ---------------------------------------------------------------------------------

type registerResponse struct {
	UserID                    string `json:"userId"`
	EmailVerificationRequired bool   `json:"emailVerificationRequired"`
}

// register reproduces `POST /auth/register` (app.ts:386), **both** of its branches.
//
//	parse (400) -> the email is free (409) -> hash -> insert
//	  not verifying -> emailVerifiedAt = now, {userId, emailVerificationRequired:false}
//	  verifying     -> emailVerifiedAt = NULL, an EmailVerification row, then the mail
//
// # This route used to be withdrawn, and why it is not any more
//
// Until `cadre-api` had a mail transport, the verifying branch was answered 501 -- the same body
// as any unserved route -- because the alternatives were to create *verified* accounts in a
// deployment that requires verification (a security regression smuggled in by a routing change)
// or unverifiable ones (an account nobody can ever log into). internal/email removed that
// dilemma, so the branch is served and creates an **unverified** account, exactly as the relay
// does. `POST /auth/login` already refuses one of those with 403 (writeEmailNotVerified), so the
// rule survives the move intact.
//
// # The mail is sent after the commit, and that is not the relay's order
//
// The relay sends inside the route, between two already-committed statements. Here the two rows
// are one transaction and the send happens in `onSuccess`, i.e. **after** it. Two reasons, and
// the first is the one that matters:
//
//  1. **An SMTP round trip must not happen inside the write transaction.** That transaction holds
//     a `FOR SHARE` lock on the generation row for its whole life, and a bump waits for it. A
//     mail server that takes 30 seconds to answer would block a cutover for 30 seconds per
//     in-flight registration -- turning an operator's one-statement flip into a timeout.
//  2. A send that fails would otherwise roll the account back, which is *not* what the relay
//     does: over there the user row and the token row are already committed and the client gets a
//  500. Reproduced here -- rows committed, 500 answered -- so a retry hits the same 409 either
//     side of the cutover.
//
// The hash is computed **inside** the callback and after the 409, which is both the relay's order
// and the one that keeps a pre-flip register flood from costing 19 MiB a request.
//
// # One address, one account (#880)
//
// The address is lower-cased before anything reads or writes it, and the 409 compares
// case-insensitively, so `CEO@x` and `ceo@x` are one address. And an unverified account whose
// confirmation expired gives its address up to the next registration, so a sign-up nobody confirms
// cannot keep the address's owner out for longer than the verification TTL.
//
// The 409 is decided twice: by the read, and by `User_email_key` if a concurrent registration
// commits between the read and the insert. The relay has that race and answers 500 for the
// loser; accounts.CreateUser maps the unique violation onto ErrEmailTaken so both answer 409.
func (h *accountWriteHandlers) register(w http.ResponseWriter, r *http.Request) {
	body, parseErr := decodeBody(r, decodeRegisterRequest)
	verifying := h.routes.RequireEmailVerification

	var userID string
	var verificationToken string
	h.write(w, r, func(ctx context.Context, session *accounts.Session) error {
		if parseErr != nil || !body.valid() {
			return errRouteBadRequest
		}
		now := time.Now()
		// Before EmailRegistered and before password.Hash, and the ordering is the mechanism
		// rather than a preference. argon2 at the relay's parameters is ~19 MiB of memory-hard
		// work per attempt; a proof of work that ran after it would have this process pay
		// first and the attacker second, which is the arrangement it exists to invert.
		//
		// Spending the solution inside this transaction means a registration that goes on to
		// fail -- a taken email, a driver error -- rolls the consumption back with everything
		// else, so a user is never asked to solve a second puzzle because the first attempt
		// hit a 409.
		if err := h.consumeAltcha(ctx, session, body.Altcha, now); err != nil {
			return err
		}
		// #880: one spelling per address, stored and compared lower-cased.
		body.Email = accounts.NormalizeEmail(body.Email)
		// #880: an unverified sign-up used to hold its address forever, so anybody could keep the
		// owner of an address out by registering it first. One whose confirmation expired unused
		// now gives the address up. A *pending* one does not -- see ReleaseExpiredUnverified for
		// why releasing that would be worse. Only where verification is required: elsewhere an
		// unverified row is an account that can sign in.
		if verifying {
			if _, err := session.ReleaseExpiredUnverified(ctx, body.Email, now); err != nil {
				return err
			}
		}
		taken, err := session.EmailRegistered(ctx, body.Email)
		if err != nil {
			return err
		}
		if taken {
			return errRouteEmailTaken
		}
		hash, err := password.Hash(ctx, body.Password)
		if err != nil {
			return err
		}
		// `emailVerifiedAt: requireEmailVerification ? undefined : now`. A zero time leaves the
		// column NULL, which is what makes the account unverified -- and unable to log in.
		verifiedAt := now
		if verifying {
			verifiedAt = time.Time{}
		}
		userID, err = session.CreateUser(ctx, accounts.NewUser{
			Email:           body.Email,
			PasswordHash:    hash,
			DisplayName:     body.DisplayName,
			EmailVerifiedAt: verifiedAt,
		})
		if errors.Is(err, accounts.ErrEmailTaken) {
			return errRouteEmailTaken
		}
		if err != nil {
			return err
		}
		if !verifying {
			return nil
		}
		// 32 bytes of `crypto/rand`, base64url -- `newBearerToken`, the same mint the refresh
		// tokens use, because the relay uses one `randomBytes(32).toString("base64url")` for
		// both. Only the hash is stored; the raw token exists in this variable and in the mail.
		verificationToken, err = newBearerToken()
		if err != nil {
			return err
		}
		return session.CreateEmailVerification(ctx, hashBearerToken(verificationToken), userID,
			now.Add(accounts.EmailVerificationTTL))
	}, func() {
		if verifying {
			if err := h.sendVerification(r.Context(), body.Email, verificationToken); err != nil {
				// The account and the token are committed, and the client is told 500 -- which is
				// what the relay does when its `email.send` throws. The row is not rolled back
				// because it cannot be: the transaction is over. A user in this state re-registers
				// into a 409, which is the same dead end the relay leaves them in; resending a
				// confirmation is a route neither service has.
				writeInternalError(w)
				return
			}
		}
		writeJSON(w, http.StatusOK, registerResponse{UserID: userID, EmailVerificationRequired: verifying})
	})
}

// sendVerification mails the link, and logs the failure it is about to answer 500 for.
//
// The link is `${webBaseUrl}/verify?token=${rawToken}` -- the web app's page, which reads the
// token and redeems it against `GET /auth/verify` itself. It used to point at that JSON route
// directly (the relay's link, kept byte-identical), so a user who clicked it saw `{"ok":true}`
// and no page (#787). The JSON route stays for programmatic callers. The subject is still the
// relay's "Verify your email".
func (h *accountWriteHandlers) sendVerification(ctx context.Context, address, rawToken string) error {
	if h.routes.Email == nil || h.routes.WebBaseURL == "" {
		// Unreachable through a configured deployment: internal/config requires both the moment
		// CADRE_API_REQUIRE_EMAIL_VERIFICATION is true. Handled rather than assumed, because the
		// failure it would otherwise produce is a nil dereference on a registration.
		return errors.New("server: no mail transport is configured, so no verification link was sent")
	}
	return h.routes.Email.Send(ctx, email.Message{
		To:      address,
		Subject: "Verify your email",
		Text:    h.routes.WebBaseURL + "/verify?token=" + rawToken,
	})
}

// verifyEmail reproduces `GET /auth/verify?token=` (app.ts:757).
//
//	no token (400) -> consume it, once (400) -> stamp emailVerifiedAt -> {ok:true}
//
// # Why this is a gated write and `POST /auth/verify` is not
//
// They share a path and nothing else. This one spends an `EmailVerification` row and stamps
// `User."emailVerifiedAt"` -- two writes to the fenced identity group -- so it answers 501 until
// the bump, like every other write here. The POST verifies a signed challenge and mints a token,
// touching no table, so it is served unconditionally.
//
// # The token is read from the query string, which is where the relay puts it
//
// A link in an email cannot carry a body or a header, so the credential is in the URL. That means
// it reaches access logs and `Referer` headers, which is a real weakness and is the relay's, and
// the mitigations are the ones the lifecycle already provides: it is single-use, it expires in 24
// hours, and only its hash is stored. Changing the shape here would break every link the relay
// mailed before the cutover, which is the one thing this reproduction may not do.
func (h *accountWriteHandlers) verifyEmail(w http.ResponseWriter, r *http.Request) {
	token := r.URL.Query().Get("token")

	h.write(w, r, func(ctx context.Context, session *accounts.Session) error {
		// Inside the callback, so a pre-flip request is 501 whatever the query string says --
		// the same ordering every other gated route uses, and what keeps a caller from learning
		// anything about a deployment that is not serving this route yet.
		if token == "" {
			return errRouteBadRequest
		}
		now := time.Now()
		userID, err := session.ConsumeEmailVerification(ctx, hashBearerToken(token), now)
		if errors.Is(err, accounts.ErrNotFound) {
			// Used, expired, or never existed. See writeInvalidOrExpiredToken.
			return errRouteInvalidToken
		}
		if err != nil {
			return err
		}
		return session.SetUserEmailVerified(ctx, userID, now)
	}, func() { writeOK(w) })
}

type loginResponse struct {
	Token        string `json:"token"`
	RefreshToken string `json:"refreshToken"`
	UserID       string `json:"userId"`
	DisplayName  string `json:"displayName"`
}

// login reproduces `POST /auth/login` (app.ts:424).
//
//	parse (400) -> user + password (401) -> verified (403) -> issue a refresh token -> mint
//
// # The 401 is one answer to three questions
//
// No such email, an account with no password at all, and a wrong password are a single
// `sendUnauthorized`, exactly as the relay's one-line condition makes them. Splitting them would
// turn this route into an account-existence oracle.
//
// What is **not** equalised is the *time* they take: a wrong password runs argon2 and a missing
// account does not, so the two are distinguishable by timing. The relay has the same difference
// and the same shape of condition. Closing it means hashing against a decoy for every unknown
// address, which is 19 MiB and 40 ms of work an anonymous caller can request by naming an
// account that does not exist -- i.e. paying for the enumeration defence with the amplification
// the concurrency bound exists to prevent. Recorded, not closed.
func (h *accountWriteHandlers) login(w http.ResponseWriter, r *http.Request) {
	body, parseErr := decodeBody(r, decodeLoginRequest)

	var response loginResponse
	h.write(w, r, func(ctx context.Context, session *accounts.Session) error {
		if parseErr != nil || !body.valid() {
			return errRouteBadRequest
		}
		user, err := session.UserForLogin(ctx, body.Email)
		if errors.Is(err, accounts.ErrNotFound) {
			return errRouteUnauthorized
		}
		if err != nil {
			return err
		}
		if !user.PasswordHash.Valid || !password.Verify(ctx, user.PasswordHash.String, body.Password) {
			return errRouteUnauthorized
		}
		if h.routes.RequireEmailVerification && !user.EmailVerifiedAt.Valid {
			return errRouteForbidden
		}

		refreshToken, err := newBearerToken()
		if err != nil {
			return err
		}
		if err := session.CreateRefreshToken(ctx, accounts.NewRefreshToken{
			TokenHash: hashBearerToken(refreshToken),
			UserID:    user.ID,
			ExpiresAt: time.Now().Add(h.routes.RefreshTokenTTL),
		}); err != nil {
			return err
		}
		// No `deviceId`: the relay's login does not bind one either -- it has no device to bind
		// to, since a password login carries no key. Device binding arrives through
		// `/auth/device/poll`, which is served below and does bind one.
		token, err := h.mint(ctx, session, user.ID, "")
		if err != nil {
			return err
		}
		response = loginResponse{
			Token: token, RefreshToken: refreshToken,
			UserID: user.ID, DisplayName: user.DisplayName,
		}
		return nil
	}, func() { writeJSON(w, http.StatusOK, response) })
}

type refreshResponse struct {
	Token        string `json:"token"`
	RefreshToken string `json:"refreshToken"`
}

// refresh reproduces `POST /auth/refresh` (app.ts:455) with issue #93 (single-use rotation) and
// issue #95 Option A (token-family revocation on detected replay) enforced.
//
//	parse (400) -> the token is live (401; on replay, revoke family + warn log) -> revoke it, once
//	-> issue a successor in the same family -> mint
//
// # Single-use rotation (#93)
//
// The relay's version called `revokeRefreshToken` and discarded the result, letting a stolen
// refresh token be redeemed twice into two live chains. Here `RevokeRefreshTokenOnce` is the
// authorization (`false` is a replay), backed by `FOR UPDATE` in RefreshTokenByHash.
//
// # Family revocation on replay (#95, Option A)
//
// Every fresh login (`/auth/login`, `/auth/device/poll`) starts a new `familyId`, and every
// rotation carries that `familyId` onto its successor. When a caller presents a token that is
// already revoked (sequential replay, logout replay, or the loser of a concurrent race), the
// rotation transaction rolls back cleanly -- releasing any `FOR SHARE` account lock -- and a
// dedicated committed transaction revokes every still-live token in that `familyId` before the
// route answers 401 and logs `logRefreshReuse`.
//
// Running the revocation in its own transaction avoids two failure modes:
//   - Returning `errRouteUnauthorized` from `Writes.Do` rolls back everything in that callback,
//     which would silently undo an inline family revocation.
//   - Upgrading `FOR SHARE` (taken by `LockAccountForRefresh`) to `FOR NO KEY UPDATE` inside the
//     same transaction deadlocks when two concurrent losers upgrade at once. Releasing tx 1 first
//     lets tx 2 take `LockAccountForRevocation` cleanly as its first lock, serialising against any
//     in-flight rotation of a descendant (#869's lock order) so no successor can escape.
//
// Only refresh tokens in the replayed family are revoked; other login sessions of the same user
// (or even the same device) carry distinct `familyId`s and stay untouched, and already-minted
// 5-minute access tokens expire naturally without an epoch bump.
//
// The device binding is carried across (`existing.deviceId`), matching the relay: a rotated
// token stays bound to the device the original was issued for.
func (h *accountWriteHandlers) refresh(w http.ResponseWriter, r *http.Request) {
	body, parseErr := decodeBody(r, decodeRefreshTokenRequest)

	var response refreshResponse
	err := h.routes.Writes.Do(r.Context(), func(ctx context.Context, session *accounts.Session) error {
		if parseErr != nil || !body.valid() {
			return errRouteBadRequest
		}
		var err error
		response, err = h.rotate(ctx, session, body.RefreshToken)
		return err
	})
	var reuse errRefreshReuse
	if errors.As(err, &reuse) {
		// Detach from client cancellation so dropping the TCP connection mid-replay cannot abort
		// the family revocation once reuse has been observed.
		revokeCtx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
		defer cancel()
		revoked, revokeErr := h.revokeRefreshFamily(revokeCtx, reuse.token)
		if revokeErr != nil {
			h.log.Error("cadre-api: revoking refresh token family failed",
				"userId", reuse.token.UserID, "deviceId", reuse.token.DeviceID.String,
				"familyId", reuse.token.FamilyID, "err", revokeErr)
			h.logRefreshReuse(reuse.token, 0)
			writeInternalError(w)
			return
		}
		h.logRefreshReuse(reuse.token, revoked)
		writeUnauthorized(w)
		return
	}
	h.writeResult(w, err, func() { writeJSON(w, http.StatusOK, response) })
}

// errRefreshReuse carries the replayed token out of `rotate`'s transaction so `refresh` can
// commit the family revocation in a clean transaction without rolling it back or upgrading locks.
type errRefreshReuse struct {
	token accounts.RefreshToken
}

func (e errRefreshReuse) Error() string { return "refresh token reuse" }

// revokeRefreshFamily commits the family-wide revocation for a detected replay (#95, Option A).
//
// Runs in its own transaction with no locks held beforehand:
//  1. Fast-path unlocked check (`HasLiveTokensInFamily`): if the family is already completely
//     revoked, skip the account lock so spamming an old token cannot contend with real account
//     writes.
//  2. Otherwise acquire `LockAccountForRevocation` (`FOR NO KEY UPDATE` on `User`), matching
//     `revokeOwnDevice`'s lock order so any in-flight rotation of a descendant finishes first and
//     its successor is visible to the READ COMMITTED UPDATE that follows.
func (h *accountWriteHandlers) revokeRefreshFamily(ctx context.Context, token accounts.RefreshToken) (int64, error) {
	var revoked int64
	err := h.routes.Writes.Do(ctx, func(ctx context.Context, session *accounts.Session) error {
		live, err := session.HasLiveTokensInFamily(ctx, token.FamilyID)
		if err != nil {
			return err
		}
		if !live {
			return nil
		}
		if err := session.LockAccountForRevocation(ctx, token.UserID); errors.Is(err, accounts.ErrNotFound) {
			return nil
		} else if err != nil {
			return err
		}
		revoked, err = session.RevokeRefreshTokenFamily(ctx, token.FamilyID, time.Now())
		return err
	})
	return revoked, err
}

// rotate is the whole of `/auth/refresh` inside its transaction: see refresh. A method of its own
// so the #869 concurrency test can drive the route's real rotation and hold its transaction open.
func (h *accountWriteHandlers) rotate(ctx context.Context, session *accounts.Session, presented string) (refreshResponse, error) {
	presentedHash := hashBearerToken(presented)
	// #869: the account lock first, shared, so a device revocation cannot run beside this
	// rotation and miss the successor it inserts. See accounts.Session.LockAccountForRevocation.
	//
	// A token that is already dead is refused *before* that lock, from an unlocked read: a dead
	// token never comes back to life, so the answer is exact, and replaying an old token must not
	// be a way to hold the account row share-locked against a revocation or a suspension.
	peeked, err := session.PeekRefreshToken(ctx, presentedHash)
	if errors.Is(err, accounts.ErrNotFound) {
		return refreshResponse{}, errRouteUnauthorized
	}
	if err != nil {
		return refreshResponse{}, err
	}
	if peeked.RevokedAt.Valid {
		return refreshResponse{}, errRefreshReuse{token: peeked}
	}
	if !peeked.ExpiresAt.After(time.Now()) {
		return refreshResponse{}, errRouteUnauthorized
	}
	if err := session.LockAccountForRefresh(ctx, peeked.UserID); errors.Is(err, accounts.ErrNotFound) {
		return refreshResponse{}, errRouteUnauthorized
	} else if err != nil {
		return refreshResponse{}, err
	}
	existing, err := session.RefreshTokenByHash(ctx, presentedHash)
	if errors.Is(err, accounts.ErrNotFound) {
		return refreshResponse{}, errRouteUnauthorized
	}
	if err != nil {
		return refreshResponse{}, err
	}
	now := time.Now()
	if existing.RevokedAt.Valid {
		// A token that exists and is already revoked is a reuse -- a replay of a rotated
		// token, or one presented after logout. Checked before expiry so an expired *and*
		// revoked token still counts: it was spent once already. Issue #95.
		return refreshResponse{}, errRefreshReuse{token: existing}
	}
	if !existing.ExpiresAt.After(now) {
		// `expiresAt <= now` is expired, matching the relay's condition exactly. Not a
		// reuse, so no log line: an idle client whose token lapsed is ordinary.
		return refreshResponse{}, errRouteUnauthorized
	}

	if existing.DeviceID.Valid {
		// #869, defence in depth: revoking a device revokes its refresh tokens, but a token
		// bound to a device that is revoked or gone must not rotate even if a row escaped
		// that -- one written before the fix, or by a path that forgot. Not logged as a reuse:
		// the token was never spent.
		live, err := session.DeviceLive(ctx, existing.DeviceID.String)
		if err != nil {
			return refreshResponse{}, err
		}
		if !live {
			return refreshResponse{}, errRouteUnauthorized
		}
	}

	revoked, err := session.RevokeRefreshTokenOnce(ctx, presentedHash, now)
	if err != nil {
		return refreshResponse{}, err
	}
	if !revoked {
		// Issue #93. Unreachable through the read above *within* this transaction, because
		// the row is locked -- so reaching it means a concurrent redemption committed first,
		// which is precisely the replay this checks for. The relay drops this fact.
		//
		// Defensive and **no test reaches it**: with the row lock in place a concurrent loser
		// re-reads the committed revocation and returns errRefreshReuse from the RevokedAt
		// branch above instead. Kept so the family revocation and audit log still fire if that
		// lock is ever removed.
		return refreshResponse{}, errRefreshReuse{token: existing}
	}

	successor, err := newBearerToken()
	if err != nil {
		return refreshResponse{}, err
	}
	if err := session.CreateRefreshToken(ctx, accounts.NewRefreshToken{
		TokenHash: hashBearerToken(successor),
		UserID:    existing.UserID,
		DeviceID:  existing.DeviceID,
		FamilyID:  existing.FamilyID,
		ExpiresAt: now.Add(h.routes.RefreshTokenTTL),
	}); err != nil {
		return refreshResponse{}, err
	}
	token, err := h.mint(ctx, session, existing.UserID, existing.DeviceID.String)
	if err != nil {
		return refreshResponse{}, err
	}
	return refreshResponse{Token: token, RefreshToken: successor}, nil
}

// logRefreshReuse is issue #95's audit line: a detected refresh-token reuse is *refused*, its
// rotation family is *revoked*, and through this it is *noticed*. Without it every replay looks
// like an ordinary 401 and a sustained attack on one account is invisible.
//
// It names the account, the device, the opaque family id, and how many live tokens in that family
// were revoked -- and **nothing about the token** (neither the raw value nor its hash, because the
// hash is the lookup key and a log is not a place a credential's index should end up). An empty
// deviceId is a password-login token, which carries no device binding.
func (h *accountWriteHandlers) logRefreshReuse(token accounts.RefreshToken, familyRevoked int64) {
	h.log.Warn("cadre-api: refresh token reuse refused",
		"userId", token.UserID, "deviceId", token.DeviceID.String,
		"familyId", token.FamilyID, "familyRevoked", familyRevoked)
}

// logout reproduces `POST /auth/logout` (app.ts:483): revoke and answer `{ok:true}`.
//
// The revocation's result is ignored **here**, and that is the relay's behaviour and the right
// one for this route: logging out a token that was already revoked, or that never existed, is
// not an error a client should handle, and reporting one would tell an unauthenticated caller
// whether a token string is live. That is the opposite of refresh, where the same return value
// is the whole authorization -- the difference is that logout grants nothing.
func (h *accountWriteHandlers) logout(w http.ResponseWriter, r *http.Request) {
	body, parseErr := decodeBody(r, decodeRefreshTokenRequest)

	h.write(w, r, func(ctx context.Context, session *accounts.Session) error {
		if parseErr != nil || !body.valid() {
			return errRouteBadRequest
		}
		_, err := session.RevokeRefreshTokenOnce(ctx, hashBearerToken(body.RefreshToken), time.Now())
		return err
	}, func() { writeOK(w) })
}

// The four answers `POST /auth/device/poll` gives, all of them with **status 200**.
//
// That is the device-authorization grant's shape (RFC 8628) rather than a laxity: the client
// polls on an interval and reads the body, so "not yet" and "no" are successful responses and an
// HTTP error would mean something else entirely -- that the poll itself failed.
const (
	pollPending  = "authorization_pending"
	pollDenied   = "denied"
	pollExpired  = "expired"
	pollRedeemed = "ok"
)

// devicePollResponse is the relay's discriminated union flattened.
//
// `omitempty` on everything but `status` is what reproduces the union rather than approximating
// it: a pending answer is exactly `{"status":"authorization_pending"}`, and an `ok` answer omits
// `deviceId` when the request carried no device key -- which is the relay's
// `...(deviceId !== undefined ? { deviceId } : {})` spread. A client testing `"deviceId" in body`
// must not find a device that does not exist.
type devicePollResponse struct {
	Status       string `json:"status"`
	Token        string `json:"token,omitempty"`
	RefreshToken string `json:"refreshToken,omitempty"`
	UserID       string `json:"userId,omitempty"`
	DeviceID     string `json:"deviceId,omitempty"`
}

// devicePoll reproduces `POST /auth/device/poll` (app.ts:520).
//
//	parse (400) -> no such code, or expired -> {expired}
//	           -> denied                    -> {denied}
//	           -> approved                  -> consume, enrol, issue -> {ok, token, ...}
//	           -> anything else             -> {authorization_pending}
//
// # Why this route had to move, and why it is the only one that had to
//
// `/auth/device/start` and `/auth/device/approve` write `DeviceAuthRequest`, which was not in the
// `identity` table group and did not flip. This one writes a `Device` and a `RefreshToken`, both
// of which did. So before it moved, the cutover's bump left a CLI login reaching "approved" in
// the browser and never returning in the terminal -- the one flip-breaker an ordinary deployment
// actually lost.
//
// # The gate is in front of the read-only branches too, and that is deliberate
//
// A pending poll writes nothing, so it could in principle be served before the cutover. It is
// not: every branch goes through Writer.Do, so a pre-flip poll is 501 whatever the request's
// state is. Serving the read-only answers early would make the response a probe for where a
// deployment is in its cutover -- and would answer `authorization_pending` for a request that is
// in fact approved and redeemable, which is worse than refusing.
//
// # The `consumed` status is not an error
//
// A second poll of a redeemed grant answers `authorization_pending`, because the relay's final
// `return` catches every status that is not `denied` or `approved`. Reproduced exactly: it is
// what makes redemption single-use *without* telling a second caller that it lost a race, which
// would confirm to whoever stole a device code that it was genuine.
//
// # The whole route is one transaction, and that diverges from the relay on every failure path
//
// The relay commits `consumeDeviceAuthRequest` in a transaction of its own and *then* enrols the
// device, writes the refresh token and mints. So anything that fails after the consumption --
// the device-key collision below, a refresh-token insert, a failure to read the epoch, a
// cancelled request -- leaves the grant `consumed` over there: destroyed by a request that
// returned an error, and no retry can ever succeed.
//
// Here the consumption is in the same transaction as everything after it, so any of those
// failures rolls it back to `approved` and the client's next poll can succeed. Stated here as a
// property of the route rather than beside the one failure that prompted it (raised in review,
// where it was documented only on enrolPolledDevice): every post-consumption failure behaves
// this way, not just the collision.
//
// This is a divergence in the safe direction and it is not free of consequence: a grant that
// fails *permanently* -- a device key somebody else holds -- stays redeemable until it expires
// rather than being spent by the first attempt, so a client retries into the same error until
// the TTL ends it. The alternative is destroying grants on transient faults, which is worse.
// deviceAuthTTL, deviceAuthInterval and deviceAuthAlphabet are `app.ts:161-163`.
//
// The alphabet is 32 symbols with no confusable pairs (no `0`, `1`, `I`, `O`), and 8 of them is
// ~40 bits. That number is worth stating because it is the *whole* defence on the approval route
// besides the rate limiter: nothing ties the approver to whoever started the flow, so a guessed
// user code is an approved device. See deviceApprove.
const (
	deviceAuthTTL          = 10 * time.Minute
	deviceAuthInterval     = 5
	deviceAuthAlphabet     = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	deviceAuthCodeLen      = 8
	deviceAuthCodeTries    = 5
	deviceAuthMaxUserAgent = 256
)

// sanitizeUserAgent strips ASCII control characters and bounds the stored User-Agent header so an
// untrusted requester cannot inject newlines or megabytes into the approval prompt.
func sanitizeUserAgent(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	var out strings.Builder
	count := 0
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			continue
		}
		if count >= deviceAuthMaxUserAgent {
			break
		}
		out.WriteRune(r)
		count++
	}
	return strings.TrimSpace(out.String())
}

type deviceInspectResponse struct {
	DeviceKind      string  `json:"deviceKind"`
	DevicePublicKey *string `json:"devicePublicKey"`
	RequestedFrom   *string `json:"requestedFrom"`
	UserAgent       *string `json:"userAgent"`
	CreatedAt       string  `json:"createdAt"`
	ExpiresAt       string  `json:"expiresAt"`
}

func nullStringPtr(value sql.NullString) *string {
	if !value.Valid || value.String == "" {
		return nil
	}
	v := value.String
	return &v
}

// newDeviceAuthUserCode mints one user code.
//
// `byte % 32` over a 32-symbol alphabet is exactly uniform (256 = 8 x 32), so the modulo bias that
// makes this pattern wrong in general does not apply. The relay's generator is the same
// expression; if the alphabet ever changes length this stops being true, which is why the
// arithmetic is stated rather than assumed.
func newDeviceAuthUserCode() (string, error) {
	raw := make([]byte, deviceAuthCodeLen)
	if _, err := rand.Read(raw); err != nil {
		return "", fmt.Errorf("server: cannot read a device auth user code: %w", err)
	}
	code := make([]byte, deviceAuthCodeLen)
	for i, b := range raw {
		code[i] = deviceAuthAlphabet[int(b)%len(deviceAuthAlphabet)]
	}
	return string(code), nil
}

type deviceStartResponse struct {
	DeviceCode      string `json:"deviceCode"`
	UserCode        string `json:"userCode"`
	VerificationURL string `json:"verificationUrl"`
	Interval        int    `json:"interval"`
	ExpiresAt       string `json:"expiresAt"`
}

// deviceStart reproduces `POST /auth/device/start` (app.ts:592).
//
// **Anonymous, and an `Authorization` header is ignored rather than rejected** -- the opposite of
// `POST /enroll/machine`'s rule, and deliberate: there is no credential being spent here, only a
// pending row being created, so a caller with a stale token should not be blocked from starting a
// login. There is no wrong-kind status because no principal is read.
//
// The one divergence from the relay is the collision retry, and §C-12 of the authorization matrix
// asks for a decision on it: `createDeviceAuthRequest` has none, so a `userCode` collision is a
// **500 on an unauthenticated route** over there. Here a taken code is re-minted up to five times,
// which is what the invite path beside it already does.
func (h *accountWriteHandlers) deviceStart(w http.ResponseWriter, r *http.Request) {
	body, parseErr := decodeBody(r, decodeDeviceStartRequest)

	var response deviceStartResponse
	h.write(w, r, func(ctx context.Context, session *accounts.Session) error {
		if parseErr != nil || !body.valid() {
			return errRouteBadRequest
		}
		deviceCode, err := newBearerToken()
		if err != nil {
			return err
		}
		expiresAt := time.Now().Add(deviceAuthTTL)
		publicKey := ""
		if body.DevicePublicKey != nil {
			publicKey = *body.DevicePublicKey
			if aliasedPublicKey(publicKey) {
				return errRouteBadRequest
			}
			// #871: the key is bound to the approver's account at the poll, so it is proven here,
			// where the device that holds it is the caller.
			if err := h.checkKeyProof(challenge.PurposeDeviceStart, publicKey, body.Proof); err != nil {
				return err
			}
		}
		requestedFrom := ratelimit.ClientIP(r, h.trust)
		userAgent := sanitizeUserAgent(r.Header.Get("User-Agent"))
		for attempt := 0; attempt < deviceAuthCodeTries; attempt++ {
			userCode, err := newDeviceAuthUserCode()
			if err != nil {
				return err
			}
			_, err = session.CreateDeviceAuthRequest(ctx, accounts.NewDeviceAuthRequest{
				DeviceCodeHash:  hashBearerToken(deviceCode),
				UserCode:        userCode,
				DeviceKind:      body.DeviceKind,
				DevicePublicKey: publicKey,
				RequestedFrom:   requestedFrom,
				UserAgent:       userAgent,
				ExpiresAt:       expiresAt,
			})
			if errors.Is(err, accounts.ErrUserCodeTaken) {
				continue
			}
			if err != nil {
				return err
			}
			response = deviceStartResponse{
				DeviceCode: deviceCode,
				UserCode:   userCode,
				// The relay builds this from `webBaseUrl`, which internal/config guarantees has
				// no trailing slash, so appending directly is safe.
				VerificationURL: h.routes.WebBaseURL + "/device?user_code=" + userCode,
				Interval:        deviceAuthInterval,
				ExpiresAt:       isoTimestamp(expiresAt),
			}
			return nil
		}
		return fmt.Errorf("server: could not mint a unique device auth user code in %d attempts",
			deviceAuthCodeTries)
	}, func() { writeJSON(w, http.StatusOK, response) })
}

// deviceApprove reproduces `POST /auth/device/approve` (app.ts:676).
//
// # Any authenticated user, and that is the design rather than a gap
//
// There is no capability and no scope: the approver's own id is bound to the request, so the device
// receives a token for **the approver's account**. Nothing ties the approver to whoever called
// `/auth/device/start` -- that is what the device flow is -- and the only defence against a phished
// or guessed `userCode` is its ~40 bits plus the rate limiter this service puts in front of the
// route (CredentialPaths names it for exactly this reason).
//
// # 400, never 404
//
// An unknown, expired or already-approved `userCode` all answer **400 `invalid request`**, so the
// route is not an oracle for whether a code exists. The handler's pre-check is advisory and the
// store's conditional UPDATE is authoritative; a `false` from it lands on the same 400.
func (h *accountWriteHandlers) deviceApprove(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	body, parseErr := decodeBody(r, decodeDeviceApproveRequest)

	h.write(w, r, func(ctx context.Context, session *accounts.Session) error {
		if parseErr != nil || !body.valid() {
			return errRouteBadRequest
		}
		now := time.Now()
		request, err := session.DeviceAuthRequestByUserCode(ctx, body.UserCode)
		if errors.Is(err, accounts.ErrNotFound) {
			return errRouteInvalidRequest
		}
		if err != nil {
			return err
		}
		if !request.ExpiresAt.After(now) || request.Status != accounts.DeviceAuthPending {
			return errRouteInvalidRequest
		}
		approved, err := session.ApproveDeviceAuthRequest(ctx, request.ID, principal.ID, now)
		if err != nil {
			return err
		}
		if !approved {
			return errRouteInvalidRequest
		}
		return nil
	}, func() { writeOK(w) })
}

// deviceDeny is `POST /auth/device/deny`, and it is the route issue #96 is about: the `denied`
// status was wired through the store, the protocol (`DeviceAuthPollDenied`), the poll response and
// the desktop client, and nothing could ever set it. A user shown "is this you?" could approve or
// walk away; there was no way to say no, and the request sat pending until it expired.
//
// Deliberately the same shape as `deviceApprove` — same guard, same lookup, same refusals — so the
// two answer identically for an unknown, expired or already-decided code. The only asymmetry is
// that this one does not pass a principal id to the store: see `DenyDeviceAuthRequest`.
func (h *accountWriteHandlers) deviceDeny(w http.ResponseWriter, r *http.Request) {
	body, parseErr := decodeBody(r, decodeDeviceApproveRequest)

	h.write(w, r, func(ctx context.Context, session *accounts.Session) error {
		if parseErr != nil || !body.valid() {
			return errRouteBadRequest
		}
		now := time.Now()
		request, err := session.DeviceAuthRequestByUserCode(ctx, body.UserCode)
		if errors.Is(err, accounts.ErrNotFound) {
			return errRouteInvalidRequest
		}
		if err != nil {
			return err
		}
		if !request.ExpiresAt.After(now) || request.Status != accounts.DeviceAuthPending {
			return errRouteInvalidRequest
		}
		denied, err := session.DenyDeviceAuthRequest(ctx, request.ID, now)
		if err != nil {
			return err
		}
		if !denied {
			return errRouteInvalidRequest
		}
		return nil
	}, func() { writeOK(w) })
}

// deviceInspect is `POST /auth/device/inspect` (#140): lets an already-signed-in client see what
// device is requesting sign-in and from where before calling approve or deny.
//
// Same 400-never-404 rule as approve/deny: unknown, expired, approved, denied and consumed codes
// all return `400 {"error":"invalid request"}` so the route is never a separate code oracle.
func (h *accountWriteHandlers) deviceInspect(w http.ResponseWriter, r *http.Request) {
	body, parseErr := decodeBody(r, decodeDeviceApproveRequest)

	var response deviceInspectResponse
	h.write(w, r, func(ctx context.Context, session *accounts.Session) error {
		if parseErr != nil || !body.valid() {
			return errRouteBadRequest
		}
		now := time.Now()
		request, err := session.DeviceAuthRequestByUserCodeReadOnly(ctx, body.UserCode)
		if errors.Is(err, accounts.ErrNotFound) {
			return errRouteInvalidRequest
		}
		if err != nil {
			return err
		}
		if !request.ExpiresAt.After(now) || request.Status != accounts.DeviceAuthPending {
			return errRouteInvalidRequest
		}
		response = deviceInspectResponse{
			DeviceKind:      request.DeviceKind,
			DevicePublicKey: nullStringPtr(request.DevicePublicKey),
			RequestedFrom:   nullStringPtr(request.RequestedFrom),
			UserAgent:       nullStringPtr(request.UserAgent),
			CreatedAt:       isoTimestamp(request.CreatedAt),
			ExpiresAt:       isoTimestamp(request.ExpiresAt),
		}
		return nil
	}, func() {
		w.Header().Set("Cache-Control", "no-store")
		writeJSON(w, http.StatusOK, response)
	})
}

func (h *accountWriteHandlers) devicePoll(w http.ResponseWriter, r *http.Request) {
	body, parseErr := decodeBody(r, decodeDevicePollRequest)

	var response devicePollResponse
	h.write(w, r, func(ctx context.Context, session *accounts.Session) error {
		if parseErr != nil || !body.valid() {
			return errRouteBadRequest
		}
		now := time.Now()

		request, err := session.DeviceAuthRequestByCodeHash(ctx, hashBearerToken(body.DeviceCode))
		if errors.Is(err, accounts.ErrNotFound) {
			// "No such code" and "the code timed out" are one answer, exactly as the relay's
			// `row === null || row.expiresAt <= now` makes them. Splitting them would turn an
			// unauthenticated route into an oracle for whether a device code is live.
			response = devicePollResponse{Status: pollExpired}
			return nil
		}
		if err != nil {
			return err
		}
		if !request.ExpiresAt.After(now) {
			// `expiresAt <= now`, and checked **before** the status: an approval that timed out
			// is expired rather than redeemable.
			response = devicePollResponse{Status: pollExpired}
			return nil
		}
		switch request.Status {
		case accounts.DeviceAuthDenied:
			response = devicePollResponse{Status: pollDenied}
			return nil
		case accounts.DeviceAuthApproved:
			// Fall through to the redemption below.
		default:
			// `pending`, `consumed`, and anything the column holds that the vocabulary does not
			// -- the column is bare text with no CHECK, so "anything else" is reachable.
			response = devicePollResponse{Status: pollPending}
			return nil
		}

		consumed, err := session.ConsumeDeviceAuthRequest(ctx, request.ID, now)
		if err != nil {
			return err
		}
		if !consumed || !request.UserID.Valid {
			// `consumed === null || consumed.userId === undefined`. The first is unreachable
			// under the row lock DeviceAuthRequestByCodeHash takes and is checked anyway,
			// because the guarantee belongs to the statement rather than to the caller; the
			// second is a row marked approved that names nobody to issue a token for.
			response = devicePollResponse{Status: pollExpired}
			return nil
		}
		userID := request.UserID.String

		deviceID, err := h.enrolPolledDevice(ctx, session, userID, request)
		if err != nil {
			return err
		}

		refreshToken, err := newBearerToken()
		if err != nil {
			return err
		}
		if err := session.CreateRefreshToken(ctx, accounts.NewRefreshToken{
			TokenHash: hashBearerToken(refreshToken),
			UserID:    userID,
			// Bound to the device, unlike `/auth/login`'s: this flow *has* a device, and a
			// token that was not bound to it could not be revoked by revoking the device.
			DeviceID:  sql.NullString{String: deviceID, Valid: deviceID != ""},
			ExpiresAt: now.Add(h.routes.RefreshTokenTTL),
		}); err != nil {
			return err
		}
		token, err := h.mint(ctx, session, userID, deviceID)
		if err != nil {
			return err
		}
		response = devicePollResponse{
			Status: pollRedeemed, Token: token, RefreshToken: refreshToken,
			UserID: userID, DeviceID: deviceID,
		}
		return nil
	}, func() { writeJSON(w, http.StatusOK, response) })
}

// enrolPolledDevice resolves the device a redeemed grant binds to, creating one if needed, and
// returns "" when the request carried no device public key.
//
// The relay's branch, unchanged:
//
//	no key            -> no device, and no `deviceId` in the response
//	the caller's live device with that key -> that device, no write
//	anything else     -> createDevice
//
// # The collision the relay does not handle
//
// `findDeviceByPublicKey` filters `revokedAt IS NULL`, so "anything else" covers two cases the
// relay treats identically and lumps into `createDevice`: **somebody else's** live device, and
// **anybody's revoked** device. Both fail `Device_publicKey_key`, which Prisma raises as P2002
// and Fastify answers 500.
//
// That 500 is reproduced here rather than improved, and the divergence from
// `accounts.ErrPublicKeyInUse` -- where `POST /auth/devices` deliberately answers 409 instead --
// is worth stating because it looks inconsistent. It is not: that route *has* a 409 in its
// vocabulary and this one has none. Its four answers are pending, denied, expired and ok, and
// each of the three refusals is a claim about the grant: `denied` says a human refused this
// login, and a client that showed a user "your login was denied" for a key collision would send
// them to argue with somebody who did nothing. There is no true answer in the union, so the
// honest one is the error the relay already gives.
//
// The one exception is a key that is a **machine's** (#871), answered 409 `device key in use`: that
// is not a collision between two accounts' devices but a device flow trying to take over what a
// machine's signature authenticates as, and the migration-00017 trigger that refuses it aborts the
// transaction anyway.
//
// **What is not reproduced is the side effect**, and it is a property of the route rather than
// of this branch: the whole poll is one transaction, so the failure rolls the consumption back
// and a retry after the conflicting device is revoked works. See devicePoll, which states it for
// every post-consumption failure.
func (h *accountWriteHandlers) enrolPolledDevice(ctx context.Context, session *accounts.Session,
	userID string, request accounts.DeviceAuthRequest,
) (string, error) {
	if !request.DevicePublicKey.Valid {
		// `/auth/device/start` makes the key optional. The token is still issued; it is simply
		// bound to no device, and the response omits `deviceId`.
		return "", nil
	}
	publicKey := request.DevicePublicKey.String

	existing, err := session.LiveDeviceByPublicKey(ctx, publicKey)
	switch {
	case err == nil && existing.UserID == userID:
		// Re-authorising a device the caller already has: bind to it, write nothing. This is a
		// CLI that was enrolled, logged out, and is logging in again with the same key.
		return existing.ID, nil
	case err != nil && !errors.Is(err, accounts.ErrNotFound):
		return "", err
	}

	device, err := session.CreateDevice(ctx, accounts.NewDevice{
		UserID: userID, PublicKey: publicKey,
		// From the request row, not from this request: the kind was fixed by
		// `/auth/device/start`, which is the route that validated it against the closed enum.
		// The relay's `consumed.deviceKind as DeviceKind` is that same unchecked pass-through.
		Kind: request.DeviceKind,
		// Hard-coded by the relay. A device enrolled this way carries no name of its own until
		// something renames it, and inventing a better one here would give the two services
		// different rows for the same flow.
		Name: "device",
	})
	if errors.Is(err, accounts.ErrPublicKeyIsMachine) {
		// #871: the device flow must not be a way to bind a machine's key to an account either.
		return "", errRouteDeviceKeyUsed
	}
	if err != nil {
		// Includes accounts.ErrPublicKeyInUse, which reaches h.write's default branch and
		// answers 500. See this function's doc comment for why that is the reproduction rather
		// than an oversight.
		return "", err
	}
	return device.ID, nil
}

// registerDevice reproduces `POST /auth/devices` (app.ts:601).
//
//	auth (401) -> parse (400) -> an existing live device with that key?
//	  yes, and it is the caller's -> 200 with it, no write
//	  yes, and it is somebody else's -> 409
//	  no -> insert and 200
//
// The idempotent branch is the interesting one: re-registering a key the caller already holds is
// a 200 with the existing device and **no write at all**, which is what makes a client's retry
// safe.
//
// A collision with a *revoked* device's key answers 409 rather than the relay's 500. See
// accounts.ErrPublicKeyInUse for why that divergence is deliberate; it is the same status the
// live-device collision already produces.
func (h *accountWriteHandlers) registerDevice(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	body, parseErr := decodeBody(r, decodeDeviceRegisterRequest)

	var response deviceInfoResponse
	h.write(w, r, func(ctx context.Context, session *accounts.Session) error {
		if parseErr != nil || !body.valid() {
			return errRouteBadRequest
		}
		if aliasedPublicKey(body.PublicKey) {
			return errRouteBadRequest
		}
		if err := h.checkKeyProof(challenge.PurposeDeviceRegister, body.PublicKey, body.Proof); err != nil {
			return err
		}
		// #871: a machine's key is never a device's. Machine keys are not secret -- every grantee
		// of a key grant receives one -- so without this any account could register a machine's key
		// and take over what that machine's signature authenticates as.
		if isMachine, err := session.MachineHoldsKey(ctx, body.PublicKey); err != nil {
			return err
		} else if isMachine {
			return errRouteDeviceKeyUsed
		}
		existing, err := session.LiveDeviceByPublicKey(ctx, body.PublicKey)
		switch {
		case err == nil && existing.UserID != principal.ID:
			return errRouteDeviceKeyUsed
		case err == nil:
			response = toDeviceInfo(existing)
			return nil
		case !errors.Is(err, accounts.ErrNotFound):
			return err
		}

		device, err := session.CreateDevice(ctx, accounts.NewDevice{
			UserID: principal.ID, PublicKey: body.PublicKey, Kind: body.Kind, Name: body.Name,
		})
		if errors.Is(err, accounts.ErrPublicKeyIsMachine) {
			// A machine enrolled with this key between the check above and the insert.
			return errRouteDeviceKeyUsed
		}
		if errors.Is(err, accounts.ErrPublicKeyInUse) {
			// Something else took the key between the read above and the insert -- which for a
			// client retrying a request it was unsure about is usually **its own** concurrent
			// registration. Re-read now that the winner has committed and answer as the
			// sequential path would: the caller's own device is a 200, anyone else's is the 409.
			//
			// Reachable only because CreateDevice uses `ON CONFLICT DO NOTHING`; a raised
			// constraint would have aborted the transaction and left 409 as the only possible
			// answer. Found in review.
			winner, lookupErr := session.LiveDeviceByPublicKey(ctx, body.PublicKey)
			if lookupErr == nil && winner.UserID == principal.ID {
				response = toDeviceInfo(winner)
				return nil
			}
			if lookupErr != nil && !errors.Is(lookupErr, accounts.ErrNotFound) {
				return lookupErr
			}
			// Somebody else's live device, or a *revoked* row holding the key -- the case the
			// relay answers 500 for. See accounts.ErrPublicKeyInUse.
			return errRouteDeviceKeyUsed
		}
		if err != nil {
			return err
		}
		response = toDeviceInfo(device)
		return nil
	}, func() { writeJSON(w, http.StatusOK, response) })
}

// revokeDevice reproduces `DELETE /auth/devices/:id` (app.ts:638).
//
//	auth (401) -> the device is the caller's (401) -> stamp revokedAt -> revoke its credentials
//	-> {ok:true}
//
// Revoking its credentials (#869) is accounts.Session.RevokeDeviceCredentials: its refresh tokens
// and the account's unbound ones stop rotating, and a device-epoch bump kills its access tokens
// and, through the relay's revocation watcher, its live sockets.
//
// **401, not 404 or 403**, for a device that does not exist or belongs to somebody else. That is
// the relay's answer -- it lists the caller's devices and looks for the id -- and it is
// reproduced because the two cases must stay indistinguishable: a 404 for one and a 401 for the
// other would let a caller enumerate device ids.
//
// A 401 from a *handler* rather than from the middleware is odd enough to be worth naming: the
// caller's credential was fine, and the status is the relay's choice of a non-committal refusal.
//
// **Not idempotent** (issue #97): a device that is already revoked is no longer one of the
// caller's, so a second DELETE takes the same 401 as a stranger's device. That is the
// user-visible cost of making revocation mean one thing everywhere, and it is deliberate -- see
// accounts.Session.OwnDevice. `GET /auth/devices` still shows the device and its `revokedAt`.
func (h *accountWriteHandlers) revokeDevice(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	deviceID := r.PathValue("id")

	h.write(w, r, func(ctx context.Context, session *accounts.Session) error {
		return h.revokeOwnDevice(ctx, session, principal.ID, deviceID)
	}, func() { writeOK(w) })
}

// revokeOwnDevice is revokeDevice inside its transaction; a method of its own for rotate's reason.
func (h *accountWriteHandlers) revokeOwnDevice(ctx context.Context, session *accounts.Session, userID, deviceID string) error {
	// #869: the account lock before anything else; see accounts.Session.LockAccountForRevocation.
	if err := session.LockAccountForRevocation(ctx, userID); errors.Is(err, accounts.ErrNotFound) {
		return errRouteUnauthorized
	} else if err != nil {
		return err
	}
	if err := session.OwnDevice(ctx, deviceID, userID); errors.Is(err, accounts.ErrNotFound) {
		return errRouteUnauthorized
	} else if err != nil {
		return err
	}
	now := time.Now()
	if err := session.RevokeDevice(ctx, deviceID, now); err != nil {
		return err
	}
	// #869: without this the revocation only relabels the row -- the device keeps rotating its
	// refresh token and keeps its access token and socket.
	return session.RevokeDeviceCredentials(ctx, h.routes.Lifecycle, userID, deviceID, now)
}

// setDeviceCert serves `PUT /auth/devices/{id}/cert`: the account root's signature over a device
// key, stored so a daemon can verify whose device it is without asking the relay to be honest.
//
// **Ownership, not self.** A device certifies itself at sign-in, and in the approval flow a device
// that holds the root certifies a *different* one -- so the gate is "this device is the caller's",
// exactly the gate `revokeDevice` uses, and a stranger's device takes the same non-committal 401
// for the same anti-enumeration reason.
//
// The payload is opaque and unvalidated here; see `accounts.Session.SetDeviceCert` for why a
// partial check would be worse than none.
func (h *accountWriteHandlers) setDeviceCert(w http.ResponseWriter, r *http.Request) {
	principal, _ := auth.PrincipalFrom(r.Context())
	deviceID := r.PathValue("id")
	body, parseErr := decodeBody(r, decodeDeviceCertRequest)

	h.write(w, r, func(ctx context.Context, session *accounts.Session) error {
		if parseErr != nil || body.Cert == "" || body.Sig == "" {
			return errRouteInvalidRequest
		}
		/*
		 * Syntactic JSON, and this is a storage-integrity precondition rather than a security
		 * check -- the distinction matters, because the doc on `SetDeviceCert` argues that a
		 * *partial* validation would be worse than none.
		 *
		 * It is required because the directory read casts this column (`d."cert"::json`, so the
		 * body embeds as JSON rather than as a string containing JSON). Raised in review: without
		 * this, an owner storing `not-json` makes every later `FindUser` for themselves fail at the
		 * cast -- so `/machines/:id/owner` 500s and the share fan-out that reads the same directory
		 * breaks. A self-inflicted outage, reachable through a route the owner is allowed to call.
		 *
		 * It still validates nothing about the *signature*, which is the part this service cannot
		 * check and does not pretend to.
		 */
		if !json.Valid([]byte(body.Cert)) {
			return errRouteInvalidRequest
		}
		if err := session.OwnDevice(ctx, deviceID, principal.ID); errors.Is(err, accounts.ErrNotFound) {
			return errRouteUnauthorized
		} else if err != nil {
			return err
		}
		return session.SetDeviceCert(ctx, deviceID, body.Cert, body.Sig)
	}, func() { writeOK(w) })
}

type deviceCertRequest struct {
	Cert string `json:"cert"`
	Sig  string `json:"sig"`
}

func decodeDeviceCertRequest(raw []byte) (deviceCertRequest, error) {
	return decodeObject(raw, func(r reader) deviceCertRequest {
		return deviceCertRequest{Cert: r.str("cert"), Sig: r.str("sig")}
	})
}

// --- the gate and the response mapping --------------------------------------------------------

// mint issues an access token stamped with the principal's epoch, read on the write transaction.
//
// One helper rather than two call sites, so `/auth/login` and `/auth/refresh` cannot drift on
// whether they stamp `aze` at all -- an unstamped token is one the relay drops the moment
// anything is revoked for that user.
//
// `deviceID` binds the token to the device it was minted for (#869), stamping `did` and the
// device's epoch as `dze`; empty for a password login, which has no device. The device epoch is
// read before the suspension for the same race reason as the user's.
func (h *accountWriteHandlers) mint(ctx context.Context, session *accounts.Session, userID, deviceID string) (string, error) {
	// The epoch first, then the suspension -- the order is the race fix, not style (#747). These
	// are two READ COMMITTED statements and a suspension commits the row and the epoch bump
	// together, so: a suspension committed before the second read is refused by it, and one
	// committed after it stamps this token with the epoch it is about to bump, so the token is
	// dead on arrival. Checked the other way round, a suspension landing between the reads would
	// leave a token stamped with the *new* epoch and therefore valid.
	//
	// Here, in the one helper every user mint on this surface goes through (login, refresh, device
	// poll), so a new mint path cannot forget it -- and after the credential check on each of them,
	// so a wrong password is still 401 and the refusal is not an oracle for which accounts are
	// suspended.
	epoch, err := session.CurrentEpoch(ctx, h.routes.Lifecycle,
		lifecycle.Subject{Kind: lifecycle.KindUser, ID: userID})
	if err != nil {
		return "", err
	}
	var deviceEpoch *int64
	if deviceID != "" {
		value, err := session.CurrentEpoch(ctx, h.routes.Lifecycle,
			lifecycle.Subject{Kind: lifecycle.KindDevice, ID: deviceID})
		if err != nil {
			return "", err
		}
		deviceEpoch = &value
	}
	suspended, err := session.Suspended(ctx, h.routes.Lifecycle, userID)
	if err != nil {
		return "", err
	}
	if suspended {
		return "", errRouteSuspended
	}
	return h.routes.Issuer.IssueAccessToken(tokens.Principal{
		Kind: tokens.KindUser, ID: userID, Aze: &epoch,
		DeviceID: deviceID, DeviceAze: deviceEpoch,
	})
}

// write runs one gated write and maps its outcome to the relay's status code.
//
// `onSuccess` is called **after the transaction has committed**, which is what makes "the client
// was told 200" and "the row is durable" the same statement. A handler that wrote its body from
// inside the callback would have answered before a failing commit could be observed -- and for
// `/auth/login` that means a client holding a refresh token that was rolled back.
//
// The refusal branch answers notServedHere, the *same function* an unconfigured deployment's
// routes are registered with, so the two cannot drift into distinguishable responses.
func (h *accountWriteHandlers) write(w http.ResponseWriter, r *http.Request,
	fn func(context.Context, *accounts.Session) error, onSuccess func()) {
	err := h.routes.Writes.Do(r.Context(), fn)
	h.writeResult(w, err, onSuccess)
}

func (h *accountWriteHandlers) writeResult(w http.ResponseWriter, err error, onSuccess func()) {
	switch {
	case err == nil:
		onSuccess()
	case errors.Is(err, errRouteBadRequest):
		writeBadRequest(w)
	case errors.Is(err, errRouteUnauthorized):
		writeUnauthorized(w)
	case errors.Is(err, errRouteForbidden):
		writeEmailNotVerified(w)
	case errors.Is(err, errRouteEmailTaken):
		writeEmailAlreadyRegistered(w)
	case errors.Is(err, errRouteAltchaRequired), errors.Is(err, errRouteAltchaInvalid),
		errors.Is(err, errRouteAltchaExpired), errors.Is(err, errRouteKeyProofRequired),
		errors.Is(err, errRouteKeyProofInvalid):
		// 400 with the sentinel's own text, so the client can branch on it. The three strings
		// are a contract with packages/client/src/relay/accounts.ts.
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
	case errors.Is(err, errRouteDeviceKeyUsed):
		writeDeviceKeyInUse(w)
	case errors.Is(err, errRouteInvalidToken):
		writeInvalidOrExpiredToken(w)
	case errors.Is(err, errRouteInvalidRequest):
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request"})
	case errors.Is(err, errRouteSuspended):
		writeAccountSuspended(w)
	default:
		// A driver error, a failed commit, a missing generation row, an entropy failure. Fixed
		// string with no detail: a driver error quotes the statement and sometimes the
		// connection string.
		writeInternalError(w)
	}
}

// --- credentials --------------------------------------------------------------------------------

// newBearerToken mints a refresh token: 32 bytes of `crypto/rand`, base64url.
//
// `randomBytes(32).toString("base64url")` in the relay, matched exactly -- both the length and
// the encoding, because a token minted by one service is presented to whichever service is
// serving `/auth/refresh` when the client next rotates, and the hash it is looked up by is
// computed over the *string*.
func newBearerToken() (string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", fmt.Errorf("server: cannot read a refresh token: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

// hashBearerToken is the relay's `createHash("sha256").update(rawToken).digest("base64url")`.
//
// This is the lookup key for `RefreshToken.tokenHash`, so it is not a formatting choice: a
// different encoding here means every token issued before the cutover stops resolving after it,
// and every token issued after it stops resolving on a rollback. Unpadded base64url, because
// Node's `base64url` digest encoding is unpadded.
func hashBearerToken(rawToken string) string {
	digest := sha256.Sum256([]byte(rawToken))
	return base64.RawURLEncoding.EncodeToString(digest[:])
}

// errRouteSuspended refuses a mint for a suspended account (#747).
var errRouteSuspended = errors.New("account suspended")

// writeAccountSuspended is the answer to a suspended account asking for a token: 403, so a client
// shows it rather than retrying, and a fixed string that says nothing about why -- the reason is
// the operator's note, not the account holder's.
func writeAccountSuspended(w http.ResponseWriter) {
	writeJSON(w, http.StatusForbidden, map[string]string{"error": errRouteSuspended.Error()})
}

// errRouteDeviceRevoked refuses a token to a revoked device's own key (#203 §F).
var errRouteDeviceRevoked = errors.New("device revoked")

// writeDeviceRevoked is the answer to a revoked device proving it holds its key: 403, so a client
// stops retrying and can say "this device was signed out" rather than "sign-in failed". See the
// `verify` case that writes it for why only the key holder can ever be told this.
func writeDeviceRevoked(w http.ResponseWriter) {
	writeJSON(w, http.StatusForbidden, map[string]string{"error": errRouteDeviceRevoked.Error()})
}
