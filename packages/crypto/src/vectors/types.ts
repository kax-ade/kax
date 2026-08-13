/**
 * Shape of the frozen golden vectors in `./golden-vectors.ts`.
 *
 * Field naming convention: `*B64` is the on-the-wire base64 form produced by
 * `b64()` (i.e. what is actually persisted on disk / in Postgres / in
 * localStorage); `*Hex` is a raw byte input recorded as hex to avoid using the
 * base64 codec that is itself under test.
 */

export interface VectorMeta {
  /** Bumped only when the *shape* of this fixture changes, not its contents. */
  fixtureVersion: number;
  generator: string;
  /** Installed dependency versions the vectors were recorded against. */
  recordedAgainst: Record<string, string>;
  freezePolicy: string;
}

export interface Base64Case {
  label: string;
  /** Input bytes, hex-encoded (non-circular). */
  inputHex: string;
  /** Expected `b64(input)`. */
  b64: string;
}

export interface Ed25519Vectors {
  /** 32-byte PRNG stream consumed by `generateSigningKeyPair()` — the ed25519 seed. */
  seedHex: string;
  /** 32 bytes. */
  publicKeyB64: string;
  /** 64 bytes: `seed ‖ publicKey` (tweetnacl's layout, NOT a 32-byte dalek seed). */
  secretKeyB64: string;
  messageUtf8: string;
  /** `b64(utf8ToBytes(messageUtf8))` — `signDetached` takes base64 message bytes. */
  messageB64: string;
  /** 64 bytes; ed25519 signatures are deterministic, so this is exact. */
  signatureB64: string;
}

export interface SymmetricKeyVectors {
  /** 32-byte PRNG stream consumed by `generateSymmetricKey()`. */
  prngHex: string;
  keyB64: string;
}

export interface ConvertPublicKeyCase {
  label: string;
  inputHex: string;
  /** `null` means `convertPublicKey` rejected the point — callers branch on this. */
  outputB64: string | null;
}

export interface ConvertVectors {
  edPublicKeyB64: string;
  curvePublicKeyB64: string;
  /** 64-byte tweetnacl secret key. */
  edSecretKeyB64: string;
  curveSecretKeyB64: string;
  /** The bare 32-byte seed of the same key. */
  seedOnlyB64: string;
  /** `convertSecretKey` hashes only the first 32 bytes, so this equals `curveSecretKeyB64`. */
  seedOnlyCurveSecretKeyB64: string;
  publicKeyCases: ConvertPublicKeyCase[];
}

export interface SecretboxVectors {
  keyB64: string;
  /** 24-byte PRNG stream consumed by `secretboxSeal()`. */
  nonceB64: string;
  plaintextUtf8: string;
  /** Exact XSalsa20-Poly1305 output: 16-byte tag ‖ ciphertext. */
  ciphertextB64: string;
  tamper: {
    /** `ciphertextB64` with one byte flipped; `open` must return null. */
    flippedCiphertextB64: string;
    /** `ciphertextB64` truncated inside the Poly1305 tag; `open` must return null. */
    truncatedCiphertextB64: string;
    /** A different, valid 32-byte key; `open` must return null. */
    wrongKeyB64: string;
  };
}

export interface BoxVectors {
  senderSeedHex: string;
  recipientSeedHex: string;
  senderEdPublicKeyB64: string;
  senderCurvePublicKeyB64: string;
  senderCurveSecretKeyB64: string;
  recipientEdPublicKeyB64: string;
  recipientCurvePublicKeyB64: string;
  recipientCurveSecretKeyB64: string;
  /** 24-byte PRNG stream consumed by `boxSeal()`. */
  nonceB64: string;
  /** The boxed payload — in production a 32-byte symmetric key. */
  messageB64: string;
  ciphertextB64: string;
}

export interface Argon2idVectors {
  params: {
    parallelism: number;
    iterations: number;
    /** KiB. */
    memorySize: number;
    hashLength: number;
    algorithm: string;
  };
  /** Grouped, user-facing form. */
  code: string;
  /** What is actually hashed: `code.replace(/-/g, "")`. */
  passwordActuallyHashed: string;
  saltB64: string;
  /** Exact 32 bytes. */
  keyB64: string;
}

export interface RecoveryCodeVectors {
  alphabet: string;
  groups: number;
  groupLength: number;
  /** `generateRecoveryCode()` maps one PRNG byte per character via `% alphabet.length`. */
  codeCases: { label: string; prngHex: string; code: string }[];
  wrap: {
    /** The secret being wrapped (a USK in production). */
    secretB64: string;
    code: string;
    /** 40-byte PRNG stream: 16-byte argon2 salt, then the 24-byte secretbox nonce. */
    prngHex: string;
    salt: string;
    nonce: string;
    ciphertext: string;
  };
}

export interface ShamirShareSet {
  threshold: number;
  total: number;
  /** Recorded once: `split()` is randomised, so byte-equality is not assertable. */
  sharesB64: string[];
}

export interface ShamirVectors {
  note: string;
  secretB64: string;
  /** Observed share length in bytes (secret length + 1 index byte). */
  shareLength: number;
  set2of3: ShamirShareSet;
  set3of5: ShamirShareSet;
}

export interface DeriveSubkeyVectors {
  /** 64-byte ed25519 secret key (tweetnacl form: seed ‖ publicKey). */
  secretKeyB64: string;
  context: string;
  /** Exact 32-byte sha512-based subkey. */
  keyB64: string;
}

export interface ArchiveChunkFixture {
  index: number;
  /** The transcript delta this chunk carries. */
  deltaUtf8: string;
  /** secretbox nonce, as stored on the `ArchiveChunk` row. */
  nonce: string;
  /** Body of the MinIO object `ws/{ws}/sess/{sess}/{keyId}-{index}.bin`, base64-encoded. */
  ciphertext: string;
}

export interface ArchiveEpochFixture {
  keyId: number;
  sessionKeyB64: string;
  /** The `ArchiveKeyWrap` row for `recipient = "owner"`. */
  wrap: {
    recipient: "owner" | "org";
    /** Seed of the ephemeral daemon keypair, so the write path can be re-derived exactly. */
    senderSeedHex: string;
    /** Ephemeral ed25519 public key of the sealing daemon. */
    senderPublicKey: string;
    nonce: string;
    boxed: string;
  };
  chunks: ArchiveChunkFixture[];
}

export interface ArchiveFixture {
  note: string;
  owner: {
    seedHex: string;
    /** UPK. */
    publicKeyB64: string;
    /** USK (64-byte tweetnacl form). */
    secretKeyB64: string;
  };
  epochs: ArchiveEpochFixture[];
  /** Concatenation of every chunk delta in `(keyId, index)` order. */
  expectedJsonl: string;
  /** `User.recoveryCodeWrap`: the USK sealed under an Argon2id-derived key. */
  recoveryCodeWrap: {
    code: string;
    salt: string;
    nonce: string;
    ciphertext: string;
  };
}

export interface GoldenVectors {
  meta: VectorMeta;
  base64: Base64Case[];
  ed25519: Ed25519Vectors;
  symmetricKey: SymmetricKeyVectors;
  convert: ConvertVectors;
  secretbox: SecretboxVectors;
  box: BoxVectors;
  argon2id: Argon2idVectors;
  recoveryCode: RecoveryCodeVectors;
  deriveSubkey: DeriveSubkeyVectors;
  shamir: ShamirVectors;
  archive: ArchiveFixture;
}
