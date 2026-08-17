import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Build hardening (bundled-daemon design §3.3 / §13.2.1), for **every** package in the workspace.
 *
 * Guards against the class of bug that made `cadre up` unable to start from its built output: a
 * value import of a package declared under `devDependencies` gets *inlined* by tsup, and with it any
 * CommonJS dependency whose `require()` tsup rewrites into a `__require` shim that throws
 * `Dynamic require of "events" is not supported` at load time.
 *
 * **This file lives here by relocation, not by ownership.** It was `packages/cli/src/
 * build-integrity.test.ts` until that package was deleted with the TypeScript CLI, then
 * `packages/adapter/src/` until the vendor drivers were retired out of that package, and every
 * assertion below is repo-wide — `packageDirs()` walks `packages/*` — so none of it went away with
 * either host. `packages/daemon` is a reasonable new home because the `node-pty` assertions are
 * specifically about *this* package's built output, which is where `node-pty` is loaded from now.
 * The engine-bundle suite that used to sit alongside these was genuinely obsolete and was not
 * carried over.
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const PACKAGES_DIR = join(REPO_ROOT, "packages");

function packageDirs(): string[] {
  return readdirSync(PACKAGES_DIR)
    .map((name) => join(PACKAGES_DIR, name))
    .filter((dir) => existsSync(join(dir, "package.json")));
}

function walkFiles(dir: string, predicate: (path: string) => boolean, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(path, predicate, out);
    else if (predicate(path)) out.push(path);
  }
  return out;
}

function builtJsFiles(): string[] {
  const files: string[] = [];
  for (const pkg of packageDirs()) {
    const dist = join(pkg, "dist");
    if (!existsSync(dist) || !statSync(dist).isDirectory()) continue;
    walkFiles(dist, (path) => path.endsWith(".js") || path.endsWith(".mjs") || path.endsWith(".cjs"), files);
  }
  return files;
}

/** Entry files a package's tsup config feeds to the bundler. The configs are declarative
 *  five-liners, so reading the `src/*.ts` string literals out of them is exact enough. */
function tsupEntries(pkgDir: string): string[] {
  const configPath = join(pkgDir, "tsup.config.ts");
  if (!existsSync(configPath)) return [];
  const source = readFileSync(configPath, "utf8");
  const entryBlock = /entry\s*:\s*(\[[^\]]*\]|\{[^}]*\})/s.exec(source);
  if (!entryBlock?.[1]) return [];
  return [...entryBlock[1].matchAll(/["']([^"']+\.ts)["']/g)]
    .map((match) => join(pkgDir, match[1] as string))
    .filter((path) => existsSync(path));
}

const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)["']([^"']+)["']/g;
/** `import type … from "x"` is erased by the bundler, so it cannot pull anything into a bundle.
 *  Stripped rather than collected per specifier: the same module is often imported twice, once for
 *  values and once for types, and only the value import matters. */
const TYPE_ONLY_RE = /\b(?:import|export)\s+type\s+[^;"']*?from\s*["'][^"']+["']/g;

function packageNameOf(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] as string);
}

function resolveRelative(fromFile: string, specifier: string): string | null {
  const base = resolve(dirname(fromFile), specifier);
  // tsup/NodeNext sources import sibling modules as ".js"; on disk they are ".ts".
  const candidates = [
    base.replace(/\.js$/, ".ts"),
    base.replace(/\.js$/, ".tsx"),
    base,
    `${base}.ts`,
    join(base, "index.ts"),
  ];
  return candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile()) ?? null;
}

/** Bare (non-relative, non-builtin) package names value-imported by the entry graph. */
function entryGraphPackages(pkgDir: string): Map<string, string[]> {
  const seen = new Set<string>();
  const queue = tsupEntries(pkgDir);
  const hits = new Map<string, string[]>();
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8").replace(TYPE_ONLY_RE, "");
    for (const match of source.matchAll(IMPORT_RE)) {
      const specifier = match[1] as string;
      if (specifier.startsWith(".")) {
        const target = resolveRelative(file, specifier);
        // A relative import that resolves nowhere is a .json/.node asset, not a module to walk.
        if (target && !target.endsWith(".test.ts")) queue.push(target);
        continue;
      }
      if (specifier.startsWith("node:")) continue;
      const name = packageNameOf(specifier);
      const importers = hits.get(name) ?? [];
      importers.push(file.slice(REPO_ROOT.length + 1).replace(/\\/g, "/"));
      hits.set(name, importers);
    }
  }
  return hits;
}

