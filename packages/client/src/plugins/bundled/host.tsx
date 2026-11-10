import { registerBlenderProgramPicker } from "../blenderProgramPicker.js";
import { registerBlenderInstaller } from "../blenderInstaller.js";
import { registerBlenderToolsBridge } from "../blenderToolsBridge.js";
import { registerGameModelBridge } from "../gameModelBridge.js";
/**
 * `#bundled-plugins/host`: the bundled plugins' bridges, host callbacks and notices. See `api.ts`.
 *
 * Moved here from `hostInstall.ts`, `main.tsx`, `PluginWidgetLayer.tsx` and `AppShell.tsx` so that
 * a checkout without `plugins/` swaps the whole of it for `host.none.ts` (#740).
 */
import { selectLocalMachineId, selectViewerUserId } from "../../store/context.js";
import { pluginTargetWritable, pluginWorkspace, pluginAnchorState } from "../hostInstall.js";
import { openDraftPane } from "../../workbench/openDraft.js";
import { registerGameCatalogueBridge, CATALOGUE_TARGETS } from "../gameCatalogueBridge.js";
import { registerGameLibraryBridge } from "../gameLibraryBridge.js";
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
import { onMachinePluginsChanged, pluginContributionStatus, machinePlugins } from "../../workbench/pluginRegistry.js";
import { addFolder } from "../../components/addFolder.js";
import { openPlugin } from "../../components/openPlugin.js";
import { choosePluginTarget } from "../../components/pluginTarget.js";
import { registerAssetStudioBridge } from "../assetStudioBridge.js";
import { registerThreeDPreviewerBridge } from "../threeDPreviewerBridge.js";
import { registerUiStudioBridge } from "../uiStudioBridge.js";
import { registerGodotPlayBridge } from "../godotPlayBridge.js";
import { registerPhoneCheckBridge } from "../phoneCheckBridge.js";
import { registerGamePreviewBridge } from "../gamePreviewBridge.js";
import { registerGearZeroSyncBridge } from "../gearZeroSyncBridge.js";
import { registerTripoBridge } from "../tripoBridge.js";
import { registerGearZeroAssetsBridge } from "../gearZeroAssetsBridge.js";
import { registerDesktopPetBridge } from "../desktopPetBridge.js";
import { chooseGodotPlayDirectory } from "../godotPlayDirectory.js";
import { focusSyncEnvironment, focusSyncProject, clearSyncFocus, syncFolderProject } from "../gearZeroSyncTasks.js";
import { GearZeroSyncNotice } from "../../components/GearZeroSyncNotice.js";
import type { BundledPluginHost } from "./api.js";
import { normalize } from "../../fs/sandbox.js";
import { LocalEvidenceCustody } from "../../evidence/localCustody.js";
import { registerImageEvidenceHost } from "../imageEvidenceHost.js";

