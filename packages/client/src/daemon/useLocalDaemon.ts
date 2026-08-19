/**
 * The app's one daemon poller (bundled-daemon design 7.2, 7.5, 7.8).
 *
 * Probes on open, then every {@link DAEMON_POLL_INTERVAL_MS}. That poll is the whole of the
 * liveness machinery: a daemon that dies while the app is open becomes `stopped` on the next tick,
 * with no watcher, no supervisor and no automatic restart (7.8 - a crash loop that reappears
 * silently is worse than one the user can see).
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
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { DaemonStatus, LocalDaemon, MirrorSetting } from "../platform/localDaemon.js";
import {
  DAEMON_POLL_INTERVAL_MS,
  adoptStopRights,
  canOfferStop,
  daemonPortFromUrl,
  daemonStatusFromError,
} from "./status.js";

export type DaemonBusy = "start" | "stop" | "restart" | null;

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
  refresh(): void;
  loadLogs(): void;
  revealLog(): void;
  setMirror(enabled: boolean): void;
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
  refresh: () => {},
  loadLogs: () => {},
  revealLog: () => {},
  setMirror: () => {},
};

const NOT_OURS = "This daemon was not started by this app, so CADRE will not stop it.";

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
}

export function useLocalDaemon(options: UseLocalDaemonOptions): LocalDaemonControls {
  const { daemon, url, onRunning, pollIntervalMs = DAEMON_POLL_INTERVAL_MS } = options;
  const port = daemonPortFromUrl(url);

  const [status, setStatus] = useState<DaemonStatus | null>(null);
  const [paths, setPaths] = useState<DaemonPaths | null>(null);
  const [busy, setBusy] = useState<DaemonBusy>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [logLines, setLogLines] = useState<string[] | null>(null);
  const [mirror, setMirrorValue] = useState<MirrorSetting | null>(null);
  const [mirrorPending, setMirrorPending] = useState(false);

  const alive = useRef(true);
  const busyRef = useRef<DaemonBusy>(null);
  const probing = useRef(false);
  const statusRef = useRef<DaemonStatus | null>(null);
  /**
   * The daemon boot *this app session* started, and the engine's `startedHere` set is why it is
   * needed: that set lives in a one-shot process and dies with it (see `adoptStopRights`). One
   * nonce rather than a set — this hook manages one daemon, and the newest start is the only one
   * that can still be running. Held in a ref rather than state: it feeds the next status rather
   * than rendering, and a re-render on every start would be one nobody watches.
   */
  const startedHere = useRef<string | null>(null);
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
    const adopted = adoptStopRights(next, startedHere.current);
    statusRef.current = adopted;
    setStatus(adopted);
    // A fresh state invalidates a tail loaded for the previous one.
    if (adopted.state !== "failed") setLogLines(null);
    // A status is also how this hook learns a daemon started, stopped or was replaced, which is the
    // other half of what "pending" means.
    syncMirrorPending();
  }, [syncMirrorPending]);

  const probe = useCallback(async (daemonRef: LocalDaemon): Promise<void> => {
    if (probing.current || busyRef.current !== null) return;
    probing.current = true;
    try {
      const next = await daemonRef.status(port);
      if (alive.current) applyStatus(next);
    } catch (err) {
      if (alive.current) applyStatus(daemonStatusFromError(err, url));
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
    busyRef.current = kind;
    setBusy(kind);
    setActionError(null);
    try {
      const next = await action(daemon);
      if (!alive.current) return;
      // Recorded only when the engine itself granted the right, in the process that earned it. A
      // start that merely *found* a daemon already running comes back `canStop: false`, and must
      // not hand this session authority over somebody else's `cadre up`.
      if (next.canStop === true && next.info?.nonce !== undefined) {
        startedHere.current = next.info.nonce;
      }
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

  /*
   * Belt and braces with the engine's own gate (10.1) - and until now this check was the *only* one.
   * `cadre daemon stop` is unrestricted by design (§7.5), so the engine's adopt-never-kill gate, which
   * §7.5 says binds the app, was never consulted on the app's own stop path: a UI bug, or any other
   * caller, stopped a daemon this app was told it must not touch. Passing the recorded nonce is what
   * makes the engine refuse it too, so the two checks are now independent rather than one wearing the
   * name of two.
   *
   * `startedHere.current` is the same value `canOfferStop` is derived from, so a refusal here and a
   * refusal in the engine cannot disagree about which boot this session owns.
   *
   * **No nonce means refuse, never "stop it unrestricted".** The two conditions cannot disagree today
   * - a poll cannot report `canStop: true`, because the engine decides it from a `startedHere` set
   * that lives in a one-shot process, so the right can only arrive on an action's own result, which
   * is where the nonce is recorded. The guard is here because the *consequence* of them disagreeing
   * is not a dead button but an unrestricted stop, and the one case that can still produce it is real:
   * a daemon old enough to omit `nonce` from `daemon.info`, which §7.2 P3 says to expect, since the
   * daemon outlives the app. Stop is then unavailable in the GUI and `cadre daemon stop` still works,
   * which is the same answer this file already gives for a daemon it may not stop.
   */
  const stop = useCallback(() => {
    if (!canOfferStop(statusRef.current)) {
      setActionError(NOT_OURS);
      return;
    }
    const nonce = startedHere.current;
    if (nonce === null) {
      setActionError(NOT_OURS);
      return;
    }
    void runAction("stop", (daemonRef) => daemonRef.stop(port, nonce));
  }, [port, runAction]);

  const restart = useCallback(() => {
    if (!canOfferStop(statusRef.current)) {
      setActionError(NOT_OURS);
      return;
    }
    const nonce = startedHere.current;
    if (nonce === null) {
      setActionError(NOT_OURS);
      return;
    }
    void runAction("restart", async (daemonRef) => {
      await daemonRef.stop(port, nonce);
      return daemonRef.start(port);
    });
  }, [port, runAction]);

  const refresh = useCallback(() => {
    if (daemon) void probe(daemon);
  }, [daemon, probe]);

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

  return {
    available: daemon !== null,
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
    refresh,
    loadLogs,
    revealLog,
    setMirror,
  };
}
