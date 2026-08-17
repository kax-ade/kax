//! Emits Rust-produced crypto artefacts for the **TypeScript** to verify.
//!
//! `tests/golden_vectors.rs` proves TS → Rust: Rust reproduces and reads everything the frozen
//! fixture recorded. That is only half a compatibility claim. Two implementations can agree
//! perfectly on a recorded corpus and still disagree on fresh output — a divergent nonce length,
//! a differently-framed share, an off-by-one in an RNG range, a base64 variant used only on the
//! write path. None of those are visible from the read side.
//!
//! So this binary writes two things:
//!
//! * **`replay`** — Rust's re-derivation of every deterministic golden value. The verifier
//!   deep-compares it to `GOLDEN_VECTORS`, which makes the *TypeScript* the judge of Rust's
//!   output rather than Rust judging itself against a fixture it parsed.
//! * **`fresh`** — artefacts sealed/signed/split by Rust using **real OS randomness**, which the
//!   TypeScript must consume: verify the signature, open the boxes, open the recovery wrap,
//!   `combineShares` the Rust-generated share sets, and read a whole two-epoch archive written
//!   by Rust. Nothing here exists in any fixture, so nothing here can be accidentally right.
//!
//! # Usage
//!
//! From `crates/` (so the output lands in the gitignored `target/`):
//!
//! ```text
//! cargo run -p cadre-crypto --bin emit-vectors -- target/rust-vectors.json
//! ```
//!
//! Then hand it to the TypeScript. The verifier imports `@cadre/crypto` by *relative path*, so
//! it must run from a checkout that has `node_modules` installed — which the Rust worktree may
//! not. Both paths are therefore overridable; this is the invocation that was actually run:
//!
//! ```text
//! CADRE_CRYPTO_ENTRY=file:///<repo>/packages/crypto/src/index.ts \
//! CADRE_GOLDEN_VECTORS=file:///<repo>/packages/crypto/src/vectors/golden-vectors.ts \
//!   node_modules/.bin/tsx <worktree>/crates/cadre-crypto/vectors/verify-rust-vectors.mjs \
//!                         <worktree>/crates/target/rust-vectors.json
//! ```
//!
//! `tsx` is needed only because the entry is TypeScript source; pointing `CADRE_CRYPTO_ENTRY` at
//! `packages/crypto/dist/index.js` lets plain `node` run it, at the cost of testing a build that
//! may be stale. See `vectors/verify-rust-vectors.mjs` for the full contract.

use std::collections::BTreeMap;

use cadre_crypto::codec::{b64_decode, b64_encode, hex_decode, hex_encode};
use cadre_crypto::vectors::golden_vectors;
use cadre_crypto::{
    box_seal, box_seal_with_nonce, convert_public_key, convert_secret_key, derive_recovery_key,
    generate_recovery_code, generate_signing_key_pair, generate_symmetric_key,
    recovery_code_from_bytes, seal_with_recovery_code, seal_with_recovery_code_parts,
    secretbox_seal, secretbox_seal_with_nonce, sign_detached, signing_key_pair_from_seed,
    split_shares,
};
use serde_json::{json, Value};

fn hex32(hex: &str) -> [u8; 32] {
    hex_decode(hex).expect("hex").try_into().expect("32 bytes")
}

fn nonce24(b64: &str) -> [u8; 24] {
    b64_decode(b64).expect("b64").try_into().expect("24 bytes")
}

