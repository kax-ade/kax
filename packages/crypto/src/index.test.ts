import nacl from "tweetnacl";
import { describe, expect, it } from "vitest";
import {
  b64, b64decode, utf8ToBytes, bytesToUtf8,
  generateSigningKeyPair, signDetached, verifyDetached, signingKeyMatchesPublicKey,
  convertPublicKey, convertSecretKey,
  generateSymmetricKey, splitShares, combineShares,
  secretboxSeal, secretboxOpen, boxSeal, boxOpen,
  generateRecoveryCode,
  deriveRecoveryKey,
  sealWithRecoveryCode,
  openWithRecoveryCode,
  deriveRootKeyFromPassword,
  sealRootWithPassword,
  openRootWithPassword,
} from "./index.js";

describe("codecs", () => {
  it("round-trips base64 and utf8", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 255]);
    expect(b64decode(b64(bytes))).toEqual(bytes);
    expect(bytesToUtf8(utf8ToBytes("héllo ✨"))).toBe("héllo ✨");
  });
});

describe("signing", () => {
  it("signs and verifies; rejects wrong key", () => {
    const a = generateSigningKeyPair();
    const b = generateSigningKeyPair();
    const message = b64(utf8ToBytes("challenge"));
    const signature = signDetached(message, a.secretKey);
    expect(verifyDetached(message, signature, a.publicKey)).toBe(true);
    expect(verifyDetached(message, signature, b.publicKey)).toBe(false);
  });

  it("verifyDetached returns false on garbage instead of throwing", () => {
    expect(verifyDetached("!!!", "???", "@@@")).toBe(false);
  });

  // Issue #144 C1. Before this check, the splice below produced a signature that verified under
  // *neither* public key and threw nothing — the caller found out at the peer.
  it("refuses a 64-byte secret key whose halves disagree", () => {
    const a = generateSigningKeyPair();
    const b = generateSigningKeyPair();
    const franken = b64decode(a.secretKey);
    franken.set(b64decode(b.publicKey), 32);
    const message = b64(utf8ToBytes("challenge"));

    expect(() => signDetached(message, b64(franken)))
      .toThrow("64-byte secret key's trailing public key does not match its seed");
  });

  it("refuses a secret key that is not 64 bytes", () => {
    const a = generateSigningKeyPair();
    const seedOnly = b64(b64decode(a.secretKey).slice(0, 32));
    expect(() => signDetached(b64(utf8ToBytes("x")), seedOnly)).toThrow("must be 64 bytes, got 32");
  });
});

describe("Shamir secret sharing", () => {
  it("splits and recombines a 32-byte secret", async () => {
    const secret = generateSymmetricKey();
    const shares = await splitShares(secret, 2, 3);

    expect(shares.length).toBe(3);
    expect(await combineShares([shares[0]!, shares[1]!])).toBe(secret);
    expect(await combineShares([shares[1]!, shares[2]!])).toBe(secret);
    expect(await combineShares([shares[0]!, shares[2]!])).toBe(secret);
  });

  it("does not reconstruct from threshold-minus-one shares", async () => {
    const secret = generateSymmetricKey();
    const shares = await splitShares(secret, 3, 5);

    try {
      expect(await combineShares([shares[0]!, shares[1]!])).not.toBe(secret);
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
    }
  });
});

describe("signingKeyMatchesPublicKey", () => {
  it("accepts a key pair's own halves and refuses a foreign public key", () => {
    const a = generateSigningKeyPair();
    const b = generateSigningKeyPair();
    expect(signingKeyMatchesPublicKey(a.secretKey, a.publicKey)).toBe(true);
    expect(signingKeyMatchesPublicKey(a.secretKey, b.publicKey)).toBe(false);
  });

  it("catches corruption in the seed half, which the copied public half hides", () => {
    const a = generateSigningKeyPair();
    const bytes = b64decode(a.secretKey);
    bytes[0] = (bytes[0] as number) ^ 0x01;
    // The trailing 32 bytes are untouched and still equal `a.publicKey`, so a check that only
    // compared them - or that trusted `nacl.sign.keyPair.fromSecretKey`, which copies rather than
    // derives - would pass this key. Re-deriving from the seed is what refuses it.
    expect(b64(bytes.subarray(32))).toBe(a.publicKey);
    expect(signingKeyMatchesPublicKey(b64(bytes), a.publicKey)).toBe(false);
  });

  it("catches corruption in the trailing public half", () => {
    const a = generateSigningKeyPair();
    const bytes = b64decode(a.secretKey);
    bytes[40] = (bytes[40] as number) ^ 0x01;
    expect(signingKeyMatchesPublicKey(b64(bytes), a.publicKey)).toBe(false);
  });

  it("returns false rather than throwing on garbage, a bare seed, or a wrong-length key", () => {
    const a = generateSigningKeyPair();
    expect(signingKeyMatchesPublicKey("!!!", a.publicKey)).toBe(false);
    expect(signingKeyMatchesPublicKey(a.secretKey, "!!!")).toBe(false);
    // A 32-byte seed is refused rather than derived from, matching `cadre-crypto`.
    expect(signingKeyMatchesPublicKey(b64(b64decode(a.secretKey).subarray(0, 32)), a.publicKey)).toBe(false);
    expect(signingKeyMatchesPublicKey(b64(new Uint8Array(65)), a.publicKey)).toBe(false);
    expect(signingKeyMatchesPublicKey(a.secretKey, b64(new Uint8Array(31)))).toBe(false);
  });
});

