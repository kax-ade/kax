import type { GodotPlayRun, GodotPlayViewport } from "@cadre/godot-play-plugin/contract";
import { registerGodotPlayBridge } from "../plugins/godotPlayBridge.js";
import type { GodotNativeApi, GodotNativeIdentity } from "../plugins/godotPlayNative.js";
import { pluginHostRuntime, setPluginHostRuntime, type PluginHostRuntime } from "../plugins/hostRuntime.js";
import { chooseGodotPlayDirectory } from "../plugins/godotPlayDirectory.js";
import { pluginWorkspace } from "../plugins/hostInstall.js";

export const GODOT_PLAY_FIXTURE_PROJECT = { id: ".", name: "Little Forest", relativePath: ".", mainScene: "Scenes/Main.tscn" };
type NativeCall = { method: "attach" | "viewport" | "detach"; runId: string; identity?: GodotNativeIdentity; rect?: GodotPlayViewport };
let installed: { dispose(): void } | undefined;

/** Real sandboxed product UI and host bridge, with explicit daemon/native test doubles. No Godot is launched. */
export function installGodotPlayFixture(unsupported = false, directoryDeps?: Parameters<typeof chooseGodotPlayDirectory>[0]): () => void {
  if (installed) return () => installed?.dispose();
  const previous = pluginHostRuntime();
  const calls: { method: string; params: unknown; instanceId?: string; sessionId?: string; workspacePath?: string; contextId?: string }[] = [];
  const nativeCalls: NativeCall[] = [];
  const runs = new Map<string, GodotPlayRun>();
  const listeners = new Set<(event: { runId: string; message: string }) => void>();
  let counter = 0;
  const native: GodotNativeApi = {
    supported: () => !unsupported,
    async attach(identity) { nativeCalls.push({ method: "attach", runId: identity.runId, identity }); },
    async viewport(runId, rect) { nativeCalls.push({ method: "viewport", runId, rect }); },
    async detach(runId) { nativeCalls.push({ method: "detach", runId }); },
    async onError(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  const runtime: PluginHostRuntime = {
    chooseGodotDirectory: directoryDeps ? (identity, signal) => chooseGodotPlayDirectory(directoryDeps, identity, signal) : undefined,
    canWrite: (machineId, sessionId, workspacePath, contextId) => previous?.canWrite(machineId, sessionId, workspacePath, contextId) ?? true,
    async call(identity, method, params) {
      if (identity.pluginId !== "cadre.godot-play") {
        if (previous) return previous.call(identity, method, params);
        throw new Error("No runtime answers this scenario plugin");
      }
      calls.push({ method, params, instanceId: identity.instanceId, sessionId: identity.sessionId, workspacePath: identity.workspacePath, contextId: identity.contextId });
      const input = params as Record<string, unknown>;
      let value: unknown;
      switch (method) {
        case "status": value = { available: true, version: "4.7.stable", executable: "/Applications/Godot.app/Contents/MacOS/Godot" }; break;
        case "project.list": value = { projects: [GODOT_PLAY_FIXTURE_PROJECT] }; break;
        case "scene.list": value = { scenes: [{ path: "Scenes/Main.tscn", name: "Main", isMain: true }, { path: "Scenes/Forest.tscn", name: "Forest", isMain: false }] }; break;
        case "values.read": value = { file: "data/values.json", version: "fixture", groups: [{ id: "economy", name: "Economy", values: [{ path: "economy.speed", key: "speed", name: "Speed", value: 2, unit: "x", note: null, when: "live" }] }], problem: null }; break;
        case "run.start": {
          const run: GodotPlayRun = { id: `godot-run-${++counter}`, state: "starting", projectId: input.projectId as string, ...(typeof input.scenePath === "string" ? { scenePath: input.scenePath } : {}) };
          runs.set(run.id, run); value = { run }; break;
        }
        case "run.stop": {
          const run = runs.get(input.runId as string);
          if (!run) throw new Error("Unknown fixture run");
          run.state = "stopped"; value = { run: { ...run } }; break;
        }
        case "run.poll": {
          const run = runs.get(input.runId as string);
          if (!run) throw new Error("Unknown fixture run");
          if (run.state === "starting") run.state = "running";
          value = { run: { ...run }, logs: Number(input.cursor) < 1 ? [{ cursor: 1, stream: "stdout", text: "Godot Play scenario: native rendering is replaced by a test double." }] : [], cursor: 1 }; break;
        }
        default: return { ok: false, error: { code: "UNKNOWN_METHOD", message: method } };
      }
      return { ok: true, value };
    },
    async upload(identity, request, bytes) { if (previous) return previous.upload(identity, request, bytes); throw new Error("No fixture uploads"); },
    async download(identity, token) { if (previous) return previous.download(identity, token); throw new Error("No fixture downloads"); },
    sendInput: (identity, text) => previous?.sendInput(identity, text) ?? false,
  };
  const uninstall = setPluginHostRuntime(runtime);
  const unregister = registerGodotPlayBridge({ isLocal: () => !unsupported, workspaceFor: identity => directoryDeps && pluginWorkspace(directoryDeps.store.getState(), identity), native });
  window.__cadreGodotPlayFixture = {
    get calls() { return [...calls]; }, get nativeCalls() { return [...nativeCalls]; },
    failNative(runId, message) { for (const listener of listeners) listener({ runId, message }); },
  };
  installed = { dispose() { uninstall(); unregister(); if (previous) setPluginHostRuntime(previous); delete window.__cadreGodotPlayFixture; installed = undefined; } };
  return () => installed?.dispose();
}

declare global {
  interface Window {
    __cadreGodotPlayFixture?: {
      readonly calls: readonly { method: string; params: unknown; instanceId?: string; sessionId?: string; workspacePath?: string; contextId?: string }[];
      readonly nativeCalls: readonly NativeCall[];
      failNative(runId: string, message: string): void;
    };
  }
}