/// Rust's re-derivation of the deterministic half of the fixture.
///
/// Every value here is a *Rust output* for an input the fixture pins. The verifier compares them
/// to `GOLDEN_VECTORS` field by field; a mismatch is a format divergence, not a test bug.
fn replay() -> Value {
    let v = golden_vectors();

    // ── base64 ──
    let base64: Vec<Value> = v
        .base64
        .iter()
        .map(|case| {
            json!({
                "label": case.label,
                "inputHex": case.input_hex,
                "b64": b64_encode(&hex_decode(&case.input_hex).expect("hex")),
            })
        })
        .collect();

    // ── ed25519 ──
    let ed_pair = signing_key_pair_from_seed(&hex32(&v.ed25519.seed_hex));
    let message_b64 = b64_encode(v.ed25519.message_utf8.as_bytes());
    let signature_b64 = sign_detached(&message_b64, &ed_pair.secret_key).expect("sign");

    // ── convert ──
    let public_key_cases: Vec<Value> = v
        .convert
        .public_key_cases
        .iter()
        .map(|case| {
            let input = b64_encode(&hex_decode(&case.input_hex).expect("hex"));
            json!({
                "label": case.label,
                "inputHex": case.input_hex,
                "outputB64": convert_public_key(&input),
            })
        })
        .collect();

    // ── secretbox ──
    let secretbox = secretbox_seal_with_nonce(
        &v.secretbox.plaintext_utf8,
        &v.secretbox.key_b64,
        &nonce24(&v.secretbox.nonce_b64),
    )
    .expect("seal");

    // ── box ──
    let sender = signing_key_pair_from_seed(&hex32(&v.box_.sender_seed_hex));
    let recipient = signing_key_pair_from_seed(&hex32(&v.box_.recipient_seed_hex));
    let sender_curve_public = convert_public_key(&sender.public_key).expect("sender curve pk");
    let recipient_curve_public =
        convert_public_key(&recipient.public_key).expect("recipient curve pk");
    let sender_curve_secret = convert_secret_key(&sender.secret_key).expect("sender curve sk");
    let boxed = box_seal_with_nonce(
        &v.box_.message_b64,
        &recipient_curve_public,
        &sender_curve_secret,
        &nonce24(&v.box_.nonce_b64),
    )
    .expect("box seal");

    // ── recovery codes ──
    let code_cases: Vec<Value> = v
        .recovery_code
        .code_cases
        .iter()
        .map(|case| {
            let bytes: [u8; 16] = hex_decode(&case.prng_hex)
                .expect("hex")
                .try_into()
                .expect("16 bytes");
            json!({
                "label": case.label,
                "prngHex": case.prng_hex,
                "code": recovery_code_from_bytes(&bytes),
            })
        })
        .collect();

    let wrap_stream = hex_decode(&v.recovery_code.wrap.prng_hex).expect("hex");
    let recovery_wrap = seal_with_recovery_code_parts(
        &v.recovery_code.wrap.secret_b64,
        &v.recovery_code.wrap.code,
        &wrap_stream[..16].try_into().expect("16-byte salt"),
        &wrap_stream[16..].try_into().expect("24-byte nonce"),
    )
    .expect("recovery wrap");

    // ── archive ──
    let owner = signing_key_pair_from_seed(&hex32(&v.archive.owner.seed_hex));
    let owner_curve_public = convert_public_key(&owner.public_key).expect("owner curve pk");
    let epochs: Vec<Value> = v
        .archive
        .epochs
        .iter()
        .map(|epoch| {
            let ephemeral = signing_key_pair_from_seed(&hex32(&epoch.wrap.sender_seed_hex));
            let wrapped = box_seal_with_nonce(
                &epoch.session_key_b64,
                &owner_curve_public,
                &convert_secret_key(&ephemeral.secret_key).expect("ephemeral curve sk"),
                &nonce24(&epoch.wrap.nonce),
            )
            .expect("wrap");
            let chunks: Vec<Value> = epoch
                .chunks
                .iter()
                .map(|chunk| {
                    // The archiver seals `b64(deltaBytes)` — the base64 string, not the bytes.
                    let sealed = secretbox_seal_with_nonce(
                        &b64_encode(chunk.delta_utf8.as_bytes()),
                        &epoch.session_key_b64,
                        &nonce24(&chunk.nonce),
                    )
                    .expect("chunk seal");
                    json!({
                        "index": chunk.index,
                        "nonce": sealed.nonce,
                        "ciphertext": sealed.ciphertext,
                    })
                })
                .collect();
            json!({
                "keyId": epoch.key_id,
                "wrap": {
                    "senderPublicKey": ephemeral.public_key,
                    "nonce": wrapped.nonce,
                    "boxed": wrapped.ciphertext,
                },
                "chunks": chunks,
            })
        })
        .collect();

    let archive_salt = b64_decode(&v.archive.recovery_code_wrap.salt).expect("b64");
    let archive_recovery = seal_with_recovery_code_parts(
        &owner.secret_key,
        &v.archive.recovery_code_wrap.code,
        &archive_salt.as_slice().try_into().expect("16-byte salt"),
        &nonce24(&v.archive.recovery_code_wrap.nonce),
    )
    .expect("archive recovery wrap");

    json!({
        "base64": base64,
        "ed25519": {
            "publicKeyB64": ed_pair.public_key,
            "secretKeyB64": ed_pair.secret_key,
            "messageB64": message_b64,
            "signatureB64": signature_b64,
        },
        "symmetricKey": {
            // `generateSymmetricKey()` is the raw stream re-encoded; replaying it pins the
            // 32-byte budget rather than any derivation.
            "keyB64": b64_encode(&hex_decode(&v.symmetric_key.prng_hex).expect("hex")),
        },
        "convert": {
            "curvePublicKeyB64": convert_public_key(&v.convert.ed_public_key_b64),
            "curveSecretKeyB64": convert_secret_key(&v.convert.ed_secret_key_b64).expect("convert sk"),
            "seedOnlyCurveSecretKeyB64": convert_secret_key(&v.convert.seed_only_b64).expect("convert seed"),
            "publicKeyCases": public_key_cases,
        },
        "secretbox": { "nonceB64": secretbox.nonce, "ciphertextB64": secretbox.ciphertext },
        "box": {
            "senderEdPublicKeyB64": sender.public_key,
            "senderCurvePublicKeyB64": sender_curve_public,
            "senderCurveSecretKeyB64": sender_curve_secret,
            "recipientEdPublicKeyB64": recipient.public_key,
            "recipientCurvePublicKeyB64": recipient_curve_public,
            "recipientCurveSecretKeyB64": convert_secret_key(&recipient.secret_key).expect("recipient curve sk"),
            "nonceB64": boxed.nonce,
            "ciphertextB64": boxed.ciphertext,
        },
        "argon2id": {
            "keyB64": derive_recovery_key(&v.argon2id.code, &v.argon2id.salt_b64).expect("argon2id"),
        },
        "recoveryCode": {
            "codeCases": code_cases,
            "wrap": {
                "salt": recovery_wrap.salt,
                "nonce": recovery_wrap.nonce,
                "ciphertext": recovery_wrap.ciphertext,
            },
        },
        "archive": {
            "owner": { "publicKeyB64": owner.public_key, "secretKeyB64": owner.secret_key },
            "epochs": epochs,
            "recoveryCodeWrap": {
                "salt": archive_recovery.salt,
                "nonce": archive_recovery.nonce,
                "ciphertext": archive_recovery.ciphertext,
            },
        },
    })
}

