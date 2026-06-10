import nacl from "tweetnacl";
import { describe, expect, it } from "vitest";
import { RelayAuth } from "./auth.js";
import { b64, b64decode } from "./crypto.js";

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");

describe("RelayAuth", () => {
  it("issues a challenge and verifies a correct signature (single-use)", () => {
    const auth = new RelayAuth(SECRET);
    const kp = nacl.sign.keyPair();
    const { challengeId, nonce } = auth.createChallenge(b64(kp.publicKey));
    const sig = b64(nacl.sign.detached(b64decode(nonce), kp.secretKey));
    expect(auth.verifyChallenge(challengeId, sig)).toBe(b64(kp.publicKey));
    expect(auth.verifyChallenge(challengeId, sig)).toBeNull(); // replay
  });

  it("rejects bad signatures and expired challenges", () => {
    const auth = new RelayAuth(SECRET, 3600, 1_000);
    const kp = nacl.sign.keyPair();
    const intruder = nacl.sign.keyPair();
    const a = auth.createChallenge(b64(kp.publicKey), 1_000_000);
    const badSig = b64(nacl.sign.detached(b64decode(a.nonce), intruder.secretKey));
    expect(auth.verifyChallenge(a.challengeId, badSig, 1_000_500)).toBeNull();
    const b = auth.createChallenge(b64(kp.publicKey), 1_000_000);
    const goodSig = b64(nacl.sign.detached(b64decode(b.nonce), kp.secretKey));
    expect(auth.verifyChallenge(b.challengeId, goodSig, 1_002_000)).toBeNull(); // past TTL
  });

  it("round-trips a JWT and rejects tampering", async () => {
    const auth = new RelayAuth(SECRET);
    const token = await auth.issueToken({ kind: "machine", id: "m-1" });
    expect(await auth.checkToken(token)).toEqual({ kind: "machine", id: "m-1" });
    expect(await auth.checkToken(token.slice(0, -2) + "xx")).toBeNull();
    expect(await auth.checkToken("not-a-jwt")).toBeNull();
  });

  it("expires tokens", async () => {
    const auth = new RelayAuth(SECRET, 0);
    const token = await auth.issueToken({ kind: "machine", id: "m-1" });
    expect(await auth.checkToken(token)).toBeNull();
  });

  it("prunes expired challenges on create", () => {
    const auth = new RelayAuth(SECRET);
    const kp = nacl.sign.keyPair();
    const first = auth.createChallenge(b64(kp.publicKey), 1_000_000);
    const firstSig = b64(nacl.sign.detached(b64decode(first.nonce), kp.secretKey));
    auth.createChallenge(b64(kp.publicKey), 10_000_000);
    expect(auth.verifyChallenge(first.challengeId, firstSig, 1_000_001)).toBeNull();
  });
});
