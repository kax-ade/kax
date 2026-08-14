import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createLocalJWKSet, type JSONWebKeySet, type JWK } from "jose";
import { describe, expect, it } from "vitest";
import { RelayAuth, type EpochFloor, type Principal, type RelayAuthOptions } from "./auth.js";

/**
 * The cross-language token contract (go-services-migration architecture §4.1, spec 2b).
 *
 * Spec 2a taught this relay to verify EdDSA tokens it did not mint, and `auth-verify.test.ts`
 * pins every rule of that verifier - against tokens *this file's own language* produced. That
 * is the gap this file closes. `cadre-api` is a Go service, and nothing in either language's
 * suite proves the two agree: Go could serve a plausible JWKS while mangling a base64 segment,
 * or omit `typ`, or encode `exp` as a string, and both test suites would stay green while no
 * client could log in.
 *
 * So the two sides meet in a committed artifact:
 *
 *   packages/api/testdata/relay-contract.json
 *     written by  packages/api/internal/tokens/contract_test.go   (Go signs)
 *     read by     this file                                        (TypeScript verifies)
 *
 * The Go side has a freshness test asserting the committed bytes are the bytes its signer
 * produces today, so Go cannot change how it signs without either updating this fixture or
 * turning red. This side asserts every token's labelled verdict. Neither test alone would
 * catch a divergence; together they fail on the first one.
 *
 * Keys are derived from fixed seeds in the Go generator - Ed25519 keys are seed-derived, so
 * the fixture needs no committed private key, and it has none.
 *
 * This file adds no relay production code and changes none. It is the *verification* half of
 * spec 2b: if satisfying 2a's contract had required editing `auth.ts`, that would have been
 * a finding about 2a rather than a licence to edit. It did not.
 */

interface ContractPrincipal {
  kind: "user" | "machine";
  id: string;
  aze?: number;
}

interface ContractToken {
  name: string;
  verdict: "accept" | "reject";
  /** The rule this token exercises, in words, so a failure names a rule and not an index. */
  why: string;
  /** The exact object `checkToken` must return. Present on accepts only. */
  principal?: ContractPrincipal;
  token: string;
}

interface Contract {
  note: string;
  generator: string;
  issuer: string;
  audiences: { user: string; machine: string };
  /** Keyed `kind:id`, exactly as {@link EpochFloor} is keyed. */
  epochFloors: Record<string, number>;
  jwks: JSONWebKeySet;
  tokens: ContractToken[];
}

const fixturePath = fileURLToPath(new URL("../../api/testdata/relay-contract.json", import.meta.url));
const contract = JSON.parse(readFileSync(fixturePath, "utf8")) as Contract;

/**
 * A secret unrelated to anything in the fixture.
 *
 * Load-bearing for one case: `alg-hs256-eddsa-key` is Ed25519-signed under a header claiming
 * HS256. With the symmetric path live the relay must reject it because the HMAC does not
 * match *this* secret, and with the path retired because no HS256 verifier exists at all.
 * Both are rejections, which is why the whole corpus is asserted under both settings below.
 */
const RELAY_SECRET = new TextEncoder().encode("contract-test-secret-at-least-32-bytes!!");

/**
 * The same seam spec 2a's own tests use, and the same one `server.ts` uses in production via
 * `createJwksResolver`: `createLocalJWKSet` produces jose's `JWTVerifyGetKey`, so the fixture's
 * key set is injected without standing up an HTTP server. What is being tested here is the
 * agreement between two languages' JWS handling, not HTTP.
 */
function authFor(options: Partial<RelayAuthOptions> = {}): RelayAuth {
  return new RelayAuth(RELAY_SECRET, 3600, 60_000, {
    jwks: createLocalJWKSet(contract.jwks),
    issuer: contract.issuer,
    userAudience: contract.audiences.user,
    machineAudience: contract.audiences.machine,
    epochFloor: floorFromFixture(),
    ...options,
  });
}

/** The durable floor of §4.3, populated from the fixture rather than invented here. */
function floorFromFixture(): EpochFloor {
  return { floorFor: async ({ kind, id }) => contract.epochFloors[`${kind}:${id}`] };
}

function principalOf(token: ContractToken): Principal {
  // The fixture's shape is `Principal` minus the optional `aze` when absent, which is exactly
  // what `checkToken` returns - so this is an identity, stated to make the `toEqual` below a
  // comparison against the fixture rather than against a locally rebuilt expectation.
  return token.principal as Principal;
}

