import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Build hardening (bundled-daemon design §3.3 / §13.2.1).
 *
 * Two guards against the class of bug that made `cadre up` unable to start from its built output:
 * a value import of a package declared under `devDependencies` gets *inlined* by tsup, and with it
 * any CommonJS dependency whose `require()` tsup rewrites into a `__require` shim that throws
 * `Dynamic require of "events" is not supported` at load time.
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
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

/** The packaged engine (§6). Built by `pnpm --filter cadre build:engine`, so it may be absent. */
const ENGINE_DIR = join(PACKAGES_DIR, "cli", "dist-engine");
const ENGINE_BUNDLE = join(ENGINE_DIR, "cadre.js");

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

    const adapter = join(PACKAGES_DIR, "adapter", "dist", "index.js");
    if (!existsSync(adapter)) return;
    const source = readFileSync(adapter, "utf8");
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
    // Guards the guard: a regex that stopped matching would make the test above vacuous.
    const cliPackages = entryGraphPackages(join(PACKAGES_DIR, "cli"));
    expect([...cliPackages.keys()]).toEqual(expect.arrayContaining(["cadred", "@cadre/transport", "@cadre/protocol", "zod"]));
  });
});

/**
 * The packaged engine (§6, work item B7) cannot be held to the plain "no `Dynamic require of`"
 * assertion above, and pretending otherwise would be the wrong kind of green.
 *
 * Inlining `ws` and `chokidar` — which §6 requires, because the bundle has no `node_modules` to
 * resolve them from — leaves ~70 `require()` call sites esbuild could not statically convert. It
 * routes them through a helper that reads `typeof require !== "undefined" ? require : throw`, so the
 * literal string is *in* the bundle while the throw is unreachable: `tsup.bundle.config.ts` supplies
 * `const require = createRequire(import.meta.url)` in the banner.
 *
 * So the guarantee is checked per call site instead of by substring, which is strictly stronger than
 * what `dist/` gets: **every** unconverted `require()` must name a Node builtin (always resolvable)
 * or one of the optional native accelerators its own `try`/`catch` already handles. A new inlined
 * dependency that dynamically requires something else fails here.
 */
const NODE_BUILTINS = new Set([
  "assert", "async_hooks", "buffer", "child_process", "cluster", "console", "constants", "crypto",
  "dgram", "diagnostics_channel", "dns", "domain", "events", "fs", "fs/promises", "http", "http2",
  "https", "inspector", "module", "net", "os", "path", "perf_hooks", "process", "punycode",
  "querystring", "readline", "repl", "stream", "stream/promises", "stream/web", "string_decoder",
  "sys", "timers", "timers/promises", "tls", "trace_events", "tty", "url", "util", "util/types",
  "v8", "vm", "wasi", "worker_threads", "zlib",
]);

/** Optional dependencies whose absence each package already treats as "use the JS fallback". */
const OPTIONAL_PROBES = new Set(["bufferutil", "utf-8-validate", "fsevents", "supports-color"]);

