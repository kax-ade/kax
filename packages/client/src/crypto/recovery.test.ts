// @vitest-environment node
import { describe, expect, it } from "vitest";
import { generateSigningKeyPair } from "@cadre/crypto";
import { buildProvisioning, openUskFromDeviceWrap, recoverUskFromCode, sealUskForDevice } from "./recovery.js";

describe("client recovery orchestration", () => {
  it("builds provisioning material that round-trips via code and via device wrap", async () => {
    const device = generateSigningKeyPair();
    const { recoveryPublicKey, recoverySecretKey, recoveryCodeWrap, deviceWrap, recoveryCode, usk } =
      await buildProvisioning({ deviceId: "dev1", devicePublicKey: device.publicKey, deviceSecretKey: device.secretKey });

    expect(usk).toEqual(recoverySecretKey);
    expect(deviceWrap.senderPublicKey).toEqual(recoveryPublicKey);
    expect(await recoverUskFromCode({ recoveryCodeWrap }, recoveryCode)).toEqual(usk);

    const recovered = openUskFromDeviceWrap(
      { boxed: deviceWrap.boxed, nonce: deviceWrap.nonce, senderPublicKey: recoveryPublicKey },
      device.secretKey,
    );
    expect(recovered).toEqual(usk);
  });

  it("an existing device can seal USK to a sibling device", async () => {
    const a = generateSigningKeyPair();
    const b = generateSigningKeyPair();
    const { usk, recoveryPublicKey, recoverySecretKey } =
      await buildProvisioning({ deviceId: "a", devicePublicKey: a.publicKey, deviceSecretKey: a.secretKey });

    const wrap = sealUskForDevice(usk, recoverySecretKey, "b", b.publicKey, recoveryPublicKey);

    expect(wrap.senderPublicKey).toEqual(recoveryPublicKey);
    expect(openUskFromDeviceWrap({ boxed: wrap.boxed, nonce: wrap.nonce, senderPublicKey: wrap.senderPublicKey }, b.secretKey)).toEqual(usk);
  });
});
