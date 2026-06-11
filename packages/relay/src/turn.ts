import { createHmac } from "node:crypto";

export interface TurnCredential {
  username: string;
  credential: string;
  expiresAt: number; // unix seconds
}

/** coturn use-auth-secret time-limited credential (REST-API mechanism). */
export function turnCredential(secret: string, principalId: string, ttlSeconds: number, nowMs: number): TurnCredential {
  const expiresAt = Math.floor(nowMs / 1000) + ttlSeconds;
  const username = `${expiresAt}:${principalId}`;
  const credential = createHmac("sha1", secret).update(username).digest("base64");
  return { username, credential, expiresAt };
}
