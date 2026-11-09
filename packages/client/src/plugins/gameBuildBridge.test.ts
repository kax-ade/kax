import { describe, expect, it, vi } from "vitest";
import { BUILTIN, emptyLibrary, type Library } from "@cadre/game-build-plugin/model";
import { GameBuildActions } from "./gameBuildBridge.js";
import type { BuildRepository } from "./gameBuildStore.js";
import type { GameBuildSupport } from "./bundled/api.js";
import type { PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
const identity: PluginMachineBridgeIdentity = { pluginId: "cadre.game-build", contributionId: "cadre.game-build.editor", machineId: "m1", contextId: "local", instanceId: "tab" };
function fixture() {
  const saved = new Map<string, Library>(); let writable = true, owner = "owner", sequence = 0, beforeUpdate: (() => void) | undefined, cleanup: (() => void) | undefined, updateGate: Promise<void> | undefined;
  const listeners = new Set<() => void>();
  const repository: BuildRepository = {
    read: async scope => structuredClone(saved.get(scope) ?? emptyLibrary()),
    update: async (scope, expected, mutate) => {
      await updateGate;
      beforeUpdate?.(); const library = structuredClone(saved.get(scope) ?? emptyLibrary());
      if (library.revision !== expected) throw new Error("The library changed in another tab.");
      mutate(library); library.revision++; saved.set(scope, structuredClone(library)); return library;
    },
  };
  const support: GameBuildSupport = {
    scope: who => `${who.machineId}:${owner}`, current: () => writable, watch: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    draftAvailable: vi.fn(() => true), openDraft: vi.fn(async () => {}), chooseProject: vi.fn(async () => "/games/a"),
    packaged: vi.fn(async () => []), readPackaged: vi.fn(async () => "Packaged instructions"), togglePackaged: vi.fn(async () => {}),
  };
  const actions = new GameBuildActions(support, repository, () => `id-${++sequence}`);
  const context = { registerCleanup: (callback: () => void) => { cleanup = callback; return () => { cleanup = undefined; }; } };
  const run = (method: Parameters<GameBuildActions["run"]>[0], raw: unknown = {}) => actions.run(method, raw, identity, context);
  const revoke = () => { writable = false; listeners.forEach(listener => listener()); };
  return { saved, support, run, revoke, cancel: () => cleanup?.(), holdUpdate: () => { let resume!: () => void; updateGate = new Promise<void>(resolve => { resume = resolve; }); return resume; }, setOwner: () => { owner = "other"; listeners.forEach(listener => listener()); }, beforeUpdate: (fn: () => void) => { beforeUpdate = fn; } };
}
describe("build library host actions", () => {
  it("cancels a queued preparation even while its account and machine stay current", async () => {
    const f = fixture(), resume = f.holdUpdate();
    const pending = f.run("prepare", { revision: 0, flowId: BUILTIN.id, project: "/games/a", task: "Cancel this preparation" });
    f.cancel(); resume();
    await expect(pending).rejects.toThrow(/changed|cancel/i); expect(f.saved.size).toBe(0);
  });
  it("keeps libraries separate by account and rejects revision conflicts without losing lessons", async () => {
    const f = fixture(); await f.run("save", { revision: 0, entry: { kind: "lesson", title: "A lesson", body: "My original finding" } });
    await expect(f.run("save", { revision: 0, entry: { kind: "lesson", title: "Stale", body: "Overwrite" } })).rejects.toThrow(/changed/);
    expect(f.saved.get("m1:owner")!.entries).toHaveLength(1);
    f.setOwner(); expect((await f.run("load") as { library: Library }).library.entries).toEqual([]);
  });
  it("rechecks authority inside the transaction so revoked callers cannot write", async () => {
    const f = fixture(); f.beforeUpdate(f.revoke);
    await expect(f.run("save", { revision: 0, entry: { kind: "lesson", title: "A lesson", body: "Content" } })).rejects.toThrow(/changed/);
    expect(f.saved.size).toBe(0);
  });
  it("opens the immutable saved snapshot after library edits, and preserves an occupied draft", async () => {
    const f = fixture(), library = await f.run("prepare", { revision: 0, flowId: BUILTIN.id, project: "/games/a", task: "Improve the camera" }) as Library;
    const run = library.runs[0]!;
    await f.run("save", { revision: 1, entry: { kind: "lesson", title: "Later", body: "NOT IN SNAPSHOT" } });
    vi.mocked(f.support.draftAvailable).mockReturnValue(false);
    await expect(f.run("open", { id: run.id, project: run.project })).rejects.toThrow(/unsent/); expect(f.support.openDraft).not.toHaveBeenCalled();
    vi.mocked(f.support.draftAvailable).mockReturnValue(true);
    await f.run("open", { id: run.id, project: run.project });
    expect(f.support.openDraft).toHaveBeenCalledWith(identity, "/games/a", run.prompt, expect.any(AbortSignal));
    expect(run.prompt).not.toContain("NOT IN SNAPSHOT");
    await expect(f.run("open", { id: run.id, project: "/different" })).rejects.toThrow(/saved run/);
  });
  it("refuses scope changes during snapshot reads before opening a chat", async () => {
    const f = fixture(); await f.run("prepare", { revision: 0, flowId: BUILTIN.id, project: "/games/a", task: "Check the camera" });
    const pending = f.run("open", { id: "id-1", project: "/games/a" }); f.setOwner();
    await expect(pending).rejects.toThrow(/changed/); expect(f.support.openDraft).not.toHaveBeenCalled();
  });
  it("retrieves failure recipes without revising the library or adding automatic lessons", async () => {
    const f = fixture(); await f.run("save", { revision: 0, entry: { kind: "recipe", title: "Ground contact", body: "Inspect feet", tags: ["ground", "contact"] } });
    const before = JSON.stringify([...f.saved]);
    expect(await f.run("recipes", { defect: "ground contact", project: "/games/a" })).toHaveLength(1);
    expect(JSON.stringify([...f.saved])).toBe(before);
  });
  it("routes packaged reads and toggles to actual host control without editing the custom library", async () => {
    const f = fixture(); await f.run("packaged.read", { pluginId: "acme.art", name: "camera" });
    await f.run("packaged.toggle", { pluginId: "acme.art", name: "camera", enabled: false });
    expect(f.support.readPackaged).toHaveBeenCalledWith(identity, "acme.art", "camera");
    expect(f.support.togglePackaged).toHaveBeenCalledWith(identity, "acme.art", "camera", false); expect(f.saved.size).toBe(0);
  });
  it.each(["choose", "packaged", "packaged.read", "packaged.toggle"] as const)("refuses a stale %s result after the account changes", async method => {
    const f = fixture();
    const pending = f.run(method, { pluginId: "acme.art", name: "camera", enabled: false });
    f.setOwner();
    await expect(pending).rejects.toThrow(/changed/);
  });
});
