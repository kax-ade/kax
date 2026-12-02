//! ed25519 identities: `tweetnacl.sign` → `ed25519-dalek`.
//!
//! # The 64-byte secret key is the format, not an implementation detail
//!
//! `nacl.sign.keyPair()` draws a 32-byte **seed** and returns `secretKey = seed ‖ publicKey`
//! (64 bytes). Every machine identity in `~/.cadre` and every user identity in browser
//! `localStorage` is that 64-byte concatenation, base64-encoded.
//!
//! `ed25519-dalek` models the same thing as a 32-byte `SigningKey`, and its `from_bytes` takes
//! *the seed*. So the naive port — feed the persisted 64-byte value to `SigningKey::from_bytes`
//! — does not fail to compile and does not fail to run: it takes the first 32 bytes, which
//! happen to be the seed, and works. It only breaks the day someone stores a `to_bytes()`
//! (32-byte) value where the TypeScript expects 64, at which point half the fleet has
//! identities the other half cannot parse. The golden vectors pin the 64-byte shape with a
//! dedicated assertion for exactly this reason, and [`SigningKeyPairB64::secret_key`] is
//! always the 64-byte form.
//!
//! # Why signatures match byte-for-byte
//!
//! ed25519 signing is deterministic (the nonce is `SHA-512(seed)[32..64] ‖ message`), so there
//! is no randomness to reconcile: given the same seed and message, tweetnacl and dalek must
//! produce the identical 64 bytes or one of them is wrong. That makes the recorded signature a
//! genuine cross-implementation check rather than a self-consistency check.

use ed25519_dalek::{Signature, Signer as _, SigningKey, Verifier as _, VerifyingKey};
use rand_core::{OsRng, RngCore as _};
use subtle::ConstantTimeEq as _;

use crate::codec::{b64_decode, b64_decode_exact, b64_encode};
use crate::{CryptoError, Result};

/// A signing key pair in the exact base64 shapes the TypeScript persists.
#[derive(Clone, PartialEq, Eq)]
#[cfg_attr(feature = "vectors", derive(serde::Serialize, serde::Deserialize))]
pub struct SigningKeyPairB64 {
    /// 32 bytes, base64.
    pub public_key: String,
    /// **64 bytes**, base64: `seed ‖ publicKey`. Not a 32-byte dalek seed.
    pub secret_key: String,
}

impl std::fmt::Debug for SigningKeyPairB64 {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SigningKeyPairB64")
            .field("public_key", &self.public_key)
            .field("secret_key", &"<redacted>")
            .finish()
    }
}

/// Derive a key pair from a fixed 32-byte seed.
///
/// This is the deterministic core; [`generate_signing_key_pair`] is a one-line wrapper that
/// supplies the seed from the OS. Exposing it publicly is what lets the golden-vector suite
/// reproduce recorded identities without the global-PRNG monkeypatch the TypeScript needs.
#[must_use]
pub fn signing_key_pair_from_seed(seed: &[u8; 32]) -> SigningKeyPairB64 {
    let signing = SigningKey::from_bytes(seed);
    let verifying = signing.verifying_key();
    // `to_keypair_bytes()` is `seed ‖ publicKey` — the same layout tweetnacl produces. Spelled
    // out rather than concatenated by hand so that a dalek change to the layout would be a
    // compile/vector failure instead of a silent one.
    let keypair = signing.to_keypair_bytes();
    debug_assert_eq!(&keypair[..32], seed.as_slice());
    debug_assert_eq!(&keypair[32..], verifying.as_bytes().as_slice());
    SigningKeyPairB64 {
        public_key: b64_encode(verifying.as_bytes()),
        secret_key: b64_encode(&keypair),
    }
}

/// `generateSigningKeyPair()` — 32 fresh bytes of seed from the OS CSPRNG.
#[must_use]
pub fn generate_signing_key_pair() -> SigningKeyPairB64 {
    let mut seed = [0u8; 32];
    OsRng.fill_bytes(&mut seed);
    signing_key_pair_from_seed(&seed)
}

