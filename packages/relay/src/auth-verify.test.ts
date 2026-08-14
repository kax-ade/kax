import { createHmac, createPrivateKey, sign, type JsonWebKey, type KeyObject } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  SignJWT,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JWK,
  type JWTVerifyGetKey,
  type KeyLike,
} from "jose";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_TOKEN_AUDIENCE,
  DEFAULT_UPLINK_AUDIENCE,
  RelayAuth,
  createJwksResolver,
  type EpochFloor,
  type Principal,
  type RelayAuthOptions,
} from "./auth.js";

/**
 * Spec 2a: the relay learns to verify tokens it did not mint (architecture §4.1).
 *
 * Two properties are load-bearing here and neither is visible from a happy-path test:
 *
 * 1. **The two algorithms live on separate, pinned paths.** A token's own `alg` header
 *    selects *which* verifier runs and nothing else; each verifier accepts exactly one
 *    algorithm and exactly one key. So an EdDSA-labelled token can never be checked
 *    against the symmetric secret, and an HS256 token can never satisfy the asymmetric
 *    path. Every rejection below is paired with a correctly-formed control that passes,
 *    because a `null` from a verifier that rejects *everything* proves nothing.
 * 2. **Nothing changes while the new config is absent.** Every assertion about today's
 *    behaviour is made against a `RelayAuth` built the way `server.ts` builds it.
 */

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");
const ISSUER = "cadre-api";

interface Keypair {
  privateKey: KeyLike;
  /** The same private key as a node KeyObject, for signing a header `jose` would refuse. */
  nodePrivateKey: KeyObject;
  jwk: JWK;
}

async function edKeypair(kid = "k-1"): Promise<Keypair> {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid, alg: "EdDSA", use: "sig" };
  const nodePrivateKey = createPrivateKey({ key: (await exportJWK(privateKey)) as JsonWebKey, format: "jwk" });
  return { privateKey, nodePrivateKey, jwk };
}

function jwksFor(...keys: JWK[]): JWTVerifyGetKey {
  return createLocalJWKSet({ keys });
}

interface EdTokenSpec {
  kind?: unknown;
  sub?: string | null;
  iss?: string | null;
  aud?: string | string[] | null;
  aze?: number;
  kid?: string | null;
  alg?: string;
}

/** An EdDSA-signed token with every header/claim independently overridable. */
async function edToken(key: Keypair, spec: EdTokenSpec = {}): Promise<string> {
  const {
    // `"kind" in spec` rather than a default, so `{ kind: undefined }` means "omit the
    // claim" - the shape a token with no kind at all has.
    kind = "kind" in spec ? undefined : "user",
    sub = "u-1",
    iss = ISSUER,
    aud = DEFAULT_TOKEN_AUDIENCE,
    aze,
    kid = (key.jwk.kid as string) ?? null,
    alg = "EdDSA",
  } = spec;
  const claims: Record<string, unknown> = { kind };
  if (aze !== undefined) claims.aze = aze;
  let jwt = new SignJWT(claims)
    .setProtectedHeader(kid === null ? { alg } : { alg, kid })
    .setIssuedAt()
    .setExpirationTime("1h");
  if (sub !== null) jwt = jwt.setSubject(sub);
  if (iss !== null) jwt = jwt.setIssuer(iss);
  if (aud !== null) jwt = jwt.setAudience(aud);
  return await jwt.sign(key.privateKey);
}

/** The same claim set, HMAC-signed with the relay's own secret, with a chosen `alg` header. */
async function hsToken(spec: EdTokenSpec & { alg?: string } = {}): Promise<string> {
  const { kind = "user", sub = "u-1", iss, aud, aze, kid, alg = "HS256" } = spec;
  const claims: Record<string, unknown> = { kind };
  if (aze !== undefined) claims.aze = aze;
  let jwt = new SignJWT(claims)
    .setProtectedHeader(kid ? { alg, kid } : { alg })
    .setIssuedAt()
    .setExpirationTime("1h");
  if (sub !== null && sub !== undefined) jwt = jwt.setSubject(sub);
  if (iss) jwt = jwt.setIssuer(iss);
  if (aud) jwt = jwt.setAudience(aud);
  // `sign` refuses an alg the key cannot carry, so a non-HS256 label is spliced in below.
  return await jwt.sign(SECRET);
}

