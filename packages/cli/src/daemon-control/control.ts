import { execFile } from "node:child_process";
import { createReadStream, readFileSync, statSync, watch } from "node:fs";
import { promisify } from "node:util";
import type { DaemonInfoResultMsg } from "@cadre/protocol";
import { TransportClient } from "@cadre/transport";
import { resolveEngineCommand, type ResolveEngineOptions } from "./engine.js";
import { clearDaemonErrorFile, readDaemonErrorFile } from "./error-file.js";
import {
  DaemonControlError,
  DaemonStartError,
  hintFor,
  type DaemonErrorDetails,
  type DaemonErrorKind,
  type PortConflict,
} from "./errors.js";
import { readLockRecord, type LockRecord } from "./lock.js";
import { ensureStateDir, logPath, stateDir as defaultStateDir } from "./paths.js";
import {
  DEFAULT_DAEMON_PORT,
  parseDaemonUrl,
  probeDaemon,
  tcpAccepting,
  type ProbeResult,
} from "./probe.js";
import { spawnDetachedEngine } from "./spawn.js";

/**
 * The five verbs (bundled-daemon design §7.9), and the lifecycle rules behind them (§7.4, §7.5).
 *
 * Two invariants live here rather than in any caller, because a caller is exactly what cannot be
 * trusted with them:
 *
 * 1. **Adopt, never kill what you did not start.** {@link stopDaemon} refuses — *without sending
 *    `daemon.shutdown`* — for any daemon {@link canStopDaemon} rejects. The CLI opts out explicitly
 *    (`unrestricted`), because that is a user standing in a terminal issuing an order (§7.5).
 * 2. **Never start over the top of a port we do not understand.** A listener that fails the
 *    `daemon.info` handshake is a conflict to report, never a port to rebind (§7.7).
 *
 * There is **no restart supervision** (§7.8, D6). Nothing here watches a daemon; a daemon that dies
 * stays dead until someone starts one. That is a stated cost of D6 + D9, not an oversight.
 */
export const DEFAULT_START_WAIT_MS = 15_000;
export const DEFAULT_STOP_TIMEOUT_MS = 10_000;
export const DEFAULT_LOG_LINES = 200;
const POLL_INTERVAL_MS = 250;
const SHUTDOWN_ACK_TIMEOUT_MS = 2_000;
/** How long a `SIGTERM` is given before `SIGKILL` on Unix (§7.5). */
const SIGKILL_GRACE_MS = 3_000;

export type StartedBy = DaemonInfoResultMsg["startedBy"];

/** Whose boot this is, as far as the stop gate is concerned. */
export interface DaemonOrigin {
  startedBy: StartedBy;
  nonce: string;
}

export interface StopGate {
  /**
   * The nonces of daemons *this session* started. A nonce is minted per boot, so matching one is
   * proof of authorship that a pid cannot give (§7.3, §7.6).
   */
  observedNonces?: readonly string[];
  /** `cadre daemon stop` — a user in a terminal, deliberately unrestricted (§7.5). */
  unrestricted?: boolean;
}

/**
 * Nonces this process has seen a daemon start with. A short-lived CLI invocation collects at most
 * one; a long-lived host (the app) accumulates them, which is what makes Stop legal for its own
 * daemon across a probe/poll cycle.
 */
const startedHere = new Set<string>();

/** §7.5, and D3's teeth: an adopted daemon is never stoppable, whoever asks. */
export function canStopDaemon(origin: DaemonOrigin, gate: StopGate = {}): boolean {
  if (gate.unrestricted === true) return true;
  // `login` would also fail the nonce check below, but for the wrong reason. It is refused because
  // an OS supervisor puts it straight back, so offering Stop promises something that will not hold;
  // `cadre daemon disable` is the action that does.
  if (origin.startedBy === "foreground" || origin.startedBy === "login") return false;
  const observed = gate.observedNonces ?? [...startedHere];
  return observed.includes(origin.nonce);
}

function notStoppable(origin: DaemonOrigin, pid: number): DaemonControlError {
  const message = origin.startedBy === "foreground"
    ? `this daemon was started from a terminal (\`cadre up\`, pid ${pid}) — stop it there`
    : origin.startedBy === "login"
      ? `this daemon (pid ${pid}) starts at login and is supervised — run \`cadre daemon disable\` to stop it coming back`
      : `this daemon (pid ${pid}) was started by another session — stop it there`;
  return new DaemonControlError(
    "not-stoppable",
    message,
    "Only the session that started a daemon may stop it. `cadre daemon stop` in a terminal is unrestricted.",
  );
}

