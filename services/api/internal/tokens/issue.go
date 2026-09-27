package tokens

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// Kind is the principal kind carried in the `kind` claim.
//
// A closed type rather than a string, because the relay's verifier accepts exactly "user"
// and "machine" and rejects everything else including "User" - so a typo on this side is a
// token nobody can use, minted successfully. The audience selection below also switches on
// it, and a third kind appearing without a matching audience decision should not compile.
type Kind string

const (
	KindUser    Kind = "user"
	KindMachine Kind = "machine"
)

// Principal is who a token is minted for. Mirrors the relay's `Principal` in auth.ts.
type Principal struct {
	Kind Kind
	// ID becomes `sub`. An account id for a user, a machine id for a machine; the two
	// spaces overlap, which is why Kind travels with it everywhere (see the relay's
	// EpochFloor comment).
	ID string
	// Aze is the authorization epoch (§4.3). Nil omits the claim entirely, which is what
	// every token means today: the durable floor and the epoch outbox arrive with a later
	// spec, and a relay with no floor accepts a token with no epoch.
	//
	// Bounded by MaxAze on the way out - see there.
	Aze *int64
	// KeyThumbprint is the RFC 7638 thumbprint of the machine's enrolment key, and it becomes
	// the `cnf.jkt` claim (§4.1's proof-of-possession, issue #153). Compute it with
	// KeyThumbprint from the key the principal authenticated with.
	//
	// **Required for KindMachine and refused for KindUser**, which is the one asymmetry in this
	// struct and is deliberate:
	//
	//   - Required for a machine, because a machine token without it is the bearer credential
	//     this claim exists to abolish: replayable from any host for the whole TTL. The relay
	//     refuses one, so minting one would produce a token that authenticates nowhere.
	//   - Refused for a user, because nothing challenges a user connection for a signature. A
	//     `cnf` nobody verifies is worse than no `cnf`: it is a claim that *reads* as a binding
	//     to anyone auditing the token, while the credential behind it stays pure bearer. The
	//     day a device is challenged at connect, this is where that decision gets made -- not
	//     silently, by a claim that was already being minted.
	KeyThumbprint string
	// DeviceID is the device a user token was minted for, and it becomes the `did` claim (#869).
	// Set when the mint authenticated a device -- a device-key `/auth/verify`, the device flow's
	// poll, or a refresh token bound to a device -- and empty for a password login, which has no
	// device to name.
	//
	// It is what makes revoking a device reach the tokens already minted for it: revocation bumps
	// the device's authorization epoch, and the verifier refuses a token whose `dze` is below that
	// floor, so a revoked device's access token stops working at the next request instead of at
	// its expiry. **Refused for KindMachine**: a machine is its own principal, and a `did` on its
	// token would name a revocation nothing checks.
	DeviceID string
	// DeviceAze is the device's authorization epoch at mint, and it becomes `dze`. Required
	// exactly when DeviceID is set. An epoch rather than a "revoked" bit because a device's epoch
	// is also bumped by a suspension, which can be lifted: a token minted after the unsuspend
	// carries the new epoch and verifies, one minted before it does not.
	DeviceAze *int64
}

// MaxAze is the largest authorization epoch that can be minted: 2^53-1.
//
// Not an arbitrary limit and not a Go limit. The verifier is JavaScript, and it reads the
// claim through `Number.isSafeInteger(payload.aze)`, treating anything outside that range as
// *absent* - which for a principal with a floor means rejection, and for one without means a
// token whose epoch silently vanished. Go's int64 goes four orders of magnitude further, so
// without this bound the issuer could mint a token that is well-formed, correctly signed, and
// unusable, with the failure surfacing in the other language as a bare `null`.
//
// This is the one place in the service where a JavaScript implementation detail is a real
// constraint on a Go API, so it is stated rather than left to a caller to know.
const MaxAze int64 = 1<<53 - 1

// IssuerConfig is the signing policy: who we say we are, and which audience each kind gets.
type IssuerConfig struct {
	Issuer string
	// UserAudience and MachineAudience must differ. §4.1: a machine credential carries a
	// separate audience so `cadre-api`'s own product routes reject an uplink token by
	// default instead of each route remembering to. The relay pins the same pair, and its
	// config refuses them equal - so this refuses it too rather than assuming the operator
	// configured both services from one file.
	UserAudience    string
	MachineAudience string
	// AccessTokenTTL bounds how long a compromised token is useful.
	//
	// It used to say "which makes this the only limit there is", and that stopped being true
	// with issue #153: a `kind:"machine"` token now carries `cnf.jkt` and the relay makes the
	// connecting peer sign a fresh nonce with the key it names, so a stolen machine token is
	// not usable from a host that does not also hold the machine's private key -- at any TTL.
	//
	// The TTL is still the only limit on a stolen **user** token, and it is still the only limit
	// on what a stolen machine token can do against a REST route: `cnf` binds the credential, and
	// the socket handshake is the one place possession is currently proven (internal/relay/pop.go
	// says why a per-request proof is a separate piece of work).
	AccessTokenTTL time.Duration
}

