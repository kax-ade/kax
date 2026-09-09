import type { State } from "@cadre/gear-zero-sync-plugin/contract";
import { registerGearZeroSyncBridge } from "../plugins/gearZeroSyncBridge.js";
import { pluginHostRuntime, setPluginHostRuntime, type PluginHostRuntime } from "../plugins/hostRuntime.js";

let installed = false;
declare global { interface Window { __gearZeroSyncFixture?: (patch: Partial<State>, active: boolean) => void } }
/** Product iframe and host bridge, with a daemon double. No network or build side effects. */
export function installGearZeroSyncFixture() {
  if (installed) return;
  installed = true;
  const previous = pluginHostRuntime();
  const scenario = new URLSearchParams(window.location.search).get("syncState");
  let localChanges = scenario === "equal" ? 0 : 3;
  let cloudChanged = scenario === "cloud";
  const state: State = { projectId: "fixture", title: "鱼塘小馆", configured: true,
    presentation: { title: "鱼塘小馆", language: "zh", description: "在蘑菇屋边钓鱼，收集田园食材，为小馆的客人做菜。", localizedTitles: { zh: "鱼塘小馆", en: "Pond & Plate" } },
    build: { kind: "npm", outputDir: "dist" }, server: "https://zero-staging.alayalab.ai", phase: "ready",
    head: "b718c04503e86219a661cb8d92b1706c90a05a81", conflicts: [],
    binding: { gameId: "fixture_game", title: "鱼塘小馆 · 云端游戏", roomPath: "/coop/fixture", versionId: "fixture_version" },
    log: ["云端已是最新，可以推送本地修改。"] };
  let active = false;
  window.__gearZeroSyncFixture = (patch, running) => { Object.assign(state, patch); active = running; };
  if (scenario === "confirmed") state.lastPush = {head:state.head!,completedAt:1788900000};
  if (scenario === "confirming") Object.assign(state,{action:"push",phase:"interrupted",serverJob:"fixture-job",serverStatus:"confirming",error:"连接中断，将查询原任务。"});
  if (scenario === "conflicts") Object.assign(state,{action:"pull",phase:"conflicts",conflicts:["src/game.ts"]});
  const runtime: PluginHostRuntime = {
    canWrite: (...args) => previous?.canWrite(...args) ?? true,
    async call(identity, method, params) {
      if (identity.pluginId !== "gear-zero-sync") {
        if (previous) return previous.call(identity, method, params);
        throw new Error("No fixture for this plugin");
      }
      if (method === "project.directories") {
        const path = (params as { path: string }).path;
        const directories: Record<string, string[]> = { ".": ["bus-jam", "games", "pond-kitchen"], games: ["鱼塘 小馆"], "games/鱼塘 小馆": [] };
        return { ok: true, value: { path, directories: directories[path] ?? [] } };
      }
      if (method === "project.inspect" || method === "task.poll") state.projectId = String((params as { project: string }).project);
      if (method === "status") return { ok: true, value: { connected: true, sourcePush: scenario !== "old-server", name: "Staging Tester", accountId: "fixture-owner", server: state.server } };
      if (method === "presentation.localize") return { ok: true, value: { localizedTitles: {
        zh: String((params as { title: string }).title), en: "Pond Kitchen", "zh-Hant": "魚塘小館", ja: "池の食堂", ko: "연못 식당", es: "Cocina del estanque",
      } } };
      if (method === "games.list") return { ok: true, value: { accountId: "fixture-owner", server: state.server, items: [
        { gameId: "game_cloud_pond", title: "鱼塘小馆 · 云端原作", engine: "godot", updatedAt: "2026-09-08T09:30:00Z", hasSource: true, busy: false },
        { gameId: "game_cloud_cube", title: "Color Cube", engine: "threejs", updatedAt: "2026-09-08T08:00:00Z", hasSource: true, busy: false },
        { gameId: "game_cloud_busy", title: "森林冒险", engine: "godot", updatedAt: "2026-09-08T07:00:00Z", hasSource: true, busy: true },
      ] } };
      if (method === "task.start" && (params as { action: string }).action === "download") Object.assign(state, {
        projectId: (params as { project: string }).project, action: "download", configured: false,
        title: "鱼塘小馆 · 云端原作", presentation: null, build: { kind: "godot", outputDir: "build" },
        binding: { gameId: (params as { gameId: string }).gameId, title: "鱼塘小馆 · 云端原作", roomPath: "/coop/cloud-pond" },
        log: ["游戏源码已下载并关联，可以继续开发。"],
      });
      if (method === "project.configure") Object.assign(state, { configured: true, presentation: (params as { presentation: State["presentation"] }).presentation });
      if (method === "project.unbind") { state.binding = undefined; state.head = undefined; }
      if (method === "conflict.read") return {ok:true,value:{local:"local",cloud:"cloud",merged:""}};
      if (method === "conflict.resolve") state.conflicts=[];
      if (method === "task.start") {
        const action = (params as {action:string}).action;
        if (action !== "resume") state.action=action;
        if (state.action === "pull") {cloudChanged=false;state.log.push("云端修改已合并到本地");}
        if (state.action === "push") {localChanges=0;state.lastPush={head:state.head!,completedAt:1788900000};state.log.push("推送成功。");}
        if (state.action === "download") localChanges=0;
        state.phase="ready"; state.error=undefined; state.serverJob=undefined;
      }
      return { ok: true, value: { state: structuredClone(state), active, localChanges, cloudChanged,
        files: ["index.html", "package.json", "package-lock.json", "src/game.ts", "vite.config.ts"].map(path => ({ path, size: 1024 })) } };
    },
    async upload(identity, request, bytes) { if (previous) return previous.upload(identity, request, bytes); throw new Error("No fixture uploads"); },
    async download(identity, token) { if (previous) return previous.download(identity, token); throw new Error("No fixture downloads"); },
    sendInput: (identity, text) => previous?.sendInput(identity, text) ?? false,
  };
  setPluginHostRuntime(runtime);
  registerGearZeroSyncBridge({ isLocal: () => true });
}
