import { builtinProviderManifest } from "@cadre/protocol";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import { ProvidersSection } from "./ProvidersSection.js";

it.each(["claude", "codex", "gemini"] as const)("shows only the disabled %s plugin and enables it through the daemon", async (vendor) => {
  const store = createSessionStore();
  store.getState().setMachines([{ machineId: "m1", name: "Studio", online: true, capabilities: [vendor], lastSeenAt: "2026-11-05T00:00:00Z" }]);
  const plugin = { manifest: builtinProviderManifest(vendor), enabled: false };
  store.getState().setMachinePlugins("m1", [plugin], true);
  const controller = {
    readMachineProviders: vi.fn(async () => ({ providers: [], models: [], harvest: [] })),
    setMachinePluginEnabled: vi.fn(async () => {
      act(() => store.getState().setMachinePlugins("m1", [{ ...plugin, enabled: true }], true));
    }),
  } as unknown as Controller;
  render(<AppProvider value={{ store, controller }}><ProvidersSection machineId="m1" machineName="Studio" vendor={vendor} /></AppProvider>);
  expect(screen.getByText(/plugin is turned off/)).toBeTruthy();
  expect(screen.queryByTestId("provider-settings")).toBeNull();
  expect(controller.readMachineProviders).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Enable" }));
  expect(controller.setMachinePluginEnabled).toHaveBeenCalledWith("m1", `cadre.${vendor}`, true);
  expect(await screen.findByTestId("provider-settings")).toBeTruthy();
});
