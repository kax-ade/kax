/**
 * The Agent SDK's bundled `claude` is never installed.
 *
 * `@anthropic-ai/claude-agent-sdk` lists one `@anthropic-ai/claude-agent-sdk-<platform>` package
 * per target as an optional dependency, each a native `claude` of roughly 217 MB. CADRE never runs
 * it — `Session.start` refuses to run without an executable and passes the machine's own as
 * `pathToClaudeCodeExecutable` (`src/session.mjs`) — so installing it is pure weight, and shipping
 * it would be redistributing a binary CADRE exists to *drive*.
 *
 * Two installers reach this package, and each has its own off switch:
 * - **pnpm** (every checkout, every CI job, the client's bundle): `ignoredOptionalDependencies` in
 *   `pnpm-workspace.yaml`. pnpm does not honour `--omit=optional` from anything here, and before
 *   that setting existed the ordinary `pnpm install` laid the platform package down and the SDK
 *   resolved it.
 * - **npm** (`.github/workflows/vendor-drift.yml`, which installs the SDK at `latest` past the
 *   lockfile): `--omit=optional` on every `npm install` of it.
 *
 * The decisive check is the last one: from the SDK's own entry point, the way the SDK itself looks
 * (`createRequire` on its module), none of the platform packages resolves.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SDK = "@anthropic-ai/claude-agent-sdk";
const PLATFORM_PREFIX = `${SDK}-`;
const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(PACKAGE_DIR, "..", "..");
const VENDOR_DRIFT = join(REPO_ROOT, ".github", "workflows", "vendor-drift.yml");

const FIX =
  `list every \`${PLATFORM_PREFIX}<platform>\` from the SDK's own optionalDependencies under ` +
  "`ignoredOptionalDependencies` in pnpm-workspace.yaml, run `pnpm install`, and if the package is " +
  "still on disk delete `node_modules` and run `pnpm install --frozen-lockfile` (an incremental " +
  "install updates the lockfile but leaves the old link in place)";

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const hostManifest = readJson(join(PACKAGE_DIR, "package.json"));

/** The SDK's entry as Node resolves it from this package, and the SDK's own `package.json`. */
function installedSdk() {
  const entry = createRequire(join(PACKAGE_DIR, "package.json")).resolve(SDK);
  // `./package.json` is not in the SDK's `exports`, so walk up from the entry instead.
  let dir = dirname(entry);
  while (!existsSync(join(dir, "package.json")) || readJson(join(dir, "package.json")).name !== SDK) {
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`no package.json named ${SDK} above ${entry}`);
    dir = parent;
  }
  return { entry, manifest: readJson(join(dir, "package.json")) };
}

/**
 * Every `npm install`/`npm ci` command that installs the SDK, as one string per command with `\`
 * continuations joined. That is: every such command in a `vendor-drift.yml` step that works in
 * `packages/claude-host`, every one anywhere in that file naming the SDK, and every one in this
 * package's scripts. The step that installs `@anthropic-ai/claude-code` into a scratch prefix is
 * out of scope on purpose — that is the CLI under test, which needs its own native binary.
 */
