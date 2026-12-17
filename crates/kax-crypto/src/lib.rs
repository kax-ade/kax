//! Rust port of `@kax/crypto` — ed25519 identities, ed25519→curve25519 conversion, NaCl
//! `secretbox`/`box` sealing, Argon2id recovery codes and GF(256) Shamir sharing.
//!
//! # This crate reads data that already exists
//!
//! Every format here is already persisted somewhere a user can lose it: encrypted transcript
//! chunks in object storage, `ArchiveKeyWrap` rows, `User.recoveryCodeWrap`, guardian/org
//! Shamir shares, and 64-byte ed25519 secret keys in `~/.kax` and browser `localStorage`
//! (DESIGN.md §10). A byte-level divergence from the TypeScript is therefore not a failing
//! test, it is silent data loss — the archive still decrypts to *something*, or the recovery
//! code stops working, months after the change shipped.
//!
//! So this crate is fenced by the *same frozen golden vectors* the TypeScript is fenced by:
//! `tests/golden_vectors.rs` parses `packages/crypto/src/vectors/golden-vectors.ts` directly
//! (no transcribed copy that could drift) and asserts Rust reproduces every recorded value.
//! `src/bin/emit_vectors.rs` closes the other direction: it emits Rust-produced artefacts for
//! the TypeScript to verify. Neither direction alone is evidence of compatibility.
//!
//! # Deliberate divergences from the TypeScript
//!
//! Each is a case where the TypeScript accepts input it should not; none changes the bytes
//! produced for well-formed input. They are listed here rather than in the individual
//! functions' docs because "what did the port change?" is the question a future reader has.
//!
//! 1. ~~**Length checks.**~~ **Converged (2026-08-17, issue #100 C2).** `@kax/crypto`'s
//!    `convertPublicKey` now rejects anything but 32 decodable bytes and `convertSecretKey`
//!    requires at least 32, so both implementations refuse the same inputs. Kept in the list
//!    because the *hazard* has not moved: `ed2curve` itself still reads 32 bytes with no check,
//!    so anything calling it directly (rather than through `@kax/crypto`) silently truncates a
//!    long key and feeds `NaN`-poisoned field arithmetic a short one.
//! 2. ~~**Mismatched 64-byte secret keys.**~~ **Converged (2026-08-18, issue #144 C1.)**
//!    `nacl.sign.detached` derives the scalar from `sk[0..32]` but copies `sk[32..64]` into the
//!    challenge hash, so a corrupt key pair yielded a signature that verified under neither key
//!    — measured, not inferred: a key spliced from two real pairs produced a 64-byte string that
//!    `verifyDetached` rejected against both halves' public keys, with nothing thrown.
//!    `@kax/crypto`'s `signDetached` now derives the public key from the seed and refuses a
//!    mismatch, as this crate always did ([`CryptoError::SecretKeyMismatch`]). The rejected
//!    alternative was to ignore `sk[32..64]` and sign under the derived key: that would have
//!    opened a fresh divergence rather than closing one, and produces a signature verifiable
//!    only under a public key no peer has registered. The cost is one key derivation per
//!    signature (+87% of a bare tweetnacl sign, 1.84 ms on 2.11 ms), which is affordable because
//!    signing happens once per auth challenge, not per frame.
//! 3. **Signature malleability.** `ed25519-dalek`'s `verify` rejects an unreduced scalar
//!    `s >= L`; tweetnacl does not. Rust is strictly stricter: every signature *produced* by
//!    either implementation still verifies under both, but a third party cannot mint a second
//!    valid encoding of someone else's signature and have Rust accept it.
//! 4. **Randomness injection.** The TypeScript fixture suite fakes randomness by swapping
//!    tweetnacl's *global* PRNG (`nacl.setPRNG`), which its own comments admit makes
//!    concurrent use unsafe. Here the deterministic core is the public API
//!    (`*_from_seed`, `*_with_nonce`, `*_with_rng`) and the randomised functions are thin
//!    wrappers over it, so nothing global is ever mutated.
//! 5. ~~**Undecodable base64 yields `None`, not an exception.**~~ **Converged (2026-08-17,
//!    issue #100 C3).** `convertPublicKey("!!!")` used to throw, because `b64decode` was called
//!    outside any `try`, so only *convertible-but-unusable* keys reached the documented `null`.
//!    Both implementations now answer the two cases the same way: a key that arrived over the
//!    wire as garbage is exactly as unusable as one that decoded to a small-order point.
//! 6. ~~**A malformed recovery wrap yields `None`, not an exception.**~~ **Converged
//!    (2026-08-17, issue #100 C3).** `openWithRecoveryCode` awaited `deriveRecoveryKey`
//!    *outside* any `try`, so an undecodable `wrap.salt` rejected the returned promise instead
//!    of resolving to `null` and a caller that only handled `null` got an unhandled rejection.
//!    Both now fold it into the `null`/`None` return, on the reasoning the TypeScript already
//!    applied one line later in `secretboxOpen`: a caller holding a corrupt wrap cannot do
//!    anything with the distinction.
//!
//! # The low-order recipient key is refused by the primitive, in both implementations
//!
//! Not a divergence — a hardening applied to both sides in one change (2026-08-18, issue #144
//! C7). [`box_seal`] and `boxSeal` used to accept any 32-byte curve25519 recipient key and rely
//! on every call site having gone through [`convert_public_key`] first. That was true of every
//! call site and was still the wrong shape: the security property of the whole system was a fact
//! about callers, and a new call site could reintroduce the hole in silence. Measured before the
//! change, in *both* languages: sealing a session key to the all-zero curve point returned an
//! ordinary `Sealed`, and a stranger holding no secret at all opened it.
//!
//! Both now test the key inside the sealing primitive ([`CryptoError::LowOrderRecipientKey`] /
//! a thrown `Error`). A "validated public key" newtype was considered and rejected: in Rust it
//! is strictly stronger, but the TypeScript half can only brand a string, the brand vanishes at
//! runtime, and it needs an escape hatch for keys that arrive already converted — which is the
//! hole again. Checking the property beats checking the provenance, and it is the same check on
//! both sides. `box_open` is deliberately *not* guarded: refusing there would change a read path
//! and could orphan data already sealed.
//!
//! # Module map
//!
//! | module | TypeScript counterpart |
//! |---|---|
//! | [`codec`] | `b64` / `b64decode` / `utf8ToBytes` / `bytesToUtf8` |
//! | [`sign`] | `generateSigningKeyPair` / `signDetached` / `verifyDetached` |
//! | [`convert`] | `convertPublicKey` / `convertSecretKey` (+ the low-order guard) |
//! | [`secretbox`] | `secretboxSeal` / `secretboxOpen` |
//! | [`sealed_box`] | `boxSeal` / `boxOpen` |
//! | [`recovery`] | `generateRecoveryCode` / `deriveRecoveryKey` / `sealWithRecoveryCode` |
//! | [`shamir`] | `splitShares` / `combineShares` |