/// A differential probe of `box_seal`'s **recipient-key** accept/reject boundary (issue #144 C7).
///
/// The fixture records seven low-order keys, which pins the intent. This pins the boundary: the
/// same seven plus 128 pseudo-random 32-byte u-coordinates, nearly all of which must be
/// *accepted*, because the failure mode of a low-order guard is not only "lets a hostile key
/// through" but also "refuses ordinary keys" — and the second breaks sealing for real grantees on
/// one implementation only, which is exactly the bidirectional-fence break the #100 review round
/// warned about.
///
/// Unlike the conversion probe, both sides here run the *same* algorithm (clamped scalar × point,
/// reject all-zero), so agreement is expected rather than surprising; what this catches is one
/// side's guard being moved, weakened, or applied to the wrong argument.
fn box_seal_probe(sender_curve_secret_key_b64: &str, message_b64: &str) -> Value {
    // The recorded low-order u-coordinates, plus the same xorshift64* stream the conversion
    // probe uses (a different seed, so the two probe sets are not the same bytes).
    let mut state = 0x1357_9bdf_0246_8aceu64;
    let mut next = move || {
        state ^= state >> 12;
        state ^= state << 25;
        state ^= state >> 27;
        state.wrapping_mul(0x2545_f491_4f6c_dd1d)
    };

    let mut probes: Vec<String> = golden_vectors()
        .refusals
        .low_order_curve_public_keys
        .iter()
        .map(|entry| hex_encode(&b64_decode(&entry.key_b64).expect("base64")))
        .collect();
    for _ in 0..128 {
        let mut bytes = [0u8; 32];
        for chunk in bytes.chunks_mut(8) {
            chunk.copy_from_slice(&next().to_le_bytes());
        }
        probes.push(hex_encode(&bytes));
    }

    Value::Array(
        probes
            .into_iter()
            .map(|input_hex| {
                let key = b64_encode(&hex_decode(&input_hex).expect("hex"));
                let refused = box_seal(message_b64, &key, sender_curve_secret_key_b64).is_err();
                json!({ "recipientKeyHex": input_hex, "refused": refused })
            })
            .collect(),
    )
}

