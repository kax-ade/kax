import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonStatus, LocalDaemon } from "../platform/localDaemon.js";
import { useLocalDaemon, type LocalDaemonControls } from "./useLocalDaemon.js";

const URL = "ws://127.0.0.1:7878";

const STOPPED: DaemonStatus = { state: "stopped", url: URL, canStart: true };

/** One daemon boot, as the engine reports it. Shared so a start and the poll that follows agree. */
const NONCE = "49eb288d80e6422d90b7e47b6e6402dc";

function runningStatus(startedBy: "app" | "cli" | "foreground" = "app", canStop = true): DaemonStatus {
  return {
    state: "running",
    url: URL,
    canStop,
    info: {
      nonce: NONCE,
      pid: 61176,
      port: 7878,
      stateDir: "C:/Users/dev/.cadre",
      logFile: "C:/Users/dev/.cadre/logs/daemon.log",
      startedBy,
      cadreVersion: "0.1.0",
      protocolVersion: "0.1.0",
      nodeVersion: "v22.14.0",
      capabilities: ["claude"],
    },
  };
}

interface Deferred<T> { promise: Promise<T>; resolve(value: T): void; reject(err: unknown): void }

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fakeDaemon(overrides: Partial<LocalDaemon> = {}): LocalDaemon {
  return {
    paths: vi.fn(async () => ({ engineEntry: "C:/app/engine/cadre.js", stateDir: "C:/Users/dev/.cadre", isDev: false })),
    status: vi.fn(async () => STOPPED),
    start: vi.fn(async () => runningStatus()),
    stop: vi.fn(async () => STOPPED),
    logs: vi.fn(async () => ["line one", "line two"]),
    reveal: vi.fn(async () => {}),
    ...overrides,
  };
}

/** Renders the hook and exposes its latest value, so a test can drive the real React lifecycle. */
function mountHook(daemon: LocalDaemon | null, options: { onRunning?: () => void } = {}) {
  const seen: { current: LocalDaemonControls | null } = { current: null };
  function Probe() {
    seen.current = useLocalDaemon({ daemon, url: URL, ...options });
    return null;
  }
  const view = render(<Probe />);
  return { seen, view };
}

