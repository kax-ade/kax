import nacl from "tweetnacl";
import { describe, expect, it } from "vitest";
import { b64, b64decode, generateInviteCode, verifySignature } from "./crypto.js";

describe("crypto helpers", () => {
  it("verifies a detached ed25519 signature (and rejects a forged one)", () => {
    const kp = nacl.sign.keyPair();
    const nonce = nacl.randomBytes(32);
    const sig = nacl.sign.detached(nonce, kp.secretKey);
    expect(verifySignature(b64(nonce), b64(sig), b64(kp.publicKey))).toBe(true);
    const other = nacl.sign.keyPair();
    expect(verifySignature(b64(nonce), b64(sig), b64(other.publicKey))).toBe(false);
  });

  it("round-trips base64", () => {
    const bytes = nacl.randomBytes(16);
    expect(b64decode(b64(bytes))).toEqual(bytes);
  });

  it("generates distinct, url-safe invite codes", () => {
    const a = generateInviteCode();
    const b = generateInviteCode();
    expect(a).not.toEqual(b);
    expect(a).toMatch(/^[A-Z2-7]{10}$/);
  });
});
