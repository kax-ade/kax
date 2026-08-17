//! The Rust half of the bidirectional fence.
//!
//! This file is a deliberate, near-line-for-line mirror of
//! `packages/crypto/src/vectors/golden-vectors.test.ts`, asserting the *same* frozen values
//! against the Rust implementation. It is a mirror rather than a re-imagining because the value
//! of a golden-vector suite is entirely in the "same": a Rust-shaped rewrite that tests
//! adjacent properties proves the Rust is self-consistent, which is not the question.
//!
//! **WHEN A TEST HERE FAILS, DO NOT TOUCH THE FIXTURE.** The vectors describe bytes that already
//! exist — encrypted archive chunks in object storage, `ArchiveKeyWrap` rows,
//! `User.recoveryCodeWrap`, guardian/org Shamir shares, and 64-byte secret keys in `~/.cadre`
//! and `localStorage`. A red test here means the Rust port cannot read data the TypeScript
//! wrote, i.e. the port is wrong. The fixture is not editable from this side at all: it is
//! parsed out of the TypeScript source (see `cadre_crypto::vectors`), so "fixing" it would mean
//! editing the TypeScript package, which is exactly the review a format change should require.
//!
//! What this file proves: **TS → Rust**. Rust reproduces and can read everything TypeScript
//! recorded. The other direction — TypeScript can read what Rust produces — is proved by
//! `src/bin/emit_vectors.rs` plus `vectors/verify-rust-vectors.mjs`. Neither alone is enough:
//! two implementations that agree on a recorded corpus can still disagree on fresh output (a
//! swapped tag position would be caught here, but a *nonce-derivation* difference or an RNG
//! range difference would not).

use cadre_crypto::codec::{b64_decode, b64_encode, hex_decode, hex_encode};
use cadre_crypto::vectors::{golden_vectors, GoldenVectors};
use cadre_crypto::{
    box_open, box_seal_with_nonce, combine_shares, convert_public_key, convert_secret_key,
    derive_recovery_key, open_with_recovery_code, recovery_code_from_bytes,
    seal_with_recovery_code_parts, secretbox_open, secretbox_open_bytes, secretbox_seal_with_nonce,
    sign_detached, signing_key_pair_from_seed, split_shares, verify_detached, RecoveryCodeWrap,
    Sealed,
};

// ── helpers ───────────────────────────────────────────────────────────────────────────────────

fn vectors() -> GoldenVectors {
    golden_vectors()
}

/// The fixture records seeds/nonces as hex; every use needs a fixed-size array.
fn hex32(hex: &str) -> [u8; 32] {
    hex_decode(hex).expect("hex").try_into().expect("32 bytes")
}

fn nonce24(b64: &str) -> [u8; 24] {
    b64_decode(b64)
        .expect("base64")
        .try_into()
        .expect("24 bytes")
}

/// All k-sized subsets, by index — the TypeScript suite's `combinations`.
fn combinations<T: Clone>(items: &[T], k: usize) -> Vec<Vec<T>> {
    if k == 0 {
        return vec![vec![]];
    }
    if items.len() < k {
        return vec![];
    }
    let (head, rest) = items.split_first().expect("non-empty");
    let mut out: Vec<Vec<T>> = combinations(rest, k - 1)
        .into_iter()
        .map(|mut tail| {
            tail.insert(0, head.clone());
            tail
        })
        .collect();
    out.extend(combinations(rest, k));
    out
}

// ── fixture integrity ─────────────────────────────────────────────────────────────────────────

#[test]
fn fixture_uses_a_distinct_nonce_everywhere() {
    // A fixture must not model nonce reuse; if it did, a port that reused nonces would pass.
    let v = vectors();
    let mut nonces = vec![
        v.secretbox.nonce_b64.clone(),
        v.box_.nonce_b64.clone(),
        v.recovery_code.wrap.nonce.clone(),
        v.archive.recovery_code_wrap.nonce.clone(),
    ];
    for epoch in &v.archive.epochs {
        nonces.push(epoch.wrap.nonce.clone());
        for chunk in &epoch.chunks {
            nonces.push(chunk.nonce.clone());
        }
    }
    let unique: std::collections::BTreeSet<_> = nonces.iter().collect();
    assert_eq!(unique.len(), nonces.len());
}

#[test]
fn fixture_records_the_dependency_versions_this_port_targets() {
    // The TypeScript suite compares `recordedAgainst` to its installed `node_modules`. Rust has
    // no equivalent to compare against, so instead pin the *expectation*: these are the
    // implementations whose behaviour was read to write this crate. A bump on the TypeScript
    // side changes this map, fails here, and forces someone to re-read the diff — which is the
    // whole mechanism by which a silent upstream format change gets noticed.
    let v = vectors();
    let recorded = &v.meta.recorded_against;
    assert_eq!(recorded.get("tweetnacl").map(String::as_str), Some("1.0.3"));
    assert_eq!(recorded.get("ed2curve").map(String::as_str), Some("0.3.0"));
    assert_eq!(
        recorded.get("hash-wasm").map(String::as_str),
        Some("4.12.0")
    );
    assert_eq!(
        recorded.get("shamir-secret-sharing").map(String::as_str),
        Some("0.0.4")
    );
}