export interface DaemonTarget {
  stateDir?: string;
  /** D1: one daemon, one URL. `port` is a shorthand for a loopback URL. */
  url?: string;
  port?: number;
}

export interface ResolvedTarget {
  stateDir: string;
  url: string;
  port: number;
}

export function resolveTarget(target: DaemonTarget = {}): ResolvedTarget {
  const stateDir = target.stateDir ?? defaultStateDir();
  if (target.url !== undefined) {
    const { port } = parseDaemonUrl(target.url);
    return { stateDir, url: target.url, port };
  }
  const port = target.port ?? DEFAULT_DAEMON_PORT;
  return { stateDir, url: `ws://127.0.0.1:${port}`, port };
}

export type DaemonStatus =
  | {
      state: "running";
      url: string;
      info: DaemonInfoResultMsg;
      /** Whether **this** caller may stop it (§7.5). Computed here so no caller has to. */
      canStop: boolean;
      /** From `daemon.lock`, when this machine holds it — the credential for stop/session commands. */
      token?: string;
      nonceMatchesLock: boolean;
      /** `compatible: false` means a versioned client connection to this daemon is refused. */
      skew?: { expected: string; actual: string; compatible: boolean };
    }
  | { state: "starting"; url: string; pid?: number }
  | { state: "stopped"; url: string; canStart: boolean }
  | {
      state: "failed";
      url: string;
      kind: DaemonErrorKind;
      reason: string;
      hint: string;
      conflict?: PortConflict;
      logTail?: string[];
    };

export interface StatusOptions extends DaemonTarget {
  gate?: StopGate;
  tcpTimeoutMs?: number;
  infoTimeoutMs?: number;
  /** Shell out for the offending pid/process name on a port conflict (§7.7). Default `true`. */
  resolveConflict?: boolean;
}

/** The §7.2 probe, plus the two things only the local machine can add: the token and `canStop`. */
export async function daemonStatus(options: StatusOptions = {}): Promise<DaemonStatus> {
  const target = resolveTarget(options);
  const lock = readLockRecord(target.stateDir);
  const probe = await probeDaemon({
    url: target.url,
    resolveConflict: options.resolveConflict ?? true,
    ...(lock === null ? {} : { token: lock.token, expectedNonce: lock.nonce }),
    ...(options.tcpTimeoutMs === undefined ? {} : { tcpTimeoutMs: options.tcpTimeoutMs }),
    ...(options.infoTimeoutMs === undefined ? {} : { infoTimeoutMs: options.infoTimeoutMs }),
  });
  return statusFromProbe(probe, { lock, gate: options.gate ?? {} });
}

function statusFromProbe(
  probe: ProbeResult,
  context: { lock: LockRecord | null; gate: StopGate },
): DaemonStatus {
  if (probe.state === "stopped") {
    return { state: "stopped", url: probe.url, canStart: true };
  }
  if (probe.state === "failed") {
    return {
      state: "failed",
      url: probe.url,
      kind: probe.kind,
      reason: probe.reason,
      hint: probe.hint,
      ...(probe.conflict === undefined ? {} : { conflict: probe.conflict }),
    };
  }
  return {
    state: "running",
    url: probe.url,
    info: probe.info,
    canStop: canStopDaemon({ startedBy: probe.info.startedBy, nonce: probe.info.nonce }, context.gate),
    nonceMatchesLock: probe.nonceMatchesLock,
    // Only meaningful when the lock describes *this* daemon; otherwise it is another boot's secret.
    ...(context.lock !== null && context.lock.nonce === probe.info.nonce ? { token: context.lock.token } : {}),
    ...(probe.skew === undefined ? {} : { skew: probe.skew }),
  };
}

