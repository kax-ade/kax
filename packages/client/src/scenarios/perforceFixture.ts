import { pluginHostRuntime, setPluginHostRuntime, type PluginHostRuntime } from "../plugins/hostRuntime.js";

/**
 * The Perforce plugin's service, answered in the page: the **real** section frame and the real
 * bridge, with only the daemon's `plugin.call` replaced. The answers are shaped after what a real
 * `p4d 2024.2` returned for a UE client (`plugins/perforce/p4.test.mjs` records the transcripts), so
 * a screenshot shows the section as a person on that depot would see it.
 *
 * Binding is live: a click on another changelist row rebinds this chat and the section redraws,
 * which is the one interaction the section owns.
 */
let installed: { dispose(): void } | undefined;

const FILES = [
  { depotFile: "//Game/main/Source/Game/Anim/AnimIntake.cpp", path: "Source/Game/Anim/AnimIntake.cpp", action: "edit", rev: "14", type: "text" },
  { depotFile: "//Game/main/Source/Game/Anim/AnimIntake.h", path: "Source/Game/Anim/AnimIntake.h", action: "edit", rev: "9", type: "text" },
  { depotFile: "//Game/main/Content/Game/Anim/AS_WalkLoop.uasset", path: "Content/Game/Anim/AS_WalkLoop.uasset", action: "add", rev: "1", type: "binary+l", exclusive: true },
  { depotFile: "//Game/main/Content/Game/Anim/ABP_Hero.uasset", path: "Content/Game/Anim/ABP_Hero.uasset", action: "edit", rev: "31", type: "binary+l", exclusive: true },
  { depotFile: "//Game/main/Tools/build_guard.py", path: "Tools/build_guard.py", action: "delete", rev: "3", type: "text" },
];
const CHANGES: Record<string, { description: string; files: typeof FILES }> = {
  "4792": { description: "[cadre] GAME-379 animation intake pipeline\n\nWire the walk loop through the new intake.", files: FILES },
  "4791": { description: "fix(build): skip redundant test runs", files: FILES.slice(4) },
  "4787": { description: "[wip] GAME-99 hero locomotion authoring", files: [] },
};

export function installPerforceFixture(): () => void {
  if (installed) return () => installed?.dispose();
  const previous = pluginHostRuntime();
  let bound: string | undefined = "4792";
  const runtime: PluginHostRuntime = {
    canWrite: (machineId, sessionId, workspacePath, contextId) => previous?.canWrite(machineId, sessionId, workspacePath, contextId) ?? true,
    async upload(identity, request, bytes) { if (previous) return previous.upload(identity, request, bytes); throw new Error("No fixture uploads"); },
    async download(identity, token) { if (previous) return previous.download(identity, token); throw new Error("No fixture downloads"); },
    sendInput: (identity, text) => previous?.sendInput(identity, text) ?? false,
    async call(identity, method, params) {
      if (identity.pluginId !== "cadre.perforce") {
        if (previous) return previous.call(identity, method, params);
        throw new Error("No runtime answers this scenario plugin");
      }
      const input = (params ?? {}) as Record<string, unknown>;
      switch (method) {
        case "status":
          return { ok: true, value: {
            connected: true, server: "p4.studio:1666", user: "alice", client: "alice_game", stream: "//Game/main",
            host: "studio-box", serverVersion: "P4D/LINUX26X86_64/2024.2", loggedIn: true,
            ...(bound === undefined ? {} : { boundChange: { change: bound, files: CHANGES[bound]?.files.length ?? 0, boundAt: 1 } }),
          } };
        case "changelist": {
          const change = typeof input.change === "string" ? input.change : bound ?? "default";
          const known = CHANGES[change];
          return { ok: true, value: { change, status: "pending", user: "alice", description: known?.description ?? "", files: known?.files ?? [] } };
        }
        case "changelists":
          return { ok: true, value: { changelists: Object.entries(CHANGES).map(([change, { description }]) => ({
            change, description: description.split("\n")[0], user: "alice", status: "pending", shelved: change === "4791", bound: change === bound,
          })) } };
        case "bind":
          if (typeof input.change !== "string" || CHANGES[input.change] === undefined) {
            return { ok: false, error: { code: "P4_ABSENT", message: `Changelist ${String(input.change)} does not exist.` } };
          }
          bound = input.change;
          return { ok: true, value: { change: bound, sessionId: identity.sessionId } };
        default:
          return { ok: false, error: { code: "UNKNOWN_METHOD", message: method } };
      }
    },
  };
  const uninstall = setPluginHostRuntime(runtime);
  installed = { dispose() { uninstall(); if (previous) setPluginHostRuntime(previous); installed = undefined; } };
  return () => installed?.dispose();
}
