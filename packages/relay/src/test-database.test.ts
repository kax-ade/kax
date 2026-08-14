import { describe, expect, it } from "vitest";
import { resolveTestDatabase } from "./test-database.js";

const dsn = (database: string) => `postgresql://cadre:pw@127.0.0.1:15433/${database}`;

describe("resolveTestDatabase", () => {
  it("refuses the live development database", () => {
    // The case that actually happened: Vitest loads packages/relay/.env into process.env, so
    // DATABASE_URL pointed at the running relay's own database and the DB-live suites
    // truncated it. This is the assertion that stops it recurring.
    const resolved = resolveTestDatabase({ DATABASE_URL: dsn("cadre") });
    expect(resolved.url).toBeUndefined();
    expect(resolved.skipReason).toContain('database "cadre"');
  });

  it("accepts a database whose name marks it as disposable", () => {
    for (const name of ["cadre_test", "relay_test_1", "test_scratch", "test"]) {
      expect(resolveTestDatabase({ DATABASE_URL: dsn(name) }).url, name).toBe(dsn(name));
    }
  });

  it("does not mistake a substring for the marker", () => {
    // "latest" and "contest" contain "test" but are not test databases. The rule is a
    // whole underscore-delimited segment, not a substring.
    for (const name of ["latest", "contest", "protester"]) {
      expect(resolveTestDatabase({ DATABASE_URL: dsn(name) }).url, name).toBeUndefined();
    }
  });

  it("prefers an explicit RELAY_TEST_DATABASE_URL and asks no questions of it", () => {
    // Explicit means deliberate: someone naming this variable has said the database is
    // disposable, so the name heuristic does not apply.
    const resolved = resolveTestDatabase({
      RELAY_TEST_DATABASE_URL: dsn("anything_at_all"),
      DATABASE_URL: dsn("cadre"),
    });
    expect(resolved.url).toBe(dsn("anything_at_all"));
  });

  it("skips rather than fails when nothing is configured", () => {
    // A machine without Postgres must still be able to run the unit suite, and CI sets
    // neither variable.
    const resolved = resolveTestDatabase({});
    expect(resolved.url).toBeUndefined();
    expect(resolved.skipReason).toContain("RELAY_TEST_DATABASE_URL");
  });

  it("treats a blank value as unset", () => {
    expect(resolveTestDatabase({ RELAY_TEST_DATABASE_URL: "   ", DATABASE_URL: "" }).url).toBeUndefined();
  });

  it("refuses a DSN that names no database", () => {
    expect(resolveTestDatabase({ DATABASE_URL: "postgresql://cadre:pw@127.0.0.1:15433/" }).url).toBeUndefined();
    expect(resolveTestDatabase({ DATABASE_URL: "not a url" }).url).toBeUndefined();
  });
});
