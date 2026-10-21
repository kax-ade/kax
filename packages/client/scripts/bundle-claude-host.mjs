#!/usr/bin/env node
/**
 * Bundle the Claude host (`packages/claude-host/src/host.mjs`) into one self-contained file.
 *
 *   node scripts/bundle-claude-host.mjs [--out <file>]
 *
 * The default output is `src-tauri/claude-host/host.mjs`, the resource directory
 * `src-tauri/tauri.conf.json` declares, and `pack-sidecar.mjs` (which `beforeBuildCommand` runs)
 * builds it there for every `tauri build`. It is a resource directory of its own, not an entry
 * under `plugin-bundles/`: `pack-sidecar.mjs` wipes that directory and refills it from
 * `listPackages()`, it is the plugins' id namespace, and the host is CADRE's own code rather than a
 * plugin.
 *
 * **Shipped by default, with the owner's approval (#1366, 2026-10-21).** The host inlines
 * `@anthropic-ai/claude-agent-sdk`, which is not open-source (its `LICENSE.md` reads "© Anthropic
 * PBC. All rights reserved" and defers to Anthropic's legal agreements), so putting it in an
 * installer was a redistribution decision for the project's owner. Until it was made the bundle was
 * opt-in, no release build set the switch, and 0.2.20 to 0.2.22 shipped installers on which the
 * daemon disabled Claude for want of this one file. The owner chose to ship it, so the default is
 * now on; `CADRE_BUNDLE_CLAUDE_HOST=0` opts a local build out, and an official (updater-enabled)
 * build refuses that opt-out rather than publish another installer without Claude.
 *
 * What the output is:
 * - esbuild, `--bundle --minify --platform=node --format=esm`, so the installed app needs no
 *   `node_modules` for the host. Node itself is not bundled; the daemon resolves one
 *   (`crates/cadred/src/node_runtime.rs`).
 * - The SDK's per-platform optional packages (`@anthropic-ai/claude-agent-sdk-<platform>`, which
 *   carry a native `claude` binary each) are **external** and are not copied anywhere. The SDK
 *   only looks for them when `pathToClaudeCodeExecutable` is absent, and the host's `start`
 *   refuses to run without an executable and passes it as that option
 *   (`packages/claude-host/src/session.mjs`), so the bundle never reaches for them.
 *
 * The output is checked before this script reports success: it is copied alone into an empty
 * temporary directory, where no `node_modules` can resolve anything for it, and run with an empty
 * stdin. **The check is that it loads and prints `ready`, not that it handles EOF** — the host
 * writes that frame unconditionally at startup (`packages/claude-host/src/host.mjs`), before it
 * looks at stdin at all, so reaching it is what proves every static import resolved. An earlier
 * version of this comment said the host "answers EOF with a `ready` frame", which describes
 * behaviour it does not have; a reader would have looked for EOF handling that does not exist.
 * (Raised by an independent review.)
 *
 * The `spawnSync` timeout is the second half of the check: a bundle that loads but hangs fails on
 * the deadline rather than blocking the build.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(PACKAGE_DIR, "..", "..");
export const HOST_PACKAGE_DIR = join(REPO_ROOT, "packages", "claude-host");
export const HOST_ENTRY = join(HOST_PACKAGE_DIR, "src", "host.mjs");
/** The resource directory, relative to `src-tauri/`, that `scripts/tauri.mjs` declares. */
export const CLAUDE_HOST_RESOURCE_DIR = "claude-host";
export const DEFAULT_OUTFILE = join(PACKAGE_DIR, "src-tauri", CLAUDE_HOST_RESOURCE_DIR, "host.mjs");

/**
 * The one switch. `scripts/tauri.mjs` reads it to drop the resource declaration, and
 * `pack-sidecar.mjs` — which `beforeBuildCommand` runs in the environment the Tauri CLI inherited
 * from `tauri.mjs` — reads it to skip the build. One variable rather than a flag per script, so the
 * declaration and the build cannot disagree.
 *
 * **On unless it says `0`.** It was opt-in (only `1` turned it on) while redistribution was
 * undecided, and an opt-in switch is exactly how three releases went out without it: the release
 * workflow lives in another repository and nobody set the variable there. A default that ships the
 * host needs no workflow to remember anything.
 */
export const CLAUDE_HOST_SWITCH = "CADRE_BUNDLE_CLAUDE_HOST";

/** Whether this build ships the Claude host. Only the exact value `0` opts out. */
export function claudeHostBundled(env = process.env) {
  return env[CLAUDE_HOST_SWITCH] !== "0";
}

/** The `bundle.resources` entry `tauri.conf.json` declares for the host. */
export const CLAUDE_HOST_RESOURCES = { [`${CLAUDE_HOST_RESOURCE_DIR}/`]: `${CLAUDE_HOST_RESOURCE_DIR}/` };

