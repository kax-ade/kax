//! `nacl.secretbox` → the `crypto_secretbox` crate (XSalsa20-Poly1305; formerly published as
//! `xsalsa20poly1305`, renamed upstream — RUSTSEC-2023-0037).
//!
//! # THE tag is FIRST. This is the single most dangerous line in the port.
//!
//! NaCl's `crypto_secretbox` emits **`tag ‖ ciphertext`** — the 16-byte Poly1305 tag *prefixed*
//! to the ciphertext. Almost every RustCrypto AEAD implements the `aead::Aead` trait so that
//! `encrypt()` **appends** the tag: `ciphertext ‖ tag`. `crypto_secretbox` is the exception: it
//! overrides `encrypt_in_place` (which `Aead::encrypt` calls) to prepend, as `xsalsa20poly1305`
//! did before the rename. So with *this* crate the ergonomic one-liner
//!
//! ```ignore
//! let framed = XSalsa20Poly1305::new(key).encrypt(nonce, plaintext)?;
//! ```
//!
//! happens to produce the right bytes — but only because of a per-crate override of a trait
//! default. Swap the cipher crate for one that keeps the default and the same line still
//! compiles, still passes any test that seals and opens with the same code, and can no longer
//! read a single archive chunk anyone has ever written: both framings are the same length and
//! both round-trip against themselves. That is why this module uses the *detached* API
//! (`encrypt_in_place_detached`, which hands back the tag separately) and assembles the NaCl
//! framing by hand, so the byte order is written here rather than inherited.
//!
//! The golden vector pins it from the other side too: `ciphertextB64` decodes to
//! `plaintext.len() + 16` bytes and must match byte-for-byte, which no postfix-tag
//! implementation can satisfy.
//!
//! # Nonce
//!
//! 24 bytes (XSalsa20), stored alongside the ciphertext — on the `ArchiveChunk` row, in the
//! `Sealed` envelope, in `User.recoveryCodeWrap`. Not derived, not a counter: drawn fresh per
//! seal. The deterministic `*_with_nonce` entry points exist so tests can pin one without
//! faking a global RNG.

use crypto_secretbox::aead::generic_array::GenericArray;
use crypto_secretbox::{AeadInPlace as _, KeyInit as _, XSalsa20Poly1305};
use rand_core::{OsRng, RngCore as _};
use zeroize::Zeroizing;

use crate::codec::{
    b64_decode, b64_decode_exact, b64_decode_secret_exact, b64_encode, bytes_to_utf8,
};
use crate::Result;

/// Length of the Poly1305 authenticator NaCl prepends to the ciphertext.
pub const TAG_LEN: usize = 16;
/// XSalsa20 nonce length.
pub const NONCE_LEN: usize = 24;
/// XSalsa20-Poly1305 key length.
pub const KEY_LEN: usize = 32;

/// `{ nonce, ciphertext }` — the exact JSON shape persisted for a sealed value.
///
/// Field names are deliberately the TypeScript's, because this struct is serialised into the
/// same rows and object bodies. Renaming `ciphertext` to something tidier would be a format
/// change.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "vectors", derive(serde::Serialize, serde::Deserialize))]
pub struct Sealed {
    /// 24-byte nonce, base64.
    pub nonce: String,
    /// `tag ‖ ciphertext`, base64.
    pub ciphertext: String,
}

/// `generateSymmetricKey()` — 32 bytes from the OS CSPRNG, base64.
#[must_use]
pub fn generate_symmetric_key() -> String {
    let mut key = Zeroizing::new([0u8; KEY_LEN]);
    OsRng.fill_bytes(key.as_mut_slice());
    b64_encode(key.as_slice())
}

/// Seal arbitrary bytes under `key_b64` with an explicit nonce.
///
/// The deterministic core of this module: everything else delegates here. Returns the NaCl
/// framing (`tag ‖ ciphertext`), base64.
pub fn secretbox_seal_bytes_with_nonce(
    plaintext: &[u8],
    key_b64: &str,
    nonce: &[u8; NONCE_LEN],
) -> Result<Sealed> {
    let key = b64_decode_secret_exact(key_b64, "secretbox key", KEY_LEN)?;
    let cipher = XSalsa20Poly1305::new(GenericArray::from_slice(&key));

    let mut buffer = Zeroizing::new(plaintext.to_vec());
    let tag = cipher
        .encrypt_in_place_detached(GenericArray::from_slice(nonce), b"", &mut buffer)
        // XSalsa20-Poly1305 encryption is infallible for any in-memory plaintext (the only
        // documented failure is a buffer exceeding the cipher's maximum length, which is
        // 2^64 bytes). Treating it as a length error keeps the error type honest.
        .map_err(|_| crate::CryptoError::bad_length("plaintext", 0, plaintext.len()))?;

    // *** NaCl framing: tag first. See the module header. ***
    let mut framed = Vec::with_capacity(TAG_LEN + buffer.len());
    framed.extend_from_slice(&tag);
    framed.extend_from_slice(&buffer);

    Ok(Sealed {
        nonce: b64_encode(nonce),
        ciphertext: b64_encode(&framed),
    })
}