export interface StartOptions extends DaemonTarget, Pick<ResolveEngineOptions, "validate" | "wellKnown"> {
  mirror?: boolean;
  startedBy?: StartedBy;
  /** §7.4: how long to wait for the probe to report `running` before returning `starting`. */
  waitMs?: number;
  pollIntervalMs?: number;
  infoTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface StartResult {
  status: DaemonStatus;
  /** The detached child's pid. Not authoritative — `daemon.info.pid` is (§7.2). */
  pid?: number;
}

/**
 * §7.4. A short-lived attached process detach-spawns the engine and returns as soon as the probe
 * reports `running`, or `waitMs` elapses.
 *
 * Ordering matters and is deliberate: probe → classify → resolve the runtime → clear the stale
 * report → spawn. Everything that can be known without starting a process is decided first, so
 * `node-missing`, `port-in-use` and `already-running` never leave a child behind.
 */
export async function startDaemonDetached(options: StartOptions = {}): Promise<StartResult> {
  const target = resolveTarget(options);
  ensureStateDir(target.stateDir);

  const before = await daemonStatus({
    ...target,
    ...(options.infoTimeoutMs === undefined ? {} : { infoTimeoutMs: options.infoTimeoutMs }),
  });
  if (before.state === "running") {
    throw new DaemonStartError(
      "already-running",
      `a CADRE daemon is already running (pid ${before.info.pid}, port ${before.info.port})`,
    );
  }
  if (before.state === "failed") {
    throw new DaemonStartError(before.kind, before.reason, before.hint, {
      ...(before.conflict === undefined ? {} : { conflict: before.conflict }),
    });
  }

  // Throws node-missing / node-too-old / engine-missing before anything is spawned.
  const command = resolveEngineCommand("up", {
    stateDir: target.stateDir,
    port: target.port,
    startedBy: options.startedBy ?? "cli",
    ...(options.mirror === undefined ? {} : { mirror: options.mirror }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.validate === undefined ? {} : { validate: options.validate }),
    ...(options.wellKnown === undefined ? {} : { wellKnown: options.wellKnown }),
  });

  // A report from an earlier failure must never be mistaken for this attempt's (§8.4).
  clearDaemonErrorFile(target.stateDir);

  const child = spawnDetachedEngine(command, {
    cwd: target.stateDir,
    ...(options.env === undefined ? {} : { env: options.env }),
  });
  try {
    const spawnError = await Promise.race([
      child.spawnError,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 500)),
    ]);
    if (spawnError !== null) {
      throw new DaemonStartError(
        "engine-missing",
        `could not run the engine (${command.exe}): ${spawnError.message}`,
      );
    }

    const deadline = Date.now() + (options.waitMs ?? DEFAULT_START_WAIT_MS);
    const interval = options.pollIntervalMs ?? POLL_INTERVAL_MS;
    const poll = (resolveConflict: boolean): Promise<DaemonStatus> => daemonStatus({
      ...target,
      // The default gate deliberately, so a daemon that is not ours is not silently made stoppable.
      gate: { observedNonces: [] },
      resolveConflict,
      ...(options.infoTimeoutMs === undefined ? {} : { infoTimeoutMs: options.infoTimeoutMs }),
    });
    /**
     * Whatever answered may not be *our* child: another starter can win the URL between the preflight
     * probe and the first poll. Only a daemon whose `daemon.info.pid` is the process we spawned is
     * recorded as started here, because that record is what later makes Stop legal (§7.5). Anything
     * else is an adopted daemon and keeps the gate's answer.
     */
    const settle = (status: Extract<DaemonStatus, { state: "running" }>): StartResult => {
      const ours = status.info.pid === child.pid;
      if (ours) startedHere.add(status.info.nonce);
      return {
        status: ours ? { ...status, canStop: true } : status,
        ...(child.pid === undefined ? {} : { pid: child.pid }),
      };
    };
    for (;;) {
      const status = await poll(false);
      if (status.state === "running") return settle(status);
      if (child.hasExited()) throw await diagnoseDeadChild(target.stateDir, await child.exited);
      if (Date.now() >= deadline) {
        // One last look, with the offender resolved. A port that accepts but does not speak CADRE is
        // a real failure (§7.7), not "still starting" — reporting `starting` there would hide it.
        const final = await poll(true);
        if (final.state === "running") return settle(final);
        if (child.hasExited()) throw await diagnoseDeadChild(target.stateDir, await child.exited);
        if (final.state === "failed") {
          throw new DaemonStartError(final.kind, final.reason, final.hint, {
            ...(final.conflict === undefined ? {} : { conflict: final.conflict }),
          });
        }
        return {
          status: { state: "starting", url: target.url, ...(child.pid === undefined ? {} : { pid: child.pid }) },
          ...(child.pid === undefined ? {} : { pid: child.pid }),
        };
      }
      await sleep(interval);
    }
  } finally {
    child.release();
  }
}

