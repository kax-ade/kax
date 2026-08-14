import { SignJWT, createRemoteJWKSet, decodeProtectedHeader, jwtVerify, type JWTVerifyGetKey } from "jose";
import { randomBytes, randomUUID } from "node:crypto";
import { b64, verifySignature } from "./crypto.js";

/**
 * Relay-side token verification (go-services-migration architecture §4.1, §4.3).
 *
 * The relay is on its way to being a *verifier* of tokens a Go `cadre-api` signs with an
 * Ed25519 key, rather than the issuer of its own HS256 tokens. The verifier has to ship
 * first: if `cadre-api` started signing EdDSA while some relay could only check HS256,
 * every new token would be rejected. So this file learns to verify EdDSA while continuing
 * to mint HS256, and the issuer flips in a later spec.
 *
 * Two rules follow from that transition window, and both are structural rather than
 * incidental:
 *
 * 1. **The token's own `alg` is never trusted.** It selects which of two verifiers runs
 *    and nothing more. Each verifier pins exactly one algorithm and one key, so an
 *    EdDSA-labelled token can never be checked against the symmetric secret and an
 *    HS256-labelled one can never reach the JWKS. A single "try both keys" verifier is
 *    where a leaked symmetric secret keeps working forever.
 * 2. **Absent configuration means today's behaviour, byte for byte.** With no
 *    `CADRE_API_JWKS_URL` the asymmetric path does not exist: `jwks` is undefined and an
 *    EdDSA token is rejected before any key lookup. That is what makes this deployable
 *    against a `cadre-api` that has not been written yet.
 */

export interface Principal {
  kind: "user" | "machine";
  id: string;
  /**
   * Authorization epoch (§4.3). Absent on every token the relay mints today; carried by
   * `cadre-api` tokens so that an authorization change can invalidate them before they
   * expire.
   */
  aze?: number;
}

/** Audience for user tokens - what the relay's own product surface speaks. */
export const DEFAULT_TOKEN_AUDIENCE = "cadre-relay";
/**
 * Audience for machine tokens. Separate from the user audience so `cadre-api` product
 * routes reject an uplink credential *by default* instead of each route remembering to
 * (§4.1, review finding 1).
 */
export const DEFAULT_UPLINK_AUDIENCE = "cadre-relay-uplink";

/**
 * The durable per-principal authorization floor of §4.3: the lowest `aze` still accepted.
 * A seam rather than a store, so the rejection rule lives here and is testable without
 * whatever feeds it. `LifecycleOutboxConsumer.floor` in `lifecycle-outbox.ts` is the
 * implementation that derives the floor from `cadre-api`'s outbox; {@link NO_EPOCH_FLOOR}
 * is what a relay with no consumer configured runs on.
 */
export interface EpochFloor {
  /**
   * The floor for a principal, or undefined when nothing has been revoked for it.
   *
   * Keyed by `kind` **and** `id`, not by `sub` alone: user ids and machine ids are drawn
   * from the same `cuid()`/uuid space in different tables, so a store keyed on the bare
   * subject would have to answer one number for two principals. The kind is part of the
   * identity everywhere else in this file for the same reason.
   */
  floorFor(principal: Pick<Principal, "kind" | "id">): Promise<number | undefined>;
}

/**
 * No revocations known, so every epoch passes. `RelayAuth`'s default, and what `server.ts`
 * installs when `CADRE_API_OUTBOX_SCHEMA` is unset - the relay's behaviour before the floor
 * existed, byte for byte.
 */
export const NO_EPOCH_FLOOR: EpochFloor = { floorFor: async () => undefined };

export interface RelayAuthOptions {
  /**
   * Resolver for `cadre-api`'s public keys, normally from {@link createJwksResolver}.
   * Undefined disables the asymmetric path entirely rather than making it fail late.
   */
  jwks?: JWTVerifyGetKey;
  /** Expected `iss` on the asymmetric path. Required whenever `jwks` is set. */
  issuer?: string;
  userAudience?: string;
  machineAudience?: string;
  /** Whether the symmetric path is live. Retired by config once no HS256 token survives. */
  acceptHs256?: boolean;
  epochFloor?: EpochFloor;
}

