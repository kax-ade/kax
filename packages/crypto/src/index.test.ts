import { describe, expect, it } from "vitest";
import {
  b64, b64decode, utf8ToBytes, bytesToUtf8,
  generateSigningKeyPair, signDetached, verifyDetached,
  convertPublicKey, convertSecretKey,
  generateSymmetricKey, splitShares, combineShares,
  secretboxSeal, secretboxOpen, boxSeal, boxOpen,
  generateRecoveryCode,
  deriveRecoveryKey,
  sealWithRecoveryCode,
  openWithRecoveryCode,
  deriveSubkey,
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

describe("deriveSubkey", () => {
  it("derives a deterministic 32-byte secretbox key from a secret and a context tag", () => {
    const { secretKey } = generateSigningKeyPair();
    const a = deriveSubkey(secretKey, "cadre.layout.v1");
    expect(a).toBe(deriveSubkey(secretKey, "cadre.layout.v1"));
    // usable as a secretbox key
    const sealed = secretboxSeal("payload", a);
    expect(secretboxOpen(sealed, a)).toBe("payload");
  });

  it("separates contexts and users", () => {
    const { secretKey } = generateSigningKeyPair();
    const other = generateSigningKeyPair().secretKey;
    expect(deriveSubkey(secretKey, "cadre.layout.v1")).not.toBe(deriveSubkey(secretKey, "cadre.other.v1"));
    expect(deriveSubkey(secretKey, "cadre.layout.v1")).not.toBe(deriveSubkey(other, "cadre.layout.v1"));
    // cross-user: a key derived from another user's secret cannot open the box
    const sealed = secretboxSeal("payload", deriveSubkey(secretKey, "cadre.layout.v1"));
    expect(secretboxOpen(sealed, deriveSubkey(other, "cadre.layout.v1"))).toBeNull();
  });

  it("rejects secrets shorter than 32 bytes", () => {
    expect(() => deriveSubkey(b64(new Uint8Array(0)), "ctx")).toThrow("secret too short");
    expect(() => deriveSubkey(b64(new Uint8Array(16)), "ctx")).toThrow("secret too short");
    // 32-byte and 64-byte secrets succeed
    expect(() => deriveSubkey(b64(new Uint8Array(32)), "ctx")).not.toThrow();
    expect(() => deriveSubkey(b64(new Uint8Array(64)), "ctx")).not.toThrow();
  });

  it("rejects contexts containing NUL bytes", () => {
    const { secretKey } = generateSigningKeyPair();
    expect(() => deriveSubkey(secretKey, "cadre\0layout")).toThrow("context must not contain NUL");
  });
});
