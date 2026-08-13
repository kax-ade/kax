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

/**
 * A curve25519 public key of small order produces a shared secret that does not depend on either
 * party's secret, so anyone can derive it. Sealing to such a key looks like encryption and is not:
 * verified here, a box sealed to the point below is opened by an unrelated third party.
 *
 * `ed2curve` only rejects points that are not on the curve, and the ed25519 identity (`y = 1`) is a
 * perfectly valid point that maps to the all-zero curve25519 key. That matters because recipient
 * public keys arrive from outside — grantee keys in key grants, `senderPublicKey` on an archive key
 * wrap — so a grantee could choose one and have the session key wrapped in a box anyone can open.
 *
 * Detected generically rather than by matching a table of known encodings: multiply by a clamped
 * scalar and reject an all-zero result, which is exactly the set of points whose order divides the
 * cofactor.
 */
function isLowOrder(curvePublicKey: Uint8Array): boolean {
  const scalar = new Uint8Array(32).fill(0x11);
  // Standard X25519 clamping, so the scalar is a valid multiple of 8 in the right range.
  scalar[0] &= 248;
  scalar[31] &= 127;
  scalar[31] |= 64;
  const shared = nacl.scalarMult(scalar, curvePublicKey);
  let bits = 0;
  for (const byte of shared) bits |= byte;
  return bits === 0;
}

/**
 * ed25519 -> curve25519 public key; `null` when the ed25519 point is invalid **or** when it converts
 * to a key that cannot carry a secret (see {@link isLowOrder}). Callers already branch on `null`, so
 * an unusable key is refused on the same path as a malformed one.
 */
export function convertPublicKey(edPublicKeyB64: string): string | null {
  const converted = ed2curve.convertPublicKey(b64decode(edPublicKeyB64));
  if (!converted) return null;
  if (isLowOrder(converted)) return null;
  return b64(converted);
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

/**
 * Deterministic subkey: sha512(context || 0x00 || secret), truncated to the
 * secretbox key length. The context tag domain-separates uses of one secret
 * (the layout roaming key must not be the recovery signing key, spec §5); the
 * 0x00 separator prevents a context/secret boundary ambiguity.
 *
 * For a 64-byte ed25519 usk the last 32 bytes are the PUBLIC key, so secrecy
 * rests entirely on the 32-byte seed (256 bits, sufficient). Plain sha512
 * rather than HMAC/HKDF is deliberate — full-entropy input needs no extract
 * step and tweetnacl ships no HMAC.
 */
export function deriveSubkey(secretB64: string, context: string): string {
  const secretBytes = b64decode(secretB64);
  if (secretBytes.length < 32) throw new Error("deriveSubkey: secret too short");
  if (context.includes("\0")) throw new Error("deriveSubkey: context must not contain NUL");

  const contextBytes = utf8ToBytes(context);
  const material = new Uint8Array(contextBytes.length + 1 + secretBytes.length);
  material.set(contextBytes, 0);
  material[contextBytes.length] = 0;
  material.set(secretBytes, contextBytes.length + 1);
  return b64(nacl.hash(material).slice(0, nacl.secretbox.keyLength));
}