/**
 * The variable that marks an **official** build: the release workflow sets it so the updater has a
 * feed, and no local build does (CONTRIBUTING.md, "Releases"). Read here only to refuse an opt-out.
 */
export const DISTRIBUTION_MARKER = "CADRE_UPDATE_FEED_URL";

/**
 * The `bundle.resources` fragment `scripts/tauri.mjs` adds to its `--config` overlay for a
 * `tauri build`, or `undefined` when there is nothing to add.
 *
 * Shipping is the default and `tauri.conf.json` already declares the directory, so the only overlay
 * is the opt-out's: a JSON merge patch `null`, which removes the declaration so `build.rs` does not
 * demand a host this build chose not to make. **An official build may not opt out** — that would
 * be #1366 again, by a different route — so with {@link DISTRIBUTION_MARKER} set this throws.
 */
export function claudeHostResourcesOverlay(env = process.env) {
  if (claudeHostBundled(env)) return undefined;
  if (env[DISTRIBUTION_MARKER]) {
    throw new Error(
      `${CLAUDE_HOST_SWITCH}=0 on an official build (${DISTRIBUTION_MARKER} is set). Every release `
        + "installer must ship the Claude host; without it the daemon disables Claude (#1366). "
        + `Unset ${CLAUDE_HOST_SWITCH}.`,
    );
  }
  return { [`${CLAUDE_HOST_RESOURCE_DIR}/`]: null };
}

/**
 * The SDK's native-binary packages. In 0.3.287 the SDK builds their names at run time
 * (`${process.platform}-${process.arch}`) and resolves them with `createRequire`, so esbuild sees
 * no static import to follow and this rule changes nothing in today's output. It is here so that a
 * release which imports one statically fails to resolve at run time rather than inlining a native
 * binary package; a wildcard so a platform added later is covered too.
 */
export const EXTERNAL = ["@anthropic-ai/claude-agent-sdk-*"];

/**
 * esbuild as `@cadre/claude-host` resolves it, not as this package would: the host owns that
 * dependency, and `@cadre/client` does not declare one.
 */
async function loadEsbuild() {
  const requireFromHost = createRequire(join(HOST_PACKAGE_DIR, "package.json"));
  let entry;
  try {
    entry = requireFromHost.resolve("esbuild");
  } catch {
    throw new Error(
      "esbuild is not installed for @cadre/claude-host. Run `pnpm install --frozen-lockfile` first.",
    );
  }
  return import(pathToFileURL(entry).href);
}

/** Build the host to `outfile`, then prove it loads with nothing beside it. Returns its size. */
export async function bundleClaudeHost(outfile = DEFAULT_OUTFILE) {
  if (!existsSync(HOST_ENTRY)) throw new Error(`no Claude host entry at ${HOST_ENTRY}`);
  const esbuild = await loadEsbuild();
  await mkdir(dirname(outfile), { recursive: true });
  await esbuild.build({
    entryPoints: [HOST_ENTRY],
    outfile,
    bundle: true,
    minify: true,
    platform: "node",
    format: "esm",
    target: "node18",
    external: EXTERNAL,
    // The SDK reaches a few CommonJS modules through `require`; an ESM bundle has no `require` of
    // its own, so give it one bound to the bundle's location.
    banner: { js: 'import { createRequire as __cadreCreateRequire } from "node:module"; const require = __cadreCreateRequire(import.meta.url);' },
    logLevel: "warning",
  });
  await verifyStandalone(outfile);
  return (await stat(outfile)).size;
}

/** Run the bundle alone in an empty directory on an empty stdin; it must say `ready` and exit 0. */
async function verifyStandalone(outfile) {
  const scratch = await mkdtemp(join(tmpdir(), "cadre-claude-host-"));
  try {
    const copy = join(scratch, "host.mjs");
    await copyFile(outfile, copy);
    const run = spawnSync(process.execPath, [copy], { cwd: scratch, input: "", encoding: "utf8", timeout: 30_000 });
    if (run.status !== 0 || !/"method":"ready"/.test(run.stdout ?? "")) {
      throw new Error(
        `the bundled Claude host does not run on its own (exit ${run.status}, signal ${run.signal}).\n`
          + `stdout: ${run.stdout}\nstderr: ${run.stderr}`,
      );
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const index = args.indexOf("--out");
  const outfile = index === -1 ? DEFAULT_OUTFILE : resolve(args[index + 1]);
  const size = await bundleClaudeHost(outfile);
  process.stdout.write(`claude host bundled: ${(size / 1024 / 1024).toFixed(2)} MiB\n  to   ${outfile}\n`);
}
