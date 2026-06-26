import {
  boxOpen,
  boxSeal,
  convertPublicKey,
  convertSecretKey,
  generateRecoveryCode,
  generateSigningKeyPair,
  openWithRecoveryCode,
  sealWithRecoveryCode,
  type RecoveryCodeWrap,
} from "@cadre/crypto";
import type { RecoveryWrapEntry } from "@cadre/protocol";

export interface RecoveryProvisioningInput {
  deviceId: string;
  devicePublicKey: string;
  deviceSecretKey: string;
}

export interface RecoveryProvisioningMaterial {
  recoveryPublicKey: string;
  recoverySecretKey: string;
  usk: string;
  recoveryCode: string;
  recoveryCodeWrap: string;
  deviceWrap: RecoveryWrapEntry;
}

export async function buildProvisioning(input: RecoveryProvisioningInput): Promise<RecoveryProvisioningMaterial> {
  const recovery = generateSigningKeyPair();
  const recoveryPublicKey = recovery.publicKey;
  const recoverySecretKey = recovery.secretKey;
  const usk = recoverySecretKey;
  const recoveryCode = generateRecoveryCode();
  const recoveryCodeWrap = JSON.stringify(await sealWithRecoveryCode(usk, recoveryCode));
  const deviceWrap = sealUskForDevice(
    usk,
    recoverySecretKey,
    input.deviceId,
    input.devicePublicKey,
    recoveryPublicKey,
  );

  return { recoveryPublicKey, recoverySecretKey, usk, recoveryCode, recoveryCodeWrap, deviceWrap };
}

export function sealUskForDevice(
  uskB64: string,
  recoverySecretKeyEdB64: string,
  deviceId: string,
  devicePublicKeyEdB64: string,
  recoveryPublicKeyEdB64: string,
): RecoveryWrapEntry {
  const recipientCurvePublicKey = convertPublicKey(devicePublicKeyEdB64);
  if (recipientCurvePublicKey === null) throw new Error("invalid device public key");

  const senderCurveSecretKey = convertSecretKey(recoverySecretKeyEdB64);
  const sealed = boxSeal(uskB64, recipientCurvePublicKey, senderCurveSecretKey);

  return {
    deviceId,
    boxed: sealed.ciphertext,
    nonce: sealed.nonce,
    senderPublicKey: recoveryPublicKeyEdB64,
  };
}

export function openUskFromDeviceWrap(
  wrap: { boxed: string; nonce: string; senderPublicKey: string },
  deviceSecretKeyEdB64: string,
): string | null {
  const senderCurvePublicKey = convertPublicKey(wrap.senderPublicKey);
  if (senderCurvePublicKey === null) return null;

  const recipientCurveSecretKey = convertSecretKey(deviceSecretKeyEdB64);
  return boxOpen({ ciphertext: wrap.boxed, nonce: wrap.nonce }, senderCurvePublicKey, recipientCurveSecretKey);
}

export async function recoverUskFromCode(input: { recoveryCodeWrap: string }, code: string): Promise<string | null> {
  const wrap = JSON.parse(input.recoveryCodeWrap) as RecoveryCodeWrap;
  return openWithRecoveryCode(wrap, code);
}