// ── §4.3.1 (7) base64 ─────────────────────────────────────────────────────────────────────────

#[test]
fn base64_encodes_every_recorded_case_exactly() {
    for case in &vectors().base64 {
        assert_eq!(
            b64_encode(&hex_decode(&case.input_hex).unwrap()),
            case.b64,
            "{}",
            case.label
        );
    }
}

#[test]
fn base64_decodes_every_recorded_string_back_to_its_input_bytes() {
    for case in &vectors().base64 {
        assert_eq!(
            hex_encode(&b64_decode(&case.b64).unwrap()),
            case.input_hex,
            "{}",
            case.label
        );
    }
}

#[test]
fn base64_round_trips_the_full_byte_range_with_the_standard_alphabet() {
    let full: Vec<u8> = (0..=255u8).collect();
    let encoded = b64_encode(&full);
    assert_eq!(b64_decode(&encoded).unwrap(), full);

    let v = vectors();
    let recorded = v
        .base64
        .iter()
        .find(|c| c.label.starts_with("full byte range"))
        .expect("full byte range case");
    assert_eq!(encoded, recorded.b64);
    // Standard alphabet, not base64url.
    assert!(encoded.contains('+') || encoded.contains('/'));
    assert!(!encoded.contains('-') && !encoded.contains('_'));
}

#[test]
fn base64_is_padded_so_every_length_is_a_multiple_of_four() {
    for case in &vectors().base64 {
        assert_eq!(case.b64.len() % 4, 0, "{}", case.label);
    }
}

// ── §4.3.1 (1) ed25519 ────────────────────────────────────────────────────────────────────────

#[test]
fn ed25519_derives_the_exact_keypair_from_the_recorded_seed() {
    let v = vectors();
    let pair = signing_key_pair_from_seed(&hex32(&v.ed25519.seed_hex));
    assert_eq!(pair.public_key, v.ed25519.public_key_b64);
    assert_eq!(pair.secret_key, v.ed25519.secret_key_b64);
}

#[test]
fn ed25519_secret_key_is_64_bytes_of_seed_then_public_key() {
    // The assertion a 32-byte-seed API would get wrong. Every secretKey in ~/.cadre and
    // localStorage is the 64-byte concatenation.
    let v = vectors();
    let secret = b64_decode(&v.ed25519.secret_key_b64).unwrap();
    let public = b64_decode(&v.ed25519.public_key_b64).unwrap();
    assert_eq!(secret.len(), 64);
    assert_eq!(public.len(), 32);
    assert_eq!(hex_encode(&secret[..32]), v.ed25519.seed_hex);
    assert_eq!(b64_encode(&secret[32..]), v.ed25519.public_key_b64);
}

#[test]
fn ed25519_rejects_the_bare_32_byte_seed_as_a_secret_key() {
    let v = vectors();
    assert!(sign_detached(&v.ed25519.message_b64, &v.convert.seed_only_b64).is_err());
}

#[test]
fn ed25519_produces_the_exact_deterministic_detached_signature() {
    let v = vectors();
    assert_eq!(
        b64_encode(v.ed25519.message_utf8.as_bytes()),
        v.ed25519.message_b64
    );
    let signature = sign_detached(&v.ed25519.message_b64, &v.ed25519.secret_key_b64).unwrap();
    assert_eq!(signature, v.ed25519.signature_b64);
    assert_eq!(b64_decode(&signature).unwrap().len(), 64);
    assert!(verify_detached(
        &v.ed25519.message_b64,
        &v.ed25519.signature_b64,
        &v.ed25519.public_key_b64
    ));
}

#[test]
fn ed25519_verification_fails_on_a_one_bit_perturbation() {
    let v = vectors();
    let mut tampered = b64_decode(&v.ed25519.signature_b64).unwrap();
    tampered[0] ^= 0x01;
    assert!(!verify_detached(
        &v.ed25519.message_b64,
        &b64_encode(&tampered),
        &v.ed25519.public_key_b64
    ));
}

#[test]
fn symmetric_key_is_the_recorded_stream_verbatim() {
    // `generateSymmetricKey()` is `b64(randomBytes(32))` — nothing derived. Asserting it against
    // the stream is what pins the *budget* (32 bytes, not 24 or 64); a port that drew a
    // different number of bytes would shift every subsequent value in a shared stream.
    let v = vectors();
    let stream = hex_decode(&v.symmetric_key.prng_hex).unwrap();
    assert_eq!(b64_encode(&stream), v.symmetric_key.key_b64);
    assert_eq!(b64_decode(&v.symmetric_key.key_b64).unwrap().len(), 32);
}

