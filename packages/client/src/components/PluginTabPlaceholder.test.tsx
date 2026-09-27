import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { MachinePluginStateMsg } from "@cadre/protocol";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import { AppProvider } from "../react/context.js";
import { claudeSession, seedSession } from "../scenarios/seed.js";
import { PluginTabPlaceholder } from "./PluginTabPlaceholder.js";
import { setMachinePlugins as mirrorMachinePlugins, resetPluginRegistry } from "../workbench/pluginRegistry.js";

const open = vi.fn(async () => {});
vi.mock("../workbench/pluginPane.js", () => ({ registerPluginEditor: async () => ({ open, dispose() {} }) }));

const studio: MachinePluginStateMsg = {
  enabled: true,
  manifest: {
    id: "cadre.asset-studio", name: "2D Asset Studio", version: "1.0.0", engines: { cadre: "*" }, permissions: [], contributions: [
      { kind: "editor", id: "cadre.asset-studio.editor", title: "2D Asset Studio", entry: "cadre.asset-studio.html", scope: { min: "project", max: "session" } },
    ],
  },
};
const target = { pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor", machineId: "m1", workspacePath: "/game", sessionId: "s1", contextId: "local" };

function mount(state: Parameters<typeof PluginTabPlaceholder>[0]["state"], onClose = vi.fn()) {
  const store = createSessionStore();
  store.getState().setMachines([{ machineId: "m1", name: "Studio PC", online: true, capabilities: [], lastSeenAt: "" }]);
  store.getState().setMachinePlugins("m1", [studio], { supportedLevels: ["machine", "project", "session"] });
  store.getState().setPluginInstalled("cadre.asset-studio", true);
  mirrorMachinePlugins("m1", [studio]);
  store.getState().applyEvent({ type: "project.list.result", projects: [{ projectId: "p1", machineId: "m1", name: "Game", path: "/game", health: "ok",
    vcs: { kind: "none", config: {}, capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false }, refKind: "none" } }] });
  seedSession(store, claudeSession("s1", "/game", { machineId: "m1" }), { active: true });
  render(<AppProvider value={{ store, controller: {} as unknown as Controller }}>
    <PluginTabPlaceholder state={state} target={target} title="2D Asset Studio" onClose={onClose} />
  </AppProvider>);
  return { store, onClose };
}

afterEach(() => { open.mockClear(); resetPluginRegistry(); });

it("names the machine it waits for, as a status", () => {
  mount({ kind: "waiting", reason: "machine-offline" });
  expect(screen.getByRole("status").textContent).toContain("Waiting for Studio PC to come online.");
  expect(screen.getByRole("status").getAttribute("data-cadre-plugin-reason")).toBe("machine-offline");
  expect(screen.queryByRole("button", { name: /Reopen/ })).toBeNull();
});

it("blames the build, not the package, when the app ships no loader -- and the package when it names no document", () => {
  mount({ kind: "gone", reason: "no-loader" });
  expect(screen.getByRole("alert").textContent).toContain("This build of CADRE ships no plugin loader");
  expect(screen.getByRole("alert").getAttribute("data-cadre-plugin-reason")).toBe("no-loader");
});

it("a gone tab is an alert with a way out, and Close is the reader's", async () => {
  const { onClose } = mount({ kind: "gone", reason: "disabled" });
  expect(screen.getByRole("alert").textContent).toContain("2D Asset Studio is turned off on Studio PC.");
  expect(screen.getByRole("button", { name: "Open Plugin Store" })).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("offers to reopen an ended chat's tab for its directory, at the project level, and closes itself once that opened", async () => {
  const { onClose } = mount({ kind: "gone", reason: "session-ended" });
  await userEvent.click(screen.getByRole("button", { name: "Reopen for /game" }));
  await vi.waitFor(() => expect(open).toHaveBeenCalled());
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ machineId: "m1", workspacePath: "/game" }), "m1", "2D Asset Studio");
  expect((open.mock.calls as unknown[][])[0]![0]).not.toHaveProperty("sessionId");
  await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
});

it("offers the same while the chat is merely missing", () => {
  mount({ kind: "waiting", reason: "session-unknown" });
  expect(screen.getByRole("button", { name: "Reopen for /game" })).toBeTruthy();
});

it.each([{ kind: "waiting", reason: "session-unknown" }, { kind: "gone", reason: "session-ended" }] as const)("explains a refused reopen without closing the $kind tab", async (state) => {
  const { store, onClose } = mount(state);
  store.setState({ sessions: new Map(), projects: new Map() });
  await userEvent.click(screen.getByRole("button", { name: "Reopen for /game" }));
  await vi.waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Could not open the plugin. Please try again."));
  expect(onClose).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});
