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
import type { DaemonStatus, LocalDaemon } from "../platform/localDaemon.js";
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
  start(): void;
  stop(): void;
  restart(): void;
  refresh(): void;
  loadLogs(): void;
  revealLog(): void;
}

export const INERT_LOCAL_DAEMON: LocalDaemonControls = {
  available: false,
  status: null,
  paths: null,
  busy: null,
  actionError: null,
  logLines: null,
  start: () => {},
  stop: () => {},
  restart: () => {},
  refresh: () => {},
  loadLogs: () => {},
  revealLog: () => {},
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
  const onRunningRef = useRef(onRunning);
  onRunningRef.current = onRunning;

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const applyStatus = useCallback((next: DaemonStatus) => {
    // Every status passes through here — poll, action result and error alike — so the re-assertion
    // sits here rather than at the poll, and no path can forget it.
    const adopted = adoptStopRights(next, startedHere.current);
    statusRef.current = adopted;
    setStatus(adopted);
    // A fresh state invalidates a tail loaded for the previous one.
    if (adopted.state !== "failed") setLogLines(null);
  }, []);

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

  // Belt and braces with the engine's own gate (10.1): the app refuses before it asks, so a UI bug
  // cannot turn into a stop request for an adopted daemon.
  const stop = useCallback(() => {
    if (!canOfferStop(statusRef.current)) {
      setActionError(NOT_OURS);
      return;
    }
    void runAction("stop", (daemonRef) => daemonRef.stop(port));
  }, [port, runAction]);

  const restart = useCallback(() => {
    if (!canOfferStop(statusRef.current)) {
      setActionError(NOT_OURS);
      return;
    }
    void runAction("restart", async (daemonRef) => {
      await daemonRef.stop(port);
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
    start,
    stop,
    restart,
    refresh,
    loadLogs,
    revealLog,
  };
}
