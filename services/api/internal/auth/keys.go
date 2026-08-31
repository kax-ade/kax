package auth

import (
	"crypto/ed25519"
	"encoding/base64"
	"fmt"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/tokens"
)

// KeySource is what a Verifier reads on the request path: a `kid` in, a public key out.
//
// **Sealed** -- its one method is unexported, so the only implementations that can exist are the
// two in this package: KeySet, which resolves in process, and RemoteKeySet, which fetches from
// cadre-api and refreshes. That is not gatekeeping for its own sake; it is the same rule
// `lookup` itself follows. An exported method handing out a public key would let a caller verify
// a signature without any of the claim rules in verify.go, which is the shape of every "we
// checked the signature" vulnerability. Widening this interface widens that hole.
type KeySource interface {
	lookup(kid string) (ed25519.PublicKey, bool)
}

// KeySet is the verification key material, indexed by `kid`.
//
// Built from the JWKS this service publishes, which is the point: what `cadre-api` serves at
// /.well-known/jwks.json and what `cadre-api` verifies against are the same document, so they
// cannot drift. The relay resolves the same set over HTTP; this one resolves it in process.
//
// A map from a validated document, not a resolver over the network: there is no fetch, no
// cache, no cooldown, and therefore none of the failure modes the relay's `createJwksResolver`
// has to bound. A key set this service could not build is a startup error, not a request-time
// one.
type KeySet struct {
	keys map[string]ed25519.PublicKey
}

// NewKeySet validates a JWKS and indexes it.
//
// Every refusal here is a refusal to start. That is deliberate: a key set with one unusable
// entry would otherwise produce a verifier that rejects some tokens for a reason no log line
// explains, and rotation is exactly when a second entry appears.
func NewKeySet(jwks tokens.JWKS) (*KeySet, error) {
	if len(jwks.Keys) == 0 {
		// A verifier over an empty set rejects everything, and says so only at request time.
		return nil, fmt.Errorf("auth: the key set is empty, so no token could ever verify")
	}
	keys := make(map[string]ed25519.PublicKey, len(jwks.Keys))
	for index, jwk := range jwks.Keys {
		// `kty`/`crv` are checked rather than trusted: this service publishes OKP/Ed25519 and
		// nothing else, and a key of another type in the set is a document from somewhere
		// unexpected.
		if jwk.Kty != "OKP" || jwk.Crv != "Ed25519" {
			return nil, fmt.Errorf("auth: key %d is %q/%q, want OKP/Ed25519", index, jwk.Kty, jwk.Crv)
		}
		if jwk.Kid == "" {
			// Without a `kid` the key cannot be selected by the rule below, so it would be
			// dead weight that silently narrows the set.
			return nil, fmt.Errorf("auth: key %d carries no kid, so no token could name it", index)
		}
		raw, err := base64.RawURLEncoding.DecodeString(jwk.X)
		if err != nil {
			return nil, fmt.Errorf("auth: key %q has an unreadable x parameter: %w", jwk.Kid, err)
		}
		if len(raw) != ed25519.PublicKeySize {
			// ed25519.Verify panics on a wrong-length key rather than returning false, so this
			// check is what keeps a malformed document from crashing a request handler.
			return nil, fmt.Errorf("auth: key %q is %d bytes, want %d",
				jwk.Kid, len(raw), ed25519.PublicKeySize)
		}
		if _, duplicate := keys[jwk.Kid]; duplicate {
			// Silently shadowing would make one of two rotation generations unverifiable, with
			// the symptom appearing only for tokens signed by the shadowed key.
			return nil, fmt.Errorf("auth: kid %q appears twice in the key set", jwk.Kid)
		}
		keys[jwk.Kid] = ed25519.PublicKey(raw)
	}
	return &KeySet{keys: keys}, nil
}

// lookup resolves a `kid`. Unexported: a caller holding a public key could verify a signature
// without any of the claim rules, which is the shape of every "we checked the signature"
// vulnerability.
func (k *KeySet) lookup(kid string) (ed25519.PublicKey, bool) {
	key, ok := k.keys[kid]
	return key, ok
}
