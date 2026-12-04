package relay

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"

	"filippo.io/edwards25519"
	"golang.org/x/crypto/nacl/box"
)

// The relay as a grantee of machine keys in a trusted workspace (issue #980).
//
// `docs/superpowers/specs/2026-10-26-relay-held-keys-design.md`. A daemon seals every scope key to
// this key as well as to its readers, so the relay can re-seal a key to any caller its own
// authorization admits. Unset means the feature is off: no grantee is offered and nothing is
// re-sealed.

// RelayGranteeUserID is the reserved grantee id relay-held grants are stored under. Account ids are
// cuids and never contain `:`, so no account can hold it. Must match the Rust
// `cadre_forwarder::RELAY_GRANTEE_USER_ID`.
const RelayGranteeUserID = "cadre:relay"

// GrantKey is the relay's ed25519 grant identity, with its curve25519 halves precomputed.
type GrantKey struct {
	publicKey   string // ed25519, base64 -- what a daemon seals to
	deviceID    string
	curveSecret [32]byte
	curvePublic [32]byte
}

// ParseGrantKey reads a base64 32-byte seed or 64-byte tweetnacl secret key.
func ParseGrantKey(encoded string) (*GrantKey, error) {
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return nil, errors.New("the relay grant key is not base64")
	}
	var seed []byte
	switch len(raw) {
	case ed25519.SeedSize:
		seed = raw
	case ed25519.PrivateKeySize:
		seed = raw[:ed25519.SeedSize]
	default:
		return nil, fmt.Errorf("the relay grant key is %d bytes; want a 32-byte seed or a 64-byte secret key", len(raw))
	}
	private := ed25519.NewKeyFromSeed(seed)
	if len(raw) == ed25519.PrivateKeySize && !equalBytes(private[32:], raw[32:]) {
		return nil, errors.New("the relay grant key's public half does not match its seed")
	}
	public := private.Public().(ed25519.PublicKey)
	key := &GrantKey{publicKey: base64.StdEncoding.EncodeToString(public)}
	digest := sha512.Sum512(seed)
	copy(key.curveSecret[:], digest[:32])
	key.curveSecret[0] &= 248
	key.curveSecret[31] &= 127
	key.curveSecret[31] |= 64
	curve, ok := edToCurvePublic(public)
	if !ok {
		return nil, errors.New("the relay grant key does not convert to curve25519")
	}
	key.curvePublic = curve
	sum := sha256.Sum256(public)
	key.deviceID = "relay:" + hex.EncodeToString(sum[:8])
	return key, nil
}

// GenerateGrantKey makes a fresh key, for tests and for an operator's `openssl`-free setup.
func GenerateGrantKey() (*GrantKey, string, error) {
	seed := make([]byte, ed25519.SeedSize)
	if _, err := rand.Read(seed); err != nil {
		return nil, "", err
	}
	encoded := base64.StdEncoding.EncodeToString(seed)
	key, err := ParseGrantKey(encoded)
	return key, encoded, err
}

// PublicKey is the ed25519 public key (base64) a daemon seals to.
func (k *GrantKey) PublicKey() string { return k.publicKey }

// DeviceID is the grantee device id relay-held rows carry; a rotated key writes new rows.
func (k *GrantKey) DeviceID() string { return k.deviceID }

// open unboxes a grant the relay holds. `senderEd` is the machine's own key as the relay recorded it
// at enrolment -- **never** the row's senderPublicKey, which the uplink asserted.
func (k *GrantKey) open(grant KeyGrant, senderEd string) ([]byte, bool) {
	return k.openBox(grant.BoxedKey, grant.Nonce, senderEd)
}

// precomputePeerInto computes the NaCl box shared secret (X25519 + HSalsa20) directly into `out`
// for a base64 ed25519 peer key so opening or sealing many grants against the same machine or
// recipient device reuses the scalar multiplication without leaving intermediate copies of the
// shared key on the stack.
func (k *GrantKey) precomputePeerInto(peerEd string, out *[32]byte) bool {
	raw, err := base64.StdEncoding.DecodeString(peerEd)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return false
	}
	peerCurve, ok := edToCurvePublic(raw)
	if !ok {
		return false
	}
	box.Precompute(out, &peerCurve, &k.curveSecret)
	return true
}