function sdkNpmInstalls() {
  const isNpmInstall = (cmd) => /\bnpm\s+(install|i|ci|add)\b/.test(cmd);
  const commands = [];

  const lines = readFileSync(VENDOR_DRIFT, "utf8").replace(/\\\r?\n\s*/g, " ").split(/\r?\n/);
  const steps = [];
  for (const line of lines) {
    if (/^\s*- (name|uses|run):/.test(line) || steps.length === 0) steps.push([]);
    steps.at(-1).push(line);
  }
  for (const step of steps) {
    // Any spelling that ends in the host's directory: bare, `./`-prefixed, or under
    // `${{ github.workspace }}/`. An exact-match regex let a differently-spelled step slip by.
    // `.*`, not `\S*`: `${{ github.workspace }}` contains spaces, and an independent review showed
    // the first version of this widening still missed exactly the spelling it claimed to cover.
    const inHost = step.some((l) => /^\s*working-directory:\s*["']?(?:.*\/)?packages\/claude-host\/?["']?\s*$/.test(l));
    for (const line of step) {
      if (isNpmInstall(line) && (inHost || line.includes(SDK))) {
        commands.push(`vendor-drift.yml: ${line.trim()}`);
      }
    }
  }

  for (const [name, script] of Object.entries(hostManifest.scripts ?? {})) {
    for (const cmd of script.split(/&&|\|\||;/)) {
      if (isNpmInstall(cmd)) commands.push(`package.json scripts.${name}: ${cmd.trim()}`);
    }
  }
  return commands;
}

describe("the SDK's bundled claude binary", () => {
  it("is not asked for by package.json, which pins the SDK exactly", () => {
    expect(hostManifest.dependencies?.[SDK], "the SDK is pinned to one exact version").toMatch(
      /^\d+\.\d+\.\d+$/,
    );
    for (const field of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ]) {
      const declared = Object.keys(hostManifest[field] ?? {}).filter((d) =>
        d.startsWith(PLATFORM_PREFIX),
      );
      expect(declared, `package.json ${field} declares a platform package`).toEqual([]);
    }
  });

  it("is omitted by every npm install of the SDK", () => {
    const commands = sdkNpmInstalls();
    // Without a floor this passes on an empty list, e.g. after the step is renamed or moved.
    expect(commands.length, `found only: ${JSON.stringify(commands)}`).toBeGreaterThanOrEqual(2);
    const missing = commands.filter((c) => !/(^|\s)--omit[= ]optional(\s|$)/.test(c));
    expect(missing, "add --omit=optional to these npm installs of the SDK").toEqual([]);
  });

  it("has no entry in pnpm-lock.yaml", () => {
    const lock = readFileSync(join(REPO_ROOT, "pnpm-lock.yaml"), "utf8");
    // Keys only — a package/snapshot entry or a dependency of one. The lockfile also echoes the
    // `ignoredOptionalDependencies` list itself, as bare `- '<name>'` items, which is the fix
    // rather than the defect.
    const entries = [
      ...lock.matchAll(/'(@anthropic-ai\/claude-agent-sdk-[a-z0-9-]+)(@[^']*)?':/g),
    ].map((m) => m[1]);
    expect(
      lock.includes("ignoredOptionalDependencies:"),
      `the lockfile records no ignoredOptionalDependencies; ${FIX}`,
    ).toBe(true);
    expect([...new Set(entries)], `the lockfile still records a platform package; ${FIX}`).toEqual(
      [],
    );
  });

  it("does not resolve from the SDK's entry point, for any platform the SDK lists", () => {
    const { entry, manifest } = installedSdk();
    const platforms = Object.keys(manifest.optionalDependencies ?? {}).filter((d) =>
      d.startsWith(PLATFORM_PREFIX),
    );
    // 0.3.287 lists eight. Fewer means the SDK changed how it ships the binary, and this test's
    // premise needs re-checking rather than passing on a short list.
    expect(platforms.length, `platforms listed by ${SDK}: ${platforms}`).toBeGreaterThanOrEqual(8);

    const requireFromSdk = createRequire(entry);
    const resolvable = [];
    for (const name of platforms) {
      try {
        resolvable.push(`${name} -> ${requireFromSdk.resolve(`${name}/package.json`)}`);
      } catch (error) {
        expect(error.code, `${name} failed to resolve for a reason other than absence`).toBe(
          "MODULE_NOT_FOUND",
        );
      }
    }
    expect(resolvable, `the SDK can reach its bundled claude; ${FIX}`).toEqual([]);
  });

  /*
    **On disk, not only out of reach.** Resolution is what matters for *running* the binary, but the
    weight is the other half of the constraint: a platform package left in the virtual store with
    its link gone passes the case above and still holds ~217 MB. An independent review pointed out
    the workspace comment claimed this was checked when only resolution was.
  */
  it("leaves no platform package in the workspace's virtual store", () => {
    const store = join(REPO_ROOT, "node_modules", ".pnpm");
    // pnpm writes `@scope/name@ver` as `@scope+name@ver`; the platform packages are
    // `@anthropic-ai+claude-agent-sdk-<platform>@…`, distinct from the SDK's own `…-sdk@…`.
    const prefix = `${PLATFORM_PREFIX.replace("/", "+")}`;
    expect(existsSync(store), `no pnpm virtual store at ${store}`).toBe(true);
    const left = readdirSync(store).filter((entry) => entry.startsWith(prefix));
    expect(left, `platform packages still on disk; ${FIX}`).toEqual([]);
  });
});
