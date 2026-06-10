import { randomBytes } from "node:crypto";
import nacl from "tweetnacl";

export const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
export const b64decode = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "base64"));

export function verifySignature(nonceB64: string, signatureB64: string, publicKeyB64: string): boolean {
  try {
    return nacl.sign.detached.verify(b64decode(nonceB64), b64decode(signatureB64), b64decode(publicKeyB64));
  } catch {
    return false;
  }
}

// 10 chars from a 32-symbol alphabet (~50 bits): short enough to type, QR-able.
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function generateInviteCode(): string {
  const bytes = randomBytes(10);
  let code = "";
  for (const byte of bytes) code += ALPHABET[byte % 32];
  return code;
}
