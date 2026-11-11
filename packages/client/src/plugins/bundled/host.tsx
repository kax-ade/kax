/**
 * `#bundled-plugins/host`: the bundled plugins' bridges, host callbacks and notices. See `api.ts`.
 *
 * Moved here from `hostInstall.ts`, `main.tsx`, `PluginWidgetLayer.tsx` and `AppShell.tsx` so that
 * a checkout without `plugins/` swaps the whole of it for `host.none.ts` (#740).
 */
import { selectLocalMachineId, selectViewerUserId } from "../../store/context.js";
import { pluginTargetWritable } from "../hostInstall.js";
import { openDraftPane } from "../../workbench/openDraft.js";
import { registerProjectCoordinatorBridge } from "../projectCoordinatorBridge.js";
import { registerGameBuildProofBridge } from "../gameBuildProofBridge.js";
import { registerGameBuildExecutionBridge } from "../gameBuildExecutionBridge.js";
import { registerGameBuildBridge } from "../gameBuildBridge.js";
import { observeBuildProject } from "../gameBuildObservations.js";
import { observeNativeBuild } from "../gameBuildNativeObservations.js";
import { requirePluginHostRuntime } from "../hostRuntime.js";
import { readPluginAssetText } from "../../workbench/pluginAssets.js";
import { registerGameIdeasBridge } from "../gameIdeasBridge.js";
import { isPluginInstalled } from "../../workbench/pluginScope.js";
import { machinePlugin, onMachinePluginsChanged, pluginContributionStatus } from "../../workbench/pluginRegistry.js";
import { addFolder } from "../../components/addFolder.js";
import { openPlugin } from "../../components/openPlugin.js";
import { choosePluginTarget } from "../../components/pluginTarget.js";
import { registerAssetStudioBridge } from "../assetStudioBridge.js";
import { registerThreeDPreviewerBridge } from "../threeDPreviewerBridge.js";
import { registerUiStudioBridge } from "../uiStudioBridge.js";
import { registerGodotPlayBridge } from "../godotPlayBridge.js";
import { registerPhoneCheckBridge } from "../phoneCheckBridge.js";
import { registerGamePreviewBridge } from "../gamePreviewBridge.js";
import { registerGameCatalogueBridge } from "../gameCatalogueBridge.js";
import { registerGameModelBridge } from "../gameModelBridge.js";
import { registerGearZeroSyncBridge } from "../gearZeroSyncBridge.js";
import { registerGearZeroAssetsBridge } from "../gearZeroAssetsBridge.js";
import { registerDesktopPetBridge } from "../desktopPetBridge.js";
import { chooseGodotPlayDirectory } from "../godotPlayDirectory.js";
import { focusSyncEnvironment, focusSyncProject, clearSyncFocus, syncFolderProject } from "../gearZeroSyncTasks.js";
import { GearZeroSyncNotice } from "../../components/GearZeroSyncNotice.js";
import type { BundledPluginHost } from "./api.js";

