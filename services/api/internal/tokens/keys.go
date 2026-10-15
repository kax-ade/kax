// Package tokens holds `cadre-api`'s Ed25519 signing key, the JWKS it publishes, and the
// access tokens it mints (go-services-migration architecture §4.1).
//
// # Why no JOSE library
//
// A compact JWS is `base64url(header) + "." + base64url(payload) + "." + base64url(sig)`,
// and this service signs exactly one algorithm with exactly one key type. That is ~20
// lines over `crypto/ed25519` and `encoding/json`. A JOSE library earns its place when a
// service *verifies* untrusted tokens - that is where the algorithm table, the `crit`
// handling and the `alg: none` traps live, and where hand-rolling is how CVEs happen.
//
// **This paragraph used to end "the verifier here is the relay, and it already uses jose",
// and that is no longer true.** Spec 4 gave `cadre-api` its own verifier in internal/auth,
// because a service that serves an authenticated route has to identify its caller. The
// asymmetry it described is therefore gone, and the argument had to be answered rather than
// left standing: see internal/auth's package doc for why a hand-rolled verifier is defensible
// *here specifically* - one pinned algorithm with no dispatch table, `crit` refused outright,
// and a corpus of rejection cases asserted against a committed fixture. The conclusion would
// flip the moment this service had to verify a token from an issuer it does not control.
//
// The signing surface is kept honest by the contract fixture: every token in
// testdata/relay-contract.json is produced by this code, and internal/auth holds each one
// against a header, claim set and signature written out and derived there without this
// package (contract_claims_test.go, #159), so a malformed header, a mis-encoded signature or a
// drifted claim is a red test rather than a subtle interop failure in production. Until #112
// that job was done by `jose` in the TypeScript relay's test suite, which no longer exists.
package tokens

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
)

// SeedSize is the length of an Ed25519 private key seed, which is the form the signing key
// is configured in. `ed25519.SeedSize` is 32; named here so config error messages can quote
// it without importing crypto.
const SeedSize = ed25519.SeedSize

// JWK is the one key shape this service publishes: an OKP/Ed25519 *public* key (RFC 8037).
//
// Field order is the RFC 7638 required-member order for OKP - crv, kty, x - so that
// marshalling this struct and hashing the result is the thumbprint computation, with no
// second serialisation to drift from the first. The optional members follow, and `D`
// (the private scalar) has no field at all: a struct that cannot represent a private key
// cannot accidentally serve one.
type JWK struct {
	Crv string `json:"crv"`
	Kty string `json:"kty"`
	X   string `json:"x"`
	Alg string `json:"alg,omitempty"`
	Kid string `json:"kid,omitempty"`
	Use string `json:"use,omitempty"`
}

// JWKS is the document served at /.well-known/jwks.json.
//
// A set, not a single key, because rotation publishes both generations for at least one
// max-token-lifetime plus clock skew before retiring the old one (§4.1). The active key is
// always first; any retiring keys follow in the order they were configured.
type JWKS struct {
	Keys []JWK `json:"keys"`
}

// Signer owns the private key and is the only thing in the service that can mint a token.
//
// It holds one **active** key, which signs everything and whose `kid` every token carries,
// and zero or more **retiring** keys, which are published and nothing else. A retiring key is
// the previous generation during a rotation: tokens it signed before the switch are still
// inside their lifetime, and a verifier that fetched the new document must keep accepting
// them until they expire (§4.1, "both keys published for max token lifetime + clock skew").
//
// Only the public half of a retiring key is kept. Nothing here can sign with one, so "which
// key signed this token" has exactly one answer however many keys are published - which rules
// out a rotation that never finishes because the old key kept minting.
type Signer struct {
	private ed25519.PrivateKey
	kid     string
	jwk     JWK
	// retiring holds the public halves of the keys being rotated out, in configured order.
	retiring []JWK
}

// NewSignerFromSeed builds a Signer from a 32-byte Ed25519 seed, with no retiring keys.
//
// Seed rather than the 64-byte expanded private key: the seed is what a deployment can
// store and re-derive from, and the expanded form contains a copy of the public key that
// could disagree with the scalar half. Deriving means the published JWKS is always the
// public half of the key that signs.
func NewSignerFromSeed(seed []byte) (*Signer, error) {
	return NewRotatingSigner(seed, nil)
}

