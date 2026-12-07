import { describe, expect, it } from "vitest";
import { generateSigningKeyPair } from "@cadre/crypto";
import { deviceKeyFingerprint, deviceSas } from "./device-sas.js";

/**
 * The comparison code.
 *
 * Its only job is to be a *fingerprint of the device public key* that a person will actually read.
 * So what is worth asserting is that it is a function of the key and the account and nothing else,
 * that it is stable, and that it changes when the key does -- because the substitution it prevents
 * is "the relay served a different key than the one on the machine in front of you".
 *
 * @vitest-environment node
 */
describe("deviceSas", () => {
  it("is six digits, grouped", () => {
    const device = generateSigningKeyPair();
    expect(deviceSas("u-1", device.publicKey)).toMatch(/^\d{3}-\d{3}$/);
  });

  // Both machines compute it independently from the key each holds, so the same inputs must give
  // the same digits on both -- there is no channel over which to reconcile a disagreement.
  it("is stable for the same key and account", () => {
    const device = generateSigningKeyPair();
    expect(deviceSas("u-1", device.publicKey)).toBe(deviceSas("u-1", device.publicKey));
  });

  /*
   * **The property the whole mechanism rests on.** If two different keys could share a code, a
   * relay could substitute one for the other after the user compared -- and the comparison would
   * have authorised a key nobody looked at.
   */
  it("differs for different device keys", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 64; i += 1) {
      seen.add(deviceSas("u-1", generateSigningKeyPair().publicKey));
    }
    // Not a uniqueness proof -- 64 draws from a 10^6 space collide with probability ~0.2%, and a
    // test that asserted no collisions would be flaky by construction. What this catches is a
    // derivation that ignores its input, which is the failure that matters and which would collapse
    // this to a single value.
    expect(seen.size).toBeGreaterThan(60);
  });

  // Bound to the account, so one device enrolled under two accounts does not present the same
  // digits -- and so this hash cannot collide with another use of the same key elsewhere.
  it("differs for the same key under a different account", () => {
    const device = generateSigningKeyPair();
    expect(deviceSas("u-1", device.publicKey)).not.toBe(deviceSas("u-2", device.publicKey));
  });

  // A key that will not decode must fail loudly rather than produce plausible digits: a code
  // computed from garbage is a code that cannot match, presented as though it could.
  it("throws on a key that is not base64", () => {
    expect(() => deviceSas("u-1", "!!!not-base64!!!")).toThrow();
  });
});

describe("deviceKeyFingerprint", () => {
  it("produces a stable grouped six-digit code independent of userId and distinct from deviceSas", () => {
    const device = generateSigningKeyPair();
    const fp = deviceKeyFingerprint(device.publicKey);
    expect(fp).toMatch(/^\d{3}-\d{3}$/);
    expect(deviceKeyFingerprint(device.publicKey)).toBe(fp);
    expect(fp).not.toBe(deviceSas("u-1", device.publicKey));
  });

  it("throws on invalid base64", () => {
    expect(() => deviceKeyFingerprint("!!!not-base64!!!")).toThrow();
  });
});