// openBoxPrecomputed unboxes a base64 `boxed`/`nonce` pair using a shared key from precomputePeerInto.
func openBoxPrecomputed(boxedB64, nonceB64 string, shared *[32]byte) ([]byte, bool) {
	nonceRaw, err := base64.StdEncoding.DecodeString(nonceB64)
	if err != nil || len(nonceRaw) != 24 {
		return nil, false
	}
	boxed, err := base64.StdEncoding.DecodeString(boxedB64)
	if err != nil {
		return nil, false
	}
	var nonce [24]byte
	copy(nonce[:], nonceRaw)
	return box.OpenAfterPrecomputation(nil, boxed, &nonce, shared)
}

// sealToPrecomputed seals `scopeKey` using a shared key from precomputePeerInto.
func sealToPrecomputed(scopeKey []byte, shared *[32]byte) (boxed, nonce string, ok bool) {
	var n [24]byte
	if _, err := rand.Read(n[:]); err != nil {
		return "", "", false
	}
	sealed := box.SealAfterPrecomputation(nil, scopeKey, &n, shared)
	return base64.StdEncoding.EncodeToString(sealed), base64.StdEncoding.EncodeToString(n[:]), true
}

// openBox unboxes a base64 `boxed`/`nonce` pair that `senderEd` (an ed25519 public key, base64)
// sealed to the relay's grant key. Shared by key grants and archive wraps (issue #980): the sender
// is whatever the *caller* has decided to trust for that row, never chosen here.
func (k *GrantKey) openBox(boxedB64, nonceB64, senderEd string) ([]byte, bool) {
	var shared [32]byte
	if !k.precomputePeerInto(senderEd, &shared) {
		return nil, false
	}
	defer clear(shared[:])
	return openBoxPrecomputed(boxedB64, nonceB64, &shared)
}

// sealTo re-seals a scope key to one reader device. False when the device's key cannot carry a
// secret -- malformed, or a small-order point -- exactly as a daemon refuses one.
func (k *GrantKey) sealTo(scopeKey []byte, recipientEd string) (boxed, nonce string, ok bool) {
	var shared [32]byte
	if !k.precomputePeerInto(recipientEd, &shared) {
		return "", "", false
	}
	defer clear(shared[:])
	return sealToPrecomputed(scopeKey, &shared)
}

// edToCurvePublic is `convertPublicKey`: decompress, refuse a small-order point, map to Montgomery.
func edToCurvePublic(raw []byte) ([32]byte, bool) {
	var out [32]byte
	point, err := new(edwards25519.Point).SetBytes(raw)
	if err != nil {
		return out, false
	}
	// Small order iff multiplying by the cofactor reaches the identity. Such a recipient would make
	// the box's shared secret a public constant, so the key would cross in clear.
	if new(edwards25519.Point).MultByCofactor(point).Equal(edwards25519.NewIdentityPoint()) == 1 {
		return out, false
	}
	copy(out[:], point.BytesMontgomery())
	return out, true
}

func equalBytes(a, b []byte) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// String, GoString and Format redact: a GrantKey printed into a log -- `%v`, `%+v`, `%#v` -- names
// its public half and device id and never the curve secret.
func (k *GrantKey) String() string {
	if k == nil {
		return "GrantKey(nil)"
	}
	return fmt.Sprintf("GrantKey{publicKey:%s deviceID:%s secret:REDACTED}", k.publicKey, k.deviceID)
}

// GoString is String, for `%#v`.
func (k *GrantKey) GoString() string { return k.String() }

// Format routes every verb through String, so `%+v` cannot fall back to printing the fields.
func (k *GrantKey) Format(f fmt.State, _ rune) { _, _ = fmt.Fprint(f, k.String()) }
