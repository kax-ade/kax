import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { PtyChannel } from "../types.js";
import { loadNodePty } from "./node-pty.js";

/**
 * A plain shell in a PTY — the process half of the shell terminal feature
 * (`docs/superpowers/specs/2026-08-12-plain-shell-terminal-design.md` §4, §5).
 *
 * Separate from {@link spawnPty} because three of its decisions are the opposite of an agent
 * binding's, and each of them is a security decision rather than a convenience:
 *
 * - the **environment is built, not inherited** (§4);
 * - the process **group** is killed, with escalation, so a detached descendant cannot outlive the
 *   terminal (§5);
 * - the terminal **resizes**, so the child is told about it.
 */

/**
 * Environment variables a shell is given, by exact name.
 *
 * **An allowlist, not a denylist, and that is the whole point of §4.** `cadred` holds relay secret
 * keys, archive bearer tokens, the loopback capability token and whatever API credentials the user
 * exported before starting it. A denylist is a list of the secrets somebody thought of; the next
 * integration adds one nobody updates it for, and it lands in a shell that prints its own
 * environment on request. An allowlist fails the other way: a missing variable is a shell that
 * cannot find something, which is visible and fixable, rather than a credential that leaked, which
 * is neither.
 *
 * What is here is what a shell needs to *be a shell*: where to find programs, who it is, where its
 * home and scratch space are, and how to render text. Notably absent:
 *
 * - `NODE_OPTIONS`, `NODE_PATH` — a shell that launched `node` would run whatever they name, which
 *   is arbitrary code execution handed to anything the shell starts.
 * - every `CADRE_*` — the daemon's own configuration, including the state directory whose
 *   `daemon.lock` carries the loopback token. A shell that reads it can open a connection claiming
 *   to be the UI, which defeats every check in §4.
 * - `*_API_KEY`, `*_TOKEN`, `SSH_AUTH_SOCK`, `AWS_*`, and everything else not named below, by
 *   construction rather than by enumeration.
 *
 * A shell can of course *read* files this user owns, credentials included — §4 is explicit that
 * against a same-user adversary a shell adds no capability. What this prevents is the accident:
 * material that was only ever in `cadred`'s memory being handed to a child that prints it.
 */
export const SHELL_ENV_ALLOWLIST: readonly string[] = [
  // POSIX. `TMPDIR` is not optional on macOS: it names a per-user directory that is *not*
  // `/tmp`, and a shell without it hands every tool that scratches to disk a location the user
  // does not own. `TERMINFO` / `TERMINFO_DIRS` matter where the terminfo database is not in a
  // system default — NixOS and Homebrew both do this — and without them `xterm-256color` is
  // unresolvable and every curses program refuses to start.
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "DISPLAY",
  "TMPDIR", "TERMINFO", "TERMINFO_DIRS",
  // Windows. `SystemRoot` is not optional: `CreateProcess` fails with error 87 without it, so a
  // "clean" environment on win32 is a guaranteed spawn failure rather than a neutral default.
  "SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "TEMP", "TMP",
  "USERPROFILE", "USERNAME", "USERDOMAIN", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432",
  "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS",
];

/**
 * The child's complete environment.
 *
 * Case-insensitive matching **on win32 only**, and the asymmetry is the point. There, `Path` and
 * `PATH` are the same variable — a process started from `cmd` has one spelling, one started from
 * PowerShell has the other — so a case-sensitive allowlist would drop it from one of them and
 * produce a shell with no `PATH`, which looks like a broken installation rather than a policy
 * decision. On POSIX they are *different variables*: `Path` is not `PATH`, and folding case there
 * would widen the allowlist to names nobody put on it and then rewrite them under a name they never
 * had. An allowlist that admits entries it does not name is not an allowlist.
 *
 * `TERM` is *set* rather than forwarded. It describes the emulator at the far end of this byte
 * stream, which is CADRE's xterm.js, not whatever terminal happened to start the daemon.
 */
export function shellChildEnv(
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  term = "xterm-256color",
): Record<string, string> {
  const fold = platform === "win32";
  const allowed = new Map(SHELL_ENV_ALLOWLIST.map((name) => [fold ? name.toLowerCase() : name, name]));
  const out: Record<string, string> = {};
  const written = new Set<string>();
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const key = fold ? name.toLowerCase() : name;
    const canonical = allowed.get(key);
    if (canonical === undefined) continue;
    // One entry per *variable*, not per spelling. A source carrying both `Path` and `PATH` used to
    // forward both, and a child's block with the same variable twice is resolved by whichever entry
    // `CreateProcess` reaches first — so the shell could start with a `PATH` its parent never had,
    // silently. First spelling wins, so the result does not depend on key order.
    if (written.has(key)) continue;
    written.add(key);
    // Keep the spelling the OS gave us on win32, where the two are one variable.
    out[fold ? name : canonical] = value;
  }
  out.TERM = term;
  return out;
}

/** The program a plain terminal starts, per platform. */
export function defaultShellFor(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === "win32") return env.ComSpec ?? "cmd.exe";
  return env.SHELL ?? "/bin/sh";
}

