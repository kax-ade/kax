#!/usr/bin/env node
/**
 * Run the Prisma CLI, refusing destructive subcommands against a database that is not
 * obviously disposable.
 *
 * # Why
 *
 * `packages/relay/.env` sets `DATABASE_URL` to the live `cadre` development database, and the
 * Prisma CLI reads that file directly. It does *not* read `RELAY_TEST_DATABASE_URL`, so the
 * guard added for the test suite (`src/test-database.ts`) does not cover it. During this
 * branch's work that gap fired twice — the second time inside the command demonstrating the
 * first fix.
 *
 * `deploy/README.md` documents `prisma migrate dev` as the developer workflow, and that
 * command diffs the schema and can offer to reset the database.
 *
 * # What is and is not blocked
 *
 * Only commands that can destroy or rewrite data are gated. `migrate deploy` is deliberately
 * NOT gated: it is forward-only, it is what the relay container runs on boot, and gating it
 * would break the deployment path this repo actually ships.
 */
import { spawnSync } from "node:child_process";

/** Subcommands that can drop, reset, or rewrite existing data. */
const DESTRUCTIVE = [
  ["migrate", "dev"],
  ["migrate", "reset"],
  ["db", "push"],
  ["db", "execute"],
  ["db", "seed"],
];

/** A database name we are willing to let a destructive command touch. */
const DISPOSABLE = /(^|_)test(_|$)/;

const args = process.argv.slice(2);

const isDestructive = DESTRUCTIVE.some(([a, b]) => args[0] === a && args[1] === b);

const databaseName = (url) => {
  try {
    const name = new URL(url).pathname.replace(/^\//, "");
    return name === "" ? null : name;
  } catch {
    return null;
  }
};

if (isDestructive) {
  const url = process.env.DATABASE_URL;
  const name = url === undefined ? null : databaseName(url);
  if (name === null || !DISPOSABLE.test(name)) {
    const target = name === null ? "an unparseable or unset DATABASE_URL" : `database "${name}"`;
    process.stderr.write(
      `\nRefusing to run \`prisma ${args.slice(0, 2).join(" ")}\` against ${target}.\n\n` +
        `This command can reset or rewrite data, and packages/relay/.env points DATABASE_URL at\n` +
        `the live development database. Name a disposable one explicitly:\n\n` +
        `  DATABASE_URL='postgresql://cadre:<pw>@127.0.0.1:15433/cadre_test' \\\n` +
        `    pnpm --filter cadre-relay exec prisma ${args.join(" ")}\n\n` +
        `\`prisma migrate deploy\` is forward-only and is not gated.\n\n`,
    );
    process.exit(1);
  }
}

const result = spawnSync("prisma", args, { stdio: "inherit", shell: true });
process.exit(result.status ?? 1);
