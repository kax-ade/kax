//! Recovery codes and the Argon2id KDF that turns one into a key.
//!
//! A user's 64-byte secret key (USK) is sealed under a key derived from a 16-character code
//! they wrote down. That wrap is `User.recoveryCodeWrap`; if the derivation changes, every
//! recovery code ever printed stops working, with no way to detect it except the user failing
//! to recover.
//!
//! # `hash-wasm` is not "a hash library" here — it is Argon2id and nothing else
//!
//! The workspace dependency pin guessed at `blake3`/`sha2` for `hash-wasm`. Reading the source
//! rather than the manifest: `@kax/crypto` imports exactly one symbol from it, `argon2id`,
//! and the golden-vector *test* additionally imports `sha512` to cross-check the ed2curve
//! derivation. No BLAKE3 anywhere. This module is therefore `argon2`, and [`crate::convert`]
//! is `sha2`.
//!
//! # The pinned parameters
//!
//! ```text
//!   algorithm   Argon2id
//!   version     0x13 (19)      ← hash-wasm's only version; argon2 crate's default
//!   iterations  3              (t_cost)
//!   memorySize  65536 KiB      (m_cost — 64 MiB)
//!   parallelism 1              (p_cost)
//!   hashLength  32             (a secretbox key)
//!   salt        16 random bytes, stored in the wrap
//! ```
//!
//! There is no secret key and no associated data, which is `hash-wasm`'s default and the
//! `argon2` crate's `Argon2::new`. Every one of these is part of the on-disk contract: change
//! `memorySize` and the same code derives a different key.
//!
//! # The code alphabet
//!
//! `ABCDEFGHJKLMNPQRSTUVWXYZ23456789` — 32 characters, Crockford-style: no `I`, `O`, `0`, `1`
//! to survive being read aloud or transcribed from paper. One random byte per character, mapped
//! with `% 32`, which is unbiased precisely because 256 is a multiple of 32 (it would *not* be
//! for a 31-character alphabet, and this is the kind of detail a "cleanup" breaks).
//!
//! Dashes are cosmetic: `deriveRecoveryKey` strips **every** `-` before hashing, so
//! `ABCD-EFGH-JKLM-NPQR` and `ABCDEFGHJKLMNPQR` derive the same key. The vectors pin both.

use argon2::{Algorithm, Argon2, Params, Version};
use rand_core::{OsRng, RngCore as _};
use zeroize::Zeroizing;

use crate::codec::{b64_decode, b64_encode};
use crate::secretbox::{secretbox_open, secretbox_seal_with_nonce, Sealed, KEY_LEN, NONCE_LEN};
use crate::{CryptoError, Result};

/// The 32-character recovery alphabet. Ambiguous glyphs (`I`, `O`, `0`, `1`) are absent.
pub const RECOVERY_ALPHABET: &[u8; 32] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/// Number of dash-separated groups in a code.
pub const RECOVERY_GROUPS: usize = 4;
/// Characters per group.
pub const RECOVERY_GROUP_LEN: usize = 4;
/// Argon2id salt length, as written into every wrap.
pub const RECOVERY_SALT_LEN: usize = 16;

/// Argon2id time cost.
const ARGON2_ITERATIONS: u32 = 3;
/// Argon2id memory cost, in KiB.
const ARGON2_MEMORY_KIB: u32 = 65536;
/// Argon2id lanes.
const ARGON2_PARALLELISM: u32 = 1;

/// `User.recoveryCodeWrap` — the salt travels with the ciphertext, so the code alone recovers.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "vectors", derive(serde::Serialize, serde::Deserialize))]
pub struct RecoveryCodeWrap {
    /// 16-byte Argon2id salt, base64.
    pub salt: String,
    /// 24-byte secretbox nonce, base64.
    pub nonce: String,
    /// `tag ‖ ciphertext`, base64.
    pub ciphertext: String,
}

/// Map 16 bytes to a grouped recovery code. The deterministic core of
/// [`generate_recovery_code`].
#[must_use]
pub fn recovery_code_from_bytes(bytes: &[u8; RECOVERY_GROUPS * RECOVERY_GROUP_LEN]) -> String {
    let mut out = String::with_capacity(RECOVERY_GROUPS * (RECOVERY_GROUP_LEN + 1) - 1);
    for (i, byte) in bytes.iter().enumerate() {
        if i > 0 && i % RECOVERY_GROUP_LEN == 0 {
            out.push('-');
        }
        out.push(RECOVERY_ALPHABET[usize::from(*byte) % RECOVERY_ALPHABET.len()] as char);
    }
    out
}

