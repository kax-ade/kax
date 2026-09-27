// Package auth verifies the bearer tokens `cadre-api` issued, and is the gate every
// authenticated route stands behind (go-services-migration architecture §4.1, §4.3).
//
// # Why this exists at all
//
// internal/tokens can *mint* a token and publish the key set the relay verifies against. It
// cannot check one. Until now that was fine: `cadre-api` served two public GETs and had no
// caller to identify. A service that serves a recovery route has to know who is asking, and
// there is exactly one honest way to find out -- verify the credential it minted itself.
//
// # The reference implementation was the TypeScript relay's `auth.ts`
//
// That relay (deleted in #112) verified `cadre-api`'s EdDSA tokens from spec 2a on, and its
// rules were hardened over four review rounds. This package reproduces them rather than reinventing
// them, because two services that disagree about what a token means is worse than either
// rule set being marginally wrong:
//
//   - `alg` is pinned to EdDSA and is never consulted to *choose* a verifier. There is one
//     verifier and it does Ed25519, so algorithm confusion has no code path to reach.
//   - `kid` is required, even though the key set holds one key today. An unlabelled token
//     pins no rotation generation, which is how a retired key keeps verifying.
//   - `iss` is pinned.
//   - `aud` is **kind-keyed**: a user token carries the user audience and *not* the machine
//     one, and a machine token the reverse. A token carrying both is rejected, because
//     membership alone would let one credential satisfy every audience check at once.
//   - `aze`, when a floor exists, is compared against it inclusively; once a floor exists a
//     token with *no* `aze` fails, or omitting the claim would be a way around revocation.
//   - `cnf` is **kind-keyed too**, and this one has no counterpart in the reference: RFC 7800's
//     confirmation claim is required on a machine token and refused on a user one (issue #153,
//     §4.1's proof-of-possession). See checkConfirmation, and internal/relay/pop.go for the
//     nonce challenge that turns the claim into a check.
//
// The one rule this package adds is the one §4.1 asks for by name: `kind: "machine"` is
// refused at the middleware, so a product route rejects an uplink credential **by default**
// rather than because its author remembered to ask. See middleware.go.
//
// # Three places this is deliberately stricter than the relay
//
// Stricter is safe in the direction that matters -- a token this refuses is a token the relay
// would also have to be persuaded to accept -- but the divergences are stated rather than
// discovered:
//
//  1. **`exp` is required.** jose enforces `exp` when present and does not require it, so a
//     token with no expiry verifies at the relay. Every token this service mints carries one
//     (tokens.IssueAccessToken), so a token without it is not one of ours. For a user token the
//     TTL remains the only bound on a stolen credential; for a machine token `cnf` plus the
//     relay's nonce challenge is now the stronger one (issue #153).
//  2. **`sub` must be non-empty.** The relay checks `typeof payload.sub === "string"`, which
//     admits `""` -- a token that verifies as nobody. tokens.IssueAccessToken refuses to mint
//     one; this refuses to accept one.
//  3. **Base64url segments must be canonical.** Go's decoder accepts a final character whose
//     slack bits are set, so one token would have several spellings. A credential should have
//     exactly one.
//
// # Hand-rolled, and what that costs
//
// internal/tokens argues -- correctly -- that hand-rolling a *verifier* is where JOSE CVEs
// come from: the algorithm table, `crit` handling, the `alg: none` trap. This package is
// hand-rolled anyway, so that argument has to be answered rather than ignored:
//
//   - There is no algorithm table. One constant is compared to one string, and the only
//     signature primitive linked into this package is `ed25519.Verify`. The classic attacks
//     (`alg: none`, HS256-over-a-public-key) need a verifier that *dispatches* on the header;
//     this one does not.
//   - `crit` is refused outright rather than interpreted, which is the conservative half of
//     RFC 7515 §4.1.11.
//   - The corpus in contract_test.go is the relay's corpus. The second implementation that
//     once asserted it went with the relay, so contract_claims_test.go now holds the committed
//     artifact against expectations derived without the issuer (#159): a rule this verifier
//     gets wrong, or a signer that drifts, still disagrees with something it cannot regenerate.
//
// That is a smaller surface than a general JOSE library would need to expose, and it is the
// whole of it. The trade would stop being sound the moment this service had to verify a token
// from an issuer it does not control; at that point, take the dependency.
package auth

