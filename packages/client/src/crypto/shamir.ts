import {
  boxOpen,
  boxSeal,
  combineShares,
  convertPublicKey,
  convertSecretKey,
  generateSigningKeyPair,
  signingKeyMatchesPublicKey,
  splitShares,
} from "@cadre/crypto";
import type { OrgRecoveryProvisionRequest, RecoveryShareProvisionRequest } from "@cadre/protocol";

export type RecoveryShareTarget = {
  deviceId: string;
  publicKey: string;
};

export type SealedRecoveryShare = {
  sealedShare: string;
  nonce: string;
  senderPublicKey: string;
};

function sealShareForDevice(shareB64: string, recipientPublicKeyB64: string): SealedRecoveryShare {
  const recipientCurvePublicKey = convertPublicKey(recipientPublicKeyB64);
  if (recipientCurvePublicKey === null) throw new Error("invalid recipient public key");

  const sender = generateSigningKeyPair();
  const sealed = boxSeal(shareB64, recipientCurvePublicKey, convertSecretKey(sender.secretKey));
  return {
    sealedShare: sealed.ciphertext,
    nonce: sealed.nonce,
    senderPublicKey: sender.publicKey,
  };
}

export async function buildGuardianShares(
  userId: string,
  uskB64: string,
  guardians: RecoveryShareTarget[],
  threshold: number,
): Promise<RecoveryShareProvisionRequest> {
  const shares = await splitShares(uskB64, threshold, guardians.length);
  return {
    userId,
    threshold,
    totalShares: guardians.length,
    shares: guardians.map((guardian, index) => ({
      guardianDeviceId: guardian.deviceId,
      ...sealShareForDevice(shares[index]!, guardian.publicKey),
    })),
  };
}

export async function buildOrgShares(
  oskB64: string,
  admins: RecoveryShareTarget[],
  threshold: number,
): Promise<OrgRecoveryProvisionRequest["shares"]> {
  const shares = await splitShares(oskB64, threshold, admins.length);
  return admins.map((admin, index) => ({
    adminDeviceId: admin.deviceId,
    ...sealShareForDevice(shares[index]!, admin.publicKey),
  }));
}

export function openSealedShare(
  sealed: SealedRecoveryShare,
  recipientDeviceSecretKeyB64: string,
): string {
  const senderCurvePublicKey = convertPublicKey(sealed.senderPublicKey);
  if (senderCurvePublicKey === null) throw new Error("invalid sender public key");

  const share = boxOpen(
    { ciphertext: sealed.sealedShare, nonce: sealed.nonce },
    senderCurvePublicKey,
    convertSecretKey(recipientDeviceSecretKeyB64),
  );
  if (share === null) throw new Error("unable to open recovery share");
  return share;
}

/**
 * A quorum that did not reconstruct a usable key.
 *
 * Its message is the whole point of the check: without it the caller walks away with 64 bytes of
 * plausible garbage and the failure surfaces later as "your archive is corrupt", pointing at the
 * archive instead of at the ceremony.
 */
export class ReconstructedKeyMismatchError extends Error {
  constructor() {
    super(
      "the shares did not reconstruct the expected key: one of them is corrupt, they belong to " +
        "a different share set (for org recovery, to a different org key generation), or fewer " +
        "than the threshold were supplied. Shares carry no MAC and no threshold, so recovery " +
        "cannot say which of the three it is, nor name the share at fault - re-enter the quorum, " +
        "checking each share.",
    );
    this.name = "ReconstructedKeyMismatchError";
  }
}

/**
 * Authenticates a reconstruction: `true` when these shares produced the key they should have.
 *
 * The integrity check issue #143 decided on, and the reason it lives *here* rather than in
 * `combineShares`. The primitive works over a format carrying neither a MAC nor a threshold, so it
 * genuinely cannot tell a corrupt share from a good one — and giving it the ability would mean
 * changing bytes that guardians and admins already hold. The recovery layer has the missing
 * information instead, so this is where it is used.
 *
 * It is a *function* rather than an expected public key because the two flows know different
 * things, and getting that wrong locks people out (see {@link matchesPublicKey} and
 * `orgSecretOpensArchive` in `./archive-reader.js`).
 *
 * What any of these checks detect: a flipped bit in a share, fewer than `threshold` shares, and a
 * share from a different set — all three land as the same wrong key. What none of them detect:
 * *which* share was bad. Only a format change could name a guardian, and that is the option #143
 * declined, because shares already issued do not carry one.
 */
export type ReconstructionCheck = (secretB64: string) => boolean;

/**
 * The check for a reconstruction whose public key is known and unambiguous — guardian recovery,
 * where the user's recovery public key is the public half of the very USK being reconstructed.
 *
 * Deliberately **not** used for archive org recovery: `ArchiveInfo.orgRecoveryPublicKey` is the
 * workspace's *current* org key (the relay resolves it live, `archive_routes.go` `decorate`), while
 * an archive keeps the generation it was written under and `RecoveryConfigPanel` mints a new org
 * key on every save. Checking an old archive against the current key would reject the correct
 * quorum and make break-glass impossible.
 */
export function matchesPublicKey(expectedPublicKeyB64: string): ReconstructionCheck {
  return (secretB64) => signingKeyMatchesPublicKey(secretB64, expectedPublicKeyB64);
}

function verifyReconstructed(secretB64: string, check: ReconstructionCheck): string {
  if (!check(secretB64)) throw new ReconstructedKeyMismatchError();
  return secretB64;
}

/**
 * @param check authenticates the reconstruction. Required, not optional: an integrity check a
 * caller can forget is one that will be forgotten.
 */
export async function reconstructFromShares(
  sealedShares: SealedRecoveryShare[],
  recipientDeviceSecretKeyB64: string,
  check: ReconstructionCheck,
): Promise<string> {
  const shares = sealedShares.map((share) => openSealedShare(share, recipientDeviceSecretKeyB64));
  return verifyReconstructed(await combineShares(shares), check);
}

/** @param check see {@link reconstructFromShares}. */
export async function reconstructFromOpenedShares(
  sharesB64: string[],
  check: ReconstructionCheck,
): Promise<string> {
  return verifyReconstructed(await combineShares(sharesB64), check);
}