export const registerBundledBridges: BundledPluginHost["registerBundledBridges"] = ({ store, fileSystemFor, pluginWorkspace, ideas, build, catalogue }) => {
  const unregisterCoordinator = registerProjectCoordinatorBridge();
  const unregisterProof = registerGameBuildProofBridge();
  const unregisterExecution = registerGameBuildExecutionBridge();
  const unregisterBuild = build ? registerGameBuildBridge(build) : () => {};
  const unregisterIdeas = ideas ? registerGameIdeasBridge(ideas) : () => {};
  const unregisterPhoneCheck = registerPhoneCheckBridge();
  const unregisterCatalogue = catalogue ? registerGameCatalogueBridge(catalogue) : () => {};
  const unregisterModel = registerGameModelBridge();
  const unregisterStudio = registerAssetStudioBridge();
  const unregisterUiStudio = registerUiStudioBridge();
  const unregisterPbr = registerThreeDPreviewerBridge({
    workspaceFor: (machineId, sessionId, workspacePath, contextId) => pluginWorkspace(store.getState(), { machineId, sessionId, workspacePath, contextId }),
    fileSystemFor,
  });
  const unregisterGodotPlay = registerGodotPlayBridge({
    workspaceFor(identity) { return pluginWorkspace(store.getState(), identity); },
    isLocal(identity) {
      const state = store.getState();
      return state.active.contextId === "local" && selectLocalMachineId(state) === identity.machineId
        && pluginWorkspace(state, identity) !== undefined;
    },
  });
  const unregister = () => {
    unregisterGamePreview();
    unregisterCoordinator();
    unregisterExecution();
    unregisterProof();
    unregisterBuild();
    unregisterIdeas();
    unregisterPhoneCheck();
    unregisterCatalogue();
    unregisterModel();
    unregisterGearZeroAssets();
    unregisterGearZeroSync();
    unregisterStudio();
    unregisterUiStudio();
    unregisterPbr();
    unregisterGodotPlay();
  };
  const unregisterGamePreview = registerGamePreviewBridge({
    isLocal(identity) {
      const state = store.getState();
      return state.active.contextId === "local" && selectLocalMachineId(state) === identity.machineId
        && pluginWorkspace(state, identity) !== undefined;
    },
  });
  const unregisterGearZeroSync = registerGearZeroSyncBridge({
    isLocal(identity) {
      const state = store.getState();
      return state.active.contextId === "local" && selectLocalMachineId(state) === identity.machineId
        && (identity.contextId === undefined || identity.contextId === state.active.contextId)
        && (identity.pluginId === "cadre.gear-zero-help" && identity.contributionId === "cadre.gear-zero-help.editor" || pluginWorkspace(state, identity) !== undefined);
    },
  });
  const unregisterGearZeroAssets = registerGearZeroAssetsBridge({
    isLocal(identity) {
      const state = store.getState();
      return state.active.contextId === "local" && selectLocalMachineId(state) === identity.machineId
        && (identity.contextId === undefined || identity.contextId === "local");
    },
    workspaceFor(identity) { return pluginWorkspace(store.getState(), identity); },
    async refreshFiles(identity, path) {
      const { notifyImportedFile } = await import("../../workbench/services.js");
      await notifyImportedFile(identity.machineId, path);
    },
  });
  return unregister;
};