export interface JwksResolverOptions {
  url: string;
  /** Bounded so a hanging JWKS endpoint cannot stall a socket handshake. */
  timeoutMs?: number;
  /** Minimum gap between fetches, so forged `kid`s cannot cost one request each. */
  cooldownMs?: number;
  /** Longest a cached key set is reused without revalidation. */
  cacheMaxAgeMs?: number;
}

const DEFAULT_JWKS_TIMEOUT_MS = 3_000;
const DEFAULT_JWKS_COOLDOWN_MS = 30_000;
const DEFAULT_JWKS_CACHE_MAX_AGE_MS = 300_000;

/**
 * A key resolver over `cadre-api`'s JWKS endpoint.
 *
 * `jose`'s remote key set already implements the two behaviours §4.1 asks for - one
 * refetch when a `kid` is unknown, and a cooldown so that cannot become a request per
 * token - but its defaults are tuned for a web app rather than for something on the
 * connection path, so all three bounds are stated explicitly. The timeout in particular:
 * the default 5s is longer than a socket handshake should ever wait on a third party.
 *
 * `timeoutDuration` alone is not enough, which was read out of jose 5.10's
 * `runtime/fetch_jwks.js` rather than assumed: it races only the `response` event, and the
 * body is then consumed by an unbounded `for await`. An endpoint that answers `200` and
 * then never finishes the JSON leaves the resolver pending forever - and with it every
 * socket handshake that arrives behind it. The wrapper below therefore imposes its own
 * deadline on the whole resolution, so a stalled key set fails the handshake instead of
 * parking it. (It cannot abort jose's in-flight request; a hostile endpoint can still make
 * this relay buffer a response nobody reads. The endpoint is `cadre-api`, which is already
 * trusted to mint principals, so that residual is accepted rather than fixed by
 * re-implementing the fetch.)
 *
 * The return type is `jose`'s own resolver function, which is also what `createLocalJWKSet`
 * produces - so tests inject a static key set through the same seam the relay uses in
 * production, with no HTTP server required to exercise the verification rules.
 */
export function createJwksResolver(options: JwksResolverOptions): JWTVerifyGetKey {
  const timeoutMs = options.timeoutMs ?? DEFAULT_JWKS_TIMEOUT_MS;
  const remote = createRemoteJWKSet(new URL(options.url), {
    timeoutDuration: timeoutMs,
    cooldownDuration: options.cooldownMs ?? DEFAULT_JWKS_COOLDOWN_MS,
    cacheMaxAge: options.cacheMaxAgeMs ?? DEFAULT_JWKS_CACHE_MAX_AGE_MS,
  });
  return async (protectedHeader, token) => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        remote(protectedHeader, token),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("JWKS resolution timed out")), timeoutMs);
          // Do not hold the event loop open for a deadline nobody is waiting on.
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}

interface PendingChallenge {
  publicKey: string;
  nonce: string;
  expiresAt: number;
}

export class RelayAuth {
  private readonly challenges = new Map<string, PendingChallenge>();
  private readonly jwks?: JWTVerifyGetKey;
  private readonly issuer?: string;
  private readonly userAudience: string;
  private readonly machineAudience: string;
  private readonly acceptHs256: boolean;
  private readonly epochFloor: EpochFloor;

  constructor(
    private readonly secret: Uint8Array,
    private readonly tokenTtlSeconds = 3600,
    private readonly challengeTtlMs = 60_000,
    options: RelayAuthOptions = {},
  ) {
    this.jwks = options.jwks;
    this.issuer = options.issuer;
    this.userAudience = options.userAudience ?? DEFAULT_TOKEN_AUDIENCE;
    this.machineAudience = options.machineAudience ?? DEFAULT_UPLINK_AUDIENCE;
    this.acceptHs256 = options.acceptHs256 ?? true;
    this.epochFloor = options.epochFloor ?? NO_EPOCH_FLOOR;
  }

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
      const payload = await this.verifyClaims(token);
      if (payload === null) return null;
      if (typeof payload.sub !== "string") return null;
      if (payload.kind !== "user" && payload.kind !== "machine") return null;

