import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller, MachineComputerUseSnapshot } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { MachineSettingsPage } from "../workspacePages/MachineSettingsPage.js";
import { computerUseStatus } from "./ComputerUseSection.js";

/**
 * Machine settings › Computer use: what is installed, a download that happens only on a click, the
 * owner's on/off switch, and (macOS) the driver's two permissions.
 */

const RESOLUTION = {
  driver: null,
  error: "not installed",
  managedVersion: "0.38.0",
  installPath: "/Applications/CuaDriver.app",
  unsupported: null,
  permissions: null,
};
const NOT_INSTALLED: MachineComputerUseSnapshot = { resolution: RESOLUTION, enabled: true, installing: false, active: false };
const INSTALLED: MachineComputerUseSnapshot = {
  resolution: {
    ...RESOLUTION,
    driver: { path: "/Applications/CuaDriver.app/Contents/MacOS/cua-driver", version: "0.38.0" },
    error: null,
    permissions: { accessibility: "unknown", screenRecording: "unknown" },
  },
  enabled: true,
  installing: false,
  active: false,
};
const READY: MachineComputerUseSnapshot = {
  ...INSTALLED,
  resolution: { ...INSTALLED.resolution, permissions: { accessibility: "granted", screenRecording: "granted" } },
  active: true,
};

const RELAY_URL = "https://relay.example";
const SERVER_ID = `${RELAY_URL}#u-1`;
const RELAY_USER = {
  serverId: SERVER_ID,
  relayUrl: RELAY_URL,
  userId: "u-1",
  publicKey: "G7af/fGQIF/psdf3c1g5cCs1SE4C34M0BRRdm3hD8i4=",
  secretKey: "pRHfIGzbQgD//cScUO6v1LQnbO089qrZIQJtgwNrnxkbtp/98ZAgX+mx1/dzWDlwKzVITgLfgzQFFF2beEPyLg==",
  displayName: "Tester",
  relayOnly: true,
};

/** A machine reached over a relay, so the relay's `manage` verdict decides who may change it. */
function mount(options: { manage?: boolean; snapshot?: MachineComputerUseSnapshot; after?: MachineComputerUseSnapshot } = {}) {
  return mountWithStore(options).controller;
}

function mountWithStore(options: { manage?: boolean; snapshot?: MachineComputerUseSnapshot; after?: MachineComputerUseSnapshot } = {}) {
  const store = createSessionStore();
  store.getState().addServer(RELAY_USER);
  store.getState().ensureContextForServer(RELAY_USER);
  store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
  store.getState().setMachines(
    [{ machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-10-26T00:00:00.000Z" }],
    SERVER_ID,
  );
  store.getState().setMachineAccess([{ machineId: "m-1", permission: "write", manage: options.manage ?? true }], SERVER_ID);
  const after = options.after ?? READY;
  const controller = {
    readMachineComputerUse: vi.fn(async () => options.snapshot ?? NOT_INSTALLED),
    writeMachineComputerUse: vi.fn(async (_m: string, enabled: boolean) => ({ ...after, enabled, active: enabled && after.active })),
    installMachineComputerUse: vi.fn(async () => after),
    grantMachineComputerUse: vi.fn(async () => after),
  } as unknown as Controller;
  render(
    <AppProvider value={{ store, controller }}>
      <MachineSettingsPage route={{ page: "machine", machineId: "m-1", machineName: "Studio", section: "computerUse", nonce: 1 }} />
    </AppProvider>,
  );
  return { controller, store };
}

describe("Machine settings › Computer use", () => {
  it("says what the machine has, in the order a person fixes it", () => {
    expect(computerUseStatus(NOT_INSTALLED)).toBe("machine.computerUse.statusNotInstalled");
    expect(computerUseStatus({ ...NOT_INSTALLED, installing: true })).toBe("machine.computerUse.statusInstalling");
    expect(computerUseStatus(INSTALLED)).toBe("machine.computerUse.statusNeedsAccess");
    expect(computerUseStatus({ ...READY, enabled: false })).toBe("machine.computerUse.statusOff");
    expect(computerUseStatus(READY)).toBe("machine.computerUse.statusReady");
    expect(computerUseStatus({ ...NOT_INSTALLED, resolution: { ...RESOLUTION, unsupported: "Linux" } }))
      .toBe("machine.computerUse.statusUnsupported");
  });

  it("downloads only when asked, then shows the driver", async () => {
    const controller = mount({ after: INSTALLED });
    const download = await screen.findByRole("button", { name: "Download cua-driver 0.38.0" });
    expect(controller.installMachineComputerUse).not.toHaveBeenCalled();
    expect(screen.getByText(/Installs to \/Applications\/CuaDriver\.app/)).toBeTruthy();
    await userEvent.click(download);
    expect(controller.installMachineComputerUse).toHaveBeenCalledWith("m-1");
    expect(await screen.findByText("cua-driver 0.38.0")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Download cua-driver/ })).toBeNull();
    expect(screen.getByText("Waiting for access — grant it below")).toBeTruthy();
  });

  it("grants access and switches off through the machine", async () => {
    const controller = mount({ snapshot: INSTALLED });
    await userEvent.click(await screen.findByRole("button", { name: "Grant access" }));
    expect(controller.grantMachineComputerUse).toHaveBeenCalledWith("m-1");
    expect(await screen.findByText("On — new chats can use the screen")).toBeTruthy();
    expect(screen.getAllByText("Granted")).toHaveLength(2);

    await userEvent.click(screen.getByRole("switch", { name: "give agents computer use" }));
    expect(controller.writeMachineComputerUse).toHaveBeenCalledWith("m-1", false);
    expect(await screen.findByText("Off")).toBeTruthy();
  });

  it("follows another window's change, which arrives as a broadcast", async () => {
    const { store } = mountWithStore({ snapshot: INSTALLED });
    expect(await screen.findByText("Waiting for access — grant it below")).toBeTruthy();
    act(() => store.getState().setMachineComputerUse("m-1", { ...READY, enabled: false }));
    expect(await screen.findByText("Off")).toBeTruthy();
  });

  it("is the owner's alone: anyone else sees it disabled, with the reason", async () => {
    mount({ manage: false, snapshot: INSTALLED });
    expect(await screen.findByText("Only the machine's owner can change computer use.")).toBeTruthy();
    expect((screen.getByRole("switch", { name: "give agents computer use" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Grant access" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says when the machine cannot answer, and retries", async () => {
    const store = createSessionStore();
    store.getState().setMachines(
      [{ machineId: "m-1", name: "Studio", online: true, capabilities: [], lastSeenAt: "2026-10-26T00:00:00.000Z" }],
      "local",
    );
    const read = vi.fn().mockRejectedValueOnce(new Error("machine.computerUse.read m-1 timeout")).mockResolvedValue(READY);
    const controller = { readMachineComputerUse: read } as unknown as Controller;
    render(
      <AppProvider value={{ store, controller }}>
        <MachineSettingsPage route={{ page: "machine", machineId: "m-1", machineName: "Studio", section: "computerUse", nonce: 1 }} />
      </AppProvider>,
    );
    expect(await screen.findByText(/Its CADRE may be too old for computer use/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByText("On — new chats can use the screen")).toBeTruthy());
  });
});