export const bundledPluginRuntime: BundledPluginHost["bundledPluginRuntime"] = ({ store, controller }) => {
 const runtime: ReturnType<BundledPluginHost["bundledPluginRuntime"]> = {
  ideas: {
    scope: identity => JSON.stringify([identity.contextId, identity.machineId, selectViewerUserId(store.getState())]),
    current(identity) {
      const state = store.getState();
      return identity.contextId === state.active.contextId && state.machines.has(identity.machineId)
        && state.machines.get(identity.machineId)?.online !== false && pluginTargetWritable(state, identity)
        && isPluginInstalled(state.installedPlugins, identity.pluginId)
        && pluginContributionStatus(identity.machineId, identity.pluginId, identity.contributionId) === "enabled";
    },
    watch(listener) { const offState = store.subscribe(listener), offPlugins = onMachinePluginsChanged(listener); return () => { offState(); offPlugins(); }; },
    readSettings: machineId => controller.readPromptEnhancement(machineId),
    complete: (machineId, draft, options) => controller.enhancePrompt(machineId, draft, options),
    async chooseParent(identity, signal) {
      return await choosePluginTarget({ link: "project", pluginTitle: "Create a new game folder inside…", options: [],
        contextId: identity.contextId ?? "local", directory: { machineId: identity.machineId } }, signal) ?? undefined;
    },
    createDirectory: (machineId, path, signal) => controller.makeDir(machineId, path, { signal, recursive: false }),
    makeDirectory: (machineId, path, signal) => controller.makeDir(machineId, path, { signal }),
    writeFile: (machineId, path, bytes, signal) => controller.writeFile(machineId, path, bytes, { signal }),
    draftAvailable(machineId) {
      const draft = store.getState().drafts[machineId];
      return !draft?.path && !draft?.text?.trim();
    },
    async openDraft(identity, path, prompt, signal, beforeCommit) {
      const owner = selectViewerUserId(store.getState());
      const current = () => !signal.aborted && owner === selectViewerUserId(store.getState())
        && runtime.ideas!.current(identity);
      if (!current()) throw new Error("The game connection changed.");
      if (store.getState().drafts[identity.machineId]?.path || store.getState().drafts[identity.machineId]?.text?.trim()) throw new Error("An unsent chat already exists.");
      await controller.addDaemonProject(identity.machineId, path);
      await beforeCommit?.();
      if (!current() || store.getState().drafts[identity.machineId]?.path || store.getState().drafts[identity.machineId]?.text?.trim()) throw new Error("An unsent chat appeared or the connection changed.");
      store.getState().setDraft(identity.machineId, { path, text: prompt });
      await openDraftPane(identity.machineId);
    },
  },
    async openBuildProofPlayer(identity, target) {
      const current = () => store.getState().active.contextId === "local" && (identity.contextId ?? "local") === "local"
        && selectLocalMachineId(store.getState()) === identity.machineId;
      if (!current()) throw new Error("Exact builds require the local desktop.");
      const opened = await openPlugin({ store }, { pluginId: "cadre.game-preview", contributionId: "cadre.game-preview.editor", title: "Exact captured build" },
        { machineId: identity.machineId, workspacePath: target.workspacePath, ...(target.sessionId ? { sessionId: target.sessionId } : {}) },
        { contextId: identity.contextId, input: `native-build-proof:${target.nonce}`, exact: true, stillWanted: current });
      if (opened !== "opened") throw new Error("The exact captured build player could not be opened.");
    },
    chooseGodotDirectory: (identity, signal) => chooseGodotPlayDirectory({ store, controller }, identity, signal),
  async chooseSyncFolder(identity, flow, environment, signal) {
    if (!identity.machineId || identity.contextId !== "local" || store.getState().active.contextId !== "local") throw new Error("请切回本机工作区。");
    const current = () => !signal.aborted && store.getState().active.contextId === identity.contextId;
    const path = await choosePluginTarget({ link: "project", pluginTitle: "Gear Zero Sync", options: [],
      contextId: identity.contextId, directory: { machineId: identity.machineId, initialPath: identity.workspacePath } }, signal);
    if (!path || !current()) return;
    const state = store.getState();
    const outcome = await addFolder({ machineId: identity.machineId, path },
      { projects: [...state.projects.values()], org: state.org, workspaceId: state.active.workspaceId }, controller, async () => false);
    if (outcome.kind === "cancelled") throw new Error("此目录已属于其他项目。");
    if (!current()) return;
    const folder = outcome.kind === "added" ? outcome.path : path;
    const target = { ...identity, workspacePath: folder, sessionId: undefined };
    const project = syncFolderProject(folder, path);
    focusSyncEnvironment(target, environment);
    const request = focusSyncProject(target, project, flow);
    let opened;
    try { opened = await openPlugin({ store }, { pluginId: "cadre.gear-zero-sync", contributionId: "cadre.gear-zero-sync.editor", title: "Gear Zero Sync" },
      { machineId: identity.machineId, workspacePath: folder }, { contextId: identity.contextId, stillWanted: current }); }
    finally { if (opened !== "opened") clearSyncFocus(target, request); }
    if (opened !== "opened" && current()) throw new Error("请从项目列表打开 Gear Zero Sync。");
  },
  helpProjectRoots: (identity) => [...store.getState().projects.values()].filter(p => p.machineId === identity.machineId).map(p => p.path),
  async openHelpProject(identity, path, environment) {
    if (store.getState().active.contextId !== "local") throw new Error("请切回本机工作区。");
    const state = store.getState();
    const outcome = await addFolder({ machineId: identity.machineId, path },
      { projects: [...state.projects.values()], org: state.org, workspaceId: state.active.workspaceId }, controller, async () => false);
    if (outcome.kind === "cancelled") throw new Error("此目录已属于其他项目。");
    if (outcome.kind === "added" && outcome.path !== path) throw new Error("导入目录没有注册为独立项目。");
    if (store.getState().active.contextId !== "local") throw new Error("项目已导入，请切回本机工作区打开。");
    focusSyncEnvironment({ ...identity, pluginId: "cadre.gear-zero-help", contributionId: "cadre.gear-zero-help.delivery", workspacePath: path, sessionId: undefined }, environment);
    const opened = await openPlugin({ store }, { pluginId: "cadre.gear-zero-help", contributionId: "cadre.gear-zero-help.delivery", title: "接单交付" },
      { machineId: identity.machineId, workspacePath: path }, { contextId: identity.contextId });
    if (opened !== "opened") throw new Error("项目已导入，请从项目列表打开接单交付。");
  },
  async openHelpLobby(identity, environment) {
    const target = { ...identity, pluginId: "cadre.gear-zero-help", contributionId: "cadre.gear-zero-help.editor", workspacePath: undefined, sessionId: undefined };
    focusSyncEnvironment(target, environment);
    const opened = await openPlugin({ store }, { pluginId: target.pluginId, contributionId: target.contributionId, title: "接单助手" },
      { machineId: identity.machineId }, { contextId: identity.contextId });
    if (opened !== "opened") throw new Error("请从插件商店打开接单助手。");
  },
 };
 const ideas = runtime.ideas!;
 runtime.catalogue = {
   current(identity) {
     if (!ideas.current(identity)) return false;
     const state = store.getState();
     if (identity.sessionId) {
       const session = state.sessions.get(identity.sessionId);
       if (!session || session.machineId !== identity.machineId || session.cwd !== identity.workspacePath) return false;
     }
     return true;
   },
   scope: ideas.scope,
   prepare(identity, text) {
     if (!identity.sessionId) throw new Error("Open this catalogue from a writable chat.");
     const existing = store.getState().composerSeeds.get(identity.sessionId) ?? "";
     if (existing === text || existing.endsWith(`\n\n${text}`)) return true;
     const next = existing ? `${existing}\n\n${text}` : text;
     if (next.length > 48_000) throw new Error("The pending draft is full.");
     store.getState().seedComposer(identity.sessionId, next);
     return true;
   },
   shelves: {
     current: identity => runtime.catalogue!.current(identity),
     scope: ideas.scope,
     libraryScope: identity => JSON.stringify(["library", selectViewerUserId(store.getState()), identity.machineId]),
     watch(listener) { const offState = store.subscribe(listener), offPlugins = onMachinePluginsChanged(listener); return () => { offState(); offPlugins(); }; },
     async openOrigin(identity, path, current, validate) {
       if (!current()) return false;
       await validate();
       const opened = await openPlugin({ store }, { pluginId: "cadre.game-design", contributionId: "cadre.game-design.assets", title: "Game Assets" }, { machineId: identity.machineId, workspacePath: path }, { contextId: identity.contextId, stillWanted: current });
       return opened === "opened";
     },
   },
   services(identity) {
     if (!ideas.current(identity)) throw new Error("The catalogue connection changed.");
     const image = machinePlugin(identity.machineId, "cadre.asset-studio");
     const model = machinePlugin(identity.machineId, "cadre.3d-previewer");
     return [
       { id: "image", status: image?.enabled === false ? "disabled" : image ? "available" : "unknown", message: "provider readiness" },
       { id: "model", status: model?.enabled === false ? "disabled" : "unknown" },
     ];
   },
   providerReady(identity, pluginId, contributionId) {
     return pluginContributionStatus(identity.machineId, pluginId, contributionId) === "enabled";
   },
   async open(identity, target, game, signal, expectedGameId) {
     if (signal.aborted || !ideas.current(identity)) throw new Error("The catalogue connection changed.");
     const targets = {
       toolbox: { pluginId: "cadre.game-design", contributionId: "cadre.game-design.toolbox", title: "Toolbox" },
       catalogue: { pluginId: "cadre.game-design", contributionId: "cadre.game-design.assets", title: "Game Assets" },
       design: { pluginId: "cadre.game-design", contributionId: "cadre.game-design.editor", title: "Game Design" },
       image: { pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor", title: "Asset Studio" },
       model: { pluginId: "cadre.3d-previewer", contributionId: "cadre.3d-previewer.editor", title: "3D Previewer" },
     } as const;
     const selected = targets[target as keyof typeof targets];
     if (!selected) throw new Error("Choose a catalogue or asset studio.");
     const opened = await openPlugin({ store }, selected, {
       machineId: identity.machineId, workspacePath: identity.workspacePath, sessionId: identity.sessionId,
     }, { contextId: identity.contextId, input: game || expectedGameId, stillWanted: () => !signal.aborted && ideas.current(identity) });
     return opened === "opened";
   },
 };
 runtime.build = {
   observeNative: (identity, project, selectedRunId) => observeNativeBuild({ getState: store.getState, current: ideas.current, watch: ideas.watch, contributionEnabled: machine => pluginContributionStatus(machine, "cadre.game-build", "cadre.game-build.execution-service") === "enabled", call: (target, method, params) => requirePluginHostRuntime().call(target, method, params) }, identity, project, selectedRunId),
   observe: (identity, project, selectedSessionId) => observeBuildProject({ getState: store.getState, readVcsSummary: sessionId => controller.readVcsSummary(sessionId) }, identity, project, selectedSessionId),
   scope: ideas.scope, current: ideas.current, watch: ideas.watch, draftAvailable: ideas.draftAvailable, openDraft: ideas.openDraft,
   async chooseProject(identity, signal) {
     return await choosePluginTarget({ link: "project", pluginTitle: "Choose a game project for this prepared work", options: [],
       contextId: identity.contextId ?? "local", directory: { machineId: identity.machineId } }, signal) ?? undefined;
   },
   async packaged(identity) {
     const snapshot = await controller.readMachinePlugins(identity.machineId);
     return snapshot.plugins.flatMap(plugin => (plugin.agentSkills ?? []).map(skill => ({
       pluginId: plugin.manifest.id, pluginName: plugin.manifest.name, version: plugin.manifest.version,
       name: skill.name, enabled: skill.enabled, available: plugin.enabled && !plugin.blocked?.length,
     })));
   },
   async readPackaged(identity, pluginId, name) {
     const snapshot = await controller.readMachinePlugins(identity.machineId), plugin = snapshot.plugins.find(item => item.manifest.id === pluginId);
     if (!plugin?.agentSkills?.some(skill => skill.name === name)) throw new Error("This daemon does not expose that packaged skill. Update the daemon or reload its plugin roster.");
     return readPluginAssetText(identity.machineId, pluginId, plugin.manifest.version, `skills/${name}/SKILL.md`);
   },
   async togglePackaged(identity, pluginId, name, enabled) {
     const owner = selectViewerUserId(store.getState());
     await controller.setMachineSkillEnabled(identity.machineId, pluginId, name, enabled, {
       stillWanted: () => owner === selectViewerUserId(store.getState()) && ideas.current(identity),
     });
   },
 };
 return runtime;
};

export const registerBundledWidgetBridges: BundledPluginHost["registerBundledWidgetBridges"] = registerDesktopPetBridge;

export const BundledPluginNotices: BundledPluginHost["BundledPluginNotices"] = GearZeroSyncNotice;
