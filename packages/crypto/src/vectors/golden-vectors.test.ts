/**
 * Golden-vector suite — pins the exact byte format `@kax/crypto` produces.
 *
 * Covers the eight categories of
 * `docs/superpowers/specs/2026-08-06-rust-engine-port-evaluation.md` §4.3.1.
 *
 * WHEN A TEST HERE FAILS, DO NOT REGENERATE THE VECTORS. The vectors describe
 * bytes that already exist: encrypted archive chunks in object storage,
 * `ArchiveKeyWrap` rows, `User.recoveryCodeWrap`, guardian/org Shamir shares,
 * and 64-byte secret keys in `~/.kax` and `localStorage`. A red test means
 * either
 *
 *   (a) the implementation or a dependency changed behaviour — in which case
 *       every one of those artefacts just became unreadable, and the fix is in
 *       the implementation, not in `golden-vectors.ts`; or
 *   (b) the format is being revised deliberately — in which case the vectors
 *       change as part of that work, alongside a format version discriminator,
 *       a dual-read path and a migration for data already persisted (§4.3.2).
 *
 * Only in case (b): `pnpm --filter @kax/crypto vectors:regenerate`.
 */
import { argon2id, sha512 } from "hash-wasm";
import { describe, expect, it } from "vitest";
import {
  b64,
  b64decode,
  boxOpen,
  boxSeal,
  bytesToUtf8,
  combineShares,
  convertPublicKey,
  convertSecretKey,
  deriveRecoveryKey,
  sealRootWithPassword,
  generateRecoveryCode,
  generateSigningKeyPair,
  generateSymmetricKey,
  openWithRecoveryCode,
  sealWithRecoveryCode,
  secretboxOpen,
  secretboxSeal,
  signDetached,
  utf8ToBytes,
  verifyDetached,
} from "../index.js";
import { GOLDEN_VECTORS as V } from "./golden-vectors.js";
import { bytesToHex, hexToBytes } from "./hex.js";
import { seq, withFixedRandomBytes, withFixedRandomBytesAsync } from "./prng.js";

it("matches the native account password wrap, including hyphens and Unicode", async () => {
  const root = withFixedRandomBytes(seq(1, 32), generateSigningKeyPair);
  const wrap = await withFixedRandomBytesAsync(seq(0, 40), () =>
    sealRootWithPassword(root.secretKey, "test-密码-42"),
  );
  expect(wrap).toEqual({
    salt: "AAECAwQFBgcICQoLDA0ODw==",
    nonce: "EBESExQVFhcYGRobHB0eHyAhIiMkJSYn",
    ciphertext: "3Odza3vOYg837sjGYwwEeCOD/jM9UQdUJp789T2EuEFzyTkFA/iSXetw0SrJSlIHOVbr8B7Oy7gzEdqSjyT3tro9vDbDxWLIkOYIOYoptRsUa2ZTQg4M8UaKiuZJhoH68Q3cJXMYWs0=",
  });
});

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** All k-sized subsets of `items`, by index. */
function combinations<T>(items: T[], k: number): T[][] {
  if (k === 0) return [[]];
  if (items.length < k) return [];
  const [head, ...rest] = items as [T, ...T[]];
  return [...combinations(rest, k - 1).map((tail) => [head, ...tail]), ...combinations(rest, k)];
}

describe("golden vectors: fixture integrity", () => {
  it("was recorded against the dependency versions currently installed", async () => {
    // A dependency bump is the single most likely cause of a silent format
    // change, so surface it explicitly rather than as a mystery byte mismatch.
    const versions = V.meta.recordedAgainst;
    const installed = Object.fromEntries(
      await Promise.all(
        Object.keys(versions).map(async (name) => {
          const url = new URL(`../../node_modules/${name}/package.json`, import.meta.url);
          const { readFile } = await import("node:fs/promises");
          const pkg = JSON.parse(await readFile(url, "utf8")) as { version: string };
          return [name, pkg.version] as const;
        }),
      ),
    );
    expect(installed).toEqual(versions);
  });

  it("uses a distinct nonce everywhere (a fixture must not model nonce reuse)", () => {
    const nonces = [
      V.secretbox.nonceB64,
      V.box.nonceB64,
      V.recoveryCode.wrap.nonce,
      V.archive.recoveryCodeWrap.nonce,
      ...V.archive.epochs.flatMap((epoch) => [epoch.wrap.nonce, ...epoch.chunks.map((chunk) => chunk.nonce)]),
    ];
    expect(new Set(nonces).size).toBe(nonces.length);
  });
});

