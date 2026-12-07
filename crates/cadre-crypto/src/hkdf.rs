//! SHA-256, HMAC-SHA256, RFC 5869 HKDF-SHA256, and per-relay daemon identity derivation (#169 §C).
//!
//! Implemented directly over [`sha2::Sha256`] so no new crate enters the lockfile, and verified
//! against RFC 5869 Appendix A test vectors in the unit tests below.

use sha2::{Digest as _, Sha256};

const BLOCK_LEN: usize = 64;
const HASH_LEN: usize = 32;
const LOWER_HEX: &[u8; 16] = b"0123456789abcdef";

/// Encode `bytes` as lowercase hexadecimal.
#[must_use]
pub fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(LOWER_HEX[(b >> 4) as usize] as char);
        out.push(LOWER_HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Compute the lowercase hex SHA-256 digest of `data` (#169 §4.6 per-chunk integrity digest).
#[must_use]
pub fn sha256_hex(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    hex_encode(&digest)
}

/// Compute RFC 2104 HMAC-SHA256(`key`, `data`).
#[must_use]
pub fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; HASH_LEN] {
    let mut key_block = [0u8; BLOCK_LEN];
    if key.len() > BLOCK_LEN {
        let hashed = Sha256::digest(key);
        key_block[..HASH_LEN].copy_from_slice(&hashed);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; BLOCK_LEN];
    let mut opad = [0x5cu8; BLOCK_LEN];
    for i in 0..BLOCK_LEN {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    outer.finalize().into()
}

/// RFC 5869 HKDF-SHA256 (extract-then-expand) filling `out`.
///
/// # Panics
/// Panics if `out.len() > 255 * 32` (8,160 bytes), which is RFC 5869's maximum output length.
pub fn hkdf_sha256(salt: &[u8], ikm: &[u8], info: &[u8], out: &mut [u8]) {
    assert!(
        out.len() <= 255 * HASH_LEN,
        "HKDF-SHA256 output length {} exceeds RFC 5869 limit",
        out.len()
    );
    let effective_salt = if salt.is_empty() {
        &[0u8; HASH_LEN][..]
    } else {
        salt
    };
    let prk = hmac_sha256(effective_salt, ikm);

    let mut prev: Option<[u8; HASH_LEN]> = None;
    let mut counter: u8 = 1;
    for chunk in out.chunks_mut(HASH_LEN) {
        let mut msg = Vec::with_capacity(HASH_LEN + info.len() + 1);
        if let Some(p) = prev {
            msg.extend_from_slice(&p);
        }
        msg.extend_from_slice(info);
        msg.push(counter);
        let t = hmac_sha256(&prk, &msg);
        chunk.copy_from_slice(&t[..chunk.len()]);
        prev = Some(t);
        counter = counter.wrapping_add(1);
    }
}

/// Normalize a relay URL for HKDF domain separation (trimmed, trailing `/` stripped).
fn normalize_relay_url(relay_url: &str) -> String {
    let trimmed = relay_url.trim().trim_end_matches('/');
    if let Some((scheme_host, rest)) = trimmed.split_once("://") {
        let scheme = scheme_host.to_ascii_lowercase();
        if let Some((host, path)) = rest.split_once('/') {
            format!("{scheme}://{}/{path}", host.to_ascii_lowercase())
        } else {
            format!("{scheme}://{}", rest.to_ascii_lowercase())
        }
    } else {
        trimmed.to_ascii_lowercase()
    }
}

/// Derive a relay-scoped machine identifier from a local `daemon_id` and `relay_url` using
/// HKDF-SHA256 (#169 §C item 2).
///
/// Two relays never see the same identifier for one daemon, and the raw `daemon_id` never leaves
/// the machine verbatim.
#[must_use]
pub fn derive_relay_machine_id(daemon_id: &str, relay_url: &str) -> String {
    let normalized = normalize_relay_url(relay_url);
    let mut okm = [0u8; 16];
    hkdf_sha256(
        b"cadre-daemon-relay-id-v1",
        daemon_id.as_bytes(),
        normalized.as_bytes(),
        &mut okm,
    );
    format!("dm-{}", hex_encode(&okm))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex_decode(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }

    #[test]
    fn hkdf_sha256_matches_rfc5869_test_case_1() {
        let ikm = hex_decode("0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b");
        let salt = hex_decode("000102030405060708090a0b0c");
        let info = hex_decode("f0f1f2f3f4f5f6f7f8f9");
        let mut okm = [0u8; 42];
        hkdf_sha256(&salt, &ikm, &info, &mut okm);
        assert_eq!(
            hex_encode(&okm),
            "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865"
        );
    }

    #[test]
    fn derive_relay_machine_id_is_domain_separated_and_never_verbatim() {
        let daemon_id = "daemon-secret-uuid-1234";
        let a = derive_relay_machine_id(daemon_id, "https://relay-a.example.com/");
        let a_no_slash = derive_relay_machine_id(daemon_id, "HTTPS://RELAY-A.EXAMPLE.COM");
        let b = derive_relay_machine_id(daemon_id, "https://relay-b.example.com");

        assert_eq!(a, a_no_slash, "URL normalization should match");
        assert_ne!(a, b, "distinct relays must derive distinct IDs");
        assert!(a.starts_with("dm-") && a.len() == 35);
        assert!(!a.contains(daemon_id));
    }

    #[test]
    fn sha256_hex_matches_known_vector() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
