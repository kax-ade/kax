import type { Reply, State } from "@cadre/gear-zero-sync-plugin/contract";
import { registerGearZeroSyncBridge } from "../plugins/gearZeroSyncBridge.js";
import { pluginHostRuntime, setPluginHostRuntime, type PluginHostRuntime } from "../plugins/hostRuntime.js";

let installed = false;
declare global { interface Window { __gearZeroSourcePlanCalls?: { method: string; params: unknown }[]; __gearZeroMergeCalls?: { method: string; params: unknown }[]; __gearZeroArcadeFixture?: { calls: string[]; change(): void }; __gearZeroUploadBlockerFixture?: (blocker: Reply["uploadBlocker"]) => void; __gearZeroSyncFixture?: (patch: Partial<State>, active: boolean) => void; __gearZeroHelpFixture?: (mode: "normal" | "empty" | "loading" | "error" | "long") => void } }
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
  // Explicit scenario daemon substitute: fake public effects stay in browser memory.
  let arcadePublished = false, arcadeRemix = false, arcadeRevision = 0;
  const arcadeTokens = new Map<string, { action: string; allowRemix?: boolean; revision: number }>();
  window.__gearZeroArcadeFixture = { calls: [], change() { arcadeRevision++; } };
  const arcadeSnapshot = () => ({ server: state.server, accountId: "fixture-owner", gameId: state.binding?.gameId, title: "Pond & Plate", uploadedVersion: { id: "v3", number: 3 }, publishedVersion: arcadePublished ? { id: "v3", number: 3 } : { id: "v2", number: 2 }, publicationAvailable: true, remixAvailable: true, remixSettingsAvailable: true, allowRemix: arcadeRemix });
  window.__gearZeroMergeCalls = [];
  window.__gearZeroSourcePlanCalls = [];
  let active = false;
  let project = ".";
  let uploadBlocker: Reply["uploadBlocker"] = null;
  window.__gearZeroUploadBlockerFixture = blocker => { uploadBlocker = blocker; };
  const help = { id: "help_fixture", requesterId: "fixture-requester", requester: { displayName: "小鱼同学", avatarSeed: "little-fish" }, bountyCoins: 350, settlementStatus: "held", gameId: "fixture_room", castleId: "fixture", title: "鱼塘小馆", roomName: "厨房小游戏", engine: "godot", description: "小鱼放进锅后会卡住，希望帮忙修好烹饪流程。", status: "open", helperId: null as string | null, helperName: null as string | null, summary: "", busy: false, createdAt: "2026-09-09T06:00:00Z" };
  let downloaded = false;
  let helpMode = "normal";
  window.__gearZeroHelpFixture = mode => { helpMode = mode; if (mode === "long") { help.title = "很长的游戏名称_".repeat(12); help.description = "修复敌人路径与存档，并保留目前的角色动画。".repeat(35); } };
  window.__gearZeroSyncFixture = (patch, running) => { Object.assign(state, patch); active = running; };
  const runtime: PluginHostRuntime = {
    helpProjectRoots: () => ["/games"],
    openHelpProject: async () => { downloaded = true; },
    canWrite: (...args) => previous?.canWrite(...args) ?? true,
    async call(identity, method, params) {
      if (!["cadre.gear-zero-sync", "cadre.gear-zero-help"].includes(identity.pluginId)) {
        if (previous) return previous.call(identity, method, params);
        throw new Error("No fixture for this plugin");
      }
      if (method.startsWith("arcade.")) {
        window.__gearZeroArcadeFixture!.calls.push(method);
        if (method === "arcade.inspect") return { ok: true, value: arcadeSnapshot() };
        if (method === "arcade.prepare") {
          const p = params as { action: string; allowRemix?: boolean }, token = `arcade-${arcadeTokens.size}-${Date.now()}`;
          arcadeTokens.set(token, { ...p, revision: arcadeRevision });
          return { ok: true, value: { token, snapshot: arcadeSnapshot(), action: p.action, allowRemix: p.allowRemix } };
        }
        const p = arcadeTokens.get((params as { token: string }).token);
        arcadeTokens.delete((params as { token: string }).token);
        if (!p || p.revision !== arcadeRevision) return { ok: false, error: { code: "ARCADE_REVIEW", message: "The game changed. Refresh Arcade and review again." } };
        if (p.action === "publish") arcadePublished = true; else arcadeRemix = p.allowRemix === true;
        arcadeRevision++;
        return { ok: true, value: { committed: true, action: p.action } };
      }
      if (method === "project.directories") {
        const path = (params as { path: string }).path;
        const directories: Record<string, string[]> = { ".": ["bus-jam", "games", "pond-kitchen"], games: ["鱼塘 小馆"], "games/鱼塘 小馆": [] };
        return { ok: true, value: { path, workspaceName: state.titleHint || "pond-kitchen", directories: directories[path] ?? [] } };
      }
      if (identity.contributionId === "cadre.gear-zero-help.delivery" && state.binding) state.binding.helpRequestId = "help_fixture";
      if (["project.inspect", "task.poll"].includes(method) && project !== (params as { project: string }).project) { project = String((params as { project: string }).project); state.projectId = project; }
      if (method === "task.cancel") { active = false; state.phase = "cancelled"; }
      if (method === "status") return { ok: true, value: { connected: true, name: "Staging Tester", accountId: "fixture-owner", server: state.server, canAssistRooms: true, sourcePush: true, playableUpload: true, sourceMerge: true, emptyDirectoryDownload: true, environmentSelection: true, capabilities: { roomAssistance: true, publicationChoices: 1, customCoverUpload: 1 } } };
      if (method === "cover.upload" && state.publication) {
        state.publication.cover = { assetId: "custom-cover", url: "/custom.png", dataUrl: "data:image/jpeg;base64,/9j/AA==" };
        return { ok: true, value: { coverId: "custom-cover" } };
      }
      if (method === "games.get") return { ok: true, value: { publication: structuredClone(state.publication) } };
      if (method === "help.list") {
        if (helpMode === "error") return { ok: false, error: { code: "NETWORK", message: "测试连接中断，请稍后重试。" } };
        if (helpMode === "loading") await new Promise(resolve => setTimeout(resolve, 2500));
        return { ok: true, value: { items: helpMode === "empty" ? [] : [structuredClone(help)] } };
      }
      if (method === "help.detail") return { ok: true, value: structuredClone(help) };
      if (method === "help.claim") { help.status = "claimed"; help.helperId = "fixture-owner"; help.helperName = "Staging Tester"; return { ok: true, value: structuredClone(help) }; }
      if (method === "help.release" || method === "help.complete") { help.status = method === "help.complete" ? "completed" : "revoked"; help.summary = String((params as { summary: string }).summary); help.settlementStatus = method === "help.complete" ? "paid" : "refunded"; return { ok: true, value: structuredClone(help) }; }
      if (method === "help.messages") return { ok: true, value: { items: (params as { after?: number }).after ? [] : [{ id: "msg_help", content: "请保留现在的角色造型，谢谢！", author: { displayName: "房主" }, role: "user", attachments: [] }], cursor: 1 } };
      if (method === "help.profile") return { ok: true, value: {} };
      if (method === "help.message") return { ok: true, value: {} };
      if (method === "help.download") downloaded = true;
      if (method === "help.download" || method === "help.project") return downloaded ? { ok: true, value: { state, active, path: "/games/zero-help" } } : { ok: false, error: { code: "HELP_NOT_DOWNLOADED", message: "请先下载源码。" } };

      if (method === "presentation.localize") return { ok: true, value: { localizedTitles: {
        zh: String((params as { title: string }).title), en: "Pond Kitchen", "zh-Hant": "魚塘小館", ja: "池の食堂", ko: "연못 식당", es: "Cocina del estanque",
      } } };
      if (method === "games.list") return { ok: true, value: { accountId: "fixture-owner", server: state.server, items: [
        { gameId: "game_cloud_pond", title: "鱼塘小馆 · 云端原作", engine: "godot", updatedAt: "2026-09-08T09:30:00Z", hasSource: true, busy: false },
        { gameId: "game_cloud_cube", title: "Color Cube", engine: "threejs", updatedAt: "2026-09-08T08:00:00Z", hasSource: true, busy: false },
        { gameId: "game_cloud_busy", title: "森林冒险", engine: "godot", updatedAt: "2026-09-08T07:00:00Z", hasSource: true, busy: true },
      ] } };
      if (method === "scope.confirm" && (params as {sourcePlanRevision?:string}).sourcePlanRevision && state.sourcePlan) state.sourcePlan.confirmed = true;
      if (method === "task.start" && (params as { action: string }).action === "download") Object.assign(state, {
        projectId: (params as { project: string }).project, action: "download", configured: false,
        title: "鱼塘小馆 · 云端原作", presentation: null, build: { kind: "godot", outputDir: "build" },
        binding: { gameId: (params as { gameId: string }).gameId, title: "鱼塘小馆 · 云端原作", roomPath: "/coop/cloud-pond" },
        log: ["游戏源码已下载并关联；首次上传前请确认构建配置。"],
      });
      if (method === "project.excludedStats") return { ok: true, value: { excludedFiles: 38, bytes: 1048576, truncated: false } };
      if (method === "project.bind") state.binding = { gameId: (params as { gameId: string }).gameId, title: "Color Cube", roomPath: "/coop/cube", head: "cloud-head" };
      if (method === "project.configure") Object.assign(state, { configured: true, title: (params as { title: string }).title, presentation: (params as { presentation: State["presentation"] }).presentation, content: (params as State).content, cover: (params as State).cover });
      if (method === "project.unbind") { state.binding = undefined; state.head = undefined; }
      if (state.phase === "source-plan" && ["scope.confirm", "task.start"].includes(method)) window.__gearZeroSourcePlanCalls!.push({ method, params: structuredClone(params) });
      if (method === "scope.confirm" && (params as {sourcePlanRevision?:string}).sourcePlanRevision && state.sourcePlan) state.sourcePlan.confirmed = true;
      if (method === "task.start" && (params as {action:string}).action === "merge") {
        window.__gearZeroMergeCalls!.push({method,params:structuredClone(params)});
        Object.assign(state, { action: "merge", operation: "fixture-merge", phase: "merge-review", accountId:"fixture-owner",
          cloudMerge: { operationId: "fixture-merge", revision: "review-one", phase: "review", base: state.head!, head: "c".repeat(40),
            changes: { added:["assets/new.png"], modified:["src/game.ts"], deleted:["<img src=x>.txt"] } } });
      } else if (method === "task.start") state.phase = "ready";
      if ((method === "merge.apply" || method === "merge.undo") && state.cloudMerge) {
        window.__gearZeroMergeCalls!.push({method,params:structuredClone(params)});
        state.cloudMerge.phase = method === "merge.apply" ? "applied" : "undone";
        state.head = method === "merge.apply" ? state.cloudMerge.head : state.cloudMerge.base;
        state.phase = "ready";
      }
      if ((method === "project.inspect" || method === "project.configure") && uploadBlocker) return { ok: true, value: { state: structuredClone(state), uploadBlocker } };
      return { ok: true, value: { path: `/games/${state.titleHint || "pond-kitchen"}`, workspaceName: state.titleHint || "pond-kitchen", state: structuredClone(state), ...(method === "scope.confirm" ? {confirmed:true} : {}), active, localChanges: 0, cloudChanged: false,
        ...(["project.inspect", "project.configure"].includes(method) ? { uploadBlocker, gitignores: { ".gitignore": "/artifacts/\n" } } : {}),
        files: ["index.html", "package.json", "package-lock.json", "src/game.ts", "vite.config.ts"].map(path => ({ path, size: 1024 })) } };
    },
    async upload(identity, request, bytes) { if (previous) return previous.upload(identity, request, bytes); throw new Error("No fixture uploads"); },
    async download(identity, token) { if (previous) return previous.download(identity, token); throw new Error("No fixture downloads"); },
    sendInput: (identity, text) => previous?.sendInput(identity, text) ?? false,
  };
  setPluginHostRuntime(runtime);
  registerGearZeroSyncBridge({ isLocal: () => true });
}
