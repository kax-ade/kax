import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import { AppProvider } from "../react/context.js";
import { PluginSidebar } from "./PluginSidebar.js";
import { PluginTargetDialog } from "./PluginTargetDialog.js";
import { resetWorkspacePage } from "./workspacePages/route.js";
import manifest from "../../../../plugins/asset-studio/manifest.json" with { type: "json" };
import { MachinePluginState } from "@cadre/protocol";
import { resetPluginAssetsForTest, setPluginAssetSource } from "../workbench/pluginAssets.js";

// jsdom has no object-URL API; the icon mints one when its read lands. See Avatar.test.tsx for why
// these are defined as own properties rather than `??=`.
Object.defineProperty(URL, "createObjectURL", { value: () => "blob:stub", writable: true, configurable: true });
Object.defineProperty(URL, "revokeObjectURL", { value: () => {}, writable: true, configurable: true });

const open = vi.fn(async () => {});
const register = vi.hoisted(() => vi.fn());
vi.mock("../workbench/pluginPane.js", () => ({ registerPluginEditor: register }));
const project = { projectId: "p1", machineId: "m1", name: "Game", path: "/game", health: "ok" as const,
  vcs: { kind: "none", config: {}, capabilities: { isolation: "none" as const, branches: false, aheadBehind: false,
    merge: false, fileStatus: false, stage: false, needsConnection: false }, refKind: "none" as const } };
const plugin = MachinePluginState.parse({ manifest, enabled: true });
/**
 * The same plugin as a *stranger's* package would arrive: no `icon` glyph in the manifest, and an
 * `icon.svg` the daemon says it found at the package root. That is the only shape whose artwork is
 * read from a machine at all -- a manifest that names a glyph is drawn from art this build ships and
 * asks no machine for anything -- so it is the shape the "which machine is asked" test needs.
 */