async function flush(): Promise<void> {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

describe("useLocalDaemon", () => {
  beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("is inert with no local daemon, so the web build never probes", async () => {
    const { seen } = mountHook(null);
    await flush();

    expect(seen.current?.available).toBe(false);
    expect(seen.current?.status).toBeNull();
  });

  it("probes once on open, with the port taken from the dialled url", async () => {
    const daemon = fakeDaemon();
    const { seen } = mountHook(daemon);
    await flush();

    expect(daemon.status).toHaveBeenCalledTimes(1);
    expect(daemon.status).toHaveBeenCalledWith(7878);
    expect(seen.current?.status).toEqual(STOPPED);
    expect(seen.current?.available).toBe(true);
  });

  it("re-probes every 10 s while the app is open", async () => {
    const daemon = fakeDaemon();
    mountHook(daemon);
    await flush();
    expect(daemon.status).toHaveBeenCalledTimes(1);

    await act(async () => { vi.advanceTimersByTime(10_000); });
    await flush();
    expect(daemon.status).toHaveBeenCalledTimes(2);

    // Two more ticks, each awaited: the guard means only one probe is ever in flight, so ticks
    // that land while the previous probe is unsettled are skipped rather than queued.
    await act(async () => { vi.advanceTimersByTime(10_000); });
    await flush();
    await act(async () => { vi.advanceTimersByTime(10_000); });
    await flush();
    expect(daemon.status).toHaveBeenCalledTimes(4);
  });

  /**
   * The two statuses here are what the real engine returns, measured: `daemon start` answers
   * `canStop: true`, and a `daemon status` moments later answers `false` for the same daemon —
   * because the engine decides it from a `startedHere` set that dies with each one-shot process.
   * The app session outlives them, so the right it was granted has to survive the poll. Without
   * that, Stop and Restart appeared on start and disappeared ten seconds later.
   */
  it("keeps the stop rights a start earned when the next poll disowns the daemon", async () => {
    const daemon = fakeDaemon({
      start: vi.fn(async () => runningStatus("cli", true)),
      status: vi.fn(async () => runningStatus("cli", false)),
    });
    const { seen } = mountHook(daemon);
    await flush();

    await act(async () => { seen.current?.start(); });
    await flush();
    expect(seen.current?.status?.canStop).toBe(true);

    await act(async () => { vi.advanceTimersByTime(10_000); });
    await flush();
    expect(daemon.status).toHaveBeenCalled();
    expect(seen.current?.status?.state).toBe("running");
    expect(seen.current?.status?.canStop).toBe(true);
  });

  /** The other half of the rule: a daemon this session never started stays untouchable. */
  it("does not adopt a daemon it merely found running", async () => {
    const daemon = fakeDaemon({ status: vi.fn(async () => runningStatus("cli", false)) });
    const { seen } = mountHook(daemon);
    await flush();

    expect(seen.current?.status?.canStop).toBe(false);

    await act(async () => { vi.advanceTimersByTime(10_000); });
    await flush();
    expect(seen.current?.status?.canStop).toBe(false);
  });

  it("does not fire the poll while a start is in flight", async () => {
    const pending = deferred<DaemonStatus>();
    const daemon = fakeDaemon({ start: vi.fn(() => pending.promise) });
    const { seen } = mountHook(daemon);
    await flush();
    expect(daemon.status).toHaveBeenCalledTimes(1);

    act(() => { seen.current?.start(); });
    expect(seen.current?.busy).toBe("start");

    // Three ticks pass with the spawn still unresolved: none of them probes.
    await act(async () => { vi.advanceTimersByTime(30_000); });
    await flush();
    expect(daemon.status).toHaveBeenCalledTimes(1);

    await act(async () => { pending.resolve(runningStatus()); await pending.promise; });
    await flush();
    expect(seen.current?.busy).toBeNull();

    // Polling resumes once the start has settled.
    await act(async () => { vi.advanceTimersByTime(10_000); });
    await flush();
    expect(daemon.status).toHaveBeenCalledTimes(2);
  });

  it("never overlaps two probes", async () => {
    const pending = deferred<DaemonStatus>();
    const daemon = fakeDaemon({ status: vi.fn(() => pending.promise) });
    mountHook(daemon);
    await flush();
    expect(daemon.status).toHaveBeenCalledTimes(1);

    await act(async () => { vi.advanceTimersByTime(30_000); });
    await flush();
    expect(daemon.status).toHaveBeenCalledTimes(1);
  });

  it("stops polling on unmount and writes no state afterwards", async () => {
    const pending = deferred<DaemonStatus>();
    const daemon = fakeDaemon({ status: vi.fn(() => pending.promise) });
    const { view } = mountHook(daemon);
    expect(daemon.status).toHaveBeenCalledTimes(1);

    view.unmount();

    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(daemon.status).toHaveBeenCalledTimes(1);

    // A probe that resolves after unmount must not touch React state.
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await act(async () => { pending.resolve(STOPPED); await pending.promise; });
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("reconnects through the controller once a start it made reports running", async () => {
    const onRunning = vi.fn();
    const daemon = fakeDaemon();
    const { seen } = mountHook(daemon, { onRunning });
    await flush();

    await act(async () => { seen.current?.start(); await Promise.resolve(); });
    await flush();

    expect(daemon.start).toHaveBeenCalledWith(7878);
    expect(seen.current?.status?.state).toBe("running");
    expect(onRunning).toHaveBeenCalledTimes(1);
  });

  it("does not reconnect on its own when a poll happens to find a daemon", async () => {
    const onRunning = vi.fn();
    const daemon = fakeDaemon({ status: vi.fn(async () => runningStatus()) });
    mountHook(daemon, { onRunning });
    await flush();
    await act(async () => { vi.advanceTimersByTime(10_000); });
    await flush();

    expect(onRunning).not.toHaveBeenCalled();
  });

  it("turns a rejected start into a failed status the panel can render", async () => {
    const daemon = fakeDaemon({
      start: vi.fn(async () => {
        throw new Error(JSON.stringify({
          error: { kind: "node-missing", message: "no Node.js 22", hint: "Install Node.js 22 or newer." },
        }));
      }),
    });
    const { seen } = mountHook(daemon);
    await flush();

    await act(async () => { seen.current?.start(); await Promise.resolve(); });
    await flush();

    expect(seen.current?.status?.state).toBe("failed");
    expect(seen.current?.status?.error?.kind).toBe("node-missing");
    expect(seen.current?.busy).toBeNull();
  });

  it("refuses to stop a daemon it did not start, without calling the engine (D3)", async () => {
    const daemon = fakeDaemon({ status: vi.fn(async () => runningStatus("foreground", false)) });
    const { seen } = mountHook(daemon);
    await flush();

    act(() => { seen.current?.stop(); });
    await flush();

    expect(daemon.stop).not.toHaveBeenCalled();
    expect(seen.current?.actionError).toMatch(/not started by this app/i);
    expect(seen.current?.status?.state).toBe("running");
  });

  it("stops a daemon this session started", async () => {
    const daemon = fakeDaemon({ status: vi.fn(async () => runningStatus("app", true)) });
    const { seen } = mountHook(daemon);
    await flush();

    await act(async () => { seen.current?.stop(); await Promise.resolve(); });
    await flush();

    expect(daemon.stop).toHaveBeenCalledWith(7878);
    expect(seen.current?.status).toEqual(STOPPED);
  });

  it("restarts by stopping then starting, and only when it may stop", async () => {
    const daemon = fakeDaemon({ status: vi.fn(async () => runningStatus("app", true)) });
    const { seen } = mountHook(daemon);
    await flush();

    await act(async () => { seen.current?.restart(); await Promise.resolve(); await Promise.resolve(); });
    await flush();

    expect(daemon.stop).toHaveBeenCalledTimes(1);
    expect(daemon.start).toHaveBeenCalledTimes(1);

    const adopted = fakeDaemon({ status: vi.fn(async () => runningStatus("foreground", false)) });
    const second = mountHook(adopted);
    await flush();
    act(() => { second.seen.current?.restart(); });
    await flush();
    expect(adopted.stop).not.toHaveBeenCalled();
    expect(adopted.start).not.toHaveBeenCalled();
  });

  // D3: the daemon must outlive the app. Nothing here may register an unload hook or stop on
  // teardown, so this asserts the absence rather than a behaviour.
  it("never stops the daemon when the app goes away", async () => {
    const listen = vi.spyOn(window, "addEventListener");
    const daemon = fakeDaemon({ status: vi.fn(async () => runningStatus("app", true)) });
    const { view } = mountHook(daemon);
    await flush();

    view.unmount();
    await flush();

    expect(daemon.stop).not.toHaveBeenCalled();
    const unloadEvents = listen.mock.calls.map(([event]) => event)
      .filter((event) => ["beforeunload", "unload", "pagehide", "visibilitychange"].includes(String(event)));
    expect(unloadEvents).toEqual([]);
    listen.mockRestore();
  });

  it("loads a fuller log tail and reveals the log file on request", async () => {
    const daemon = fakeDaemon({ status: vi.fn(async () => runningStatus("app", true)) });
    const { seen } = mountHook(daemon);
    await flush();

    await act(async () => { seen.current?.loadLogs(); await Promise.resolve(); });
    await flush();
    expect(daemon.logs).toHaveBeenCalledWith(200);
    expect(seen.current?.logLines).toEqual(["line one", "line two"]);

    await act(async () => { seen.current?.revealLog(); await Promise.resolve(); });
    await flush();
    expect(daemon.reveal).toHaveBeenCalledWith("C:/Users/dev/.cadre/logs/daemon.log");
  });

  it("reveals the state directory when no daemon answered to name a log file", async () => {
    const daemon = fakeDaemon();
    const { seen } = mountHook(daemon);
    await flush();

    await act(async () => { seen.current?.revealLog(); await Promise.resolve(); });
    await flush();
    expect(daemon.reveal).toHaveBeenCalledWith("C:/Users/dev/.cadre");
  });

  it("refreshes on demand for a Retry that should not wait for the next tick", async () => {
    const daemon = fakeDaemon();
    const { seen } = mountHook(daemon);
    await flush();
    expect(daemon.status).toHaveBeenCalledTimes(1);

    await act(async () => { seen.current?.refresh(); await Promise.resolve(); });
    await flush();
    expect(daemon.status).toHaveBeenCalledTimes(2);
  });
});
