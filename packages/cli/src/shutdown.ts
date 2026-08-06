/**
 * Signals that mean "shut down cleanly". `SIGINT` is the terminal case; `SIGTERM` is what `kill`
 * and any future service unit send; `SIGHUP` is a closed terminal. All three run the real shutdown
 * path — forwarders, discovery, projects, sessions, server, then the state-dir lock (§7.5).
 *
 * On Windows Node synthesises SIGINT/SIGBREAK for console events and never delivers SIGTERM or
 * SIGHUP from another process, which is exactly why stopping a *detached* daemon there is a
 * protocol message (`daemon.shutdown`) rather than a signal.
 */
export const SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export type ShutdownSignal = (typeof SHUTDOWN_SIGNALS)[number];

/** Resolves with the signal that arrived, having removed every handler it registered. */
export function waitForShutdown(): Promise<ShutdownSignal> {
  return new Promise((resolve) => {
    const handlers = new Map<ShutdownSignal, () => void>();
    const settle = (signal: ShutdownSignal): void => {
      for (const [name, handler] of handlers) process.off(name, handler);
      handlers.clear();
      resolve(signal);
    };
    for (const signal of SHUTDOWN_SIGNALS) {
      const handler = (): void => settle(signal);
      handlers.set(signal, handler);
      process.on(signal, handler);
    }
  });
}
