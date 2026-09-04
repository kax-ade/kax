import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { NodeRuntimeResolutionMsg } from "@cadre/protocol";
import { LocalDaemonProvider } from "../../daemon/context.js";
import type { LocalDaemon } from "../../platform/localDaemon.js";
import { AppProvider } from "../../react/context.js";
import type { Controller, MachineNodeSnapshot } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { NodeRuntimeSettings } from "./NodeRuntimeSettings.js";

/**
 * Settings › Connection › Node runtime. What is pinned: the three resolutions a reader meets (a
 * system Node in use, nothing found, a configured path that does not work) each say the right
 * thing; Save carries the CAS token and spells an empty box as `null`; Download is offered only
 * when the managed runtime is not what is running, and reports the daemon's refusal verbatim; and
 * the section does not exist without a local daemon.
 */

const NOTHING: NodeRuntimeResolutionMsg = {
  node: null,
  configured: null,
  system: null,
  systemError: "no `node` on PATH",
  managed: null,
  managedVersion: "22.12.0",
  minimumMajor: 22,
};

const SYSTEM: NodeRuntimeResolutionMsg = {
  ...NOTHING,
  node: { path: "/opt/homebrew/bin/node", version: "22.12.0", source: "system" },
  system: { path: "/opt/homebrew/bin/node", version: "22.12.0", source: "system" },
  systemError: null,
};

const BROKEN_CONFIGURED: NodeRuntimeResolutionMsg = {
  ...SYSTEM,
  configured: { path: "/old/nvm/node", version: null, error: "is Node v18.20.4; v22 or newer is needed" },
};

const MANAGED: NodeRuntimeResolutionMsg = {
  ...NOTHING,
  node: { path: "/home/me/.cadre/node/node-v22.12.0-linux-x64/bin/node", version: "22.12.0", source: "managed" },
  managed: { path: "/home/me/.cadre/node/node-v22.12.0-linux-x64/bin/node", version: "22.12.0", source: "managed" },
};

const snapshot = (resolution: NodeRuntimeResolutionMsg, version = "v1"): MachineNodeSnapshot => ({ resolution, version, installing: false });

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
  store.getState().setMachines([
    { machineId: "local", name: "This machine", online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" },
  ], "local");
  const controller = {
    readMachineNode: vi.fn(async () => snapshot(SYSTEM)),
    writeMachineNode: vi.fn(async () => snapshot(SYSTEM, "v2")),
    installMachineNode: vi.fn(async () => snapshot(MANAGED, "v1")),
    ...overrides,
  } as unknown as Controller;
  render(
    <AppProvider value={{ store, controller }}>
      <LocalDaemonProvider daemon={daemon} onRunning={() => {}}>
        <NodeRuntimeSettings />
      </LocalDaemonProvider>
    </AppProvider>,
  );
  return controller;
}

const status = async () => screen.findByTestId("node-runtime-status");
const field = async () => (await screen.findByLabelText("node path")) as HTMLInputElement;