describe("Shamir has no integrity check, and that is load-bearing", () => {
  // Pinned rather than fixed: the share format carries no MAC and no threshold, so `combine`
  // cannot know either. A caller that treats a reconstructed secret as authenticated is wrong,
  // and this test is what says so out loud — see the doc comment on `combineShares`.
  it("returns a different secret, with no error, when one share bit is flipped", async () => {
    const secret = generateSymmetricKey();
    const shares = await splitShares(secret, 2, 3);

    const corrupted = b64decode(shares[0]!);
    corrupted[0] = (corrupted[0] as number) ^ 0x01;

    const recovered = await combineShares([b64(corrupted), shares[1]!]);
    expect(recovered).not.toBe(secret);
    expect(b64decode(recovered).length).toBe(b64decode(secret).length);
  });
});

describe("malformed input reaches the documented return, not an exception", () => {
  // Each case below is a divergence `cadre-crypto` (the Rust port) records against this package:
  // input the TypeScript accepted and should not have. Converging on the stricter behaviour is
  // what lets the two implementations be compared as one contract.
  it("convertPublicKey returns null for undecodable base64 rather than throwing", () => {
    expect(convertPublicKey("!!!")).toBeNull();
  });

  it("convertPublicKey returns null for a key that is not 32 bytes", () => {
    // 31 bytes fed ed2curve NaN-poisoned field arithmetic; 33 bytes was silently truncated, so
    // a longer key converted as though the trailing bytes had never been sent.
    const short = new Uint8Array(31);
    const long = new Uint8Array(33);
    long.set(b64decode(generateSigningKeyPair().publicKey));

    expect(convertPublicKey(b64(short))).toBeNull();
    expect(convertPublicKey(b64(long))).toBeNull();
  });

  it("convertSecretKey refuses a key shorter than the 32-byte seed", () => {
    expect(() => convertSecretKey(b64(new Uint8Array(31)))).toThrow(/32 bytes/);
    // The 64-byte key and the bare 32-byte seed still agree: ed2curve hashes sk[0..32] and
    // ignores the rest, and that is a property archives on disk depend on.
    const pair = generateSigningKeyPair();
    expect(convertSecretKey(b64(b64decode(pair.secretKey).slice(0, 32)))).toBe(convertSecretKey(pair.secretKey));
  });

  it("openWithRecoveryCode resolves null for a corrupt wrap rather than rejecting", async () => {
    const wrap = { salt: "!!!", nonce: "!!!", ciphertext: "!!!" };
    await expect(openWithRecoveryCode(wrap, "ABCD-EFGH-JKLM-NPQR")).resolves.toBeNull();
  });
});

describe("secretbox", () => {
  it("seals and opens under the same key", () => {
    const key = generateSymmetricKey();
    const sealed = secretboxSeal('{"type":"session.list"}', key);
    expect(secretboxOpen(sealed, key)).toBe('{"type":"session.list"}');
  });

  it("returns null for the wrong key or tampered ciphertext", () => {
    const key = generateSymmetricKey();
    const sealed = secretboxSeal("secret", key);
    expect(secretboxOpen(sealed, generateSymmetricKey())).toBeNull();
    expect(secretboxOpen({ nonce: sealed.nonce, ciphertext: b64(new Uint8Array(8)) }, key)).toBeNull();
    expect(secretboxOpen({ nonce: "!!!", ciphertext: "???" }, key)).toBeNull();
  });
});

