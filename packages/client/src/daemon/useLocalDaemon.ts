/**
 * The app's one daemon poller (bundled-daemon design 7.2, 7.5, 7.8).
 *
 * Probes on open, then every {@link DAEMON_POLL_INTERVAL_MS}. That poll is the whole of the
 * liveness machinery: a daemon that dies while the app is open becomes `stopped` on the next tick.
 *
 * # {@link UseLocalDaemonOptions.autoRestart}: bounded, and never silent (#1368)
 *
 * 7.8 refused an automatic restart because a crash loop that reappears silently is worse than one
 * the user can see. Leaving the engine down did not make anything visible, though: the reporter saw
 * every image and history page fail one by one and had to find the Start button. So a daemon that
 * was running and is then found `stopped` - by a death, not by a Stop this hook performed - is
 * started again, **and says so** ({@link LocalDaemonControls.autoRestart}), at most
 * {@link AUTO_RESTART_LIMIT} times in {@link AUTO_RESTART_WINDOW_MS}. Past that it is left down and
 * the reader is told it keeps stopping, which is 7.8's crash loop made visible rather than resurrected.
 * A daemon that is *unresponsive* is never restarted automatically: ending it interrupts the
 * conversations it is running, and that is the user's call.
 *
 * Three invariants this file exists to hold:
 *
 * 1. **The poll never overlaps an action or another probe.** A start spawns a process and then
 *    polls until it answers; a probe landing in the middle of that would report `stopped` for a
 *    daemon that is seconds from listening. One `busy` ref and one `probing` ref gate the tick.
 * 2. **Nothing is written after unmount.** Every await is followed by an `alive` check, and the
 *    interval is cleared by the effect's own cleanup.
 * 3. **Nothing stops the daemon on quit** (D3). There is deliberately no unload handler and no
 *    teardown call to `stop()`: the daemon must outlive the app, and a daemon this app started
 *    keeps running after the window closes.
 *
 * Reconnection is *not* invented here. A start that reports `running` calls back into the caller's
 * existing connect path (`controller.connect()`, which claims a generation of its own), and a poll
 * that merely notices a daemon never dials - that stays the user's Retry.
 *
 * # {@link UseLocalDaemonOptions.autoStart} is a boot action, not a supervisor
 *
 * The open-box design (2026-09-06 D1) has the app start a daemon rather than describe a terminal
 * command. That does **not** reopen 7.8: the start fires at most once per hook instance, only from
 * the state {@link canOfferStart} accepts, and a failure is left exactly where a failed manual start
 * leaves it. Nothing retries. A daemon that dies an hour later is still reported and still not
 * resurrected, which is the whole of what invariant 3's neighbour was protecting - a crash loop
 * reappearing silently is worse than one the user can see.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  DaemonStatus,
  LocalDaemon,
  MachineAddInput,
  MachineAdded,
  MirrorSetting,
} from "../platform/localDaemon.js";
import {
  DAEMON_POLL_INTERVAL_MS,
  canOfferStart,
  daemonPortFromUrl,
  daemonStatusFromError,
} from "./status.js";

export type DaemonBusy = "start" | "stop" | "restart" | "enrol" | null;

export interface DaemonPaths {
  /** The `cadre` binary the host runs. `null` means it found none, and every call will fail. */
  nativeCli: string | null;
  stateDir: string;
  isDev: boolean;
}