/// Rebuild a dalek `SigningKey` from a persisted 64-byte tweetnacl secret key.
///
/// The trailing public key is *checked*, not ignored. tweetnacl uses `sk[0..32]` to derive the
/// scalar but copies `sk[32..64]` verbatim into the challenge hash, so a key pair whose halves
/// disagree produces a signature that verifies under neither the stored nor the derived public
/// key. dalek recomputes the public key and would produce a *different* (valid-under-the-real-
/// key) signature. Rather than pick a bug-compatible behaviour for a corrupt input, refuse it.
fn signing_key_from_64(secret_key_b64: &str) -> Result<SigningKey> {
    let bytes = b64_decode(secret_key_b64)?;
    // tweetnacl throws "bad secret key size" for anything but 64; the golden vectors assert
    // that a bare 32-byte seed is rejected here, so this length check is load-bearing.
    if bytes.len() != 64 {
        return Err(CryptoError::bad_length("secret key", 64, bytes.len()));
    }
    let mut seed = [0u8; 32];
    seed.copy_from_slice(&bytes[..32]);
    let signing = SigningKey::from_bytes(&seed);
    // Constant-time, even though both operands are public (the trailing half of the key *is* the
    // public key, and it is derivable from the seed anyway). The reason is not this comparison's
    // own leak but the habit: a `!=` on key material is indistinguishable at a glance from one
    // that does leak, and the next person to copy this line may not be comparing public bytes.
    if !bool::from(signing.verifying_key().as_bytes().ct_eq(&bytes[32..])) {
        return Err(CryptoError::SecretKeyMismatch);
    }
    Ok(signing)
}

/// `signDetached(messageB64, secretKeyB64)` → 64-byte detached signature, base64.
///
/// Both the message and the key arrive base64-encoded, matching the TypeScript signature: the
/// callers (`machine.hello` challenges, key grants) already hold base64 and would otherwise
/// decode only to re-encode.
pub fn sign_detached(message_b64: &str, secret_key_b64: &str) -> Result<String> {
    let message = b64_decode(message_b64)?;
    let signing = signing_key_from_64(secret_key_b64)?;
    Ok(b64_encode(&signing.sign(&message).to_bytes()))
}

/// Whether `nonce` is a relay challenge nonce: the canonical base64 of exactly 32 bytes, which is
/// all the relay issues. Callers check it before signing one, because a bare-nonce signature signs
/// whatever bytes it is handed (#995 §2). `packages/transport`'s `relayChallengeNonce` is the twin.
#[must_use]
pub fn is_challenge_nonce(nonce: &str) -> bool {
    b64_decode(nonce).is_ok_and(|raw| raw.len() == 32 && b64_encode(&raw) == nonce)
}

/// `verifyDetached(messageB64, signatureB64, publicKeyB64)`.
///
/// Returns `false` — never an error — for malformed input, mirroring the TypeScript's
/// `try { … } catch { return false }`. A caller cannot distinguish "your base64 was garbage"
/// from "your signature was wrong", which is the correct amount of information to give the
/// unauthenticated peer supplying both.
///
/// Uses dalek's non-strict `verify`, which performs the same cofactorless check as
/// `nacl.sign.detached.verify` (`[S]B = R + [k]A`, compared on the compressed encoding of `R`).
/// `verify_strict` would additionally reject small-order public keys and non-canonical `R`,
/// which tweetnacl accepts — a difference that would make Rust reject signatures the
/// TypeScript issued.
#[must_use]
pub fn verify_detached(message_b64: &str, signature_b64: &str, public_key_b64: &str) -> bool {
    let Ok(message) = b64_decode(message_b64) else {
        return false;
    };
    let Ok(signature) = b64_decode_exact(signature_b64, "signature", 64) else {
        return false;
    };
    let Ok(public_key) = b64_decode_exact(public_key_b64, "public key", 32) else {
        return false;
    };

    let mut signature_bytes = [0u8; 64];
    signature_bytes.copy_from_slice(&signature);
    let mut public_key_bytes = [0u8; 32];
    public_key_bytes.copy_from_slice(&public_key);

    let Ok(verifying) = VerifyingKey::from_bytes(&public_key_bytes) else {
        return false;
    };
    verifying
        .verify(&message, &Signature::from_bytes(&signature_bytes))
        .is_ok()
}

