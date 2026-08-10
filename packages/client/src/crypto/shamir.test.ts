// @vitest-environment node
import { describe, expect, it } from "vitest";
import { generateSigningKeyPair } from "@cadre/crypto";
import { buildGuardianShares, buildOrgShares, openSealedShare, reconstructFromOpenedShares, reconstructFromShares } from "./shamir.js";

function device(deviceId: string) {
  const keys = generateSigningKeyPair();
  return { deviceId, publicKey: keys.publicKey, secretKey: keys.secretKey };
}

/**
 * The property under test is "these shares do not yield the secret". Today's library
 * interpolates below the threshold and hands back garbage; a future one could reject
 * instead. Both satisfy the property, so accept either and only fail on the secret.
 */
async function doesNotReconstruct(sharesB64: string[], secretB64: string): Promise<void> {
  const outcome = await reconstructFromOpenedShares(sharesB64).catch(() => "<rejected>");
  expect(outcome).not.toBe(secretB64);
}

describe("client Shamir orchestration", () => {
  it("splits, seals, opens, and reconstructs guardian shares", async () => {
    const recovery = generateSigningKeyPair();
    const guardians = [device("g1"), device("g2"), device("g3")];

    const payload = await buildGuardianShares(
      "u-1",
      recovery.secretKey,
      guardians.map(({ deviceId, publicKey }) => ({ deviceId, publicKey })),
      2,
    );

    expect(payload).toMatchObject({ userId: "u-1", threshold: 2, totalShares: 3 });
    expect(payload.shares).toHaveLength(3);
    const share1 = openSealedShare(payload.shares[0]!, guardians[0]!.secretKey);
    const share2 = openSealedShare(payload.shares[1]!, guardians[1]!.secretKey);
    await expect(reconstructFromOpenedShares([share1, share2])).resolves.toBe(recovery.secretKey);
  });

  it("splits, seals, opens, and reconstructs org-key shares", async () => {
    const orgKey = generateSigningKeyPair();
    const admins = [device("a1"), device("a2"), device("a3")];

    const shares = await buildOrgShares(
      orgKey.secretKey,
      admins.map(({ deviceId, publicKey }) => ({ deviceId, publicKey })),
      2,
    );

    expect(shares.map((share) => share.adminDeviceId)).toEqual(["a1", "a2", "a3"]);
    const opened = [
      openSealedShare(shares[0]!, admins[0]!.secretKey),
      openSealedShare(shares[2]!, admins[2]!.secretKey),
    ];
    await expect(reconstructFromOpenedShares(opened)).resolves.toBe(orgKey.secretKey);
  });

  it("honours a 3-of-5 guardian threshold: two shares cannot reconstruct, three can", async () => {
    const recovery = generateSigningKeyPair();
    const guardians = [device("g1"), device("g2"), device("g3"), device("g4"), device("g5")];

    const payload = await buildGuardianShares(
      "u-1",
      recovery.secretKey,
      guardians.map(({ deviceId, publicKey }) => ({ deviceId, publicKey })),
      3,
    );

    expect(payload).toMatchObject({ threshold: 3, totalShares: 5 });
    const opened = payload.shares.map((share, index) =>
      openSealedShare(share, guardians[index]!.secretKey),
    );

    await doesNotReconstruct(opened.slice(0, 2), recovery.secretKey);
    await doesNotReconstruct([opened[1]!, opened[4]!], recovery.secretKey);
    // At the threshold, any subset reconstructs.
    await expect(reconstructFromOpenedShares(opened.slice(0, 3))).resolves.toBe(recovery.secretKey);
    await expect(reconstructFromOpenedShares([opened[0]!, opened[2]!, opened[4]!])).resolves.toBe(recovery.secretKey);
  });

  it("honours a 3-of-5 org-key threshold: two shares cannot reconstruct, three can", async () => {
    const orgKey = generateSigningKeyPair();
    const admins = [device("a1"), device("a2"), device("a3"), device("a4"), device("a5")];

    const shares = await buildOrgShares(
      orgKey.secretKey,
      admins.map(({ deviceId, publicKey }) => ({ deviceId, publicKey })),
      3,
    );

    expect(shares).toHaveLength(5);
    const opened = shares.map((share, index) => openSealedShare(share, admins[index]!.secretKey));

    await doesNotReconstruct(opened.slice(0, 2), orgKey.secretKey);
    await doesNotReconstruct([opened[2]!, opened[3]!], orgKey.secretKey);
    await expect(reconstructFromOpenedShares(opened.slice(0, 3))).resolves.toBe(orgKey.secretKey);
    await expect(reconstructFromOpenedShares([opened[1]!, opened[3]!, opened[4]!])).resolves.toBe(orgKey.secretKey);
  });

  it("reconstructs from sealed shares when the same recipient can open the quorum", async () => {
    const recovery = generateSigningKeyPair();
    const guardian = device("g1");
    const payload = await buildGuardianShares(
      "u-1",
      recovery.secretKey,
      [
        { deviceId: "g1-a", publicKey: guardian.publicKey },
        { deviceId: "g1-b", publicKey: guardian.publicKey },
        { deviceId: "g1-c", publicKey: guardian.publicKey },
      ],
      2,
    );

    await expect(reconstructFromShares([payload.shares[0]!, payload.shares[1]!], guardian.secretKey))
      .resolves.toBe(recovery.secretKey);
  });
});
