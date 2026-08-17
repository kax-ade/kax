import { statSync } from "node:fs";
import { posix, win32 } from "node:path";
import {
  BATCH_SHIM_EXTENSIONS,
  defaultPathSearchDeps,
  findExecutableOnPath,
  type PathSearchDeps,
} from "../internal/executable.js";

/**
 * Where the `codex` executable comes from — the same defect `claude/executable.ts` documents, in
 * the other vendor's SDK.
 *
 * `@openai/codex-sdk` resolves the CLI through its own pinned dependency chain
 * (`@openai/codex` → the aliased platform package `@openai/codex-<platform>-<arch>` →
 * `vendor/<target-triple>/bin/codex[.exe]`) with **no `PATH` fallback**; when the first
 * `require.resolve` fails it throws
 * `Unable to locate Codex CLI binaries. Ensure @openai/codex is installed with optional dependencies.`
 *
 * `packages/cli/dist-engine/cadre.js` inlines the SDK and `dist-engine/node_modules/` holds only
 * `node-datachannel`, so that `createRequire` — rewritten to the bundle's own URL — resolves
 * nothing. Measured against the built bundle: `cadre spawn --vendor codex --adapter codex-sdk`
 * printed exactly that message and no session existed. Worse than the Claude case in one respect:
 * `new Codex()` resolves **in its constructor**, so the throw happens before `startThread`.
 *
 * So CADRE resolves the executable itself and hands the SDK `codexPathOverride`.
 */
export const CODEX_PATH_ENV = "CADRE_CODEX_PATH";

/** The SDK package, named in the failure message so the reader can find this comment. */
const SDK_PACKAGE = "@openai/codex-sdk";

/**
 * The triple directory names the vendored layout uses, and the only thing that distinguishes it
 * from an ordinary `…/bin/codex` install — see {@link sidecarPathDirs}.
 */
const TARGET_TRIPLES = new Set([
  "x86_64-unknown-linux-musl",
  "aarch64-unknown-linux-musl",
  "x86_64-apple-darwin",
  "aarch64-apple-darwin",
  "x86_64-pc-windows-msvc",
  "aarch64-pc-windows-msvc",
]);

/**
 * What locating *the Codex CLI* needs, with nothing SDK-specific in it: the `codex-app-server`
 * driver spawns the same binary and reuses {@link checkCodexOverride} and {@link sidecarPathDirs}
 * through this narrower type.
 */
export interface CodexPathDeps extends PathSearchDeps {
  /** True when `path` names an existing directory. Only sidecar discovery needs it. */
  isDirectory: (path: string) => boolean;
}

export interface CodexExecutableDeps extends CodexPathDeps {
  /**
   * Step 3: whether the SDK's *own* resolution would succeed here. A boolean rather than a path,
   * because when it would we deliberately hand the SDK nothing and let it resolve — see
   * {@link CodexExecutable.executablePath}.
   */
  sdkCanResolve: () => boolean;
}

export interface CodexExecutable {
  /**
   * The path to pass as `codexPathOverride`, or **`null` meaning "pass nothing"** — the SDK's own
   * resolution works here and is left completely untouched, which is the only way to keep its
   * `pathDirs` exactly as it computed them (see {@link CodexExecutable.pathDirs}).
   */
  executablePath: string | null;
  /**
   * Directories to prepend to the child's `PATH`.
   *
   * The SDK does this for a reason: the vendored CLI ships **sidecar executables it shells out to**
   * next to itself — `vendor/<triple>/codex-path/rg[.exe]`, the ripgrep the Codex CLI uses for file
   * search (the legacy layout calls the directory `path/`). `CodexExec` prepends them to the child's
   * environment so the CLI finds its own tools regardless of what the user has installed.
   *
   * The catch that made this fix non-trivial: **passing `codexPathOverride` sets the SDK's own
   * `pathDirs` to `[]`** (`CodexExec`'s constructor takes the override branch and never calls
   * `findCodexPath`). An override adopted blindly therefore silently drops the sidecars. Hence the
   * two-part answer: never override when the SDK can resolve, and when we do override, carry the
   * sidecar directories of *the binary we chose* here so the caller can prepend them itself.
   */
  pathDirs: string[];
}

/**
 * Resolution order, most explicit first — the order `claude/executable.ts` uses, for the same
 * reasons:
 *
 * 1. `CADRE_CODEX_PATH` — explicit, so a bad value is fatal rather than skipped.
 * 2. `codex` on `PATH`, resolved the way the OS would (`PATHEXT` on Windows), **excluding
 *    `.cmd`/`.bat` shims**: the SDK spawns this path directly and Node refuses to launch a batch
 *    file without a shell (`EINVAL`).
 * 3. The SDK's own vendored binary — present in a workspace install, absent in the engine bundle.
 *    Signalled by `executablePath: null` so the SDK does the work and keeps its `pathDirs`.
 * 4. A failure that names the problem and the fix.
 */
