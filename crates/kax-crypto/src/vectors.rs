//! The golden vectors, read **directly out of the TypeScript source**.
//!
//! `packages/crypto/src/vectors/golden-vectors.ts` is `include_str!`-ed at compile time and the
//! object literal is sliced out and parsed as JSON. There is deliberately no transcribed copy
//! of the fixture in this crate: a copy is a thing that drifts, and a drifted copy of a frozen
//! fixture is worse than no fixture, because it turns green while the formats diverge. This is
//! the same trick `regenerate.ts` uses to preserve the recorded Shamir sets across
//! regenerations (`readExistingShamirSets`) — the generated literal is plain JSON by
//! construction, so `JSON.parse` and `serde_json` both read it.
//!
//! Consequences worth knowing:
//!
//! * `cargo build` fails if the TypeScript file is moved or renamed. That is the intended
//!   coupling; the Rust implementation has no independent claim to be correct.
//! * Editing the fixture's *shape* (`types.ts`) breaks this module's structs, which is exactly
//!   the review prompt a format change should trigger.
//! * The structs below use `#[serde(deny_unknown_fields)]` nowhere on purpose: a *new* recorded
//!   category should not break the build, only an incompatible change to an existing one.

use serde::{Deserialize, Serialize};

/// The raw TypeScript fixture, embedded at compile time.
const GOLDEN_VECTORS_TS: &str =
    include_str!("../../../packages/crypto/src/vectors/golden-vectors.ts");

/// Parse the embedded fixture.
///
/// # Panics
/// If the fixture no longer contains a parseable `GOLDEN_VECTORS` literal — which means the
/// oracle is gone, and every parity claim in this crate with it.
#[must_use]
pub fn golden_vectors() -> GoldenVectors {
    const MARKER: &str = "export const GOLDEN_VECTORS: GoldenVectors = ";
    let at = GOLDEN_VECTORS_TS
        .find(MARKER)
        .expect("golden-vectors.ts no longer declares GOLDEN_VECTORS");
    let literal = GOLDEN_VECTORS_TS[at + MARKER.len()..]
        .trim_end()
        .trim_end_matches(';');
    serde_json::from_str(literal).expect("GOLDEN_VECTORS literal is not valid JSON")
}

/// Provenance and the freeze policy. Recorded so a dependency bump is visible.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VectorMeta {
    /// Bumped only when the fixture's shape changes.
    #[serde(rename = "fixtureVersion")]
    pub fixture_version: u32,
    /// Path of the generator script.
    pub generator: String,
    /// Dependency versions the vectors were recorded against.
    #[serde(rename = "recordedAgainst")]
    pub recorded_against: std::collections::BTreeMap<String, String>,
    /// Why regenerating is not the fix.
    #[serde(rename = "freezePolicy")]
    pub freeze_policy: String,
}

/// One base64 codec case.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Base64Case {
    /// Description, used as the assertion label.
    pub label: String,
    /// Input bytes as hex (non-circular — the base64 codec is itself under test).
    #[serde(rename = "inputHex")]
    pub input_hex: String,
    /// Expected `b64(input)`.
    pub b64: String,
}

/// ed25519 identity vectors.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Ed25519Vectors {
    /// The 32-byte seed.
    #[serde(rename = "seedHex")]
    pub seed_hex: String,
    /// 32 bytes.
    #[serde(rename = "publicKeyB64")]
    pub public_key_b64: String,
    /// 64 bytes: `seed ‖ publicKey`.
    #[serde(rename = "secretKeyB64")]
    pub secret_key_b64: String,
    /// The message, as text.
    #[serde(rename = "messageUtf8")]
    pub message_utf8: String,
    /// The message, base64 — `signDetached` takes base64.
    #[serde(rename = "messageB64")]
    pub message_b64: String,
    /// The exact deterministic signature.
    #[serde(rename = "signatureB64")]
    pub signature_b64: String,
}

/// `generateSymmetricKey()` against a fixed stream.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SymmetricKeyVectors {
    /// The 32-byte stream consumed.
    #[serde(rename = "prngHex")]
    pub prng_hex: String,
    /// The resulting key.
    #[serde(rename = "keyB64")]
    pub key_b64: String,
}