describe("box (key grants)", () => {
  it("boxes a symmetric key from machine to user via converted ed25519 keys", () => {
    const machine = generateSigningKeyPair();
    const user = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();

    const userCurvePub = convertPublicKey(user.publicKey);
    expect(userCurvePub).not.toBeNull();
    const sealed = boxSeal(sessionKey, userCurvePub!, convertSecretKey(machine.secretKey));

    const machineCurvePub = convertPublicKey(machine.publicKey);
    const opened = boxOpen(sealed, machineCurvePub!, convertSecretKey(user.secretKey));
    expect(opened).toBe(sessionKey);
  });

  it("returns null when opened with the wrong recipient key", () => {
    const machine = generateSigningKeyPair();
    const user = generateSigningKeyPair();
    const stranger = generateSigningKeyPair();
    const sealed = boxSeal(generateSymmetricKey(), convertPublicKey(user.publicKey)!, convertSecretKey(machine.secretKey));
    expect(boxOpen(sealed, convertPublicKey(machine.publicKey)!, convertSecretKey(stranger.secretKey))).toBeNull();
  });

  it("convertPublicKey returns null for an invalid point", () => {
    const invalid = new Uint8Array(32);
    invalid[0] = 2; // y = 2 is not on the ed25519 curve
    expect(convertPublicKey(b64(invalid))).toBeNull();
  });

  // Issue #144 C7. The guard has to hold for a call site that never called convertPublicKey, so
  // these seal to the raw curve key. Measured before the guard moved into boxSeal: this returned
  // an ordinary Sealed that a stranger holding no secret opened.
  it("boxSeal itself refuses a low-order recipient key", () => {
    const machine = generateSigningKeyPair();
    const senderCurveSecret = convertSecretKey(machine.secretKey);
    // What ed2curve produces for the two on-curve ed25519 small-order points: y = 1 -> u = 0,
    // y = 0 -> u = 1.
    const uZero = new Uint8Array(32);
    const uOne = new Uint8Array(32);
    uOne[0] = 1;

    for (const u of [uZero, uOne]) {
      expect(() => boxSeal(generateSymmetricKey(), b64(u), senderCurveSecret))
        .toThrow("recipient curve25519 public key is low order and cannot carry a secret");
    }
  });

  it("rejects a wrong-length recipient key before it looks at the message", () => {
    // Ordering, not just outcome: `cadre-crypto` must decode the recipient key first (its guard
    // cannot run otherwise), so this has to fail on the key even when the message is also junk,
    // or the two implementations would name different faults for the same call. Same message text
    // as CryptoError::BadLength.
    const sender = convertSecretKey(generateSigningKeyPair().secretKey);
    expect(() => boxSeal("!!!not base64!!!", b64(new Uint8Array(31)), sender))
      .toThrow("curve public key must be 32 bytes, got 31");
    expect(() => boxSeal(generateSymmetricKey(), b64(new Uint8Array(33)), sender))
      .toThrow("curve public key must be 32 bytes, got 33");
  });

  it("boxOpen still opens a box sealed to a low-order key, so nothing already sealed is orphaned", () => {
    // The guard is a write-path refusal only, and this is what that has to mean: a box that a
    // pre-hardening boxSeal could have written must still open to its original plaintext.
    //
    // Asserting merely that boxOpen "does not throw" would pass vacuously — it returns null for
    // any authentication failure — so the box is built here the way the old code built it (nacl.box
    // straight to the all-zero curve key) and the recovered plaintext is compared.
    const zeroCurveKey = new Uint8Array(32);
    const message = generateSymmetricKey();
    const nonce = nacl.randomBytes(nacl.box.nonceLength);
    const senderCurveSecret = convertSecretKey(generateSigningKeyPair().secretKey);
    const legacy = {
      nonce: b64(nonce),
      ciphertext: b64(nacl.box(b64decode(message), nonce, zeroCurveKey, b64decode(senderCurveSecret))),
    };

    // And this is why sealing to it was the bug: X25519(anything, 0) = 0 on both sides, so any
    // secret at all opens it. The box is readable, which is the point of the assertion, and
    // readable by a stranger, which is the point of the refusal.
    expect(boxOpen(legacy, b64(zeroCurveKey), b64(nacl.randomBytes(32)))).toBe(message);
  });
});