/// `signingKeyMatchesPublicKey(secretKeyB64, expectedPublicKeyB64)` — is this 64-byte secret key
/// the one whose public half is `expected`?
///
/// The question every caller that holds a copy of the account root has to ask before trusting it:
/// a stale or unrelated key is still a perfectly valid key, and nothing else on hand tells the two
/// apart. Mirrors `@cadre/crypto`'s function of the same name, including its refusals: a bare
/// 32-byte seed, a key whose trailing half disagrees with its seed, or undecodable input all
/// answer `false` rather than an error, because every caller is asking one yes-or-no question.
#[must_use]
pub fn signing_key_matches_public_key(secret_key_b64: &str, expected_public_key_b64: &str) -> bool {
    let Ok(signing) = signing_key_from_64(secret_key_b64) else {
        return false;
    };
    let Ok(expected) = b64_decode_exact(expected_public_key_b64, "public key", 32) else {
        return false;
    };
    bool::from(
        signing
            .verifying_key()
            .as_bytes()
            .ct_eq(expected.as_slice()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codec::b64_encode;

    #[test]
    fn a_key_matches_its_own_public_half_and_nothing_else() {
        let a = signing_key_pair_from_seed(&[1u8; 32]);
        let b = signing_key_pair_from_seed(&[2u8; 32]);
        assert!(signing_key_matches_public_key(&a.secret_key, &a.public_key));
        assert!(!signing_key_matches_public_key(
            &a.secret_key,
            &b.public_key
        ));
        // A bare seed, a garbage key and a garbage public key are all "no", never a panic.
        assert!(!signing_key_matches_public_key(
            &b64_encode(&[1u8; 32]),
            &a.public_key
        ));
        assert!(!signing_key_matches_public_key(
            "not base64!",
            &a.public_key
        ));
        assert!(!signing_key_matches_public_key(
            &a.secret_key,
            "not base64!"
        ));
        // Seed from `a`, trailing half from `b`: the halves disagree, so it matches neither.
        let mut spliced = b64_decode(&a.secret_key).unwrap();
        spliced[32..].copy_from_slice(&b64_decode(&b.public_key).unwrap());
        let spliced = b64_encode(&spliced);
        assert!(!signing_key_matches_public_key(&spliced, &a.public_key));
        assert!(!signing_key_matches_public_key(&spliced, &b.public_key));
    }

    #[test]
    fn secret_key_is_the_64_byte_seed_plus_public_key_form() {
        let pair = signing_key_pair_from_seed(&[7u8; 32]);
        let secret = b64_decode(&pair.secret_key).unwrap();
        assert_eq!(secret.len(), 64);
        assert_eq!(&secret[..32], &[7u8; 32]);
        assert_eq!(b64_encode(&secret[32..]), pair.public_key);
    }

    #[test]
    fn signs_and_verifies_and_rejects_a_foreign_key() {
        let a = signing_key_pair_from_seed(&[1u8; 32]);
        let b = signing_key_pair_from_seed(&[2u8; 32]);
        let message = b64_encode(b"challenge");
        let signature = sign_detached(&message, &a.secret_key).unwrap();
        assert!(verify_detached(&message, &signature, &a.public_key));
        assert!(!verify_detached(&message, &signature, &b.public_key));
    }

    #[test]
    fn refuses_a_bare_32_byte_seed_as_a_secret_key() {
        let pair = signing_key_pair_from_seed(&[9u8; 32]);
        let seed_only = b64_encode(&b64_decode(&pair.secret_key).unwrap()[..32]);
        assert!(matches!(
            sign_detached("AA==", &seed_only),
            Err(CryptoError::BadLength { expected: 64, .. })
        ));
    }

    #[test]
    fn refuses_a_64_byte_key_whose_halves_disagree() {
        let a = signing_key_pair_from_seed(&[1u8; 32]);
        let b = signing_key_pair_from_seed(&[2u8; 32]);
        let mut frankenkey = b64_decode(&a.secret_key).unwrap();
        frankenkey[32..].copy_from_slice(&b64_decode(&b.public_key).unwrap());
        assert_eq!(
            sign_detached("AA==", &b64_encode(&frankenkey)),
            Err(CryptoError::SecretKeyMismatch)
        );
    }

    #[test]
    fn returns_false_rather_than_erroring_on_garbage() {
        assert!(!verify_detached("!!!", "???", "@@@"));
    }

    #[test]
    fn a_challenge_nonce_is_exactly_32_bytes_of_canonical_base64() {
        assert!(is_challenge_nonce(&b64_encode(&[7u8; 32])));
        let transcript = b64_encode(b"cadre-key-binding:v1:device-start:key:nonce");
        for bad in [
            b64_encode(&[7u8; 31]),
            b64_encode(&[7u8; 33]),
            transcript,
            "not base64".to_string(),
            String::new(),
        ] {
            assert!(!is_challenge_nonce(&bad), "{bad}");
        }
    }
}
