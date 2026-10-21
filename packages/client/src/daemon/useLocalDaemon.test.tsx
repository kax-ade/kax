import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonStatus, LocalDaemon, MachineAdded, MirrorSetting } from "../platform/localDaemon.js";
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
const MACHINE_ADDED: MachineAdded = {
  machineId: "m-local",
  workspaceId: "w-1",
  bindingId: "b-1",
  name: "dee-laptop",
  membership: { userId: "u-1", role: "member" },
  bindingWritten: true,
};

function fakeDaemon(overrides: Partial<LocalDaemon> = {}): LocalDaemon {
  return {
    paths: vi.fn(async () => ({ nativeCli: "C:/app/cadre.exe", stateDir: "C:/Users/dev/.cadre", isDev: false })),
    status: vi.fn(async () => STOPPED),
    start: vi.fn(async () => runningStatus()),
    stop: vi.fn(async () => STOPPED),
    logs: vi.fn(async () => ["line one", "line two"]),
    reveal: vi.fn(async () => {}),
    // No host and no lock file in this fixture - see `loopbackToken` (#746).
    loopbackToken: vi.fn(async () => null),
    mirror: vi.fn(async () => MIRROR_ON),
    setMirror: vi.fn(async (enabled: boolean) => ({ ...MIRROR_ON, enabled, explicit: true, changed: true })),
    machineAdd: vi.fn(async () => MACHINE_ADDED),
    ...overrides,
  };
}