describe("cadre-api token contract fixture", () => {
  /**
   * Guards the fixture itself before any verdict is asserted. A corpus that silently drifted
   * to all-accept, or lost its key, would still "pass" every remaining assertion while proving
   * nothing - and the failure would look like a verifier bug rather than a fixture bug.
   */
  it("is a corpus with teeth: one published key, and more rejections than acceptances", () => {
    expect(contract.jwks.keys).toHaveLength(1);
    const [key] = contract.jwks.keys as [JWK & Record<string, unknown>];
    expect(key.kty).toBe("OKP");
    expect(key.crv).toBe("Ed25519");
    expect(key.kid).toEqual(expect.any(String));
    expect((key.kid as string).length).toBeGreaterThan(0);
    // The one thing a JWKS must never carry. `d` is the OKP private scalar.
    expect(key.d).toBeUndefined();

    const accepted = contract.tokens.filter((token) => token.verdict === "accept");
    const rejected = contract.tokens.filter((token) => token.verdict === "reject");
    expect(accepted.length).toBeGreaterThanOrEqual(2);
    expect(rejected.length).toBeGreaterThan(accepted.length);
    expect(accepted.length + rejected.length).toBe(contract.tokens.length);
    // Every accepted token names the principal it must produce; no rejected one does.
    for (const token of accepted) expect(token.principal, token.name).toBeDefined();
    for (const token of rejected) expect(token.principal, token.name).toBeUndefined();
    // The floor only bites if it is configured, and it is the fixture that says for whom.
    expect(Object.keys(contract.epochFloors).length).toBeGreaterThan(0);
  });

  /**
   * The whole corpus, under both sides of the HS256 transition window (§4.1: the symmetric
   * path is removable by config and removed on a dated deadline). Every verdict in the fixture
   * is independent of that setting, so asserting both is what proves the EdDSA path stands on
   * its own rather than borrowing anything from the symmetric one.
   */
  for (const acceptHs256 of [true, false]) {
    describe(`with the relay's own HS256 path ${acceptHs256 ? "live" : "retired"}`, () => {
      const instance = authFor({ acceptHs256 });

      for (const token of contract.tokens) {
        // The label is in the test name, so a red run reads as the rule that broke rather
        // than as `tokens[11]`.
        it(`${token.verdict}s ${token.name}: ${token.why}`, async () => {
          const principal = await instance.checkToken(token.token);
          if (token.verdict === "accept") {
            expect(principal).toEqual(principalOf(token));
          } else {
            expect(principal).toBeNull();
          }
        });
      }
    });
  }

  /**
   * A control for the corpus as a whole, in the spirit of every rejection in
   * `auth-verify.test.ts` being paired with one: with the asymmetric path switched off - no
   * JWKS, which is how `server.ts` builds `RelayAuth` today - *every* token in the fixture is
   * rejected, including the four that must otherwise pass.
   *
   * Two things follow. The accepted tokens are accepted because of the configured key set and
   * not because they are somehow inherently acceptable; and spec 2a's "absent configuration
   * means today's behaviour" claim holds against tokens produced by the real Go issuer, not
   * only against tokens jose minted in a test.
   */
  it("rejects the entire corpus when no JWKS is configured, including the valid tokens", async () => {
    const dormant = new RelayAuth(RELAY_SECRET, 3600);
    for (const token of contract.tokens) {
      expect(await dormant.checkToken(token.token), token.name).toBeNull();
    }
  });

  /**
   * The `aze` cases turn on the floor being configured, so they need the negative control
   * too: with no floor, the token that must be rejected for being below it is accepted. Without
   * this, `aze-below-floor` and `aze-missing-below-floor` could be passing for any other
   * reason - a malformed claim, the wrong subject - and nobody would know.
   */
  it("rejects the below-floor tokens because of the floor, not for some other defect", async () => {
    const withoutFloor = authFor({ epochFloor: undefined });
    const belowFloor = contract.tokens.find((token) => token.name === "aze-below-floor");
    const missingAze = contract.tokens.find((token) => token.name === "aze-missing-below-floor");
    expect(belowFloor, "fixture is missing aze-below-floor").toBeDefined();
    expect(missingAze, "fixture is missing aze-missing-below-floor").toBeDefined();

    // Same tokens, same key set, no floor: both verify, and the epoch is surfaced.
    expect(await withoutFloor.checkToken(belowFloor!.token)).toEqual({
      kind: "user",
      id: "u-fixture-revoked",
      aze: 6,
    });
    expect(await withoutFloor.checkToken(missingAze!.token)).toEqual({
      kind: "user",
      id: "u-fixture-revoked",
    });
    // And with the floor, both are refused - asserted here as well as in the corpus loop so
    // that this control cannot pass while the corpus is skipped.
    const withFloor = authFor();
    expect(await withFloor.checkToken(belowFloor!.token)).toBeNull();
    expect(await withFloor.checkToken(missingAze!.token)).toBeNull();
  });
});