// Issuer mints access tokens. Not an HTTP route yet: there is nothing to authenticate a
// caller with until accounts and the challenge/verify flow land, and a mint endpoint with
// no authentication in front of it is a token oracle.
type Issuer struct {
	signer *Signer
	config IssuerConfig
	// now is a seam for tests; production leaves it nil and reads the wall clock.
	now func() time.Time
}

func NewIssuer(signer *Signer, config IssuerConfig) (*Issuer, error) {
	switch {
	case signer == nil:
		return nil, errors.New("issuer needs a signer")
	case len(signer.private) != ed25519.PrivateKeySize:
		// `new(Signer)` is not nil but holds no key, and `ed25519.Sign` *panics* on a
		// wrong-length key rather than returning an error. Without this, the panic would
		// happen inside a request handler at some later slice; here it is a startup error.
		return nil, errors.New("issuer needs a signer built by NewSignerFromSeed")
	case config.Issuer == "":
		return nil, errors.New("issuer needs a non-empty iss")
	case config.UserAudience == "" || config.MachineAudience == "":
		return nil, errors.New("issuer needs both audiences")
	case config.UserAudience == config.MachineAudience:
		return nil, errors.New("user and machine audiences must differ")
	case config.AccessTokenTTL <= 0:
		return nil, errors.New("access token ttl must be positive")
	}
	return &Issuer{signer: signer, config: config}, nil
}

// audienceFor is the kind→audience mapping of §4.1, in one place. The relay states the same
// rule from the verifying side ("this kind's audience is present and the other kind's is
// not"), and a token carrying both is rejected there - so this returns exactly one string.
func (i *Issuer) audienceFor(kind Kind) (string, error) {
	switch kind {
	case KindUser:
		return i.config.UserAudience, nil
	case KindMachine:
		return i.config.MachineAudience, nil
	default:
		return "", fmt.Errorf("unknown principal kind %q", string(kind))
	}
}

// IssueAccessToken mints a signed EdDSA access token for a principal.
func (i *Issuer) IssueAccessToken(principal Principal) (string, error) {
	if principal.ID == "" {
		// `sub` is the identity; the relay drops a token whose `sub` is not a string, so an
		// empty one is a token that verifies as nobody.
		return "", errors.New("principal id is required")
	}
	if principal.Aze != nil && (*principal.Aze < 0 || *principal.Aze > MaxAze) {
		// Negative as well as too-large: an epoch is a generation counter that only ever
		// increases from zero, and a negative one would compare below every floor - i.e. a
		// token that is revoked the moment any floor exists.
		return "", fmt.Errorf("aze %d is outside the usable epoch range [0, %d]", *principal.Aze, MaxAze)
	}
	audience, err := i.audienceFor(principal.Kind)
	if err != nil {
		return "", err
	}
	confirmation, err := confirmationFor(principal)
	if err != nil {
		return "", err
	}
	if principal.DeviceID != "" && principal.Kind != KindUser {
		return "", errors.New("only a user principal names a device")
	}
	if (principal.DeviceID == "") != (principal.DeviceAze == nil) {
		// A `did` without its epoch is a binding no revocation can be compared against, and an
		// epoch without a device is a claim about nothing.
		return "", errors.New("a device binding needs both the device id and its epoch")
	}
	if principal.DeviceAze != nil && (*principal.DeviceAze < 0 || *principal.DeviceAze > MaxAze) {
		return "", fmt.Errorf("dze %d is outside the usable epoch range [0, %d]", *principal.DeviceAze, MaxAze)
	}
	now := time.Now
	if i.now != nil {
		now = i.now
	}
	issuedAt := now().UTC()
	return i.signer.signRaw(
		header{Alg: "EdDSA", Typ: "JWT", Kid: i.signer.kid},
		Claims{
			Iss:  i.config.Issuer,
			Sub:  principal.ID,
			Aud:  audience,
			Kind: string(principal.Kind),
			Iat:  issuedAt.Unix(),
			Exp:  issuedAt.Add(i.config.AccessTokenTTL).Unix(),
			Aze:  principal.Aze,
			Cnf:  confirmation,
			Did:  principal.DeviceID,
			Dze:  principal.DeviceAze,
		},
	)
}

