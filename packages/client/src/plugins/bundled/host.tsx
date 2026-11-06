/**
 * `#bundled-plugins/host`: the bundled plugins' bridges, host callbacks and notices. See `api.ts`.
 *
 * Moved here from `hostInstall.ts`, `main.tsx`, `PluginWidgetLayer.tsx` and `AppShell.tsx` so that
 * a checkout without `plugins/` swaps the whole of it for `host.none.ts` (#740).
 */
import { registerImageEvidenceHost } from "../imageEvidenceHost.js";
import { LocalEvidenceCustody } from "../../evidence/localCustody.js";
import { selectViewerUserId } from "../../store/context.js";
import { selectLocalMachineId } from "../../store/context.js";
import { addFolder } from "../../components/addFolder.js";
import { openPlugin } from "../../components/openPlugin.js";
import { choosePluginTarget } from "../../components/pluginTarget.js";
import { registerAssetStudioBridge } from "../assetStudioBridge.js";
import { registerThreeDPreviewerBridge } from "../threeDPreviewerBridge.js";
import { registerUiStudioBridge } from "../uiStudioBridge.js";
import { registerGodotPlayBridge } from "../godotPlayBridge.js";
import { registerGamePreviewBridge } from "../gamePreviewBridge.js";
import { registerGameExportBridge } from "../gameExportBridge.js";
import { registerGearZeroSyncBridge } from "../gearZeroSyncBridge.js";
import { registerGearZeroAssetsBridge } from "../gearZeroAssetsBridge.js";
import { registerDesktopPetBridge } from "../desktopPetBridge.js";
import { chooseGodotPlayDirectory } from "../godotPlayDirectory.js";
import { focusSyncEnvironment, focusSyncProject, clearSyncFocus, syncFolderProject } from "../gearZeroSyncTasks.js";
import { GearZeroSyncNotice } from "../../components/GearZeroSyncNotice.js";
import type { BundledPluginHost } from "./api.js";

export const registerBundledBridges: BundledPluginHost["registerBundledBridges"] = ({ store, fileSystemFor, pluginWorkspace, makeDir, writeFile }) => {
  const unregisterStudio = registerAssetStudioBridge();
  const unregisterUiStudio = registerUiStudioBridge();
  const unregisterGodotPlay = registerGodotPlayBridge({
    workspaceFor(identity) { return pluginWorkspace(store.getState(), identity); },
    isLocal(identity) {
      const state = store.getState();
      return state.active.contextId === "local" && selectLocalMachineId(state) === identity.machineId
        && pluginWorkspace(state, identity) !== undefined;
    },
  });
  const unregisterGameExport = registerGameExportBridge({
    isLocal(identity) {
      const state = store.getState();
      return state.active.contextId === "local" && selectLocalMachineId(state) === identity.machineId
        && (identity.contextId === undefined || identity.contextId === "local")
        && pluginWorkspace(state, identity) !== undefined;
    },
  });
  const unregister = () => {
    unregisterGameExport();
    unregisterImageEvidence();
    unregisterGamePreview();
    unregisterGearZeroAssets();
    unregisterGearZeroSync();
    unregisterStudio();
    unregisterUiStudio();
    unregisterPbr();
    unregisterGodotPlay();
  };
  let localCustody: LocalEvidenceCustody | undefined;
  const scopeFor = (identity: import("../../workbench/pluginBridge.js").PluginMachineBridgeIdentity) => {
      const state = store.getState();
      const workspace = pluginWorkspace(state, identity);
      if (state.active.contextId !== "local" || selectLocalMachineId(state) !== identity.machineId || !workspace) return undefined;
      localCustody ??= new LocalEvidenceCustody(window.localStorage);
      return localCustody.scope(selectViewerUserId(state), identity.machineId, workspace);
  };
  const prepare = async (identity: import("../../workbench/pluginBridge.js").PluginMachineBridgeIdentity, draft: import("../../evidence/controller.js").EvidenceDraft, sourceCurrent: () => boolean) => {
    const { prepareEvidenceDelivery } = await import("../evidenceDelivery.js");
    return prepareEvidenceDelivery({ store, scopeFor, sourceCurrent, ...(makeDir ? { makeDir } : {}), ...(writeFile ? { writeFile } : {}) }, identity, draft);
  };
  const unregisterPbr = registerThreeDPreviewerBridge({
    evidence: { store, scopeFor, prepare },
    workspaceFor: (machineId, sessionId, workspacePath, contextId) => pluginWorkspace(store.getState(), { machineId, sessionId, workspacePath, contextId }),
    fileSystemFor,
  });
  const unregisterImageEvidence = registerImageEvidenceHost({ store, scopeFor, prepare });
  const unregisterGamePreview = registerGamePreviewBridge({
    evidenceScope: scopeFor, prepareEvidence: prepare,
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

export const bundledPluginRuntime: BundledPluginHost["bundledPluginRuntime"] = ({ store, controller }) => ({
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
});

export const registerBundledWidgetBridges: BundledPluginHost["registerBundledWidgetBridges"] = registerDesktopPetBridge;

export const BundledPluginNotices: BundledPluginHost["BundledPluginNotices"] = GearZeroSyncNotice;
