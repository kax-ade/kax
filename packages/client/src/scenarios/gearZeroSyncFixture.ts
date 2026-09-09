import type { State } from "@cadre/gear-zero-sync-plugin/contract";
import { registerGearZeroSyncBridge } from "../plugins/gearZeroSyncBridge.js";
import { pluginHostRuntime, setPluginHostRuntime, type PluginHostRuntime } from "../plugins/hostRuntime.js";

let installed = false;
declare global { interface Window { __gearZeroSyncFixture?: (patch: Partial<State>, active: boolean, environment?: string) => void } }
/** Product iframe and host bridge, with a daemon double. No network or build side effects. */
export function installGearZeroSyncFixture() {
  if (installed) return;
  installed = true;
  const previous = pluginHostRuntime();
  const state: State = { projectId: "fixture", title: "鱼塘小馆", configured: true,
    presentation: { title: "鱼塘小馆", language: "zh", description: "在蘑菇屋边钓鱼，收集田园食材，为小馆的客人做菜。", localizedTitles: { zh: "鱼塘小馆", en: "Pond & Plate" } },
    build: { kind: "npm", outputDir: "dist" }, server: "https://zero-staging.alayalab.ai", phase: "ready",
    head: "b718c04503e86219a661cb8d92b1706c90a05a81", conflicts: [],
    binding: { gameId: "fixture_game", title: "鱼塘小馆 · 云端游戏", roomPath: "/coop/fixture", versionId: "fixture_version" },
    log: ["已复制 24 个源码文件", "npm ci · npm run build", "已上传源码和试玩 · 私有版本 3", "可以打开私有房间继续开发。"] };
  const activeByEnvironment = new Map<string, boolean>();
  const production: State = { ...structuredClone(state), server: "https://zero.alayalab.ai", title: "鱼塘小馆 · 正式版",
    binding: { gameId: "prod_game", title: "鱼塘小馆 · 正式版", roomPath: "/coop/prod", versionId: "prod_version" } };
  const local: State = { ...structuredClone(state), server: "http://127.0.0.1:8082" };
  const states: Record<string, State> = { [state.server]: state, [production.server]: production, [local.server]: local };
  window.__gearZeroSyncFixture = (patch, running, environment = state.server) => { Object.assign(states[environment], patch); activeByEnvironment.set(environment, running); };
  const runtime: PluginHostRuntime = {
    canWrite: (...args) => previous?.canWrite(...args) ?? true,
    async call(identity, method, params) {
      if (identity.pluginId !== "gear-zero-sync") {
        if (previous) return previous.call(identity, method, params);
        throw new Error("No fixture for this plugin");
      }
      const state = states[String((params as { environment?: string }).environment ?? "https://zero-staging.alayalab.ai")];
      const active = activeByEnvironment.get(state.server) ?? false;
      if (method === "project.directories") {
        const path = (params as { path: string }).path;
        const directories: Record<string, string[]> = { ".": ["bus-jam", "games", "pond-kitchen"], games: ["鱼塘 小馆"], "games/鱼塘 小馆": [] };
        return { ok: true, value: { path, directories: directories[path] ?? [] } };
      }
      if (method === "project.inspect" || method === "task.poll") state.projectId = String((params as { project: string }).project);
      if (method === "status") return { ok: true, value: { connected: true, name: state === production ? "Prod Tester" : "Staging Tester", accountId: "fixture-owner", server: state.server } };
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
        log: ["游戏源码已下载并关联；首次上传前请确认构建配置。"],
      });
      if (method === "project.configure") Object.assign(state, { configured: true, presentation: (params as { presentation: State["presentation"] }).presentation });
      if (method === "project.unbind") { state.binding = undefined; state.head = undefined; }
      if (method === "task.start") state.phase = "ready";
      return { ok: true, value: { state: structuredClone(state), environmentSelection: true, active, localChanges: 0, cloudChanged: false,
        files: ["index.html", "package.json", "package-lock.json", "src/game.ts", "vite.config.ts"].map(path => ({ path, size: 1024 })) } };
    },
    async upload(identity, request, bytes) { if (previous) return previous.upload(identity, request, bytes); throw new Error("No fixture uploads"); },
    async download(identity, token) { if (previous) return previous.download(identity, token); throw new Error("No fixture downloads"); },
    sendInput: (identity, text) => previous?.sendInput(identity, text) ?? false,
  };
  setPluginHostRuntime(runtime);
  registerGearZeroSyncBridge({ isLocal: () => true });
}
