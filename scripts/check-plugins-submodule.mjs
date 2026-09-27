// (No shebang: `vite.config.ts` imports this through `build-plugin-packages.mjs`, and Vite's config
// bundler puts its own shims above an imported module, where esbuild refuses a `#!` line.)
/**
 * `plugins/` is a git submodule (AlayaGear/gear-cadre-plugins). Refuse, by name, a checkout that
 * never fetched it.
 *
 * # Why a check, when the tools would fail anyway
 *
 * They fail late and say the wrong thing. With an empty `plugins/`, `pnpm install` *succeeds* — the
 * `plugins/*` workspace glob matches nothing and the client's `workspace:*` dependencies on the
 * plugin packages are linked to directories that are not there — so the first error is a module
 * that cannot be resolved several steps later, or a `cadred` build naming a missing `include_str!`
 * path, or an app build that quietly ships no plugins at all. `git clone` without
 * `--recurse-submodules` and every new worktree (`git worktree add` does not initialise
 * submodules) produce exactly this state, so it is the common case, not the odd one.
 *
 * # Where it does not fire
 *
 * Only where this checkout **declares** the submodule: `.gitmodules` names `path = plugins`. A
 * Docker build that copies a few `package.json`s (`deploy/web.Dockerfile`) has no `.gitmodules` and
 * no need for plugins, and is left alone.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const FETCH_COMMAND = "git submodule update --init plugins";

/** The refusal for `root`, or `undefined` when plugins/ is populated or not a submodule here. */
export function pluginsSubmoduleProblem(root) {
  const gitmodules = join(root, ".gitmodules");
  if (!existsSync(gitmodules)) return undefined;
  if (!/^\s*path\s*=\s*plugins\s*$/m.test(readFileSync(gitmodules, "utf8"))) return undefined;
  const dir = join(root, "plugins");
  const populated =
    existsSync(dir) &&
    readdirSync(dir, { withFileTypes: true }).some(
      (entry) => entry.isDirectory() && (existsSync(join(dir, entry.name, "manifest.json")) || existsSync(join(dir, entry.name, "package.json"))),
    );
  if (populated) return undefined;
  return (
    "plugins/ is empty. It is a git submodule (AlayaGear/gear-cadre-plugins), and this checkout has not fetched it.\n" +
    `Run: ${FETCH_COMMAND}\n` +
    "(A fresh clone needs it once; so does every new git worktree.)"
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const problem = pluginsSubmoduleProblem(resolve(fileURLToPath(import.meta.url), "../.."));
  if (problem) {
    console.error(problem);
    process.exit(1);
  }
}