/// A differential probe of `convert_public_key`'s accept/reject boundary.
///
/// The fixture records seven cases. That is enough to pin the *intent* but not the *boundary*:
/// this is the one surface where the two implementations use genuinely different code
/// (`ed2curve`'s hand-rolled `unpackneg` vs `curve25519-dalek`'s `decompress`), where the inputs
/// are attacker-supplied, and where a disagreement is silent — Rust refusing a key the
/// TypeScript accepts means a grant that cannot be created, and the reverse means a grant that
/// should have been refused.
///
/// So: every canonical small-order encoding, the non-canonical `y ∈ {p-1, p, p+1}` region where
/// masking-and-reducing behaviour differs between implementations, and 128 pseudo-random 32-byte
/// strings (about half of which are not on the curve). Generated from a fixed seed so the probe
/// set is stable across runs and reviewable in a diff.
fn convert_probe() -> Value {
    // The eight canonical small-order ed25519 point encodings, plus the three non-canonical `y`
    // values around the field prime. Written as hex because that is how they are published.
    let named: [&str; 11] = [
        "0000000000000000000000000000000000000000000000000000000000000000",
        "0100000000000000000000000000000000000000000000000000000000000000",
        "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
        "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
        "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        // y = p - 1, y = p (≡ 0) and y = p + 1 (≡ 1), canonically encoded with bit 255 clear.
        "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
        "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
        "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
        "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
    ];

    // xorshift64*, so the probe set is reproducible without pulling in an RNG crate. Not
    // cryptographic and does not need to be: these are public inputs to a public function.
    let mut state = 0x2545_f491_4f6c_dd1du64;
    let mut next = move || {
        state ^= state >> 12;
        state ^= state << 25;
        state ^= state >> 27;
        state.wrapping_mul(0x2545_f491_4f6c_dd1d)
    };

    let mut probes: Vec<String> = named.iter().map(|hex| (*hex).to_string()).collect();
    for _ in 0..128 {
        let mut bytes = [0u8; 32];
        for chunk in bytes.chunks_mut(8) {
            chunk.copy_from_slice(&next().to_le_bytes());
        }
        probes.push(hex_encode(&bytes));
    }

    Value::Array(
        probes
            .into_iter()
            .map(|input_hex| {
                let input = b64_encode(&hex_decode(&input_hex).expect("hex"));
                json!({ "inputHex": input_hex, "outputB64": convert_public_key(&input) })
            })
            .collect(),
    )
}