export function resolveCodexExecutable(deps: CodexExecutableDeps): CodexExecutable {
  const override = deps.env[CODEX_PATH_ENV]?.trim();
  if (override !== undefined && override.length > 0) {
    return {
      executablePath: checkCodexOverride(override, deps),
      pathDirs: sidecarPathDirs(override, deps),
    };
  }

  const onPath = findExecutableOnPath("codex", deps, { exclude: BATCH_SHIM_EXTENSIONS });
  if (onPath !== null) return { executablePath: onPath, pathDirs: sidecarPathDirs(onPath, deps) };

  // Defer, rather than resolve for it: this is the one branch where the SDK's `pathDirs` survive.
  if (deps.sdkCanResolve()) return { executablePath: null, pathDirs: [] };

  const shim = findExecutableOnPath("codex", deps);
  if (shim !== null) {
    throw new Error(
      `The only Codex CLI on PATH is ${shim}, a shim CADRE cannot launch directly (Node refuses to `
      + `spawn a ${shim.slice(shim.lastIndexOf("."))} without a shell). Install the native build `
      + `(https://developers.openai.com/codex/cli/), or set ${CODEX_PATH_ENV} to the executable the `
      + `shim invokes.`,
    );
  }

  const exe = deps.platform === "win32" ? "codex.exe" : "codex";
  throw new Error(
    `Codex CLI was not found on PATH (looked for ${exe}), and ${SDK_PACKAGE} has no bundled binary `
    + `here. Install Codex (https://developers.openai.com/codex/cli/), or set ${CODEX_PATH_ENV} to `
    + `the full path of the executable.`,
  );
}

/**
 * Same two rules the search enforces, because the result reaches the same `spawn` — whichever
 * driver spawns it. Exported so `codex-app-server` validates the override identically instead of
 * growing a second, drifting copy.
 */
export function checkCodexOverride(override: string, deps: CodexPathDeps): string {
  const path = deps.platform === "win32" ? win32 : posix;
  if (!path.isAbsolute(override)) {
    throw new Error(
      `${CODEX_PATH_ENV} must be an absolute path to the Codex CLI executable (got ${override}).`,
    );
  }
  if (BATCH_SHIM_EXTENSIONS.some((ext) => override.toLowerCase().endsWith(ext))) {
    throw new Error(
      `${CODEX_PATH_ENV} points at ${override}; Node cannot spawn a batch shim without a shell. `
      + `Set it to the executable the shim invokes.`,
    );
  }
  if (!deps.isExecutable(override)) {
    throw new Error(
      `${CODEX_PATH_ENV} points at ${override}, which is not an executable file. `
      + `Correct it, or unset ${CODEX_PATH_ENV} to search PATH instead.`,
    );
  }
  return override;
}

/**
 * The sidecar directory belonging to a binary we picked ourselves, in the two vendored layouts the
 * SDK knows: `<triple>/bin/codex` pairs with `<triple>/codex-path`, and the legacy
 * `<triple>/codex/codex` pairs with `<triple>/path`. Both sit one level above the binary's own
 * directory, under a directory named after the target triple.
 *
 * The triple check is what keeps this from firing on an ordinary install: `/usr/local/bin/codex`
 * also has a `bin` parent, and without it any stray `/usr/local/codex-path` would be prepended to
 * the child's `PATH`. A system install (WinGet, Homebrew, a distro package) needs nothing from
 * here anyway — its sidecars sit *in* the directory we just found on `PATH`.
 */
export function sidecarPathDirs(executablePath: string, deps: CodexPathDeps): string[] {
  const path = deps.platform === "win32" ? win32 : posix;
  const binDir = path.dirname(executablePath);
  const root = path.dirname(binDir);
  // Lower-cased: Windows paths are case-insensitive, so `…\X86_64-PC-WINDOWS-MSVC\bin\codex.exe`
  // is the same vendored install and must not fall through to "no sidecars".
  if (!TARGET_TRIPLES.has(path.basename(root).toLowerCase())) return [];
  const leaf = path.basename(binDir).toLowerCase();
  const candidate = leaf === "bin" ? "codex-path" : leaf === "codex" ? "path" : null;
  if (candidate === null) return [];
  const dir = path.join(root, candidate);
  return deps.isDirectory(dir) ? [dir] : [];
}