      // A fractional or non-finite epoch is not a generation number, so it is treated as
      // absent rather than compared: `NaN < floor` is false, which would otherwise turn a
      // malformed claim into a way past the floor.
      const aze = Number.isSafeInteger(payload.aze) ? (payload.aze as number) : undefined;
      const floor = await this.epochFloor.floorFor({ kind: payload.kind, id: payload.sub });
      // A floor that is not a number is a broken store, not "no revocations": comparing
      // against NaN accepts everything, so an unreadable floor has to fail closed. The
      // type says `number | undefined`, and the type is not what will be on the wire when
      // this reads from Redis.
      if (floor !== undefined && !Number.isSafeInteger(floor)) return null;
      // No floor means nothing has been revoked for this principal, so a token with no
      // epoch is fine - that is every token the relay mints. Once a floor exists, a
      // missing `aze` has to fail, or omitting the claim would be a way around revocation.
      if (floor !== undefined && (aze === undefined || aze < floor)) return null;

      return aze === undefined
        ? { kind: payload.kind, id: payload.sub }
        : { kind: payload.kind, id: payload.sub, aze };
    } catch {
      return null;
    }
  }

  /**
   * Verify the signature and the registered claims on exactly one pinned path, chosen by
   * the header's `alg`. Returns the verified payload, or null when no path applies.
   */
  private async verifyClaims(token: string): Promise<Record<string, unknown> | null> {
    // Reading the header is not trusting it: it selects a verifier, and each verifier
    // rejects anything not signed by its own key with its own algorithm. Decoded once -
    // this runs on every HTTP request and every socket handshake.
    const header = decodeProtectedHeader(token);

    if (header.alg === "HS256") {
      if (!this.acceptHs256) return null;
      const { payload } = await jwtVerify(token, this.secret, { algorithms: ["HS256"] });
      return payload as Record<string, unknown>;
    }

    if (header.alg === "EdDSA") return await this.verifyAsymmetric(token, header.kid);

    return null;
  }

  private async verifyAsymmetric(token: string, kid: string | undefined): Promise<Record<string, unknown> | null> {
    if (!this.jwks || this.issuer === undefined) return null;
    // `kid` pins the rotation generation. A key set holding a single key would resolve an
    // unlabelled token happily, which is how a retired key keeps verifying.
    if (typeof kid !== "string" || kid.length === 0) return null;

    // Two of these three are [REDUNDANT] in the sense of
    // docs/superpowers/notes/2026-08-14-relay-duplicated-invariants.md - measured with a
    // single-site mutation sweep, not assumed:
    //
    //   - `algorithms` can only ever see "EdDSA", because the dispatch above routes
    //     nothing else here. Deleting it changes no test.
    //   - `audience` overlaps the kind-aware check below: deleting either alone changes no
    //     test, and it takes deleting *both* the library pin and the "carries its own
    //     audience" half before a token with an unrelated `aud` is accepted.
    //
    // Both stay, because each is the copy that still holds when the code making it
    // redundant changes - widen the dispatch, or restructure the kind mapping. `issuer` is
    // the one with independent teeth (see the wrong-issuer test).
    const { payload } = await jwtVerify(token, this.jwks, {
      algorithms: ["EdDSA"],
      issuer: this.issuer,
      audience: [this.userAudience, this.machineAudience],
    });

    // §4.1: a machine token carries the uplink audience and a user token does not, so that
    // a product route rejecting the uplink audience rejects every machine credential
    // without each route remembering to ask.
    //
    // `aud` may legitimately be a list, so the rule is stated as a pair: the audience for
    // this token's kind has to be there, and the *other* kind's must not. Membership alone
    // would let `aud: ["cadre-relay-uplink", "cadre-relay"]` be a machine token that also
    // satisfies every user-audience check - which is the separation gone, spelled in a
    // single claim.
    const forThisKind = payload.kind === "machine" ? this.machineAudience : this.userAudience;
    const forOtherKind = payload.kind === "machine" ? this.userAudience : this.machineAudience;
    const audiences = typeof payload.aud === "string" ? [payload.aud] : (payload.aud ?? []);
    if (!audiences.includes(forThisKind) || audiences.includes(forOtherKind)) return null;

    return payload as Record<string, unknown>;
  }
}
