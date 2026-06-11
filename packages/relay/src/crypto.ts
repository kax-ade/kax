import { randomBytes } from "node:crypto";

export { b64, b64decode, verifyDetached as verifySignature } from "@cadre/crypto";

// 10 chars from a 32-symbol alphabet (~50 bits): short enough to type, QR-able.
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function generateInviteCode(): string {
  const bytes = randomBytes(10);
  let code = "";
  for (const byte of bytes) code += ALPHABET[byte % 32];
  return code;
}