/** Renders the hook and exposes its latest value, so a test can drive the real React lifecycle. */
function mountHook(
  daemon: LocalDaemon | null,
  options: { onRunning?: () => void; autoStart?: boolean; autoRestart?: boolean; pollIntervalMs?: number } = {},
) {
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

  /**
   * **The dead end this change removes.** A daemon started elsewhere - a terminal, or a previous app
   * session that left it running - used to be unstoppable from the app, which meant the daemon the
   * app itself left behind could never be stopped from the app again.
   */
  it("stops a daemon it did not start", async () => {
    const daemon = fakeDaemon({ status: vi.fn(async () => runningStatus("foreground", false)) });
    const { seen } = mountHook(daemon);
    await flush();

    await act(async () => { seen.current?.stop(); await Promise.resolve(); });
    await flush();

    expect(daemon.stop).toHaveBeenCalledWith(7878);
  });

  it("stops a daemon this session started", async () => {
    const daemon = fakeDaemon({ status: vi.fn(async () => runningStatus("app", false)) });
    const { seen } = mountHook(daemon);
    await flush();

    await act(async () => { seen.current?.start(); await Promise.resolve(); });
    await flush();

    await act(async () => { seen.current?.stop(); await Promise.resolve(); });
    await flush();

    expect(daemon.stop).toHaveBeenCalledWith(7878);
    expect(seen.current?.status).toEqual(STOPPED);
  });

  it("restarts by stopping then starting, whoever started it", async () => {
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
    expect(daemon.start).toHaveBeenCalledTimes(1);

    // And an adopted daemon restarts too, which is the withdrawal of the old gate: a restart is a
    // stop the app is now allowed to make whoever started it.
    const adopted = fakeDaemon({ status: vi.fn(async () => runningStatus("foreground", false)) });
    const second = mountHook(adopted);
    await flush();
    await act(async () => { second.seen.current?.restart(); await Promise.resolve(); await Promise.resolve(); });
    await flush();
    expect(adopted.stop).toHaveBeenCalledTimes(1);
    expect(adopted.start).toHaveBeenCalledTimes(1);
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

  describe("addThisMachine", () => {
    it("hands back what the CLI reported, so the caller can aim a spawn at the new machine", async () => {
      const daemon = fakeDaemon();
      const { seen } = mountHook(daemon);
      await flush();

      let added: MachineAdded | null = null;
      await act(async () => {
        added = await seen.current!.addThisMachine({ relayUrl: "https://relay.test", workspaceId: "w-1" });
      });

      expect(added).toEqual(MACHINE_ADDED);
      expect(daemon.machineAdd).toHaveBeenCalledWith({ relayUrl: "https://relay.test", workspaceId: "w-1" });
      expect(seen.current?.actionError).toBeNull();
    });

    /*
      Both, and the rejection is the point. `actionError` is what the Machines section renders, but the
      Join box has a *decision* to make with the reason - one pasted secret, tried as an auth key and as
      an invite code - and it cannot read state this same tick set. Returning `null` here left it
      inventing a generic sentence over the CLI's own, which is the one that names the owner-or-admin
      gate and so the one that tells a member to go ask for a key.
    */
    it("rejects with the CLI's own sentence as well as recording it", async () => {
      const daemon = fakeDaemon({
        machineAdd: vi.fn(async () => {
          throw new Error("only an owner or admin can mint a workspace auth key");
        }),
      });
      const { seen } = mountHook(daemon);
      await flush();

      let problem: unknown = null;
      await act(async () => {
        problem = await seen.current!.addThisMachine({ relayUrl: "https://relay.test" })
          .then(() => null, (err: unknown) => err);
      });

      expect(problem).toBeInstanceOf(Error);
      expect((problem as Error).message).toContain("owner or admin");
      expect(seen.current?.actionError).toContain("owner or admin");
    });

    it("attempts nothing while another action is in flight, and says nothing about it", async () => {
      // `null` is not a failure: no call was made, so there is no sentence to show and the surface
      // should keep whatever it was already saying.
      const held = deferred<DaemonStatus>();
      const daemon = fakeDaemon({ start: vi.fn(async () => held.promise) });
      const { seen } = mountHook(daemon);
      await flush();

      let added: MachineAdded | null = MACHINE_ADDED;
      await act(async () => {
        seen.current?.start();
        added = await seen.current!.addThisMachine({ relayUrl: "https://relay.test" });
      });

      expect(added).toBeNull();
      expect(daemon.machineAdd).not.toHaveBeenCalled();
      expect(seen.current?.actionError).toBeNull();
      held.resolve(runningStatus());
      await flush();
    });
  });

  describe("the automatic start (2026-09-06 D1)", () => {
    it("starts a daemon by itself when the first probe finds nothing listening", async () => {
      const daemon = fakeDaemon();
      const onRunning = vi.fn();
      const { seen } = mountHook(daemon, { autoStart: true, onRunning });
      await flush();

      expect(daemon.start).toHaveBeenCalledTimes(1);
      expect(seen.current?.status?.state).toBe("running");
      // The same reconnect a manual start drives. Without it the app would hold a running daemon and
      // a dead socket, which reads to the user as the start having failed.
      expect(onRunning).toHaveBeenCalledTimes(1);
    });

    it("does nothing at all when it is not asked to", async () => {
      // The default, and what every scenario and every other unit test depends on: rendering this
      // hook must not spawn a process.
      const daemon = fakeDaemon();
      mountHook(daemon);
      await flush();
      expect(daemon.start).not.toHaveBeenCalled();
    });

    it("leaves a port held by something else alone", async () => {
      /*
        7.7's rule, inherited rather than reinterpreted: a conflict is reported, never answered by
        spawning a second daemon onto the same port.
      */
      const conflict: DaemonStatus = {
        state: "stopped",
        url: URL,
        canStart: false,
        error: { kind: "port-in-use", message: "port 7878 is in use by another process" },
      };
      const daemon = fakeDaemon({ status: vi.fn(async () => conflict) });
      mountHook(daemon, { autoStart: true });
      await flush();
      expect(daemon.start).not.toHaveBeenCalled();
    });

    it("leaves a daemon that failed to start alone", async () => {
      const failed: DaemonStatus = {
        state: "failed",
        url: URL,
        error: { kind: "node-missing", message: "Node.js was not found" },
      };
      const daemon = fakeDaemon({ status: vi.fn(async () => failed) });
      mountHook(daemon, { autoStart: true });
      await flush();
      expect(daemon.start).not.toHaveBeenCalled();
    });

    it("does not try a second time after its own start failed", async () => {
      /*
        The whole of why this is not a supervisor. The start fails, the next poll reports `stopped`,
        and the condition that fired the first attempt is true again - so without the latch this is a
        crash loop nobody can see, which is precisely what 7.8 refused.
      */
      const daemon = fakeDaemon({
        start: vi.fn(async () => {
          throw new Error("the engine exited immediately");
        }),
      });
      const { seen } = mountHook(daemon, { autoStart: true, pollIntervalMs: 5 });
      await flush();
      expect(daemon.start).toHaveBeenCalledTimes(1);

      // Several further poll ticks, each producing the very state that triggered the first attempt.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      await flush();
      expect(daemon.start).toHaveBeenCalledTimes(1);
      // And the reader is left looking at the failure, with the manual Start still on offer.
      expect(seen.current?.status?.state).not.toBe("running");
    });

    it("does not start a second daemon when one dies while the app is open", async () => {
      // Running at boot, gone by a later poll. 7.8 says report it and stop there; the latch is what
      // keeps the automatic start from overriding that.
      let answer: DaemonStatus = runningStatus();
      const daemon = fakeDaemon({ status: vi.fn(async () => answer) });
      const { seen } = mountHook(daemon, { autoStart: true, pollIntervalMs: 5 });
      await flush();
      expect(daemon.start).not.toHaveBeenCalled();

      answer = STOPPED;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
      });
      await flush();
      expect(daemon.start).not.toHaveBeenCalled();
      expect(seen.current?.status?.state).toBe("stopped");
    });
  });

  describe("autoRestart (#1368)", () => {
    const DIED: DaemonStatus = { ...STOPPED, uncleanExit: true };

    async function tick(ms = 30): Promise<void> {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
      await flush();
    }

    it("starts a daemon that was running and died, once, and says so", async () => {
      let answer: DaemonStatus = runningStatus();
      const daemon = fakeDaemon({
        status: vi.fn(async () => answer),
        start: vi.fn(async () => { answer = runningStatus(); return answer; }),
      });
      const { seen } = mountHook(daemon, { autoRestart: true, pollIntervalMs: 5 });
      await flush();
      expect(daemon.start).not.toHaveBeenCalled();

      answer = DIED;
      await tick();
      expect(daemon.start).toHaveBeenCalledTimes(1);
      expect(seen.current?.autoRestart?.kind).toBe("restarted");

      // Running again and staying up: nothing further fires.
      await tick();
      expect(daemon.start).toHaveBeenCalledTimes(1);
      act(() => seen.current?.dismissAutoRestart());
      expect(seen.current?.autoRestart).toBeNull();
    });

    it("does not restart a daemon the reader stopped", async () => {
      let answer: DaemonStatus = runningStatus();
      const daemon = fakeDaemon({
        status: vi.fn(async () => answer),
        stop: vi.fn(async () => { answer = STOPPED; return answer; }),
      });
      const { seen } = mountHook(daemon, { autoRestart: true, pollIntervalMs: 5 });
      await flush();
      act(() => seen.current?.stop());
      await tick();
      expect(daemon.start).not.toHaveBeenCalled();
      expect(seen.current?.status?.state).toBe("stopped");
      expect(seen.current?.autoRestart).toBeNull();
    });

    it("does not restart a daemon stopped cleanly from elsewhere", async () => {
      let answer: DaemonStatus = runningStatus();
      const daemon = fakeDaemon({ status: vi.fn(async () => answer) });
      mountHook(daemon, { autoRestart: true, pollIntervalMs: 5 });
      await flush();
      answer = STOPPED;
      await tick();
      expect(daemon.start).not.toHaveBeenCalled();
    });

    it("never restarts an unresponsive daemon by itself", async () => {
      let answer: DaemonStatus = runningStatus();
      const daemon = fakeDaemon({ status: vi.fn(async () => answer) });
      mountHook(daemon, { autoRestart: true, pollIntervalMs: 5 });
      await flush();
      answer = { state: "failed", url: URL, error: { kind: "unresponsive", message: "not responding" } };
      await tick();
      expect(daemon.start).not.toHaveBeenCalled();
      expect(daemon.stop).not.toHaveBeenCalled();
    });

    it("gives up after the limit and leaves the daemon down, visibly", async () => {
      let answer: DaemonStatus = runningStatus();
      const daemon = fakeDaemon({
        status: vi.fn(async () => answer),
        start: vi.fn(async () => { answer = runningStatus(); return answer; }),
      });
      const { seen } = mountHook(daemon, { autoRestart: true, pollIntervalMs: 5 });
      await flush();
      for (let death = 0; death < 4; death += 1) {
        answer = DIED;
        await tick();
        await tick();
      }
      expect(daemon.start).toHaveBeenCalledTimes(3);
      expect(seen.current?.autoRestart?.kind).toBe("gave-up");
    });
  });
});
