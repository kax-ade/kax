import { createRequire } from "node:module";
import { posix, win32 } from "node:path";
import {
  BATCH_SHIM_EXTENSIONS,
  defaultPathSearchDeps,
  findExecutableOnPath,
  isExecutableFile,
  type PathSearchDeps,
} from "../internal/executable.js";

/**
 * Where the `claude` executable comes from.
 *
 * `@anthropic-ai/claude-agent-sdk` resolves it from its own exactly-pinned optional dependency
 * (`@anthropic-ai/claude-agent-sdk-<platform>-<arch>/claude[.exe]`) and has **no `PATH` fallback**:
 * when that specifier does not resolve it throws
 * `Native CLI binary for <platform>-<arch> not found …`.
 *
 * That is fatal for the packaged engine. `packages/cli/dist-engine/cadre.js` inlines the SDK, and
 * `dist-engine/node_modules/` holds only `node-datachannel`, so the SDK's `createRequire`
 * (rewritten to the bundle's own URL) resolves neither the SDK nor its platform package and every
 * Claude spawn died with that message before a session existed. The platform package cannot be the
 * answer either: its `claude.exe` is **272 MiB**, three times the bundled `node.exe`, for a program
 * CADRE exists to *drive* and the user installs themselves.
 *
 * So CADRE resolves the executable itself and hands the SDK `pathToClaudeCodeExecutable`.
 */
export const CLAUDE_PATH_ENV = "CADRE_CLAUDE_PATH";

/** The npm package the SDK's own resolution goes through, and the prefix of its platform packages. */
const SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";

export interface ClaudeExecutableDeps extends PathSearchDeps {
  /**
   * Step 3: the SDK's bundled platform binary, or `null` when it is not resolvable. Injected
   * because it is a module-resolution question, not a filesystem one.
   */
  resolveSdkBinary: () => string | null;
}

/**
 * Resolution order, most explicit first (see {@link CLAUDE_PATH_ENV} for why we resolve at all):
 *
 * 1. `CADRE_CLAUDE_PATH` — an explicit instruction, so a bad value is fatal rather than skipped.
 *    Silently ignoring an override is what makes overrides untrustworthy.
 * 2. `claude` on `PATH`, resolved the way the OS would (`PATHEXT` on Windows), **excluding
 *    `.cmd`/`.bat` shims**: the SDK spawns this path directly, and Node refuses to launch a batch
 *    file without a shell (`EINVAL`). A shim is remembered only so the failure can name it.
 * 3. The SDK's own bundled platform binary — present in a workspace install, absent in the engine
 *    bundle. Keeps development and `npm i @anthropic-ai/claude-agent-sdk` installs working unchanged.
 * 4. A failure that names the problem and the fix.
 */
export function resolveClaudeExecutable(deps: ClaudeExecutableDeps): string {
  const override = deps.env[CLAUDE_PATH_ENV]?.trim();
  if (override !== undefined && override.length > 0) return checkOverride(override, deps);

  const onPath = findExecutableOnPath("claude", deps, { exclude: BATCH_SHIM_EXTENSIONS });
  if (onPath !== null) return onPath;

  const bundled = deps.resolveSdkBinary();
  if (bundled !== null) return bundled;

  // Nothing launchable anywhere. If the only `claude` on PATH is a batch shim, say so: "not found"
  // would send someone to reinstall the thing they have already installed.
  const shim = findExecutableOnPath("claude", deps);
  if (shim !== null) {
    throw new Error(
      `The only Claude Code on PATH is ${shim}, a shim CADRE cannot launch directly (Node refuses `
      + `to spawn a ${shim.slice(shim.lastIndexOf("."))} without a shell). Install the native build `
      + `(https://docs.claude.com/en/docs/claude-code/setup), or set ${CLAUDE_PATH_ENV} to the `
      + `executable the shim invokes.`,
    );
  }

  const exe = deps.platform === "win32" ? "claude.exe" : "claude";
  throw new Error(
    `Claude Code was not found on PATH (looked for ${exe}), and ${SDK_PACKAGE} has no bundled `
    + `binary here. Install Claude Code (https://docs.claude.com/en/docs/claude-code/setup), or set `
    + `${CLAUDE_PATH_ENV} to the full path of the executable.`,
  );
}

