import type { MachineProvider, ProviderExecutable } from "@cadre/protocol";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { LocalDaemonContext } from "../../daemon/context.js";
import { INERT_LOCAL_DAEMON, type LocalDaemonControls } from "../../daemon/useLocalDaemon.js";
import type { DaemonStatus } from "../../platform/localDaemon.js";
import { AppProvider } from "../../react/context.js";
import type { Controller, MachineProvidersSnapshot } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { ProvidersSection } from "./ProvidersSection.js";

/**
 * **The variable method's "restart the daemon" link.**
 *
 * The variable is read from the daemon's environment when it starts, so a restart is the step that
 * makes a change take effect. What this pins: the link is offered only for the daemon this app can
 * actually restart — this machine's own, running — it confirms before ending sessions, and the page
 * re-reads when a new daemon boot answers.
 */

const UNSET: ProviderExecutable = {
  method: "env",
  envVar: "CADRE_CLAUDE_PATH",
  state: "missing",
  detail: "CADRE_CLAUDE_PATH is not set in the CADRE daemon's environment",
  configVersion: "exec-1",
};

function snapshot(executable: ProviderExecutable): MachineProvidersSnapshot {
  const providers: MachineProvider[] = [
    { vendor: "claude", mode: "cli", profiles: [], executable },
    { vendor: "codex", mode: "cli", profiles: [] },
    { vendor: "gemini", mode: "cli", profiles: [] },
  ];
  return {
    providers,
    models: [],
    harvest: [{ vendor: "claude", outcome: "ok" }],
    modelVersions: [],
    providerVersions: [],
    modelDefaults: [],
  };
}

function running(nonce: string, activeSessions?: number): DaemonStatus {
  return {
    state: "running",
    url: "ws://127.0.0.1:7878",
    canStop: true,
    info: {
      pid: 1,
      port: 7878,
      stateDir: "/home/ada/.cadre",
      logFile: "/home/ada/.cadre/logs/daemon.log",
      startedBy: "app",
      nonce,
      cadreVersion: "0.2.0",
      protocolVersion: "0.1.0",
      nodeVersion: "none",
      capabilities: ["claude"],
      ...(activeSessions === undefined ? {} : { activeSessions }),
    },
  };
}

function daemonControls(over: Partial<LocalDaemonControls> = {}): LocalDaemonControls {
  return { ...INERT_LOCAL_DAEMON, available: true, status: running("boot-1", 2), restart: vi.fn(), ...over };
}

function controllerFor(read: () => Promise<MachineProvidersSnapshot>): Controller {
  return {
    readMachineProviders: vi.fn(read),
    writeMachineProviders: vi.fn(read),
    writeMachineProviderExecutable: vi.fn(read),
    refreshMachineModels: vi.fn(async () => ({ models: [], modelVersions: [], modelDefaults: [] })),
  } as unknown as Controller;
}

/** `machineId` is the page's machine; the local roster always holds `m-1`, this box. */
function mount(controller: Controller, daemon: LocalDaemonControls, machineId = "m-1") {
  const store = createSessionStore();
  store.getState().setMachines([
    { machineId: "m-1", name: "Studio", online: true, capabilities: [], lastSeenAt: "2026-08-27T00:00:00.000Z" },
  ]);
  const tree = (controls: LocalDaemonControls) => (
    <AppProvider value={{ store, controller }}>
      <LocalDaemonContext.Provider value={controls}>
        <ProvidersSection machineId={machineId} machineName="Studio" vendor="claude" />
      </LocalDaemonContext.Provider>
    </AppProvider>
  );
  const view = render(tree(daemon));
  return { rerender: (controls: LocalDaemonControls) => view.rerender(tree(controls)), unmount: view.unmount };
}

