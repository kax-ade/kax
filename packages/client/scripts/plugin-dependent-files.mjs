// (No shebang: `vite.config.ts` imports this file; see `build-plugin-packages.mjs` for why.)
/**
 * Which files of this package **cannot compile or run without `plugins/`** (#740).
 *
 * A file depends on the plugins when it imports plugin code itself (a `@cadre/*-plugin` package,
 * `@cadre/plugin-frame-runtime`, or a relative path into `plugins/`), or when it imports, by a
 * relative path, a file that does. The second half is what makes this a closure rather than a grep:
 * `hostInstall.test.ts` names no plugin, but it imports a bridge that does.
 *
 * `#bundled-plugins/*` is the seam (`src/plugins/bundled/api.ts`) and is deliberately **not** an
 * edge: it resolves to a stub in a checkout without plugins, which is the whole reason it exists.
 *
 * Two consumers, both only when `plugins/` is absent:
 *   - `scripts/tsc.mjs` leaves these files out of the typechecked program;
 *   - `vite.config.ts` leaves the test files among them out of vitest's run, and says how many.
 *
 * The scan is lexical (static `import`/`export … from`, `import()`, `require()` and `.resolve()` of a string
 * literal, and any literal path that climbs into `plugins/`). A file that reached plugin code some
 * other way would be kept in, and would then fail to compile in a checkout without plugins: loud,
 * which is the safe direction.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGINS_DIR = resolve(PACKAGE_DIR, "../../plugins");
/** The directories the typechecked program and the test run are drawn from. */
const ROOTS = ["src", "e2e"];
const SOURCE = /\.(tsx?|mts|mjs)$/;
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*|\.resolve\s*\(\s*|\bnew URL\s*\(\s*)["']([^"']+)["']/g;
const PLUGIN_PACKAGE = /^@cadre\/(?:[a-z0-9-]+-plugin|plugin-frame-runtime)(?:\/|$)/;
/**
 * Any string literal that climbs out to a `plugins/` directory -- a fixture that `readFileSync`s a
 * manifest by a path it `resolve`s itself (`theme/pluginThemes.fixture.ts`) imports nothing, but
 * reads the plugins all the same. Resolved against the file, because `"../plugins/x.js"` is as often
 * this package's own `src/plugins/` -- only a path landing in the repository's `plugins/` counts.
 */
const PLUGINS_LITERAL = /["']((?:\.\.\/)+plugins\/[^"']*)["']/g;

function walk(dir, found = []) {
  if (!existsSync(dir)) return found;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "dist") walk(path, found);
    } else if (SOURCE.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      found.push(path);
    }
  }
  return found;
}

/** A relative specifier as the file it names, trying the `.js` -> `.ts`/`.tsx` mapping TS applies. */
function resolveRelative(from, specifier) {
  const base = resolve(dirname(from), specifier.split("?")[0]);
  const stem = base.replace(/\.(m?js|jsx)$/, "");
  for (const candidate of [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return undefined;
}

/** `true` when a specifier written in `from` reaches into the plugins directly. */
function namesPluginCode(from, specifier) {
  if (PLUGIN_PACKAGE.test(specifier)) return true;
  if (!specifier.startsWith(".")) return false;
  const target = resolve(dirname(from), specifier);
  return target === PLUGINS_DIR || target.startsWith(PLUGINS_DIR + sep);
}

/** Every plugin-dependent file under `src/` and `e2e/`, as absolute paths, sorted. */
export function pluginDependentFiles(packageDir = PACKAGE_DIR) {
  const files = ROOTS.flatMap((root) => walk(join(packageDir, root)));
  const importers = new Map(); // file -> files that import it
  const dependent = new Set();
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    for (const literal of source.matchAll(PLUGINS_LITERAL)) {
      // Against the directory, as an import resolves, or against the file itself, as
      // `resolve(fileURLToPath(import.meta.url), "../…")` does.
      if (namesPluginCode(file, literal[1]) || namesPluginCode(join(file, "x"), literal[1])) dependent.add(file);
    }
    for (const match of source.matchAll(SPECIFIER)) {
      const specifier = match[1];
      if (namesPluginCode(file, specifier)) {
        dependent.add(file);
      } else if (specifier.startsWith(".")) {
        const target = resolveRelative(file, specifier);
        if (target === undefined) continue;
        if (!importers.has(target)) importers.set(target, []);
        importers.get(target).push(file);
      }
    }
  }
  const queue = [...dependent];
  while (queue.length > 0) {
    for (const importer of importers.get(queue.pop()) ?? []) {
      if (!dependent.has(importer)) {
        dependent.add(importer);
        queue.push(importer);
      }
    }
  }
  return [...dependent].sort();
}

/** The same, relative to the package and with forward slashes: what tsconfig and vitest take. */
export function pluginDependentPaths(packageDir = PACKAGE_DIR) {
  return pluginDependentFiles(packageDir).map((file) => relative(packageDir, file).split(sep).join("/"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const path of pluginDependentPaths()) console.log(path);
}
