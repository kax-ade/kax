// (No shebang: `vite.config.ts` imports this file; see `build-plugin-packages.mjs` for why.)
/**
 * Whether this checkout builds **with** the bundled plugins or without them, decided once, and the
 * resolution of the `#bundled-plugins/*` seam that follows from it (#740). See
 * `src/plugins/bundled/api.ts` for the seam, and `scripts/check-plugins-submodule.mjs` for when a
 * missing `plugins/` is allowed at all.
 *
 * With `plugins/` checked out nothing here changes what is built or tested: the seam resolves to the
 * full modules and no file is left out. Without it, `#bundled-plugins/<m>` resolves to
 * `<m>.none.ts`, and the files `plugin-dependent-files.mjs` lists are left out of the typecheck
 * (`scripts/tsc.mjs`), the test run and the scenario harness (`vite.config.ts`) -- each saying so
 * with a count and the command that fetches the plugins.
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { absentPluginsNotice, bundledPluginsMode } from "../../../scripts/check-plugins-submodule.mjs";

const PACKAGE_DIR = resolve(fileURLToPath(import.meta.url), "../..");
export const REPO_ROOT = resolve(PACKAGE_DIR, "../..");

/** `"present"` or `"absent"`; throws when `plugins/` is missing and this build requires it. */
export function pluginsMode(env = process.env) {
  return bundledPluginsMode(REPO_ROOT, env);
}

/** The Vite alias for the seam: the full module, or its `.none` stand-in. */
export function bundledPluginsAlias(mode) {
  return {
    find: /^#bundled-plugins\/([A-Za-z]+)$/,
    replacement: resolve(PACKAGE_DIR, "src/plugins/bundled", mode === "present" ? "$1" : "$1.none"),
  };
}

export { absentPluginsNotice };