describe("build integrity", () => {
  const dist = builtJsFiles();

  // Unbuilt trees have nothing to assert on; §13.6's gate builds before it tests.
  it.skipIf(dist.length === 0)("no built output contains a dynamic-require shim failure", () => {
    const offenders = dist.filter((file) => readFileSync(file, "utf8").includes("Dynamic require of"));
    expect(offenders.map((file) => file.slice(REPO_ROOT.length + 1))).toEqual([]);
  });

  /**
   * `node:sqlite` is missing from Node's own `module.builtinModules` (it is reachable only through
   * the `node:` prefix), so every tool that decides "is this a builtin?" from that list — esbuild
   * and Vite both — strips the prefix and rewrites the import to a package named `sqlite`. The
   * daemon then works from source and throws `Cannot find package 'sqlite'` from `dist/`.
   *
   * The store loads it through `createRequire` for exactly that reason. This catches a revert.
   */
  it.skipIf(dist.length === 0)("never asks the module system for a package called 'sqlite'", () => {
    const offenders = dist.filter((file) => /\b(?:import|require)\(\s*["']sqlite["']\s*\)/.test(readFileSync(file, "utf8")));
    expect(offenders.map((file) => file.slice(REPO_ROOT.length + 1))).toEqual([]);
  });

  /**
   * The `node:sqlite` failure again, with a different specifier and the same shape.
   *
   * `node-pty` is CommonJS and reaches its addon with `require('../build/Release/pty.node')`. A
   * bundler that walks into it inlines that JavaScript and rewrites the addon `require` into esbuild's
   * `__require` shim — so `pty` mode works from `src/` and throws only from a built artifact, which is
   * exactly how P1's SQLite bug presented. The loader therefore uses `createRequire`, which no bundler
   * touches; this catches a revert to a static or dynamic `import`.
   */
  it.skipIf(dist.length === 0)("reaches node-pty by specifier instead of inlining it", () => {
    const inlined = dist.filter((file) => {
      const source = readFileSync(file, "utf8");
      // `loadNativeModule` is node-pty's own addon loader: its presence means the package was inlined.
      return source.includes("loadNativeModule") || source.includes("WindowsPtyAgent");
    });
    expect(inlined.map((file) => file.slice(REPO_ROOT.length + 1))).toEqual([]);

    const daemon = join(PACKAGES_DIR, "daemon", "dist", "index.js");
    if (!existsSync(daemon)) return;
    const source = readFileSync(daemon, "utf8");
    // The specifier survives as a string argument to a call...
    expect(source).toMatch(/\(\s*"node-pty"\s*\)/);
    // ...and never as an import, static or dynamic: those are what a bundler rewrites and inlines.
    expect(source).not.toMatch(/\bimport\s*\(\s*"node-pty"\s*\)/);
    expect(source).not.toMatch(/\bfrom\s*"node-pty"/);
    // The loader it is called through is built from this module's own URL, which is what makes the
    // packaged engine resolve `dist-engine/node_modules/node-pty`.
    expect(source).toMatch(/createRequire\w*\(\s*import\.meta\.url\s*\)/);
  });

  it("no tsup entry graph imports one of its own devDependencies", () => {
    const offenders: string[] = [];
    for (const pkgDir of packageDirs()) {
      if (tsupEntries(pkgDir).length === 0) continue;
      const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
        devDependencies?: Record<string, string>;
      };
      const devDeps = new Set(Object.keys(manifest.devDependencies ?? {}));
      for (const [name, importers] of entryGraphPackages(pkgDir)) {
        if (!devDeps.has(name)) continue;
        offenders.push(`${name} (devDependency) imported by ${importers.join(", ")}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("finds the entry graph it claims to walk", () => {
    // Guards the guard: a regex that stopped matching would make the test above vacuous. Anchored
    // on `packages/daemon`, which imports across the workspace and out to a third party; the
    // `packages/cli` this used to walk is deleted.
    const daemonPackages = entryGraphPackages(join(PACKAGES_DIR, "daemon"));
    expect([...daemonPackages.keys()]).toEqual(
      expect.arrayContaining(["@cadre/adapter", "@cadre/protocol", "@cadre/transport", "chokidar"]),
    );
  });
});