#![forbid(unsafe_code)]
#![warn(missing_docs)]

pub mod codec;
pub mod convert;
pub mod hkdf;
pub mod recovery;
pub mod sealed_box;
pub mod secretbox;
pub mod shamir;
pub mod sign;

#[cfg(feature = "vectors")]
pub mod vectors;

pub use codec::{b64_decode, b64_encode};
pub use convert::{convert_public_key, convert_secret_key};
pub use hkdf::{derive_relay_machine_id, hex_encode, hkdf_sha256, hmac_sha256, sha256_hex};
pub use recovery::{
    derive_recovery_key, generate_recovery_code, open_root_with_password, open_with_recovery_code,
    recovery_code_from_bytes, seal_root_with_password, seal_with_recovery_code,
    seal_with_recovery_code_parts, RecoveryCodeWrap,
};
pub use sealed_box::{
    box_open, box_open_precomputed, box_precompute, box_seal, box_seal_with_nonce, PrecomputedBox,
};
pub use secretbox::{
    generate_symmetric_key, secretbox_open, secretbox_open_bytes, secretbox_seal,
    secretbox_seal_bytes_with_nonce, secretbox_seal_with_nonce, Sealed,
};
pub use shamir::{combine_shares, split_shares, split_shares_with_rng};
pub use sign::{
    generate_signing_key_pair, is_challenge_nonce, sign_detached, signing_key_matches_public_key,
    signing_key_pair_from_seed, verify_detached, SigningKeyPairB64,
};

/// Everything that can go wrong on the way *in* to a primitive.
///
/// Note what is **not** here: an authentication failure. `secretbox_open`, `box_open` and
/// `open_with_recovery_code` return `Option` and yield `None` on a bad tag, mirroring the
/// TypeScript, which returns `null` for both "malformed input" and "does not authenticate".
/// Callers already branch on that single case, and collapsing the two is also what keeps the
/// failure path from leaking *why* it failed.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
#[non_exhaustive]
pub enum CryptoError {
    /// Input was not decodable base64. Mirrors `atob` throwing, which the TypeScript catches.
    #[error("invalid base64: {0}")]
    Base64(String),

    /// A key, nonce, seed or salt was not the length its primitive requires.
    #[error("{what} must be {expected} bytes, got {actual}")]
    BadLength {
        /// Human name of the field, for the message only.
        what: &'static str,
        /// Length the primitive requires.
        expected: usize,
        /// Length actually supplied.
        actual: usize,
    },

    /// A 64-byte tweetnacl secret key whose trailing public key is not the one its seed
    /// derives. See the crate-level divergence note 2. `@kax/crypto` throws an `Error`
    /// carrying this exact message.
    #[error("64-byte secret key's trailing public key does not match its seed")]
    SecretKeyMismatch,

    /// A `box_seal` recipient curve25519 public key whose order divides the cofactor. The
    /// shared secret with such a point does not depend on either party's secret, so the box is
    /// openable by anyone; see the crate-level section on the low-order guard.
    /// `@kax/crypto` throws an `Error` carrying this exact message.
    #[error("recipient curve25519 public key is low order and cannot carry a secret")]
    LowOrderRecipientKey,

    /// Invalid Shamir parameters (thresholds, share counts, share lengths, duplicate indices).
    /// Mirrors the `RangeError`/`Error` throws in `shamir-secret-sharing`.
    #[error("shamir: {0}")]
    Shamir(&'static str),

    /// Argon2id refused the parameters or salt. Only reachable with a salt shorter than the
    /// 8 bytes Argon2 requires; the format uses 16.
    #[error("argon2id: {0}")]
    Argon2(String),
}

impl CryptoError {
    /// Helper so call sites read as one line instead of four.
    pub(crate) fn bad_length(what: &'static str, expected: usize, actual: usize) -> Self {
        Self::BadLength {
            what,
            expected,
            actual,
        }
    }
}

/// Convenience alias; every fallible entry point uses it.
pub type Result<T> = core::result::Result<T, CryptoError>;