// ── §4.3.1 (4) ed25519 → curve25519 ───────────────────────────────────────────────────────────

#[test]
fn convert_produces_the_exact_recorded_curve_keys() {
    let v = vectors();
    assert_eq!(
        convert_public_key(&v.convert.ed_public_key_b64).as_deref(),
        Some(v.convert.curve_public_key_b64.as_str())
    );
    assert_eq!(
        convert_secret_key(&v.convert.ed_secret_key_b64).unwrap(),
        v.convert.curve_secret_key_b64
    );
    assert_eq!(
        b64_decode(&v.convert.curve_public_key_b64).unwrap().len(),
        32
    );
    assert_eq!(
        b64_decode(&v.convert.curve_secret_key_b64).unwrap().len(),
        32
    );
}

#[test]
fn convert_secret_key_hashes_only_the_first_32_bytes() {
    let v = vectors();
    assert_eq!(
        convert_secret_key(&v.convert.seed_only_b64).unwrap(),
        v.convert.seed_only_curve_secret_key_b64
    );
    assert_eq!(
        v.convert.seed_only_curve_secret_key_b64,
        v.convert.curve_secret_key_b64
    );
}

#[test]
fn convert_secret_key_matches_clamped_sha512_of_the_seed() {
    // Computed independently of the implementation, from the pinned clamping convention. This is
    // the documented divergence point: `x25519-dalek` clamps inside the scalar multiply, so an
    // implementation that skipped the clamp here would still interoperate for encryption while
    // storing bytes that do not match any persisted `curveSecretKey`.
    use sha2::{Digest, Sha512};
    let v = vectors();
    let mut digest: [u8; 64] = Sha512::digest(hex_decode(&v.ed25519.seed_hex).unwrap()).into();
    digest[0] &= 248;
    digest[31] &= 127;
    digest[31] |= 64;
    assert_eq!(b64_encode(&digest[..32]), v.convert.curve_secret_key_b64);
}

#[test]
fn convert_public_key_reproduces_the_exact_accept_reject_boundary() {
    for case in &vectors().convert.public_key_cases {
        let input = b64_encode(&hex_decode(&case.input_hex).unwrap());
        assert_eq!(
            convert_public_key(&input),
            case.output_b64,
            "{}",
            case.label
        );
    }
}

#[test]
fn convert_public_key_refuses_small_order_points_not_merely_off_curve_ones() {
    // The ed25519 identity (y = 1) is a *valid* curve point that maps to the all-zero
    // curve25519 key; a box sealed to it is openable by an unrelated third party because the
    // shared secret does not depend on either secret. Recipient keys arrive from outside, so
    // this rejection is a security boundary, not input validation.
    for (label, y) in [("identity (y = 1)", 1u8), ("y = 0", 0u8)] {
        let mut point = [0u8; 32];
        point[0] = y;
        assert_eq!(convert_public_key(&b64_encode(&point)), None, "{label}");
    }
}

#[test]
fn convert_still_accepts_ordinary_signing_keys_and_they_still_carry_a_secret() {
    let key_pair = signing_key_pair_from_seed(&[0x2au8; 32]);
    let curve = convert_public_key(&key_pair.public_key).expect("ordinary key accepted");

    let message = b64_encode(&[7u8; 32]);
    let sender = signing_key_pair_from_seed(&[0x3bu8; 32]);
    let sealed = box_seal_with_nonce(
        &message,
        &curve,
        &convert_secret_key(&sender.secret_key).unwrap(),
        &[0x5cu8; 24],
    )
    .unwrap();
    assert_eq!(
        box_open(
            &sealed,
            &convert_public_key(&sender.public_key).unwrap(),
            &convert_secret_key(&key_pair.secret_key).unwrap()
        )
        .as_deref(),
        Some(message.as_str())
    );

    let unrelated = signing_key_pair_from_seed(&[0x4du8; 32]);
    assert!(box_open(
        &sealed,
        &curve,
        &convert_secret_key(&unrelated.secret_key).unwrap()
    )
    .is_none());
}

#[test]
fn convert_public_key_returns_none_never_panics_for_the_rejected_points() {
    let v = vectors();
    let rejected: Vec<_> = v
        .convert
        .public_key_cases
        .iter()
        .filter(|c| c.output_b64.is_none())
        .collect();
    assert!(!rejected.is_empty());
    for case in rejected {
        let input = b64_encode(&hex_decode(&case.input_hex).unwrap());
        assert!(convert_public_key(&input).is_none(), "{}", case.label);
    }
}

