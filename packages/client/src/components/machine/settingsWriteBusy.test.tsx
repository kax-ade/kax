import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { LocalDaemonContext } from "../../daemon/context.js";
import { INERT_LOCAL_DAEMON, type LocalDaemonControls } from "../../daemon/useLocalDaemon.js";
import { AppProvider } from "../../react/context.js";
import type { PromptEnhancementSnapshot } from "../../store/context.js";
import type { Controller, MachineComputerUseSnapshot } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { MachineSettingsPage } from "../workspacePages/MachineSettingsPage.js";
import type { MachineSettingsSection } from "./sections.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}

function setup(section: MachineSettingsSection) {
  const store = createSessionStore();
  store.getState().setMachines(
    [{ machineId: "local", name: "Studio", online: true, capabilities: [], lastSeenAt: "2026-09-27T00:00:00.000Z" }],
    "local",
  );
  function page(controller: Controller, status: LocalDaemonControls["status"] = null) {
    return (
      <AppProvider value={{ store, controller }}>
        <LocalDaemonContext.Provider value={{ ...INERT_LOCAL_DAEMON, status }}>
          <MachineSettingsPage route={{ page: "machine", machineId: "local", machineName: "Studio", section, nonce: 1 }} />
        </LocalDaemonContext.Provider>
      </AppProvider>
    );
  }
  return { page, store };
}

describe("machine settings writes during a refresh", () => {
  it("unlocks the default machine name after the daemon status triggers another read", async () => {
    const user = userEvent.setup();
    const { page } = setup("general");
    const before = { name: "Studio", hostname: "STUDIO-HOST", version: "v1" };
    const refreshed = { ...before, name: "From refresh", version: "v2" };
    const write = deferred<typeof before>();
    const controller = {
      readMachineName: vi.fn().mockResolvedValueOnce(before).mockResolvedValueOnce(refreshed),
      writeMachineName: vi.fn(() => write.promise),
    } as unknown as Controller;
    const view = render(page(controller));
    const field = await screen.findByLabelText<HTMLInputElement>("default machine name");
    await user.type(field, " renamed");
    await user.click(screen.getByRole("button", { name: "save default machine name" }));
    expect(controller.writeMachineName).toHaveBeenCalledWith("local", "Studio renamed", "v1");

    view.rerender(page(controller, { state: "stopped", url: "ws://127.0.0.1:7878" }));
    const afterRefresh = await screen.findByDisplayValue<HTMLInputElement>("From refresh");
    expect(afterRefresh.disabled).toBe(true);

    await act(async () => write.resolve({ ...before, name: "From write" }));
    expect(afterRefresh.disabled).toBe(false);
    expect(afterRefresh.value).toBe("From refresh");
  });

  it("unlocks computer use after the controller refreshes its snapshot", async () => {
    const user = userEvent.setup();
    const { page } = setup("computerUse");
    const before: MachineComputerUseSnapshot = {
      resolution: { driver: null, error: null, managedVersion: "0.38.0", installPath: null, unsupported: null, permissions: null },
      enabled: true,
      installing: false,
      active: false,
    };
    const refreshed = { ...before, enabled: false };
    const write = deferred<MachineComputerUseSnapshot>();
    const controller = {
      readMachineComputerUse: vi.fn(async () => before),
      writeMachineComputerUse: vi.fn(() => write.promise),
    } as unknown as Controller;
    const view = render(page(controller));
    const toggle = await screen.findByRole<HTMLButtonElement>("switch", { name: "give agents computer use" });
    await user.click(toggle);
    expect(controller.writeMachineComputerUse).toHaveBeenCalledWith("local", false);

    await act(async () => view.rerender(page({
      ...controller,
      readMachineComputerUse: async () => refreshed,
    })));
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.disabled).toBe(true);

    await act(async () => write.resolve(before));
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.disabled).toBe(false);
  });

  it("unlocks prompt enhancement after the controller refreshes its snapshot", async () => {
    const user = userEvent.setup();
    const { page, store } = setup("promptEnhancement");
    const before: PromptEnhancementSnapshot = { settings: { enabled: false }, version: "v1", ready: false };
    const refreshed = { ...before, version: "v2" };
    const write = deferred<PromptEnhancementSnapshot>();
    const file = (snapshot: PromptEnhancementSnapshot) => {
      store.getState().setMachinePromptEnhancement("local", snapshot);
      return snapshot;
    };
    const controller = {
      readPromptEnhancement: vi.fn(async () => file(before)),
      writePromptEnhancement: vi.fn(() => write.promise),
    } as unknown as Controller;
    const view = render(page(controller));
    const toggle = await screen.findByRole<HTMLButtonElement>("switch", { name: "offer enhance prompt" });
    await user.click(toggle);
    const save = screen.getByRole<HTMLButtonElement>("button", { name: "save prompt enhancement settings" });
    await user.click(save);
    expect(controller.writePromptEnhancement).toHaveBeenCalledWith("local", { enabled: true, vendor: "claude" }, "v1");

    await act(async () => view.rerender(page({
      ...controller,
      readPromptEnhancement: async () => file(refreshed),
    })));
    expect(save.disabled).toBe(true);

    await act(async () => write.resolve(before));
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(save.disabled).toBe(false);
  });
});