/// `generateRecoveryCode()` — 16 bytes from the OS CSPRNG, one per character.
#[must_use]
pub fn generate_recovery_code() -> String {
    let mut bytes = Zeroizing::new([0u8; RECOVERY_GROUPS * RECOVERY_GROUP_LEN]);
    OsRng.fill_bytes(bytes.as_mut_slice());
    recovery_code_from_bytes(&bytes)
}

/// `deriveRecoveryKey(code, saltB64)` → a 32-byte secretbox key, base64.
///
/// Dashes are stripped from anywhere in `code`, not just at the group boundaries — the
/// TypeScript uses a global regex, so `A-B-C-D…` and `ABCD…` are the same password.
pub fn derive_recovery_key(code: &str, salt_b64: &str) -> Result<String> {
    let mut password = Zeroizing::new(String::with_capacity(code.len()));
    password.extend(code.chars().filter(|c| *c != '-'));
    derive_key(&password, salt_b64)
}

// Account passwords preserve every character, including recovery-code
// separators. Keep the NUL delimiter in sync with @kax/crypto.
fn password_key(password: &str, salt_b64: &str) -> Result<String> {
    let input = Zeroizing::new(format!("kax-root-password\0{password}"));
    derive_key(&input, salt_b64)
}

fn derive_key(password: &str, salt_b64: &str) -> Result<String> {
    let salt = b64_decode(salt_b64)?;
    let params = Params::new(
        ARGON2_MEMORY_KIB,
        ARGON2_ITERATIONS,
        ARGON2_PARALLELISM,
        Some(KEY_LEN),
    )
    .map_err(|error| CryptoError::Argon2(error.to_string()))?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);

    let mut key = Zeroizing::new([0u8; KEY_LEN]);
    argon2
        .hash_password_into(password.as_bytes(), &salt, key.as_mut_slice())
        .map_err(|error| CryptoError::Argon2(error.to_string()))?;
    Ok(b64_encode(key.as_slice()))
}

/// `sealWithRecoveryCode(secretB64, code)` with an explicit salt and nonce.
///
/// The deterministic core. Note the *order* the randomness is consumed in — salt first, then
/// nonce — because the TypeScript fixture stream is a single 40-byte buffer split 16/24 and
/// swapping them silently changes both fields.
pub fn seal_with_recovery_code_parts(
    secret_b64: &str,
    code: &str,
    salt: &[u8; RECOVERY_SALT_LEN],
    nonce: &[u8; NONCE_LEN],
) -> Result<RecoveryCodeWrap> {
    seal_parts(secret_b64, code, salt, nonce, derive_recovery_key)
}

fn seal_parts(
    secret_b64: &str,
    credential: &str,
    salt: &[u8; RECOVERY_SALT_LEN],
    nonce: &[u8; NONCE_LEN],
    kdf: fn(&str, &str) -> Result<String>,
) -> Result<RecoveryCodeWrap> {
    let salt_b64 = b64_encode(salt);
    let key = Zeroizing::new(kdf(credential, &salt_b64)?);
    // What is sealed is the base64 *string* of the secret, not its bytes — `secretboxSeal`
    // takes a UTF-8 string, and the caller hands it `secretB64`. So the plaintext inside the
    // box is ASCII base64, and `openWithRecoveryCode` returns that string unchanged.
    let sealed = secretbox_seal_with_nonce(secret_b64, &key, nonce)?;
    Ok(RecoveryCodeWrap {
        salt: salt_b64,
        nonce: sealed.nonce,
        ciphertext: sealed.ciphertext,
    })
}

/// `sealWithRecoveryCode(secretB64, code)` — salt and nonce from the OS CSPRNG.
pub fn seal_with_recovery_code(secret_b64: &str, code: &str) -> Result<RecoveryCodeWrap> {
    seal(secret_b64, code, derive_recovery_key)
}

/// Seal the account root using a fresh salt and the exact sign-in password.
/// # Errors
/// Returns a derivation or secretbox failure.
pub fn seal_root_with_password(secret_b64: &str, password: &str) -> Result<RecoveryCodeWrap> {
    seal(secret_b64, password, password_key)
}

fn seal(
    secret_b64: &str,
    credential: &str,
    kdf: fn(&str, &str) -> Result<String>,
) -> Result<RecoveryCodeWrap> {
    let mut salt = [0u8; RECOVERY_SALT_LEN];
    OsRng.fill_bytes(&mut salt);
    let mut nonce = [0u8; NONCE_LEN];
    OsRng.fill_bytes(&mut nonce);
    seal_parts(secret_b64, credential, &salt, &nonce, kdf)
}