/**
 * `env` with `pathDirs` prepended to its `PATH`, ready to hand to `new Codex({ env })`.
 *
 * Mirrors the SDK's own `prependPathDirs`, including the Windows quirk it handles: an environment
 * block can carry several case-variant `PATH` keys, `CreateProcess` uses only one, and the losing
 * ones would shadow the edit — so they are dropped. `Path` is preferred when present because that
 * is the spelling Windows itself uses.
 *
 * Passing `env` at all is unavoidable here: `CodexExec` only prepends `pathDirs` when it resolved
 * the binary itself, so an override has to carry them in the environment instead. The base is a
 * full copy of the caller's environment, which is exactly what the SDK would otherwise have built.
 *
 * One accepted difference. The SDK re-reads `process.env` on every turn; an `env` handed to the
 * constructor is captured once. The (now deleted) `CodexSdkAdapter` built a `Codex` per session, so the environment
 * is frozen for that session's lifetime rather than for the process's — and only when there are
 * sidecars to carry at all, which needs a vendored-layout binary found through `PATH` or the
 * override. The SDK offers no way to add directories without supplying `env`.
 */
export function envWithPathDirs(
  env: NodeJS.ProcessEnv,
  pathDirs: string[],
  platform: NodeJS.Platform,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) out[key] = value;
  }
  if (pathDirs.length === 0) return out;
  const keys = Object.keys(out).filter((key) => key.toLowerCase() === "path");
  const pathKey =
    platform !== "win32" ? "PATH" : keys.includes("Path") ? "Path" : (keys.at(-1) ?? "PATH");
  if (platform === "win32") {
    for (const key of keys) if (key !== pathKey) delete out[key];
  }
  const existing = (out[pathKey] ?? "")
    .split(platform === "win32" ? ";" : ":")
    .filter((entry) => entry.length > 0 && !pathDirs.includes(entry));
  out[pathKey] = [...pathDirs, ...existing].join(platform === "win32" ? ";" : ":");
  return out;
}

/** The subset of `CodexOptions` this module produces. */
export interface CodexSdkOptions {
  codexPathOverride?: string;
  env?: Record<string, string>;
}

/**
 * A {@link CodexExecutable} turned into constructor options.
 *
 * Both omissions are deliberate. No `codexPathOverride` means "the SDK resolves, and keeps its own
 * `pathDirs`". No `env` means "the SDK copies `process.env` itself", which is byte-for-byte what it
 * does today — an `env` passed here *replaces* the child's whole environment rather than extending
 * it, so it is supplied only when there is something to prepend.
 */
export function codexSdkOptions(
  resolved: CodexExecutable,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): CodexSdkOptions {
  if (resolved.executablePath === null) return {};
  return {
    codexPathOverride: resolved.executablePath,
    ...(resolved.pathDirs.length > 0
      ? { env: envWithPathDirs(env, resolved.pathDirs, platform) }
      : {}),
  };
}

/**
 * Whether the SDK can find its own binary — answered by *asking it*, not by replaying its lookup.
 *
 * Replaying is what the Claude fix had to do, and it costs two hard-coded platform tables that
 * drift. Here it is unnecessary, and in fact impossible from this package: `@openai/codex` is a
 * dependency of the SDK rather than of `cadred`, so under pnpm's isolated layout it is not
 * reachable from here at all — and `@openai/codex-sdk`'s `exports` map defines no `require`
 * condition and no `./package.json` subpath, so even `createRequire(…).resolve` on the SDK itself
 * fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`.
 *
 * The SDK's own eager constructor turns all of that into a one-line probe: `new Codex()` runs
 * `findCodexPath()` and throws when it cannot resolve. Nothing is spawned and no I/O beyond the
 * `statSync`es the SDK would have done anyway, so the cost is a discarded object.
 */
export function sdkCanResolveOwnBinary(CodexCtor: new () => unknown): boolean {
  try {
    new CodexCtor();
    return true;
  } catch {
    return false;
  }
}

/** The real-filesystem {@link CodexExecutableDeps.isDirectory}. */
function isDirectoryPath(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** {@link CodexPathDeps} for the process we are actually running in. */
export function defaultCodexPathDeps(): CodexPathDeps {
  return { ...defaultPathSearchDeps(), isDirectory: isDirectoryPath };
}

/** {@link CodexExecutableDeps} for the process we are actually running in. */
export function defaultCodexExecutableDeps(sdkCanResolve: () => boolean): CodexExecutableDeps {
  return { ...defaultCodexPathDeps(), sdkCanResolve };
}