/**
 * The override is held to the same two rules the search enforces, because it ends up in the same
 * `spawn`: absolute (it is resolved against a session's `cwd`, not ours — cf. `CADRE_NODE`), and
 * not a batch shim.
 */
function checkOverride(override: string, deps: ClaudeExecutableDeps): string {
  const path = deps.platform === "win32" ? win32 : posix;
  if (!path.isAbsolute(override)) {
    throw new Error(
      `${CLAUDE_PATH_ENV} must be an absolute path to the Claude Code executable (got ${override}).`,
    );
  }
  if (BATCH_SHIM_EXTENSIONS.some((ext) => override.toLowerCase().endsWith(ext))) {
    throw new Error(
      `${CLAUDE_PATH_ENV} points at ${override}; Node cannot spawn a batch shim without a shell. `
      + `Set it to the executable the shim invokes.`,
    );
  }
  if (!deps.isExecutable(override)) {
    throw new Error(
      `${CLAUDE_PATH_ENV} points at ${override}, which is not an executable file. `
      + `Correct it, or unset ${CLAUDE_PATH_ENV} to search PATH instead.`,
    );
  }
  return override;
}

/**
 * The platform-package specifiers the SDK itself tries, in its order — including the musl-first
 * flip, because npm installs both linux variants when neither declares a `libc` this installer
 * honours, and picking the glibc build on a musl host produces a binary that cannot load.
 */
export function sdkBinarySpecifiers(platform: NodeJS.Platform, arch: string, preferMusl = false): string[] {
  const suffix = platform === "win32" ? ".exe" : "";
  const linux = [`${SDK_PACKAGE}-linux-${arch}`, `${SDK_PACKAGE}-linux-${arch}-musl`];
  const bases =
    platform === "android"
      ? [`${SDK_PACKAGE}-linux-${arch}-android`]
      : platform === "linux"
        ? (preferMusl ? [...linux].reverse() : linux)
        : [`${SDK_PACKAGE}-${platform}-${arch}`];
  return bases.map((base) => `${base}/claude${suffix}`);
}

/** The SDK's own musl probe: a glibc runtime reports its version, a musl one has none. */
function runningOnMusl(): boolean {
  if (process.platform !== "linux") return false;
  const report = typeof process.report?.getReport === "function" ? process.report.getReport() : null;
  if (report === null || typeof report === "string") return false;
  return (report as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime === undefined;
}

/**
 * Resolved *from the SDK's own location*, not ours: the platform package is the SDK's optional
 * dependency, and under pnpm's non-hoisted layout it is not reachable from `@cadre/adapter` at all.
 * In the engine bundle the first `resolve` already fails, which is the `null` this returns.
 *
 * Exported so a test can assert it really finds the workspace's binary — a stub cannot show that
 * the two-step `createRequire` is right.
 */
export function resolveSdkBinary(): string | null {
  try {
    const here = createRequire(import.meta.url);
    const fromSdk = createRequire(here.resolve(SDK_PACKAGE));
    for (const specifier of sdkBinarySpecifiers(process.platform, process.arch, runningOnMusl())) {
      try {
        const resolved = fromSdk.resolve(specifier);
        if (isExecutableFile(resolved)) return resolved;
      } catch {
        // This platform package is not installed; try the next candidate.
      }
    }
  } catch {
    // The SDK itself is not resolvable — the bundled-engine case.
  }
  return null;
}

/** {@link ClaudeExecutableDeps} for the process we are actually running in. */
export function defaultClaudeExecutableDeps(): ClaudeExecutableDeps {
  return { ...defaultPathSearchDeps(), resolveSdkBinary };
}
