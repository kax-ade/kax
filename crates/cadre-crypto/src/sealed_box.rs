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
//! `box_seal` takes a curve25519 recipient public key and a curve25519 sender secret key — both
//! produced by [`crate::convert`]. It does not take ed25519 keys and cannot detect being handed
//! one, because every 32-byte string is a valid Montgomery u-coordinate.
//!
//! What it *can* detect, and now does, is a recipient key that cannot carry a secret. Until
//! 2026-08-18 (issue #144 C7) the low-order guard lived only in `convert_public_key`, and this
//! module's header said that was "the only place a hostile recipient key is caught, which is why
//! it lives on the conversion rather than here". Every call site did reach the conversion first,
//! so nothing was exploitable — but the property was held by convention, and the measurement is
//! blunt: `box_seal` to the all-zero curve point returned an ordinary `Sealed`, and a stranger
//! with no secret at all opened it by naming the all-zero point as the sender's key, since
//! `X25519(anything, 0) = 0` on both sides. So the check moved *in* as well, identically in
//! `@cadre/crypto`. `box_open` is not guarded: that is a read path, and refusing there could
//! orphan data already sealed.

use crypto_box::aead::generic_array::GenericArray;
use crypto_box::aead::AeadInPlace as _;
use crypto_box::{PublicKey, SalsaBox, SecretKey};
use rand_core::{OsRng, RngCore as _};
use zeroize::Zeroizing;

use crate::codec::{
    b64_decode, b64_decode_exact, b64_decode_secret, b64_decode_secret_exact, b64_encode,
};
use crate::convert::is_low_order;
use crate::secretbox::{Sealed, KEY_LEN, NONCE_LEN, TAG_LEN};
use crate::{CryptoError, Result};

/// Build the NaCl box for a (recipient public, sender secret) pair.
fn salsa_box(public_key_b64: &str, secret_key_b64: &str) -> Result<SalsaBox> {
    let public = b64_decode_exact(public_key_b64, "curve public key", KEY_LEN)?;
    let secret = b64_decode_secret_exact(secret_key_b64, "curve secret key", KEY_LEN)?;
    let mut public_bytes = [0u8; KEY_LEN];
    public_bytes.copy_from_slice(&public);
    // `SecretKey::from_bytes` re-clamps. Our input is already clamped by `convert_secret_key`
    // and clamping is idempotent, so this matches tweetnacl, which also clamps inside
    // `crypto_scalarmult`.
    Ok(SalsaBox::new(
        &PublicKey::from(public_bytes),
        &SecretKey::from_slice(&secret).expect("32-byte curve secret key"),
    ))
}

/// Refuse a recipient key whose order divides the cofactor.
///
/// The single choke point for the guard: every seal in this module goes through
/// [`box_seal_with_nonce`], which calls this first. Deliberately *not* folded into
/// [`salsa_box`], which is shared with [`box_open`] — the "public key" there is the *sender's*,
/// and refusing on the read path would risk orphaning data already sealed.
fn reject_low_order_recipient(recipient_curve_public_key_b64: &str) -> Result<()> {
    let bytes = b64_decode_exact(recipient_curve_public_key_b64, "curve public key", KEY_LEN)?;
    let mut key = [0u8; KEY_LEN];
    key.copy_from_slice(&bytes);
    if is_low_order(&key) {
        return Err(CryptoError::LowOrderRecipientKey);
    }
    Ok(())
}

