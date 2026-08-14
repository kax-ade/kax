import { SignJWT } from "jose";
import nacl from "tweetnacl";
import { describe, expect, it } from "vitest";
import { RelayAuth } from "./auth.js";
import { b64, b64decode } from "./crypto.js";

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");

/**
 * The same JWT with one bit of its signature flipped — a forgery by construction, since
 * base64url encodes a fixed-length byte string injectively, so different bytes always give a
 * different token and HMAC verification always fails.
 *
 * It used to be `token.slice(0, -2) + "xx"`, which only *usually* tampered. An HS256 signature
 * is 32 bytes, which base64url encodes in 43 characters, and the 43rd carries only the low
 * nibble of the last byte, in its top 4 bits — so `w` and `x` decode to the same byte. A token
 * whose signature ended `xw` therefore decoded identically after the substitution and stayed
 * valid, failing the rejection assertion: 485 of 500_000 issued tokens, all of them `xw`
 * (1 in 1031 measured, 1 in 1024 expected — 1/64 for the 42nd character times 1/16 for the
 * 43rd). Same tamper step over the same tokens, flipping a bit: 0 survivors.
 */
function flipSignatureBit(token: string): string {
  const [header, payload, signature] = token.split(".");
  const bytes = Buffer.from(signature, "base64url");
  bytes[0] ^= 0b1;
  return `${header}.${payload}.${bytes.toString("base64url")}`;
}

/**
 * Sign a token with the relay's own secret but an arbitrary claim set.
 *
 * `issueToken` always writes a well-formed `kind`, so no test built on it can reach the
 * `kind` guard in `checkToken` — which is why deleting that guard survived the whole suite.
 * These tokens are cryptographically indistinguishable from real ones; only their shape
 * differs, so a `null` here is the guard talking and not a signature failure.
 */
async function forge(claims: Record<string, unknown>, subject: string | null = "u-1"): Promise<string> {
  let jwt = new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("1h");
  if (subject !== null) jwt = jwt.setSubject(subject);
  return await jwt.sign(SECRET);
}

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
    const forged = flipSignatureBit(token);
    expect(forged).not.toBe(token); // a tampering test that did not tamper proves nothing
    expect(await auth.checkToken(forged)).toBeNull();
    expect(await auth.checkToken("not-a-jwt")).toBeNull();
  });

  it("expires tokens", async () => {
    const auth = new RelayAuth(SECRET, 0);
    const token = await auth.issueToken({ kind: "machine", id: "m-1" });
    expect(await auth.checkToken(token)).toBeNull();
  });

  describe("token shape confusion", () => {
    it("accepts a forged-but-well-formed token, so the rejections below are the kind guard", async () => {
      const auth = new RelayAuth(SECRET);
      expect(await auth.checkToken(await forge({ kind: "user" }, "u-7"))).toEqual({ kind: "user", id: "u-7" });
      expect(await auth.checkToken(await forge({ kind: "machine" }, "m-7"))).toEqual({ kind: "machine", id: "m-7" });
    });

    it("rejects a token with no kind claim at all", async () => {
      const auth = new RelayAuth(SECRET);
      expect(await auth.checkToken(await forge({}))).toBeNull();
    });

    it("rejects a token whose kind claim is null", async () => {
      const auth = new RelayAuth(SECRET);
      expect(await auth.checkToken(await forge({ kind: null }))).toBeNull();
    });

    it("rejects tokens carrying an unrecognised kind", async () => {
      const auth = new RelayAuth(SECRET);
      // "admin"/"root" are the interesting ones: a caller who can pick the claim would pick a
      // privileged-sounding value. "User"/"USER" guard against a case-insensitive comparison.
      for (const kind of ["admin", "root", "relay", "", "User", "USER", "user "]) {
        expect(await auth.checkToken(await forge({ kind }))).toBeNull();
      }
    });

    it("rejects tokens whose kind claim is not a string", async () => {
      const auth = new RelayAuth(SECRET);
      for (const kind of [1, 0, true, false, ["user"], { kind: "user" }]) {
        expect(await auth.checkToken(await forge({ kind }))).toBeNull();
      }
    });

    it("rejects a token with a valid kind but no subject", async () => {
      const auth = new RelayAuth(SECRET);
      expect(await auth.checkToken(await forge({ kind: "user" }, null))).toBeNull();
      expect(await auth.checkToken(await forge({ kind: "user", sub: 42 }, null))).toBeNull();
    });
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
