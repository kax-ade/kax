//! Rust port of `@cadre/crypto` — ed25519 identities, ed25519→curve25519 conversion, NaCl
//! `secretbox`/`box` sealing, Argon2id recovery codes and GF(256) Shamir sharing.
//!
//! # This crate reads data that already exists
//!
//! Every format here is already persisted somewhere a user can lose it: encrypted transcript
//! chunks in object storage, `ArchiveKeyWrap` rows, `User.recoveryCodeWrap`, guardian/org
//! Shamir shares, and 64-byte ed25519 secret keys in `~/.cadre` and browser `localStorage`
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
//! 1. **Length checks.** `ed2curve.convertPublicKey` reads exactly 32 bytes with no length
//!    check, so in TypeScript a 33-byte input is silently truncated and a 31-byte input
//!    produces `NaN`-poisoned field arithmetic (the golden vectors record the 31-byte case as
//!    `null`, which is luck, not design). Rust rejects any length but 32. Likewise
//!    `convertSecretKey` hashes `sk[0..32]` of an array that may be shorter, effectively
//!    zero-padding it; Rust requires at least 32 bytes.
//! 2. **Mismatched 64-byte secret keys.** `nacl.sign.detached` derives the scalar from
//!    `sk[0..32]` but copies `sk[32..64]` into the challenge hash, so a corrupt key pair
//!    yields a signature that verifies under neither key. Rust rejects the mismatch
//!    ([`CryptoError::SecretKeyMismatch`]) instead of producing a useless signature.
//! 3. **Signature malleability.** `ed25519-dalek`'s `verify` rejects an unreduced scalar
//!    `s >= L`; tweetnacl does not. Rust is strictly stricter: every signature *produced* by
//!    either implementation still verifies under both, but a third party cannot mint a second
//!    valid encoding of someone else's signature and have Rust accept it.
//! 4. **Randomness injection.** The TypeScript fixture suite fakes randomness by swapping
//!    tweetnacl's *global* PRNG (`nacl.setPRNG`), which its own comments admit makes
//!    concurrent use unsafe. Here the deterministic core is the public API
//!    (`*_from_seed`, `*_with_nonce`, `*_with_rng`) and the randomised functions are thin
//!    wrappers over it, so nothing global is ever mutated.
//! 5. **Undecodable base64 yields `None`, not an exception.** `convertPublicKey("!!!")` throws
//!    in TypeScript, because `b64decode` is called outside any `try`; only *convertible-but-
//!    unusable* keys reach the documented `null` return. [`convert_public_key`] returns `None`
//!    for both. Its contract already says callers branch on `null`, and a key that arrived
//!    over the wire as garbage is exactly as unusable as one that decoded to a small-order
//!    point — the TypeScript just happens to signal it through a different channel.
//! 6. **A malformed recovery wrap yields `None`, not an exception.**
//!    `openWithRecoveryCode` awaits `deriveRecoveryKey` *outside* any `try`, so an
//!    undecodable `wrap.salt` makes the returned promise reject rather than resolve to `null` —
//!    a caller that only handles `null` gets an unhandled rejection.
//!    [`open_with_recovery_code`] folds it into `None`, on the same reasoning the TypeScript
//!    applies one line later in `secretboxOpen`: a caller holding a corrupt wrap cannot do
//!    anything with the distinction.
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
pub mod recovery;
pub mod sealed_box;
pub mod secretbox;
pub mod shamir;
pub mod sign;

#[cfg(feature = "vectors")]
pub mod vectors;

pub use codec::{b64_decode, b64_encode};
pub use convert::{convert_public_key, convert_secret_key};
pub use recovery::{
    derive_recovery_key, generate_recovery_code, open_with_recovery_code, recovery_code_from_bytes,
    seal_with_recovery_code, seal_with_recovery_code_parts, RecoveryCodeWrap,
};
pub use sealed_box::{box_open, box_seal, box_seal_with_nonce};
pub use secretbox::{
    generate_symmetric_key, secretbox_open, secretbox_open_bytes, secretbox_seal,
    secretbox_seal_bytes_with_nonce, secretbox_seal_with_nonce, Sealed,
};
pub use shamir::{combine_shares, split_shares, split_shares_with_rng};
pub use sign::{
    generate_signing_key_pair, sign_detached, signing_key_pair_from_seed, verify_detached,
    SigningKeyPairB64,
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
    /// derives. See the crate-level divergence note 2.
    #[error("64-byte secret key's trailing public key does not match its seed")]
    SecretKeyMismatch,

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
