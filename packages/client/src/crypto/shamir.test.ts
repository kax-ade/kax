// @vitest-environment node
import { describe, expect, it } from "vitest";
import { b64, b64decode, generateSigningKeyPair } from "@cadre/crypto";
import {
  buildGuardianShares,
  buildOrgShares,
  matchesPublicKey,
  openSealedShare,
  ReconstructedKeyMismatchError,
  reconstructFromOpenedShares,
  reconstructFromShares,
} from "./shamir.js";

function device(deviceId: string) {
  const keys = generateSigningKeyPair();
  return { deviceId, publicKey: keys.publicKey, secretKey: keys.secretKey };
}

/**
 * The property under test is "these shares do not yield the secret". Today's library
 * interpolates below the threshold and hands back garbage; a future one could reject
 * instead. Both satisfy the property, so accept either and only fail on the secret.
 */
async function doesNotReconstruct(sharesB64: string[], key: { secretKey: string; publicKey: string }): Promise<void> {
  const outcome = await reconstructFromOpenedShares(sharesB64, matchesPublicKey(key.publicKey)).catch(() => "<rejected>");
  expect(outcome).not.toBe(key.secretKey);
}

function flipBit(shareB64: string, byteIndex: number): string {
  const bytes = b64decode(shareB64);
  bytes[byteIndex] = (bytes[byteIndex] as number) ^ 0x01;
  return b64(bytes);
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
    await expect(reconstructFromOpenedShares([share1, share2], matchesPublicKey(recovery.publicKey))).resolves.toBe(recovery.secretKey);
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
    await expect(reconstructFromOpenedShares(opened, matchesPublicKey(orgKey.publicKey))).resolves.toBe(orgKey.secretKey);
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

    await doesNotReconstruct(opened.slice(0, 2), recovery);
    await doesNotReconstruct([opened[1]!, opened[4]!], recovery);
    // At the threshold, any subset reconstructs.
    await expect(reconstructFromOpenedShares(opened.slice(0, 3), matchesPublicKey(recovery.publicKey))).resolves.toBe(recovery.secretKey);
    await expect(reconstructFromOpenedShares([opened[0]!, opened[2]!, opened[4]!], matchesPublicKey(recovery.publicKey))).resolves.toBe(recovery.secretKey);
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

    await doesNotReconstruct(opened.slice(0, 2), orgKey);
    await doesNotReconstruct([opened[2]!, opened[3]!], orgKey);
    await expect(reconstructFromOpenedShares(opened.slice(0, 3), matchesPublicKey(orgKey.publicKey))).resolves.toBe(orgKey.secretKey);
    await expect(reconstructFromOpenedShares([opened[1]!, opened[3]!, opened[4]!], matchesPublicKey(orgKey.publicKey))).resolves.toBe(orgKey.secretKey);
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

    await expect(reconstructFromShares([payload.shares[0]!, payload.shares[1]!], guardian.secretKey, matchesPublicKey(recovery.publicKey)))
      .resolves.toBe(recovery.secretKey);
  });
});

/**
 * Issue #143: `combineShares` cannot authenticate its own output, so the recovery layer does it
 * against the public key it already holds. All three failure modes below produce a *different*
 * 64-byte value that the primitive returns without complaint; each one is silent garbage without
 * the check.
 */
describe("recovery refuses a quorum that does not reconstruct the expected key", () => {
  async function openedQuorum(threshold: number, total: number) {
    const key = generateSigningKeyPair();
    const guardians = Array.from({ length: total }, (_, i) => device(`g${i + 1}`));
    const payload = await buildGuardianShares(
      "u-1",
      key.secretKey,
      guardians.map(({ deviceId, publicKey }) => ({ deviceId, publicKey })),
      threshold,
    );
    const opened = payload.shares.map((share, index) => openSealedShare(share, guardians[index]!.secretKey));
    return { key, opened };
  }

  it("rejects a flipped bit in a share - in either half of the reconstructed key", async () => {
    const { key, opened } = await openedQuorum(2, 3);

    // Byte 0 lands in the *seed* half. Each secret byte rides its own polynomial, so only that
    // byte changes and the reconstructed key's trailing public-key half stays correct: a check
    // that trusted the trailing half (what `nacl.sign.keyPair.fromSecretKey` copies) would pass
    // this one. Byte 40 is the mirror case, in the trailing half.
    for (const byteIndex of [0, 40]) {
      await expect(reconstructFromOpenedShares([flipBit(opened[0]!, byteIndex), opened[1]!], matchesPublicKey(key.publicKey)))
        .rejects.toBeInstanceOf(ReconstructedKeyMismatchError);
    }
  });

  it("rejects fewer than the threshold, which the share format cannot detect on its own", async () => {
    const { key, opened } = await openedQuorum(3, 5);

    await expect(reconstructFromOpenedShares(opened.slice(0, 2), matchesPublicKey(key.publicKey)))
      .rejects.toBeInstanceOf(ReconstructedKeyMismatchError);
  });

  it("rejects a share from a different share set", async () => {
    const mine = await openedQuorum(3, 5);
    const theirs = await openedQuorum(3, 5);

    // The x coordinate is the last byte, and duplicates make the interpolation singular - the
    // primitive refuses those before the check is reached, so pick a foreign share that collides
    // with neither of the two genuine ones and the mismatch is what fails.
    const kept = mine.opened.slice(0, 2);
    const usedX = kept.map((share) => b64decode(share).at(-1));
    const foreign = theirs.opened.find((share) => !usedX.includes(b64decode(share).at(-1)));
    expect(foreign).toBeDefined();

    await expect(reconstructFromOpenedShares([...kept, foreign!], matchesPublicKey(mine.key.publicKey)))
      .rejects.toBeInstanceOf(ReconstructedKeyMismatchError);
  });

  it("says what a mismatch means rather than returning a bare failure", async () => {
    const { key, opened } = await openedQuorum(2, 3);

    await expect(reconstructFromOpenedShares([flipBit(opened[0]!, 0), opened[1]!], matchesPublicKey(key.publicKey)))
      .rejects.toThrow(/did not reconstruct the expected key.*corrupt.*different share set.*fewer than the threshold/s);
  });
});