describe("recovery code KDF", () => {
  it("generates a code that is grouped, uppercase, base32-ish", () => {
    const code = generateRecoveryCode();
    expect(code).toMatch(/^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
    expect(generateRecoveryCode()).not.toEqual(code);
  });

  it("derives a stable 32-byte key from (code, salt)", async () => {
    const salt = "c2FsdHNhbHRzYWx0c2E=";
    const k1 = await deriveRecoveryKey("ABCD-EFGH-JKLM-NPQR", salt);
    const k2 = await deriveRecoveryKey("ABCD-EFGH-JKLM-NPQR", salt);
    expect(k1).toEqual(k2);
    expect(k1).not.toEqual(await deriveRecoveryKey("ABCD-EFGH-JKLM-NPQS", salt));
  });

  it("round-trips a secret through the code wrap", async () => {
    const usk = generateSymmetricKey();
    const code = generateRecoveryCode();
    const wrap = await sealWithRecoveryCode(usk, code);
    expect(wrap.salt).toBeTruthy();
    expect(wrap.nonce).toBeTruthy();
    expect(wrap.ciphertext).toBeTruthy();
    expect(await openWithRecoveryCode(wrap, code)).toEqual(usk);
    expect(await openWithRecoveryCode(wrap, generateRecoveryCode())).toBeNull();
  });
});

describe("root wrap under an account password", () => {
  it("round-trips a root through the password wrap", async () => {
    const usk = generateSymmetricKey();
    const wrap = await sealRootWithPassword(usk, "correct horse battery staple");
    expect(await openRootWithPassword(wrap, "correct horse battery staple")).toEqual(usk);
    expect(await openRootWithPassword(wrap, "Correct horse battery staple")).toBeNull();
  });

  /*
   * The bug this whole function exists to avoid.
   *
   * `deriveRecoveryKey` strips hyphens, because a recovery code is rendered in hyphenated groups.
   * Route a *password* through it and every password containing "-" seals under a wrap it cannot
   * reopen -- and the user is told their correct password is wrong, which is indistinguishable
   * from having genuinely forgotten it. Two passwords differing only by hyphens must derive
   * different keys.
   */
  it("does not strip hyphens, unlike the recovery-code KDF", async () => {
    const salt = "c2FsdHNhbHRzYWx0c2E=";
    expect(await deriveRootKeyFromPassword("a-b-c", salt))
      .not.toEqual(await deriveRootKeyFromPassword("abc", salt));

    // And the recovery-code KDF really does conflate them, so the line above is guarding against
    // a live hazard rather than a hypothetical one.
    expect(await deriveRecoveryKey("a-b-c", salt)).toEqual(await deriveRecoveryKey("abc", salt));
  });

  /*
   * Domain separation: the same string is a different key as a password than as a code, so a wrap
   * of one kind cannot be opened by a passphrase of the other. The two live side by side in
   * `UserRootWrap`, and a confused caller should get null rather than a plausible success on the
   * wrong key.
   */
  it("derives a different key from the recovery-code KDF for the same input", async () => {
    const salt = "c2FsdHNhbHRzYWx0c2E=";
    const shared = "ABCDEFGHJKLMNPQR";
    expect(await deriveRootKeyFromPassword(shared, salt))
      .not.toEqual(await deriveRecoveryKey(shared, salt));
  });

  it("derives a stable key, and a different one per salt", async () => {
    const a = "c2FsdHNhbHRzYWx0c2E=";
    const b = "dDJsdHNhbHRzYWx0c2E=";
    expect(await deriveRootKeyFromPassword("pw", a)).toEqual(await deriveRootKeyFromPassword("pw", a));
    // Two accounts with the same password must not share a wrapping key.
    expect(await deriveRootKeyFromPassword("pw", a)).not.toEqual(await deriveRootKeyFromPassword("pw", b));
  });

  it("resolves null for a corrupt wrap rather than rejecting", async () => {
    const wrap = { salt: "!!!not-base64!!!", nonce: "", ciphertext: "" };
    await expect(openRootWithPassword(wrap, "pw")).resolves.toBeNull();
  });

  /*
   * A fresh salt per seal. Two seals of the same root under the same password must differ, or the
   * wrap column would leak that a password change was a no-op.
   */
  it("uses a fresh salt for every seal", async () => {
    const usk = generateSymmetricKey();
    const first = await sealRootWithPassword(usk, "pw");
    const second = await sealRootWithPassword(usk, "pw");
    expect(first.salt).not.toEqual(second.salt);
    expect(first.ciphertext).not.toEqual(second.ciphertext);
    // Both still open, so the freshness is in the salt and not in a lost key.
    expect(await openRootWithPassword(second, "pw")).toEqual(usk);
  });
});