/// One `convertPublicKey` accept/reject case.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConvertPublicKeyCase {
    /// Description.
    pub label: String,
    /// Input bytes, hex.
    #[serde(rename = "inputHex")]
    pub input_hex: String,
    /// `null` means the point was refused.
    #[serde(rename = "outputB64")]
    pub output_b64: Option<String>,
}

/// ed25519 → curve25519 vectors.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConvertVectors {
    /// Source ed25519 public key.
    #[serde(rename = "edPublicKeyB64")]
    pub ed_public_key_b64: String,
    /// Converted curve25519 public key.
    #[serde(rename = "curvePublicKeyB64")]
    pub curve_public_key_b64: String,
    /// Source 64-byte ed25519 secret key.
    #[serde(rename = "edSecretKeyB64")]
    pub ed_secret_key_b64: String,
    /// Converted curve25519 secret key.
    #[serde(rename = "curveSecretKeyB64")]
    pub curve_secret_key_b64: String,
    /// The bare 32-byte seed of the same key.
    #[serde(rename = "seedOnlyB64")]
    pub seed_only_b64: String,
    /// Conversion of the seed alone — equal to `curveSecretKeyB64`.
    #[serde(rename = "seedOnlyCurveSecretKeyB64")]
    pub seed_only_curve_secret_key_b64: String,
    /// The accept/reject boundary.
    #[serde(rename = "publicKeyCases")]
    pub public_key_cases: Vec<ConvertPublicKeyCase>,
}

/// The tamper cases a `secretboxOpen` must reject.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SecretboxTamper {
    /// One byte flipped.
    #[serde(rename = "flippedCiphertextB64")]
    pub flipped_ciphertext_b64: String,
    /// Truncated inside the tag.
    #[serde(rename = "truncatedCiphertextB64")]
    pub truncated_ciphertext_b64: String,
    /// A different, valid key.
    #[serde(rename = "wrongKeyB64")]
    pub wrong_key_b64: String,
}

/// secretbox vectors.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SecretboxVectors {
    /// 32-byte key.
    #[serde(rename = "keyB64")]
    pub key_b64: String,
    /// 24-byte nonce.
    #[serde(rename = "nonceB64")]
    pub nonce_b64: String,
    /// The plaintext.
    #[serde(rename = "plaintextUtf8")]
    pub plaintext_utf8: String,
    /// `tag ‖ ciphertext`.
    #[serde(rename = "ciphertextB64")]
    pub ciphertext_b64: String,
    /// Failure cases.
    pub tamper: SecretboxTamper,
}

/// box vectors.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BoxVectors {
    /// Sender seed.
    #[serde(rename = "senderSeedHex")]
    pub sender_seed_hex: String,
    /// Recipient seed.
    #[serde(rename = "recipientSeedHex")]
    pub recipient_seed_hex: String,
    /// Sender ed25519 public key.
    #[serde(rename = "senderEdPublicKeyB64")]
    pub sender_ed_public_key_b64: String,
    /// Sender curve25519 public key.
    #[serde(rename = "senderCurvePublicKeyB64")]
    pub sender_curve_public_key_b64: String,
    /// Sender curve25519 secret key.
    #[serde(rename = "senderCurveSecretKeyB64")]
    pub sender_curve_secret_key_b64: String,
    /// Recipient ed25519 public key.
    #[serde(rename = "recipientEdPublicKeyB64")]
    pub recipient_ed_public_key_b64: String,
    /// Recipient curve25519 public key.
    #[serde(rename = "recipientCurvePublicKeyB64")]
    pub recipient_curve_public_key_b64: String,
    /// Recipient curve25519 secret key.
    #[serde(rename = "recipientCurveSecretKeyB64")]
    pub recipient_curve_secret_key_b64: String,
    /// 24-byte nonce.
    #[serde(rename = "nonceB64")]
    pub nonce_b64: String,
    /// The boxed payload.
    #[serde(rename = "messageB64")]
    pub message_b64: String,
    /// `tag ‖ ciphertext`.
    #[serde(rename = "ciphertextB64")]
    pub ciphertext_b64: String,
}

/// Argon2id parameters, recorded so a drift is a diff rather than a mystery.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Argon2idParams {
    /// Lanes.
    pub parallelism: u32,
    /// Time cost.
    pub iterations: u32,
    /// Memory cost, KiB.
    #[serde(rename = "memorySize")]
    pub memory_size: u32,
    /// Output length.
    #[serde(rename = "hashLength")]
    pub hash_length: usize,
    /// Always `argon2id`.
    pub algorithm: String,
}

