import { BATCH_SHIM_EXTENSIONS, findExecutableOnPath } from "../internal/executable.js";
import {
  CODEX_PATH_ENV,
  checkCodexOverride,
  defaultCodexPathDeps,
  envWithPathDirs,
  sidecarPathDirs,
  type CodexPathDeps,
} from "../codex-sdk/executable.js";

/** The command this driver has always spawned, and still spawns when nothing else resolves. */
export const CODEX_COMMAND = "codex";

export interface CodexAppServerCommand {
  /**
   * `argv[0]` for the spawn: an absolute path when we found one, otherwise the bare
   * {@link CODEX_COMMAND} — see {@link resolveCodexAppServerCommand} for why the bare name is a
   * legitimate answer rather than a failure.
   */
  command: string;
  /** Sidecar directories to prepend to the child's `PATH`; empty for a system install. */
  pathDirs: string[];
  /**
   * The message to raise if the spawn cannot start {@link command}, or `null` when we resolved a
   * real executable and a failure therefore is not a lookup problem.
   *
   * It exists because the last resort is a *bare* spawn: resolution itself cannot fail there, so the
   * "nothing was found" diagnosis has to be prepared now and delivered when the OS agrees.
   */
  lookupFailure: string | null;
}

/**
 * Where the `codex` binary `codex app-server` runs comes from — the same question
 * `../codex-sdk/executable.ts` answers for the SDK driver, which is why the override check, the
 * `PATH` walk and the sidecar lookup are all imported from there rather than written again.
 *
 * Resolution order, most explicit first:
 *
 * 1. `CADRE_CODEX_PATH` — the same variable, checked by the same {@link checkCodexOverride}, so an
 *    override set because `codex` is *not* on `PATH` finally works on the default driver too. A bad
 *    value is fatal rather than skipped.
 * 2. `codex` on `PATH`, resolved the way the OS would (`PATHEXT` on Windows), **excluding
 *    `.cmd`/`.bat` shims**: this path is handed to `spawn` without a shell, and Node refuses to
 *    launch a batch file that way (`EINVAL`).
 * 3. A bare `codex`, letting the OS resolve it — **today's behaviour, kept as the last resort.**
 *
 * Step 3 is where this chain deliberately differs from the SDK's. The SDK driver's third step is
 * "let the SDK resolve", which exists because the SDK ships a vendored binary and, given an
 * override, silently discards the sidecar directories it would have prepended. Neither applies
 * here: `codex-app-server` spawns a binary rather than resolving one from a package, so there is no
 * vendored copy to defer to and nothing that an override could switch off. What is left is the OS's
 * own lookup, which sees things this walk deliberately does not (relative `PATH` entries, Windows
 * app-execution aliases, anything `libuv` resolves differently) — and, being exactly what ships
 * today, cannot regress a working install. So it stays, and the diagnosis is deferred to the spawn.
 */
export function resolveCodexAppServerCommand(
  deps: CodexPathDeps = defaultCodexPathDeps(),
): CodexAppServerCommand {
  const override = deps.env[CODEX_PATH_ENV]?.trim();
  if (override !== undefined && override.length > 0) {
    const command = checkCodexOverride(override, deps);
    return { command, pathDirs: sidecarPathDirs(command, deps), lookupFailure: null };
  }

  const onPath = findExecutableOnPath(CODEX_COMMAND, deps, { exclude: BATCH_SHIM_EXTENSIONS });
  if (onPath !== null) {
    return { command: onPath, pathDirs: sidecarPathDirs(onPath, deps), lookupFailure: null };
  }

  return { command: CODEX_COMMAND, pathDirs: [], lookupFailure: notFoundMessage(deps) };
}

/**
 * The diagnosis for a bare spawn that the OS could not satisfy either — the counterpart of the
 * `throw` the Claude and codex-sdk resolvers reach, naming the problem and both fixes.
 *
 * A shim-only `PATH` gets its own wording: "not found" would send someone to reinstall the thing
 * they have already installed, and a bare `spawn` fails on a `.cmd` just as directly as on nothing
 * at all.
 */
function notFoundMessage(deps: CodexPathDeps): string {
  const shim = findExecutableOnPath(CODEX_COMMAND, deps);
  if (shim !== null) {
    return (
      `The only Codex CLI on PATH is ${shim}, a shim CADRE cannot launch directly (Node refuses to `
      + `spawn a ${shim.slice(shim.lastIndexOf("."))} without a shell). Install the native build `
      + `(https://developers.openai.com/codex/cli/), or set ${CODEX_PATH_ENV} to the executable the `
      + `shim invokes.`
    );
  }
  const exe = deps.platform === "win32" ? "codex.exe" : "codex";
  return (
    `Codex CLI was not found on PATH (looked for ${exe}). Install Codex `
    + `(https://developers.openai.com/codex/cli/), or set ${CODEX_PATH_ENV} to the full path of the `
    + `executable.`
  );
}

/**
 * The `env` for the child, or **`undefined` meaning "pass none"** — which is what ships today, and
 * what `spawn` needs to inherit this process's environment untouched.
 *
 * An environment is built only when there are sidecars to carry. `codex app-server` is the same
 * binary the SDK drives, doing the same file searches, so it needs the same
 * `vendor/<triple>/codex-path` on its `PATH` to find the ripgrep it shells out to. The SDK gets
 * that from `CodexExec`; a raw `spawn` has to do it itself, and only a vendored-layout binary
 * (reached through the override or through `PATH`) produces any — a system install's tools already
 * sit in the directory it was found in.
 */
export function codexAppServerEnv(
  pathDirs: string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  /**
   * Per-session overrides from the binding (`SpawnOptions.env`) — a model endpoint, an API key, a
   * proxy. Applied **last**, so a conversation's endpoint beats the daemon's own, and they force an
   * environment to be built even when there are no sidecars to carry: that is the whole point of
   * per-conversation endpoint switching (§11), which had no channel here before.
   */
  overrides?: Record<string, string>,
): Record<string, string> | undefined {
  const hasOverrides = overrides !== undefined && Object.keys(overrides).length > 0;
  if (pathDirs.length === 0 && !hasOverrides) return undefined;
  // envWithPathDirs already compacts `undefined` values away, and is a no-op on PATH when
  // pathDirs is empty — so it is the right base for both cases.
  return { ...envWithPathDirs(env, pathDirs, platform), ...(overrides ?? {}) };
}

/**
 * A child-process `error` turned into something the operator can act on.
 *
 * `spawn` reports a missing program asynchronously, long after {@link resolveCodexAppServerCommand}
 * returned, so this is where the prepared {@link CodexAppServerCommand.lookupFailure} is finally
 * raised. Anything else — a resolved file that will not start — is reported with the path that
 * failed, because "ENOENT" alone names neither the problem nor the fix.
 */
export function codexSpawnError(error: unknown, resolved: CodexAppServerCommand): Error {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (resolved.lookupFailure !== null && (code === "ENOENT" || code === "EINVAL")) {
    return new Error(resolved.lookupFailure);
  }
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(
    `Could not start the Codex CLI at ${resolved.command}: ${detail}. Check the installation, or `
    + `set ${CODEX_PATH_ENV} to the executable to use.`,
  );
}