// NewRotatingSigner builds a Signer whose active key is derived from activeSeed and which
// additionally publishes the public half of each retiring seed.
//
// Retiring keys are configured as seeds rather than public keys because the seed is what the
// operator already holds - it was the active key until this rotation - and deriving the public
// half here means the published key cannot disagree with the one that signed the outstanding
// tokens. The private half is discarded at once.
//
// A retiring key equal to the active key, or to another retiring key, is refused: it would
// publish one `kid` twice, which the verifier's key set refuses (internal/auth NewKeySet), and
// a rotation whose "old" key is the new one has not rotated anything.
func NewRotatingSigner(activeSeed []byte, retiringSeeds [][]byte) (*Signer, error) {
	private, active, err := keyFromSeed(activeSeed)
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	retiring := make([]JWK, 0, len(retiringSeeds))
	for index, seed := range retiringSeeds {
		_, public, err := keyFromSeed(seed)
		if err != nil {
			return nil, fmt.Errorf("retiring key %d: %w", index+1, err)
		}
		switch {
		case public.Kid == active.Kid:
			return nil, fmt.Errorf("retiring key %d is the active key (kid %q): a rotation needs a new active key", index+1, public.Kid)
		case seen[public.Kid]:
			return nil, fmt.Errorf("retiring key %d (kid %q) is listed twice", index+1, public.Kid)
		}
		seen[public.Kid] = true
		retiring = append(retiring, public)
	}
	return &Signer{private: private, kid: active.Kid, jwk: active, retiring: retiring}, nil
}

// keyFromSeed derives an Ed25519 key and its labelled public JWK from a 32-byte seed.
func keyFromSeed(seed []byte) (ed25519.PrivateKey, JWK, error) {
	if len(seed) != SeedSize {
		return nil, JWK{}, fmt.Errorf("ed25519 seed must be %d bytes, got %d", SeedSize, len(seed))
	}
	private := ed25519.NewKeyFromSeed(seed)
	public, ok := private.Public().(ed25519.PublicKey)
	if !ok {
		// Unreachable: NewKeyFromSeed always yields an ed25519 key. Stated rather than
		// asserted with a bare type conversion, because the panic version of this line
		// would be a crash in a request handler.
		return nil, JWK{}, errors.New("derived key is not ed25519")
	}
	jwk := JWK{
		Crv: "Ed25519",
		Kty: "OKP",
		X:   b64(public),
	}
	kid, err := thumbprint(jwk)
	if err != nil {
		return nil, JWK{}, err
	}
	jwk.Kid = kid
	// `alg` and `use` are advisory - the relay pins both itself and must not take a
	// verifier hint from the document it fetched - but a key set that labels its keys is
	// what every other JWKS consumer expects, and jose's local key set can filter on them.
	jwk.Alg = "EdDSA"
	jwk.Use = "sig"
	return private, jwk, nil
}

// Kid is the key id stamped into every token header this Signer produces: the active key's.
// A retiring key's `kid` is never stamped on anything.
func (s *Signer) Kid() string { return s.kid }

// RetiringKids lists the `kid`s published beside the active one, in configured order. For the
// startup line: an operator mid-rotation needs to see that the old key is still published, and
// one who has finished needs to see that it is not.
func (s *Signer) RetiringKids() []string {
	kids := make([]string, 0, len(s.retiring))
	for _, jwk := range s.retiring {
		kids = append(kids, jwk.Kid)
	}
	return kids
}

// JWKS is the public document to serve: the active key first, then every retiring key.
// Copied per call: the caller marshals it into a response, and a handler holding a slice into
// the Signer's own state is one aliasing bug away from a mutated key set.
func (s *Signer) JWKS() JWKS {
	keys := make([]JWK, 0, 1+len(s.retiring))
	keys = append(keys, s.jwk)
	keys = append(keys, s.retiring...)
	return JWKS{Keys: keys}
}

// thumbprint is the RFC 7638 JWK thumbprint, base64url-encoded, used as the `kid`.
//
// Derived from the key rather than assigned by configuration, which is the point: a
// hand-written `kid` can be copied to a new key or left behind on a rotation, and the
// failure - a token whose `kid` names a key that did not sign it - is a signature
// rejection with no explanation. A thumbprint cannot drift from the key it names, and two
// deployments handed the same key independently compute the same `kid`.
//
// Marshalling the JWK struct *is* the canonical form here: RFC 7638 requires the required
// members only, lexicographically ordered, with no whitespace - which for OKP is
// {"crv":..,"kty":..,"x":..} in that order. So this must be called before the optional
// members are set, and the struct's field order is load-bearing (there is a test).
func thumbprint(required JWK) (string, error) {
	if required.Alg != "" || required.Kid != "" || required.Use != "" {
		return "", errors.New("thumbprint input must carry only the required JWK members")
	}
	canonical, err := json.Marshal(required)
	if err != nil {
		return "", fmt.Errorf("canonicalize jwk: %w", err)
	}
	sum := sha256.Sum256(canonical)
	return b64(sum[:]), nil
}

// b64 is base64url without padding - the only encoding used anywhere in a JWS or JWK.
func b64(raw []byte) string {
	return base64.RawURLEncoding.EncodeToString(raw)
}
