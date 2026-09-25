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
// max-token-lifetime before retiring the old one (§4.1). Only one key exists in this slice;
// the shape is the one that does not need changing when a second arrives.
type JWKS struct {
	Keys []JWK `json:"keys"`
}

// Signer owns the private key and is the only thing in the service that can mint a token.
type Signer struct {
	private ed25519.PrivateKey
	kid     string
	jwk     JWK
}

// NewSignerFromSeed builds a Signer from a 32-byte Ed25519 seed.
//
// Seed rather than the 64-byte expanded private key: the seed is what a deployment can
// store and re-derive from, and the expanded form contains a copy of the public key that
// could disagree with the scalar half. Deriving means the published JWKS is always the
// public half of the key that signs.
func NewSignerFromSeed(seed []byte) (*Signer, error) {
	if len(seed) != SeedSize {
		return nil, fmt.Errorf("ed25519 seed must be %d bytes, got %d", SeedSize, len(seed))
	}
	private := ed25519.NewKeyFromSeed(seed)
	public, ok := private.Public().(ed25519.PublicKey)
	if !ok {
		// Unreachable: NewKeyFromSeed always yields an ed25519 key. Stated rather than
		// asserted with a bare type conversion, because the panic version of this line
		// would be a crash in a request handler.
		return nil, errors.New("derived key is not ed25519")
	}
	jwk := JWK{
		Crv: "Ed25519",
		Kty: "OKP",
		X:   b64(public),
	}
	kid, err := thumbprint(jwk)
	if err != nil {
		return nil, err
	}
	jwk.Kid = kid
	// `alg` and `use` are advisory - the relay pins both itself and must not take a
	// verifier hint from the document it fetched - but a key set that labels its keys is
	// what every other JWKS consumer expects, and jose's local key set can filter on them.
	jwk.Alg = "EdDSA"
	jwk.Use = "sig"
	return &Signer{private: private, kid: kid, jwk: jwk}, nil
}

// Kid is the key id stamped into every token header this Signer produces.
func (s *Signer) Kid() string { return s.kid }

// JWKS is the public document to serve. Copied per call: the caller marshals it into a
// response, and a handler holding a slice into the Signer's own state is one aliasing bug
// away from a mutated key set.
func (s *Signer) JWKS() JWKS {
	return JWKS{Keys: []JWK{s.jwk}}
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
