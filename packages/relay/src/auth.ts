import { SignJWT, jwtVerify } from "jose";
import { randomBytes, randomUUID } from "node:crypto";
import { b64, verifySignature } from "./crypto.js";

export interface Principal {
  kind: "user" | "machine";
  id: string;
}

interface PendingChallenge {
  publicKey: string;
  nonce: string;
  expiresAt: number;
}

export class RelayAuth {
  private readonly challenges = new Map<string, PendingChallenge>();

  constructor(
    private readonly secret: Uint8Array,
    private readonly tokenTtlSeconds = 3600,
    private readonly challengeTtlMs = 60_000,
  ) {}

  createChallenge(publicKey: string, now = Date.now()): { challengeId: string; nonce: string } {
    for (const [challengeId, challenge] of this.challenges) {
      if (challenge.expiresAt <= now) this.challenges.delete(challengeId);
    }
    const challengeId = randomUUID();
    const nonce = b64(randomBytes(32));
    this.challenges.set(challengeId, { publicKey, nonce, expiresAt: now + this.challengeTtlMs });
    return { challengeId, nonce };
  }

  /** Returns the challenge's publicKey when the signature is valid; consumes the challenge either way. */
  verifyChallenge(challengeId: string, signature: string, now = Date.now()): string | null {
    const challenge = this.challenges.get(challengeId);
    this.challenges.delete(challengeId);
    if (!challenge || challenge.expiresAt <= now) return null;
    return verifySignature(challenge.nonce, signature, challenge.publicKey) ? challenge.publicKey : null;
  }

  async issueToken(principal: Principal): Promise<string> {
    return await new SignJWT({ kind: principal.kind })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(principal.id)
      .setIssuedAt()
      .setExpirationTime(`${this.tokenTtlSeconds}s`)
      .sign(this.secret);
  }

  async checkToken(token: string): Promise<Principal | null> {
    try {
      const { payload } = await jwtVerify(token, this.secret, { algorithms: ["HS256"] });
      if (typeof payload.sub !== "string") return null;
      if (payload.kind !== "user" && payload.kind !== "machine") return null;
      return { kind: payload.kind, id: payload.sub };
    } catch {
      return null;
    }
  }
}