import (
	"context"
	"errors"

	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// Principal is the verified caller. Mirrors the relay's `Principal` in auth.ts, including the
// detail that `Aze` is absent rather than zero when the token carries no epoch -- zero is a
// legitimate epoch, so a plain int64 could not tell "epoch 0" from "no claim".
type Principal struct {
	Kind tokens.Kind
	// ID is the token's `sub`: an account id for a user, a machine id for a machine. The two
	// spaces overlap, which is why Kind travels with it everywhere.
	ID  string
	Aze *int64
	// KeyThumbprint is the `cnf.jkt` the token was bound to: the RFC 7638 thumbprint of the
	// machine's enrolment key. Non-empty for every machine principal and empty for every user
	// one, because Verify refuses the two other combinations.
	//
	// It travels on the principal rather than being re-derived, because the only thing that can
	// check it is a *challenge* -- the relay's socket handshake makes the peer sign a fresh nonce
	// with the key this names (internal/relay/pop.go). A caller that has this string and does not
	// challenge has learned nothing; that is the honest state of every REST route today.
	KeyThumbprint string
	// DeviceID is the token's `did`: the device a user token was minted for (#869), or empty for a
	// password-login token and every machine token. Verify has already refused the token if its
	// `dze` is below the device's floor; the relay also seats the connection in the device's room
	// so a revocation that lands later drops it.
	DeviceID string
	// DeviceAze is the token's `dze`, non-nil exactly when DeviceID is set.
	DeviceAze *int64
}

// IsUser reports whether this principal may reach a product route. Written as a method so the
// question has one spelling; §4.1's rule is that a route never has to ask it, but a handler
// that wants to log the distinction should not re-derive it.
func (p Principal) IsUser() bool { return p.Kind == tokens.KindUser }

// ErrRejected is the class of "this credential is not valid". Every rejection wraps it, and
// the wrapped text names the rule for a log -- never for a response body, which says only
// `unauthorized`.
var ErrRejected = errors.New("auth: token rejected")

// ErrFloorUnavailable is the class of "the epoch floor could not be read".
//
// Kept apart from ErrRejected deliberately, and this is the one place this package does *not*
// copy the relay. `RelayAuth.checkToken` wraps its whole body in `try { ... } catch { return
// null }`, so a Redis or Postgres failure there is indistinguishable from a forged token: the
// fleet gets 401s and every operator goes looking for an auth bug. Verification still fails
// closed -- a floor that cannot be read cannot prove a token was not revoked -- but it fails
// as a 503, which is a true statement about what is wrong.
var ErrFloorUnavailable = errors.New("auth: the authorization epoch floor is unavailable")

// isRejection reports whether an error means "bad token" rather than "cannot answer". Used by
// the middleware to choose a status code, and by the tests to assert that a malformed token
// is never reported as an outage.
func isRejection(err error) bool {
	return errors.Is(err, ErrRejected) && !errors.Is(err, ErrFloorUnavailable)
}

// EpochFloor is §4.3's durable revocation floor: the lowest `aze` still accepted for a
// principal.
//
// An interface rather than a concrete store for the same reason the relay's is: the rejection
// rule belongs with the verifier and must be testable without whatever feeds it.
// LifecycleFloor in floor.go is the implementation over `api.authorization_epoch`.
//
// **Zero means "no floor".** A principal that has never been bumped has no row at all
// (migration 00002 keys the table by principal and CHECKs `epoch > 0`), and
// lifecycle.Store.CurrentEpoch returns 0 for it. So 0 is not a floor everything passes by
// coincidence -- it is the encoding of "nothing has been revoked for this principal", which is
// every principal today.
type EpochFloor interface {
	FloorFor(ctx context.Context, kind tokens.Kind, id string) (int64, error)
	// DeviceFloor is a device's epoch (#869), for a user token whose `did` names it. Bumped when
	// the device is revoked and when its account is suspended; zero means never.
	DeviceFloor(ctx context.Context, deviceID string) (int64, error)
}

// noEpochFloor is what a nil Floor means: nothing revoked, ever. The relay's NO_EPOCH_FLOOR,
// and the behaviour of both services before §4.3 existed.
type noEpochFloor struct{}

func (noEpochFloor) FloorFor(context.Context, tokens.Kind, string) (int64, error) {
	return 0, nil
}

func (noEpochFloor) DeviceFloor(context.Context, string) (int64, error) {
	return 0, nil
}