// ── §4.3.1 (2) secretbox ──────────────────────────────────────────────────────────────────────

#[test]
fn secretbox_seals_to_the_exact_recorded_ciphertext() {
    let v = vectors();
    let sealed = secretbox_seal_with_nonce(
        &v.secretbox.plaintext_utf8,
        &v.secretbox.key_b64,
        &nonce24(&v.secretbox.nonce_b64),
    )
    .unwrap();
    assert_eq!(sealed.nonce, v.secretbox.nonce_b64);
    assert_eq!(sealed.ciphertext, v.secretbox.ciphertext_b64);
}

#[test]
fn secretbox_framing_is_24_byte_nonce_and_16_bytes_of_overhead() {
    let v = vectors();
    assert_eq!(b64_decode(&v.secretbox.nonce_b64).unwrap().len(), 24);
    assert_eq!(b64_decode(&v.secretbox.key_b64).unwrap().len(), 32);
    assert_eq!(
        b64_decode(&v.secretbox.ciphertext_b64).unwrap().len(),
        v.secretbox.plaintext_utf8.len() + 16
    );
}

#[test]
fn secretbox_opens_the_recorded_ciphertext_to_the_exact_plaintext() {
    let v = vectors();
    assert_eq!(
        secretbox_open(
            &Sealed {
                nonce: v.secretbox.nonce_b64.clone(),
                ciphertext: v.secretbox.ciphertext_b64.clone(),
            },
            &v.secretbox.key_b64
        )
        .as_deref(),
        Some(v.secretbox.plaintext_utf8.as_str())
    );
}

#[test]
fn secretbox_returns_none_for_tampered_truncated_wrong_key_and_wrong_nonce() {
    let v = vectors();
    let open = |ciphertext: &str, nonce: &str, key: &str| {
        secretbox_open(
            &Sealed {
                nonce: nonce.to_string(),
                ciphertext: ciphertext.to_string(),
            },
            key,
        )
    };
    assert!(open(
        &v.secretbox.tamper.flipped_ciphertext_b64,
        &v.secretbox.nonce_b64,
        &v.secretbox.key_b64
    )
    .is_none());
    assert!(open(
        &v.secretbox.tamper.truncated_ciphertext_b64,
        &v.secretbox.nonce_b64,
        &v.secretbox.key_b64
    )
    .is_none());
    assert!(open(
        &v.secretbox.ciphertext_b64,
        &v.secretbox.nonce_b64,
        &v.secretbox.tamper.wrong_key_b64
    )
    .is_none());

    let mut wrong_nonce = b64_decode(&v.secretbox.nonce_b64).unwrap();
    wrong_nonce[0] ^= 0x01;
    assert!(open(
        &v.secretbox.ciphertext_b64,
        &b64_encode(&wrong_nonce),
        &v.secretbox.key_b64
    )
    .is_none());
}

// ── §4.3.1 (3) box ────────────────────────────────────────────────────────────────────────────

#[test]
fn box_rederives_both_recorded_keypairs_from_their_seeds() {
    let v = vectors();
    let sender = signing_key_pair_from_seed(&hex32(&v.box_.sender_seed_hex));
    let recipient = signing_key_pair_from_seed(&hex32(&v.box_.recipient_seed_hex));
    assert_eq!(sender.public_key, v.box_.sender_ed_public_key_b64);
    assert_eq!(recipient.public_key, v.box_.recipient_ed_public_key_b64);
    assert_eq!(
        convert_public_key(&sender.public_key).as_deref(),
        Some(v.box_.sender_curve_public_key_b64.as_str())
    );
    assert_eq!(
        convert_public_key(&recipient.public_key).as_deref(),
        Some(v.box_.recipient_curve_public_key_b64.as_str())
    );
    assert_eq!(
        convert_secret_key(&sender.secret_key).unwrap(),
        v.box_.sender_curve_secret_key_b64
    );
    assert_eq!(
        convert_secret_key(&recipient.secret_key).unwrap(),
        v.box_.recipient_curve_secret_key_b64
    );
}

#[test]
fn box_seals_to_the_exact_recorded_ciphertext() {
    let v = vectors();
    let sealed = box_seal_with_nonce(
        &v.box_.message_b64,
        &v.box_.recipient_curve_public_key_b64,
        &v.box_.sender_curve_secret_key_b64,
        &nonce24(&v.box_.nonce_b64),
    )
    .unwrap();
    assert_eq!(sealed.nonce, v.box_.nonce_b64);
    assert_eq!(sealed.ciphertext, v.box_.ciphertext_b64);
    assert_eq!(
        b64_decode(&v.box_.ciphertext_b64).unwrap().len(),
        b64_decode(&v.box_.message_b64).unwrap().len() + 16
    );
}