describe("the Node runtime section", () => {
  it("says which Node is in use and where it came from", async () => {
    mount();
    expect((await status()).textContent).toBe("Using the system Node v22.12.0 at /opt/homebrew/bin/node");
    // A system Node in use: the download is a spare, still offered; nothing to clear.
    expect((await screen.findByLabelText("download node runtime")).textContent).toBe("Download Node v22.12.0 (about 30 MB)");
    expect(screen.queryByLabelText("clear node path")).toBeNull();
  });

  /*
    **The evidence lines are awaited, like every other assertion in this file.**

    They were `getByText`, and they were the only *synchronous* content assertions here after an
    async read -- `status()`, `field()` and the `Saved.` check all use `findBy*`. That inconsistency
    reddened `main`: the second case below failed the `node` job on 399cd44e with "Unable to find an
    element with the text: The configured path ...", while the file passed alone every time, which is
    the signature of a race rather than of a missing line.

    Why the first assertion can pass while the next one fails is worth stating, because it is not
    obvious: `status()` is a `findByTestId` and the section renders `null` until the read resolves,
    so reaching it at all proves the resolved snapshot rendered *once*. It does not pin the DOM
    still. The section re-renders whenever the store's own `nodeRuntime` row moves under it (see
    `NodeRuntimeSettings`' second effect, which re-reads when the row and the snapshot disagree), and
    a `getByText` that runs between the two commits sees a list that is momentarily rebuilt.

    Awaiting removes the assumption instead of widening a timeout. It weakens nothing: a line that
    never appears still fails the case, and fails it saying the same thing.
  */
  it("says that nothing was found, and what the daemon saw on PATH", async () => {
    mount({ readMachineNode: vi.fn(async () => snapshot(NOTHING)) });
    expect((await status()).textContent).toBe("Node.js was not found on this machine.");
    expect(await screen.findByText("On PATH: no `node` on PATH")).toBeDefined();
  });

  it("names a configured path that cannot be used, and shows what runs instead", async () => {
    mount({ readMachineNode: vi.fn(async () => snapshot(BROKEN_CONFIGURED)) });
    expect((await status()).textContent).toBe("Using the system Node v22.12.0 at /opt/homebrew/bin/node");
    expect(
      await screen.findByText(
        "The configured path /old/nvm/node cannot be used: is Node v18.20.4; v22 or newer is needed",
      ),
    ).toBeDefined();
    expect((await field()).value).toBe("/old/nvm/node");
    expect(await screen.findByLabelText("clear node path")).toBeDefined();
  });

  it("saves the typed path with the token from the read, and spells an empty box as null", async () => {
    const user = userEvent.setup();
    const controller = mount();
    await user.type(await field(), "/usr/local/bin/node");
    await waitFor(() => { expect((screen.getByLabelText("node path") as HTMLInputElement).value).toBe("/usr/local/bin/node"); });
    await user.click(screen.getByLabelText("save node path"));
    expect(controller.writeMachineNode).toHaveBeenCalledWith("local", "/usr/local/bin/node", "v1");
    expect(await screen.findByText("Saved.")).toBeDefined();

    // The answer's token is the one the next edit carries.
    await user.clear(await field());
    await user.click(screen.getByLabelText("save node path"));
    expect(controller.writeMachineNode).toHaveBeenLastCalledWith("local", null, "v2");
  });

  it("downloads on request, then shows the managed Node in use and offers no second download", async () => {
    const user = userEvent.setup();
    const controller = mount({ readMachineNode: vi.fn(async () => snapshot(NOTHING)) });
    await user.click(await screen.findByLabelText("download node runtime"));
    expect(controller.installMachineNode).toHaveBeenCalledWith("local");
    await waitFor(() => {
      expect(screen.getByTestId("node-runtime-status").textContent)
        .toBe("Using the downloaded Node v22.12.0 at /home/me/.cadre/node/node-v22.12.0-linux-x64/bin/node");
    });
    expect(screen.getByText("Downloaded Node v22.12.0.")).toBeDefined();
    expect(screen.queryByLabelText("download node runtime")).toBeNull();
  });

  it("reports the daemon's refusal of a download verbatim", async () => {
    const user = userEvent.setup();
    mount({
      readMachineNode: vi.fn(async () => snapshot(NOTHING)),
      installMachineNode: vi.fn(async () => { throw new Error("Node.js could not be installed: node-v22.12.0-linux-x64.tar.gz did not match its published SHA-256"); }),
    });
    await user.click(await screen.findByLabelText("download node runtime"));
    expect((await screen.findByLabelText("node runtime error")).textContent)
      .toContain("did not match its published SHA-256");
    // Still offered: a failed download is a reason to try again, not to hide the button.
    expect((screen.getByLabelText("download node runtime") as HTMLButtonElement).disabled).toBe(false);
  });

  /**
   * Another window installed or chose a Node: the daemon broadcast the new resolution and the
   * controller wrote it onto the machine row. This window's section must not go on showing the
   * old one -- and it re-reads rather than adopting the row, because the row has no CAS token.
   */
  it("reads again when the machine row's resolution moves under it", async () => {
    const reads = vi.fn(async () => snapshot(NOTHING));
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "local", name: "This machine", online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" },
    ], "local");
    render(
      <AppProvider value={{ store, controller: { readMachineNode: reads } as unknown as Controller }}>
        <LocalDaemonProvider daemon={daemonStub()} onRunning={() => {}}>
          <NodeRuntimeSettings />
        </LocalDaemonProvider>
      </AppProvider>,
    );
    expect((await status()).textContent).toBe("Node.js was not found on this machine.");
    // Let the daemon status poll settle: its `undefined -> running` edge re-reads too, as the
    // machine-name field's does, and that read is not the one under test.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const before = reads.mock.calls.length;

    // The same resolution landing on the row is not news.
    act(() => store.getState().setMachineNodeRuntime("local", { ...NOTHING }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reads.mock.calls.length).toBe(before);

    // A different one is: the section asks again and shows what came back.
    reads.mockImplementation(async () => snapshot(MANAGED, "v2"));
    act(() => store.getState().setMachineNodeRuntime("local", MANAGED));
    await waitFor(() => { expect(reads.mock.calls.length).toBe(before + 1); });
    await waitFor(() => {
      expect(screen.getByTestId("node-runtime-status").textContent)
        .toBe("Using the downloaded Node v22.12.0 at /home/me/.cadre/node/node-v22.12.0-linux-x64/bin/node");
    });
  });

  /**
   * A remote machine's runtime, from its Machine Settings page: the same section, asking that
   * machine's daemon, with the controls offered only to a viewer the relay says may manage it. No
   * local daemon is involved -- and none is required.
   */
  function mountRemote(manage: boolean) {
    const store = createSessionStore();
    const server = { serverId: "https://relay.example#u-1", relayUrl: "https://relay.example", userId: "u-1", publicKey: "p", secretKey: "s", displayName: "Ada" };
    store.getState().addServer(server);
    store.getState().ensureContextForServer(server);
    store.getState().setActiveScope({ contextId: server.serverId });
    store.getState().setMachines([
      { machineId: "m-far", name: "Far box", online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" },
    ], server.serverId);
    store.getState().setMachineAccess([{ machineId: "m-far", permission: "write", manage }], server.serverId);
    const controller = {
      readMachineNode: vi.fn(async () => snapshot(NOTHING)),
      writeMachineNode: vi.fn(async () => snapshot(NOTHING, "v2")),
      installMachineNode: vi.fn(async () => snapshot(MANAGED)),
    } as unknown as Controller;
    render(
      <AppProvider value={{ store, controller }}>
        <LocalDaemonProvider daemon={null} onRunning={() => {}}>
          <NodeRuntimeSettings machineId="m-far" />
        </LocalDaemonProvider>
      </AppProvider>,
    );
    return controller;
  }

  it("asks a remote machine's daemon, with no local daemon at all, and offers the controls to a manager", async () => {
    const user = userEvent.setup();
    const controller = mountRemote(true);
    expect((await status()).textContent).toBe("Node.js was not found on this machine.");
    expect(controller.readMachineNode).toHaveBeenCalledWith("m-far");
    await user.click(screen.getByLabelText("download node runtime"));
    expect(controller.installMachineNode).toHaveBeenCalledWith("m-far");
  });

  it("shows a remote machine's runtime read-only to a viewer who may not manage it", async () => {
    mountRemote(false);
    expect((await status()).textContent).toBe("Node.js was not found on this machine.");
    expect((screen.getByLabelText("node path") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText("save node path") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("download node runtime") as HTMLButtonElement).disabled).toBe(true);
  });

  it("renders nothing without a local daemon, or while the daemon has not answered", async () => {
    mount({}, null);
    expect(screen.queryByTestId("node-runtime-settings")).toBeNull();
  });
});
