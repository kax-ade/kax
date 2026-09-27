import { afterEach, expect, it, vi } from "vitest";
import type { MachinePluginStateMsg } from "@cadre/protocol";
import manifest from "../../../../plugins/godot-play/manifest.json";
import { createSessionStore } from "../store/store.js";
import { resetPluginRegistry } from "../workbench/pluginRegistry.js";
import { chooseGodotPlayDirectory } from "./godotPlayDirectory.js";
import type { OpenPluginDeps } from "../components/openPlugin.js";
import { resetPluginHostRuntime, setPluginHostRuntime } from "./hostRuntime.js";

const identity = { machineId: "mac", workspacePath: "/current", contextId: "local", pluginId: "cadre.godot-play", contributionId: "cadre.godot-play.editor" };
function setup() {
  const store = createSessionStore();
  store.getState().setMachines([{ machineId: "mac", name: "Mac", online: true, capabilities: [], lastSeenAt: "" }]);
  store.getState().setMachinePlugins("mac", [{ enabled: true, manifest } as MachinePluginStateMsg], true);
  store.getState().setPluginInstalled("cadre.godot-play", true);
  const open = vi.fn(async (_ref: Parameters<NonNullable<OpenPluginDeps["open"]>>[0], _machineId: string) => {}), choose = vi.fn(async () => "/repo/games/猫咪");
  const controller = {
    addDaemonProject: vi.fn(async () => {
      store.getState().applyEvent({ type: "project.list.result", projects: [{ machineId: "mac", projectId: "p", name: "Repo", path: "/repo", health: "ok",
        vcs: { kind: "none", config: {}, refKind: "none", capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false } } }] });
      return { projectId: "p", path: "/repo" };
    }),
    createCheckout: vi.fn(async () => ({ checkoutId: "unused" })), deleteCheckout: vi.fn(async () => {}),
  };
  return { store, open, choose, controller };
}
afterEach(() => { resetPluginRegistry(); resetPluginHostRuntime(); });

it("resolves a selected alias against the registered canonical root without losing its subdirectory", async () => {
  const deps = setup();
  deps.choose.mockResolvedValue("/alias/games/猫咪");
  const call = vi.fn(async () => ({ ok: true, value: { path: "/repo/games/猫咪" } }));
  setPluginHostRuntime({ call, canWrite: () => true, upload: async () => null,
    download: async () => ({ filename: "", mime: "", bytes: new Uint8Array() }), sendInput: () => false });
  await chooseGodotPlayDirectory(deps, identity, new AbortController().signal);
  expect(call).toHaveBeenCalledWith({ ...identity, sessionId: undefined, workspacePath: "/repo" }, "directory.resolve", { path: "/alias/games/猫咪" });
  expect(deps.open).toHaveBeenCalledWith(expect.objectContaining({ workspacePath: "/repo/games/猫咪" }), "mac");
});

it("registers an outside folder and opens the exact Godot subdirectory with no session", async () => {
  const deps = setup();
  await chooseGodotPlayDirectory(deps, identity, new AbortController().signal);
  expect(deps.controller.addDaemonProject).toHaveBeenCalledWith("mac", "/repo/games/猫咪");
  expect(deps.open).toHaveBeenCalledWith(expect.objectContaining({ workspacePath: "/repo/games/猫咪", contextId: "local", scopeLabel: "Mac · /repo/games/猫咪" }), "mac");
  expect(deps.open.mock.calls[0]![0]).not.toHaveProperty("sessionId");
});

it("cancellation and leaving the originating connection do not register or open a folder", async () => {
  for (const cancel of [true, false]) {
    const deps = setup(), abort = new AbortController();
    deps.choose.mockImplementation(async () => {
      if (!cancel) deps.store.setState({ active: { contextId: "another-connection" } });
      return cancel ? "" : "/outside";
    });
    await chooseGodotPlayDirectory(deps, identity, abort.signal);
    expect(deps.controller.addDaemonProject).not.toHaveBeenCalled();
    expect(deps.open).not.toHaveBeenCalled();
  }
});

it("does not open after registration finishes for a closed tab", async () => {
  const deps = setup(), abort = new AbortController();
  deps.controller.addDaemonProject.mockImplementation(async () => { abort.abort(); return { projectId: "p", path: "/repo" }; });
  await chooseGodotPlayDirectory(deps, identity, abort.signal);
  expect(deps.open).not.toHaveBeenCalled();
});
