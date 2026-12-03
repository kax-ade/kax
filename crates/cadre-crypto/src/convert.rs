//! ed25519 → curve25519 conversion: `ed2curve` → `curve25519-dalek`'s birational map.
//!
//! CADRE has one identity key per principal (an ed25519 signing key) and needs to *encrypt* to
//! it as well as verify signatures from it. The standard trick is the birational equivalence
//! between the Edwards curve ed25519 and the Montgomery curve Curve25519:
//!
//! ```text
//!   u = (1 + y) / (1 - y)                 [public key: Edwards y → Montgomery u]
//!   k = clamp(SHA-512(seed)[0..32])       [secret key: the same scalar ed25519 signs with]
//! ```
//!
//! Both halves are places a port goes wrong quietly:
//!
//! * **The public map ignores the sign bit.** `u` depends only on `y`, so flipping bit 255 of
//!   an ed25519 public key yields a *different* ed25519 key that converts to the *same*
//!   curve25519 key. The golden vectors record that as an explicit case. An implementation
//!   that folded the sign bit in would produce a key nobody can decrypt to.
//! * **The secret map hashes only the first 32 bytes.** `convertSecretKey` runs SHA-512 over
//!   `sk[0..32]` — the seed — regardless of whether it was handed 32 or 64 bytes. The vectors
//!   pin that a bare seed and the full 64-byte key give the *same* curve secret, which is a
//!   hazard worth preserving faithfully rather than "fixing".
//! * **Clamping happens here, not in the scalar multiply.** `x25519-dalek` clamps inside
//!   `x25519()`, so a port that skipped the clamp would still interoperate — right up until
//!   the clamped bytes were compared to a persisted `curveSecretKey`. The vectors assert the
//!   clamped bytes directly.
//!
//! # The low-order guard is security, not validation
//!
//! Recipient public keys arrive from outside — grantee keys in key grants, `senderPublicKey`
//! on an `ArchiveKeyWrap`. A curve25519 point of small order produces a shared secret that
//! does not depend on either party's secret, so a box sealed to one is openable by anyone.
//! `ed2curve` happily converts the ed25519 identity (`y = 1`) to the all-zero curve key, so
//! without this guard a grantee could pick that key and have the session key wrapped in a box
//! the relay could open. The TypeScript detects it generically — multiply by a clamped scalar,
//! reject an all-zero result, which is exactly the set of points whose order divides the
//! cofactor — rather than matching a table of known encodings, and so does this.

use sha2::{Digest as _, Sha512};
use subtle::ConstantTimeEq as _;
use zeroize::Zeroize as _;

use crate::codec::{b64_decode, b64_decode_secret, b64_encode};
use crate::{CryptoError, Result};

/// Is this curve25519 public key incapable of carrying a secret?
///
/// Same construction as the TypeScript: a scalar of all `0x11` bytes, X25519-clamped, times the
/// candidate point; an all-zero result means the point's order divides the cofactor.
///
/// The zero test uses `subtle`'s constant-time equality. The TypeScript OR-accumulates the
/// bytes and compares once, which is already branchless; using `u8::ct_eq` here keeps that
/// property explicit instead of leaving it to the optimiser to preserve. (The value being
/// compared is a *public* key's shared secret, so this is belt-and-braces rather than a
/// live leak — but the shared secret of a non-low-order key is not public, and a naive
/// `== [0u8; 32]` early-exits on the first differing byte.)
///
/// Two callers, on purpose: [`convert_public_key`] so a bad key is refused where it enters, and
/// [`crate::sealed_box::box_seal_with_nonce`] so a call site that never converted still cannot
/// seal to one. See the crate-level section on the low-order guard.
pub(crate) fn is_low_order(curve_public_key: &[u8; 32]) -> bool {
    let mut scalar = [0x11u8; 32];
    // Standard X25519 clamping. `x25519()` clamps again internally and clamping is idempotent,
    // so this is redundant for the result — it is here because the TypeScript does it, and a
    // reader comparing the two must see the same scalar.
    scalar[0] &= 248;
    scalar[31] &= 127;
    scalar[31] |= 64;
    let shared = x25519_dalek::x25519(scalar, *curve_public_key);
    bool::from(shared.ct_eq(&[0u8; 32]))
}