export interface LocalDaemonControls {
  /** False on a platform with no local process to manage (the web build), where nothing renders. */
  available: boolean;
  /** `null` until the first probe settles, so the UI can say "checking" rather than "stopped". */
  status: DaemonStatus | null;
  paths: DaemonPaths | null;
  busy: DaemonBusy;
  /** A refused or failed control action that is not itself a daemon state (7.5's stop gate). */
  actionError: string | null;
  /** A fuller tail pulled on request; takes precedence over the tail a failure carried (8.3). */
  logLines: string[] | null;
  /** The mirror switch as `config.json` has it. `null` until the first read settles. */
  mirror: MirrorSetting | null;
  /**
   * True when the daemon **now running** started before the setting was last changed, so the change
   * is saved and not yet in force. False whenever nothing is running: there is nothing to restart,
   * and an instruction the user cannot follow is worse than silence.
   */
  mirrorPending: boolean;
  start(): void;
  stop(): void;
  restart(): void;
  /**
   * Enrol this machine on a relay (#51), resolving with what the CLI reported.
   *
   * Unlike the other actions this **returns** its outcome, because the caller has a decision to make
   * with it: whether the running daemon already carries the new binding, and therefore whether to
   * restart.
   *
   * `null` means *nothing was attempted* — no daemon on this platform, or an action already in flight.
   * A failure **rejects**, with the CLI's own sentence as the message, and also lands in
   * {@link actionError} where every other refused action puts it. Both, rather than only the state,
   * because a caller that has to *branch* on the reason cannot read state it set in the same tick:
   * `WorkspaceDialog` pastes one secret, tries the likelier redemption first, and needs the failure in
   * hand to decide whether to try the other one and which message to keep.
   */
  addThisMachine(input: MachineAddInput): Promise<MachineAdded | null>;
  refresh(): void;
  loadLogs(): void;
  revealLog(): void;
  setMirror(enabled: boolean): void;
  /** Set when this hook restarted a daemon that had stopped by itself, or gave up doing so. */
  autoRestart: AutoRestartNotice | null;
  dismissAutoRestart(): void;
}

export const INERT_LOCAL_DAEMON: LocalDaemonControls = {
  available: false,
  status: null,
  paths: null,
  busy: null,
  actionError: null,
  logLines: null,
  mirror: null,
  mirrorPending: false,
  start: () => {},
  stop: () => {},
  restart: () => {},
  addThisMachine: async () => null,
  refresh: () => {},
  loadLogs: () => {},
  revealLog: () => {},
  setMirror: () => {},
  autoRestart: null,
  dismissAutoRestart: () => {},
};


/** How many lines "show the full log" asks for; the inline tail the engine sends is much shorter. */
const FULL_LOG_LINES = 200;

export interface UseLocalDaemonOptions {
  /** `null` on the web platform - callers must not assume a desktop host. */
  daemon: LocalDaemon | null;
  /** The URL the app dials, so the probe and the connection agree on a port. */
  url: string;
  /** Called after a start *this hook made* reports `running`. Drive the existing connect path. */
  onRunning?: () => void;
  pollIntervalMs?: number;
  /**
   * Start a daemon by ourselves when the first settled probe finds nothing listening.
   *
   * **Off by default**, which is not timidity: every unit test and every scenario renders this hook,
   * and a default-on option would have all of them spawning processes. The desktop entry opts in;
   * see the header note on why this is not the supervisor 7.8 refused.
   */
  autoStart?: boolean;
  /**
   * Start the daemon again when one that was running is found stopped and this hook did not stop it
   * (#1368). Off by default for the same reason as {@link autoStart}.
   */
  autoRestart?: boolean;
}

/** At most this many automatic restarts inside {@link AUTO_RESTART_WINDOW_MS}. */
export const AUTO_RESTART_LIMIT = 3;
export const AUTO_RESTART_WINDOW_MS = 10 * 60_000;

/** The one-time notice an automatic restart leaves, until dismissed. */
export type AutoRestartNotice = { readonly kind: "restarted"; readonly at: number } | { readonly kind: "gave-up" };

