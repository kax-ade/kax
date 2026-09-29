import type { MachineProvider } from "@cadre/protocol";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller, MachineProvidersSnapshot } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { ProvidersSection } from "./ProvidersSection.js";

/** #1034: Claude's subagent progress summaries are a per-machine switch, off by default. */

function snapshot(progressSummaries: boolean | undefined): MachineProvidersSnapshot {
  const claude: MachineProvider = {
    vendor: "claude",
    mode: "cli",
    profiles: [],
    executable: { path: "/usr/local/bin/claude", version: "2.1.280", method: "auto", state: "ok", configVersion: "e-1" },
    ...(progressSummaries === undefined ? {} : { progressSummaries }),
  };
  return {
    providers: [claude, { vendor: "codex", mode: "cli", profiles: [] }],
    models: [],
    harvest: [{ vendor: "claude", outcome: "ok" }],
    modelVersions: [],
    providerVersions: [],
    modelDefaults: [],
  };
}

function mount(controller: Controller) {
  const store = createSessionStore();
  store.getState().setMachines([
    { machineId: "m-1", name: "Studio", online: true, capabilities: [], lastSeenAt: "2026-09-28T00:00:00.000Z" },
  ]);
  render(
    <AppProvider value={{ store, controller }}>
      <ProvidersSection machineId="m-1" machineName="Studio" vendor="claude" />
    </AppProvider>,
  );
}

function controllerWith(first: boolean | undefined, over: Partial<Controller> = {}): Controller {
  return {
    readMachineProviders: vi.fn(async () => snapshot(first)),
    writeMachineProviders: vi.fn(async () => snapshot(first)),
    writeMachineProviderExecutable: vi.fn(async () => snapshot(first)),
    refreshMachineModels: vi.fn(async () => ({ models: [], modelVersions: [], modelDefaults: [] })),
    ...over,
  } as unknown as Controller;
}

describe("ProvidersSection - subagent progress summaries", () => {
  it("shows the switch off, and turning it on writes the machine setting", async () => {
    const write = vi.fn(async () => snapshot(true));
    mount(controllerWith(false, { writeMachineProviderProgressSummaries: write }));
    const toggle = await screen.findByRole("switch", { name: "Subagent progress summaries" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await userEvent.click(toggle);
    await waitFor(() => expect(write).toHaveBeenCalledWith("m-1", "claude", true));
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
  });

  it("offers no switch when the daemon does not describe the setting", async () => {
    mount(controllerWith(undefined, { writeMachineProviderProgressSummaries: vi.fn() }));
    await screen.findByText("Executable / CLI");
    expect(screen.queryByRole("switch", { name: "Subagent progress summaries" })).toBeNull();
  });
});
