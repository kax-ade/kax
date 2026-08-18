package tokens

import (
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"fmt"
)

// Confirmation is RFC 7800's `cnf` claim, carrying the one member this service uses.
//
// # What it binds, and why that is the machine's *enrolment* key
//
// A `kind:"machine"` token used to be a pure bearer credential: whoever held the string was the
// machine for as long as `AccessTokenTTL` said so, from any host. `cnf` makes the token useless
// without the private key it names, and the key it names is the one that already establishes
// machine identity -- `public."Machine"."publicKey"`, the key `POST /auth/challenge` +
// `POST /auth/verify` made the caller sign a nonce with in order to be issued this token in the
// first place (see identity.MachineIDByPublicKey and internal/challenge).
//
// Binding to *that* key rather than to a new one is the whole point. A second key would need
// enrolling, storing, rotating and revoking, and every one of those is a place for the two keys
// to disagree about which machine this is. Here there is one key: the daemon proves possession of
// it to get the token, and proves possession of it again to use the token on a socket.
//
// # `jkt`, not `jwk`
//
// RFC 7800 allows the confirmation to carry the key itself (`jwk`) or a thumbprint of it (`jkt`,
// as RFC 9449 uses for DPoP). The thumbprint is chosen because the token is a URL-safe string a
// daemon carries around: embedding a 44-character key where a 43-character hash serves is pure
// size, and a thumbprint cannot be mistaken by a reader for something that could be *used* to
// verify anything on its own.
type Confirmation struct {
	// JKT is the RFC 7638 thumbprint of the machine's public key, computed by KeyThumbprint --
	// the same computation that names this service's own signing key in `kid`, applied to a
	// different key.
	JKT string `json:"jkt"`
}

// MachineKeyEncoding is the alphabet `public."Machine"."publicKey"` is written in.
//
// Standard base64 **with** padding, because that column is written by `@cadre/crypto`'s
// `b64encode`, which is `btoa`. internal/challenge decodes the same column with the same encoding
// and says so for the same reason: a key that round-trips through a different alphabet is a
// different string, and a thumbprint over the decoded bytes must start from the one spelling the
// rest of the system stores.
var MachineKeyEncoding = base64.StdEncoding

// ErrNotAPublicKey reports a string that is not a base64 Ed25519 public key.
//
// One error for "undecodable" and "wrong length" on purpose: both mean the caller did not hand
// over a machine key, and `ed25519.Verify` *panics* on a key of the wrong size, so the length
// check is load-bearing rather than tidy.
var ErrNotAPublicKey = errors.New("tokens: that is not a base64 ed25519 public key")

// DecodeMachineKey decodes an enrolled machine's public key.
func DecodeMachineKey(publicKey string) (ed25519.PublicKey, error) {
	raw, err := MachineKeyEncoding.DecodeString(publicKey)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrNotAPublicKey, err)
	}
	if len(raw) != ed25519.PublicKeySize {
		return nil, fmt.Errorf("%w: %d bytes, want %d", ErrNotAPublicKey, len(raw), ed25519.PublicKeySize)
	}
	return ed25519.PublicKey(raw), nil
}

// KeyThumbprint is the RFC 7638 JWK thumbprint of an enrolled machine's public key.
//
// The input is the key **as stored** -- base64 with padding, MachineKeyEncoding -- and the output
// is base64url without padding, which is what a JWT claim carries. In between it is exactly the
// computation that produces this service's own `kid`: build the OKP JWK with its required members
// only, marshal it in RFC 7638's lexicographic order, SHA-256, base64url. Reusing `thumbprint`
// rather than hashing the raw key is what keeps one definition of "the name of an Ed25519 key" in
// this service; a bespoke `sha256(raw)` would be a second one, indistinguishable in a log and
// incompatible with every JOSE tool.
func KeyThumbprint(publicKey string) (string, error) {
	raw, err := DecodeMachineKey(publicKey)
	if err != nil {
		return "", err
	}
	return thumbprint(JWK{Crv: "Ed25519", Kty: "OKP", X: b64(raw)})
}
