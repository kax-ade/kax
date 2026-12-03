// (No shebang: `vite.config.ts` imports this through `build-plugin-packages.mjs`, and Vite's config
// bundler puts its own shims above an imported module, where esbuild refuses a `#!` line.)
/**
 * `plugins/` is a git submodule (DASHUIBOJI/gear-cadre-plugins), and it is **private**. This module
 * is the one place that decides what a checkout without it does (#740).
 *
 * # Optional, unless the build says otherwise
 *
 * An outside contributor cannot fetch the submodule at all, so a checkout without it has to
 * install, build and test: the plugin-dependent steps skip and say so, naming
 * {@link FETCH_COMMAND}. That is {@link bundledPluginsMode} returning `"absent"`.
 *
 * A build that is *expected* to ship the plugins must not get that leniency, or a CI job that lost
 * its submodule fetch would quietly build an app with none and report green. Two things make the
 * plugins required, and then their absence is the refusal this module used to print everywhere:
 *
 *   - `CADRE_REQUIRE_PLUGINS=1` — set by every workflow that fetches the submodule
 *     (`.github/workflows/*.yml`, at the workflow level), and by a maintainer who wants the old
 *     refusal back locally;
 *   - `CADRE_UPDATE_FEED_URL` set to anything — the marker of an official build since #1401
 *     (`packages/client/src-tauri/build.rs`, `bundle-claude-host.mjs`), and an official build ships
 *     the bundled plugins.
 *
 * `crates/cadred/build.rs` applies the same rule to the daemon build, by the same two variables.
 *
 * # Why "populated" and not "the directory exists"
 *
 * `git clone` without `--recurse-submodules` and every new worktree (`git worktree add` does not
 * initialise submodules) leave an **empty** `plugins/` behind. And with an empty `plugins/`,
 * `pnpm install` *succeeds* -- the `plugins/*` workspace glob matches nothing -- so the directory
 * existing says nothing. A package directory with a manifest or a `package.json` in it does.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const FETCH_COMMAND = "git submodule update --init plugins";
export const REQUIRE_VARIABLE = "CADRE_REQUIRE_PLUGINS";
/** #1401's marker of an official build, which ships the bundled plugins. */
export const OFFICIAL_BUILD_VARIABLE = "CADRE_UPDATE_FEED_URL";

/** Whether `root/plugins` holds at least one plugin package (a manifest or a package.json). */
export function pluginsPopulated(root) {
  const dir = join(root, "plugins");
  return (
    existsSync(dir) &&
    readdirSync(dir, { withFileTypes: true }).some(
      (entry) => entry.isDirectory() && (existsSync(join(dir, entry.name, "manifest.json")) || existsSync(join(dir, entry.name, "package.json"))),
    )
  );
}

/** Whether any `root/plugins/<dir>/manifest.json` exists -- what the package build actually lists. */
export function pluginManifestsPresent(root) {
  const dir = join(root, "plugins");
  return existsSync(dir) && readdirSync(dir, { withFileTypes: true }).some((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, "manifest.json")));
}

/** The refusal for `root`, or `undefined` when plugins/ is populated or not a submodule here. */
export function pluginsSubmoduleProblem(root) {
  const gitmodules = join(root, ".gitmodules");
  if (!existsSync(gitmodules)) return undefined;
  if (!/^\s*path\s*=\s*plugins\s*$/m.test(readFileSync(gitmodules, "utf8"))) return undefined;
  if (pluginsPopulated(root)) return undefined;
  return (
    "plugins/ is empty. It is a git submodule (DASHUIBOJI/gear-cadre-plugins), and this checkout has not fetched it.\n" +
    `Run: ${FETCH_COMMAND}\n` +
    "(A fresh clone needs it once; so does every new git worktree.)"
  );
}

/**
 * Why this environment requires the plugins, or `undefined` when it does not.
 *
 * **Throws on a value it does not recognise.** `CADRE_REQUIRE_PLUGINS=true` or `=yes` read as
 * "not required" would be the silent pass this variable exists to prevent, so only `1` (required)
 * and `0` or empty (not) are accepted.
 */
export function pluginsRequiredBy(env = process.env) {
  const required = env[REQUIRE_VARIABLE] ?? "";
  if (!["", "0", "1"].includes(required)) {
    throw new Error(`${REQUIRE_VARIABLE}=${required} is not understood: set it to 1 to require plugins/, or leave it unset.`);
  }
  /*
    The phone app ships no plugin frames and runs no plugin host, so nothing in its build needs
    plugins/ - and a CI job that requires them for every other build must not fail this one for their
    absence. Set only by `packages/client/scripts/build-mobile.mjs`.
  */
  if (env.CADRE_BUILD_TARGET === "capacitor") return undefined;
  if (required === "1") return `${REQUIRE_VARIABLE}=1`;
  if ((env[OFFICIAL_BUILD_VARIABLE] ?? "") !== "") return `${OFFICIAL_BUILD_VARIABLE} is set (an official build)`;
  return undefined;
}

/**
 * `"present"` or `"absent"` for the checkout at `root` -- or a thrown refusal when the plugins are
 * missing and {@link pluginsRequiredBy} says this build needs them.
 */
export function bundledPluginsMode(root, env = process.env) {
  const requiredBy = pluginsRequiredBy(env);
  if (pluginsPopulated(root)) {
    // A directory with a package in it but no plugin manifest anywhere is a broken or partial
    // checkout, never an outside contributor's: building from it would ship zero packages and say
    // nothing. Refused whether or not the plugins are required.
    if (!pluginManifestsPresent(root)) {
      throw new Error(
        "plugins/ is partly checked out: it holds packages but no plugin manifest.\n" +
          `Run: ${FETCH_COMMAND}`,
      );
    }
    return "present";
  }
  if (requiredBy !== undefined) {
    throw new Error(
      "plugins/ is empty, and this build requires it because " + requiredBy + ".\n" +
        "It is a git submodule (DASHUIBOJI/gear-cadre-plugins), and this checkout has not fetched it.\n" +
        `Run: ${FETCH_COMMAND}`,
    );
  }
  return "absent";
}

/** The one-line notice every skipped plugin-dependent step prints, naming what it left out. */
export function absentPluginsNotice(what) {
  return (
    `[cadre] plugins/ is not checked out, so ${what}. ` +
    `It is the private submodule DASHUIBOJI/gear-cadre-plugins; with access, run: ${FETCH_COMMAND}`
  );
}

if (process.argv[1] && existsSync(process.argv[1]) &&
    realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
  try {
    if (bundledPluginsMode(resolve(fileURLToPath(import.meta.url), "../..")) === "absent") {
      console.error(absentPluginsNotice("this checkout builds and tests without the bundled plugins"));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