#[test]
fn box_opens_the_recorded_ciphertext_with_the_recipients_curve_secret() {
    let v = vectors();
    assert_eq!(
        box_open(
            &Sealed {
                nonce: v.box_.nonce_b64.clone(),
                ciphertext: v.box_.ciphertext_b64.clone(),
            },
            &v.box_.sender_curve_public_key_b64,
            &v.box_.recipient_curve_secret_key_b64,
        )
        .as_deref(),
        Some(v.box_.message_b64.as_str())
    );
}

#[test]
fn box_returns_none_for_a_strangers_key_and_a_swapped_sender_key() {
    let v = vectors();
    let sealed = Sealed {
        nonce: v.box_.nonce_b64.clone(),
        ciphertext: v.box_.ciphertext_b64.clone(),
    };
    let stranger = signing_key_pair_from_seed(&[0x77u8; 32]);
    assert!(box_open(
        &sealed,
        &v.box_.sender_curve_public_key_b64,
        &convert_secret_key(&stranger.secret_key).unwrap(),
    )
    .is_none());
    // Recipient's own public key in the sender slot: X25519 is symmetric, so this yields a
    // *different* shared secret rather than the same one, and must not open.
    assert!(box_open(
        &sealed,
        &v.box_.recipient_curve_public_key_b64,
        &v.box_.recipient_curve_secret_key_b64,
    )
    .is_none());
}

// ── §4.3.1 (5) argon2id ───────────────────────────────────────────────────────────────────────

#[test]
fn argon2id_derives_the_exact_32_byte_key_from_the_recorded_code_and_salt() {
    let v = vectors();
    let key = derive_recovery_key(&v.argon2id.code, &v.argon2id.salt_b64).unwrap();
    assert_eq!(key, v.argon2id.key_b64);
    assert_eq!(b64_decode(&key).unwrap().len(), 32);
    assert_eq!(b64_decode(&v.argon2id.salt_b64).unwrap().len(), 16);
}

#[test]
fn argon2id_strips_dashes_and_only_dashes() {
    let v = vectors();
    assert_eq!(
        v.argon2id.password_actually_hashed,
        v.argon2id.code.replace('-', "")
    );
    assert_eq!(
        derive_recovery_key(&v.argon2id.password_actually_hashed, &v.argon2id.salt_b64).unwrap(),
        v.argon2id.key_b64
    );
    assert_ne!(
        derive_recovery_key(&format!("{}X", v.argon2id.code), &v.argon2id.salt_b64).unwrap(),
        v.argon2id.key_b64
    );
}

#[test]
fn argon2id_uses_exactly_the_recorded_parameters() {
    // The TypeScript suite re-derives the key by calling `hash-wasm` directly with the recorded
    // params, to catch the wrapper's params drifting. Rust has no second Argon2 implementation
    // to call, so instead assert the recorded params equal the constants this crate compiles in
    // — and rely on the exact-key assertion above to prove those constants are the ones
    // `hash-wasm` used.
    let v = vectors();
    assert_eq!(v.argon2id.params.parallelism, 1);
    assert_eq!(v.argon2id.params.iterations, 3);
    assert_eq!(v.argon2id.params.memory_size, 65536);
    assert_eq!(v.argon2id.params.hash_length, 32);
    assert_eq!(v.argon2id.params.algorithm, "argon2id");
}

#[test]
fn argon2id_is_salt_dependent() {
    let v = vectors();
    let other_salt = b64_encode(&[0x01u8; 16]);
    assert_ne!(
        derive_recovery_key(&v.argon2id.code, &other_salt).unwrap(),
        v.argon2id.key_b64
    );
}

// ── recovery codes and wraps ──────────────────────────────────────────────────────────────────

#[test]
fn recovery_codes_map_prng_bytes_to_characters_exactly_as_recorded() {
    let v = vectors();
    assert_eq!(v.recovery_code.alphabet.len(), 32);
    for case in &v.recovery_code.code_cases {
        let bytes: [u8; 16] = hex_decode(&case.prng_hex).unwrap().try_into().unwrap();
        let code = recovery_code_from_bytes(&bytes);
        assert_eq!(code, case.code, "{}", case.label);
        // Shape: four groups of four, uppercase, no ambiguous glyphs.
        let groups: Vec<&str> = code.split('-').collect();
        assert_eq!(groups.len(), 4, "{}", case.label);
        assert!(groups.iter().all(|group| group.len() == 4
            && group
                .bytes()
                .all(|byte| v.recovery_code.alphabet.as_bytes().contains(&byte))));
    }
}