const { icon: _glyph, ...manifestWithoutGlyph } = manifest as typeof manifest & { icon?: unknown };
const strangerPlugin = MachinePluginState.parse({ manifest: manifestWithoutGlyph, enabled: true, iconFile: "icon.svg" });
function mount(extraMachine = false) {
  const store = createSessionStore();
  store.getState().setMachines([{ machineId: "m1", name: "Mac", online: true, capabilities: [], lastSeenAt: "" },
    ...(extraMachine ? [{ machineId: "m2", name: "PC", online: true, capabilities: [], lastSeenAt: "" }] : [])]);
  store.getState().applyEvent({ type: "project.list.result", projects: [project] });
  store.getState().setMachinePlugins("m1", [plugin], true);
  store.getState().setPluginInstalled("cadre.asset-studio", true);
  if (extraMachine) {
    store.getState().applyEvent({ type: "project.list.result", projects: [{ ...project, projectId: "p2", machineId: "m2", path: "/pc/game" }] });
    store.getState().setOrgTree({ workspaces: [{ workspaceId: "w1", name: "Games", role: "owner", createdAt: "", projects: [{
      projectId: "op1", workspaceId: "w1", name: "Game", createdAt: "", checkouts: [
        { checkoutId: "c1", projectId: "op1", machineId: "m1", path: "/game", daemonProjectId: "p1", createdAt: "" },
        { checkoutId: "c2", projectId: "op1", machineId: "m2", path: "/pc/game", daemonProjectId: "p2", createdAt: "" },
      ],
    }] }] });
  }
  const controller = { readMachinePlugins: vi.fn() } as unknown as Controller;
  render(<AppProvider value={{ store, controller }}><PluginSidebar /><PluginTargetDialog /></AppProvider>);
  return { store, controller };
}
beforeEach(() => { register.mockReset(); open.mockClear(); register.mockResolvedValue({ open }); resetWorkspacePage(); resetPluginAssetsForTest(); });
it("opens an enabled editor for a project with no chats", async () => {
  const { store } = mount();
  expect(store.getState().sessions.size).toBe(0);
  await userEvent.click(screen.getByRole("button", { name: "Open 2D Asset Studio" }));
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ workspacePath: "/game", contextId: "local" }), "m1", "2D Asset Studio");
});
it("reflects disable and exposes the store when empty", async () => {
  const { store } = mount();
  act(() => store.getState().setMachinePlugins("m1", [{ ...plugin, enabled: false }], true));
  expect(screen.queryByRole("button", { name: "Open 2D Asset Studio" })).toBeNull();
  expect(screen.getByRole("link", { name: "Browse Plugin Store" })).toBeTruthy();
});
it("explains an old daemon instead of opening an empty editor", async () => {
  const { store } = mount();
  act(() => store.getState().setMachinePlugins("m1", [plugin]));
  expect(screen.getByRole("button", { name: "Open 2D Asset Studio" }).hasAttribute("disabled")).toBe(true);
  expect(screen.getByText(/Update this machine/)).toBeTruthy();
});
it("does not open after the chosen project changes during registration", async () => {
  let finish!: (api: { open: typeof open }) => void;
  register.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  const { store } = mount();
  await userEvent.click(screen.getByRole("button", { name: "Open 2D Asset Studio" }));
  act(() => store.getState().setActiveProjectKey("another-project"));
  await act(async () => finish({ open }));
  expect(open).not.toHaveBeenCalled();
});
it("collapses and expands with a keyboard accessible button", async () => {
  mount();
  await userEvent.click(screen.getByRole("button", { name: "Toggle plugin shortcuts", expanded: true }));
  expect(screen.queryByRole("button", { name: "Open 2D Asset Studio" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Toggle plugin shortcuts", expanded: false }));
  expect(screen.getByRole("button", { name: "Open 2D Asset Studio" })).toBeTruthy();
});

it("asks for a machine and directory and restores keyboard focus on cancel", async () => {
  const { store } = mount(true);
  act(() => store.getState().setMachinePlugins("m2", [plugin], true));
  const button = screen.getByRole("button", { name: "Open 2D Asset Studio" });
  await userEvent.click(button);
  expect(screen.getByRole("dialog")).toBeTruthy();
  await waitFor(() => expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true));
  expect(open).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(document.activeElement).toBe(button));
  await userEvent.click(button);
  await userEvent.click(screen.getByRole("button", { name: "PC /pc/game" }));
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ workspacePath: "/pc/game" }), "m2", "2D Asset Studio");
});
it("explains a missing project, offline machine and a failed roster", () => {
  const { store } = mount();
  act(() => store.getState().setMachinePluginsError("m1", "unavailable"));
  expect(screen.getByText(/Could not load plugins/)).toBeTruthy();
  act(() => store.getState().setMachines([{ ...store.getState().machines.get("m1")!, online: false }]));
  expect(screen.getByText(/machines are offline/)).toBeTruthy();
  act(() => store.getState().applyEvent({ type: "project.lifecycle", change: "removed", project }));
  expect(screen.getByText(/Select a project/)).toBeTruthy();
});
it("reads the plugin's icon from an online machine rather than an offline one's cached roster", async () => {
  const read = vi.fn(async () => new TextEncoder().encode("<svg/>"));
  // Mounted before any source exists, so the read the initial (online m1) render sent went nowhere
  // and the only read the source sees is the one the state change below provokes.
  const { store } = mount(true);
  setPluginAssetSource({ read });
  // Both machines hold the plugin -- as a package with an icon file and no manifest glyph, so the
  // artwork does come from a machine; the first of the project's machines is offline.
  act(() => {
    store.getState().setMachinePlugins("m1", [strangerPlugin], true);
    store.getState().setMachinePlugins("m2", [strangerPlugin], true);
    store.getState().setMachines([{ ...store.getState().machines.get("m1")!, online: false }, store.getState().machines.get("m2")!]);
  });
  await waitFor(() => expect(read).toHaveBeenCalledWith("m2", "cadre.asset-studio", "icon.svg"));  expect(read).not.toHaveBeenCalledWith("m1", "cadre.asset-studio", "icon.svg");
});
it("does not open a directory removed while registration was in flight", async () => {
  let finish!: (api: { open: typeof open }) => void;
  register.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  const { store } = mount();
  await userEvent.click(screen.getByRole("button", { name: "Open 2D Asset Studio" }));
  act(() => store.getState().applyEvent({ type: "project.lifecycle", change: "removed", project }));
  await act(async () => finish({ open }));
  expect(open).not.toHaveBeenCalled();
});