// ---------------------------------------------------------------------------
// §4.3.1 (7) base64 — latin1 btoa/atob, standard padded alphabet
// ---------------------------------------------------------------------------
describe("golden vectors: base64 codecs", () => {
  it("encodes every recorded case to the exact expected string", () => {
    for (const testCase of V.base64) {
      expect(b64(hexToBytes(testCase.inputHex)), testCase.label).toBe(testCase.b64);
    }
  });

  it("decodes every recorded string back to the exact input bytes", () => {
    for (const testCase of V.base64) {
      expect(bytesToHex(b64decode(testCase.b64)), testCase.label).toBe(testCase.inputHex);
    }
  });

  it("round-trips the full byte range including 0x00 and 0xff", () => {
    const fullRange = new Uint8Array(256);
    for (let i = 0; i < 256; i += 1) fullRange[i] = i;
    const encoded = b64(fullRange);
    expect(b64decode(encoded)).toEqual(fullRange);

    const fullRangeCase = V.base64.find((c) => c.label.startsWith("full byte range"));
    expect(fullRangeCase).toBeDefined();
    expect(encoded).toBe(fullRangeCase?.b64);
    // Standard alphabet, not base64url: '+' and '/' appear, '-' and '_' do not.
    expect(encoded).toMatch(/[+/]/);
    expect(encoded).not.toMatch(/[-_]/);
  });

  it("is padded, so length is always a multiple of 4", () => {
    for (const testCase of V.base64) {
      expect(testCase.b64.length % 4, testCase.label).toBe(0);
    }
  });
});

// ---------------------------------------------------------------------------
// §4.3.1 (1) ed25519 — fixed seed, exact keys, exact signature
// ---------------------------------------------------------------------------
describe("golden vectors: ed25519 identities", () => {
  const v = V.ed25519;

  it("derives the exact keypair from the recorded seed", () => {
    const pair = withFixedRandomBytes(hexToBytes(v.seedHex), () => generateSigningKeyPair());
    expect(pair.publicKey).toBe(v.publicKeyB64);
    expect(pair.secretKey).toBe(v.secretKeyB64);
  });

  it("pins the tweetnacl secret-key SHAPE: 64 bytes of seed ‖ publicKey", () => {
    // This is the assertion a 32-byte-seed API (ed25519-dalek's
    // SigningKey::from_bytes) would get wrong: every secretKey persisted in
    // ~/.kax and localStorage is the 64-byte concatenation, not the seed.
    const secretKey = b64decode(v.secretKeyB64);
    const publicKey = b64decode(v.publicKeyB64);
    expect(secretKey.length).toBe(64);
    expect(publicKey.length).toBe(32);
    expect(bytesToHex(secretKey.slice(0, 32))).toBe(v.seedHex);
    expect(b64(secretKey.slice(32, 64))).toBe(v.publicKeyB64);
  });

  it("rejects the bare 32-byte seed as a secret key", () => {
    // The 64-byte form is load-bearing, not incidental: passing the seed alone
    // throws rather than silently producing a different signature.
    expect(() => signDetached(v.messageB64, V.convert.seedOnlyB64)).toThrow();
  });

  it("produces the exact deterministic detached signature", () => {
    expect(b64(utf8ToBytes(v.messageUtf8))).toBe(v.messageB64);
    const signature = signDetached(v.messageB64, v.secretKeyB64);
    expect(signature).toBe(v.signatureB64);
    expect(b64decode(signature).length).toBe(64);
    expect(verifyDetached(v.messageB64, v.signatureB64, v.publicKeyB64)).toBe(true);
  });

  it("fails verification when the recorded signature is perturbed by one bit", () => {
    const tampered = b64decode(V.ed25519.signatureB64).slice();
    tampered[0] = (tampered[0] as number) ^ 0x01;
    expect(verifyDetached(v.messageB64, b64(tampered), v.publicKeyB64)).toBe(false);
  });

  it("derives the exact 32-byte symmetric key from the recorded stream", () => {
    const key = withFixedRandomBytes(hexToBytes(V.symmetricKey.prngHex), () => generateSymmetricKey());
    expect(key).toBe(V.symmetricKey.keyB64);
    expect(b64decode(key).length).toBe(32);
  });
});