/**
 * §7.4, last bullet: a detached child that dies has no channel back, so the diagnosis is
 * `daemon.error.json` plus the log tail — nothing else exists.
 */
async function diagnoseDeadChild(
  stateDir: string,
  exit: { code: number | null; signal: NodeJS.Signals | null } | null,
): Promise<DaemonStartError> {
  const report = readDaemonErrorFile(stateDir);
  if (report !== null) {
    return new DaemonStartError(report.kind, report.message, report.hint, { logTail: report.logTail });
  }
  const { lines } = readDaemonLogs({ stateDir, lines: 20 });
  const how = exit === null
    ? "exited"
    : exit.signal !== null
      ? `exited (signal ${exit.signal})`
      : `exited (code ${exit.code ?? "unknown"})`;
  return new DaemonStartError(
    "crash-on-start",
    `the engine started and then ${how}`,
    hintFor("crash-on-start"),
    { logTail: lines },
  );
}

export interface StopOptions extends DaemonTarget {
  /** §7.5: after this, the graceful path gives up and the force fallback runs. */
  timeoutMs?: number;
  /** Skip the graceful path entirely. */
  force?: boolean;
  gate?: StopGate;
  infoTimeoutMs?: number;
}

export interface StopResult {
  stopped: boolean;
  method: "shutdown" | "force" | "none";
  reason?: "not-running";
  pid?: number;
}

/**
 * §7.5. `daemon.shutdown` rather than a signal, because it works identically on Windows and Unix,
 * reuses the transport we already have, and runs the real shutdown path rather than a truncated one.
 *
 * The gate is checked **before** anything is sent, and again for the socket-unreachable fallback
 * (which reads the origin from `daemon.lock`, since there is no `daemon.info` to read it from).
 */
export async function stopDaemon(options: StopOptions = {}): Promise<StopResult> {
  const target = resolveTarget(options);
  const gate = options.gate ?? {};
  const timeoutMs = options.timeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  const lock = readLockRecord(target.stateDir);
  // Conflict resolution costs a subprocess, but only on the branch that is already an error — and
  // "port 7914 is in use by pid 135164 (node)" is the whole value of that branch (§7.7).
  const status = await daemonStatus({
    ...target,
    gate,
    ...(options.infoTimeoutMs === undefined ? {} : { infoTimeoutMs: options.infoTimeoutMs }),
  });

  if (status.state === "failed") {
    // Something that is not a CADRE daemon holds the port. Killing it is not ours to do (§7.7).
    throw new DaemonStartError(status.kind, status.reason, status.hint, {
      ...(status.conflict === undefined ? {} : { conflict: status.conflict }),
    });
  }

  if (status.state === "running") {
    const origin: DaemonOrigin = { startedBy: status.info.startedBy, nonce: status.info.nonce };
    if (!canStopDaemon(origin, gate)) throw notStoppable(origin, status.info.pid);
    const { host, port } = parseDaemonUrl(target.url);
    if (options.force !== true) {
      await requestShutdown(target.url, status.token);
      if (await waitForPortFree(host, port, timeoutMs)) {
        return { stopped: true, method: "shutdown", pid: status.info.pid };
      }
    }
    await forceKill(status.info.pid);
    return { stopped: true, method: "force", pid: status.info.pid };
  }

  // Not answering. The fallback exists for exactly one case: the socket is unreachable but the pid
  // recorded in the lock is alive (§7.5).
  if (lock !== null && pidAlive(lock.pid)) {
    const origin: DaemonOrigin = { startedBy: lock.startedBy, nonce: lock.nonce };
    if (!canStopDaemon(origin, gate)) throw notStoppable(origin, lock.pid);
    await forceKill(lock.pid);
    return { stopped: true, method: "force", pid: lock.pid };
  }

  return { stopped: false, method: "none", reason: "not-running" };
}

/** Best-effort: the ack is a courtesy, and the port going quiet is the actual proof. */
async function requestShutdown(url: string, token?: string): Promise<boolean> {
  const client = new TransportClient(url);
  let timer: NodeJS.Timeout | undefined;
  try {
    const acked = new Promise<boolean>((resolve) => {
      client.onEvent((event) => {
        if (event.type === "daemon.shutdown.ack") resolve(event.accepted);
      });
      timer = setTimeout(() => resolve(false), SHUTDOWN_ACK_TIMEOUT_MS);
    });
    await client.connect();
    client.send({
      type: "client.hello",
      userId: "cadre-control",
      name: "cadre-control",
      ...(token === undefined ? {} : { token }),
    });
    client.send({ type: "daemon.shutdown" });
    return await acked;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
    await client.close().catch(() => {});
  }
}