/**
 * Is this process running with administrative privileges?
 *
 * §4: elevated `cadred` is **refused** rather than handled. A shell inherits the daemon's token, so
 * an elevated daemon turns "open a terminal" into "open an administrator terminal", and the controls
 * above it are about *who* may open one — none of them are about what it can then do to the machine.
 * Declining to run at all is the only answer that does not require inventing a privilege-dropping
 * story CADRE does not have.
 *
 * The probe differs by platform and so does its failure mode, deliberately. On POSIX `uid === 0` is
 * exact. On Windows there is no such number, so this reads directories that only an elevated token
 * can enumerate.
 *
 * **The polarity is a decision, and the obvious-looking alternative is wrong.** "An inconclusive
 * probe must refuse" sounds like the safe default and is not: on Windows the *inconclusive* result
 * and the *ordinary* result are the same event — an unelevated user's read of an admin-only
 * directory fails, which is exactly what "not elevated" looks like. Refusing on failure would refuse
 * the feature for every non-administrator on the platform, i.e. for everybody it is meant for. So a
 * failure reads as "not elevated", and the residual risk is a *missed refusal* on a machine whose
 * ACLs have been loosened — a machine where the shell was going to be elevated anyway and where
 * every other guard is equally unavailable.
 *
 * Two locations rather than one, so a single re-ACLed directory does not silence the probe. Both are
 * administrators-only in a default install: `System32\config` holds the registry hives, and
 * `System32\LogFiles\WMI` is writable only by SYSTEM and Administrators.
 */
const WIN32_ADMIN_ONLY = [["System32", "config"], ["System32", "LogFiles", "WMI"]];

export function isElevated(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  listDir: (path: string) => unknown = readdirSync,
): boolean {
  if (platform !== "win32") {
    const getuid = (process as NodeJS.Process & { getuid?: () => number }).getuid;
    return typeof getuid === "function" && getuid.call(process) === 0;
  }
  // `C:\Windows` rather than nothing when the variable is absent: an environment without
  // `SystemRoot` is unusual, and answering "not elevated" without even looking would be the one
  // case where the probe declines to run rather than running and failing.
  const root = env.SystemRoot ?? env.windir ?? "C:\\Windows";
  for (const parts of WIN32_ADMIN_ONLY) {
    try {
      listDir(join(root, ...parts));
      return true;
    } catch {
      // Not readable, which is what an ordinary user sees. Try the next.
    }
  }
  return false;
}

export interface SpawnShellOptions {
  cwd: string;
  cols: number;
  rows: number;
  /** Overrides the platform default. Resolved by the caller; never taken from a client. */
  shell?: string;
  env?: Record<string, string>;
  platform?: NodeJS.Platform;
}

export interface ShellHandle {
  readonly channel: PtyChannel;
  readonly pid: number;
  /** The program that was launched, for a panel title. */
  readonly shell: string;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): void;
  /**
   * Kill the shell **and everything under it**, escalating if it does not go.
   *
   * Idempotent: closing a terminal that has already exited is the ordinary path, not a failure.
   *
   * `force` skips the polite signal and the grace period, and exists for exactly one caller: the
   * daemon shutting down. The escalation below is a **timer**, and a process that is about to exit
   * cannot promise to still be running when it fires — so a graceful close issued from `stopAll`
   * degrades to "SIGTERM, and then nothing", which is precisely the TERM-resistant descendant §5
   * says must not survive. There is also nothing to be polite about: the daemon is going away, so
   * waiting two seconds for a shell to run its exit traps buys the user nothing they will see.
   */
  close(options?: { force?: boolean }): void;
}

/**
 * How long the process group has to exit on the polite signal before it is killed outright.
 *
 * 2 s: long enough for a shell to run its exit traps and for a foreground program to save and quit,
 * short enough that closing a panel feels like closing a panel. The escalation is not optional —
 * without it "close" is a request the child may decline, and §5's contract is that a shell's
 * descendants do not outlive it.
 */
export const SHELL_KILL_GRACE_MS = 2_000;

interface NodePtyLike {
  spawn(file: string, args: string[], options: Record<string, unknown>): {
    readonly pid: number;
    readonly cols: number;
    readonly rows: number;
    onData(listener: (chunk: Buffer | string) => void): { dispose(): void };
    onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void };
    write(data: string | Buffer): void;
    resize(cols: number, rows: number): void;
    kill(signal?: string): void;
    pause?(): void;
    resume?(): void;
  };
}

export interface SpawnShellDeps {
  loadPty?: () => NodePtyLike;
  /** Seam for the escalation timer, matching the daemon's `scheduleTimeout`. Returns a canceller. */
  scheduleTimeout?: (cb: () => void, ms: number) => () => void;
  /** Seam for the group kill, so the escalation can be tested without a real process tree. */
  killGroup?: (pid: number, signal: NodeJS.Signals, force: boolean) => void;
  graceMs?: number;
}