describe("the packaged engine bundle (§6)", () => {
  const present = existsSync(ENGINE_BUNDLE);
  const source = present ? readFileSync(ENGINE_BUNDLE, "utf8") : "";

  it.skipIf(!present)("gives esbuild's require shim a real require to delegate to", () => {
    const banner = source.slice(0, source.indexOf("var __require"));
    expect(banner).toMatch(/from\s*['"]node:module['"]/);
    // A module-scope binding named exactly `require`, built from this module's own URL. Without it
    // the helper's `typeof require !== "undefined"` test fails and every call site throws.
    expect(banner).toMatch(/(?:const|let|var)\s+require\s*=\s*\w+\(\s*import\.meta\.url\s*\)/);
  });

  it.skipIf(!present)("dynamically requires only builtins and optional native accelerators", () => {
    const targets = [...source.matchAll(/__require\(\s*"([^"]+)"\s*\)/g)].map((match) => match[1] as string);
    // Guards the guard: zero matches would make this vacuous, and `ws` alone contributes several.
    expect(targets.length).toBeGreaterThan(0);
    const stripped = targets
      .map((target) => target.replace(/^node:/, ""))
      .filter((target) => !NODE_BUILTINS.has(target) && !OPTIONAL_PROBES.has(target));
    expect([...new Set(stripped)]).toEqual([]);
  });

  it.skipIf(!present)("keeps the native addon out of the bundle's eager import graph", () => {
    // §3.3: `node-datachannel` must never enter a bundle, and — because `splitting: false` inlines
    // dynamic imports — must not be hoisted into a static import via the WebRTC entry either. It is
    // reached through a sibling file, so a missing addon stays a caught rejection (DESIGN.md §5).
    expect(source).not.toContain("node-datachannel");
    expect(source).toContain('import("./webrtc-node.js")');
    expect(existsSync(join(ENGINE_DIR, "webrtc-node.js"))).toBe(true);
  });

  /**
   * §6: the engine ships the *control plane*, never the agents it controls.
   *
   * `@anthropic-ai/claude-agent-sdk` reaches its CLI through an exactly-pinned optional dependency
   * whose `claude.exe` is 272 MiB — three times the bundled `node.exe`. CADRE resolves `claude`
   * itself instead (`@cadre/adapter`'s `claude/executable.ts`), so nothing may ever copy that
   * package in "to make the SDK work". `@openai/codex-sdk`'s vendored `codex` is the same story
   * with the same fix (`codex-sdk/executable.ts`), and it drags a sidecar `rg` along with it —
   * `vendor/<triple>/codex-path/rg[.exe]`, which the SDK prepends to the CLI's `PATH`.
   */
  it.skipIf(!present)("ships no agent binary, and nothing else beside the addons", () => {
    const modules = readdirSync(join(ENGINE_DIR, "node_modules")).sort();
    // `node-pty` is optional: it has prebuilds for darwin and win32 only, so a Linux engine build
    // without a toolchain legitimately ships without terminal mode.
    expect(modules.filter((name) => name !== "node-pty")).toEqual(["node-datachannel"]);

    const files = walkFiles(ENGINE_DIR, () => true);
    // `.node` is an addon; a `.exe`/`.dll`/`.dylib`/`.so` in here is a vendored agent — *except* for
    // node-pty's terminal backends, which are genuinely part of the addon. ConPTY ships as
    // `conpty.dll` + `OpenConsole.exe` (Microsoft's own console host, loaded by the addon), winpty as
    // `winpty.dll` + `winpty-agent.exe`, and the POSIX build as an extensionless `spawn-helper`. Those
    // four are named individually rather than the directory being exempted: an exemption by path would
    // wave through anything a future dependency dropped in there.
    const PTY_BACKENDS = /[\\/](conpty\.dll|OpenConsole\.exe|winpty\.dll|winpty-agent\.exe|spawn-helper)$/i;
    // The macOS and Linux agent payloads are *extensionless* (`claude`, `codex`, `rg`), so they are
    // named too — an extension filter alone would wave them through. The optional `-<suffix>` covers
    // the target-triple naming both vendors ship outside npm (`codex-x86_64-pc-windows-msvc.exe`).
    const binaries = files.filter(
      (file) =>
        !PTY_BACKENDS.test(file)
        && (/\.(exe|dll|dylib|so)$/i.test(file) || /[\\/](claude|codex|rg)(-\w+)*(\.exe)?$/i.test(file)),
    );
    expect(binaries.map((file) => file.slice(ENGINE_DIR.length + 1))).toEqual([]);

    // Debug symbols are 28 of node-pty's 29 MB of prebuilds and no runtime reads them.
    expect(files.filter((file) => file.endsWith(".pdb"))).toEqual([]);

    // A ceiling, not a measurement: the tree is ~19 MiB with the terminal addon, and either agent
    // binary blows past this.
    const bytes = files.reduce((total, file) => total + statSync(file).size, 0);
    expect(bytes / 1024 / 1024).toBeLessThan(40);
  });

  /**
   * §8.3 calls `node-pty` "the one real packaging risk in P2" and says to prove it ships before
   * building on it. Proving it from `src/` proves nothing: the whole class of failure here is that a
   * native module resolves in the workspace and not from the bundle.
   */
  const PTY_DIR = join(ENGINE_DIR, "node_modules", "node-pty");
  /**
   * The platforms `node-pty` publishes prebuilds for. Guarding on *expectation* rather than on
   * presence is the difference between a test and a tautology: `skipIf(!existsSync(PTY_DIR))` would
   * turn an engine build that silently dropped the addon into two skipped tests and a green run.
   * Elsewhere the addon is compiled at install time, and a machine with no toolchain legitimately has
   * none — so there the skip is the correct answer.
   */
  const PREBUILT_PLATFORMS = new Set(["darwin-arm64", "darwin-x64", "win32-arm64", "win32-x64"]);
  const ptyPacked = present && PREBUILT_PLATFORMS.has(`${process.platform}-${process.arch}`);

  it.skipIf(!ptyPacked)("ships the terminal addon where the bundle's own resolver will find it", () => {
    expect(existsSync(PTY_DIR)).toBe(true);
    // `lib/utils.js` checks `../build/Release`, `../build/Debug`, `../prebuilds/<platform>-<arch>`.
    const candidates = [
      join(PTY_DIR, "build", "Release", "pty.node"),
      join(PTY_DIR, "prebuilds", `${process.platform}-${process.arch}`, "pty.node"),
    ];
    expect(candidates.filter((path) => existsSync(path)).length).toBeGreaterThan(0);
    expect(existsSync(join(PTY_DIR, "lib", "index.js"))).toBe(true);
    // Only this platform's prebuild: the engine payload is per-platform already.
    const prebuilds = existsSync(join(PTY_DIR, "prebuilds")) ? readdirSync(join(PTY_DIR, "prebuilds")) : [];
    expect(prebuilds.filter((name) => name !== `${process.platform}-${process.arch}`)).toEqual([]);
  });

  it.skipIf(!present)("keeps the terminal loader intact inside the bundle itself", () => {
    // The `dist/` assertion above covers `@cadre/adapter`'s own build. The engine bundle *inlines*
    // that adapter, so it is a second, independent artifact that can lose the loader: a bundler that
    // rewrote the `createRequire` call or walked into `node-pty` would leave the packaged daemon
    // unable to open a terminal while every workspace test still passed.
    expect(source).not.toContain("loadNativeModule");
    expect(source).toMatch(/\(\s*"node-pty"\s*\)/);
    expect(source).not.toMatch(/\bimport\s*\(\s*"node-pty"\s*\)/);
    expect(source).toMatch(/createRequire\w*\(\s*import\.meta\.url\s*\)/);
  });

  it.skipIf(!ptyPacked)("spawns a PTY from the packaged engine, not just from the workspace", () => {
    // Resolved exactly as `@cadre/adapter`'s loader does at runtime: `createRequire` anchored on the
    // bundle's own URL, which is what makes `dist-engine/node_modules/` the search root.
    const fromBundle = createRequire(pathToFileURL(ENGINE_BUNDLE).href);
    // Asserted, not assumed: Node's resolution walks *upwards*, so in a workspace checkout a bare
    // specifier can be satisfied by a sibling package's `node_modules` and the test would pass while
    // the shipped engine had nothing to load. The requirement is that it resolves inside the payload.
    expect(fromBundle.resolve("node-pty").startsWith(ENGINE_DIR)).toBe(true);
    const pty = fromBundle("node-pty") as {
      spawn: (file: string, args: string[], options: Record<string, unknown>) => {
        pid: number; kill: () => void;
      };
    };
    expect(typeof pty.spawn).toBe("function");
    const child = pty.spawn(process.execPath, ["-e", "0"], {
      cols: 80, rows: 24, cwd: ENGINE_DIR, env: process.env, encoding: null,
    });
    try {
      expect(child.pid).toBeGreaterThan(0);
    } finally {
      try {
        child.kill();
      } catch {
        // Already exited: `-e 0` finishes immediately.
      }
    }
  });

  it.skipIf(!present)("ships the addon and a version record beside the bundle", () => {
    const version = JSON.parse(readFileSync(join(ENGINE_DIR, "version.json"), "utf8")) as {
      cadreVersion: string;
      protocolVersion: string;
      builtAt: string;
    };
    expect(version.cadreVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(version.protocolVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(Number.isNaN(Date.parse(version.builtAt))).toBe(false);
    expect(existsSync(join(ENGINE_DIR, "node_modules", "node-datachannel", "build", "Release", "node_datachannel.node")))
      .toBe(true);
  });
});
