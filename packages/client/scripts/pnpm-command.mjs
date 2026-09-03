// How a build script runs `pnpm` itself, on every platform.
//
// `spawnSync("pnpm", …)` is not portable: on Windows pnpm is installed only as `pnpm.CMD`, which a
// shell-less spawn cannot find (ENOENT), and Node ≥ 20.12 refuses to spawn a `.cmd` directly
// (EINVAL, CVE-2024-27980). `shell: true` would work but concatenates the arguments unescaped, and
// `tauri.mjs` passes a JSON `--config` overlay that cmd.exe would mangle.
//
// pnpm is a JavaScript program, so the portable way to run it is to run its entry file with this
// very Node -- no shell, no extension lookup. Every script here runs under a `pnpm run` script
// (`build`, `tauri`, `build:sidecar`), and pnpm sets `npm_execpath` to that entry for the scripts it
// runs; a hand-run `node scripts/…` falls back to where an npm global install puts it, beside this
// Node, and only then to a bare `pnpm` for a PATH that has a real executable.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

const ENTRY_NAMES = ["pnpm.mjs", "pnpm.cjs"];

/** pnpm's JavaScript entry, if one can be found without asking a shell. */
export function pnpmEntry(env = process.env, execPath = process.execPath, exists = existsSync) {
  const execpath = env.npm_execpath;
  if (execpath && /\.[cm]?js$/i.test(execpath)) return execpath;
  const nodeDir = dirname(execPath);
  const candidates = [
    // `npm install -g pnpm` on Windows: <node dir>/node_modules/pnpm
    ...ENTRY_NAMES.map((name) => join(nodeDir, "node_modules", "pnpm", "bin", name)),
    // …and on POSIX: <prefix>/lib/node_modules/pnpm
    ...ENTRY_NAMES.map((name) => join(dirname(nodeDir), "lib", "node_modules", "pnpm", "bin", name)),
  ];
  return candidates.find((candidate) => exists(candidate));
}

/** `[command, ...leadingArgs]` that invokes pnpm; append pnpm's own arguments after it. */
export function pnpmCommand(env = process.env, execPath = process.execPath, exists = existsSync) {
  const entry = pnpmEntry(env, execPath, exists);
  return entry === undefined ? ["pnpm"] : [execPath, entry];
}

/** `spawnSync` of `pnpm <args>`, with the ENOENT a bare `pnpm` produces on Windows explained. */
export function spawnPnpmSync(args, options = {}) {
  const [command, ...leading] = pnpmCommand();
  const result = spawnSync(command, [...leading, ...args], options);
  if (result.error?.code === "ENOENT" && command === "pnpm") {
    result.error = new Error(
      `could not run pnpm (${result.error.message}); run this through a \`pnpm run\` script, which tells it where pnpm is`,
      { cause: result.error },
    );
  }
  return result;
}
