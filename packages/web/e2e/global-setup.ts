/**
 * The two things every group in the e2e suite needs and that are expensive enough to do once: a
 * fresh Postgres database, and a `cadre-api` binary built from this checkout.
 *
 * # It fails without Postgres; it does not skip
 *
 * A skipped e2e reports green, and a green run of *this* file is the claim that browser registration
 * works against a relay that requires ALTCHA (#745). A claim nobody checked must not look like one
 * somebody did -- the lesson of #245, where a gated suite skipped everywhere for months. So an unset
 * `DATABASE_URL` is a failure with instructions, the posture the client's e2e takes with `cargo`.
 *
 * # A database of its own, and it never writes to the one `DATABASE_URL` names
 *
 * `DATABASE_URL` is read only to issue `CREATE DATABASE` and `DROP DATABASE`, exactly as
 * `services/api/internal/dbtest` does and for its reason: a developer's `DATABASE_URL` usually
 * names their working database, and an e2e that registered accounts into it would leave litter
 * that the next person to log in finds.
 *
 * # The binary, built or supplied
 *
 * `CADRE_API_BIN` skips the build. Same recency rule as `CADRE_TEST_BINARY` in the client
 * (CLAUDE.md): a binary built before the last edit to `services/api` makes this suite test a server
 * that no longer exists, and nothing here can tell. Unset it when in doubt; the build is seconds.
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import postgres from "postgres";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const API_MODULE = resolve(HERE, "..", "..", "..", "services", "api");

export default async function globalSetup(): Promise<() => Promise<void>> {
  const adminUrl = process.env.DATABASE_URL;
  if (!adminUrl) {
    throw new Error(
      "DATABASE_URL is unset. The web e2e drives a real cadre-api, which needs Postgres.\n" +
        "Point DATABASE_URL at a server this suite may CREATE DATABASE on (CONTRIBUTING.md, " +
        "'Database-backed tests'); the suite creates and drops its own database and writes nothing " +
        "to the one named.",
    );
  }

  let binary = process.env.CADRE_API_BIN;
  if (!binary) {
    binary = join(mkdtempSync(join(tmpdir(), "cadre-web-e2e-")), process.platform === "win32" ? "cadre-api.exe" : "cadre-api");
    await promisify(execFile)("go", ["build", "-o", binary, "./cmd/cadre-api"], { cwd: API_MODULE });
  }

  const name = `cadre_web_e2e_${randomBytes(6).toString("hex")}`;
  const admin = postgres(adminUrl, { max: 1, onnotice: () => undefined });
  // An identifier, not a value, so it cannot be a bind parameter. It is built from hex above and
  // never from input, which is what makes the unsafe() call safe.
  await admin.unsafe(`CREATE DATABASE ${name}`);

  const target = new URL(adminUrl);
  target.pathname = `/${name}`;
  process.env.CADRE_WEB_E2E_DSN = target.toString();
  process.env.CADRE_WEB_E2E_API_BIN = binary;

  return async () => {
    // `WITH (FORCE)` because a cadre-api killed by a failed test may still hold a connection for a
    // moment, and a DROP that fails on that leaves a database behind on every red run.
    await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end({ timeout: 5 });
  };
}