function sameDaemonStatus(a: DaemonStatus | null, b: DaemonStatus | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

export function useLocalDaemon(options: UseLocalDaemonOptions): LocalDaemonControls {
  const {
    daemon,
    url,
    onRunning,
    pollIntervalMs = DAEMON_POLL_INTERVAL_MS,
    autoStart = false,
    autoRestart = false,
  } = options;
  const port = daemonPortFromUrl(url);

  const [status, setStatus] = useState<DaemonStatus | null>(null);
  const [paths, setPaths] = useState<DaemonPaths | null>(null);
  const [busy, setBusy] = useState<DaemonBusy>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [logLines, setLogLines] = useState<string[] | null>(null);
  const [mirror, setMirrorValue] = useState<MirrorSetting | null>(null);
  const [mirrorPending, setMirrorPending] = useState(false);
  const [autoRestartNotice, setAutoRestartNotice] = useState<AutoRestartNotice | null>(null);

  const alive = useRef(true);
  const busyRef = useRef<DaemonBusy>(null);
  const probing = useRef(false);
  const actionGeneration = useRef(0);
  const statusRef = useRef<DaemonStatus | null>(null);
  const pathsRef = useRef<DaemonPaths | null>(null);
  const mirrorRef = useRef<MirrorSetting | null>(null);
  /**
   * The setting the **currently running** daemon is believed to have booted with, keyed by that
   * boot. A restart produces a new key, which re-baselines it; nothing running clears it.
   *
   * One case it cannot see, stated rather than hidden: a daemon started by somebody else with
   * `--no-mirror` on argv, where the flag beats the file. The baseline is then the file's value
   * rather than the daemon's, so a change can be reported as pending when the daemon was already
   * doing what the user asked for. That errs towards offering a restart that is not needed, which is
   * the safe direction - and the only fix would be for `daemon.info` to report the live value, which
   * is a protocol field this does not have.
   */
  const mirrorBaseline = useRef<{ boot: string; enabled: boolean } | null>(null);
  /**
   * Which mirror request is the current one. Every read and write takes a number and drops its
   * result if a later one has since been issued - so two quick clicks leave the switch showing the
   * value asked for *last* rather than the one that happened to answer last, and a read left over
   * from a previous `daemon` object cannot overwrite the new one's.
   */
  const mirrorRequest = useRef(0);
  const onRunningRef = useRef(onRunning);
  onRunningRef.current = onRunning;

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  /**
   * Re-derive {@link LocalDaemonControls.mirrorPending} from the two things it is about: which
   * daemon boot is running, and what the setting says now. Called from every path that can change
   * either, so the answer is never a stale render of an earlier one.
   */
  const syncMirrorPending = useCallback(() => {
    const status = statusRef.current;
    const setting = mirrorRef.current;
    // `nonce` identifies a boot and survives a restart on the same pid and port (see `DaemonStatus`).
    // Where an older engine omits it, pid and port are the best available substitute - both change
    // far more often than they repeat, and the cost of a collision is one missing note.
    const boot =
      status?.state === "running"
        ? (status.info?.nonce ?? `${status.info?.pid ?? "?"}:${status.info?.port ?? "?"}`)
        : null;
    if (boot === null || setting === null) {
      mirrorBaseline.current = null;
      setMirrorPending(false);
      return;
    }
    if (mirrorBaseline.current === null || mirrorBaseline.current.boot !== boot) {
      mirrorBaseline.current = { boot, enabled: setting.enabled };
    }
    setMirrorPending(mirrorBaseline.current.enabled !== setting.enabled);
  }, []);

  const applyStatus = useCallback((next: DaemonStatus) => {
    // Every status passes through here — poll, action result and error alike — so the re-assertion
    // sits here rather than at the poll, and no path can forget it.
    const previous = statusRef.current;
    const adopted = next;
    statusRef.current = adopted;
    // Skip re-rendering the app on every 10s poll when the daemon status payload is unchanged.
    if (!sameDaemonStatus(previous, adopted)) {
      setStatus(adopted);
    }
    // A fresh state invalidates a tail loaded for the previous one; `setLogLines(null)` is a
    // React no-op when `logLines` is already `null`.
    if (adopted.state !== "failed") setLogLines(null);
    // A status is also how this hook learns a daemon started, stopped or was replaced, which is the
    // other half of what "pending" means.
    syncMirrorPending();
  }, [syncMirrorPending]);

  const probe = useCallback(async (daemonRef: LocalDaemon): Promise<void> => {
    if (probing.current || busyRef.current !== null) return;
    const generation = actionGeneration.current;
    probing.current = true;
    try {
      const next = await daemonRef.status(port);
      if (alive.current && actionGeneration.current === generation) applyStatus(next);
    } catch (err) {
      if (alive.current && actionGeneration.current === generation) applyStatus(daemonStatusFromError(err, url));
    } finally {
      probing.current = false;
    }
  }, [applyStatus, port, url]);

  // The probe on open plus the 10 s poll. Cleared on unmount and whenever the target changes, so a
  // daemon URL edit never leaves an orphan interval probing the old port.
  useEffect(() => {
    if (!daemon) {
      statusRef.current = null;
      setStatus(null);
      return;
    }
    void probe(daemon);
    const timer = setInterval(() => { void probe(daemon); }, pollIntervalMs);
    return () => { clearInterval(timer); };
  }, [daemon, pollIntervalMs, probe]);

  // `paths()` is static for the process: it answers "where is the engine, where is the state dir",
  // which is what "Open log folder" needs when no daemon answered to name its own log file.
  useEffect(() => {
    if (!daemon) {
      pathsRef.current = null;
      setPaths(null);
      return;
    }
    void (async () => {
      try {
        const next = await daemon.paths();
        if (!alive.current) return;
        pathsRef.current = next;
        setPaths(next);
      } catch {
        // Not fatal: it only costs the reveal affordance, and the probe reports the real problem.
      }
    })();
  }, [daemon]);

  // The mirror switch is a *file*, so it is read once per daemon surface rather than polled: nothing
  // but this app writes it while the app is open, and a daemon coming or going does not change it.
  useEffect(() => {
    if (!daemon) {
      mirrorRef.current = null;
      mirrorBaseline.current = null;
      setMirrorValue(null);
      setMirrorPending(false);
      return;
    }
    const request = ++mirrorRequest.current;
    void (async () => {
      try {
        const next = await daemon.mirror();
        if (!alive.current || request !== mirrorRequest.current) return;
        mirrorRef.current = next;
        setMirrorValue(next);
        syncMirrorPending();
      } catch {
        // Left `null`, which renders no switch. Nothing is lost by staying quiet here: an engine
        // this call cannot reach is an engine the probe is already reporting on, in its own words.
      }
    })();
  }, [daemon, syncMirrorPending]);

  const runAction = useCallback(async (
    kind: Exclude<DaemonBusy, null>,
    action: (daemonRef: LocalDaemon) => Promise<DaemonStatus>,
  ): Promise<void> => {
    if (!daemon || busyRef.current !== null) return;
    actionGeneration.current += 1;
    busyRef.current = kind;
    setBusy(kind);
    setActionError(null);
    try {
      const next = await action(daemon);
      if (!alive.current) return;
      applyStatus(next);
      // Only a start *we* performed reconnects; a poll that finds a daemon does not (7.8).
      if (next.state === "running" && (kind === "start" || kind === "restart")) onRunningRef.current?.();
    } catch (err) {
      if (!alive.current) return;
      applyStatus(daemonStatusFromError(err, url));
    } finally {
      busyRef.current = null;
      if (alive.current) setBusy(null);
    }
  }, [applyStatus, daemon, url]);

  const start = useCallback(() => {
    void runAction("start", (daemonRef) => daemonRef.start(port));
  }, [port, runAction]);

  /**
   * The one automatic start (2026-09-06 D1): a fresh install should not have to be told to open a
   * terminal, or even to press a button, for the process the app owns.
   *
   * **The chance is spent on the first settled probe, whatever that probe said**, which is what
   * makes this a boot action rather than a supervisor. A latch that only counted *attempts* is not
   * enough and the difference is not theoretical: a daemon that is running at launch and dies an
   * hour later would still satisfy "nothing listening, never attempted", so the app would silently
   * resurrect it — the crash loop 7.8 refused, arrived at by a different route. Its own test in
   * `useLocalDaemon.test.tsx` fences that, and caught exactly this.
   *
   * So `chanceSpent` is set for a `running` first probe too. From then on nothing here fires again:
   * a daemon that dies is reported by the poll and left alone, and the manual Start button — which
   * is on screen in precisely that state — is the way back.
   *
   * `canOfferStart` is the same predicate the button is gated on, so "nothing is listening" is the
   * only state a start actually happens in. A port held by a stranger, a `node-missing` diagnosis
   * and a previous failure all report themselves and are all left for the reader. And nothing
   * happens while `status` is `null`, so this never races the probe that would have found a daemon.
   */
  const chanceSpent = useRef(false);
  useEffect(() => {
    if (!autoStart || chanceSpent.current || status === null) return;
    chanceSpent.current = true;
    if (busyRef.current !== null || !canOfferStart(status)) return;
    start();
  }, [autoStart, start, status]);

  /*
   * No gate, and that is the change. `cadre daemon stop` has always stopped any daemon whose token it
   * can read, and the app runs as the same user reading the same token - so the app refusing what the
   * CLI would do was a distinction the OS does not make. D3's adopt-never-kill rule is withdrawn along
   * with the `canStop` check, the nonce that opted into it, and the refusal that used to sit here.
   *
   * `daemonOriginNote` still says where a daemon came from, and says outright when stopping a
   * supervised one will not keep it stopped. The user decides; the app no longer decides for them.
   */
  const stop = useCallback(() => {
    // A stop the reader asked for: the `stopped` it produces is not a death to recover from.
    stoppedByUs.current = true;
    void runAction("stop", (daemonRef) => daemonRef.stop(port));
  }, [port, runAction]);

  const restart = useCallback(() => {
    void runAction("restart", async (daemonRef) => {
      await daemonRef.stop(port);
      return daemonRef.start(port);
    });
  }, [port, runAction]);

  const refresh = useCallback(() => {
    if (daemon) void probe(daemon);
  }, [daemon, probe]);

  /*
   * The automatic restart (#1368). See the header for why it is bounded and announced.
   *
   * `sawRunning` is what makes "stopped" mean *died*: a daemon that was never seen running is the
   * boot case, which `autoStart` owns. It is cleared on the first `stopped` so one death is one
   * attempt; a start that fails leaves `failed`, not `running`, and nothing fires again until a
   * daemon is seen running once more.
   */
  const sawRunning = useRef(false);
  const stoppedByUs = useRef(false);
  const restartTimes = useRef<number[]>([]);
  useEffect(() => {
    if (status?.state === "running") {
      sawRunning.current = true;
      stoppedByUs.current = false;
      return;
    }
    if (status?.state !== "stopped" || !sawRunning.current) return;
    sawRunning.current = false;
    if (stoppedByUs.current) {
      stoppedByUs.current = false;
      return;
    }
    // Only a death: a clean stop from anywhere (a terminal's `cadre daemon stop`, another app
    // session) removes the lock, and must stay stopped.
    if (!autoRestart || busyRef.current !== null || !canOfferStart(status) || status.uncleanExit !== true) return;
    const now = Date.now();
    restartTimes.current = restartTimes.current.filter((at) => now - at < AUTO_RESTART_WINDOW_MS);
    if (restartTimes.current.length >= AUTO_RESTART_LIMIT) {
      setAutoRestartNotice({ kind: "gave-up" });
      return;
    }
    restartTimes.current.push(now);
    setAutoRestartNotice({ kind: "restarted", at: now });
    start();
  }, [autoRestart, start, status]);

  const dismissAutoRestart = useCallback(() => setAutoRestartNotice(null), []);

  const loadLogs = useCallback(() => {
    if (!daemon) return;
    void (async () => {
      try {
        const lines = await daemon.logs(FULL_LOG_LINES);
        if (alive.current) setLogLines(lines);
      } catch (err) {
        if (alive.current) setActionError(err instanceof Error ? err.message : String(err));
      }
    })();
  }, [daemon]);

  /**
   * Write the switch. Not a `runAction`: it starts and stops nothing, so it must not take the `busy`
   * lock that suppresses the probe - and its result is a setting rather than a daemon status.
   *
   * A refusal (an unparseable `config.json`, an engine that is not there) surfaces as `actionError`
   * and leaves the displayed value alone, so the switch keeps showing what the file says rather than
   * what the click asked for.
   */
  const setMirror = useCallback((enabled: boolean) => {
    if (!daemon) return;
    setActionError(null);
    const request = ++mirrorRequest.current;
    void (async () => {
      try {
        const next = await daemon.setMirror(enabled);
        if (!alive.current || request !== mirrorRequest.current) return;
        mirrorRef.current = next;
        setMirrorValue(next);
        syncMirrorPending();
      } catch (err) {
        if (alive.current) setActionError(err instanceof Error ? err.message : String(err));
      }
    })();
  }, [daemon, syncMirrorPending]);

  /**
   * Enrol this machine, without going through {@link runAction}.
   *
   * `runAction` exists to turn an action's `DaemonStatus` into the panel's state, and enrolment
   * produces no status: it touches the relay and the config directory, not the running process. So it
   * borrows the busy latch and the error slot — a click must not race a second click, and a refusal
   * belongs where every other refusal is shown — and returns its own result.
   *
   * Deliberately **no** probe afterwards. `cadre daemon status` reports the process, and the process
   * has not changed; the caller decides whether to restart and the restart is what refreshes.
   */
  const addThisMachine = useCallback(async (input: MachineAddInput): Promise<MachineAdded | null> => {
    if (!daemon || busyRef.current !== null) return null;
    busyRef.current = "enrol";
    setBusy("enrol");
    setActionError(null);
    try {
      const added = await daemon.machineAdd(input);
      return alive.current ? added : null;
    } catch (err) {
      const problem = err instanceof Error ? err : new Error(String(err));
      if (alive.current) setActionError(problem.message);
      // Both: the state is what the surface renders, and the rejection is what a caller mid-decision
      // can actually read. See the interface note.
      throw problem;
    } finally {
      busyRef.current = null;
      if (alive.current) setBusy(null);
    }
  }, [daemon]);

  const revealLog = useCallback(() => {
    if (!daemon) return;
    // The daemon's own `logFile` when one answered; otherwise the state dir, which is the only
    // path `reveal` accepts as a container anyway.
    const target = statusRef.current?.info?.logFile ?? pathsRef.current?.stateDir;
    if (target === undefined) return;
    void (async () => {
      try {
        await daemon.reveal(target);
      } catch (err) {
        if (alive.current) setActionError(err instanceof Error ? err.message : String(err));
      }
    })();
  }, [daemon]);

  const available = daemon !== null;
  return useMemo(() => ({
    available,
    status,
    paths,
    busy,
    actionError,
    logLines,
    mirror,
    mirrorPending,
    start,
    stop,
    restart,
    addThisMachine,
    refresh,
    loadLogs,
    revealLog,
    setMirror,
    autoRestart: autoRestartNotice,
    dismissAutoRestart,
  }), [
    available,
    status,
    paths,
    busy,
    actionError,
    logLines,
    mirror,
    mirrorPending,
    start,
    stop,
    restart,
    addThisMachine,
    refresh,
    loadLogs,
    revealLog,
    setMirror,
    autoRestartNotice,
    dismissAutoRestart,
  ]);
}