/// Argon2id KDF vectors.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Argon2idVectors {
    /// The pinned parameters.
    pub params: Argon2idParams,
    /// The grouped, user-facing code.
    pub code: String,
    /// What is actually hashed (dashes stripped).
    #[serde(rename = "passwordActuallyHashed")]
    pub password_actually_hashed: String,
    /// 16-byte salt.
    #[serde(rename = "saltB64")]
    pub salt_b64: String,
    /// The exact 32-byte derived key.
    #[serde(rename = "keyB64")]
    pub key_b64: String,
}

/// One PRNG-stream → code case.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecoveryCodeCase {
    /// Description.
    pub label: String,
    /// The 16 bytes consumed.
    #[serde(rename = "prngHex")]
    pub prng_hex: String,
    /// The resulting code.
    pub code: String,
}

/// The recorded recovery-code wrap.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecoveryWrapVectors {
    /// The wrapped secret.
    #[serde(rename = "secretB64")]
    pub secret_b64: String,
    /// The code.
    pub code: String,
    /// 40 bytes: 16 of salt then 24 of nonce.
    #[serde(rename = "prngHex")]
    pub prng_hex: String,
    /// The salt actually used.
    pub salt: String,
    /// The nonce actually used.
    pub nonce: String,
    /// The sealed bytes.
    pub ciphertext: String,
}

/// Recovery-code vectors.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecoveryCodeVectors {
    /// The 32-character alphabet.
    pub alphabet: String,
    /// Group count.
    pub groups: usize,
    /// Group length.
    #[serde(rename = "groupLength")]
    pub group_length: usize,
    /// PRNG → code cases.
    #[serde(rename = "codeCases")]
    pub code_cases: Vec<RecoveryCodeCase>,
    /// The wrap.
    pub wrap: RecoveryWrapVectors,
}

/// One recorded Shamir share set.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShamirShareSet {
    /// Shares needed to reconstruct.
    pub threshold: usize,
    /// Shares issued.
    pub total: usize,
    /// The recorded shares — produced by JavaScript, never re-derived.
    #[serde(rename = "sharesB64")]
    pub shares_b64: Vec<String>,
}

/// Shamir vectors.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShamirVectors {
    /// Why these are recorded rather than derived.
    pub note: String,
    /// The secret every set reconstructs to.
    #[serde(rename = "secretB64")]
    pub secret_b64: String,
    /// Share length in bytes (secret length + 1 index byte).
    #[serde(rename = "shareLength")]
    pub share_length: usize,
    /// A 2-of-3 set.
    pub set2of3: ShamirShareSet,
    /// A 3-of-5 set.
    pub set3of5: ShamirShareSet,
}

/// One encrypted transcript chunk.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchiveChunkFixture {
    /// Chunk ordinal within the epoch.
    pub index: usize,
    /// The transcript delta this chunk carries.
    #[serde(rename = "deltaUtf8")]
    pub delta_utf8: String,
    /// The nonce on the `ArchiveChunk` row.
    pub nonce: String,
    /// The object body.
    pub ciphertext: String,
}

/// The `ArchiveKeyWrap` row for one epoch.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchiveWrapFixture {
    /// `owner` or `org`.
    pub recipient: String,
    /// Seed of the ephemeral sealing keypair.
    #[serde(rename = "senderSeedHex")]
    pub sender_seed_hex: String,
    /// Its ed25519 public key.
    #[serde(rename = "senderPublicKey")]
    pub sender_public_key: String,
    /// The box nonce.
    pub nonce: String,
    /// The boxed session key.
    pub boxed: String,
}

/// One key epoch of the archive fixture.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchiveEpochFixture {
    /// Epoch ordinal.
    #[serde(rename = "keyId")]
    pub key_id: u32,
    /// The session key for this epoch.
    #[serde(rename = "sessionKeyB64")]
    pub session_key_b64: String,
    /// Its wrap to the owner.
    pub wrap: ArchiveWrapFixture,
    /// The chunks sealed under it.
    pub chunks: Vec<ArchiveChunkFixture>,
}