/// `convertPublicKey(edPublicKeyB64)` → curve25519 public key (base64), or `None`.
///
/// `None` means one of: not 32 bytes, not a point on the curve, or a point that cannot carry a
/// secret. Callers already branch on `null` in the TypeScript, so an unusable key is refused on
/// the same path as a malformed one and no new error case reaches them.
///
/// The length check is stricter than `ed2curve`, which reads 32 bytes with no check at all.
/// `@cadre/crypto` grew the same check in 2026-08 (issue #100 C2), so the two agree; anything
/// calling `ed2curve` directly still does not. Every persisted UPK is 32 bytes.
#[must_use]
pub fn convert_public_key(ed_public_key_b64: &str) -> Option<String> {
    let bytes = b64_decode(ed_public_key_b64).ok()?;
    let compressed: [u8; 32] = bytes.try_into().ok()?;

    // `VerifyingKey::from_bytes` decompresses the Edwards point and fails when no `x` exists
    // for this `y` — the same rejection `ed2curve`'s `unpackneg` makes. Neither rejects
    // non-canonical `y >= p` encodings: both mask bit 255 and reduce, which is why the
    // all-`0xff` vector (`y ≡ 18`) converts successfully instead of being refused.
    let verifying = ed25519_dalek::VerifyingKey::from_bytes(&compressed).ok()?;
    let montgomery = verifying.to_montgomery().to_bytes();

    if is_low_order(&montgomery) {
        return None;
    }
    Some(b64_encode(&montgomery))
}

/// `convertSecretKey(edSecretKeyB64)` → curve25519 secret key (base64).
///
/// Accepts the 64-byte tweetnacl form *or* a bare 32-byte seed, because `ed2curve` does: it
/// hashes `sk[0..32]` and ignores the rest. Anything shorter than 32 bytes is rejected, as it now
/// is in `@cadre/crypto` too (issue #100 C2); before that the TypeScript hashed the short array
/// as though it had been zero-padded and returned a plausible-looking curve secret.
pub fn convert_secret_key(ed_secret_key_b64: &str) -> Result<String> {
    let bytes = b64_decode_secret(ed_secret_key_b64)?;
    if bytes.len() < 32 {
        return Err(CryptoError::bad_length("secret key", 32, bytes.len()));
    }

    let mut digest: [u8; 64] = Sha512::digest(&bytes[..32]).into();
    digest[0] &= 248;
    digest[31] &= 127;
    digest[31] |= 64;
    let out = b64_encode(&digest[..32]);
    // `ed2curve` wipes its 64-byte scratch buffer before returning; the second half is the
    // ed25519 nonce prefix, which must not linger. A plain assignment is dead-store-eliminable,
    // hence `zeroize`.
    digest.zeroize();
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The two encodings the golden vectors call out as security-critical: `y = 1` (the ed25519
    /// identity, which converts to the all-zero curve key) and `y = 0` (order 4).
    #[test]
    fn refuses_small_order_points_that_are_nonetheless_on_the_curve() {
        for y in [0u8, 1u8] {
            let mut point = [0u8; 32];
            point[0] = y;
            assert_eq!(convert_public_key(&b64_encode(&point)), None, "y = {y}");
        }
    }

    #[test]
    fn conversion_ignores_the_sign_bit() {
        let pair = crate::sign::signing_key_pair_from_seed(&[3u8; 32]);
        let mut flipped = b64_decode(&pair.public_key).unwrap();
        flipped[31] ^= 0x80;
        assert_eq!(
            convert_public_key(&pair.public_key),
            convert_public_key(&b64_encode(&flipped)),
        );
    }

    #[test]
    fn secret_conversion_hashes_only_the_seed() {
        let pair = crate::sign::signing_key_pair_from_seed(&[4u8; 32]);
        let seed_only = b64_encode(&b64_decode(&pair.secret_key).unwrap()[..32]);
        assert_eq!(
            convert_secret_key(&pair.secret_key).unwrap(),
            convert_secret_key(&seed_only).unwrap(),
        );
    }

    #[test]
    fn rejects_wrong_lengths_rather_than_reading_past_the_end() {
        assert!(convert_public_key(&b64_encode(&[0u8; 31])).is_none());
        assert!(convert_public_key(&b64_encode(&[0u8; 33])).is_none());
        assert!(convert_secret_key(&b64_encode(&[0u8; 31])).is_err());
    }
}