/**
 * Rewrite a token's protected header **and re-sign** the result.
 *
 * Re-signing is the whole point. Splicing a new header onto an old signature produces a
 * token that every verifier rejects for a boring reason - the signature no longer covers
 * the signing input - so it cannot demonstrate anything about *which key* a verifier
 * chose. `signer` therefore recomputes the signature over the final header, which is what
 * an attacker mounting algorithm confusion actually does: claim one algorithm and sign
 * with the key of another.
 */
function relabel(token: string, header: Record<string, unknown>, signer: (signingInput: string) => Buffer): string {
  const [rawHeader, payload] = token.split(".");
  const decoded = JSON.parse(Buffer.from(rawHeader, "base64url").toString("utf8")) as Record<string, unknown>;
  const merged = Buffer.from(JSON.stringify({ ...decoded, ...header }), "utf8").toString("base64url");
  const signingInput = `${merged}.${payload}`;
  return `${signingInput}.${signer(signingInput).toString("base64url")}`;
}

/** HMAC-SHA256 under the relay's own symmetric secret. */
function hmacWithRelaySecret(signingInput: string): Buffer {
  return createHmac("sha256", SECRET).update(signingInput).digest();
}

/** Ed25519 under `cadre-api`'s private key, whatever header the token claims. */
function ed25519With(key: Keypair): (signingInput: string) => Buffer {
  return (signingInput) => sign(null, Buffer.from(signingInput, "utf8"), key.nodePrivateKey);
}

function auth(options: RelayAuthOptions = {}): RelayAuth {
  return new RelayAuth(SECRET, 3600, 60_000, options);
}

/** How `server.ts` builds it when none of the spec-2a variables are set. */
function todaysAuth(): RelayAuth {
  return new RelayAuth(SECRET, 3600);
}

function edEnabled(key: Keypair, extra: RelayAuthOptions = {}): RelayAuth {
  return auth({ jwks: jwksFor(key.jwk), issuer: ISSUER, ...extra });
}

/** Floors keyed the way a real store would be: by kind *and* id, e.g. `user:u-1`. */
function floorOf(floors: Record<string, number>): EpochFloor {
  return { floorFor: async ({ kind, id }) => floors[`${kind}:${id}`] };
}

