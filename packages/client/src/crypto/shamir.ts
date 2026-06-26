import {
  boxOpen,
  boxSeal,
  combineShares,
  convertPublicKey,
  convertSecretKey,
  generateSigningKeyPair,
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

export async function reconstructFromShares(
  sealedShares: SealedRecoveryShare[],
  recipientDeviceSecretKeyB64: string,
): Promise<string> {
  const shares = sealedShares.map((share) => openSealedShare(share, recipientDeviceSecretKeyB64));
  return combineShares(shares);
}

export async function reconstructFromOpenedShares(sharesB64: string[]): Promise<string> {
  return combineShares(sharesB64);
}
