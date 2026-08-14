/**
 * Resolve the database URL for tests that need a real Postgres — and refuse one that is not
 * obviously a test database.
 *
 * # Why this exists
 *
 * The DB-live suites `TRUNCATE ... RESTART IDENTITY CASCADE` in `beforeEach`. They used to read
 * `process.env.DATABASE_URL` directly, and **Vitest loads `packages/relay/.env` into
 * `process.env`** — where `DATABASE_URL` points at the live `cadre` development database that
 * the running relay container uses.
 *
 * So the documented verification command, `pnpm --filter cadre-relay exec vitest run`, silently
 * wiped the developer's own workspace, machine auth key and account. That is exactly what
 * happened: it cost a dev account, the "Dev" workspace and an unlimited-use enrollment key,
 * and nothing in the output said so, because truncating a database the tests are entitled to
 * truncate is not an error.
 *
 * The Go side already had this right — see `packages/api/internal/dbtest/dbtest.go`, which
 * refuses a DSN it was not explicitly given and names every database it creates so a leak is
 * identifiable. This brings the relay to the same posture.
 *
 * # The rule
 *
 * 1. `RELAY_TEST_DATABASE_URL` is used if set. It is explicit, so it is trusted.
 * 2. Otherwise `DATABASE_URL` is used **only if** its database name looks like a test database.
 * 3. Otherwise the suites skip, with a message saying what to set.
 *
 * Skipping rather than failing is deliberate and matches the Go convention: a machine with no
 * Postgres must still be able to run the unit suite, and CI sets neither variable.
 */

/** A database name we are willing to destroy: `cadre_test`, `relay_test_1`, `x_test`. */
const TEST_DATABASE = /(^|_)test(_|$)/;

export type TestDatabase =
  | { readonly url: string; readonly skipReason?: undefined }
  | { readonly url?: undefined; readonly skipReason: string };

const databaseNameOf = (url: string): string | null => {
  try {
    // The pathname is `/<database>`; an empty or missing name is not something to truncate.
    const name = new URL(url).pathname.replace(/^\//, "");
    return name === "" ? null : name;
  } catch {
    return null;
  }
};

export const resolveTestDatabase = (env: NodeJS.ProcessEnv = process.env): TestDatabase => {
  const explicit = env["RELAY_TEST_DATABASE_URL"];
  if (explicit !== undefined && explicit.trim() !== "") return { url: explicit };

  const fallback = env["DATABASE_URL"];
  if (fallback === undefined || fallback.trim() === "") {
    return {
      skipReason:
        "no database configured: set RELAY_TEST_DATABASE_URL to a throwaway database to run the DB-live suites",
    };
  }

  const name = databaseNameOf(fallback);
  if (name === null) {
    return { skipReason: `DATABASE_URL names no database, so it cannot be a test database` };
  }
  if (!TEST_DATABASE.test(name)) {
    return {
      skipReason:
        `refusing to run destructive tests against database "${name}": it does not look like a test ` +
        `database, and these suites TRUNCATE every table. Set RELAY_TEST_DATABASE_URL to a throwaway ` +
        `(e.g. postgresql://.../cadre_test) instead of pointing DATABASE_URL at a database you care about.`,
    };
  }
  return { url: fallback };
};