#[test]
fn recovery_wrap_seals_a_secret_to_the_exact_recorded_bytes() {
    let v = vectors();
    // The fixture's 40-byte stream is 16 bytes of salt followed by 24 of nonce; the split point
    // is part of the format, because swapping the two changes both stored fields.
    let stream = hex_decode(&v.recovery_code.wrap.prng_hex).unwrap();
    assert_eq!(stream.len(), 40);
    let salt: [u8; 16] = stream[..16].try_into().unwrap();
    let nonce: [u8; 24] = stream[16..].try_into().unwrap();

    let wrap = seal_with_recovery_code_parts(
        &v.recovery_code.wrap.secret_b64,
        &v.recovery_code.wrap.code,
        &salt,
        &nonce,
    )
    .unwrap();
    assert_eq!(wrap.salt, v.recovery_code.wrap.salt);
    assert_eq!(wrap.nonce, v.recovery_code.wrap.nonce);
    assert_eq!(wrap.ciphertext, v.recovery_code.wrap.ciphertext);
}

#[test]
fn recovery_wrap_opens_with_the_right_code_and_refuses_the_wrong_one() {
    let v = vectors();
    let wrap = RecoveryCodeWrap {
        salt: v.recovery_code.wrap.salt.clone(),
        nonce: v.recovery_code.wrap.nonce.clone(),
        ciphertext: v.recovery_code.wrap.ciphertext.clone(),
    };
    assert_eq!(
        open_with_recovery_code(&wrap, &v.recovery_code.wrap.code).as_deref(),
        Some(v.recovery_code.wrap.secret_b64.as_str())
    );
    // Dashes are cosmetic on the way in.
    assert_eq!(
        open_with_recovery_code(&wrap, &v.recovery_code.wrap.code.replace('-', "")).as_deref(),
        Some(v.recovery_code.wrap.secret_b64.as_str())
    );
    assert!(open_with_recovery_code(&wrap, "AAAA-BBBB-CCCC-DDDD").is_none());
}

// ── §4.3.1 (6) Shamir: interchange against shares JavaScript produced ─────────────────────────

#[test]
fn shamir_share_framing_is_secret_length_plus_one_index_byte() {
    let v = vectors();
    for set in [&v.shamir.set2of3, &v.shamir.set3of5] {
        assert_eq!(set.shares_b64.len(), set.total);
        let mut indices = std::collections::BTreeSet::new();
        for share in &set.shares_b64 {
            let bytes = b64_decode(share).unwrap();
            assert_eq!(bytes.len(), v.shamir.share_length);
            assert_eq!(
                bytes.len(),
                b64_decode(&v.shamir.secret_b64).unwrap().len() + 1
            );
            // The index is the LAST byte. If Rust read it from the front, the sets below would
            // still "combine" — to the wrong secret — so this is the assertion that catches a
            // reversed convention before the reconstruction ones do.
            indices.insert(*bytes.last().unwrap());
        }
        assert_eq!(indices.len(), set.total);
        assert!(!indices.contains(&0), "x = 0 is the secret itself");
    }
}

#[test]
fn shamir_reconstructs_from_every_threshold_subset_of_the_recorded_2_of_3_set() {
    // THE interchange test. These shares were produced by `shamir-secret-sharing@0.0.4` in
    // JavaScript and frozen; they stand in for guardian shares already sealed to devices. If
    // this fails, guardians cannot recover archives through the Rust engine.
    let v = vectors();
    for subset in combinations(&v.shamir.set2of3.shares_b64, v.shamir.set2of3.threshold) {
        assert_eq!(combine_shares(&subset).unwrap(), v.shamir.secret_b64);
    }
}

#[test]
fn shamir_reconstructs_from_every_threshold_subset_of_the_recorded_3_of_5_set() {
    let v = vectors();
    let subsets = combinations(&v.shamir.set3of5.shares_b64, v.shamir.set3of5.threshold);
    assert_eq!(subsets.len(), 10);
    for subset in subsets {
        assert_eq!(combine_shares(&subset).unwrap(), v.shamir.secret_b64);
    }
}

#[test]
fn shamir_does_not_reconstruct_from_a_threshold_minus_one_subset() {
    let v = vectors();
    let mut short = combinations(&v.shamir.set2of3.shares_b64, v.shamir.set2of3.threshold - 1);
    short.extend(combinations(
        &v.shamir.set3of5.shares_b64,
        v.shamir.set3of5.threshold - 1,
    ));
    for subset in short {
        // GF(256) interpolation always yields *something*; it must not be the secret. (That it
        // yields something rather than an error is a defect in the share format, recorded in
        // `src/shamir.rs`; it is inherited on purpose.)
        if let Ok(recovered) = combine_shares(&subset) {
            assert_ne!(recovered, v.shamir.secret_b64);
        }
    }
}