// confirmationFor is the kind→`cnf` rule of Principal.KeyThumbprint, in one place.
//
// Stated as its own function for the same reason audienceFor is: the rule is a *pair* -- present
// for one kind, absent for the other -- and a pair enforced at two call sites is a pair that ends
// up enforced at one.
func confirmationFor(principal Principal) (*Confirmation, error) {
	switch principal.Kind {
	case KindMachine:
		if principal.KeyThumbprint == "" {
			// Refusing to mint is the fail-closed direction. The alternative -- mint without the
			// claim and let the relay refuse it -- turns a caller's omission into a machine that
			// authenticates against `cadre-api`'s REST surface and then cannot open a socket,
			// which is a far harder failure to read than an error at the mint.
			return nil, errors.New("a machine principal needs the thumbprint of its enrolment key")
		}
		return &Confirmation{JKT: principal.KeyThumbprint}, nil
	case KindUser:
		if principal.KeyThumbprint != "" {
			return nil, errors.New("a user principal takes no cnf: nothing verifies one")
		}
		return nil, nil
	default:
		return nil, fmt.Errorf("unknown principal kind %q", string(principal.Kind))
	}
}

// header is a JWS protected header. `Kid` is `omitempty` only so the contract fixture can
// build the no-`kid` rejection case; every token this service issues carries one.
type header struct {
	Alg string `json:"alg"`
	Typ string `json:"typ,omitempty"`
	Kid string `json:"kid,omitempty"`
}

// Claims is the access-token claim set: who the holder is, how long for, which lifecycle
// epoch, on a machine token which key it is bound to, and on a device's user token which device
// and that device's epoch (#869). `did`/`dze` are the device-level twin of `sub`/`aze` -- they say
// which credential the token came from so its revocation can reach it, never what it may do.
//
// It carries *no* authorization claims, and none are coming. §4.2's resolved `mach`/`ws`
// claims and their 4 KiB budget were withdrawn on 2026-08-18 (#154). Authorization is a
// lookup: today relay.EffectiveRole against Postgres, and by design an authorization snapshot
// in Redis - §4.2's `>4 KiB` fallback promoted to the only path. Either way it is read at the
// point of use, never signed in here. Do not add a role field on the strength of an older
// reading of §4.2; that section is marked withdrawn.
//
// `Cnf` below is not a counter-example, and the distinction is the whole point: it says which
// key may *use* this token, not what its holder may *do* with it. Binding a credential to a
// key and granting authority through a claim are different mechanisms with different failure
// modes - a stale `cnf` cannot over-grant, a stale role can - which is why #153 landed the one
// while #154 withdrew the other.
//
// What that leaves is a token that says who you are and nothing about what you may do. Today,
// with authorization a direct read, a role change lands at the very next request instead of
// waiting out this token's TTL. Do not read that as a property of the design: once the
// snapshot store lands, the old role authorizes until the snapshot is invalidated, which is a
// window this package neither creates nor bounds. And neither version is immediate - a socket
// that has already joined its rooms is never revalidated, so eviction is a separate mechanism
// and an unbuilt one. `Aze` is what that mechanism will use - it stays, rescoped from
// invalidating stale claims to lifecycle revocation: ownership transfer, machine deletion,
// suspension, credential rotation (§4.3).
//
// `Aud` is `any` because a JWT audience may be a string or an array. Every token issued
// here uses the string form; the array form exists so the fixture can build the
// both-audiences-at-once rejection case.
type Claims struct {
	Iss  string `json:"iss"`
	Sub  string `json:"sub"`
	Aud  any    `json:"aud"`
	Kind string `json:"kind"`
	Iat  int64  `json:"iat"`
	Exp  int64  `json:"exp"`
	Aze  *int64 `json:"aze,omitempty"`
	// Cnf is RFC 7800's confirmation claim: present on every machine token and on no user
	// token. A pointer so that "absent" is a shape on the wire rather than `"cnf":{"jkt":""}`,
	// which a verifier would have to special-case.
	Cnf *Confirmation `json:"cnf,omitempty"`
	// Did is the device a user token was minted for (#869); see Principal.DeviceID. Absent on a
	// password-login token and on every machine token.
	Did string `json:"did,omitempty"`
	// Dze is that device's authorization epoch at mint; present exactly when Did is.
	Dze *int64 `json:"dze,omitempty"`
}

// signRaw is the whole JWS: two base64url JSON segments, an Ed25519 signature over them.
//
// Unexported, and that is a security boundary rather than tidiness. Every field of `header`
// and `Claims` is settable, so an exported version would be a way to mint a token with any
// `iss`, any `aud`, any `alg` label - i.e. exactly the tokens the relay must reject. The
// only caller in production is IssueAccessToken, which fills them from validated config;
// the contract fixture reaches it from inside this package precisely because building
// invalid tokens is a test's job.
func (s *Signer) signRaw(h header, claims Claims) (string, error) {
	encodedHeader, err := json.Marshal(h)
	if err != nil {
		return "", fmt.Errorf("marshal header: %w", err)
	}
	encodedClaims, err := json.Marshal(claims)
	if err != nil {
		return "", fmt.Errorf("marshal claims: %w", err)
	}
	signingInput := b64(encodedHeader) + "." + b64(encodedClaims)
	signature := ed25519.Sign(s.private, []byte(signingInput))
	return signingInput + "." + b64(signature), nil
}