/// `openWithRecoveryCode(wrap, code)` → the sealed base64 string, or `None` for a wrong code.
#[must_use]
pub fn open_with_recovery_code(wrap: &RecoveryCodeWrap, code: &str) -> Option<String> {
    open_wrap(wrap, derive_recovery_key(code, &wrap.salt))
}

/// Open a password-sealed account root. The caller still checks the public key.
#[must_use]
pub fn open_root_with_password(wrap: &RecoveryCodeWrap, password: &str) -> Option<String> {
    open_wrap(wrap, password_key(password, &wrap.salt))
}

fn open_wrap(wrap: &RecoveryCodeWrap, key: Result<String>) -> Option<String> {
    let key = Zeroizing::new(key.ok()?);
    secretbox_open(
        &Sealed {
            nonce: wrap.nonce.clone(),
            ciphertext: wrap.ciphertext.clone(),
        },
        &key,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_the_typescript_password_vector_including_hyphens_and_unicode() {
        let wrap = RecoveryCodeWrap {
            salt: "AAECAwQFBgcICQoLDA0ODw==".into(),
            nonce: "EBESExQVFhcYGRobHB0eHyAhIiMkJSYn".into(),
            ciphertext: "3Odza3vOYg837sjGYwwEeCOD/jM9UQdUJp789T2EuEFzyTkFA/iSXetw0SrJSlIHOVbr8B7Oy7gzEdqSjyT3tro9vDbDxWLIkOYIOYoptRsUa2ZTQg4M8UaKiuZJhoH68Q3cJXMYWs0=".into(),
        };
        let password = "test-密码-42";
        let root = crate::signing_key_pair_from_seed(&std::array::from_fn(|i| {
            u8::try_from(i + 1).unwrap()
        }));
        assert_eq!(
            open_root_with_password(&wrap, password).as_ref(),
            Some(&root.secret_key)
        );
        assert!(open_root_with_password(&wrap, "test密码42").is_none());
        let sealed = seal_parts(
            &root.secret_key,
            password,
            &std::array::from_fn(|i| u8::try_from(i).unwrap()),
            &std::array::from_fn(|i| u8::try_from(i + 16).unwrap()),
            password_key,
        )
        .unwrap();
        assert_eq!(sealed.ciphertext, wrap.ciphertext);
    }

    #[test]
    fn maps_prng_bytes_to_the_alphabet_in_groups_of_four() {
        let code =
            recovery_code_from_bytes(&[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
        assert_eq!(code, "ABCD-EFGH-JKLM-NPQR");
        // The modulo wraps the top half of the byte range back onto the alphabet.
        assert_eq!(recovery_code_from_bytes(&[0xff; 16]), "9999-9999-9999-9999");
    }

    #[test]
    fn dashes_are_cosmetic() {
        let salt = b64_encode(&[0x30u8; RECOVERY_SALT_LEN]);
        assert_eq!(
            derive_recovery_key("ABCD-EFGH-JKLM-NPQR", &salt).unwrap(),
            derive_recovery_key("ABCDEFGHJKLMNPQR", &salt).unwrap(),
        );
        // …and only dashes.
        assert_ne!(
            derive_recovery_key("ABCD-EFGH-JKLM-NPQR", &salt).unwrap(),
            derive_recovery_key("ABCD-EFGH-JKLM-NPQRX", &salt).unwrap(),
        );
    }

    #[test]
    fn is_salt_dependent() {
        assert_ne!(
            derive_recovery_key("ABCD", &b64_encode(&[0x01u8; 16])).unwrap(),
            derive_recovery_key("ABCD", &b64_encode(&[0x02u8; 16])).unwrap(),
        );
    }

    #[test]
    fn round_trips_a_secret_and_refuses_the_wrong_code() {
        let secret = b64_encode(&[0x50u8; 32]);
        let wrap =
            seal_with_recovery_code_parts(&secret, "KAXA-1234-GLDN-VECT", &[0x70; 16], &[0xa0; 24])
                .unwrap();
        assert_eq!(
            open_with_recovery_code(&wrap, "KAXA-1234-GLDN-VECT").as_deref(),
            Some(secret.as_str())
        );
        assert_eq!(
            open_with_recovery_code(&wrap, "KAXA1234GLDNVECT").as_deref(),
            Some(secret.as_str())
        );
        assert!(open_with_recovery_code(&wrap, "AAAA-BBBB-CCCC-DDDD").is_none());
    }
}