#[test]
fn shamir_shares_rust_produces_have_the_same_framing() {
    // Not interchange (the TypeScript side of that lives in `verify-rust-vectors.mjs`), but it
    // catches a Rust-only framing regression without needing Node.
    let v = vectors();
    let shares = split_shares(&v.shamir.secret_b64, 3, 5).unwrap();
    assert_eq!(shares.len(), 5);
    for share in &shares {
        assert_eq!(b64_decode(share).unwrap().len(), v.shamir.share_length);
    }
    for subset in combinations(&shares, 3) {
        assert_eq!(combine_shares(&subset).unwrap(), v.shamir.secret_b64);
    }
}

// ── §4.3.1 (8) end-to-end archive ─────────────────────────────────────────────────────────────

#[test]
fn archive_rederives_the_owner_identity_from_its_seed() {
    let v = vectors();
    let owner = signing_key_pair_from_seed(&hex32(&v.archive.owner.seed_hex));
    assert_eq!(owner.public_key, v.archive.owner.public_key_b64);
    assert_eq!(owner.secret_key, v.archive.owner.secret_key_b64);
}

#[test]
fn archive_write_path_reproduces_every_key_wrap_and_chunk_byte_for_byte() {
    let v = vectors();
    let owner_curve_public =
        convert_public_key(&v.archive.owner.public_key_b64).expect("owner key accepted");

    for epoch in &v.archive.epochs {
        let ephemeral = signing_key_pair_from_seed(&hex32(&epoch.wrap.sender_seed_hex));
        assert_eq!(ephemeral.public_key, epoch.wrap.sender_public_key);

        let wrapped = box_seal_with_nonce(
            &epoch.session_key_b64,
            &owner_curve_public,
            &convert_secret_key(&ephemeral.secret_key).unwrap(),
            &nonce24(&epoch.wrap.nonce),
        )
        .unwrap();
        assert_eq!(wrapped.nonce, epoch.wrap.nonce);
        assert_eq!(wrapped.ciphertext, epoch.wrap.boxed);

        for chunk in &epoch.chunks {
            // The archiver seals `b64(deltaBytes)` — the base64 *string*, not the raw bytes. A
            // port that sealed the raw bytes would produce a ciphertext 25% shorter and be
            // unable to read a single existing chunk.
            let sealed = secretbox_seal_with_nonce(
                &b64_encode(chunk.delta_utf8.as_bytes()),
                &epoch.session_key_b64,
                &nonce24(&chunk.nonce),
            )
            .unwrap();
            assert_eq!(sealed.nonce, chunk.nonce);
            assert_eq!(sealed.ciphertext, chunk.ciphertext);
        }
    }
}

#[test]
fn archive_read_path_unwraps_each_epoch_key_and_reassembles_the_transcript() {
    let v = vectors();
    let owner_curve_secret = convert_secret_key(&v.archive.owner.secret_key_b64).unwrap();

    let mut epochs: Vec<_> = v.archive.epochs.iter().collect();
    epochs.sort_by_key(|epoch| epoch.key_id);

    let mut transcript = Vec::new();
    for epoch in epochs {
        let sender_curve_public =
            convert_public_key(&epoch.wrap.sender_public_key).expect("sender key accepted");
        let session_key = box_open(
            &Sealed {
                nonce: epoch.wrap.nonce.clone(),
                ciphertext: epoch.wrap.boxed.clone(),
            },
            &sender_curve_public,
            &owner_curve_secret,
        )
        .expect("epoch key unwrapped");
        assert_eq!(session_key, epoch.session_key_b64);

        let mut chunks: Vec<_> = epoch.chunks.iter().collect();
        chunks.sort_by_key(|chunk| chunk.index);
        for chunk in chunks {
            let plaintext_b64 = secretbox_open(
                &Sealed {
                    nonce: chunk.nonce.clone(),
                    ciphertext: chunk.ciphertext.clone(),
                },
                &session_key,
            )
            .expect("chunk opened");
            let delta = b64_decode(&plaintext_b64).unwrap();
            assert_eq!(String::from_utf8(delta.clone()).unwrap(), chunk.delta_utf8);
            transcript.extend_from_slice(&delta);
        }
    }

    assert_eq!(
        String::from_utf8(transcript).unwrap(),
        v.archive.expected_jsonl
    );
}

#[test]
fn archive_keeps_key_epochs_cryptographically_separate() {
    let v = vectors();
    let first = &v.archive.epochs[0];
    let second = &v.archive.epochs[1];
    assert_ne!(first.session_key_b64, second.session_key_b64);
    assert!(secretbox_open_bytes(
        &Sealed {
            nonce: second.chunks[0].nonce.clone(),
            ciphertext: second.chunks[0].ciphertext.clone(),
        },
        &first.session_key_b64
    )
    .is_none());
}

