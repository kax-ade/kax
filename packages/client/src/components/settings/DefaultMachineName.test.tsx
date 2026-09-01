import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { LocalDaemonProvider } from "../../daemon/context.js";
import type { LocalDaemon } from "../../platform/localDaemon.js";
import { AppProvider } from "../../react/context.js";
import type { Controller, MachineNameSnapshot } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { DefaultMachineName } from "./DefaultMachineName.js";

/**
 * **This box's own name** — the daemon-side default, edited from the app's settings.
 *
 * The behaviours pinned here are the two a reader could get wrong from the outside: an empty box is
 * `null` on the wire and not `""` (the daemon refuses a blank rather than reading it as a reset, so
 * conflating them would turn a deliberate clear into an error), and the field does not exist at all
 * where there is no local daemon to configure.
 */

const SNAPSHOT: MachineNameSnapshot = { name: null, hostname: "DESKTOP-4K7QH2", version: "v1" };

function daemonStub(): LocalDaemon {
  return {
    async paths() { return { nativeCli: "cadre", stateDir: "/state", isDev: false }; },
    async status() { return { state: "running" as const, url: "ws://127.0.0.1:7878", canStop: true }; },
    async start() { return { state: "running" as const, url: "ws://127.0.0.1:7878", canStop: true }; },
    async stop() { return { state: "stopped" as const, url: "ws://127.0.0.1:7878", canStart: true }; },
    async logs() { return ""; },
    async reveal() { /* nothing to reveal in a test */ },
  } as unknown as LocalDaemon;
}

function mount(overrides: Partial<Controller> = {}, daemon: LocalDaemon | null = daemonStub()) {
  const store = createSessionStore();
  // The local roster's single row is what the field addresses. `"local"` is the seed id a daemon
  // carries until `daemon.info.result` states a real one, and both are addressable.
  store.getState().setMachines([
    { machineId: "local", name: "This machine", online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" },
  ], "local");
  const controller = {
    readMachineName: vi.fn(async () => SNAPSHOT),
    writeMachineName: vi.fn(async () => SNAPSHOT),
    ...overrides,
  } as unknown as Controller;
  render(
    <AppProvider value={{ store, controller }}>
      <LocalDaemonProvider daemon={daemon} onRunning={() => {}}>
        <DefaultMachineName />
      </LocalDaemonProvider>
    </AppProvider>,
  );
  return controller;
}

const field = async () => (await screen.findByLabelText("default machine name")) as HTMLInputElement;

describe("the default machine name", () => {
  it("shows the machine's own hostname as the placeholder when nothing is configured", async () => {
    mount();
    // The machine's, not the reader's: on a remote box the reader's hostname is somebody else's.
    expect((await field()).placeholder).toBe("DESKTOP-4K7QH2");
    expect((await field()).value).toBe("");
  });

  it("saves the typed name with the token from the read", async () => {
    const user = userEvent.setup();
    const controller = mount({
      writeMachineName: vi.fn(async () => ({ name: "build box", hostname: "DESKTOP-4K7QH2", version: "v2" })),
    });

    await user.type(await field(), "build box");
    await user.click(screen.getByLabelText("save default machine name"));

    expect(controller.writeMachineName).toHaveBeenCalledWith("local", "build box", "v1");
    await waitFor(() => { expect(screen.getByText("Saved.")).toBeTruthy(); });
  });

  /**
   * The one that would be silently wrong: an empty box is a *clear*, and the daemon refuses `""`
   * outright — so sending the empty string would turn "stop steering" into an error the reader
   * cannot act on.
   */
  it("clears with null rather than an empty string", async () => {
    const user = userEvent.setup();
    const controller = mount({
      readMachineName: vi.fn(async () => ({ name: "build box", hostname: "DESKTOP-4K7QH2", version: "v1" })),
    });

    await waitFor(async () => { expect((await field()).value).toBe("build box"); });
    await user.clear(await field());
    await user.click(screen.getByLabelText("save default machine name"));

    expect(controller.writeMachineName).toHaveBeenCalledWith("local", null, "v1");
  });

  it("renders nothing where there is no local daemon to configure", () => {
    mount({}, null);
    expect(screen.queryByLabelText("default machine name")).toBeNull();
  });

  /**
   * A daemon too old to answer never resolves the read, and the field simply never appears. An
   * enabled box that saved nothing would be worse than no box.
   */
  it("renders nothing when the daemon cannot answer", async () => {
    mount({ readMachineName: vi.fn(async () => { throw new Error("timeout"); }) });
    await waitFor(() => { expect(screen.queryByLabelText("default machine name")).toBeNull(); });
  });

  it("reports a failed save rather than claiming success", async () => {
    const user = userEvent.setup();
    mount({ writeMachineName: vi.fn(async () => { throw new Error("disk full"); }) });

    await user.type(await field(), "build box");
    await user.click(screen.getByLabelText("save default machine name"));

    await waitFor(() => {
      expect((screen.getByLabelText("machine name error") as HTMLElement).textContent).toBe("disk full");
    });
    expect(screen.queryByText("Saved.")).toBeNull();
  });
});