/// Seal a UTF-8 string with an explicit nonce. Mirrors `secretboxSeal`, which takes a string.
pub fn secretbox_seal_with_nonce(
    plaintext_utf8: &str,
    key_b64: &str,
    nonce: &[u8; NONCE_LEN],
) -> Result<Sealed> {
    secretbox_seal_bytes_with_nonce(plaintext_utf8.as_bytes(), key_b64, nonce)
}

/// `secretboxSeal(plaintextUtf8, keyB64)` — fresh nonce from the OS CSPRNG.
pub fn secretbox_seal(plaintext_utf8: &str, key_b64: &str) -> Result<Sealed> {
    let mut nonce = [0u8; NONCE_LEN];
    OsRng.fill_bytes(&mut nonce);
    secretbox_seal_with_nonce(plaintext_utf8, key_b64, &nonce)
}

/// Open a sealed value to raw bytes, or `None`.
///
/// `None` covers malformed base64, a wrong-length key or nonce, a ciphertext shorter than the
/// tag, and a failed authentication — the same collapse the TypeScript performs by wrapping
/// everything in `try { … } catch { return null }`. The golden vectors assert all four
/// (`flipped`, `truncated`, `wrongKey`, flipped nonce) return `null` rather than throwing.
#[must_use]
pub fn secretbox_open_bytes(sealed: &Sealed, key_b64: &str) -> Option<Vec<u8>> {
    let mut buffer = secretbox_open_buffer(sealed, key_b64)?;
    Some(std::mem::take(&mut *buffer))
}

fn secretbox_open_buffer(sealed: &Sealed, key_b64: &str) -> Option<Zeroizing<Vec<u8>>> {
    let key = b64_decode_secret_exact(key_b64, "secretbox key", KEY_LEN).ok()?;
    let nonce = b64_decode_exact(&sealed.nonce, "nonce", NONCE_LEN).ok()?;
    let framed = b64_decode(&sealed.ciphertext).ok()?;
    if framed.len() < TAG_LEN {
        return None;
    }

    // Split the NaCl framing back apart: tag first, then ciphertext.
    let (tag, body) = framed.split_at(TAG_LEN);
    let mut buffer = Zeroizing::new(body.to_vec());
    let cipher = XSalsa20Poly1305::new(GenericArray::from_slice(&key));
    cipher
        .decrypt_in_place_detached(
            GenericArray::from_slice(&nonce),
            b"",
            &mut buffer,
            GenericArray::from_slice(tag),
        )
        .ok()?;
    Some(buffer)
}

/// `secretboxOpen(sealed, keyB64)` — the plaintext as (lossily decoded) UTF-8, or `None`.
#[must_use]
pub fn secretbox_open(sealed: &Sealed, key_b64: &str) -> Option<String> {
    secretbox_open_buffer(sealed, key_b64).map(|bytes| bytes_to_utf8(&bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key() -> String {
        b64_encode(&[0x40u8; KEY_LEN])
    }

    #[test]
    fn framing_is_tag_first_and_sixteen_bytes_of_overhead() {
        let sealed = secretbox_seal_with_nonce("hello", &key(), &[1u8; NONCE_LEN]).unwrap();
        let framed = b64_decode(&sealed.ciphertext).unwrap();
        assert_eq!(framed.len(), "hello".len() + TAG_LEN);

        // The load-bearing assertion: the *last* bytes are ciphertext, not the tag. If the
        // implementation ever slipped to the postfix convention, the trailing 5 bytes would be
        // the tail of a 16-byte tag and this comparison would fail.
        let mut buffer = b"hello".to_vec();
        let cipher = XSalsa20Poly1305::new(GenericArray::from_slice(&b64_decode(&key()).unwrap()));
        let tag = cipher
            .encrypt_in_place_detached(
                GenericArray::from_slice(&[1u8; NONCE_LEN]),
                b"",
                &mut buffer,
            )
            .unwrap();
        assert_eq!(&framed[..TAG_LEN], tag.as_slice());
        assert_eq!(&framed[TAG_LEN..], buffer.as_slice());
    }

    #[test]
    fn round_trips_and_returns_none_for_every_failure_mode() {
        let sealed = secretbox_seal("{\"type\":\"session.list\"}", &key()).unwrap();
        assert_eq!(
            secretbox_open(&sealed, &key()).as_deref(),
            Some("{\"type\":\"session.list\"}")
        );

        let mut flipped = b64_decode(&sealed.ciphertext).unwrap();
        flipped[0] ^= 0x01;
        assert!(secretbox_open(
            &Sealed {
                nonce: sealed.nonce.clone(),
                ciphertext: b64_encode(&flipped)
            },
            &key()
        )
        .is_none());

        assert!(secretbox_open(
            &Sealed {
                nonce: sealed.nonce.clone(),
                ciphertext: b64_encode(&flipped[..8])
            },
            &key()
        )
        .is_none());

        assert!(secretbox_open(&sealed, &b64_encode(&[0x41u8; KEY_LEN])).is_none());
        assert!(secretbox_open(
            &Sealed {
                nonce: "!!!".into(),
                ciphertext: "???".into()
            },
            &key()
        )
        .is_none());
    }
}
