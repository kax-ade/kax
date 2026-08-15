//! `nacl.box` → the `crypto_box` crate's `SalsaBox`.
//!
//! This is how a symmetric key crosses a trust boundary: an `ArchiveKeyWrap` row holds
//! `box(sessionKey → owner UPK)` sealed by an ephemeral daemon key, and a key grant holds
//! `box(sessionKey → grantee UPK)`. The relay stores both and can open neither.
//!
//! # Why `SalsaBox` and not "X25519 then secretbox"
//!
//! NaCl's `crypto_box` is not raw X25519 output fed to `secretbox`. It is
//!
//! ```text
//!   shared = X25519(senderSecret, recipientPublic)
//!   key    = HSalsa20(shared, zero_nonce)          ← the step that is easy to omit
//!   sealed = XSalsa20Poly1305(key, nonce, message)
//! ```
//!
//! Skipping the HSalsa20 key-derivation step produces a perfectly good AEAD that decrypts
//! nothing anyone else wrote. `crypto_box::SalsaBox` performs exactly the NaCl construction
//! (`CryptoBox::new` derives the key with the Salsa20 `Kdf`, i.e. HSalsa20), so the derivation
//! is delegated rather than reimplemented — but the golden `box` vector is what actually proves
//! it, since a hand-rolled variant would look identical at this level.
//!
//! # Framing
//!
//! Same NaCl `tag ‖ ciphertext` layout as [`crate::secretbox`], and the same reason to build it
//! by hand rather than use `Aead::encrypt`. See that module's header.
//!
//! # Keys are *curve25519* keys here
//!
//! `box_seal` takes a curve25519 recipient public key and a curve25519 sender secret key —
//! both produced by [`crate::convert`]. It does not take ed25519 keys and cannot detect being
//! handed one, because every 32-byte string is a valid Montgomery u-coordinate. The low-order
//! guard in `convert_public_key` is therefore the only place a hostile recipient key is caught,
//! which is why it lives on the conversion rather than here.

use crypto_box::aead::generic_array::GenericArray;
use crypto_box::aead::AeadInPlace as _;
use crypto_box::{PublicKey, SalsaBox, SecretKey};
use rand_core::{OsRng, RngCore as _};

use crate::codec::{b64_decode, b64_decode_exact, b64_encode};
use crate::secretbox::{Sealed, KEY_LEN, NONCE_LEN, TAG_LEN};
use crate::Result;

/// Build the NaCl box for a (recipient public, sender secret) pair.
fn salsa_box(public_key_b64: &str, secret_key_b64: &str) -> Result<SalsaBox> {
    let public = b64_decode_exact(public_key_b64, "curve public key", KEY_LEN)?;
    let secret = b64_decode_exact(secret_key_b64, "curve secret key", KEY_LEN)?;
    let mut public_bytes = [0u8; KEY_LEN];
    public_bytes.copy_from_slice(&public);
    let mut secret_bytes = [0u8; KEY_LEN];
    secret_bytes.copy_from_slice(&secret);
    // `SecretKey::from_bytes` re-clamps. Our input is already clamped by `convert_secret_key`
    // and clamping is idempotent, so this matches tweetnacl, which also clamps inside
    // `crypto_scalarmult`.
    Ok(SalsaBox::new(
        &PublicKey::from(public_bytes),
        &SecretKey::from(secret_bytes),
    ))
}

/// `boxSeal(messageB64, recipientCurvePublicKeyB64, senderCurveSecretKeyB64)` with an explicit
/// nonce.
///
/// The message arrives **base64** — in production it is a 32-byte symmetric key that the caller
/// already holds in that form.
pub fn box_seal_with_nonce(
    message_b64: &str,
    recipient_curve_public_key_b64: &str,
    sender_curve_secret_key_b64: &str,
    nonce: &[u8; NONCE_LEN],
) -> Result<Sealed> {
    let message = b64_decode(message_b64)?;
    let sealer = salsa_box(recipient_curve_public_key_b64, sender_curve_secret_key_b64)?;

    let mut buffer = message;
    let tag = sealer
        .encrypt_in_place_detached(GenericArray::from_slice(nonce), b"", &mut buffer)
        .map_err(|_| crate::CryptoError::bad_length("message", 0, buffer.len()))?;

    // NaCl framing: tag first.
    let mut framed = Vec::with_capacity(TAG_LEN + buffer.len());
    framed.extend_from_slice(&tag);
    framed.extend_from_slice(&buffer);

    Ok(Sealed {
        nonce: b64_encode(nonce),
        ciphertext: b64_encode(&framed),
    })
}

