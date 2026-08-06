import { spawn } from "node:child_process";
import type { EngineCommand } from "./engine.js";

/**
 * Detached spawn (bundled-daemon design §7.4, D5). The daemon **must** outlive the process that
 * started it, so:
 *
 * - `detached: true` — Windows `DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP`, Unix `setsid()`. On
 *   Unix that is specifically what stops the terminal's `SIGHUP`/`SIGINT` reaching the daemon.
 * - `stdio: "ignore"` — mandatory. Inheriting the parent's stdio makes the daemon's writes fail once
 *   the parent's console is gone, and on Windows ties it to a console that may be closed. This is
 *   the whole reason the daemon writes its own log file (§8).
 * - `windowsHide: true` and **not** `CREATE_NEW_CONSOLE`: detached + hidden gives a windowless,
 *   console-free child with no flash.
 *
 * There is deliberately **no parent-liveness watchdog** — no stdin-EOF trick, nothing. Under D3 the
 * daemon outliving its parent is the requirement, so any such mechanism would be a bug.
 *
 * Consequence, and the reason {@link DetachedEngine} looks like this: because stdio cannot be piped
 * back, startup success is confirmed by *probing*, and failure is diagnosed from
 * `daemon.error.json` plus the log tail. The two promises below are the only signals the parent
 * gets, and both are about the spawn itself rather than about the daemon's health.
 */
export interface DetachedEngine {
  pid: number | undefined;
  /** The OS refusing the spawn (`ENOENT`, `EACCES`); `null` once the child is running. */
  spawnError: Promise<Error | null>;
  /** Resolves if the child dies. A detached child has no other channel back (§7.4). */
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null } | null>;
  /** True once {@link exited} has resolved. */
  hasExited(): boolean;
  /** Drop the listeners so the starter can exit without keeping anything alive. */
  release(): void;
}

export interface SpawnDetachedOptions {
  /** The daemon's working directory. The state dir, so a relative path never means the caller's cwd. */
  cwd: string;
  /** Base environment the command's overrides are merged over. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
}

export function spawnDetachedEngine(command: EngineCommand, options: SpawnDetachedOptions): DetachedEngine {
  const child = spawn(command.exe, command.args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    cwd: options.cwd,
    env: { ...(options.env ?? process.env), ...command.env },
  });

  let settleError: (err: Error | null) => void = () => {};
  const spawnError = new Promise<Error | null>((resolve) => {
    settleError = resolve;
  });
  let settleExit: (result: { code: number | null; signal: NodeJS.Signals | null } | null) => void = () => {};
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null } | null>((resolve) => {
    settleExit = resolve;
  });
  let done = false;

  const onError = (err: Error): void => {
    settleError(err);
    done = true;
    settleExit(null);
  };
  const onSpawn = (): void => settleError(null);
  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    done = true;
    settleExit({ code, signal });
  };

  // An unhandled `error` event on a ChildProcess throws, and a detached child is exactly the case
  // where nobody is left to catch it.
  child.once("error", onError);
  child.once("spawn", onSpawn);
  child.once("exit", onExit);
  // The child must not keep the parent's event loop alive: the parent exits as soon as the probe
  // says the daemon is up.
  child.unref();

  return {
    pid: child.pid,
    spawnError,
    exited,
    hasExited: () => done,
    release() {
      child.off("error", onError);
      child.off("spawn", onSpawn);
      child.off("exit", onExit);
      // Anything still awaiting these promises gets a definite answer rather than a hang.
      settleError(null);
      settleExit(null);
    },
  };
}