/// The archive owner's identity.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchiveOwner {
    /// Seed.
    #[serde(rename = "seedHex")]
    pub seed_hex: String,
    /// UPK.
    #[serde(rename = "publicKeyB64")]
    pub public_key_b64: String,
    /// USK, 64-byte form.
    #[serde(rename = "secretKeyB64")]
    pub secret_key_b64: String,
}

/// The owner's recovery-code wrap in the archive fixture.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchiveRecoveryWrap {
    /// The code.
    pub code: String,
    /// The salt.
    pub salt: String,
    /// The nonce.
    pub nonce: String,
    /// The sealed USK.
    pub ciphertext: String,
}

/// The end-to-end archive fixture.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchiveFixture {
    /// How the daemon lays this out.
    pub note: String,
    /// The owner identity.
    pub owner: ArchiveOwner,
    /// Key epochs in order.
    pub epochs: Vec<ArchiveEpochFixture>,
    /// Every delta concatenated in `(keyId, index)` order.
    #[serde(rename = "expectedJsonl")]
    pub expected_jsonl: String,
    /// The owner's recovery wrap.
    #[serde(rename = "recoveryCodeWrap")]
    pub recovery_code_wrap: ArchiveRecoveryWrap,
}

/// A 64-byte secret key whose halves disagree, which must be refused (issue #144 C1).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MismatchedSecretKey {
    /// Description, used as the assertion label.
    pub label: String,
    /// 64 bytes: the fixture seed with a foreign public key in `sk[32..64]`.
    #[serde(rename = "secretKeyB64")]
    pub secret_key_b64: String,
    /// What `sk[32..64]` would hold if the key were intact.
    #[serde(rename = "expectedPublicKeyB64")]
    pub expected_public_key_b64: String,
    /// What `sk[32..64]` actually holds.
    #[serde(rename = "actualPublicKeyB64")]
    pub actual_public_key_b64: String,
}

/// One curve25519 public key that cannot carry a secret (issue #144 C7).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LowOrderCurvePublicKey {
    /// Description, used as the assertion label.
    pub label: String,
    /// The u-coordinate, base64.
    #[serde(rename = "keyB64")]
    pub key_b64: String,
}

/// Inputs both implementations must **refuse**.
///
/// Every other section of the fixture records bytes that must keep decoding; this one records
/// bytes that must never be accepted. It is the shared corpus that pins the two hardenings of
/// issue #144 to one another rather than to two independently written suites.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RefusalVectors {
    /// Why this section exists.
    pub note: String,
    /// The spliced 64-byte secret key.
    #[serde(rename = "mismatchedSecretKey")]
    pub mismatched_secret_key: MismatchedSecretKey,
    /// libsodium's `has_small_order` blacklist.
    #[serde(rename = "lowOrderCurvePublicKeys")]
    pub low_order_curve_public_keys: Vec<LowOrderCurvePublicKey>,
}

/// The whole frozen fixture.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GoldenVectors {
    /// Provenance.
    pub meta: VectorMeta,
    /// base64 codec cases.
    pub base64: Vec<Base64Case>,
    /// ed25519 identities.
    pub ed25519: Ed25519Vectors,
    /// Symmetric key generation.
    #[serde(rename = "symmetricKey")]
    pub symmetric_key: SymmetricKeyVectors,
    /// ed25519 → curve25519.
    pub convert: ConvertVectors,
    /// secretbox.
    pub secretbox: SecretboxVectors,
    /// box.
    #[serde(rename = "box")]
    pub box_: BoxVectors,
    /// Argon2id.
    pub argon2id: Argon2idVectors,
    /// Recovery codes.
    #[serde(rename = "recoveryCode")]
    pub recovery_code: RecoveryCodeVectors,
    /// Shamir.
    pub shamir: ShamirVectors,
    /// End-to-end archive.
    pub archive: ArchiveFixture,
    /// Inputs that must be refused.
    pub refusals: RefusalVectors,
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_fixture_parses_and_is_the_one_we_think_it_is() {
        let vectors = super::golden_vectors();
        // 2: the `refusals` section was added (issue #144). Additive; no recorded byte moved.
        assert_eq!(vectors.meta.fixture_version, 2);
        assert_eq!(vectors.refusals.low_order_curve_public_keys.len(), 14);
        assert_eq!(vectors.base64.len(), 10);
        assert_eq!(vectors.shamir.share_length, 33);
        assert_eq!(vectors.archive.epochs.len(), 2);
    }
}
