import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { hashPassword, verifyPassword } from "./password.js";

/**
 * The relay half of the cross-language argon2 corpus.
 *
 * `cadre-api` is taking over `POST /auth/login` (§10.1), which means a Go implementation of
 * argon2id will start verifying hashes this file's `hashPassword` wrote, and minting hashes
 * this file's `verifyPassword` may have to read again if the cutover is rolled back. Neither
 * direction is safe to assume from "both implement RFC 9106": a Go KDF that is wrong but
 * self-consistent round-trips perfectly *within Go* and locks every account out here.
 *
 * So the corpus at `packages/api/testdata/password-contract.json` is checked from both sides:
 *
 *   - `relayHashes` were produced by `@node-rs/argon2` and are verified by Go in
 *     `packages/api/internal/password/contract_test.go`;
 *   - `goHashes` were produced by `internal/password.Hash` and are verified **here**.
 *
 * The point of the arrangement is that neither language can make the disagreement go away by
 * regenerating its own half: a Go change that broke the encoding would leave `goHashes` failing
 * in this file, which the Go suite does not run.
 *
 * This test reads a fixture and does not start a relay. It asserts nothing about relay
 * behaviour and changes none: it is here rather than in `packages/api` because the verifier it
 * exercises is the Node one.
 */
const fixturePath = fileURLToPath(new URL("../../api/testdata/password-contract.json", import.meta.url));

interface ContractCase {
  name: string;
  password: string;
  hash: string;
}

interface PasswordContract {
  relayHashes: ContractCase[];
  goHashes: ContractCase[];
}

const contract = JSON.parse(readFileSync(fixturePath, "utf8")) as PasswordContract;

describe("argon2 cross-language contract", () => {
  it("carries hashes from both implementations", () => {
    // A corpus that lost one half would let every assertion below pass vacuously.
    expect(contract.relayHashes.length).toBeGreaterThan(0);
    expect(contract.goHashes.length).toBeGreaterThan(0);
  });

  for (const testCase of contract.goHashes) {
    it(`verifies the Go-produced hash "${testCase.name}"`, async () => {
      expect(await verifyPassword(testCase.hash, testCase.password)).toBe(true);
      // The negative half: without it, a verifier that answered true unconditionally would
      // satisfy the assertion above and make every password optional.
      expect(await verifyPassword(testCase.hash, `${testCase.password}x`)).toBe(false);
      expect(await verifyPassword(testCase.hash, "")).toBe(false);
    });
  }

  for (const testCase of contract.relayHashes) {
    it(`still verifies the relay-produced hash "${testCase.name}"`, async () => {
      expect(await verifyPassword(testCase.hash, testCase.password)).toBe(true);
      expect(await verifyPassword(testCase.hash, `${testCase.password}x`)).toBe(false);
    });
  }

  it("mints the parameters the Go side pins", async () => {
    // `internal/password` hard-codes `m=19456,t=2,p=1` and asserts it. If a future
    // `@node-rs/argon2` changed its defaults, Go would keep minting the old cost and this is
    // where the divergence surfaces -- as a failing test rather than as two services writing
    // hashes with different costs into one column.
    const hash = await hashPassword("hunter2-Long-enough");
    expect(hash.startsWith("$argon2id$v=19$m=19456,t=2,p=1$")).toBe(true);
  });
});