/// `boxSeal(...)` — fresh nonce from the OS CSPRNG.
pub fn box_seal(
    message_b64: &str,
    recipient_curve_public_key_b64: &str,
    sender_curve_secret_key_b64: &str,
) -> Result<Sealed> {
    let mut nonce = [0u8; NONCE_LEN];
    OsRng.fill_bytes(&mut nonce);
    box_seal_with_nonce(
        message_b64,
        recipient_curve_public_key_b64,
        sender_curve_secret_key_b64,
        &nonce,
    )
}

/// `boxOpen(sealed, senderCurvePublicKeyB64, recipientCurveSecretKeyB64)`.
///
/// Returns the opened bytes **re-encoded as base64**, matching the TypeScript: what is boxed is
/// a key, and the caller wants it back in the form it will store.
///
/// `None` for every failure — malformed input, wrong key, tampered ciphertext — as the
/// TypeScript's `catch` does.
#[must_use]
pub fn box_open(
    sealed: &Sealed,
    sender_curve_public_key_b64: &str,
    recipient_curve_secret_key_b64: &str,
) -> Option<String> {
    let opener = salsa_box(sender_curve_public_key_b64, recipient_curve_secret_key_b64).ok()?;
    let nonce = b64_decode_exact(&sealed.nonce, "nonce", NONCE_LEN).ok()?;
    let framed = b64_decode(&sealed.ciphertext).ok()?;
    if framed.len() < TAG_LEN {
        return None;
    }

    let (tag, body) = framed.split_at(TAG_LEN);
    let mut buffer = body.to_vec();
    opener
        .decrypt_in_place_detached(
            GenericArray::from_slice(&nonce),
            b"",
            &mut buffer,
            GenericArray::from_slice(tag),
        )
        .ok()?;
    Some(b64_encode(&buffer))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::convert::{convert_public_key, convert_secret_key};
    use crate::sign::signing_key_pair_from_seed;

    #[test]
    fn seals_from_machine_to_user_and_denies_a_stranger() {
        let machine = signing_key_pair_from_seed(&[0x21u8; 32]);
        let user = signing_key_pair_from_seed(&[0x61u8; 32]);
        let stranger = signing_key_pair_from_seed(&[0x99u8; 32]);
        let session_key = b64_encode(&[0x11u8; 32]);

        let sealed = box_seal(
            &session_key,
            &convert_public_key(&user.public_key).unwrap(),
            &convert_secret_key(&machine.secret_key).unwrap(),
        )
        .unwrap();

        assert_eq!(
            box_open(
                &sealed,
                &convert_public_key(&machine.public_key).unwrap(),
                &convert_secret_key(&user.secret_key).unwrap(),
            )
            .as_deref(),
            Some(session_key.as_str())
        );
        assert!(box_open(
            &sealed,
            &convert_public_key(&machine.public_key).unwrap(),
            &convert_secret_key(&stranger.secret_key).unwrap(),
        )
        .is_none());
    }

    #[test]
    fn overhead_is_exactly_the_sixteen_byte_tag() {
        let a = signing_key_pair_from_seed(&[1u8; 32]);
        let b = signing_key_pair_from_seed(&[2u8; 32]);
        let sealed = box_seal(
            &b64_encode(&[0u8; 32]),
            &convert_public_key(&b.public_key).unwrap(),
            &convert_secret_key(&a.secret_key).unwrap(),
        )
        .unwrap();
        assert_eq!(b64_decode(&sealed.ciphertext).unwrap().len(), 32 + TAG_LEN);
    }
}