describe("RelayAuth EdDSA verification (§4.1)", () => {
  it("still verifies the HS256 tokens it mints itself, with and without a JWKS configured", async () => {
    const key = await edKeypair();
    for (const instance of [todaysAuth(), edEnabled(key)]) {
      const token = await instance.issueToken({ kind: "machine", id: "m-1" });
      expect(await instance.checkToken(token)).toEqual({ kind: "machine", id: "m-1" });
    }
  });

  it("verifies an EdDSA token with a known kid, the expected iss and the kind's audience", async () => {
    const key = await edKeypair();
    const instance = edEnabled(key);
    expect(await instance.checkToken(await edToken(key, { kind: "user", sub: "u-9" }))).toEqual({
      kind: "user",
      id: "u-9",
    });
    expect(
      await instance.checkToken(await edToken(key, { kind: "machine", sub: "m-9", aud: DEFAULT_UPLINK_AUDIENCE })),
    ).toEqual({ kind: "machine", id: "m-9" });
  });

  it("rejects an EdDSA token when no JWKS is configured", async () => {
    const key = await edKeypair();
    const token = await edToken(key);
    expect(await todaysAuth().checkToken(token)).toBeNull();
    expect(await edEnabled(key).checkToken(token)).not.toBeNull(); // control: the token itself is good
  });

  it("rejects an EdDSA token signed by a key that is not in the JWKS", async () => {
    const served = await edKeypair("k-1");
    const intruder = await edKeypair("k-1"); // same kid, different key
    const instance = edEnabled(served);
    expect(await instance.checkToken(await edToken(intruder))).toBeNull();
    expect(await instance.checkToken(await edToken(served))).not.toBeNull();
  });

  it("surfaces the aze claim on the principal when the token carries one", async () => {
    const key = await edKeypair();
    expect(await edEnabled(key).checkToken(await edToken(key, { sub: "u-4", aze: 41 }))).toEqual({
      kind: "user",
      id: "u-4",
      aze: 41,
    });
  });

  describe("algorithm confusion", () => {
    /**
     * Direction 1: a token that says EdDSA and is validly HMAC-signed with the relay's own
     * secret over that very header. This is the token a leaked-secret attacker mints once
     * the relay is supposed to be asymmetric-only, and the signature is *correct* for the
     * symmetric key - so the only thing that can reject it is the verifier refusing to use
     * that key for this header.
     */
    it("does not verify an EdDSA-labelled token with the symmetric secret", async () => {
      const key = await edKeypair();
      const instance = edEnabled(key);
      const honest = await hsToken({ iss: ISSUER, aud: DEFAULT_TOKEN_AUDIENCE });
      const forged = relabel(honest, { alg: "EdDSA", kid: key.jwk.kid }, hmacWithRelaySecret);
      expect(await instance.checkToken(forged)).toBeNull();
      // Controls, so the rejection above cannot be a broken signature or a bad claim set:
      // the same claims on the HS256 path pass, and re-signing an unchanged header with the
      // same helper also passes - i.e. `relabel` itself produces valid tokens.
      expect(await instance.checkToken(honest)).toEqual({ kind: "user", id: "u-1" });
      expect(await instance.checkToken(relabel(honest, {}, hmacWithRelaySecret))).toEqual({
        kind: "user",
        id: "u-1",
      });
    });

    /**
     * Direction 2: a token that says HS256 and is validly Ed25519-signed by `cadre-api`'s
     * key over that header. A verifier that resolved the key from the JWKS without pinning
     * the algorithm would accept it.
     */
    it("does not let an HS256-labelled token reach the JWKS path", async () => {
      const key = await edKeypair();
      const instance = edEnabled(key); // both paths live, as during the transition window
      const good = await edToken(key);
      expect(await instance.checkToken(relabel(good, { alg: "HS256" }, ed25519With(key)))).toBeNull();
      // Controls: the honest token passes, and so does a re-signed one with its header
      // unchanged - so the rejection is the label, not the re-signing.
      expect(await instance.checkToken(good)).not.toBeNull();
      expect(await instance.checkToken(relabel(good, {}, ed25519With(key)))).not.toBeNull();
    });

    /**
     * The pinned algorithm is not merely a restatement of the key type. A JWKS is a *set*:
     * the moment `cadre-api` publishes a key for anything else - a webhook signature, an
     * RSA key kept for a legacy client - a verifier that accepts "whatever the key set can
     * do" accepts tokens signed by it. `EdDSA` is the only signature this relay honours.
     */
    it("rejects a token signed with another algorithm published in the same key set", async () => {
      const ed = await edKeypair("k-ed");
      const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
      const rsaJwk: JWK = { ...(await exportJWK(publicKey)), kid: "k-rsa", alg: "RS256", use: "sig" };
      const instance = auth({ jwks: jwksFor(ed.jwk, rsaJwk), issuer: ISSUER });
      const rsaToken = await new SignJWT({ kind: "user" })
        .setProtectedHeader({ alg: "RS256", kid: "k-rsa" })
        .setSubject("u-1")
        .setIssuer(ISSUER)
        .setAudience(DEFAULT_TOKEN_AUDIENCE)
        .setIssuedAt()
        .setExpirationTime("1h")
        .sign(privateKey);
      expect(await instance.checkToken(rsaToken)).toBeNull();
      expect(await instance.checkToken(await edToken(ed))).not.toBeNull(); // control
    });

    it("rejects every other alg label, including the ones that mean 'do not check'", async () => {
      const key = await edKeypair();
      const instance = edEnabled(key);
      const good = await edToken(key);
      // Each is re-signed with `cadre-api`'s real key, so the label is the only defect -
      // and `alg: "none"` is signed too, which is stricter than the attack (that one
      // normally carries an empty signature).
      for (const alg of ["none", "NONE", "HS512", "RS256", "ES256", "hs256", "eddsa", "Ed25519", ""]) {
        expect(await instance.checkToken(relabel(good, { alg }, ed25519With(key)))).toBeNull();
      }
      expect(await instance.checkToken(good)).not.toBeNull(); // control
    });

    it("rejects an HS256 token when the symmetric path is retired, while still accepting EdDSA", async () => {
      const key = await edKeypair();
      const instance = auth({ jwks: jwksFor(key.jwk), issuer: ISSUER, acceptHs256: false });
      expect(await instance.checkToken(await instance.issueToken({ kind: "user", id: "u-1" }))).toBeNull();
      expect(await instance.checkToken(await edToken(key))).not.toBeNull();
    });
  });

  describe("pinned iss, aud and kid", () => {
    it("rejects a token from the wrong issuer", async () => {
      const key = await edKeypair();
      const instance = edEnabled(key);
      for (const iss of ["not-cadre-api", "cadre-api-staging", "", null]) {
        expect(await instance.checkToken(await edToken(key, { iss }))).toBeNull();
      }
      expect(await instance.checkToken(await edToken(key))).not.toBeNull();
    });

    /**
     * `loadRelayConfig` refuses a JWKS URL with no `CADRE_API_ISSUER`, so this combination
     * should be unreachable in a deployment - which is exactly why the verifier states it
     * itself rather than trusting that. Verifying with `iss` unpinned would accept a token
     * from anything the key set ever publishes a key for.
     */
    it("does not verify at all when a JWKS is configured without an issuer to pin", async () => {
      const key = await edKeypair();
      const unpinned = auth({ jwks: jwksFor(key.jwk) });
      expect(await unpinned.checkToken(await edToken(key))).toBeNull();
      expect(await unpinned.checkToken(await edToken(key, { iss: null }))).toBeNull();
      expect(await edEnabled(key).checkToken(await edToken(key))).not.toBeNull(); // control
    });

    it("rejects a token whose audience is neither of the relay's", async () => {
      const key = await edKeypair();
      const instance = edEnabled(key);
      for (const aud of ["cadre-web", "", null, ["cadre-web", "other"]]) {
        expect(await instance.checkToken(await edToken(key, { aud }))).toBeNull();
      }
      expect(await instance.checkToken(await edToken(key))).not.toBeNull();
    });

    it("rejects a machine token bearing the user audience, and a user token bearing the uplink one", async () => {
      const key = await edKeypair();
      const instance = edEnabled(key);
      expect(await instance.checkToken(await edToken(key, { kind: "machine", aud: DEFAULT_TOKEN_AUDIENCE }))).toBeNull();
      expect(await instance.checkToken(await edToken(key, { kind: "user", aud: DEFAULT_UPLINK_AUDIENCE }))).toBeNull();
      // Controls: each kind with its own audience.
      expect(await instance.checkToken(await edToken(key, { kind: "machine", aud: DEFAULT_UPLINK_AUDIENCE }))).toEqual({
        kind: "machine",
        id: "u-1",
      });
      expect(await instance.checkToken(await edToken(key, { kind: "user" }))).not.toBeNull();
    });

    /**
     * `aud` may be a list, so "contains the uplink audience" is not enough: a machine token
     * that *also* carries the user audience satisfies every check written as "is this
     * audience mine", which is the separation §4.1 asks for undone in one claim.
     */
    it("rejects a token carrying both audiences at once", async () => {
      const key = await edKeypair();
      const instance = edEnabled(key);
      const both = [DEFAULT_TOKEN_AUDIENCE, DEFAULT_UPLINK_AUDIENCE];
      expect(await instance.checkToken(await edToken(key, { kind: "machine", aud: both }))).toBeNull();
      expect(await instance.checkToken(await edToken(key, { kind: "user", aud: both }))).toBeNull();
      // Controls: a list is not itself disqualifying - one relay audience alongside an
      // unrelated one still verifies for the matching kind.
      expect(
        await instance.checkToken(await edToken(key, { kind: "user", aud: [DEFAULT_TOKEN_AUDIENCE, "cadre-web"] })),
      ).not.toBeNull();
      expect(
        await instance.checkToken(
          await edToken(key, { kind: "machine", aud: [DEFAULT_UPLINK_AUDIENCE, "cadre-web"] }),
        ),
      ).not.toBeNull();
    });

    it("honours configured audience names over the defaults", async () => {
      const key = await edKeypair();
      const instance = edEnabled(key, { userAudience: "relay-eu", machineAudience: "uplink-eu" });
      expect(await instance.checkToken(await edToken(key, { aud: "relay-eu" }))).not.toBeNull();
      expect(await instance.checkToken(await edToken(key, { aud: DEFAULT_TOKEN_AUDIENCE }))).toBeNull();
      expect(
        await instance.checkToken(await edToken(key, { kind: "machine", aud: "uplink-eu" })),
      ).not.toBeNull();
    });

    it("requires a kid on the asymmetric path", async () => {
      const key = await edKeypair();
      const instance = edEnabled(key);
      // The key set would happily resolve a single key with no kid at all, so this is the
      // relay's own guard talking: an unlabelled token cannot pin a rotation generation.
      expect(await instance.checkToken(await edToken(key, { kid: null }))).toBeNull();
      expect(await instance.checkToken(await edToken(key, { kid: "" }))).toBeNull();
      expect(await instance.checkToken(await edToken(key))).not.toBeNull();
    });

    it("keeps the kind guard on the asymmetric path", async () => {
      const key = await edKeypair();
      const instance = edEnabled(key);
      for (const kind of [undefined, null, "admin", "root", "User", "", 1, true, ["user"]]) {
        expect(await instance.checkToken(await edToken(key, { kind }))).toBeNull();
      }
      expect(await instance.checkToken(await edToken(key, { sub: null }))).toBeNull();
    });
  });

  describe("authorization epoch floor (§4.3)", () => {
    it("accepts a token with no aze when no floor is known: that is every token today", async () => {
      const instance = todaysAuth();
      const token = await instance.issueToken({ kind: "user", id: "u-1" });
      expect(await instance.checkToken(token)).toEqual({ kind: "user", id: "u-1" });
    });

    it("rejects a token whose aze is below the floor, and accepts one at or above it", async () => {
      const key = await edKeypair();
      const instance = edEnabled(key, { epochFloor: floorOf({ "user:u-1": 7 }) });
      expect(await instance.checkToken(await edToken(key, { aze: 6 }))).toBeNull();
      expect(await instance.checkToken(await edToken(key, { aze: 0 }))).toBeNull();
      expect(await instance.checkToken(await edToken(key, { aze: 7 }))).toEqual({ kind: "user", id: "u-1", aze: 7 });
      expect(await instance.checkToken(await edToken(key, { aze: 8 }))).toEqual({ kind: "user", id: "u-1", aze: 8 });
    });

    it("rejects a token with no aze once a floor exists, or omitting the claim would bypass revocation", async () => {
      const key = await edKeypair();
      const instance = edEnabled(key, { epochFloor: floorOf({ "user:u-1": 3 }) });
      expect(await instance.checkToken(await edToken(key))).toBeNull();
      expect(await instance.checkToken(await edToken(key, { sub: "u-2" }))).not.toBeNull(); // no floor for u-2
    });

    it("applies the floor to the symmetric path too", async () => {
      const instance = auth({ epochFloor: floorOf({ "machine:m-1": 2 }) });
      expect(await instance.checkToken(await instance.issueToken({ kind: "machine", id: "m-1" }))).toBeNull();
      expect(await instance.checkToken(await instance.issueToken({ kind: "machine", id: "m-2" }))).not.toBeNull();
    });

    it("treats a non-integer aze as absent rather than as a number to compare", async () => {
      const key = await edKeypair();
      const instance = edEnabled(key, { epochFloor: floorOf({ "user:u-1": 3 }) });
      for (const aze of [Number.NaN, Number.POSITIVE_INFINITY, 3.5]) {
        expect(await instance.checkToken(await edToken(key, { aze }))).toBeNull();
      }
      expect(await instance.checkToken(await edToken(key, { aze: 3 }))).not.toBeNull();
    });

    /**
     * User ids and machine ids are both `cuid()`s from different tables, so a floor keyed
     * on `sub` alone would have to answer one number for two principals: bump a user's
     * epoch and a machine that happens to share the id is revoked with it, or vice versa.
     */
    it("keys the floor by kind as well as id", async () => {
      const key = await edKeypair();
      const instance = edEnabled(key, { epochFloor: floorOf({ "user:shared": 10 }) });
      expect(await instance.checkToken(await edToken(key, { sub: "shared", aze: 5 }))).toBeNull();
      expect(
        await instance.checkToken(
          await edToken(key, { kind: "machine", sub: "shared", aud: DEFAULT_UPLINK_AUDIENCE, aze: 5 }),
        ),
      ).not.toBeNull();
    });

    /**
     * The floor's type says `number | undefined`, and the type is not what will come back
     * from Redis. A NaN floor compares false against everything, so treating an unreadable
     * floor as "no revocations" would turn a broken store into an open door.
     */
    it("fails closed on a floor that is not a usable epoch", async () => {
      const key = await edKeypair();
      for (const floor of [Number.NaN, Number.POSITIVE_INFINITY, 2.5, "3" as unknown as number]) {
        const instance = edEnabled(key, { epochFloor: { floorFor: async () => floor } });
        expect(await instance.checkToken(await edToken(key, { aze: 99 }))).toBeNull();
      }
      const usable = edEnabled(key, { epochFloor: { floorFor: async () => 3 } });
      expect(await usable.checkToken(await edToken(key, { aze: 99 }))).not.toBeNull(); // control
    });

    it("fails closed when the floor lookup throws", async () => {
      const key = await edKeypair();
      const instance = edEnabled(key, {
        epochFloor: {
          floorFor: async () => {
            throw new Error("store unreachable");
          },
        },
      });
      expect(await instance.checkToken(await edToken(key, { aze: 9 }))).toBeNull();
    });
  });
});