async function waitForPortFree(host: string, port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!(await tcpAccepting(host, port, 300))) return true;
    if (Date.now() >= deadline) return false;
    await sleep(150);
  }
}

const run = promisify(execFile);

/**
 * §7.5's fallback. Windows has no `SIGTERM` to send a detached process without
 * `GenerateConsoleCtrlEvent` gymnastics against a console the daemon does not have, so it is
 * `taskkill /T /F`; Unix gets `SIGTERM` and then `SIGKILL`.
 */
async function forceKill(pid: number): Promise<void> {
  if (process.platform === "win32") {
    await run("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: 10_000, windowsHide: true })
      .catch(() => undefined);
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + SIGKILL_GRACE_MS;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return;
    await sleep(100);
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Exited between the check and the signal.
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface RestartOptions extends StartOptions {
  timeoutMs?: number;
  gate?: StopGate;
}

/** §7.5: stop → wait for the port to stop accepting → start. Mainly for the version-skew case. */
export async function restartDaemon(options: RestartOptions = {}): Promise<StartResult> {
  const target = resolveTarget(options);
  const { host, port } = parseDaemonUrl(target.url);
  await stopDaemon({
    ...target,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.gate === undefined ? {} : { gate: options.gate }),
    ...(options.infoTimeoutMs === undefined ? {} : { infoTimeoutMs: options.infoTimeoutMs }),
  });
  await waitForPortFree(host, port, options.timeoutMs ?? DEFAULT_STOP_TIMEOUT_MS);
  return startDaemonDetached(options);
}

export interface LogsOptions extends DaemonTarget {
  lines?: number;
}

export interface LogsResult {
  file: string;
  lines: string[];
}

/** §8.3. An absent log is empty, not an error: a daemon that never started has nothing to say. */
export function readDaemonLogs(options: LogsOptions = {}): LogsResult {
  const target = resolveTarget(options);
  const file = logPath(target.stateDir);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return { file, lines: [] };
  }
  const all = text.split(/\r?\n/).filter((line) => line.length > 0);
  if (options.lines === undefined) return { file, lines: all };
  // `--lines 0` means "no backlog" — useful with `--follow`. `slice(-0)` would return everything.
  return { file, lines: options.lines <= 0 ? [] : all.slice(-options.lines) };
}

/**
 * `--follow`. Watches for appends and emits whole lines only, which the §8.2 line format makes safe.
 * A file that shrinks has been rotated (§8.1), so the offset resets.
 */
export function followDaemonLogs(
  options: LogsOptions,
  onLine: (line: string) => void,
): () => void {
  const target = resolveTarget(options);
  const file = logPath(target.stateDir);
  let offset = sizeOf(file);
  let pending = "";
  let reading = false;
  let stopped = false;

  const drain = (): void => {
    if (reading || stopped) return;
    const size = sizeOf(file);
    if (size < offset) {
      offset = 0;
      pending = "";
    }
    if (size === offset) return;
    reading = true;
    const stream = createReadStream(file, { start: offset, end: size - 1, encoding: "utf8" });
    stream.on("data", (chunk: string | Buffer) => {
      pending += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const parts = pending.split(/\r?\n/);
      pending = parts.pop() ?? "";
      for (const line of parts) if (line.length > 0) onLine(line);
    });
    const finish = (): void => {
      offset = size;
      reading = false;
    };
    stream.on("end", finish);
    stream.on("error", finish);
  };

  // Polling as well as watching: `fs.watch` misses appends on some network and container
  // filesystems, and a tail that silently stops is worse than one that costs a stat every 500 ms.
  const timer = setInterval(drain, 500);
  let watcher: ReturnType<typeof watch> | undefined;
  try {
    watcher = watch(file, () => drain());
  } catch {
    // The log does not exist yet; the poll will pick it up when it appears.
  }
  return () => {
    stopped = true;
    clearInterval(timer);
    watcher?.close();
  };
}

function sizeOf(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type { DaemonErrorDetails };