export const registerBundledBridges: BundledPluginHost["registerBundledBridges"] = ({ store, fileSystemFor, pluginWorkspace, makeDir, writeFile, ideas, library, catalogue, build }) => {
  const unregisterCatalogue = catalogue ? registerGameCatalogueBridge(catalogue) : () => {};
  const unregisterLibrary = library ? registerGameLibraryBridge(library, fileSystemFor) : () => {};
  const unregisterCoordinator = registerProjectCoordinatorBridge();
  const unregisterProof = registerGameBuildProofBridge();
  const unregisterExecution = registerGameBuildExecutionBridge();
  const unregisterBuild = build ? registerGameBuildBridge(build) : () => {};
  const unregisterIdeas = ideas ? registerGameIdeasBridge(ideas) : () => {};
  const unregisterPhoneCheck = registerPhoneCheckBridge();
  const unregisterStudio = registerAssetStudioBridge();
  const unregisterModels = registerGameModelBridge();
  const unregisterBlender = registerBlenderToolsBridge();
  const unregisterBlenderPicker = registerBlenderProgramPicker({
    subscribe: listener => store.subscribe?.(listener) ?? (() => {}),
    isLocal(identity) {
      const state = store.getState();
      return typeof store.subscribe === "function" && state.active.contextId === "local" && selectLocalMachineId(state) === identity.machineId
        && pluginWorkspace(state, identity) !== undefined && pluginTargetWritable(state, identity);
    },
  });
  const unregisterBlenderInstaller = registerBlenderInstaller({
    subscribe: listener => store.subscribe?.(listener) ?? (() => {}),
    isLocal(identity) {
      const state = store.getState();
      return typeof store.subscribe === "function" && state.active.contextId === "local" && selectLocalMachineId(state) === identity.machineId
        && pluginWorkspace(state, identity) !== undefined && pluginTargetWritable(state, identity);
    },
  });
  const unregisterUiStudio = registerUiStudioBridge();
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
    unregisterPhoneCheck();
    unregisterBuild();
    unregisterIdeas();
    unregisterGearZeroAssets();
    unregisterGearZeroSync();
    unregisterStudio();
    unregisterModels();
    unregisterBlender();
    unregisterBlenderPicker();
    unregisterBlenderInstaller();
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
  const unregisterTripo = registerTripoBridge({isLocal(identity) {const state=store.getState();return state.active.contextId==="local" && selectLocalMachineId(state)===identity.machineId && (identity.contextId===undefined || identity.contextId==="local");}});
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
 runtime.catalogue = {
  providerReady(identity,pluginId,contributionId){const state=store.getState(),plugin=machinePlugins(identity.machineId).find(row=>row.manifest.id===pluginId);return runtime.catalogue!.current(identity)&&isPluginInstalled(state.installedPlugins,pluginId)&&!!plugin&&!plugin.blocked?.length&&pluginContributionStatus(identity.machineId,pluginId,contributionId)==="enabled";},
  services(identity){
   const state=store.getState();
   if(identity.contextId!==state.active.contextId||state.machines.get(identity.machineId)?.online!==true||pluginWorkspace(state,identity)===undefined)throw new Error('The bound game connection is unavailable.');
   const roster=machinePlugins(identity.machineId);
   return ([
    {id:'image',target:'image',title:'2D Asset Studio',description:'Image generation/editing and local grid/video extraction. Review provider readiness, current model and quote in the studio.'},
    {id:'model',target:'model',title:'3D Asset Studio',description:'Inspect existing models. This tool does not advertise model generation.'},
    {id:'assets',target:'catalogue',title:'Game Assets',description:'Actual requirements, local assets and explicit imports. Declared file bindings require runtime verification.'},
   ] as const).map(service=>{
    const target=CATALOGUE_TARGETS[service.target],plugin=roster.find(row=>row.manifest.id===target.pluginId),installed=isPluginInstalled(state.installedPlugins,target.pluginId);
    const status=!plugin?'unknown':!installed?'not-installed':plugin.blocked?.length?'blocked':pluginContributionStatus(identity.machineId,target.pluginId,target.contributionId)==='enabled'?'available':'disabled';
    return {...service,status,message:status==='available'?'Installed surface available; provider readiness and cost are checked there.':status==='blocked'?plugin!.blocked!.join(' '):status==='unknown'?'No bound-machine roster entry.':'Enable or install this tool on the bound machine.'};
   });
  },
  scope: identity => JSON.stringify([identity.contextId, identity.machineId, selectViewerUserId(store.getState()), pluginWorkspace(store.getState(), identity)]),
  current(identity) {
   const state = store.getState();
   return identity.contextId === state.active.contextId && state.machines.get(identity.machineId)?.online === true
    && pluginWorkspace(state, identity) !== undefined && pluginTargetWritable(state, identity)
    && isPluginInstalled(state.installedPlugins, identity.pluginId)
    && pluginContributionStatus(identity.machineId, identity.pluginId, identity.contributionId) === "enabled";
  },
  prepare(identity, text) {
   const state = store.getState(), session = state.sessions.get(identity.sessionId ?? "");
   if (!runtime.catalogue!.current(identity) || !identity.sessionId || !session || session.mode === "pty"
    || session.parentSessionId !== undefined || pluginAnchorState(state, identity).session !== "present" || text.length > 24000) return false;
   const previous = state.composerSeeds.get(identity.sessionId) ?? "";
   if (previous === text || previous.endsWith("\n\n" + text)) return true;
   const next = previous ? previous + "\n\n" + text : text;
   if (next.length > 48000) throw new Error("The pending composer draft is full. Review it before adding more context.");
   state.seedComposer(identity.sessionId, next);
   return true;
  },
  async open(identity, target, game, signal, expectedGameId) {
   const scope = runtime.catalogue!.scope(identity);
   const current = () => {
    const state = store.getState();
    return !signal.aborted && identity.contextId === state.active.contextId && state.machines.get(identity.machineId)?.online === true
     && pluginWorkspace(state, identity) !== undefined && runtime.catalogue!.scope(identity) === scope
     && isPluginInstalled(state.installedPlugins, identity.pluginId)
     && pluginContributionStatus(identity.machineId, identity.pluginId, identity.contributionId) === "enabled";
   };
   if (!current()) throw new Error("The game connection changed.");
   if (game || expectedGameId !== undefined) {
    const result = await requirePluginHostRuntime().call(identity, "catalogue.read", { game }) as { ok?: boolean; value?: { gameId?: string } };
    if (!current() || !result?.ok || result.value?.gameId !== expectedGameId) throw new Error("The selected game changed. Refresh before opening its tools.");
   }
   const workspacePath = normalize(pluginWorkspace(store.getState(), identity)! + (game ? "/" + game : ""));
   const opened = await openPlugin({ store }, CATALOGUE_TARGETS[target],
    { machineId: identity.machineId, workspacePath, sessionId: game ? undefined : identity.sessionId },
    { contextId: identity.contextId, stillWanted: current });
   if (opened !== "opened") throw new Error("Enable this asset tool on the bound machine before opening it.");
   return true;
  },
 };
 runtime.catalogue.shelves = {
  current: identity => store.getState().active.contextId === "local" && identity.contextId === "local"
   && selectLocalMachineId(store.getState()) === identity.machineId && runtime.catalogue!.current(identity),
  scope: identity => runtime.catalogue!.scope(identity),
  libraryScope: identity => runtime.ideas!.scope(identity),
  watch: listener => runtime.ideas!.watch(listener),
  async openOrigin(identity, path, current, validate) {
   const { registerPluginEditor } = await import("../../workbench/pluginPane.js");
   const api = await registerPluginEditor();
   await validate();
   const opened = await openPlugin({ store, open: async (ref, machineId) => {
    await validate();
    if (!current()) throw new Error("The shelf search changed.");
    return api.open(ref, machineId, ref.title);
   } }, CATALOGUE_TARGETS.toolbox,
    { machineId: identity.machineId, workspacePath: path }, { contextId: identity.contextId, stillWanted: current });
   return opened === "opened";
  },
 };
 runtime.library = {
   ...runtime.ideas!,
   async chooseFolder(identity, signal, initialPath) {
     return await choosePluginTarget({ link: "project", pluginTitle: "Choose a game folder", options: [],
       contextId: identity.contextId ?? "local", directory: { machineId: identity.machineId, initialPath } }, signal) ?? undefined;
   },
   async inspect(machineId, path) {
     const answer = await controller.inspectProject(machineId, path);
     if (!answer.inspection || answer.error) throw new Error(answer.error ?? "Folder inspection is unavailable.");
     return answer.inspection;
   },
   writeExclusive: (machineId, path, bytes, signal) => controller.writeFile(machineId, path, bytes, { signal, overwrite: false }),
   async openReviewedDraft(identity, path, registrationRoot, prompt, signal) {
     const scope = runtime.ideas!.scope(identity);
     const current = () => !signal.aborted && runtime.ideas!.scope(identity) === scope && runtime.ideas!.current(identity);
     if (!current()) throw new Error("The game connection changed.");
     if (!runtime.ideas!.draftAvailable(identity.machineId)) throw new Error("An unsent chat already exists. Finish it before opening a game chat.");
     const result = await controller.addDaemonProject(identity.machineId, path);
     if (result.path !== registrationRoot) throw new Error(`The registration root changed to ${result.path}. Review this folder again before opening chat.`);
     if (!current() || !runtime.ideas!.draftAvailable(identity.machineId)) throw new Error("An unsent chat appeared or the connection changed.");
     store.getState().setDraft(identity.machineId, { path, text: prompt });
     await openDraftPane(identity.machineId);
   },
 };
 const ideas = runtime.ideas!;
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
