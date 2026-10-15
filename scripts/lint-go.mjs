#!/usr/bin/env node
/**
 * `pnpm lint:go` — the Go half of the lint floor (#737): `gofmt` and `staticcheck` over every Go
 * module in the repository. Exits non-zero on the first module that fails either.
 *
 * A Node script rather than a `package.json` one-liner because the check needs "fail if `gofmt -l`
 * printed anything", and pnpm runs scripts under `cmd.exe` on Windows, where the POSIX spelling of
 * that (`test -z "$(gofmt -l .)"`) does not exist.
 *
 * `staticcheck` runs through `go run <module>@<version>`, the same way `audit.yml` runs
 * `govulncheck`: pinned here, in one place, and nothing is installed into anybody's `GOPATH/bin`.
 * The first run downloads it into the module cache; later runs are cached. Bump the version by
 * hand - Dependabot cannot see it - and check the release notes for newly enabled checks.
 *
 * `go vet` is not repeated here: `pnpm typecheck` already runs it for `services/api`.
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const STATICCHECK = "honnef.co/go/tools/cmd/staticcheck@v0.8.2";

/** Every Go module in the tree. A new one must be added here, or it is not linted. */
export const MODULES = ["services/api", "packages/protocol/go"];

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  if (result.error) throw result.error;
  return result;
}

let failed = false;
for (const module of MODULES) {
  const cwd = join(ROOT, module);

  const format = run("gofmt", ["-l", "."], cwd);
  const unformatted = format.stdout.split(/\r?\n/).filter(Boolean);
  if (format.status !== 0 || unformatted.length > 0) {
    failed = true;
    console.error(`gofmt: ${module} has unformatted files (run \`gofmt -w .\` there):`);
    for (const file of unformatted) console.error(`  ${module}/${file}`);
  }

  const check = run("go", ["run", STATICCHECK, "./..."], cwd);
  if (check.stdout) process.stdout.write(check.stdout.replace(/^/gm, `${module}/`));
  if (check.status !== 0) {
    failed = true;
    console.error(`staticcheck: ${module} failed (exit ${check.status})`);
  }
}

if (failed) process.exit(1);
console.log(`lint:go: gofmt and staticcheck clean in ${MODULES.join(", ")}`);
