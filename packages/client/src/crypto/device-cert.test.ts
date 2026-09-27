import { describe, expect, it } from "vitest";
import { generateSigningKeyPair } from "@cadre/crypto";
import type { DeviceCertBody } from "@cadre/protocol";
import { issueDeviceCert, verifyDeviceCert } from "./device-cert.js";

/**
 * Device certificates.
 *
 * Every test here is a substitution the relay could otherwise perform. A relay stores and serves
 * these and cannot forge one -- the signature is made by a root it never receives -- but it *can*
 * serve a genuine certificate beside the wrong key, the wrong device, or under a different account
 * root, and each of those has to be refused separately.
 *
 * Node rather than jsdom: tweetnacl's `instanceof Uint8Array` rejects jsdom's foreign-realm arrays.
 *
 * @vitest-environment node
 */
const root = generateSigningKeyPair();
const device = generateSigningKeyPair();

function body(overrides: Partial<DeviceCertBody> = {}): DeviceCertBody {
  return {
    userId: "u-1",
    deviceId: "d-1",
    devicePublicKey: device.publicKey,
    upk: root.publicKey,
    issuedAt: "2026-09-08T12:00:00.000Z",
    ...overrides,
  };
}

function verify(overrides: Parameters<typeof verifyDeviceCert>[0]) {
  return verifyDeviceCert(overrides);
}

describe("device certificates", () => {
  it("verifies a certificate the account root issued", () => {
    const { cert, sig } = issueDeviceCert(root.secretKey, body());

    expect(
      verify({ pinnedUpk: root.publicKey, userId: "u-1", deviceId: "d-1", devicePublicKey: device.publicKey, cert, sig }),
    ).toBe("ok");
  });

  // Every device that predates certificates has none, and a daemon that treated absent as invalid
  // would stop sealing to the whole existing fleet the moment it upgraded.
  it("reports an absent certificate as uncertified, not invalid", () => {
    expect(verify({ pinnedUpk: root.publicKey, userId: "u-1", deviceId: "d-1", devicePublicKey: device.publicKey })).toBe("no-cert");
  });

  /*
   * **The substitution the whole mechanism exists to stop.** A relay serving a genuine certificate
   * beside a key of its own choosing would be sealed the session key by a verifier that only
   * checked the signature.
   */
  it("refuses a certificate served beside a different device key", () => {
    const { cert, sig } = issueDeviceCert(root.secretKey, body());
    const impostor = generateSigningKeyPair();

    expect(
      verify({ pinnedUpk: root.publicKey, userId: "u-1", deviceId: "d-1", devicePublicKey: impostor.publicKey, cert, sig }),
    ).toBe("wrong-device");
  });

  // The mirror image: the right key re-filed under a different device row.
  it("refuses a certificate re-filed under a different device id", () => {
    const { cert, sig } = issueDeviceCert(root.secretKey, body());

    expect(
      verify({ pinnedUpk: root.publicKey, userId: "u-1", deviceId: "d-2", devicePublicKey: device.publicKey, cert, sig }),
    ).toBe("wrong-device");
  });

  /*
   * A certificate from another account generation. Distinguished from a bad signature because the
   * responses differ: a reset root is expected and is fixed by re-enrolling the machine, while a
   * bad signature is corruption or a forgery attempt.
   */
  it("names a mismatched root rather than reporting a bad signature", () => {
    const other = generateSigningKeyPair();
    const { cert, sig } = issueDeviceCert(other.secretKey, body({ upk: other.publicKey }));

    expect(
      verify({ pinnedUpk: root.publicKey, userId: "u-1", deviceId: "d-1", devicePublicKey: device.publicKey, cert, sig }),
    ).toBe("wrong-root");
  });

  // A signature from something that is not the pinned root, while *claiming* to be it.
  it("refuses a signature that the pinned root did not make", () => {
    const impostorRoot = generateSigningKeyPair();
    // The body still names the real root, so the `wrong-root` check passes and the signature is
    // what has to catch it.
    const { cert, sig } = issueDeviceCert(impostorRoot.secretKey, body());

    expect(
      verify({ pinnedUpk: root.publicKey, userId: "u-1", deviceId: "d-1", devicePublicKey: device.publicKey, cert, sig }),
    ).toBe("bad-signature");
  });

  /*
   * The signature covers the whole body, so editing any member after signing invalidates it.
   *
   * Tested on `issuedAt` because it is now the only member with no explicit comparison behind it --
   * the account, the root, the device id and the key are each checked by name above, so tampering
   * with any of those would be caught by that check and would prove nothing about the signature.
   * This is what shows the signature itself is load-bearing rather than decorative.
   */
  it("refuses a body edited after signing", () => {
    const { cert, sig } = issueDeviceCert(root.secretKey, body());
    const tampered = { ...cert, issuedAt: "2020-01-01T00:00:00.000Z" };

    expect(
      verify({ pinnedUpk: root.publicKey, userId: "u-1", deviceId: "d-1", devicePublicKey: device.publicKey, cert: tampered, sig }),
    ).toBe("bad-signature");
  });

  /*
   * Signing `userId` is not the same as checking it, and the first version of this verifier signed
   * it and never looked. A genuine certificate for one account then verifies inside another's
   * device listing whenever the two share a root -- exactly the cross-account substitution the
   * field was added to close.
   */
  it("refuses a certificate issued for a different account", () => {
    const { cert, sig } = issueDeviceCert(root.secretKey, body({ userId: "u-other" }));

    expect(
      verify({
        pinnedUpk: root.publicKey,
        userId: "u-1",
        deviceId: "d-1",
        devicePublicKey: device.publicKey,
        cert,
        sig,
      }),
    ).toBe("wrong-account");
  });

  // A listing that omits the id must not fail for that reason alone: `DeviceKey.deviceId` is
  // optional on the wire, and the account said nothing wrong.
  it("accepts a certificate when the caller has no device id to compare", () => {
    const { cert, sig } = issueDeviceCert(root.secretKey, body());

    expect(
      verify({ pinnedUpk: root.publicKey, userId: "u-1", deviceId: undefined, devicePublicKey: device.publicKey, cert, sig }),
    ).toBe("ok");
  });
});
