import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  assertIdentityWriterGeneration,
  DEFAULT_IDENTITY_CLAIM,
  identityAssertion,
  isWriterGenerationRefusal,
  misconfiguredSchemaProblem,
  WriterGenerationRefused,
  WriterGenerationUnreadable,
  WRITER_GENERATION_REFUSED_SQLSTATE,
} from "./writer-generation.js";

/** A Prisma raw-query failure, in the shape the client actually produces. */
const rawFailure = (code: string, message: string): Error =>
  Object.assign(new Error(`Raw query failed. Code: \`${code}\``), {
    code: "P2010",
    meta: { code, message },
  });

/** The statement with its `--` commentary removed, so a test asserts on SQL and not on prose. */
const statementOnly = (sql: string): string =>
  sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");

const executorThatFails = (error: unknown) => ({
  $executeRawUnsafe: async (): Promise<number> => {
    throw error;
  },
});

describe("the identity writer-generation assertion", () => {
  describe("the statement it builds", () => {
    it("takes a share lock on the group's row inside the caller's transaction", () => {
      const sql = identityAssertion(DEFAULT_IDENTITY_CLAIM);
      expect(sql).toContain("FROM api.writer_generation");
      expect(sql).toContain("FOR SHARE");
      // FOR UPDATE would serialise every identity write in the relay behind one row; the
      // conflict that matters is with the exclusive lock a cutover takes, not between writers.
      expect(statementOnly(sql)).not.toContain("FOR UPDATE");
    });

    it("has no EXCEPTION clause, which would open a subtransaction and release the lock", () => {
      // Postgres opens a subtransaction only for a BEGIN ... EXCEPTION block, and leaving one
      // would release the row lock the assertion depends on while leaving it looking successful.
      expect(identityAssertion(DEFAULT_IDENTITY_CLAIM)).not.toContain("EXCEPTION WHEN");
    });

    it("returns without raising when the mechanism is not installed", () => {
      const sql = identityAssertion(DEFAULT_IDENTITY_CLAIM);
      // Absence is a branch taken before anything that could error, so an older deployment with
      // no `api` schema keeps writing exactly as it did.
      expect(sql).toMatch(/IF to_regclass\('api\.writer_generation'\) IS NULL THEN\s+RETURN;/);
    });

    it("refuses on a generation or a holder that is not this relay's", () => {
      const sql = identityAssertion({ schema: "api", generation: 7 });
      expect(sql).toContain("current_generation IS DISTINCT FROM 7");
      expect(sql).toContain("current_holder IS DISTINCT FROM 'cadre-relay'");
      expect(sql).toContain(`ERRCODE = '${WRITER_GENERATION_REFUSED_SQLSTATE}'`);
    });

    it("compares with IS DISTINCT FROM, so a NULL column cannot authorise a write", () => {
      // `<>` against NULL yields NULL, and PL/pgSQL reads a NULL condition as false — so a
      // malformed row would pass the assertion. Fail closed instead.
      const statement = statementOnly(identityAssertion(DEFAULT_IDENTITY_CLAIM));
      expect(statement).not.toMatch(/current_generation <>/);
      expect(statement).not.toMatch(/current_holder <>/);
      expect(statement).toContain("'malformed'");
    });

    it("reports writergen's verdict vocabulary, comparing generation before holder", () => {
      const sql = identityAssertion({ schema: "api", generation: 2 });
      expect(sql).toContain("WHEN 2 < current_generation THEN 'stale'");
      expect(sql).toContain("WHEN 2 > current_generation THEN 'ahead'");
      expect(sql).toContain("ELSE 'foreign'");
    });

    it("fails closed when the table is there and the group has no row", () => {
      const sql = identityAssertion(DEFAULT_IDENTITY_CLAIM);
      expect(sql).toContain("IF NOT FOUND THEN");
      // Not the absent branch: the table existing is proof the mechanism is installed.
      expect(sql.slice(sql.indexOf("IF NOT FOUND THEN"))).toContain(
        `ERRCODE = '${WRITER_GENERATION_REFUSED_SQLSTATE}'`,
      );
    });

    it("refuses a schema name it could not interpolate safely", () => {
      for (const schema of ['api"; DROP SCHEMA public; --', "API", "1api", "api-1", "", "a".repeat(64)]) {
        expect(() => identityAssertion({ schema, generation: 1 }), schema).toThrow(/bare identifier/);
      }
    });

    it("refuses `public`, where it would assert nothing and look installed", () => {
      expect(() => identityAssertion({ schema: "public", generation: 1 })).toThrow(/must not be "public"/);
    });

    it("refuses a generation that is not a positive integer", () => {
      for (const generation of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
        expect(() => identityAssertion({ schema: "api", generation }), String(generation)).toThrow(
          /positive integer/,
        );
      }
    });

    it("defaults to the state migration 00001 seeds", () => {
      expect(DEFAULT_IDENTITY_CLAIM).toEqual({ schema: "api", generation: 1 });
    });
  });

  describe("classifying what the server says", () => {
    it("resolves when the assertion runs", async () => {
      let ran = "";
      await assertIdentityWriterGeneration(
        { $executeRawUnsafe: async (sql: string) => ((ran = sql), 0) },
        "SELECT 1",
        "api",
      );
      expect(ran).toBe("SELECT 1");
    });

    it("reports a refusal as one, carrying the verdict and both sides", async () => {
      const detail = "ERROR: writer generation refused for table group identity: stale\nDETAIL: claimed generation 1 as 'cadre-relay', database holds generation 2 held by 'cadre-api'";
      const failure = assertIdentityWriterGeneration(
        executorThatFails(rawFailure(WRITER_GENERATION_REFUSED_SQLSTATE, detail)),
        "",
        "api",
      );
      await expect(failure).rejects.toBeInstanceOf(WriterGenerationRefused);
      await expect(failure).rejects.toThrow(/database holds generation 2 held by 'cadre-api'/);
    });

    it("reports an unreadable row as unreadable, not as a refusal and never as absence", async () => {
      // The dangerous direction: a role that cannot read the row does not know who owns the
      // tables, so "cannot check" must not become "may write".
      for (const code of ["42501", "3F000", "42P01"]) {
        const failure = assertIdentityWriterGeneration(
          executorThatFails(rawFailure(code, "ERROR: permission denied for schema api")),
          "",
          "api",
        );
        await expect(failure, code).rejects.toBeInstanceOf(WriterGenerationUnreadable);
      }
    });

    it("names the remedy the SQLSTATE actually implies", async () => {
      // A 42P01 sent to an operator as "add a grant" costs an incident an hour.
      await expect(
        assertIdentityWriterGeneration(executorThatFails(rawFailure("42501", "denied")), "", "api"),
      ).rejects.toThrow(/cadre-api-writer-role\.sql/);
      await expect(
        assertIdentityWriterGeneration(executorThatFails(rawFailure("42P01", "gone")), "", "api"),
      ).rejects.toThrow(/dropped or replaced/);
    });

    it("rethrows anything else unchanged rather than treating it as a pass", async () => {
      const boom = new Error("connection reset");
      await expect(assertIdentityWriterGeneration(executorThatFails(boom), "", "api")).rejects.toBe(boom);
    });

    it("recognises only a refusal as a refusal", () => {
      expect(isWriterGenerationRefusal(new WriterGenerationRefused("x"))).toBe(true);
      expect(isWriterGenerationRefusal(new WriterGenerationUnreadable("api", "42501", "x"))).toBe(false);
      expect(isWriterGenerationRefusal(new Error("x"))).toBe(false);
      expect(isWriterGenerationRefusal(undefined)).toBe(false);
    });
  });

  /**
   * The boot-time check for the one hole the per-write assertion cannot see: a schema name that
   * matches nothing is indistinguishable from a deployment where `cadre-api` was never
   * introduced, so the relay would write unfenced past a cutover that really happened.
   */
  describe("locating the mechanism at boot", () => {
    it("passes when the configured schema is where the table is", () => {
      expect(misconfiguredSchemaProblem({ schemas: ["api"], configured: true }, "api")).toBeNull();
    });

    it("passes when nothing in this database has the mechanism at all", () => {
      // The legitimate "never installed" case, and also the seconds in which `cadre-api` first
      // creates its schema before goose runs. Refusing here would let a failed cadre-api
      // migration take the relay's identity writes down, and would prevent no second writer:
      // cadre-api is refused outright while the row it reads does not exist.
      expect(misconfiguredSchemaProblem({ schemas: [], configured: false }, "api")).toBeNull();
    });

    it("refuses when the mechanism exists somewhere else, naming where", () => {
      const problem = misconfiguredSchemaProblem({ schemas: ["cadre_api"], configured: false }, "api");
      expect(problem).toContain('"cadre_api"');
      expect(problem).toContain("CADRE_API_DB_SCHEMA");
      expect(problem).toContain("two-writer");
    });
  });

  /**
   * A structural check, not a behavioural one, and the reason it is here rather than in a
   * DB-live case: the list of write sites in `store.test.ts` is hand-maintained, so a new
   * `this.prisma.user.update(...)` added next year would be fenced by nothing and caught by
   * nothing. This reads the source and requires that the only way to write an identity table is
   * through `identityWrite`, which asserts.
   *
   * The Go side makes the same guarantee with the type system — `recovery.Session` wraps an
   * unexported `*sql.Tx` and `Writer.Do` is the only constructor — which TypeScript and Prisma
   * cannot express here, since `this.prisma.user` is as reachable as `tx.user`.
   */
  describe("no identity write escapes the fence", () => {
    it("has no write to an identity model on the pooled client", () => {
      const source = readFileSync(new URL("./store-prisma.ts", import.meta.url), "utf8");
      const escaped = [
        ...source.matchAll(
          /this\.prisma\.(user|device|refreshToken|userRecoveryWrap|recoveryShare|orgRecoveryShare)\.(create|update|upsert|delete)\w*\(/g,
        ),
      ].map((match) => match[0]);
      expect(
        escaped,
        "an identity-table write on `this.prisma` bypasses identityWrite, so it asserts no " +
          "generation and would keep writing after a cutover. Move it inside identityWrite.",
      ).toEqual([]);
    });
  });
});
