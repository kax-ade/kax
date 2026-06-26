import nacl from "tweetnacl";
import ed2curve from "ed2curve";
import { argon2id } from "hash-wasm";
import { split, combine } from "shamir-secret-sharing";

// Browser-safe codecs: no Buffer, no node:crypto. btoa/atob are global in
// browsers and Node >= 16.
export const b64 = (bytes: Uint8Array): string => {
  let bin = "";
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin);
};

export const b64decode = (text: string): Uint8Array => {
  const bin = atob(text);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
};

export const utf8ToBytes = (text: string): Uint8Array => new TextEncoder().encode(text);
export const bytesToUtf8 = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

export interface Sealed {
  nonce: string;
  ciphertext: string;
}

export function generateSigningKeyPair(): { publicKey: string; secretKey: string } {
  const pair = nacl.sign.keyPair();
  return { publicKey: b64(pair.publicKey), secretKey: b64(pair.secretKey) };
}

export function signDetached(messageB64: string, secretKeyB64: string): string {
  return b64(nacl.sign.detached(b64decode(messageB64), b64decode(secretKeyB64)));
}

export function verifyDetached(messageB64: string, signatureB64: string, publicKeyB64: string): boolean {
  try {
    return nacl.sign.detached.verify(b64decode(messageB64), b64decode(signatureB64), b64decode(publicKeyB64));
  } catch {
    return false;
  }
}

/** ed25519 -> curve25519 public key; null when the ed25519 point is invalid. */
export function convertPublicKey(edPublicKeyB64: string): string | null {
  const converted = ed2curve.convertPublicKey(b64decode(edPublicKeyB64));
  return converted ? b64(converted) : null;
}

export function convertSecretKey(edSecretKeyB64: string): string {
  return b64(ed2curve.convertSecretKey(b64decode(edSecretKeyB64)));
}

export function generateSymmetricKey(): string {
  return b64(nacl.randomBytes(nacl.secretbox.keyLength));
}

/** Split a 32-byte secret (b64) into total shares, any threshold of which can reconstruct it. */
export async function splitShares(secretB64: string, threshold: number, total: number): Promise<string[]> {
  const shares = await split(b64decode(secretB64), total, threshold);
  return shares.map((share) => b64(share));
}

/** Combine threshold or more shares (b64) into the original secret (b64). */
export async function combineShares(shareBytesB64: string[]): Promise<string> {
  const shares = shareBytesB64.map((share) => b64decode(share));
  return b64(await combine(shares));
}

export function secretboxSeal(plaintextUtf8: string, keyB64: string): Sealed {
  const nonce = nacl.randomBytes(nacl.secretbox.nonceLength);
  const ciphertext = nacl.secretbox(utf8ToBytes(plaintextUtf8), nonce, b64decode(keyB64));
  return { nonce: b64(nonce), ciphertext: b64(ciphertext) };
}

export function secretboxOpen(sealed: Sealed, keyB64: string): string | null {
  try {
    const opened = nacl.secretbox.open(b64decode(sealed.ciphertext), b64decode(sealed.nonce), b64decode(keyB64));
    return opened ? bytesToUtf8(opened) : null;
  } catch {
    return null;
  }
}

/** Seal base64 message bytes (a symmetric key) from sender to recipient (curve25519 keys). */
export function boxSeal(messageB64: string, recipientCurvePublicKeyB64: string, senderCurveSecretKeyB64: string): Sealed {
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const ciphertext = nacl.box(
    b64decode(messageB64), nonce,
    b64decode(recipientCurvePublicKeyB64), b64decode(senderCurveSecretKeyB64),
  );
  return { nonce: b64(nonce), ciphertext: b64(ciphertext) };
}

export function boxOpen(sealed: Sealed, senderCurvePublicKeyB64: string, recipientCurveSecretKeyB64: string): string | null {
  try {
    const opened = nacl.box.open(
      b64decode(sealed.ciphertext), b64decode(sealed.nonce),
      b64decode(senderCurvePublicKeyB64), b64decode(recipientCurveSecretKeyB64),
    );
    return opened ? b64(opened) : null;
  } catch {
    return null;
  }
}

const RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const RECOVERY_GROUPS = 4;
const RECOVERY_GROUP_LEN = 4;

export interface RecoveryCodeWrap {
  salt: string;
  nonce: string;
  ciphertext: string;
}

export function generateRecoveryCode(): string {
  const need = RECOVERY_GROUPS * RECOVERY_GROUP_LEN;
  const bytes = nacl.randomBytes(need);
  let out = "";
  for (let i = 0; i < need; i += 1) {
    if (i > 0 && i % RECOVERY_GROUP_LEN === 0) out += "-";
    out += RECOVERY_ALPHABET[bytes[i]! % RECOVERY_ALPHABET.length];
  }
  return out;
}

export async function deriveRecoveryKey(code: string, saltB64: string): Promise<string> {
  const hash = await argon2id({
    password: code.replace(/-/g, ""),
    salt: b64decode(saltB64),
    parallelism: 1,
    iterations: 3,
    memorySize: 65536,
    hashLength: nacl.secretbox.keyLength,
    outputType: "binary",
  });
  return b64(hash);
}

export async function sealWithRecoveryCode(secretB64: string, code: string): Promise<RecoveryCodeWrap> {
  const saltB64 = b64(nacl.randomBytes(16));
  const key = await deriveRecoveryKey(code, saltB64);
  const sealed = secretboxSeal(secretB64, key);
  return { salt: saltB64, nonce: sealed.nonce, ciphertext: sealed.ciphertext };
}

export async function openWithRecoveryCode(wrap: RecoveryCodeWrap, code: string): Promise<string | null> {
  const key = await deriveRecoveryKey(code, wrap.salt);
  return secretboxOpen({ nonce: wrap.nonce, ciphertext: wrap.ciphertext }, key);
}
