/**
 * One poller for the whole app (bundled-daemon design 7.2, 10.1).
 *
 * The provider is mounted by the app entry rather than by a component, so exactly one probe loop
 * exists no matter how many surfaces render daemon state (the `DaemonUnavailable` actions seam and
 * the Connection settings block, today). Without a provider the context is **inert**: unit tests
 * and every scenario that does not opt in render as if there were no daemon to manage, which is
 * also the correct behaviour for the web build where `platform.localDaemon` is `null`.
 */

import { createContext, useContext, useEffect, useRef, type ReactNode } from "react";
import { useSessionState } from "../react/context.js";
import type { LocalDaemon } from "../platform/localDaemon.js";
import { INERT_LOCAL_DAEMON, useLocalDaemon, type LocalDaemonControls } from "./useLocalDaemon.js";

export const LocalDaemonContext = createContext<LocalDaemonControls>(INERT_LOCAL_DAEMON);

export function LocalDaemonProvider({
  daemon,
  onRunning,
  pollIntervalMs,
  autoStart,
  autoRestart,
  children,
}: {
  daemon: LocalDaemon | null;
  /** Called after a start this app made reports `running` - route it to `controller.connect()`. */
  onRunning?: () => void;
  pollIntervalMs?: number;
  /**
   * Start a daemon when the first probe finds none (2026-09-06 D1). Passed through rather than
   * decided here: the app entry is the only caller that should opt in, and a provider that turned it
   * on for everyone would have the scenario page spawning processes.
   */
  autoStart?: boolean;
  /** Restart a daemon that stopped by itself (#1368). Same caller, same reason, as `autoStart`. */
  autoRestart?: boolean;
  children: ReactNode;
}) {
  // The probe follows the setting the app dials, so editing the daemon URL re-targets both at once.
  const url = useSessionState((s) => s.daemonUrl);
  const controls = useLocalDaemon({
    daemon,
    url,
    ...(onRunning === undefined ? {} : { onRunning }),
    ...(pollIntervalMs === undefined ? {} : { pollIntervalMs }),
    ...(autoStart === undefined ? {} : { autoStart }),
    ...(autoRestart === undefined ? {} : { autoRestart }),
  });
  /*
   * A dropped connection is the earliest sign the engine died or wedged, so it is probed then rather
   * than at the next 10 s tick (#1368: "restarted within 10 seconds"). Only on the edge out of
   * `connected`, so a connection that keeps failing does not turn into a probe per attempt.
   */
  const connection = useSessionState((s) => s.connection);
  const wasConnected = useRef(false);
  const { refresh } = controls;
  useEffect(() => {
    if (connection === "connected") {
      wasConnected.current = true;
      return;
    }
    if (wasConnected.current) {
      wasConnected.current = false;
      refresh();
    }
  }, [connection, refresh]);
  return <LocalDaemonContext.Provider value={controls}>{children}</LocalDaemonContext.Provider>;
}

export function useLocalDaemonControls(): LocalDaemonControls {
  return useContext(LocalDaemonContext);
}
