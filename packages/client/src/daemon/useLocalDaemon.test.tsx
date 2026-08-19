import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonStatus, LocalDaemon, MirrorSetting } from "../platform/localDaemon.js";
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

const MIRROR_ON: MirrorSetting = { enabled: true, explicit: false, file: "C:/Users/dev/.cadre/config.json" };

function fakeDaemon(overrides: Partial<LocalDaemon> = {}): LocalDaemon {
  return {
    paths: vi.fn(async () => ({ nativeCli: "C:/app/cadre.exe", stateDir: "C:/Users/dev/.cadre", isDev: false })),
    status: vi.fn(async () => STOPPED),
    start: vi.fn(async () => runningStatus()),
    stop: vi.fn(async () => STOPPED),
    logs: vi.fn(async () => ["line one", "line two"]),
    reveal: vi.fn(async () => {}),
    mirror: vi.fn(async () => MIRROR_ON),
    setMirror: vi.fn(async (enabled: boolean) => ({ ...MIRROR_ON, enabled, explicit: true, changed: true })),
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
    /*
     * **Started, not merely observed**, and the difference is the whole gate.
     *
     * A poll cannot report `canStop: true`: the engine decides it from a `startedHere` set that lives
     * in the one-shot process it was minted in, so the right only ever arrives on an action's own
     * result. A fixture whose *status* claims the right therefore models a state the engine cannot
     * produce - and it hid the fact that no nonce was recorded, so the stop went out unrestricted.
     */
    const daemon = fakeDaemon({ status: vi.fn(async () => runningStatus("app", false)) });
    const { seen } = mountHook(daemon);
    await flush();

    await act(async () => { seen.current?.start(); await Promise.resolve(); });
    await flush();

    await act(async () => { seen.current?.stop(); await Promise.resolve(); });
    await flush();

    /*
     * **The nonce travels, and that is the assertion.**
     *
     * `cadre daemon stop` is unrestricted by design (§7.5), so the engine used to be handed a stop
     * request it would honour for *any* boot - including one a previous app session started. The
     * refusal above it was the only thing standing between a UI bug and an adopted daemon. Naming the
     * boot this session recorded is what makes the engine refuse the others, so a stop that omits it
     * is a stop that has opted out of D3.
     */
    expect(daemon.stop).toHaveBeenCalledWith(7878, NONCE);
    expect(seen.current?.status).toEqual(STOPPED);
  });

  /**
   * **The app never issues an unrestricted stop**, even when the engine says it may.
   *
   * `cadre daemon stop` honours any boot by design (§7.5), so a stop that carries no nonce is a stop
   * that has opted out of D3. The two conditions cannot disagree today - the right and the nonce
   * arrive together, on an action's result - but the failure mode if they ever do is not a dead
   * button, it is somebody else's daemon dying. The reachable case is a daemon old enough to omit
   * `nonce` from `daemon.info`, which §7.2 P3 says to expect because the daemon outlives the app.
   */
  it("refuses to stop when it has no nonce to name, whatever the status claims", async () => {
    const noNonce = runningStatus("app", true);
    noNonce.info = { ...noNonce.info!, nonce: undefined as unknown as string };
    const daemon = fakeDaemon({ status: vi.fn(async () => noNonce), start: vi.fn(async () => noNonce) });
    const { seen } = mountHook(daemon);
    await flush();
    await act(async () => { seen.current?.start(); await Promise.resolve(); });
    await flush();

    act(() => { seen.current?.stop(); });
    await flush();

    expect(daemon.stop).not.toHaveBeenCalled();
    act(() => { seen.current?.restart(); });
    await flush();
    expect(daemon.stop).not.toHaveBeenCalled();
  });

  it("restarts by stopping then starting, and only when it may stop", async () => {
    const daemon = fakeDaemon({ status: vi.fn(async () => runningStatus("app", false)) });
    const { seen } = mountHook(daemon);
    await flush();

    // See the note above: the right, and the nonce, come from a start this session performed.
    await act(async () => { seen.current?.start(); await Promise.resolve(); });
    await flush();
    vi.mocked(daemon.start).mockClear();

    await act(async () => { seen.current?.restart(); await Promise.resolve(); await Promise.resolve(); });
    await flush();

    expect(daemon.stop).toHaveBeenCalledTimes(1);
    // A restart is a stop the app is allowed to make, so it carries the same authorship.
    expect(daemon.stop).toHaveBeenCalledWith(7878, NONCE);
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

  /**
   * The mirror switch. `mirror.enabled` is read once, when a daemon boots, so the only honest thing
   * this hook can offer is the setting plus whether the daemon now running predates a change to it -
   * which is what `mirrorPending` is, and why it is keyed on the daemon's boot nonce.
   */
  describe("the mirror setting", () => {
    it("reads the setting once the daemon surface is available", async () => {
      const daemon = fakeDaemon();
      const { seen } = mountHook(daemon);
      await flush();

      expect(daemon.mirror).toHaveBeenCalledTimes(1);
      expect(seen.current?.mirror).toEqual(MIRROR_ON);
      expect(seen.current?.mirrorPending).toBe(false);
    });

    it("writes the setting and keeps what the engine read back", async () => {
      const daemon = fakeDaemon();
      const { seen } = mountHook(daemon);
      await flush();

      await act(async () => { seen.current?.setMirror(false); await Promise.resolve(); });
      await flush();

      expect(daemon.setMirror).toHaveBeenCalledWith(false);
      expect(seen.current?.mirror?.enabled).toBe(false);
      expect(seen.current?.mirror?.explicit).toBe(true);
    });

    it("marks a change pending while the daemon that predates it is still running", async () => {
      const daemon = fakeDaemon({ status: vi.fn(async () => runningStatus("app", true)) });
      const { seen } = mountHook(daemon);
      await flush();
      expect(seen.current?.mirrorPending).toBe(false);

      await act(async () => { seen.current?.setMirror(false); await Promise.resolve(); });
      await flush();
      expect(seen.current?.mirrorPending).toBe(true);

      // Setting it back to what this daemon booted with clears it: there is nothing left to apply.
      await act(async () => { seen.current?.setMirror(true); await Promise.resolve(); });
      await flush();
      expect(seen.current?.mirrorPending).toBe(false);
    });

    it("clears the pending change once a restart has produced a new daemon", async () => {
      const firstBoot = runningStatus("app", true);
      const secondBoot = { ...runningStatus("app", true) };
      secondBoot.info = { ...secondBoot.info!, nonce: "a-second-boot" };
      const daemon = fakeDaemon({
        status: vi.fn(async () => firstBoot),
        stop: vi.fn(async () => STOPPED),
        start: vi.fn(async () => firstBoot),
      });
      const { seen } = mountHook(daemon);
      await flush();

      // A start first, because a restart is a stop and the app may only stop the boot it started -
      // the nonce comes from an action's result, never from a poll. Then the restart produces the
      // second boot, which is what this case is actually about.
      await act(async () => { seen.current?.start(); await Promise.resolve(); });
      await flush();
      vi.mocked(daemon.start).mockImplementation(async () => secondBoot);

      await act(async () => { seen.current?.setMirror(false); await Promise.resolve(); });
      await flush();
      expect(seen.current?.mirrorPending).toBe(true);

      await act(async () => { seen.current?.restart(); await Promise.resolve(); });
      await flush();
      expect(seen.current?.mirrorPending).toBe(false);
    });

    it("never claims a change is pending while no daemon is running", async () => {
      // Turning mirroring off before the first start is the ordinary case, and there is nothing to
      // restart: a "restart to apply" note there would be an instruction the user cannot follow.
      const daemon = fakeDaemon();
      const { seen } = mountHook(daemon);
      await flush();

      await act(async () => { seen.current?.setMirror(false); await Promise.resolve(); });
      await flush();
      expect(seen.current?.mirror?.enabled).toBe(false);
      expect(seen.current?.mirrorPending).toBe(false);
    });

    it("keeps the last write asked for when two land out of order", async () => {
      // Two clicks in quick succession, the first answering *after* the second. Applying results in
      // completion order would leave the switch showing the value the user un-chose - and, worse,
      // showing something other than what the file now says.
      const slow = deferred<MirrorSetting>();
      const fast = deferred<MirrorSetting>();
      const answers = [slow.promise, fast.promise];
      const daemon = fakeDaemon({ setMirror: vi.fn(async () => answers.shift()!) });
      const { seen } = mountHook(daemon);
      await flush();

      await act(async () => { seen.current?.setMirror(false); seen.current?.setMirror(true); });
      fast.resolve({ ...MIRROR_ON, enabled: true, explicit: true, changed: false });
      await flush();
      slow.resolve({ ...MIRROR_ON, enabled: false, explicit: true, changed: true });
      await flush();

      expect(seen.current?.mirror?.enabled).toBe(true);
    });

    it("reports a refused write instead of silently keeping the old value on screen", async () => {
      const daemon = fakeDaemon({
        setMirror: vi.fn(async () => { throw new Error("config.json is not valid JSON"); }),
      });
      const { seen } = mountHook(daemon);
      await flush();

      await act(async () => { seen.current?.setMirror(false); await Promise.resolve(); });
      await flush();
      expect(seen.current?.actionError).toContain("config.json");
      expect(seen.current?.mirror?.enabled).toBe(true);
    });
  });
});
