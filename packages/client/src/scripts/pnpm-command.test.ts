/**
 * `scripts/pnpm-command.mjs`: how the build scripts re-spawn pnpm. Tested from `src/` because the
 * vitest include glob stops there, and tested at all because the failure it prevents is silent in
 * CI's Linux jobs and only shows up on a Windows checkout.
 */

import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM without a declaration file; it is the build's own helper (as e2e/csp.spec.ts).
import { pnpmCommand, spawnPnpmSync } from "../../scripts/pnpm-command.mjs";

const NODE = "/opt/node/bin/node";
const nothingExists = () => false;

describe("pnpmCommand", () => {
  it("runs pnpm's own JavaScript entry with this Node when a pnpm script set npm_execpath", () => {
    const execpath = "C:\\Users\\you\\AppData\\Local\\pnpm\\store\\v11\\links\\@\\pnpm\\11.5.2\\abc\\node_modules\\pnpm\\bin\\pnpm.mjs";
    expect(pnpmCommand({ npm_execpath: execpath }, NODE, nothingExists)).toEqual([NODE, execpath]);
    expect(pnpmCommand({ npm_execpath: "/usr/lib/node_modules/pnpm/bin/pnpm.cjs" }, NODE, nothingExists)).toEqual([
      NODE,
      "/usr/lib/node_modules/pnpm/bin/pnpm.cjs",
    ]);
  });

  it("finds an npm global install beside this Node when no script set the variable", () => {
    // Spelled with `join`, as the helper spells its candidates: the separator is the host's.
    const windowsEntry = join("C:\\nvm4w\\nodejs", "node_modules", "pnpm", "bin", "pnpm.mjs");
    const posixEntry = join("/opt/node", "lib", "node_modules", "pnpm", "bin", "pnpm.cjs");
    const beside = new Set([windowsEntry, posixEntry]);
    const exists = (candidate: string) => beside.has(candidate);
    expect(pnpmCommand({}, join("C:\\nvm4w\\nodejs", "node.exe"), exists)).toEqual([
      join("C:\\nvm4w\\nodejs", "node.exe"),
      windowsEntry,
    ]);
    expect(pnpmCommand({}, NODE, exists)).toEqual([NODE, posixEntry]);
  });

  it("falls back to a bare pnpm only when no entry file is known at all", () => {
    expect(pnpmCommand({}, NODE, nothingExists)).toEqual(["pnpm"]);
    // npm and yarn set the same variable to their own entries; a `.js` one is still runnable with
    // node, but a native binary (yarn's shim, or a bare `pnpm` path) is not, so it is not used.
    expect(pnpmCommand({ npm_execpath: "/usr/local/bin/pnpm" }, NODE, nothingExists)).toEqual(["pnpm"]);
  });
});

describe("spawnPnpmSync", () => {
  /**
   * The case the bare spawn gets wrong: this suite runs under `pnpm test`, so `npm_execpath` is
   * set and pnpm is reachable with no shell -- on Windows too, where `spawnSync("pnpm",
   * ["--version"])` is ENOENT. Skipped visibly, not passed silently, when vitest is run directly.
   */
  it.skipIf(!process.env.npm_execpath)("reaches pnpm without a shell under a pnpm script", () => {
    const result = spawnPnpmSync(["--version"], { encoding: "utf8" });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(String(result.stdout).trim()).toMatch(/^\d+\.\d+\.\d+/);
  });
});