describe("ProvidersSection - restarting the daemon from the variable method", () => {
  it("links the restart in the variable's description, and asks before ending sessions", async () => {
    const daemon = daemonControls();
    mount(controllerFor(async () => snapshot(UNSET)), daemon);
    const link = await screen.findByRole("button", { name: "restart the daemon" });
    // The unset sentence drops its own instruction, because the link below it is the instruction.
    expect(screen.getByText("CADRE_CLAUDE_PATH is not set for the daemon.")).toBeTruthy();
    expect(screen.getByText(/after setting or changing it/)).toBeTruthy();

    await userEvent.click(link);
    expect(daemon.restart).not.toHaveBeenCalled();
    expect(screen.getByText("Restarting ends the 2 sessions running on this machine.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Restart daemon" }));
    expect(daemon.restart).toHaveBeenCalledTimes(1);
  });

  it("can be backed out of without restarting anything", async () => {
    const daemon = daemonControls({ status: running("boot-1", 0) });
    mount(controllerFor(async () => snapshot(UNSET)), daemon);
    await userEvent.click(await screen.findByRole("button", { name: "restart the daemon" }));
    // A reported zero is still confirmed: it is up to one status poll old.
    expect(screen.getByText("No sessions are running, so nothing will be interrupted.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("button", { name: "Restart daemon" })).toBeNull();
    expect(daemon.restart).not.toHaveBeenCalled();
  });

  it("is not offered on another machine's page, whose daemon this app cannot restart", async () => {
    mount(controllerFor(async () => snapshot(UNSET)), daemonControls(), "m-remote");
    expect(await screen.findByText(/Set it and restart the daemon to use this/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "restart the daemon" })).toBeNull();
  });

  it("is not offered when no daemon is running here", async () => {
    mount(
      controllerFor(async () => snapshot(UNSET)),
      daemonControls({ status: { state: "stopped", url: "ws://127.0.0.1:7878" } }),
    );
    expect(await screen.findByText(/Set it and restart the daemon to use this/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "restart the daemon" })).toBeNull();
  });

  it("says the app needs the variable too, since the app is what starts the daemon", async () => {
    mount(controllerFor(async () => snapshot(UNSET)), daemonControls());
    expect(await screen.findByText(/The CADRE app must have it too/)).toBeTruthy();
  });

  it("is not offered on the web build, which has no local daemon to manage", async () => {
    mount(controllerFor(async () => snapshot(UNSET)), daemonControls({ available: false }));
    expect(await screen.findByText(/Set it and restart the daemon to use this/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "restart the daemon" })).toBeNull();
  });

  it("stays on the page while its own restart is in flight, even as the daemon stops", async () => {
    // Mid-restart the daemon is briefly not running. Dropping the line then would read as a failure.
    mount(
      controllerFor(async () => snapshot(UNSET)),
      daemonControls({ busy: "restart", status: { state: "starting", url: "ws://127.0.0.1:7878" } }),
    );
    expect(await screen.findByText("Restarting the daemon…")).toBeTruthy();
    expect(screen.getByText("CADRE_CLAUDE_PATH is not set for the daemon.")).toBeTruthy();
    expect(screen.queryByText(/Set it and restart the daemon to use this/)).toBeNull();
  });

  it("closes an open confirmation when the daemon is restarted from somewhere else", async () => {
    const view = mount(controllerFor(async () => snapshot(UNSET)), daemonControls());
    await userEvent.click(await screen.findByRole("button", { name: "restart the daemon" }));
    expect(screen.getByRole("button", { name: "Restart daemon" })).toBeTruthy();
    view.rerender(daemonControls({ status: running("boot-2", 0) }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Restart daemon" })).toBeNull());
  });

  it("returns focus to the link when the confirmation is cancelled", async () => {
    mount(controllerFor(async () => snapshot(UNSET)), daemonControls());
    const link = await screen.findByRole("button", { name: "restart the daemon" });
    await userEvent.click(link);
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(link);
  });

  it("does not re-read for the first boot it sees, only for a change of boot", async () => {
    // The status poll answers after mount, so `undefined` then `boot-1` is the ordinary start.
    const read = vi.fn(async () => snapshot(UNSET));
    const view = mount(controllerFor(read), daemonControls({ status: null }));
    await screen.findByText(/CADRE_CLAUDE_PATH is not set for the daemon/);
    view.rerender(daemonControls());
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("re-reads across the real sequence: running, stopped while it restarts, running again", async () => {
    const set = { ...UNSET, envValue: "/opt/claude/bin/claude", path: "/opt/claude/bin/claude", state: "ok" as const };
    const read = vi
      .fn<[], Promise<MachineProvidersSnapshot>>()
      .mockResolvedValueOnce(snapshot(UNSET))
      .mockResolvedValue(snapshot(set));
    const view = mount(controllerFor(read), daemonControls());
    await screen.findByText("CADRE_CLAUDE_PATH is not set for the daemon.");
    view.rerender(daemonControls({ busy: "restart", status: { state: "starting", url: "ws://127.0.0.1:7878" } }));
    view.rerender(daemonControls({ status: running("boot-2", 0) }));
    expect(await screen.findByText("CADRE_CLAUDE_PATH is /opt/claude/bin/claude.", {}, { timeout: 3000 })).toBeTruthy();
  });

  it("retries the re-read while the connection to the new daemon is still coming up", async () => {
    // The nonce can arrive before the transport does, and a read with no connection rejects.
    const set = { ...UNSET, envValue: "/opt/claude/bin/claude", path: "/opt/claude/bin/claude", state: "ok" as const };
    const read = vi
      .fn<[], Promise<MachineProvidersSnapshot>>()
      .mockResolvedValueOnce(snapshot(UNSET))
      .mockRejectedValueOnce(new Error("machine.providers.read was not sent: no connection to this machine"))
      .mockRejectedValueOnce(new Error("machine.providers.read was not sent: no connection to this machine"))
      .mockResolvedValue(snapshot(set));
    const view = mount(controllerFor(read), daemonControls());
    await screen.findByText("CADRE_CLAUDE_PATH is not set for the daemon.");
    view.rerender(daemonControls({ status: running("boot-2", 0) }));
    expect(await screen.findByText("CADRE_CLAUDE_PATH is /opt/claude/bin/claude.", {}, { timeout: 4000 })).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("ignores this machine's daemon restarting while it shows another machine", async () => {
    const read = vi.fn(async () => snapshot(UNSET));
    const view = mount(controllerFor(read), daemonControls(), "m-remote");
    await screen.findByText(/Set it and restart the daemon to use this/);
    view.rerender(daemonControls({ status: running("boot-2", 0) }));
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not retry a restart read that rejects after unmount", async () => {
    let rejectRead!: (error: Error) => void;
    const pendingRead = new Promise<MachineProvidersSnapshot>((_, reject) => { rejectRead = reject; });
    const read = vi.fn(async () => snapshot(UNSET)).mockImplementationOnce(async () => snapshot(UNSET))
      .mockImplementationOnce(() => pendingRead);
    const view = mount(controllerFor(read), daemonControls());
    await screen.findByText("CADRE_CLAUDE_PATH is not set for the daemon.");

    vi.useFakeTimers();
    try {
      view.rerender(daemonControls({ status: running("boot-2", 0) }));
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(read).toHaveBeenCalledTimes(2);
      view.unmount();
      await act(async () => {
        rejectRead(new Error("daemon still reconnecting"));
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-reads the page when the daemon comes back as a new boot", async () => {
    const set = { ...UNSET, envValue: "/opt/claude/bin/claude", path: "/opt/claude/bin/claude", state: "ok" as const };
    const read = vi
      .fn<[], Promise<MachineProvidersSnapshot>>()
      .mockResolvedValueOnce(snapshot(UNSET))
      .mockResolvedValue(snapshot(set));
    const view = mount(controllerFor(read), daemonControls());
    await screen.findByText("CADRE_CLAUDE_PATH is not set for the daemon.");
    expect(read).toHaveBeenCalledTimes(1);
    // The same boot re-rendered is not a restart.
    view.rerender(daemonControls());
    expect(read).toHaveBeenCalledTimes(1);
    view.rerender(daemonControls({ status: running("boot-2", 0) }));
    expect(await screen.findByText("CADRE_CLAUDE_PATH is /opt/claude/bin/claude.", {}, { timeout: 3000 })).toBeTruthy();
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  });
});