describe("createJwksResolver", () => {
  let server: Server | undefined;

  afterEach(async () => {
    // `closeAllConnections` is not tidiness: the stalled-body case below leaves jose's
    // request genuinely in flight, so `close()` alone waits for a socket that will never
    // finish - which is the same fact the test asserts, seen from the other side.
    server?.closeAllConnections();
    if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;
  });

  async function serveJwks(keys: JWK[]): Promise<{ url: string; requests: () => number }> {
    let requests = 0;
    server = createServer((_req, res) => {
      requests += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys }));
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}/.well-known/jwks.json`, requests: () => requests };
  }

  it("verifies a token against a key fetched over HTTP", async () => {
    const key = await edKeypair();
    const { url } = await serveJwks([key.jwk]);
    const instance = auth({ jwks: createJwksResolver({ url }), issuer: ISSUER });
    expect(await instance.checkToken(await edToken(key, { sub: "u-3" }))).toEqual({ kind: "user", id: "u-3" });
  });

  it("does not refetch the key set once per unknown kid", async () => {
    const key = await edKeypair("k-live");
    const { url, requests } = await serveJwks([key.jwk]);
    const instance = auth({ jwks: createJwksResolver({ url }), issuer: ISSUER });
    expect(await instance.checkToken(await edToken(key, { sub: "u-3" }))).not.toBeNull();
    const fetchesAfterFirstUse = requests();
    for (let i = 0; i < 20; i += 1) {
      expect(await instance.checkToken(await edToken(key, { kid: `forged-${i}` }))).toBeNull();
    }
    // A cooldown is the whole point: 20 forged kids must not be 20 outbound requests.
    expect(requests() - fetchesAfterFirstUse).toBeLessThanOrEqual(1);
  });

  it("gives up on a JWKS endpoint that never answers instead of stalling the handshake", async () => {
    const key = await edKeypair();
    server = createServer(() => {
      /* accept the request and never respond */
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const instance = auth({
      jwks: createJwksResolver({ url: `http://127.0.0.1:${port}/jwks.json`, timeoutMs: 150 }),
      issuer: ISSUER,
    });
    const started = Date.now();
    expect(await instance.checkToken(await edToken(key))).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  /**
   * The case jose's own `timeoutDuration` does *not* cover, read out of its 5.10
   * `runtime/fetch_jwks.js`: the timeout races the `response` event only, and the body is
   * then drained by an unbounded `for await`. An endpoint that answers 200 and dribbles
   * forever would otherwise leave every socket handshake behind it pending indefinitely,
   * reachable by anyone who can present an EdDSA-shaped token with an unknown kid.
   */
  it("gives up on a JWKS endpoint that answers 200 and never finishes the body", async () => {
    const key = await edKeypair();
    server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"keys":['); // valid prefix, never completed, connection held open
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const instance = auth({
      jwks: createJwksResolver({ url: `http://127.0.0.1:${port}/jwks.json`, timeoutMs: 200 }),
      issuer: ISSUER,
    });
    const started = Date.now();
    expect(await instance.checkToken(await edToken(key))).toBeNull();
    expect(Date.now() - started).toBeLessThan(3_000);
  }, 10_000);
});

describe("Principal", () => {
  it("carries an optional aze", () => {
    const principal: Principal = { kind: "user", id: "u-1", aze: 1 };
    expect(principal.aze).toBe(1);
  });
});