/** Same coercion, and the same reason, as `spawnPty`: win32 hands back a string whatever we ask for. */
function toBytes(chunk: Buffer | string): Uint8Array {
  if (typeof chunk === "string") return new Uint8Array(Buffer.from(chunk, "utf8"));
  return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

/**
 * Kill a whole process tree.
 *
 * **`process.kill(pid)` is not enough on POSIX, and that is the defect this exists to avoid.**
 * `unixTerminal.kill` calls `process.kill(this.pid, …)`, which signals the shell and nothing under
 * it — so a `sleep` or a dev server started from the terminal keeps running with its parent gone,
 * which is precisely the "detached descendant survives `shell.close`" §5 forbids.
 *
 * On **win32** node-pty already does reap the tree: `windowsPtyAgent.kill` walks
 * `getConsoleProcessList` and kills every process attached to the pseudoconsole. Measured, by
 * mutating this call away and watching `daemon/src/shell/shell.live.test.ts` stay green there. It is
 * still issued on both platforms rather than made conditional: the escalation below is the only
 * bound on how long a close can take, and a platform-conditional kill path is one where the branch
 * nobody runs is the branch that rots.
 *
 * On POSIX the pty child is a session leader, so the negative pid names its group and one signal
 * reaches every descendant that has not deliberately left it. On Windows there are no process groups
 * in that sense, so `taskkill /T` walks the parent chain instead; `/F` is the escalation.
 */
export function killProcessTree(pid: number, signal: NodeJS.Signals, force: boolean): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    // `spawnSync` rather than an async spawn: this runs from `close()` and from daemon shutdown,
    // where returning before the kill has been *issued* would let the process outlive the daemon.
    spawnSync("taskkill", force ? ["/pid", String(pid), "/T", "/F"] : ["/pid", String(pid), "/T"], {
      stdio: "ignore",
      windowsHide: true,
    });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // ESRCH: the group is already gone, which is the outcome asked for. A group that never existed
    // (a fake channel in a test) is the same non-event.
    try {
      process.kill(pid, signal);
    } catch {
      // gone
    }
  }
}

export function spawnShell(options: SpawnShellOptions, deps: SpawnShellDeps = {}): ShellHandle {
  const platform = options.platform ?? process.platform;
  const shell = options.shell ?? defaultShellFor(platform);
  const pty = (deps.loadPty ?? loadNodePty)() as NodePtyLike;
  const child = pty.spawn(shell, [], {
    name: "xterm-256color",
    cols: options.cols,
    rows: options.rows,
    cwd: options.cwd,
    env: options.env ?? shellChildEnv(),
    encoding: null,
  });
  let exited = false;
  let cancelEscalation: (() => void) | undefined;
  const schedule = deps.scheduleTimeout ?? ((cb, ms) => {
    const timer = setTimeout(cb, ms);
    // Unref'd: a pending escalation must not be the reason the daemon's event loop stays alive.
    timer.unref?.();
    return () => clearTimeout(timer);
  });
  const kill = deps.killGroup ?? killProcessTree;
  const channel: PtyChannel = {
    // Getters, not the values captured at spawn: these follow `resize`, and a consumer that cached
    // them would send every later snapshot at the size the terminal used to be.
    get cols() { return child.cols; },
    get rows() { return child.rows; },
    pid: child.pid,
    onData(listener) {
      const subscription = child.onData((chunk) => listener(toBytes(chunk)));
      return () => subscription.dispose();
    },
    write(data) {
      child.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    },
    resize(cols, rows) {
      if (exited) return;
      try {
        child.resize(cols, rows);
      } catch {
        // A resize of a PTY whose child has just gone throws on some platforms. The terminal is
        // ending either way, and a failed resize is not a reason to take the caller down with it.
      }
    },
    ...(typeof child.pause === "function" ? { pause: () => child.pause?.() } : {}),
    ...(typeof child.resume === "function" ? { resume: () => child.resume?.() } : {}),
  };
  child.onExit(() => {
    exited = true;
    cancelEscalation?.();
    cancelEscalation = undefined;
  });
  return {
    channel,
    pid: child.pid,
    shell,
    onExit(listener) {
      child.onExit((event) => listener(event));
    },
    close(options = {}) {
      if (exited) return;
      // Two channels, deliberately. node-pty's `kill` releases the master and the console handles,
      // which is what stops the daemon holding descriptors for a terminal nobody is watching; the
      // tree kill is what reaches the children node-pty does not signal.
      kill(child.pid, options.force === true ? "SIGKILL" : "SIGTERM", options.force === true);
      // The console-list helper's `AttachConsole failed` is filtered from `loadNodePty` rather than
      // around this call: on win32 node-pty defers the kill — and the fork inside it — until the
      // pseudoconsole's first data event, which a terminal closed this early has never had. See
      // `conpty-noise.ts`.
      try {
        child.kill();
      } catch {
        // already gone
      }
      cancelEscalation?.();
      // A forced close has already done what the escalation would do, synchronously. Scheduling one
      // anyway would leave a timer behind on the way out of the process, which is the case this
      // branch exists to avoid.
      if (options.force === true) return;
      cancelEscalation = schedule(() => {
        cancelEscalation = undefined;
        if (exited) return;
        kill(child.pid, "SIGKILL", true);
      }, deps.graceMs ?? SHELL_KILL_GRACE_MS);
    },
  };
}