/// Artefacts produced with **real randomness**, for the TypeScript to open.
///
/// Deliberately not derived from the fixture: the point is to exercise the Rust *write* path end
/// to end, including its own nonce/salt/index generation, and hand the result to the other
/// implementation cold.
fn fresh() -> Value {
    // ── identity + signature ──
    let identity = generate_signing_key_pair();
    let message_utf8 = "{\"type\":\"machine.hello\",\"nonce\":\"rust-emitted\"}";
    let message_b64 = b64_encode(message_utf8.as_bytes());
    let signature_b64 = sign_detached(&message_b64, &identity.secret_key).expect("sign");

    // ── secretbox ──
    let symmetric_key = generate_symmetric_key();
    let secretbox_plaintext = "{\"type\":\"session.list\",\"note\":\"héllo ✨ from rust\"}";
    let sealed = secretbox_seal(secretbox_plaintext, &symmetric_key).expect("seal");

    // ── box ──
    let sender = generate_signing_key_pair();
    let recipient = generate_signing_key_pair();
    let boxed_message = generate_symmetric_key();
    let boxed = box_seal(
        &boxed_message,
        &convert_public_key(&recipient.public_key).expect("recipient curve pk"),
        &convert_secret_key(&sender.secret_key).expect("sender curve sk"),
    )
    .expect("box seal");

    // ── recovery wrap ──
    let recovery_code = generate_recovery_code();
    // A 64-byte USK, as in production — the thing `User.recoveryCodeWrap` actually holds.
    let recovery_secret = generate_signing_key_pair().secret_key;
    let recovery_wrap =
        seal_with_recovery_code(&recovery_secret, &recovery_code).expect("recovery wrap");

    // ── Shamir ──
    // The direction the Rust-side tests cannot cover: shares generated by Rust, combined by
    // JavaScript. If the index byte moved, or the field/generator differed, this is where it
    // shows up.
    let shamir_secret = generate_symmetric_key();
    let set2of3 = split_shares(&shamir_secret, 2, 3).expect("split 2/3");
    let set3of5 = split_shares(&shamir_secret, 3, 5).expect("split 3/5");

    // ── a whole archive, written by Rust ──
    let owner = generate_signing_key_pair();
    let owner_curve_public = convert_public_key(&owner.public_key).expect("owner curve pk");
    let deltas: [&[&str]; 2] = [
        &[
            "{\"type\":\"user\",\"uuid\":\"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\",\"text\":\"written by rust\"}\n",
            "{\"type\":\"assistant\",\"uuid\":\"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb\",\"text\":\"hi ✨\"}\n",
        ],
        &[
            "{\"type\":\"user\",\"uuid\":\"cccccccc-cccc-4ccc-8ccc-cccccccccccc\",\"text\":\"after rotation\"}\n",
        ],
    ];
    let mut expected_jsonl = String::new();
    let epochs: Vec<Value> = deltas
        .iter()
        .enumerate()
        .map(|(key_id, epoch_deltas)| {
            let session_key = generate_symmetric_key();
            let ephemeral = generate_signing_key_pair();
            let wrapped = box_seal(
                &session_key,
                &owner_curve_public,
                &convert_secret_key(&ephemeral.secret_key).expect("ephemeral curve sk"),
            )
            .expect("wrap");
            let chunks: Vec<Value> = epoch_deltas
                .iter()
                .enumerate()
                .map(|(index, delta)| {
                    expected_jsonl.push_str(delta);
                    let chunk = secretbox_seal(&b64_encode(delta.as_bytes()), &session_key)
                        .expect("chunk seal");
                    json!({
                        "index": index,
                        "nonce": chunk.nonce,
                        "ciphertext": chunk.ciphertext,
                    })
                })
                .collect();
            json!({
                "keyId": key_id,
                "wrap": {
                    "recipient": "owner",
                    "senderPublicKey": ephemeral.public_key,
                    "nonce": wrapped.nonce,
                    "boxed": wrapped.ciphertext,
                },
                "chunks": chunks,
            })
        })
        .collect();

    json!({
        "identity": {
            "publicKeyB64": identity.public_key,
            "secretKeyB64": identity.secret_key,
            "messageUtf8": message_utf8,
            "messageB64": message_b64,
            "signatureB64": signature_b64,
        },
        "convert": {
            "edPublicKeyB64": identity.public_key,
            "curvePublicKeyB64": convert_public_key(&identity.public_key),
            "edSecretKeyB64": identity.secret_key,
            "curveSecretKeyB64": convert_secret_key(&identity.secret_key).expect("convert sk"),
        },
        "secretbox": {
            "keyB64": symmetric_key,
            "plaintextUtf8": secretbox_plaintext,
            "nonce": sealed.nonce,
            "ciphertext": sealed.ciphertext,
        },
        "box": {
            "senderEdPublicKeyB64": sender.public_key,
            "recipientEdSecretKeyB64": recipient.secret_key,
            "messageB64": boxed_message,
            "nonce": boxed.nonce,
            "ciphertext": boxed.ciphertext,
        },
        "recoveryWrap": {
            "code": recovery_code,
            "secretB64": recovery_secret,
            "salt": recovery_wrap.salt,
            "nonce": recovery_wrap.nonce,
            "ciphertext": recovery_wrap.ciphertext,
        },
        "shamir": {
            "secretB64": shamir_secret,
            "set2of3": { "threshold": 2, "total": 3, "sharesB64": set2of3 },
            "set3of5": { "threshold": 3, "total": 5, "sharesB64": set3of5 },
        },
        "archive": {
            "owner": { "publicKeyB64": owner.public_key, "secretKeyB64": owner.secret_key },
            "epochs": epochs,
            "expectedJsonl": expected_jsonl,
        },
    })
}

fn main() {
    let path = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "rust-vectors.json".to_string());

    let v = golden_vectors();
    let recorded_against: BTreeMap<String, String> = v.meta.recorded_against.clone();

    let document = json!({
        "meta": {
            "producer": "crates/cadre-crypto/src/bin/emit_vectors.rs",
            "fixtureVersion": v.meta.fixture_version,
            // Echoed so the verifier can refuse to compare against a fixture that has since been
            // regenerated against different dependency versions.
            "fixtureRecordedAgainst": recorded_against,
            "note": "`replay` must deep-equal the corresponding GOLDEN_VECTORS fields; `fresh` must be readable by @cadre/crypto.",
        },
        "replay": replay(),
        "fresh": fresh(),
        "convertProbe": convert_probe(),
        "boxSealProbe": box_seal_probe(
            &v.box_.sender_curve_secret_key_b64,
            &v.box_.message_b64,
        ),
    });

    let serialised = serde_json::to_string_pretty(&document).expect("serialise");
    if path == "-" {
        println!("{serialised}");
    } else {
        std::fs::write(&path, format!("{serialised}\n")).expect("write vectors");
        eprintln!("wrote {path}");
        // Cheap self-check, so a broken emitter is not mistaken for a broken verifier.
        eprintln!(
            "  replay categories: {}",
            document["replay"]
                .as_object()
                .map_or(0, serde_json::Map::len)
        );
        eprintln!("  hex helper sanity: {}", hex_encode(&[0x00, 0xff, 0x7f]));
    }
}