// ---------------------------------------------------------------------------
// §4.3.1 (4) ed25519 → curve25519 conversion, including the reject boundary
// ---------------------------------------------------------------------------
describe("golden vectors: ed25519 → curve25519 conversion", () => {
  const v = V.convert;

  it("converts the recorded keys to the exact 32-byte curve keys", () => {
    expect(convertPublicKey(v.edPublicKeyB64)).toBe(v.curvePublicKeyB64);
    expect(convertSecretKey(v.edSecretKeyB64)).toBe(v.curveSecretKeyB64);
    expect(b64decode(v.curvePublicKeyB64).length).toBe(32);
    expect(b64decode(v.curveSecretKeyB64).length).toBe(32);
  });

  it("hashes only the first 32 bytes, so the seed alone yields the same curve secret", () => {
    // Recorded because it is a real hazard: convertSecretKey does not validate
    // its input length, so a 32-byte seed and the 64-byte key are
    // indistinguishable to it.
    expect(convertSecretKey(v.seedOnlyB64)).toBe(v.seedOnlyCurveSecretKeyB64);
    expect(v.seedOnlyCurveSecretKeyB64).toBe(v.curveSecretKeyB64);
  });

  it("matches the clamped sha512(seed)[0..32] derivation", async () => {
    // Pins the clamping convention explicitly — the documented divergence point
    // between implementations (x25519-dalek clamps inside the scalar multiply).
    const digest = hexToBytes(await sha512(hexToBytes(V.ed25519.seedHex)));
    digest[0] = (digest[0] as number) & 248;
    digest[31] = (digest[31] as number) & 127;
    digest[31] = (digest[31] as number) | 64;
    expect(b64(digest.slice(0, 32))).toBe(v.curveSecretKeyB64);
  });

  it("reproduces the exact accept/reject boundary of convertPublicKey", () => {
    for (const testCase of v.publicKeyCases) {
      expect(convertPublicKey(b64(hexToBytes(testCase.inputHex))), testCase.label).toBe(testCase.outputB64);
    }
  });

  it("rejects small-order points, not merely off-curve ones", () => {
    // This vector previously recorded the opposite, and finding that is what got it fixed: the
    // ed25519 identity (y = 1) is a valid curve point, so ed2curve happily converted it to the
    // all-zero curve25519 key. A box sealed to that key was openable by an unrelated third party,
    // because the shared secret does not depend on either secret. Recipient keys arrive from
    // outside — grantee keys in key grants, senderPublicKey on an archive key wrap — so a grantee
    // could choose one and have the session key wrapped in a box anyone could open.
    for (const [label, y] of [["identity (y = 1)", 1], ["y = 0", 0]] as const) {
      const point = new Uint8Array(32);
      point[0] = y;
      expect(convertPublicKey(b64(point)), label).toBeNull();
    }
  });

  it("still converts an ordinary signing key, so the tightening did not reject real keys", () => {
    const keyPair = generateSigningKeyPair();
    const curve = convertPublicKey(keyPair.publicKey);

    expect(curve).not.toBeNull();
    // And it still carries a secret only the intended holder can recover.
    const message = b64(new Uint8Array(32).fill(7));
    const sender = generateSigningKeyPair();
    const sealed = boxSeal(message, curve as string, convertSecretKey(sender.secretKey));
    expect(boxOpen(sealed, convertPublicKey(sender.publicKey) as string, convertSecretKey(keyPair.secretKey))).toBe(message);
    const unrelated = generateSigningKeyPair();
    expect(boxOpen(sealed, curve as string, convertSecretKey(unrelated.secretKey))).toBeNull();
  });

  it("returns null (never throws) for the rejected points callers branch on", () => {
    const rejected = v.publicKeyCases.filter((c) => c.outputB64 === null);
    expect(rejected.length).toBeGreaterThan(0);
    for (const testCase of rejected) {
      expect(convertPublicKey(b64(hexToBytes(testCase.inputHex))), testCase.label).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------
// §4.3.1 (2) secretbox — exact ciphertext, plus the tamper/null boundary
// ---------------------------------------------------------------------------
describe("golden vectors: secretbox (XSalsa20-Poly1305)", () => {
  const v = V.secretbox;

  it("seals to the exact recorded ciphertext for a fixed (key, nonce, plaintext)", () => {
    const sealed = withFixedRandomBytes(b64decode(v.nonceB64), () => secretboxSeal(v.plaintextUtf8, v.keyB64));
    expect(sealed.nonce).toBe(v.nonceB64);
    expect(sealed.ciphertext).toBe(v.ciphertextB64);
  });

  it("pins the framing: 24-byte nonce, 16-byte tag prepended to the plaintext length", () => {
    expect(b64decode(v.nonceB64).length).toBe(24);
    expect(b64decode(v.keyB64).length).toBe(32);
    expect(b64decode(v.ciphertextB64).length).toBe(utf8ToBytes(v.plaintextUtf8).length + 16);
  });

  it("opens the recorded ciphertext back to the exact plaintext", () => {
    expect(secretboxOpen({ nonce: v.nonceB64, ciphertext: v.ciphertextB64 }, v.keyB64)).toBe(v.plaintextUtf8);
  });

  it("returns null — not a throw — for tampered, truncated and wrong-key input", () => {
    expect(secretboxOpen({ nonce: v.nonceB64, ciphertext: v.tamper.flippedCiphertextB64 }, v.keyB64)).toBeNull();
    expect(secretboxOpen({ nonce: v.nonceB64, ciphertext: v.tamper.truncatedCiphertextB64 }, v.keyB64)).toBeNull();
    expect(secretboxOpen({ nonce: v.nonceB64, ciphertext: v.ciphertextB64 }, v.tamper.wrongKeyB64)).toBeNull();
    const wrongNonce = b64decode(v.nonceB64).slice();
    wrongNonce[0] = (wrongNonce[0] as number) ^ 0x01;
    expect(secretboxOpen({ nonce: b64(wrongNonce), ciphertext: v.ciphertextB64 }, v.keyB64)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// §4.3.1 (3) box — exact ciphertext for fixed (recipientPub, senderSec, nonce)
// ---------------------------------------------------------------------------
describe("golden vectors: box (X25519 + XSalsa20-Poly1305)", () => {
  const v = V.box;

  it("re-derives both recorded keypairs from their seeds", () => {
    const sender = withFixedRandomBytes(hexToBytes(v.senderSeedHex), () => generateSigningKeyPair());
    const recipient = withFixedRandomBytes(hexToBytes(v.recipientSeedHex), () => generateSigningKeyPair());
    expect(sender.publicKey).toBe(v.senderEdPublicKeyB64);
    expect(recipient.publicKey).toBe(v.recipientEdPublicKeyB64);
    expect(convertPublicKey(sender.publicKey)).toBe(v.senderCurvePublicKeyB64);
    expect(convertPublicKey(recipient.publicKey)).toBe(v.recipientCurvePublicKeyB64);
    expect(convertSecretKey(sender.secretKey)).toBe(v.senderCurveSecretKeyB64);
    expect(convertSecretKey(recipient.secretKey)).toBe(v.recipientCurveSecretKeyB64);
  });

  it("seals to the exact recorded ciphertext", () => {
    const sealed = withFixedRandomBytes(b64decode(v.nonceB64), () =>
      boxSeal(v.messageB64, v.recipientCurvePublicKeyB64, v.senderCurveSecretKeyB64),
    );
    expect(sealed.nonce).toBe(v.nonceB64);
    expect(sealed.ciphertext).toBe(v.ciphertextB64);
    expect(b64decode(v.ciphertextB64).length).toBe(b64decode(v.messageB64).length + 16);
  });

  it("opens the recorded ciphertext with the recipient's curve secret", () => {
    expect(
      boxOpen(
        { nonce: v.nonceB64, ciphertext: v.ciphertextB64 },
        v.senderCurvePublicKeyB64,
        v.recipientCurveSecretKeyB64,
      ),
    ).toBe(v.messageB64);
  });

  it("returns null for a stranger's key and for a swapped sender key", () => {
    const stranger = generateSigningKeyPair();
    expect(
      boxOpen(
        { nonce: v.nonceB64, ciphertext: v.ciphertextB64 },
        v.senderCurvePublicKeyB64,
        convertSecretKey(stranger.secretKey),
      ),
    ).toBeNull();
    expect(
      boxOpen(
        { nonce: v.nonceB64, ciphertext: v.ciphertextB64 },
        v.recipientCurvePublicKeyB64,
        v.recipientCurveSecretKeyB64,
      ),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// §4.3.1 (5) argon2id — pinned params, exact 32 bytes, dash stripping
// ---------------------------------------------------------------------------
describe("golden vectors: argon2id recovery-code KDF", () => {
  const v = V.argon2id;

  it("derives the exact 32-byte key from the recorded (code, salt)", async () => {
    const key = await deriveRecoveryKey(v.code, v.saltB64);
    expect(key).toBe(v.keyB64);
    expect(b64decode(key).length).toBe(32);
    expect(b64decode(v.saltB64).length).toBe(16);
  });

  it("strips dashes before hashing", async () => {
    expect(v.passwordActuallyHashed).toBe(v.code.replace(/-/g, ""));
    expect(await deriveRecoveryKey(v.passwordActuallyHashed, v.saltB64)).toBe(v.keyB64);
    // …and only dashes: any other change to the code changes the key.
    expect(await deriveRecoveryKey(`${v.code}X`, v.saltB64)).not.toBe(v.keyB64);
  });

  it("uses exactly the recorded parameters", async () => {
    // Computed straight from the pinned params, independently of the wrapper:
    // if the implementation's params drift, this and the wrapper disagree.
    const direct = await argon2id({
      password: v.passwordActuallyHashed,
      salt: b64decode(v.saltB64),
      parallelism: v.params.parallelism,
      iterations: v.params.iterations,
      memorySize: v.params.memorySize,
      hashLength: v.params.hashLength,
      outputType: "binary",
    });
    expect(b64(direct)).toBe(v.keyB64);
    expect(v.params).toEqual({
      parallelism: 1,
      iterations: 3,
      memorySize: 65536,
      hashLength: 32,
      algorithm: "argon2id",
    });
  });

  it("is salt-dependent", async () => {
    const otherSalt = b64(new Uint8Array(16).fill(0x01));
    expect(await deriveRecoveryKey(v.code, otherSalt)).not.toBe(v.keyB64);
  });
});

describe("golden vectors: recovery codes and code wraps", () => {
  const v = V.recoveryCode;

  it("maps PRNG bytes to code characters exactly as recorded", () => {
    expect(v.alphabet.length).toBe(32);
    for (const testCase of v.codeCases) {
      const code = withFixedRandomBytes(hexToBytes(testCase.prngHex), () => generateRecoveryCode());
      expect(code, testCase.label).toBe(testCase.code);
      expect(code, testCase.label).toMatch(/^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
    }
  });

  it("seals a secret under a code to the exact recorded wrap", async () => {
    const wrap = await withFixedRandomBytesAsync(hexToBytes(v.wrap.prngHex), () =>
      sealWithRecoveryCode(v.wrap.secretB64, v.wrap.code),
    );
    expect(wrap.salt).toBe(v.wrap.salt);
    expect(wrap.nonce).toBe(v.wrap.nonce);
    expect(wrap.ciphertext).toBe(v.wrap.ciphertext);
  });

  it("opens the recorded wrap with the right code and refuses the wrong one", async () => {
    expect(await openWithRecoveryCode(v.wrap, v.wrap.code)).toBe(v.wrap.secretB64);
    // Dashes are cosmetic on the way in, so the dashless code opens it too.
    expect(await openWithRecoveryCode(v.wrap, v.wrap.code.replace(/-/g, ""))).toBe(v.wrap.secretB64);
    expect(await openWithRecoveryCode(v.wrap, "AAAA-BBBB-CCCC-DDDD")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// §4.3.1 (6) Shamir — recorded share-set interchange, not byte equality
// ---------------------------------------------------------------------------
describe("golden vectors: Shamir share sets", () => {
  const v = V.shamir;

  it("pins the share framing: secret length + 1 index byte, distinct indices", () => {
    for (const set of [v.set2of3, v.set3of5]) {
      expect(set.sharesB64.length).toBe(set.total);
      const indices = new Set<number>();
      for (const share of set.sharesB64) {
        const bytes = b64decode(share);
        expect(bytes.length).toBe(v.shareLength);
        expect(bytes.length).toBe(b64decode(v.secretB64).length + 1);
        indices.add(bytes[bytes.length - 1] as number);
      }
      expect(indices.size).toBe(set.total);
    }
  });

  it("reconstructs the secret from every threshold subset of the recorded 2-of-3 set", async () => {
    for (const subset of combinations(v.set2of3.sharesB64, v.set2of3.threshold)) {
      expect(await combineShares(subset)).toBe(v.secretB64);
    }
  });

  it("reconstructs the secret from every threshold subset of the recorded 3-of-5 set", async () => {
    const subsets = combinations(v.set3of5.sharesB64, v.set3of5.threshold);
    expect(subsets.length).toBe(10);
    for (const subset of subsets) {
      expect(await combineShares(subset)).toBe(v.secretB64);
    }
  });

  it("does not reconstruct the secret from a threshold-minus-one subset", async () => {
    const shortSubsets = [
      ...combinations(v.set2of3.sharesB64, v.set2of3.threshold - 1),
      ...combinations(v.set3of5.sharesB64, v.set3of5.threshold - 1),
    ];
    for (const subset of shortSubsets) {
      // GF(256) interpolation always yields *something*; it must not be the secret.
      let recovered: string | null = null;
      try {
        recovered = await combineShares(subset);
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
      }
      if (recovered !== null) expect(recovered).not.toBe(v.secretB64);
    }
  });
});

// ---------------------------------------------------------------------------
// §4.3.1 (8) end-to-end: a two-epoch session archive + a recovery-code wrap
// ---------------------------------------------------------------------------
describe("golden vectors: end-to-end archive fixture", () => {
  const v = V.archive;

  it("re-derives the owner identity from its seed", () => {
    const owner = withFixedRandomBytes(hexToBytes(v.owner.seedHex), () => generateSigningKeyPair());
    expect(owner.publicKey).toBe(v.owner.publicKeyB64);
    expect(owner.secretKey).toBe(v.owner.secretKeyB64);
  });

  it("reproduces every stored key wrap and chunk object byte-for-byte (write path)", () => {
    const ownerCurvePub = convertPublicKey(v.owner.publicKeyB64);
    expect(ownerCurvePub).not.toBeNull();

    for (const epoch of v.epochs) {
      const ephemeral = withFixedRandomBytes(hexToBytes(epoch.wrap.senderSeedHex), () => generateSigningKeyPair());
      expect(ephemeral.publicKey).toBe(epoch.wrap.senderPublicKey);
      const wrapped = withFixedRandomBytes(b64decode(epoch.wrap.nonce), () =>
        boxSeal(epoch.sessionKeyB64, ownerCurvePub as string, convertSecretKey(ephemeral.secretKey)),
      );
      expect(wrapped.nonce).toBe(epoch.wrap.nonce);
      expect(wrapped.ciphertext).toBe(epoch.wrap.boxed);

      for (const chunk of epoch.chunks) {
        // The archiver seals b64(deltaBytes) — the base64 string, not the raw bytes.
        const sealed = withFixedRandomBytes(b64decode(chunk.nonce), () =>
          secretboxSeal(b64(utf8ToBytes(chunk.deltaUtf8)), epoch.sessionKeyB64),
        );
        expect(sealed.nonce).toBe(chunk.nonce);
        expect(sealed.ciphertext).toBe(chunk.ciphertext);
      }
    }
  });

  it("unwraps each epoch key and reassembles the transcript (read path)", () => {
    const ownerCurveSecret = convertSecretKey(v.owner.secretKeyB64);
    const parts: Uint8Array[] = [];

    for (const epoch of [...v.epochs].sort((a, b) => a.keyId - b.keyId)) {
      const senderCurvePub = convertPublicKey(epoch.wrap.senderPublicKey);
      expect(senderCurvePub).not.toBeNull();
      const sessionKey = boxOpen(
        { nonce: epoch.wrap.nonce, ciphertext: epoch.wrap.boxed },
        senderCurvePub as string,
        ownerCurveSecret,
      );
      expect(sessionKey).toBe(epoch.sessionKeyB64);

      for (const chunk of [...epoch.chunks].sort((a, b) => a.index - b.index)) {
        const plaintextB64 = secretboxOpen({ nonce: chunk.nonce, ciphertext: chunk.ciphertext }, sessionKey as string);
        expect(plaintextB64).not.toBeNull();
        const deltaBytes = b64decode(plaintextB64 as string);
        expect(bytesToUtf8(deltaBytes)).toBe(chunk.deltaUtf8);
        parts.push(deltaBytes);
      }
    }

    expect(bytesToUtf8(concatBytes(parts))).toBe(v.expectedJsonl);
  });

  it("keeps the key epochs cryptographically separate", () => {
    const [first, second] = v.epochs as [typeof v.epochs[number], typeof v.epochs[number]];
    expect(first.sessionKeyB64).not.toBe(second.sessionKeyB64);
    const crossed = secretboxOpen(
      { nonce: second.chunks[0]?.nonce as string, ciphertext: second.chunks[0]?.ciphertext as string },
      first.sessionKeyB64,
    );
    expect(crossed).toBeNull();
  });

  it("denies a non-grantee the epoch keys", () => {
    const stranger = generateSigningKeyPair();
    const epoch = v.epochs[0] as typeof v.epochs[number];
    const senderCurvePub = convertPublicKey(epoch.wrap.senderPublicKey);
    expect(
      boxOpen(
        { nonce: epoch.wrap.nonce, ciphertext: epoch.wrap.boxed },
        senderCurvePub as string,
        convertSecretKey(stranger.secretKey),
      ),
    ).toBeNull();
  });

  it("recovers the owner's 64-byte secret key from the recorded recovery-code wrap", async () => {
    const wrap = v.recoveryCodeWrap;
    const recovered = await openWithRecoveryCode(
      { salt: wrap.salt, nonce: wrap.nonce, ciphertext: wrap.ciphertext },
      wrap.code,
    );
    expect(recovered).toBe(v.owner.secretKeyB64);
    expect(b64decode(recovered as string).length).toBe(64);
    expect(
      await openWithRecoveryCode({ salt: wrap.salt, nonce: wrap.nonce, ciphertext: wrap.ciphertext }, "ZZZZ-ZZZZ-ZZZZ-ZZZZ"),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Refusals — inputs both implementations must reject (issue #144)
//
// Every section above records bytes that must keep decoding. This one records
// bytes that must never be accepted, and it exists so the TypeScript and Rust
// hardenings are pinned to one shared corpus: `crates/kax-crypto/tests/
// golden_vectors.rs` reads these same values out of this same file and asserts
// the same refusals, so "the two agree" is a fact about one fixture rather than
// two suites that happen to have been written to match.
// ---------------------------------------------------------------------------
describe("golden vectors: inputs that must be refused", () => {
  const v = V.refusals;

  it("records a mismatched secret key that really is spliced, not merely corrupt", () => {
    // Fixture integrity: if the halves accidentally agreed, the refusal below
    // would pass for the wrong reason.
    const key = b64decode(v.mismatchedSecretKey.secretKeyB64);
    expect(key.length).toBe(64);
    expect(bytesToHex(key.slice(0, 32))).toBe(V.ed25519.seedHex);
    expect(b64(key.slice(32))).toBe(v.mismatchedSecretKey.actualPublicKeyB64);
    expect(v.mismatchedSecretKey.actualPublicKeyB64).not.toBe(v.mismatchedSecretKey.expectedPublicKeyB64);
    expect(v.mismatchedSecretKey.expectedPublicKeyB64).toBe(V.ed25519.publicKeyB64);
  });

  it("refuses to sign with a 64-byte secret key whose halves disagree", () => {
    // C1. tweetnacl derives the scalar from sk[0..32] but hashes sk[32..64], so
    // signing with this key used to yield a signature valid under neither half's
    // public key, with nothing thrown.
    expect(() => signDetached(V.ed25519.messageB64, v.mismatchedSecretKey.secretKeyB64))
      .toThrow("64-byte secret key's trailing public key does not match its seed");
  });

  it("refuses every recorded low-order recipient key inside boxSeal itself", () => {
    // C7. Sealed to the raw curve key, so this proves the guard holds for a call
    // site that never went through convertPublicKey — which is the complaint.
    for (const lowOrder of v.lowOrderCurvePublicKeys) {
      expect(() => boxSeal(V.box.messageB64, lowOrder.keyB64, V.box.senderCurveSecretKeyB64), lowOrder.label)
        .toThrow("recipient curve25519 public key is low order and cannot carry a secret");
    }
  });

  it("also refuses them at the conversion, so callers can still branch on null", () => {
    // The guard is in two places on purpose. convertPublicKey takes an *ed25519*
    // key, so only the two low-order points that are on the ed25519 curve can be
    // fed to it; the rest are curve25519-only encodings.
    for (const y of [0, 1]) {
      const point = new Uint8Array(32);
      point[0] = y;
      expect(convertPublicKey(b64(point)), `y = ${y}`).toBeNull();
    }
  });

  it("still seals to the recorded good recipient key", () => {
    // The negative control: the hardening must not have made a real key unusable.
    expect(() => boxSeal(V.box.messageB64, V.box.recipientCurvePublicKeyB64, V.box.senderCurveSecretKeyB64))
      .not.toThrow();
  });
});