#[test]
fn archive_denies_a_non_grantee_the_epoch_keys() {
    let v = vectors();
    let stranger = signing_key_pair_from_seed(&[0x13u8; 32]);
    let epoch = &v.archive.epochs[0];
    let sender_curve_public = convert_public_key(&epoch.wrap.sender_public_key).unwrap();
    assert!(box_open(
        &Sealed {
            nonce: epoch.wrap.nonce.clone(),
            ciphertext: epoch.wrap.boxed.clone(),
        },
        &sender_curve_public,
        &convert_secret_key(&stranger.secret_key).unwrap(),
    )
    .is_none());
}

#[test]
fn archive_recovers_the_owners_64_byte_secret_key_from_the_recorded_recovery_wrap() {
    let v = vectors();
    let wrap = RecoveryCodeWrap {
        salt: v.archive.recovery_code_wrap.salt.clone(),
        nonce: v.archive.recovery_code_wrap.nonce.clone(),
        ciphertext: v.archive.recovery_code_wrap.ciphertext.clone(),
    };
    let recovered = open_with_recovery_code(&wrap, &v.archive.recovery_code_wrap.code)
        .expect("recovery code opens the wrap");
    assert_eq!(recovered, v.archive.owner.secret_key_b64);
    assert_eq!(b64_decode(&recovered).unwrap().len(), 64);
    assert!(open_with_recovery_code(&wrap, "ZZZZ-ZZZZ-ZZZZ-ZZZZ").is_none());
}

// ── refusals: inputs both implementations must reject (issue #144) ────────────────────────────
//
// The mirror of `golden-vectors.test.ts`'s "inputs that must be refused" block. Every other
// section proves Rust can *read* what TypeScript wrote; this one proves the two refuse the same
// things, from the same recorded bytes. Two suites asserting the same expectations from two
// hand-written inputs would only prove that whoever wrote them meant the same thing — the shared
// fixture is what makes it a fact about the implementations.

#[test]
fn refusal_fixture_records_a_key_that_really_is_spliced() {
    let v = vectors();
    let m = &v.refusals.mismatched_secret_key;
    let key = b64_decode(&m.secret_key_b64).unwrap();
    assert_eq!(key.len(), 64);
    assert_eq!(hex_encode(&key[..32]), v.ed25519.seed_hex);
    assert_eq!(b64_encode(&key[32..]), m.actual_public_key_b64);
    assert_ne!(m.actual_public_key_b64, m.expected_public_key_b64);
    assert_eq!(m.expected_public_key_b64, v.ed25519.public_key_b64);
}

#[test]
fn refuses_to_sign_with_the_recorded_mismatched_secret_key() {
    // C1. This crate always refused; the fixture is what pins `@cadre/crypto` to the same answer
    // now that it does too.
    let v = vectors();
    assert_eq!(
        sign_detached(
            &v.ed25519.message_b64,
            &v.refusals.mismatched_secret_key.secret_key_b64,
        ),
        Err(cadre_crypto::CryptoError::SecretKeyMismatch),
    );
}

#[test]
fn refuses_every_recorded_low_order_recipient_key_inside_box_seal_itself() {
    // C7. Sealed to the raw curve key, so this proves the guard holds for a call site that never
    // went through `convert_public_key` — which is the complaint.
    let v = vectors();
    for low_order in &v.refusals.low_order_curve_public_keys {
        assert_eq!(
            box_seal_with_nonce(
                &v.box_.message_b64,
                &low_order.key_b64,
                &v.box_.sender_curve_secret_key_b64,
                &nonce24(&v.box_.nonce_b64),
            ),
            Err(cadre_crypto::CryptoError::LowOrderRecipientKey),
            "{}",
            low_order.label,
        );
    }
}

#[test]
fn refusal_message_text_matches_the_typescript_error_it_mirrors() {
    // The two implementations carry the same wording so a report from either is greppable
    // against the other. Changing one without the other is the drift this catches.
    assert_eq!(
        cadre_crypto::CryptoError::SecretKeyMismatch.to_string(),
        "64-byte secret key's trailing public key does not match its seed",
    );
    assert_eq!(
        cadre_crypto::CryptoError::LowOrderRecipientKey.to_string(),
        "recipient curve25519 public key is low order and cannot carry a secret",
    );
}

#[test]
fn still_seals_to_the_recorded_good_recipient_key() {
    // The negative control: the hardening must not have made a real key unusable, and the box it
    // produces must still be the exact recorded ciphertext.
    let v = vectors();
    let sealed = box_seal_with_nonce(
        &v.box_.message_b64,
        &v.box_.recipient_curve_public_key_b64,
        &v.box_.sender_curve_secret_key_b64,
        &nonce24(&v.box_.nonce_b64),
    )
    .expect("a real recipient key still seals");
    assert_eq!(sealed.ciphertext, v.box_.ciphertext_b64);
}
