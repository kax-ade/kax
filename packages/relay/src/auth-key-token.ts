import { randomBytes, createHash } from "node:crypto";

export function generateAuthKey(): { token: string; tokenHash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, tokenHash: createHash("sha256").update(token).digest("base64url") };
}

export function hashAuthKey(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}