/// `boxSeal(messageB64, recipientCurvePublicKeyB64, senderCurveSecretKeyB64)` with an explicit
/// nonce.
///
/// The message arrives **base64** — in production it is a 32-byte symmetric key that the caller
/// already holds in that form.
///
/// Fails with [`CryptoError::LowOrderRecipientKey`] when the recipient key cannot carry a
/// secret; see the module header.
pub fn box_seal_with_nonce(
    message_b64: &str,
    recipient_curve_public_key_b64: &str,
    sender_curve_secret_key_b64: &str,
    nonce: &[u8; NONCE_LEN],
) -> Result<Sealed> {
    reject_low_order_recipient(recipient_curve_public_key_b64)?;
    let mut buffer = b64_decode_secret(message_b64)?;
    let sealer = salsa_box(recipient_curve_public_key_b64, sender_curve_secret_key_b64)?;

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

/// Precomputed NaCl box (`X25519` + `HSalsa20`) for a `(peer_public, own_secret)` pair.
///
/// Opening many boxes from the same sender with [`box_open_precomputed`] reuses the shared secret
/// instead of repeating the X25519 scalar multiplication per box.
pub struct PrecomputedBox(SalsaBox);

impl std::fmt::Debug for PrecomputedBox {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PrecomputedBox").finish_non_exhaustive()
    }
}

/// Precompute the shared NaCl box for `(sender_curve_public_key_b64, recipient_curve_secret_key_b64)`.
pub fn box_precompute(
    sender_curve_public_key_b64: &str,
    recipient_curve_secret_key_b64: &str,
) -> Result<PrecomputedBox> {
    salsa_box(sender_curve_public_key_b64, recipient_curve_secret_key_b64).map(PrecomputedBox)
}

/// Open a sealed box using a precomputed shared key from [`box_precompute`].
#[must_use]
pub fn box_open_precomputed(opener: &PrecomputedBox, sealed: &Sealed) -> Option<String> {
    let nonce = b64_decode_exact(&sealed.nonce, "nonce", NONCE_LEN).ok()?;
    let framed = b64_decode(&sealed.ciphertext).ok()?;
    if framed.len() < TAG_LEN {
        return None;
    }

    let (tag, body) = framed.split_at(TAG_LEN);
    let mut buffer = Zeroizing::new(body.to_vec());
    opener
        .0
        .decrypt_in_place_detached(
            GenericArray::from_slice(&nonce),
            b"",
            &mut buffer,
            GenericArray::from_slice(tag),
        )
        .ok()?;
    Some(b64_encode(&buffer))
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
    let opener =
        box_precompute(sender_curve_public_key_b64, recipient_curve_secret_key_b64).ok()?;
    box_open_precomputed(&opener, sealed)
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

    /// Issue #144 C7. The guard must be enforced **by the primitive**, not by the caller having
    /// remembered `convert_public_key` — so this seals to the raw curve key directly.
    #[test]
    fn box_seal_itself_refuses_a_low_order_recipient_key() {
        let sender = signing_key_pair_from_seed(&[0x21u8; 32]);
        let sender_curve = convert_secret_key(&sender.secret_key).unwrap();
        let session_key = b64_encode(&[0x11u8; 32]);

        // What `ed2curve`/`to_montgomery` produce for the two on-curve ed25519 small-order
        // points: y = 1 maps to u = 0, y = 0 maps to u = 1.
        for u in [[0u8; 32], {
            let mut one = [0u8; 32];
            one[0] = 1;
            one
        }] {
            assert_eq!(
                box_seal(&session_key, &b64_encode(&u), &sender_curve),
                Err(crate::CryptoError::LowOrderRecipientKey),
            );
        }
    }

    /// The mirror of `@cadre/crypto`'s "rejects a wrong-length recipient key before it looks at
    /// the message". The guard has to decode the recipient key first, so the recipient length is
    /// reported even when the message is also junk — `boxSeal` was given the same ordering so the
    /// two implementations never name different faults for the same call.
    #[test]
    fn reports_a_wrong_length_recipient_key_rather_than_the_bad_message() {
        let sender =
            convert_secret_key(&signing_key_pair_from_seed(&[5u8; 32]).secret_key).unwrap();
        assert_eq!(
            box_seal("!!!not base64!!!", &b64_encode(&[0u8; 31]), &sender),
            Err(crate::CryptoError::bad_length("curve public key", 32, 31)),
        );
        assert_eq!(
            box_seal(&b64_encode(&[0u8; 32]), &b64_encode(&[0u8; 33]), &sender),
            Err(crate::CryptoError::bad_length("curve public key", 32, 33)),
        );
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
