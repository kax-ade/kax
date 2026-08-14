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
	// AccessTokenTTL bounds how long a compromised bearer token is useful. §4.1 records
	// proof-of-possession as out of scope, which makes this the only limit there is.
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
		},
	)
}

// header is a JWS protected header. `Kid` is `omitempty` only so the contract fixture can
// build the no-`kid` rejection case; every token this service issues carries one.
type header struct {
	Alg string `json:"alg"`
	Typ string `json:"typ,omitempty"`
	Kid string `json:"kid,omitempty"`
}

// Claims is the access-token claim set of spec 2b: identity and lifetime only.
//
// Deliberately *not* §4.2's resolved authorization claims (`mach`/`ws`/`asnap`). Those need
// the org model and machine identity that only move in spec 3, so 2b signs `sub`/`kind`
// (+optional `aze`) and nothing else - a token that says who you are and nothing about what
// you may do. §10 sequences it that way on purpose.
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
