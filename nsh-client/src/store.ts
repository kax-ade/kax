import { SessionHistoryResult } from "../../packages/protocol/src/history";
import { credentialRefusalText, type RefusedAccount } from "../../packages/client/src/relay/credentialRefusalText";
import { VcsRemoteResult, VcsDiffResult, VcsSummaryResult, type VcsSummaryResultMsg } from "../../packages/protocol/src/vcs";
import { batch, computed, effect, localeSettings, openUrl, signal, untracked } from "nsh";
import { activityLabel, notificationCatalog, sessionCatalog, setupActions, spawnCatalog } from "./locale";
import { createAlerts } from "./notifications";
import { messageCoinState } from "./messageCoins";
import { olderRounds, roundIndex, withEarlierRounds } from "./roundIndex";
import {syncHost,syncId,type SyncTab} from "./sync";
import {assetLibrary,assetsId,type AssetTab} from "./assetLibrary";
import { resolveModelId, vendorCatalog, visibleModelOptions } from "./models";
import { modelOptionFor, modelOptionsFor } from "../../packages/client/src/components/modelOptions";
import { replyLanguageForMessage } from "../../packages/client/src/store/replyLanguage";
import { askParentBlock, askParentDraft, subagentControls } from "../../packages/client/src/components/subagentActions";
import { attachmentReference, foldAttachmentPaths, type PendingAttachment } from "./attachments";
import { rewindState } from "./rewind";
import { replyCommands } from "./replyCommands";
import { draftRecovery, type DraftStorage } from "./draftRecovery";
import { createInbox } from "./inbox";
import { engineControl } from "./engine";
import { machineEnrollment } from "./enrol";
import { sessionFiling } from "./filing";
import { promptAssistance } from "./assistance";
import { activityTime, boundLocalMachine, chatTitle } from "./sessionView";
import { providerForkState } from "./providerFork";
import { activeEndpointModels, UNKNOWN_ENDPOINT, type EndpointModels } from "../../packages/client/src/components/machine/modelEntries";
import { vendors as modelVendors } from "./providerFork";
import { spawn } from "../../packages/client/src/i18n/catalogs/en/spawn";
import { session } from "../../packages/client/src/i18n/catalogs/en/session";
import { KAX_COMMANDS, parseSlashInput, type SlashIntent } from "../../packages/client/src/components/transcript/slashCommands";
import { CommandsListResult, type SlashCommand } from "../../packages/protocol/src/events";
import { recentChips } from "../../packages/client/src/components/draft/recentChips";
import { isControllable, isTerminal, type LoopRow } from "../../packages/client/src/components/transcript/automation";
import { checkoutRegistration, projectEntries, registeredFolder, registeredProject, projectKey, pathKey, sharedFolders, type ProjectEntry } from "./projects";
import { rememberDraftLocation, type DraftLocationReceipt } from "../../packages/client/src/store/draftLocations";
import { recallMachine, recallSession, rememberMachine, rememberSession } from "../../packages/client/src/store/selectionMemory";
import { sharedProjectStore } from "./sharedProjects";
import { memberRoster } from "./workspaceMembers";
import { workspaceInvites } from "./workspaceInvites";
import { workspaceArchives } from "./workspaceArchives";
import { machineGrants } from "./machineGrants";
import { canManageWorkspace, resolveWorkspaceTrust } from "./workspaceTrust";
import { takeoverState } from "./takeover";
import { branchState } from "./branch";
import { contextControlState } from "./contextControls";
import { messageQueue } from "./messageQueue";
import { mcpState } from "./mcp";
import { vendorCanSetModel } from "../../packages/protocol/src/binding";
import { terminalAvailability } from "../../packages/client/src/components/terminalAvailability";
import { vendorSelectable } from "../../packages/client/src/components/draft/vendorSelectable";
import type { MachineProvider } from "../../packages/protocol/src/binding";
import { PROVIDERS } from "../../packages/protocol/src/providers";
import { agentTerminal } from "./agentTerminal";
import { MentionState, Presence, Turn, WorktreeStatusEvent, type TurnMsg } from "../../packages/protocol/src/events";
import type { FileStatusEntry } from "../../packages/protocol/src/vcs";
import type { MentionRef } from "../../packages/protocol/src/mentions";
import { pendingFor } from "../../packages/client/src/components/transcript/mentions";
import { resolveDraftMentions, type PickedUser } from "../../packages/client/src/components/transcript/mentionDraft";
import { findMentionQuery, matchPeople, replaceMentionQuery } from "../../packages/client/src/components/transcript/mentionQuery";
import { permissionBarState } from "../../packages/client/src/components/permissionBar";
import { agentQuestionState } from "../../packages/client/src/components/agentQuestions";
import { localWorktrees } from "./worktrees";
import { sessionWorktree } from "./sessionWorktree";
import { isAutomatedSession, isListedRow, partitionAutomated } from "../../packages/client/src/store/automated";
import {
  KaxClient,
  LocalDaemon,
  LocalGit,
  NativePlugins,
  RelayAccounts,
  RelayFleetClient,
} from "kax-native";
import { markdownTarget, parseFileTarget } from "./links";
import { fileChecks, ignoredPaths, machineHomes } from "./fileChecks";
import { createSettingsStore } from "./settings";
import { createUpdates } from "./updates";
import { createCatalog } from "./catalog";
import { decodeDaemonEventTolerant } from "../../packages/protocol/src/envelope";
import type { MachinePluginsResultMsg } from "../../packages/protocol/src/plugins";
import { DEFAULT_INSTALLED_PLUGINS } from "../../packages/client/src/plugins/corePlugins";
import { REMOTE_FILES_ID, REMOTE_FILES_EDITOR, hasRemoteFilesEditor } from "../../packages/client/src/plugins/remoteFilesEditor";
import { pluginPinKey } from "../../packages/client/src/store/pins";
import { isUnderRoot, normalizePath, usesWindowsPaths } from "../../packages/protocol/src/paths";
import { cliEffortLevels, effortLevelsFor, effortOffered, effortToSend, isEffortWord, modelDefaultEffort } from "../../packages/client/src/components/effort";
import { taskOutputReader } from "./taskOutput";
import { rememberSectionFold } from "../../packages/client/src/components/summary/summaryModel";
import {
  buildTranscriptDisplay,
  emptyTranscriptState,
  reduceSessionEvent,
  type SessionTranscriptState,
  liveTimestamp,
} from "./transcript";
import type {
  ConnectionState,
  DaemonInfo,
  FsEntry,
  GitChangedFile,
  GitStatusState,
  LockSummary,
  MachineDialFailure,
  MachineModel,
  MachinePluginState,
  MachineSettingsRequest,
  MachineSettingsSection,
  NativePluginInventory,
  PendingApproval,
  PermissionModeName,
  PresenceViewer,
  ProjectInfo,
  RawSessionEvent,
  RelayAccountSummary,
  RemoteMachineInfo,
  SessionSummary,
  SettingsSection,
  ShellInfo,
  SidebarTab,
  TranscriptEntry,
  VendorName,
  WorkspacePageId,
  WorkspaceDialogId,
} from "./types";
import {
  basenameOf,
  closeReferenceTab,
  createPlaceholderTab,
  diffTabId,
  fileTabId,
  isMarkdown,
  openReferenceTab,
  REFERENCE_CAP,
  subagentTabId,
  switchSessionWorkspace,
  terminalTabId,
  type DiffReferenceTab,
  type FileReferenceTab,
  type ReferenceColumnState,
  type ReferenceTab,
  type SessionReferenceMemory,
  type SubagentReferenceTab,
  type TerminalReferenceTab,
} from "./workspace";

type TerminalSink = (data: string, isSnapshot: boolean) => void;

export function listedSessions(rows: SessionSummary[], show: boolean) {
  const { visible } = partitionAutomated(rows, { show });
  const roster = new Map(visible.map(row => [row.sessionId, row]));
  return visible.filter(row => isListedRow(row, roster));
}

// A picker can finish after navigation. Capture its key before awaiting it so the
// returned files always land in the original conversation.
export function draftField<T>(key: () => string, empty: T) {
  const fields = signal(new Map<string, T>());
  const read = () => fields().get(key()) ?? empty;
  const update = (change: (prev: T) => T, target = key()) => {
    fields.update(previous => {
      const next = new Map(previous);
      const value = change(previous.get(target) ?? empty);
      if (value === empty || (Array.isArray(value) && !value.length)) next.delete(target);
      else next.set(target, value);
      return next;
    });
  };
  function forget(matches:(key:string)=>boolean) {
    fields.update(previous => new Map([...previous].filter(([id]) => !matches(id))));
  }
  return Object.assign(read, { key, update, forget, set: (value: T) => update(() => value) });
}

export function createKaxStore(localClient = new KaxClient(), relayClient = new RelayFleetClient(), draftStorage?:DraftStorage) {
  const localNameProblem=signal("");
  function publishName(name:string) {
    localNameProblem.set("");
    if (connectionState()!=="connected") return;
    try { localClient.renameLocal(name); }
    catch (e) { localNameProblem.set(e instanceof Error?e.message:String(e)); }
  }
  const settingsStore = createSettingsStore(publishName);
  const exportingTheme=signal(false);
  async function exportTheme(){
    if(exportingTheme())return;
    exportingTheme.set(true);
    try{
      await LocalDaemon.exportTheme(JSON.stringify(settingsStore.palette.active(),null,2));
      settingsStore.problems.clear("Theme export");
    }catch(error){
      settingsStore.problems.report("Theme export",error);
    }finally{
      exportingTheme.set(false);
    }
  }
  function replyLanguage() {
    const prefs=settingsStore.settings();
    return replyLanguageForMessage(prefs.replyLanguage,prefs.locale,localeSettings().languages)??null;
  }
  const catalog=createCatalog(settingsStore.settings,settingsStore.update);

  // UI overlays, workspace pages & layout toggles (1:1 Tauri parity)
  const commandPaletteOpen = signal<boolean>(false);
  const settingsOpen = signal<boolean>(false);
  const settingsSection = signal<SettingsSection>("appearance");
  const pluginsOpen = signal<boolean>(false);
  const activeWorkspacePage = signal<WorkspacePageId | null>(null);
  const workspaceDialog = signal<WorkspaceDialogId | null>(null);
  const pluginStoreMachine=signal("");
  type MachineListener=(origin:"local"|"relay",msg:Record<string,unknown>)=>void;
  const gitListeners=new Set<MachineListener>();
  const searchListeners=new Set<MachineListener>();
  const nameListeners=new Set<MachineListener>();
  const setupListeners=new Set<MachineListener>();
  const setupOpen=signal(false);
  let setupDecided=false;
  function considerQuickSetup() {
    if (setupDecided || !settingsStore.loaded()) return;
    setupDecided=true;
    const page=activeWorkspacePage();
    if (settingsStore.settings().quickSetup.state!=="pending" || shared.selected() ||
        selectedSessionId() || draftMode() || (page && page!=="home") || settingsOpen() ||
        commandPaletteOpen() || machineSettingsTarget() || projectDialog() || workspaceDialog() || pluginsOpen()) return;
    setupOpen.set(true);
  }
  const nodeListeners=new Set<MachineListener>();
  const pluginListeners=new Set<MachineListener>();
  const providerControlListeners=new Set<MachineListener>();
  const fileActionListeners=new Set<MachineListener>();
  const ignored=ignoredPaths((origin,machine,root)=>
    (origin==="relay"?relayClient:localClient).vcsStatus(machine,root,true));
  const probes=fileChecks((origin,machine,path)=>{
    if (machineOffline(origin,machine)) throw Error(session.images.videoUnavailable);
    return (origin==="relay"?relayClient:localClient).statFile(machine,path);
  });
  const computerListeners=new Set<MachineListener>();
  const projectDialog = signal<{ entry: ProjectEntry; section: "General" | "Folders" | "Permissions" | "add" } | null>(null);
  const draftLocationMenu = signal<"folder" | "project" | null>(null);
  const projectFromDraft = signal<{key: string; machine: string; workspace: string} | null>(null);
  const machineSettingsTarget = signal<MachineSettingsRequest | null>(null);
  const workspaceShortcutHolds=signal(0);
  const sidebarHidden = signal<boolean>(false);
  function toggleSummarySection(id:string) {
    const folds = settingsStore.settings().summaryFolds;
    settingsStore.update({summaryFolds:rememberSectionFold(folds,id,!folds[id])});
  }
  const recentSearches = () => settingsStore.settings().recentSearches;

  // Phase 6 plugins state
  const machinePlugins = signal<Record<string, MachinePluginState[]>>({});
  // Diagnostics belong to exactly one roster snapshot, including when local is re-keyed.
  const rosterDetails=new WeakMap<MachinePluginState[],Pick<MachinePluginsResultMsg,"broken"|"unreadable"|"installing">>();
  const localHostGeneration=signal(0);
  function clearRelayPlugins() {
    const local = daemonInfo()?.machineId || "local";
    machinePlugins.update(rows => Object.hasOwn(rows,local) ? {[local]:rows[local]!} : {});
  }
  const localPluginInventory = signal<NativePluginInventory>(readInitialPluginInventory());

  // Local daemon state
  const connectionState = signal<ConnectionState>("disconnected");
  const replies=replyCommands(localClient,connectionState,()=>settingsStore.settings().daemonAddress?.trim()??"");
  const connectionError = signal<string | null>(null);
  const daemonUrl = signal<string | null>(null);
  const attemptedUrl = signal("");
  const daemonInfo = signal<DaemonInfo | null>(null);
  const lockSummary = signal<LockSummary | null>(readInitialLock());

  // Multi-machine relay fleet state (Phase 4)
  const relayAccounts = signal<RelayAccountSummary[]>(readInitialAccounts());
  const relayState = signal<ConnectionState>("disconnected");
  const relayError = signal<string | null>(null);
  const relayLost=signal(false);
  let resumeAfterDial:{revision:number;machine:string;id:string;listed:boolean}|undefined;
  function resumeListedChat() {
    const pending=resumeAfterDial;
    if (!pending?.listed || pending.revision!==relayRevision || relayState()!=="connected") return;
    resumeAfterDial=undefined;
    const s=activeSession();
    if (s?.origin!=="relay" || s.machineId!==pending.machine || s.sessionId!==pending.id || draftMode()) return;
    try {relayClient.attachSession(s.sessionId,transcripts()[s.sessionId]?.lastSeq??0);}
    catch (e) {relayError.set(String(e));}
  }
  const lastRoster=signal<number|null>(null);
  const disconnectDetail=signal("");
  let relayRevision=0;
  let navigationRevision=0;
  const dialing=signal(false);
  const disconnecting=signal(false);
  const signingOut=signal(false);
  const relayBusy=()=>dialing() || disconnecting() || signingOut() || relayState()==="connecting";
  const relayUrl = signal<string | null>(null);
  const relayAccountLabel = signal<string | null>(null);
  const relayAccountId = signal<string | null>(null);
  // Disconnect clears the roster and filter. Keep the open settings page tied
  // to its original endpoint until the user navigates away.
  const workspaceTarget = signal<{
    invite?:boolean;
    machines?:boolean;
    remote: boolean; name: string; workspace: string; filter: string; accountId: string | null; url: string | null;
  }>({remote:false, name:"Local", workspace:"", filter:"local", accountId:null, url:null});
  const remoteMachines = signal<RemoteMachineInfo[]>([]);
  const shared = sharedProjectStore(relayClient, remoteMachines, () => relayProjects(),()=>{
    // A revoked workspace must not transfer the selection to a local copy.
    selectedSessionId.set(null);
  });
  function archiveManager() {
    const target = workspaceTarget();
    const current = () => shared.workspaces().find(w=>w.workspaceId===target.workspace);
    return workspaceArchives(relayClient,target.workspace,
      ()=>!!current() && workspaceTarget()===target && target.workspace===shared.selected() &&
        target.url===relayUrl() && target.accountId===relayAccountId() && relayState()==="connected",
      ()=>!!current() && canManageWorkspace(current()!),remoteMachines);
  }
  function inviteManager() {
    const target = workspaceTarget();
    return workspaceInvites(relayClient,target.workspace,()=>{
      const w = shared.workspaces().find(w=>w.workspaceId===target.workspace);
      return !!w && canManageWorkspace(w) && workspaceTarget()===target && target.workspace===shared.selected() &&
        target.url===relayUrl() && target.accountId===relayAccountId() && relayState()==="connected";
    });
  }
  function workspaceMembers() {
    const target = workspaceTarget();
    return memberRoster(relayClient, () => {
      if (target !== workspaceTarget() || relayState() !== "connected" ||
          target.accountId !== relayAccountId() || target.url !== relayUrl() ||
          target.workspace !== shared.selected()) return;
      return shared.workspaces().find(w => w.workspaceId === target.workspace);
    }, remoteMachines, shared.refresh);
  }
  const dialFailures = signal<Record<string, MachineDialFailure>>({});
  const machineFilter = signal<string>("all"); // "all" | "local" | <machineId>

  // Sidebar & sessions
  const sidebarTab = signal<SidebarTab>("sessions");
  const sessionSearch = signal<string>("");
  const localProjects = signal<ProjectInfo[]>([]);
  type Candidate = { name: string; path: string; sessionCount: number; lastActiveAt: string; caution?: string };
  const importableFolders = signal<Candidate[]>([]);
  const refusedFolders = signal<{path:string;refusal:string}[]>([]);
  const vetting = signal(false);
  const importing = signal(false);
  const vetWaiters = new Set<()=>void>();
  effect(()=>{
    if (vetting()) return;
    for (const resolve of vetWaiters) resolve();
    vetWaiters.clear();
  });
  function awaitVetting() {
    return vetting() ? new Promise<void>(resolve=>vetWaiters.add(resolve)) : Promise.resolve();
  }
  const vetRequests = new Map<string, {chunk:Candidate[];timer:ReturnType<typeof setTimeout>}>();
  function resetVetting() {
    for (const {timer} of vetRequests.values()) clearTimeout(timer);
    vetRequests.clear();
    vetting.set(false);
    refusedFolders.set([]);
    importableFolders.set([]);
  }
  function finishVetting(id:string, answers:{path:string;refusal?:string|null;caution?:string|null}[] = []) {
    const job = vetRequests.get(id);
    if (!job) return;
    clearTimeout(job.timer);
    vetRequests.delete(id);
    const verdicts = new Map(answers.map(f => [pathKey(f.path),f]));
    const registered = new Set(localProjects().map(p=>p.path && pathKey(p.path)));
    const offered:Candidate[]=[];
    const refused:{path:string;refusal:string}[]=[];
    for (const folder of job.chunk) {
      const key = pathKey(folder.path);
      if (registered.has(key)) continue;
      const verdict = verdicts.get(key);
      if (verdict?.refusal) refused.push({path:folder.path,refusal:verdict.refusal});
      // Like Tauri, let the user choose an unanswered path explicitly, but
      // never suggest it in setup or let automatic registration pick it up.
      else offered.push({...folder,caution:verdict ? verdict.caution ?? undefined : "unchecked"});
    }
    batch(()=>{
      refusedFolders.update(prev=>[...prev,...refused]);
      if (offered.some(f=>f.caution==="unchecked")) workspaceNotice.set(setupActions(settingsStore.settings().locale).retryChecks);
      importableFolders.update(prev=>[...prev,...offered].sort((a,b)=>Number(!!a.caution)-Number(!!b.caution)));
      vetting.set(vetRequests.size > 0);
    });
  }
  function vetFolders(candidates: Candidate[]) {
    resetVetting();
    for (let start = 0; start < candidates.length; start += 500) {
      const chunk = candidates.slice(start, start + 500);
      const id = "vet-" + ++projectRequest;
      const timer = setTimeout(()=>finishVetting(id),30000);
      vetRequests.set(id, {chunk,timer});
      vetting.set(true);
      try {
        localClient.vetFolders(daemonInfo()?.machineId || "local", chunk.map(f => f.path), id);
      } catch (err) {
        finishVetting(id);
        workspaceNotice.set(String(err));
      }
    }
  }
  let registryReady = false;
  let projectRequest = 0;
  const previews = new Map<string, (path?: string, error?: string) => void>();
  function previewFolder(path: string) {
    return new Promise<string>((resolve, reject) => {
      const id = "inspect-" + ++projectRequest;
      const timer = setTimeout(() => previews.get(id)?.(undefined, "Folder preview timed out."), 30000);
      previews.set(id, (root, error) => {
        clearTimeout(timer);
        previews.delete(id);
        if (root) resolve(root);
        else reject(new Error(error || "Could not preview this folder."));
      });
      try { localClient.inspectFolder(daemonInfo()?.machineId || "local", path, id); }
      catch (err) { previews.get(id)?.(undefined,String(err)); }
    });
  }
  let pendingProject: {
    requestId?: string;
    removing?: string;
    removed?: ProjectInfo;
    finish: (project?: ProjectInfo, error?: string) => void;
  } | null = null;

  type Change = { path: string; parent?: string } | { remove: string };
  let tail = Promise.resolve();
  const changing = signal(false);
  function changeProject(action: Change, allowed?:()=>boolean) {
    const next = tail.then(() => {
      if (allowed && !allowed()) throw new Error("The folder selection changed. Review it before importing.");
      return dispatchProject(action);
    });
    tail = next.then(() => {}, () => {});
    return next;
  }
  function dispatchProject(action: Change) {
    return new Promise<ProjectInfo>((resolve, reject) => {
      const machine = daemonInfo()?.machineId;
      if (!machine || connectionState() !== "connected") throw new Error("Connect to the local engine first.");
      changing.set(true);
      const requestId = "path" in action ? `project-${Date.now()}-${++projectRequest}` : undefined;
      const timer = setTimeout(() => pendingProject?.finish(undefined, "Folder change timed out. Refresh to check its status."), 30000);
      pendingProject = {
        requestId,
        removing: "remove" in action ? action.remove : undefined,
        finish(project, error) {
          clearTimeout(timer);
          pendingProject = null;
          changing.set(false);
          if (project) resolve(project);
          else reject(new Error(error || "Could not update the project."));
        },
      };
      try {
        if ("remove" in action) localClient.removeProject(action.remove);
        else localClient.addProject(machine, action.path, requestId!, action.parent ?? null);
      } catch (err) {
        pendingProject.finish(undefined, String(err));
      }
    });
  }
  const relayProjects = signal<ProjectInfo[]>([]);
  const localSessions = signal<SessionSummary[]>([]);
  const worktrees = localWorktrees(localClient,localProjects,localSessions);
  const relaySessions = signal<SessionSummary[]>([]);
  const selectedSessionId = signal<string | null>(null);

  // Models & presence (Phase 3 & 4)
  const catalogs = signal(new Map<string,MachineModel[]>());
  const catalogKey = (origin:"local"|"relay", id:string) => origin === "local" ? "local" : "relay:"+id;
  const catalogFor = (origin:"local"|"relay",id:string) => catalogs().get(catalogKey(origin,id)) ?? [];
  const machineModels = () => catalogFor(spawnOrigin(),spawnMachineId());
  function draftModels(vendor:VendorName):MachineModel[] {
    return modelsFor(spawnOrigin(),spawnMachineId(),vendor);
  }
  const modelSettingsKey = (origin:"local"|"relay", id:string) =>
    origin==="local" ? daemonInfo()?.machineId || id : id;
  // Keep the last discovery visible during a refresh, but never pin it
  // indefinitely when a machine stops answering.
  const endpoints=signal(new Map<string,Partial<Record<VendorName,EndpointModels>>>());
  const providerRows=signal(new Map<string,MachineProvider[]>());
  const reads=new Map<string,{request:string;timer:ReturnType<typeof setTimeout>;verify:boolean;machine:string}>();
  const checked=new Map<string,string>();
  const checking=new Map<string,{request:string;timer:ReturnType<typeof setTimeout>;machine:string;refresh:boolean}>();
  function stopChecking(key:string) {
    const pending=checking.get(key);
    if (pending) clearTimeout(pending.timer);
    checking.delete(key);
  }
  function verifyDraftProviders(origin:"local"|"relay",machine:string,rows:MachineProvider[],draftRead:boolean) {
    const key=catalogKey(origin,machine);
    const signature=rows.filter(row=>row.probe?.state==="unprobed").map(row=>row.vendor).sort().join(",");
    if (!signature) {
      checked.delete(key);
      if (!rows.some(row=>row.probe?.state==="probing")) stopChecking(key);
      return;
    }
    if (!draftRead || !draftMode() || spawnOrigin()!==origin || draftMachine()!==machine ||
        checked.get(key)===signature || checking.has(key) || machineWriteBlock(origin,machine)) return;
    try {
      const request=(origin==="relay"?relayClient:localClient).probeProviders(machine);
      checked.set(key,signature);
      // Up to three sequential CLI turns, each with a 30-second daemon deadline.
      const timer=setTimeout(()=>{
        checking.delete(key);
        checked.delete(key);
      },120000);
      checking.set(key,{request,timer,machine,refresh:false});
    } catch { /* Retry on the next draft read. Older daemons omit probe entirely. */ }
  }
  function finishProfiles(key:string) {
    const pending=reads.get(key);
    if (pending) clearTimeout(pending.timer);
    reads.delete(key);
  }
  function forgetProfiles(key:string) {
    stopChecking(key);
    checked.delete(key);
    endpoints.update(prev=>{const next=new Map(prev);next.delete(key);return next;});
    providerRows.update(prev=>{const next=new Map(prev);next.delete(key);return next;});
  }
  function readModelProfiles(origin:"local"|"relay",machine:string,verify=false) {
    const key=catalogKey(origin,machine);
    const prior=reads.get(key);
    verify ||= prior?.machine===machine && prior.verify;
    finishProfiles(key);
    try {
      const request=(origin==="relay"?relayClient:localClient).readProviders(machine);
      const timer=setTimeout(()=>{
        if (reads.get(key)?.request!==request) return;
        reads.delete(key);
        forgetProfiles(key);
      },15000);
      reads.set(key,{request,timer,verify,machine});
      return request;
    } catch (error) {
      forgetProfiles(key);
      throw error;
    }
  }
  function endpointFor(origin:"local"|"relay",machine:string,vendor:VendorName) {
    return endpoints().get(catalogKey(origin,machine))?.[vendor]??UNKNOWN_ENDPOINT;
  }
  function modelsFor(origin:"local"|"relay", id:string, vendor:string) {
    const machine=origin==="local"?daemonInfo():remoteMachines().find(m=>m.machineId===id);
    if (machine?.capabilities?.length && !machine.capabilities.includes(vendor)) return [];
    // As in useAvailableModels, silence permits the vendor default. A
    // non-empty advertisement is authoritative even when it omits default.
    const rows = catalogFor(origin,id).filter(m=>m.vendor === vendor);
    return rows.length ? rows : [{id:"default",label:"Default",vendor}];
  }
  function clearCatalogs(origin:"local"|"relay") {
    for (const key of reads.keys()) if ((key==="local")===(origin==="local")) finishProfiles(key);
    for (const key of checking.keys()) if ((key==="local")===(origin==="local")) stopChecking(key);
    for (const key of checked.keys()) if ((key==="local")===(origin==="local")) checked.delete(key);
    providerRows.update(prev=>new Map([...prev].filter(([k])=>(k==="local")!==(origin==="local"))));
    endpoints.update(prev=>new Map([...prev].filter(([k])=>(k==="local")!==(origin==="local"))));
    catalogs.update(prev => new Map([...prev].filter(([k]) => (k === "local") !== (origin === "local"))));
  }
  const presenceBySession = signal(new Map<string, PresenceViewer[]>());
  const leases=signal(new Map<string,TurnMsg>());
  const worktreeFiles=signal(new Map<string,FileStatusEntry[]>());
  const knownPeople = signal(new Map<string,Map<string,PresenceViewer>>());
  const mentions = signal(new Map<string,Record<string,number>>());
  const namespace = (origin:string)=>origin==="local" ? "local" : JSON.stringify([relayUrl(),relayAccountId()]);
  const presenceKey = (origin:string,machine:string,sessionId:string) =>
    JSON.stringify([namespace(origin),origin==="local"?"local":machine,sessionId]);
  function viewersFor(s:SessionSummary) {
    return s.origin ? presenceBySession().get(presenceKey(s.origin,s.machineId,s.sessionId)) ?? [] : [];
  }
  function sessionMentions(s:SessionSummary) {
    if (!s.origin || (s.origin==="local" ? connectionState() : relayState())!=="connected") return 0;
    const user=s.origin==="local" ? "local-nsh" : relayClient.relayUserId;
    const pending=mentions().get(presenceKey(s.origin,s.machineId,s.sessionId));
    return user && pending && Object.hasOwn(pending,user) ? pendingFor(pending,user) : 0;
  }
  effect(()=>{
    const local = connectionState()==="connected";
    const relay = relayState()==="connected";
    const online = new Set(remoteMachines().filter(m=>m.online).map(m=>m.machineId));
    function live(key:string) {
      const [origin,machine] = JSON.parse(key);
      return origin==="local" ? local : relay && origin===namespace("relay") && online.has(machine);
    }
    const viewers = presenceBySession();
    if ([...worktreeFiles().keys()].some(k=>!live(k))) worktreeFiles.set(new Map([...worktreeFiles()].filter(([k])=>live(k))));
    if ([...leases().keys()].some(k=>!live(k))) leases.set(new Map([...leases()].filter(([k])=>live(k))));
    const owed = mentions();
    const known = knownPeople();
    const kept = new Map([...known].filter(([origin])=>origin==="local"?local:relay && origin===namespace("relay")));
    if (known.size!==kept.size) knownPeople.set(kept);
    if ([...viewers.keys()].some(k=>!live(k))) presenceBySession.set(new Map([...viewers].filter(([k])=>live(k))));
    if ([...owed.keys()].some(k=>!live(k))) mentions.set(new Map([...owed].filter(([k])=>live(k))));
  });
  const modelPickerOpen = signal<boolean>(false);
  let lastSwitch: {binding:string;id:string;at:number;sessionId:string;machine:string;origin?:string;state?:string}|undefined;

  // Transcripts & composer
  const transcriptCache = signal<Record<string, SessionTranscriptState>>({});
  // Different memberships can see the same machine/session pair. A replay cursor
  // or unsent attachment must never cross that boundary.
  const transcriptKey = (s: Pick<SessionSummary,"origin"|"machineId"|"sessionId">) =>
    JSON.stringify([s.origin === "relay" ? namespace("relay") : s.origin, s.machineId, s.sessionId]);
  const sessionTitle=(s:SessionSummary)=>chatTitle(s,()=>{
    const history=transcriptCache()[transcriptKey(s)];
    return (s.vendor==="codex"?history?.firstCodexPrompt:history?.firstPrompt) ?? sessionCatalog(settingsStore.settings().locale).sessionList.untitled;
  });
  const chatKey = () => {
    const sess = activeSession();
    return sess ? transcriptKey(sess) : JSON.stringify([namespace("relay"), null, selectedSessionId()]);
  };
  const composerDraft = draftField(chatKey, "");
  const focusChat = signal(0);
  const picked = draftField<PickedUser[]>(chatKey,[]);
  const composerAttachError = draftField<string | null>(chatKey, null);
  const composerReads = draftField<symbol[]>(chatKey, []);
  const attachmentReads = () => composerReads().length;
  const composerFiles = draftField<PendingAttachment[]>(chatKey, []);
  const sending = draftField(chatKey, false);

  // Inline New Chat draft (DraftPanel parity)
  const draftMode = signal<boolean>(false);
  let draftWorkspace = "";
  const spawnMachineId = signal<string>("local");
  const spawnOrigin = signal<"local" | "relay">("local");
  const spawning = signal(false);
  const draftError = signal<string | null>(null);
  const spawnFailure=signal<{origin:"local"|"relay";reason:string}|null>(null);
  const draftMachine = () => spawnOrigin() === "local" ? daemonInfo()?.machineId || spawnMachineId() : spawnMachineId();
  // The local daemon announces its machine ID after a draft can already be
  // open. Keep local edits scoped to the configured endpoint across that event.
  const draftKey = () => JSON.stringify([namespace(spawnOrigin()), spawnOrigin()==="local"
    ? settingsStore.settings().daemonAddress?.trim() || "local" : spawnMachineId(), shared.selected()]);
  const draftAttachError = draftField<string | null>(draftKey, null);
  const draftFiles = draftField<PendingAttachment[]>(draftKey, []);
  const draftReads = draftField<symbol[]>(draftKey, []);
  const draftReading = computed(()=>draftReads().length>0);
  const recovery = draftRecovery(draftKey,draftStorage);
  const {text:draftText,model:draftModel,vendor:spawnVendor,permission:draftPermissionMode,choice:draftChoice}=recovery;
  type Spawn = {
    first?:Extract<SlashIntent,{kind:"loop"|"loopStatus"}>;
    location?: DraftLocationReceipt;
    effort?: {vendor:VendorName;level:string};
    origin: "relay" | "local";
    machine: string;
    key: string;
    requestId?: string;
    text: string;
    timer?: ReturnType<typeof setTimeout>;
  };
  let pending: Spawn | null = null;

  function finishSpawn(error: string | null) {
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    pending = null;
    spawning.set(false);
    draftError.set(error);
  }

  function matchesSpawn(origin: "local" | "relay", msg: Record<string, unknown>) {
    return pending?.requestId && pending.requestId === msg.requestId && pending.origin === origin &&
      (origin === "local" || pending.machine === msg.sourceMachineId) ? pending : null;
  }

  // Unified Session + Reference Workspace (I1–I4)
  const referenceState = signal<ReferenceColumnState>({ tabs: [], activeTabId: null });
  const referenceMemory = signal<Record<string, SessionReferenceMemory>>({});
  const workspaceNotice = signal<string | null>(null);
  // Auto registration was previously an inert switch, defaulting to true.
  // Only an explicit choice in this version authorizes automatic registration.
  const failedAuto = new Set<string>();
  const allowRegistration = () => !setupOpen() && settingsStore.settings().autoRegisterFolders &&
    settingsStore.settings().autoRegisterChosen && connectionState() === "connected" &&
    !projectDialog() && !["importProjects","newProject"].includes(activeWorkspacePage() ?? "");
  effect(() => {
    if (!allowRegistration() || changing()) return;
    const folders = importableFolders();
    const timer = setTimeout(async () => {
      if (changing() || !allowRegistration()) return;
      for (const f of folders) {
        const key = JSON.stringify([daemonInfo()?.machineId, pathKey(f.path)]);
        const handled = settingsStore.settings().autoRegisteredFolders;
        if (f.caution || handled.includes(key) || failedAuto.has(key)) continue;
        try {
          await changeProject({path:f.path});
          settingsStore.update({autoRegisteredFolders:[...handled,key]});
        } catch (err) {
          failedAuto.add(key);
          workspaceNotice.set(String(err));
        }
        break;
      }
    }, 200);
    return () => clearTimeout(timer);
  });

  // Sidebar Files & Git state
  const currentDir = signal<string>("");
  const currentDirOrigin = signal<"local" | "relay">("local");
  const currentDirMachineId = signal<string>("local");
  const parentDir = signal<string | null>(null);
  const dirEntries = signal<FsEntry[]>([]);
  const dirLoading = signal<boolean>(false);
  const dirError = signal<string | null>(null);

  const gitStatus = signal<GitStatusState>({
    isRepo: false,
    branch: "",
    files: [],
    error: null,
  });

  // File save state
  const savingFileId = signal<string | null>(null);
  const fileStatusMessage = signal<string | null>(null);

  // Terminal stream buffers & subscriptions
  const terminalBuffers = new Map<string, string>();
  const terminalSinks = new Map<string, Set<TerminalSink>>();

  function readInitialLock(): LockSummary | null {
    try {
      return JSON.parse(LocalDaemon.readLockSummary(null)) as LockSummary;
    } catch {
      return null;
    }
  }

  function readInitialAccounts(): RelayAccountSummary[] {
    try {
      return JSON.parse(RelayAccounts.listAccounts(null)) as RelayAccountSummary[];
    } catch {
      return [];
    }
  }

  function readInitialPluginInventory(): NativePluginInventory {
    try {
      return JSON.parse(NativePlugins.listInstalledPackages(null)) as NativePluginInventory;
    } catch {
      return {
        pluginsDir: "",
        exists: false,
        daemonPackages: [],
        nshPackages: [],
      };
    }
  }

  const projects = computed<ProjectInfo[]>(() => {
    if (shared.selected()) {
      const workspace = shared.workspaces().find(w => w.workspaceId === shared.selected());
      return workspace ? sharedFolders(workspace).map(folder=>{
        if (!folder.machineId) return folder;
        const known=checkoutRegistration(relayProjects(),folder.machineId,folder.path??"",folder.projectId);
        return {...folder,origin:"relay" as const,health:known?.health,projectId:known?.projectId ?? folder.projectId};
      }) : [];
    }
    const filter = machineFilter();
    const local = localProjects().map(p => {
      const name = settingsStore.settings().projectNames[projectKey(p)];
      return name ? { ...p, name } : p;
    });
    if (filter === "local") return local;
    if (filter === "all") return [...local, ...relayProjects()];
    return relayProjects().filter(p => p.machineId === filter);
  });

  // Background requests belong to their transport, even when their workspace
  // isn't visible. Never reconcile them against the session-ID-only view.
  const allRosters=computed(()=>[...localSessions(),...relaySessions()]);
  const sessions = computed<SessionSummary[]>(() => {
    const byId = new Map<string, SessionSummary>();
    for (const s of relaySessions()) {
      if (!byId.has(s.sessionId)) byId.set(s.sessionId, { ...s, origin: "relay" });
    }
    // The same daemon can be connected directly and through its workspace.
    // Keep the local copy out of the workspace before indexing by session ID.
    const workspace=shared.selected();
    for (const s of localSessions()) {
      if (workspace && byId.has(s.sessionId)) continue;
      byId.set(s.sessionId, { ...s, origin: "local" });
    }
    return [...byId.values()];
  });

  // Existing views index by session id. A roster change must never reattribute
  // a transcript (including open prompts or replay cursors) to a different host.
  const transcripts = computed(() => {
    const cache = transcriptCache();
    const visible: Record<string, SessionTranscriptState> = Object.create(null);
    for (const s of sessions()) {
      const value = cache[transcriptKey(s)];
      if (value) visible[s.sessionId] = value;
    }
    return visible;
  });

  function isSessionArchived(session: SessionSummary): boolean {
    return session.done === true;
  }

  // Keep other workspaces' claims for exclusion only. When two workspaces
  // claim the exact same folder or ID, the active workspace wins the tie.
  const claims=computed(()=>[
    ...projects(),
    ...shared.workspaces().filter(w=>w.workspaceId!==shared.selected()).flatMap(sharedFolders),
  ]);
  function registeredChat(s:SessionSummary){
    const workspace=shared.selected();
    return workspace ? s.origin==="relay" && shared.inWorkspace(s.machineId,workspace) && !!registeredFolder(s,claims(),workspace)
      : !!registeredFolder(s,s.origin==="relay"?relayProjects():localProjects());
  }
  const listed = computed(() => listedSessions(sessions(), settingsStore.settings().showAutomatedSessions)
    .filter(registeredChat));
  function inSidebar(s:SessionSummary) {
    if (shared.selected()) {
      const host=sidebarMachine();
      return !!host && s.origin==="relay" && s.machineId===host.machineId;
    }
    const filter=machineFilter();
    return filter==="all" || (filter==="local"?s.origin==="local":s.origin==="relay" && s.machineId===filter);
  }
  const filteredSessions = computed<SessionSummary[]>(() => {
    const q = sessionSearch().trim().toLowerCase();
    return listed().filter((s) => {
      if (isSessionArchived(s)) return false;
      if (!inSidebar(s)) return false;
      if (!q) return true;
      const haystack = `${s.title ?? ""} ${s.name ?? ""} ${s.vendor} ${s.cwd} ${s.sessionId}`.toLowerCase();
      return haystack.includes(q);
    });
  });

  // The open editor and the first checkout can both belong to a different
  // machine from the sidebar. A checkout is not evidence of a roster entry.
  const sidebarHosts=computed(()=>remoteMachines()
    .filter(m=>shared.inWorkspace(m.machineId,shared.selected()))
    .sort((a,b)=>Number(b.online)-Number(a.online) ||
      (a.name||a.machineId).localeCompare(b.name||b.machineId,undefined,{sensitivity:"base"}) ||
      a.machineId.localeCompare(b.machineId)));
  const machineScope=(workspaceId:string)=>({contextId:namespace("relay"),workspaceId});
  function selectSidebarMachine(id:string) {
    if (!sidebarHosts().some(m=>m.machineId===id)) return;
    const workspaceId=shared.selected();
    if (!workspaceId) return switchWorkspace(id);
    machineFilter.set(id);
    settingsStore.update({selectionMemory:rememberMachine(settingsStore.settings().selectionMemory,machineScope(workspaceId),id)});
  }
  const sidebarMachine=computed(()=>{
    const filter=machineFilter();
    if (!shared.selected() && (filter==="local" || filter==="all")) {
      const machineId=daemonInfo()?.machineId || "local";
      return {origin:"local" as const,machineId,name:machineDisplayName(machineId,"local")};
    }
    const machines=sidebarHosts();
    // Settings and the machine roster can arrive after workspace activation.
    const preferred=filter==="all" && shared.selected()
      ? recallMachine(settingsStore.settings().selectionMemory,machineScope(shared.selected())) : filter;
    const target=machines.find(m=>m.machineId===preferred)??machines[0];
    return target?{origin:"relay" as const,machineId:target.machineId,name:machineDisplayName(target.machineId,"relay")}:undefined;
  });
  const archivedSessions = computed<SessionSummary[]>(():SessionSummary[] => {
    const host=sidebarMachine();
    if (!host) return [];
    return listed().filter(s=>isSessionArchived(s) && s.origin===host.origin &&
      (host.origin==="local" || s.machineId===host.machineId))
      .sort((a,b)=>activityTime({transcripts},b)-activityTime({transcripts},a));
  });

  function draftHost(machine?: string) {
    return spawnOrigin() === "local" && (!machine || machine === "local") ? draftMachine() : machine;
  }
  const draftOnline = () => spawnOrigin() === "local" ? connectionState() === "connected" :
    relayState() === "connected" && shared.projectMachines(shared.selected()).some(m => m.machineId === draftMachine());
  const draftGroups = computed(() => {
    const machine = draftMachine();
    const source = shared.selected() ? projects() : spawnOrigin() === "relay" ? relayProjects() :
      localProjects().map(p => ({...p, name:settingsStore.settings().projectNames[projectKey(p)] || p.name}));
    return projectEntries(source).flatMap(entry => {
      const folders = entry.folders.filter(p => draftHost(p.machineId) === machine && (p.path || p.repoRoot));
      return folders.length || entry.root.sharedId ? [{...entry,folders}] : [];
    });
  });
  const locationKey = () => JSON.stringify([namespace(spawnOrigin()), shared.selected(), draftMachine()]);
  // Only explicit choices (including a clear) override remembered defaults.
  // Re-resolve defaults as settings and the machine's registrations arrive.
  const draftLocation = computed(() => {
    const choice = draftChoice();
    if (choice?.path && !choice.projectKey) {
      const match = draftGroups().find(g => g.folders.some(f =>
        pathKey(f.path || f.repoRoot || "") === pathKey(choice.path)));
      return {projectKey:match?.key ?? null,path:match ? choice.path : ""};
    }
    if (choice) return choice;
    const saved = settingsStore.settings().lastChatLocations[locationKey()];
    const groups = draftGroups();
    const remembered = saved && groups.find(g => g.key === saved.projectKey && g.folders.length);
    const group = remembered || groups.find(g => g.folders.length);
    const folder = (remembered && remembered.folders.find(f => pathKey(f.path || f.repoRoot || "") === pathKey(saved.path)))
      || group?.folders[0];
    return {projectKey:group?.key ?? null,path:folder?.path || folder?.repoRoot || ""};
  });
  const draftProjectKey = () => draftLocation().projectKey;
  const spawnCwd = () => draftLocation().path;
  const draftProject = computed(() => draftGroups().find(p => p.key === draftProjectKey()) ?? null);
  const draftFolder = computed(() => draftProject()?.folders.find(p =>
    !!spawnCwd() && pathKey(p.path || p.repoRoot || "") === pathKey(spawnCwd())));
  // The prompt references each staged file on its own line, like Tauri's placeable().
  const draftAttachmentBlock=computed(()=>{
    const labels=spawnCatalog(settingsStore.settings().locale).draft;
    if(!draftFolder()) return labels.attachNoFolder;
    return /[\r\n]/.test(spawnCwd())?labels.attachUnplaceable:undefined;
  });
  const fallback:SlashCommand[]=KAX_COMMANDS.map(name=>({name,source:"kax"}));
  const commandScope=computed(()=>draftMode() && recovery.hasProvider() && draftOnline() && draftFolder() ?
    JSON.stringify([draftKey(),draftMachine(),spawnVendor(),spawnCwd(),draftFolder()?.checkoutId]) : "");
  const commandList=signal<{scope:string;commands:SlashCommand[]}|null>(null);
  const draftCommands=computed(()=>commandList()?.scope===commandScope() ? commandList()!.commands : fallback);
  const draftCommandModels=computed(()=>{
    if (!recovery.hasProvider()) return [];
    const vendor=spawnVendor();
    const machine=draftMachine();
    return visibleModelOptions(draftModels(vendor),vendor,settingsStore.settings(),machine,draftModel(),false,
      endpointFor(spawnOrigin(),machine,vendor).served);
  });
  const resolvedDraftModel=computed(()=>resolveModelId(draftCommandModels(),draftModel()));
  const canShareDraft=()=>!!shared.selected() && settingsStore.settings().remoteFeaturesExperiment;
  let commandRequest:{id:string;scope:string}|undefined;
  effect(()=>{
    const scope=commandScope();
    commandRequest=undefined;
    commandList.set(null);
    if(!scope) return;
    try {
      const client=spawnOrigin()==="relay"?relayClient:localClient;
      const id=client.listCommands(draftMachine(),spawnVendor(),spawnCwd());
      commandRequest={id,scope};
      const timer=setTimeout(()=>{if(commandRequest?.id===id) commandRequest=undefined;},15000);
      return ()=>clearTimeout(timer);
    } catch { /* An older engine can still use the built-in commands. */ }
  });
  function chooseDraftLocation(entry: ProjectEntry | null, path = "") {
    if (spawning()) return;
    batch(() => {
      draftError.set(null);
      recovery.choose(entry?.key ?? null,path);
    });
  }
  function chooseRecentFolder(chip: {machineId:string; path:string}) {
    if (chip.machineId !== draftMachine() || !draftOnline()) return;
    const contains = (p:ProjectEntry) => p.folders.some(f =>
      pathKey(f.path || f.repoRoot || "") === pathKey(chip.path));
    // A path can occur in multiple shared projects. Keep the selected
    // checkout's project when possible, matching the project picker.
    const selected = draftProject();
    const entry = selected && contains(selected) ? selected : draftGroups().find(contains);
    if (entry) chooseDraftLocation(entry, chip.path);
  }
  const recentFolders = computed(() => {
    const machineId = draftMachine();
    const recent = listed().filter(s => s.origin === spawnOrigin())
      .sort((a,b) => (Date.parse(b.modifiedAt || b.startedAt || "") || 0) - (Date.parse(a.modifiedAt || a.startedAt || "") || 0));
    const folders = draftGroups().flatMap(p => p.folders.map(f => ({path:f.path || f.repoRoot || ""})));
    return recentChips({groups:[{machineId, online:draftOnline(), folders}],
      recent: recent.map(s => ({machineId:draftHost(s.machineId) ?? "",cwd:s.cwd})), machineId, selected:spawnCwd() || undefined});
  });

  const activeSession = computed<SessionSummary | null>(() => {
    const id = selectedSessionId();
    if (!id) return null;
    return sessions().find((s) => s.sessionId === id) ?? null;
  });

  type Kind="chat"|"terminal"|"diff";
  const selectedView=draftField<Kind>(chatKey,"chat");
  const canEnterTerminal=computed(()=>{
    const s=activeSession();
    if (!s?.origin || !viewerId() || s.status!=="running" || s.mode==="pty" ||
        (keyboard.turn()?.holder && !keyboard.mine()) ||
        (!s.mode && s.state!=="dead") || writeBlock(s,false,"machine")) return false;
    const machine=s.origin==="relay"?remoteMachines().find(m=>m.machineId===s.machineId):daemonInfo();
    const vendor=s.vendor;
    return (vendor==="codex" || vendor==="claude" || vendor==="gemini") &&
      terminalAvailability(machine?{...machine,capabilities:(machine.capabilities??[]) as VendorName[]}:undefined,vendor).supported;
  });
  const terminal=agentTerminal({
    active:activeSession,key:selectedView.key,account:namespace,
    offline:s=>machineOffline(s.origin,s.machineId),
    writable:s=>!!viewerId() && !writeBlock(s,false,"machine") && (!keyboard.turn()?.holder || keyboard.mine()),
    send(s,action,data){
      if (s.origin==="relay") relayClient.agentTerminal(s.machineId,s.sessionId,action,data);
      else localClient.agentTerminal(s.sessionId,action,data);
    },
  });
  const sessionView = {
    // A fresh roster must not remount the transcript, losing scroll and open galleries.
    kind:computed(()=>activeSession()?selectedView():"chat"),
    terminal,
    canTerminal:computed(()=>activeSession()?.mode==="pty" || canEnterTerminal()),
    open(next:Kind) {
      if (next===sessionView.kind()) return;
      if (next==="terminal" && activeSession()?.mode!=="pty") {
        if (!canEnterTerminal()) return;
        terminal.enter();
      }
      selectedView.set(next);
    },
    canDiff:computed(()=>{
      const s=activeSession();
      if (!s?.worktreeId || !s.projectId || !s.origin) return false;
      const projects=s.origin==="local"?localProjects():relayProjects();
      return projects.some(p=>p.projectId===s.projectId && (s.origin==="local" || p.machineId===s.machineId) &&
        !!p.vcs?.capabilities?.fileStatus);
    }),
    files:computed(()=>{
      const s=activeSession();
      return s?.origin && s.worktreeId ?
        worktreeFiles().get(presenceKey(s.origin,s.machineId,s.worktreeId)) : undefined;
    }),
  };

  const activeSessionSubagents = computed<SessionSummary[]>(() => {
    const parent = activeSession();
    if (!parent) return [];
    return sessions().filter(s => s.parentSessionId === parent.sessionId &&
      s.machineId === parent.machineId && s.origin === parent.origin);
  });

  const activeTranscript = computed<SessionTranscriptState>(() => {
    const id = selectedSessionId();
    if (!id) return emptyTranscriptState();
    return transcripts()[id] ?? emptyTranscriptState();
  });

  const waitingExpanded = signal(false);
  const tasksExpanded = signal(true);
  let tasksKey: string | undefined;
  effect(()=>{
    const current = activeSession();
    const key = current ? transcriptKey(current) : undefined;
    if (tasksKey !== key) {
      tasksExpanded.set(true);
    }
    tasksKey = key;
  });
  let waitingKey: string | undefined;
  effect(() => {
    const current = activeSession();
    const key = current && activeTranscript().agents?.running.length ? transcriptKey(current) : undefined;
    if (key !== waitingKey) waitingExpanded.set(false);
    waitingKey = key;
  });
  // Watching a live turn is temporary. A reader reopening finished work
  // should keep it open across subsequent events and list remounts.
  const expandedRounds = new WeakSet<TranscriptEntry>();
  const watching = new WeakMap<TranscriptEntry,number>();
  // A virtualized prompt can remount on every chunk. Keep the disclosure
  // with its turn, but forget open payloads when leaving diagnostic levels.
  const sentState=()=>signal(false);
  let sentChoices=new WeakMap<object,ReturnType<typeof sentState>>();
  effect(()=>{
    const level=settingsStore.settings().logLevel;
    if(level!=="debug" && level!=="trace")sentChoices=new WeakMap();
  });
  function sentDisclosure(turn:object){
    const open=sentChoices.get(turn)??sentState();
    sentChoices.set(turn,open);
    return open;
  }
  const roundRevision = signal(0);
  function toggleRound(prompt: TranscriptEntry, running:boolean) {
    if (running) {
      const revision=activeTranscript().completionRevision??0;
      if(watching.get(prompt)===revision) watching.delete(prompt);
      else watching.set(prompt,revision);
    } else if (!expandedRounds.delete(prompt)) expandedRounds.add(prompt);
    roundRevision.update(value => value + 1);
  }
  const history=roundIndex(()=>{
    const s=activeSession();
    if(!s?.origin || draftMode() || activeWorkspacePage() || machineOffline(s.origin,s.machineId))return;
    if(!registeredChat(s))return;
    return {key:JSON.stringify([transcriptKey(s),shared.selected(),s.origin==="local"?settingsStore.settings().daemonAddress:null]),
      sessionId:s.sessionId,machineId:s.machineId,origin:s.origin};
  },(s,round,cursor)=>(s.origin==="relay"?relayClient:localClient).readRounds(s.machineId,s.sessionId,round,cursor),
  ()=>settingsStore.settings().logLevel);
  const liveDisplay = computed(() => {
    roundRevision();
    const prefs=settingsStore.settings();
    const state=activeTranscript();
    return buildTranscriptDisplay(state, {
      has:(prompt,active)=>active ? watching.get(prompt)===(state.completionRevision??0) : expandedRounds.has(prompt),
    }, activeSession(),prefs.stallMinutes,prefs.logLevel);
  });
  effect(()=>{
    const display=liveDisplay();
    if(display.roundOpen || !activeSession()) return;
    const index=display.roundDisplayIndices.at(-1);
    const row=index===undefined ? undefined : display.items[index];
    if(row?.kind==="entry") watching.delete(row.entry);
  });
  const activeTranscriptDisplay=computed(()=>withEarlierRounds(liveDisplay(),olderRounds(history.index(),liveDisplay())));
  // Resolve all visible delegation buttons in one pass when the roster changes.
  const delegationTargets=computed(()=>{
    const children=activeSessionSubagents();
    const runs=children.length?activeTranscriptDisplay().subagentRuns(children):[];
    return new Map(runs.map(run=>[run.toolCallId,run]));
  });

  const activeSummaryHasContent = computed<boolean>(() => {
    const tr = activeTranscript();
    return (
      tr.plan.length > 0 ||
      tr.outputs.length > 0 ||
      activeSessionSubagents().length > 0 ||
      gitStatus().files.length > 0
    );
  });

  const activeApprovals = computed<PendingApproval[]>(() => activeTranscript().approvals);
  const permission = computed(()=>permissionBarState(activeTranscript().promptEvents ?? []));
  const question = computed(()=>agentQuestionState(activeTranscript().promptEvents ?? []));

  function sessionWorking(s:SessionSummary) {
    return s.state!=="dead" && !!transcriptCache()[transcriptKey(s)]?.providerWorking;
  }
  function providerWorking(origin:"local"|"relay",machineId:string|undefined,vendor:string) {
    return !!machineId && sessions().some(s=>s.origin===origin && s.machineId===machineId &&
      s.vendor===vendor && sessionWorking(s));
  }

  const inboxRoster=computed(()=>listed().filter(s=>s.origin!=="relay" ||
    (settingsStore.settings().remoteFeaturesExperiment && !!relayAccountId() && !!relayUrl())));
  const inbox=createInbox(inboxRoster,transcripts,
    s=>JSON.stringify([s.origin==="local"?settingsStore.settings().daemonAddress??"":null,transcriptKey(s)]),
    ()=>settingsStore.settings().stallMinutes,()=>notificationCatalog(settingsStore.settings().locale));
  const alerts=createAlerts({
    settings:settingsStore.settings,roster:inboxRoster,
    context:s=>JSON.stringify([shared.selected(),s.origin,s.machineId,
      s.origin==="relay"?namespace("relay"):settingsStore.settings().daemonAddress??""]),
    online:s=>!!s.origin && !machineOffline(s.origin,s.machineId),
    title:sessionTitle,viewer:s=>viewerId(s.origin)??"",select:selectSession,activity:inbox.receive,
  });
  const totalPendingApprovals = computed<number>(() => {
    let count = 0;
    for (const st of Object.values(transcripts())) {
      count += st.approvals.length;
    }
    return count;
  });

  const loadedPluginCount = computed<number>(() => {
    const ids = new Set<string>();
    for (const list of Object.values(machinePlugins())) {
      for (const p of list) {
        ids.add(p.manifest.id);
      }
    }
    return ids.size;
  });

  const activeViewers = computed<PresenceViewer[]>(() => {
    const s = activeSession();
    return !s || draftMode() ? [] : viewersFor(s);
  });
  const viewerId = (origin=activeSession()?.origin) => origin!=="relay" ? "local-nsh" :
    relayState()==="connected" ? relayClient.relayUserId : "";
  const avatarReads=new Map<string,Promise<string>>();
  const selfPicture=signal<{scope:string;user:string;picture:string;version?:string}|null>(null);
  function editPicture(account:RelayAccountSummary) {
    const busy=signal(false),picture=signal(""),error=signal("");
    const current=()=>relayAccounts().some(a=>a.accountId===account.accountId && a.userId===account.userId &&
      a.relayUrl===account.relayUrl && !a.signedOut);
    let revision=0;
    async function run(action:"read"|"select"|"remove") {
      if (busy() || !current()) return;
      const attempt=++revision;
      const active=()=>revision===attempt && current();
      if (action!=="read") busy.set(true);
      error.set("");
      try {
        const result=await relayClient.accountPicture(account.accountId,account.relayUrl,account.userId,action);
        if (!active()) return;
        if (result===null) {
          busy.set(false);
          if (action!=="read" && !picture()) void run("read");
          return;
        }
        picture.set(result);
        if (action!=="read" && account.accountId===relayAccountId() && account.relayUrl===relayUrl()) {
          for (const key of avatarReads.keys()) {
            if (JSON.parse(key)[4]===account.userId) avatarReads.delete(key);
          }
          const version=relayPeople().directory.get(account.userId)?.avatar;
          selfPicture.set({scope:namespace("relay"),user:account.userId,picture:result,version});
        }
      } catch(e) {
        if (active() && action!=="read") error.set(e instanceof Error?e.message:String(e));
      } finally {
        if (revision===attempt) busy.set(false);
      }
    }
    return {busy,picture,error,run};
  }
  const editors=new Map<string,ReturnType<typeof editPicture>>();
  const editorKey=(a:RelayAccountSummary)=>JSON.stringify([a.relayUrl,a.accountId,a.userId]);
  effect(()=>{
    const live=new Set(relayAccounts().filter(a=>!a.signedOut).map(editorKey));
    for (const key of editors.keys()) if (!live.has(key)) editors.delete(key);
  });
  function pictureEditor(a:RelayAccountSummary){
    if (a.signedOut) return editPicture(a);
    const key=editorKey(a);
    let editor=editors.get(key);
    if (!editor) {
      editor=editPicture(a);
      editors.set(key,editor);
    }
    if (!editor.error()) void editor.run("read");
    return editor;
  }
  async function viewerPicture(id:string,version:string,origin=activeSession()?.origin){
    const url=relayUrl(),user=relayClient.relayUserId,account=relayAccountId(),revision=relayRevision;
    if (!url || !account || !user || !version || relayState()!=="connected" || origin!=="relay") return "";
    const key=JSON.stringify([revision,url,account,user,id,version]);
    let pending=avatarReads.get(key);
    if (!pending) {
      pending=relayClient.viewerPicture(url,user,id,version).catch(()=>"");
      avatarReads.set(key,pending);
      if (avatarReads.size>48) avatarReads.delete(avatarReads.keys().next().value!);
    }
    const data=await pending;
    if (!data && avatarReads.get(key)===pending) avatarReads.delete(key);
    return revision===relayRevision && url===relayUrl() && account===relayAccountId() &&
      user===relayClient.relayUserId && relayState()==="connected" ? data : "";
  }
  const keyboard=(()=>{
    const key=()=>{
      const s=activeSession();
      return s?.origin?presenceKey(s.origin,s.machineId,s.sessionId):"";
    };
    const turn=computed(()=>leases().get(key()));
    const visible=()=>{
      const s=activeSession();
      return !!(settingsStore.settings().turnLockExperiment && !draftMode() && s?.origin &&
        !s.parentSessionId && s.state!=="occupied" && s.status==="running" && !s.suspension);
    };
    const mine=()=>!!viewerId() && turn()?.holder?.userId===viewerId();
    const observer=()=>!!activeSession() && viewersFor(activeSession()!).some(v=>v.userId===viewerId() && v.role==="observer");
    const enabled=()=>{
      const s=activeSession();
      return !!(visible() && s?.origin && viewerId() && !machineWriteBlock(s.origin,s.machineId) && (mine() || !observer()));
    };
    const target=()=>JSON.stringify([key(),viewerId(),turn()?.holder?.userId]);
    const confirmation=signal("");
    const confirming=()=>!!confirmation() && confirmation()===target() && enabled() && !mine();
    const cancel=()=>confirmation.set("");
    const pending=signal("");
    const error=signal("");
    let timer:ReturnType<typeof setTimeout>|undefined;
    function finishRequest() {
      if (timer!==undefined) clearTimeout(timer);
      pending.set("");
      error.set("");
    }
    function reset() {
      finishRequest();
      cancel();
    }
    // A refusal can report the same holder. Only a response for this session ends the wait.
    effect(()=>{turn();finishRequest();});
    const destination=computed(()=>JSON.stringify([target(),visible(),enabled()]));
    effect(()=>{destination();reset();});
    function send(action:"acquire"|"confirm"|"release") {
      const s=activeSession();
      if (!s?.origin || !enabled() || pending()) return;
      reset();
      try {
        if (s.origin==="relay") relayClient.keyboardAction(s.machineId,s.sessionId,action);
        else localClient.keyboardAction(s.sessionId,action);
        pending.set(target());
        timer=setTimeout(()=>{pending.set("");error.set("The machine did not confirm the keyboard change.");},10000);
      } catch(err) {error.set(String(err));}
    }
    function request() {
      if (!enabled() || pending()) return;
      if (turn()?.holder && !mine()) confirmation.set(target());
      else send(mine()?"release":"acquire");
    }
    return {turn,visible,mine,observer,enabled,request,confirming,cancel,pending,error,
      confirm:()=>{if (confirming()) send("confirm");}};
  })();
  function peopleFor(origin?:"local"|"relay") {
    const keyspace = origin ? namespace(origin) : undefined;
    const directory = new Map(keyspace ? knownPeople().get(keyspace) : undefined);
    const online = new Set<string>();
    for (const [key,viewers] of presenceBySession()) {
      if (JSON.parse(key)[0]!==keyspace) continue;
      for (const viewer of viewers) {
        online.add(viewer.userId);
        directory.set(viewer.userId,viewer);
      }
    }
    if (origin===activeSession()?.origin) {
      for (const viewer of activeViewers()) directory.set(viewer.userId,viewer);
    }
    return {directory,online,relayUrl:origin==="relay" ? relayUrl() ?? relayClient.relayUrl ?? undefined : undefined};
  }
  // Settings describe the selected relay even if a local chat sits behind the dialog.
  const relayPeople = computed(()=>peopleFor("relay"));
  const people = computed(()=>activeSession()?.origin==="relay"?relayPeople():peopleFor(activeSession()?.origin));
  const draftMentions = computed(()=>resolveDraftMentions(composerDraft(),picked()));
  function personMatches(caret=composerDraft().length) {
    const text = composerDraft();
    const found = findMentionQuery(text,caret);
    if (!found || draftMentions().some(m=>m.start===Array.from(text.slice(0,found.start)).length)) return [];
    const {directory,online} = people();
    const candidates = Array.from(directory.values(),({userId,name})=>({userId,name,
      self:userId===viewerId(),online:online.has(userId)}));
    candidates.sort((a,b)=>Number(b.self)-Number(a.self) || Number(b.online)-Number(a.online) || a.name.localeCompare(b.name));
    return matchPeople(found.query,candidates);
  }
  function pickPerson(id:string,caret=composerDraft().length) {
    const text = composerDraft();
    const found = findMentionQuery(text,caret);
    const user = personMatches(caret).find(p=>p.userId===id);
    if (!user || !found) return;
    const {relayUrl} = people();
    const edit=replaceMentionQuery(text,found,caret,user.name);
    batch(()=>{
      composerDraft.set(edit.text);
      picked.update(prev=>[...prev.filter(p=>p.userId!==id),{userId:id,name:user.name,relayUrl}]);
    });
    return edit.caret;
  }
  effect(()=>{
    const selection = picked();
    if (!selection.length) return;
    const present = new Set(draftMentions().map(m=>m.userId));
    if (selection.length!==present.size) picked.set(selection.filter(p=>present.has(p.userId)));
  });
  function viewerOwed(user:string,origin=activeSession()?.origin) {
    let count = 0;
    for (const [key,pending] of mentions()) {
      if (origin && JSON.parse(key)[0]===namespace(origin) && Object.hasOwn(pending,user)) count += pending[user];
    }
    return count;
  }
  function canGrantViewerRole(viewer:PresenceViewer) {
    const s = activeSession();
    const roster = activeViewers();
    const me = viewerId();
    return !!s && s.state==="alive" && !writeBlock(s) && !!me && viewer.userId!==me &&
      roster.includes(viewer) && roster.some(v=>v.userId===me && v.role==="owner");
  }
  function grantViewerRole(viewer:PresenceViewer,role:"owner"|"observer"|"collaborator") {
    publishEvents();
    if (!canGrantViewerRole(viewer) || role===viewer.role) return;
    writeSession(activeSession(),(id,remote)=>(remote?relayClient:localClient).grantRole(id,viewer.userId,role));
  }

  const activeVendorModels = computed<MachineModel[]>(() => {
    const s = activeSession();
    return s?.origin ? modelsFor(s.origin,s.machineId,s.vendor) : modelsFor(spawnOrigin(),spawnMachineId(),spawnVendor());
  });

  const activeReferenceTab = computed<ReferenceTab | null>(() => {
    const st = referenceState();
    if (!st.activeTabId) return st.tabs[0] ?? null;
    return st.tabs.find((t) => t.id === st.activeTabId) ?? st.tabs[0] ?? null;
  });

  const hasReferenceColumn = computed<boolean>(() => referenceState().tabs.length > 0);

  const activeOrigin = computed<"local" | "relay">(() => {
    const sess = activeSession();
    if (sess?.origin) return sess.origin;
    const filter = machineFilter();
    if (filter !== "all" && filter !== "local") return "relay";
    return "local";
  });

  const activeMachineId = computed<string>(() => {
    const sess = activeSession();
    if (sess?.machineId) return sess.machineId;
    const filter = machineFilter();
    if (filter !== "all" && filter !== "local") return filter;
    return daemonInfo()?.machineId || "local";
  });

  // The All view combines hosts and shared projects include a pathless root.
  // A path is only usable on the connection that advertised the checkout.
  const checkoutFolders = computed(()=>{
    const origin=activeOrigin();
    const id=activeMachineId();
    return projects().filter(p=>p.origin===origin && (p.path || p.repoRoot) &&
      (p.machineId===id || (origin==="local" && (!p.machineId || p.machineId==="local" || id==="local"))));
  });
  const checkoutPath=()=>checkoutFolders()[0]?.path || checkoutFolders()[0]?.repoRoot || "";
  const activeCwd = computed(()=>activeSession()?.cwd || currentDir() || checkoutPath());

  function machineDisplayName(machineId: string, origin?: "local" | "relay"): string {
    if (origin === "local" || (!origin && (machineId === "local" || machineId === daemonInfo()?.machineId))) {
      return "Local";
    }
    const remote = remoteMachines().find((m) => m.machineId === machineId);
    return remote?.name || machineId.slice(0, 10);
  }

  function pushTerminalData(terminalId: string, data: string, isSnapshot: boolean) {
    const prev = isSnapshot ? "" : (terminalBuffers.get(terminalId) ?? "");
    const next = prev + data;
    terminalBuffers.set(terminalId, next.length > 262_144 ? next.slice(-262_144) : next);
    const sinks = terminalSinks.get(terminalId);
    if (sinks) {
      for (const sink of sinks) {
        sink(data, isSnapshot);
      }
    }
  }

  function subscribeTerminal(terminalId: string, sink: TerminalSink): () => void {
    let set = terminalSinks.get(terminalId);
    if (!set) {
      set = new Set();
      terminalSinks.set(terminalId, set);
    }
    set.add(sink);
    const buffered = terminalBuffers.get(terminalId);
    if (buffered) {
      sink(buffered, true);
    }
    return () => {
      set?.delete(sink);
      if (set && set.size === 0) {
        terminalSinks.delete(terminalId);
      }
    };
  }

  function updateReferenceTab(tabId: string, updater: (tab: ReferenceTab) => ReferenceTab) {
    referenceState.update((st) => ({
      ...st,
      tabs: st.tabs.map((t) => (t.id === tabId ? updater(t) : t)),
    }));
  }

  // A replay may deliver hundreds of frames in one native callback. Fold them
  // in wire order, publishing one snapshot per tick instead of rebuilding the
  // sidebar, search results and transcript after each individual event.
  const pendingEvents: { key: string; ev: RawSessionEvent; cwd?: string; live: number }[] = [];
  let publishTimer: number | undefined;
  function publishEvents() {
    if (!pendingEvents.length) return;
    clearTimeout(publishTimer);
    const events = pendingEvents.splice(0);
    transcriptCache.update(prev => {
      let next = prev;
      for (const { key, ev, cwd, live } of events) {
        const before = next[key] ?? emptyTranscriptState();
        let after: SessionTranscriptState;
        try {
          after = reduceSessionEvent(before, ev, cwd);
        } catch {
          console.warn("Skipping invalid session event", ev.sessionId, ev.seq);
          continue;
        }
        if (before === after) continue;
        if (next === prev) next = { ...prev };
        next[key] = {...after, liveEventAt: Math.max(before.liveEventAt ?? 0, live)};
      }
      return next;
    });
  }

  function handleIncomingEvent(origin: "local" | "relay", raw: string) {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = typeof msg.type === "string" ? msg.type : "";
    // A native callback queued before removal can arrive after publication.
    // While dialing or refreshing, new hosts can answer before their roster.
    if(origin==="relay" && relayState()==="connected" && lastRoster()!==null &&
      typeof msg.sourceMachineId==="string" &&
      (type==="session.list.result" || type==="session.event" || type==="project.list.result" || type==="project.lifecycle") &&
      !remoteMachines().some(m=>m.machineId===msg.sourceMachineId && m.online)) {
      if(earlyInventory?.revision===relayRevision) earlyInventory.frames.push(raw);
      return;
    }
    if(type==="session.rounds.result"){
      publishEvents();
      history.receive(origin,msg);
      return;
    }
    if (type.startsWith("reply.command.") || ((type==="shell.output" || type==="shell.snapshot") &&
        typeof msg.terminalId==="string" && msg.terminalId.startsWith("reply-"))) {
      if (origin==="local") replies.receive(msg);
      return;
    }
    const machineError=type==="session.event" && msg.sessionId==="vcs" && msg.requestId;
    if (type==="fs.stat.result") {
      probes.receive(origin,msg);
      return;
    }
    if (type==="fs.openNative.result") {
      if (origin==="local") for (const receive of fileActionListeners) receive(origin,msg);
      return;
    }
    if (type==="machine.providerAccounts.result" || type==="machine.codexDaemon.result" || type.startsWith("machine.providerCli.") ||
        type==="machine.providers.result" || type==="machine.providers.discovered" || machineError) {
      for (const receive of providerControlListeners) receive(origin,msg);
      if (!machineError && type!=="machine.providers.result") return;
    }
    if (machineError || type==="machine.plugins.config.result" || type==="machine.plugins.result" || type==="plugin.result" || type==="plugin.error")
      for(const receive of pluginListeners) receive(origin,msg);
    if (origin==="local" && (type==="machine.providers.result" || type==="machine.node.result" ||
        type==="machine.environment.result" || type==="machine.environment.fix.result" || machineError))
      for (const receive of setupListeners) receive(origin,msg);
    if (type==="commands.list.result") {
      if (!commandRequest || commandRequest.scope!==commandScope() || origin!==spawnOrigin() ||
          (origin==="relay" && msg.sourceMachineId!==draftMachine()) || msg.requestId!==commandRequest.id ||
          msg.vendor!==spawnVendor() || msg.cwd!==spawnCwd()) return;
      const answer=CommandsListResult.safeParse(msg);
      if(answer.success) {
        commandList.set({scope:commandRequest.scope,commands:answer.data.commands});
        commandRequest=undefined;
      }
      return;
    }
    if (type==="machine.computerUse.result" || machineError) {
      for (const receive of computerListeners) receive(origin,msg);
      if (type==="machine.computerUse.result") return;
    }
    if (type==="machine.node.result" || machineError) {
      for (const receive of nodeListeners) receive(origin,msg);
      if (type==="machine.node.result") return;
    }
    if (type==="machine.name.result" || machineError) {
      for (const receive of nameListeners) receive(origin,msg);
      if (type==="machine.name.result") return;
    }
    if (type==="vcs.diff.result" || type==="vcs.summary.result" || type==="vcs.remote.result" || type==="session.history.result") {
      for (const receive of gitListeners) receive(origin,msg);
      return;
    }
    if (type==="session.search.result") {
      for (const receive of searchListeners) receive(origin,msg);
      return;
    }
    if (type==="pty.output" || type==="pty.snapshot") {
      terminal.receive(origin,msg);
      return;
    }
    if (type==="session.event") terminal.receive(origin,msg);
    if (origin === "relay") shared.settle(msg);
    if (type.startsWith("worktree.") || (type==="session.event" && msg.sessionId==="vcs")) {
      headerTree.receive(origin,msg);
    }
    if (origin === "local" && worktrees.handle(msg)) return;
    if (type !== "session.event") publishEvents();
    if (branch.receive(origin,msg)) return;
    if (rewind.receive(origin,msg)) {
      if(msg.type==="session.rewind.result" && msg.action==="apply" && msg.outcome==="applied")history.reload();
      return;
    }
    if ((type==="machine.providers.result" || machineError) && typeof msg.requestId==="string" &&
        (origin==="local" || !!msg.sourceMachineId)) {
      const key=catalogKey(origin,String(msg.sourceMachineId));
      const read=reads.get(key);
      const reading=read?.request===msg.requestId;
      const check=checking.get(key);
      const probing=check?.request===msg.requestId;
      if (reading) finishProfiles(key);
      if (probing) stopChecking(key);
      if (reading && !Array.isArray(msg.providers)) forgetProfiles(key);
      if (probing && !Array.isArray(msg.providers)) checked.delete(key);
      // A concurrent read may have changed routes. Never replace it with an
      // older probe's profiles: reload after the daemon has filed its verdict.
      if (probing && check.refresh && Array.isArray(msg.providers)) {
        if (!reads.has(key)) {
          try { readModelProfiles(origin,check.machine,true); }
          catch { /* readModelProfiles already invalidated the snapshot. */ }
        }
      } else if ((reading || probing) && Array.isArray(msg.providers)) {
        if (reading && check) check.refresh=true;
        const providers=msg.providers;
        providerRows.update(prev=>new Map(prev).set(key,providers));
        const result=Object.fromEntries(modelVendors.map(v=>[v,activeEndpointModels(providers,v)]));
        endpoints.update(prev=>new Map(prev).set(key,result));
        if (reading) verifyDraftProviders(origin,read.machine,providers,read.verify);
        if (probing && !providers.some(row=>row.probe?.state==="unprobed")) checked.delete(key);
      }
    }
    if (providerFork.receive(origin,msg)) return;
    if (taskOutput.receive(origin,msg)) return;
    if (contextControls.receive(origin,msg)) return;
    if (queue.receive(origin,msg)) return;
    if (filing.receive(origin,msg)) return;
    if (assistance.receive(origin,msg)) return;
    switch (type) {
      case "worktree.lifecycle":
      case "worktree.status": {
        const machine=origin==="local"?"local":msg.sourceMachineId;
        if (!machine || typeof machine!=="string") break;
        if (type==="worktree.lifecycle") {
          const id=(msg.worktree as {worktreeId?:string})?.worktreeId;
          if (typeof id==="string" && id && msg.change==="removed") {
            const next=new Map(worktreeFiles());
            next.delete(presenceKey(origin,machine,id));
            worktreeFiles.set(next);
          }
          break;
        }
        const result=WorktreeStatusEvent.safeParse(msg);
        if (!result.success) break;
        const {worktreeId,files,status}=result.data;
        const key=presenceKey(origin,machine,worktreeId);
        const next=new Map(worktreeFiles());
        if (files && (files.length || (status.state==="clean" && status.changedFiles===0))) next.set(key,files);
        else next.delete(key);
        worktreeFiles.set(next);
        break;
      }
      case "nsh.connection": {
        if (origin === "local" && msg.state === "disconnected") {
          clearCatalogs("local");
          if (pending?.origin === "local") finishSpawn("Daemon disconnected.");
          pendingProject?.finish(undefined, "Daemon disconnected.");
          for (const finish of previews.values()) finish(undefined,"Daemon disconnected.");
          failedAuto.clear();
          resetVetting();
          registryReady = false;
          batch(() => {
            connectionState.set("disconnected");
            const reason = typeof msg.reason === "string" && msg.reason ? `: ${msg.reason}` : "";
            connectionError.set(`Daemon connection closed${reason}`);
          });
        }
        break;
      }

      case "nsh.relay.refused": {
        if (origin!=="relay" || typeof msg.connectionId!=="string") return;
        if (msg.connectionId===relayConnectionId) refuseCredential(msg);
        else if (!relayConnectionId && relayState()==="connecting") earlyRefusals.set(msg.connectionId,msg);
        return;
      }

      case "nsh.relay.state": {
        if (msg.state === "disconnected" && !disconnecting() && relayState()==="connected") {
          clearCatalogs("relay");
          if (pending?.origin === "relay") finishSpawn("Relay disconnected.");
          relayRevision++;
          avatarReads.clear();
          selfPicture.set(null);
          batch(() => {
            shared.clear(true);
            dialFailures.set({});
            relayLost.set(true);
            relayState.set("disconnected");
            const reason = typeof msg.reason === "string" ? msg.reason : "";
            disconnectDetail.set(reason);
            relayError.set(reason ? `Relay disconnected: ${reason}` : "Relay disconnected");
          });
        }
        break;
      }

      case "nsh.relay.dial": {
        const mid = typeof msg.machineId === "string" ? msg.machineId : "";
        if (!mid) break;
        const failure = msg.failure as MachineDialFailure | null | undefined;
        dialFailures.update((prev) => {
          const next = { ...prev };
          if (failure) {
            next[mid] = failure;
          } else {
            delete next[mid];
          }
          return next;
        });
        break;
      }

      case "nsh.shell.data": {
        const terminalId = typeof msg.terminalId === "string" ? msg.terminalId : "";
        const data = typeof msg.data === "string" ? msg.data : "";
        const isSnapshot = msg.isSnapshot === true;
        if (terminalId && data) {
          pushTerminalData(terminalId, data, isSnapshot);
        }
        break;
      }

      case "shell.closed": {
        const terminalId = typeof msg.terminalId === "string" ? msg.terminalId : "";
        const exitCode = typeof msg.exitCode === "number" ? msg.exitCode : null;
        if (terminalId) {
          updateReferenceTab(terminalTabId(terminalId), (tab) =>
            tab.kind === "terminal" ? { ...tab, closed: true, exitCode } : tab,
          );
        }
        break;
      }

      case "daemon.info.result": {
        if (origin === "local") {
          const previous = daemonInfo()?.machineId || "local";
          const next = typeof msg.machineId==="string" && msg.machineId || "local";
          if (previous!=="local" && previous!==next) localHostGeneration.update(n=>n+1);
          if (previous!==next) machinePlugins.update(rows=>{
            const updated={...rows};
            delete updated[previous];
            delete updated[next];
            if (previous==="local" && rows.local) updated[next]=rows.local;
            return updated;
          });
          daemonInfo.set(msg as unknown as DaemonInfo);
        }
        break;
      }

      case "machine.models.result": {
        for (const receive of providerControlListeners) receive(origin,msg);
        const models = Array.isArray(msg.models) ? (msg.models as MachineModel[]) : [];
        if (origin === "relay" && !msg.sourceMachineId) break;
        const key = catalogKey(origin,String(msg.sourceMachineId));
        catalogs.update(prev => new Map(prev).set(key,models));
        break;
      }

      case "machine.plugins.result": {
        const mid = origin==="local" ? daemonInfo()?.machineId || "local" : msg.sourceMachineId;
        if (typeof mid!=="string" || !mid || !Array.isArray(msg.plugins)) break;
        if (origin==="relay" && (mid==="local" || mid===daemonInfo()?.machineId ||
          !remoteMachines().some(m=>m.machineId===mid))) break;
        const parsed=decodeDaemonEventTolerant(msg);
        if(parsed?.type!=="machine.plugins.result")break;
        const {plugins,broken,unreadable,installing}=parsed;
        rosterDetails.set(plugins,{broken,unreadable,installing});
        if (!settingsStore.settings().installedPlugins) {
          const enabled=plugins.filter(plugin=>plugin.enabled).map(plugin=>plugin.manifest.id);
          settingsStore.update({installedPlugins:[...new Set([...DEFAULT_INSTALLED_PLUGINS,...enabled])]});
        }
        machinePlugins.update((prev) => ({ ...prev, [mid]: plugins }));
        break;
      }

      case "turn":
      case "mention.state":
      case "presence": {
        const sid = typeof msg.sessionId === "string" ? msg.sessionId : "";
        const machine = origin==="local" ? "local" : String(msg.sourceMachineId ?? "");
        if (!sid || !machine || machineOffline(origin,machine)) break;
        const key = presenceKey(origin,machine,sid);
        if (type==="turn") {
          const parsed=Turn.safeParse(msg);
          if (parsed.success) leases.update(prev=>new Map(prev).set(key,parsed.data));
        } else if (type==="mention.state") {
          const parsed = MentionState.safeParse(msg);
          if (parsed.success) {
            mentions.update(prev=>new Map(prev).set(key,parsed.data.pending));
            const owner=sessions().find(s=>s.sessionId===sid && s.origin===origin && (origin==="local" || s.machineId===machine));
            if(owner) alerts.send(owner,parsed.data);
          }
        } else if (Array.isArray(msg.viewers)) {
          const viewers = msg.viewers.map(v=>({...v,name:v?.name || v?.userId}));
          const parsed = Presence.safeParse({...msg,viewers});
          if (parsed.success) batch(()=>{
            presenceBySession.update(prev=>new Map(prev).set(key,parsed.data.viewers));
            knownPeople.update(prev=>{
              const people = new Map(prev.get(namespace(origin)));
              for (const viewer of parsed.data.viewers) people.set(viewer.userId,viewer);
              return new Map(prev).set(namespace(origin),people);
            });
          });
        }
        break;
      }

      case "project.lifecycle": {
        const project = {...msg.project as ProjectInfo,origin};
        if (!project.projectId || (origin==="relay" && (!project.machineId || project.machineId!==msg.sourceMachineId))) break;
        if (msg.change === "health") {
          const roster=origin==="local"?localProjects:relayProjects;
          roster.update(rows=>rows.map(p=>p.machineId===project.machineId && p.projectId===project.projectId
            ? {...p,health:project.health} : p));
          break;
        }
        const removed = msg.change === "removed";
        if (origin === "relay") {
          relayProjects.update(rows => {
            const rest = rows.filter(p => p.machineId !== project.machineId || p.projectId !== project.projectId);
            return removed ? rest : [...rest, project];
          });
          break;
        }
        if (!removed && project.path) {
          importableFolders.update(rows => rows.filter(f => pathKey(f.path) !== pathKey(project.path!)));
        }
        // As in Tauri's carryPromotedName, read the former parent before
        // upserting the promoted child. The root may already be gone.
        if (msg.change==="added" && project.machineId && !project.sharedId && !project.parentProjectId) {
          const previous=localProjects().find(p=>p.machineId===project.machineId && p.projectId===project.projectId);
          if (previous?.parentProjectId && !previous.sharedId) {
            const from=projectKey({...previous,projectId:previous.parentProjectId});
            const to=projectKey(project);
            const names=settingsStore.settings().projectNames;
            if (names[from] && !names[to]) {
              const next={...names,[to]:names[from]};
              delete next[from];
              settingsStore.update({projectNames:next});
            }
          }
        }
        const others=localProjects().filter(p=>p.projectId!==project.projectId);
        const next=removed?others:[...others,project];
        worktrees.prune(next);
        localProjects.set(next);
        if (pendingProject && (removed
          ? pendingProject.removing === project.projectId
          : pendingProject.requestId && pendingProject.requestId === msg.requestId)) {
          // The removed event precedes the new root and its refiled children. Wait for the
          // authoritative list so a caller cannot mistake an orphan for the promoted root.
          if (removed) pendingProject.removed = project;
          else pendingProject.finish(project);
        }
        localClient.refresh();
        break;
      }

      case "project.inspect.result": {
        const preview = msg.inspection as { registrationRoot?: string } | undefined;
        if (origin === "local") previews.get(String(msg.requestId))?.(preview?.registrationRoot, msg.error as string | undefined);
        break;
      }
      case "project.vetFolders.result": {
        if (origin !== "local") break;
        const request = String(msg.requestId);
        finishVetting(request,Array.isArray(msg.folders) ? msg.folders : []);
        break;
      }
      case "project.list.result": {
        const list = Array.isArray(msg.projects) ? (msg.projects as ProjectInfo[])
          .filter(p=>origin==="local" || (!!p.machineId && p.machineId===msg.sourceMachineId))
          .map(p=>({...p,origin})) : [];
        if (origin === "local") {
          registryReady = true;
          worktrees.prune(list);
          localProjects.set(list);
          worktrees.list();
          if (pendingProject?.removed && !list.some(p => p.projectId === pendingProject?.removing)) {
            pendingProject.finish(pendingProject.removed);
          }
          batch(()=>vetFolders(Array.isArray(msg.importableFolders) ? msg.importableFolders : []));
          if (localSessions().length && !draftMode() && !selectedSessionId() && !activeWorkspacePage() && !workspaceDialog()) {
            selectInitialChat(filteredSessions());
          }
          if (!activeSession() && activeOrigin()==="local") {
            resetCheckout();
            const root = !currentDir() && checkoutPath();
            if (root) {
              void loadDirectory(root);
              refreshGitStatus(root);
            }
          }
        } else {
          relayProjects.update(prev => [...prev.filter(p => p.machineId!==msg.sourceMachineId), ...list]);
        }
        break;
      }

      case "session.list.result": {
        const list = Array.isArray(msg.sessions)
          ? (msg.sessions as SessionSummary[]).filter(s=>origin === "local" || s.machineId === msg.sourceMachineId)
              .map((s) => ({ ...s, origin }))
          : [];
        batch(() => {
          const ids = new Set(list.map(s=>s.sessionId));
          const removed = (origin==="local"?localSessions():relaySessions()).filter(s=>
            (origin==="local" || s.machineId===msg.sourceMachineId) && !ids.has(s.sessionId));
          if (removed.length) {
            const viewers = new Map(presenceBySession());
            const turns=new Map(leases());
            const pending = new Map(mentions());
            for (const row of removed) {
              const key = presenceKey(origin,row.machineId,row.sessionId);
              viewers.delete(key);
              turns.delete(key);
              pending.delete(key);
            }
            presenceBySession.set(viewers);
            leases.set(turns);
            mentions.set(pending);
          }
          const previous = new Map((origin === "local" ? localSessions() : relaySessions()).map(s => [transcriptKey(s), s.state]));
          transcriptCache.update(cache => {
            let next = cache;
            for (const row of list) {
              const key = transcriptKey(row);
              if (cache[key]?.liveEventAt && (row.state === "dead" ||
                  (row.state === "occupied" && previous.get(key) === "alive"))) {
                if (next === cache) next = {...cache};
                next[key] = {...cache[key],liveEventAt:0};
              }
            }
            return next;
          });
          if (origin === "local") {
            const selected = selectedSessionId();
            if (selected && activeSession()?.origin==="local" && !ids.has(selected)) {
              selectedSessionId.set(null);
            }
            localSessions.set(list);
            if (!registryReady && list.length) return;
          } else {
            relaySessions.update((prev) => {
              // Keep both inventories, preserving the first owner's position on refresh.
              const next = new Map(prev.map(s => [transcriptKey(s),s]));
              const incoming = new Set(list.map(transcriptKey));
              for (const [key,s] of next) {
                if (s.machineId === msg.sourceMachineId && !incoming.has(key)) next.delete(key);
              }
              for (const s of list) next.set(transcriptKey(s),s);
              return [...next.values()];
            });
            // Only a roster that dropped the selected chat may clear it.
            // Another machine can still own a visible copy of the same ID.
            const selected=selectedSessionId();
            if (selected && removed.some(s=>s.sessionId===selected) &&
                (!activeSession() || (shared.selected() && activeSession()?.origin!=="relay"))) {
              selectedSessionId.set(null);
            }
            if (resumeAfterDial?.revision===relayRevision && resumeAfterDial.machine===msg.sourceMachineId) {
              resumeAfterDial.listed=ids.has(resumeAfterDial.id);
              resumeListedChat();
            }
          }
          const current = selectedSessionId();
          const activeTopLevel = filteredSessions();
          if (
            (!current || !sessions().some((s) => s.sessionId === current)) &&
            !draftMode() &&
            activeWorkspacePage() === null && !workspaceDialog()
          ) {
            if (activeTopLevel.length > 0) {
              selectInitialChat(activeTopLevel);
            } else {
              // No active chats on this machine: land cleanly on Tauri's DraftPanel
              // ("What are we working on?") instead of opening a done/archived chat.
              openNewChatDraft();
            }
          }
        });
        break;
      }

      case "session.lifecycle": {
        if (origin === "relay") {
          try { relayClient.refreshSessions(); } catch { /* Offline; retain the last snapshot. */ }
        } else {
          try {
            localClient.refresh();
          } catch {
            // ignore
          }
        }
        const change = typeof msg.change === "string" ? msg.change : "";
        const sid = typeof msg.sessionId === "string" ? msg.sessionId : "";
        if (change === "created" && sid) {
          const summary = msg.summary as SessionSummary | undefined;
          if (summary?.parentSessionId || (summary && isAutomatedSession(summary))) break;
          const queued = matchesSpawn(origin, msg);
          if (!queued || !summary || summary.sessionId !== sid ||
            (queued.machine !== "local" && summary.machineId !== queued.machine)) break;

          if (queued.key !== draftKey()) {
            finishSpawn(null);
            break;
          }
          // The lifecycle event can arrive before the next roster. Never infer loopback
          // from an unknown session, especially when attaching to a fresh relay chat.
          const created = { ...summary, origin };
          const roster = origin === "relay" ? relaySessions : localSessions;
          const existing = sessions().find(s => s.sessionId === sid);
          if (existing && (existing.origin !== origin || existing.machineId !== summary.machineId)) {
            finishSpawn("Another machine reported the same session ID. Your message was not sent.");
            break;
          }
          roster.update(rows => [...rows.filter(s => s.sessionId !== sid), created]);
          const blocked = writeBlock(created);
          if (blocked) {
            finishSpawn(blocked);
            break;
          }
          try {
            if (origin === "relay") relayClient.attachSession(sid, 0);
            else localClient.attachSession(sid, 0);
            if (queued.effort && !queued.first && queued.effort.vendor===created.vendor)
              rememberEffort(created,queued.effort.vendor,queued.effort.level);
            const client=origin==="relay"?relayClient:localClient;
            if (queued.first?.kind==="loopStatus") client.setLoopStatus(sid,queued.first.status);
            else if (queued.first?.kind==="loop" && queued.first.schedule.mode==="interval") {
              client.setLoop(sid,queued.first.prompt,queued.first.schedule.everySeconds);
            } else if (queued.text) dispatchInput(created, queued.text);
          } catch (err) {
            finishSpawn(err instanceof Error ? err.message : String(err));
            break;
          }
          batch(() => {
            if (queued.location) {
              settingsStore.update({lastChatLocations:rememberDraftLocation(
                settingsStore.settings().lastChatLocations,queued.location.key,queued.location.location)});
            }
            finishSpawn(null);
            recovery.clear(queued.key);
            draftFiles.set([]);
            selectSession(sid, true);
          });
        }
        break;
      }

      case "session.inputAccepted":
        handleDelivery(origin, msg);
        break;

      case "session.event": {
        const ev = msg as unknown as RawSessionEvent;
        if (ev.event.kind === "error" && lastSwitch && lastSwitch.sessionId === ev.sessionId &&
            lastSwitch.origin === origin && (origin==="local" || lastSwitch.machine === msg.sourceMachineId)) {
          lastSwitch = undefined;
        }
        if (ev.event.kind === "error" && msg.requestId) {
          const target = allRosters().find(s => s.sessionId === ev.sessionId && s.origin === origin &&
            (origin === "local" || s.machineId === msg.sourceMachineId));
          if (target && takeover.refused(target, msg.requestId, ev.event.data ?? undefined)) break;
          if (target && copyStatus().get(transcriptKey(target))?.request === msg.requestId) {
            finishCopy(transcriptKey(target),String(ev.event.data?.message || spawn.sendFailure.keepCopy));
            break;
          }
          const key = resumeIdentity(target);
          if (key && resumes().get(key)?.request === msg.requestId) {
            finishResume(key,String(ev.event.data?.message || "Could not resume this chat."));
            break;
          }
        }
        if (ev.event.kind === "error" && handleDelivery(origin, msg)) break;
        if (matchesSpawn(origin, msg) && ev.event.kind === "error") {
          const reason=String(ev.event.data?.message ?? "").trim();
          spawnFailure.set({origin,reason:reason || "the daemon gave no reason"});
          finishSpawn(reason || "Could not start chat.");
          break;
        }
        if (origin === "local" && ev.sessionId === "vcs" && ev.event.kind === "error" &&
          pendingProject && pendingProject.requestId === msg.requestId) {
          pendingProject.finish(undefined, String(ev.event.data?.message ?? "Could not update the project."));
          break;
        }
        if (!ev.sessionId) break;
        // Early replay can precede the roster. Cache by transport attribution;
        // only a matching roster entry makes these events visible or actionable.
        const roster = origin === "local" ? localSessions() : relaySessions();
        const owner = roster.find(s => s.sessionId === ev.sessionId &&
          (origin === "local" || s.machineId === msg.sourceMachineId));
        const machineId = origin === "local" ? owner?.machineId ?? daemonInfo()?.machineId : msg.sourceMachineId;
        if (typeof machineId !== "string" || !machineId) break;
        const key = transcriptKey({origin, machineId, sessionId:ev.sessionId});
        if (ev.event.kind==="user_message") queue.delivered(key,ev.event.data?.text,ev.seq);
        pendingEvents.push({ key, ev, cwd: owner?.cwd, live:liveTimestamp(owner,ev) });
        if (pendingEvents.length === 1) publishTimer = setTimeout(publishEvents, 16);
        if(owner && ev.ts && Number.isFinite(ev.seq) && (owner.state!=="occupied" || ev.vendorTimestamp))
          alerts.send(owner,{...ev,ts:ev.ts});
        break;
      }

      default:
        break;
    }
  }

  // -------------------------------------------------------------------------
  // Local daemon lifecycle
  // -------------------------------------------------------------------------

  async function connect(stateDir?: string) {
    clearCatalogs("local");
    if (pending?.origin === "local") finishSpawn("Connection changed. Your message was not sent.");
    batch(() => {
      connectionState.set("connecting");
      connectionError.set(null);
      lockSummary.set(readInitialLock());
    });
    try {
      const name=settingsStore.settings().localDisplayName;
      const address=settingsStore.settings().daemonAddress?.trim() || null;
      attemptedUrl.set(address || "ws://127.0.0.1:"+(lockSummary()?.port || 7878));
      const resRaw = await localClient.connect(stateDir ?? null, address, name);
      const res = JSON.parse(resRaw) as { url?: string };
      batch(() => {
        connectionState.set("connected");
        daemonUrl.set(res.url ?? localClient.daemonUrl ?? null);
        connectionError.set(null);
        localNameProblem.set("");
        if (name!==settingsStore.settings().localDisplayName) publishName(settingsStore.settings().localDisplayName);
      });
    } catch (err) {
      batch(() => {
        connectionState.set("error");
        connectionError.set(err instanceof Error ? err.message : String(err));
      });
    }
  }

  async function disconnect() {
    clearCatalogs("local");
    if (pending?.origin === "local") finishSpawn("Connection changed. Your message was not sent.");
    publishEvents();
    try {
      await localClient.disconnect();
    } finally {
      publishEvents();
      connectionState.set("disconnected");
    }
  }

  function refresh() {
    lockSummary.set(readInitialLock());
    relayAccounts.set(readInitialAccounts());
    localPluginInventory.set(readInitialPluginInventory());
    if (connectionState() === "connected") {
      try {
        localClient.refresh();
      } catch (err) {
        connectionError.set(err instanceof Error ? err.message : String(err));
      }
    } else {
      void connect();
    }
    if (relayState() === "connected") {
      void refreshRelayMachines();
    }
    if (activeCwd()) {
      refreshGitStatus(activeCwd());
    }
  }

  function refreshPlugins() {
    localPluginInventory.set(readInitialPluginInventory());
    if (connectionState() === "connected") {
      try {
        localClient.readPlugins(daemonInfo()?.machineId || "local");
      } catch {
        // ignore
      }
    }
    if (relayState() === "connected") refreshRelayPlugins();
  }

  // The event handler rejects unknown machines. Request only after publishing
  // the remote roster, even when a machine answers synchronously.
  function refreshRelayPlugins() {
    for (const m of remoteMachines()) {
      if (!m.online) continue;
      try {
        relayClient.readPlugins(m.machineId);
      } catch {
        // Machine may have disconnected since the roster was published.
      }
    }
  }

  // -------------------------------------------------------------------------
  // Phase 4: Multi-machine Relay Fleet
  // -------------------------------------------------------------------------

  function reloadRelayAccounts() {
    relayAccounts.set(readInitialAccounts());
  }

  const viewingRelay=()=>!!shared.selected() || (machineFilter()!=="local" &&
    (machineFilter()!=="all" || (!activeWorkspacePage() && (draftMode()?spawnOrigin():activeSession()?.origin)==="relay")));
  const reauthenticating=signal<string|null>(null);
  const refusal=signal<{identity:string;what:string;detail:string;suspended:boolean}|null>(null);
  const credentialProblem=()=>refusal()?.identity===relayIdentity()?refusal():null;
  type RelayAnswer=Partial<RefusedAccount> & {credentialRefusal?:string;machines?:RemoteMachineInfo[];accountId?:string;connectionId?:string};
  let relayConnectionId:string|undefined;
  const earlyRefusals=new Map<string, RelayAnswer>();
  function refuseCredential(answer:RelayAnswer) {
    const {credentialRefusal:reason,relayUrl:url,userId,displayName}=answer;
    if(!url || !userId || (reason!=="account-suspended" && reason!=="device-revoked"))
      throw Error("Invalid relay authentication response.");
    const problem=credentialRefusalText(reason,{relayUrl:url,userId,displayName});
    relayConnectionId=undefined;
    relayRevision++;
    resumeAfterDial=undefined;
    if (pending?.origin==="relay") finishSpawn(problem.detail);
    batch(()=>{
      relayUrl.set(url);
      if (answer.accountId) relayAccountId.set(answer.accountId);
      refusal.set({...problem,identity:relayIdentity(),suspended:reason==="account-suspended"});
      relayState.set("error");
      relayLost.set(false);
      relayError.set(problem.detail);
      shared.clear(true);
      dialFailures.set({});
      clearCatalogs("relay");
    });
  }
  function serverAddress(value:string|null){
    if (!value) return "";
    try { return new URL(value).href.replace(/\/$/,""); } catch {return value;}
  }
  const relayIdentity=()=>JSON.stringify([relayAccountId(),serverAddress(relayUrl())]);
  const headerTree=sessionWorktree({
    relayIdentity,
    copy:()=>sessionCatalog(settingsStore.settings().locale),
    chat:()=>draftMode()?null:activeSession(),
    projects:origin=>origin==="relay"?relayProjects():localProjects(),
    context:origin=>origin==="relay"?JSON.stringify([relayIdentity(),shared.selected()]):
      JSON.stringify([daemonInfo()?.machineId,daemonInfo()?.pid,daemonUrl()]),
    blocked:chat=>writeBlock(chat,false,"machine"),
    offline:machineOffline,
    localRows:project=>worktrees.rows()[project]??[],
    list:(machine,project)=>relayClient.listWorktrees(machine,project),
    send:(origin,machine,id,action)=>origin==="relay"?relayClient.worktreeAction(machine,id,action):localClient.worktreeAction(id,action),
  });
  effect(()=>{
    if (reauthenticating() && (!viewingRelay() || reauthenticating()!==relayIdentity()))
      reauthenticating.set(null);
  });
  const requiresRelayAuth=computed(()=>{
    return viewingRelay() && (!!credentialProblem() || reauthenticating()===relayIdentity() || !relayAccounts().some(a=>
      a.accountId===relayAccountId() && serverAddress(a.relayUrl)===serverAddress(relayUrl()) &&
      !a.signedOut && a.hasSecretKey));
  });
  const rosterAge=signal("");
  effect(()=>{
    const at=lastRoster();
    if (!relayLost() || !at) {rosterAge.set("");return;}
    const labels=sessionCatalog(settingsStore.settings().locale).sessionList;
    const refresh=()=>rosterAge.set(activityLabel(at,labels));
    refresh();
    const timer=setInterval(refresh,30000);
    return ()=>clearInterval(timer);
  });
  const outage={
    lastRoster,rosterAge,
    detail:()=>relayState()==="disconnected"?disconnectDetail():relayError(),
    cached:relayLost,
    visible:()=>relayLost() && viewingRelay() && !requiresRelayAuth(),
    retry:async()=>{
      const id=relayAccountId();
      if (id && relayLost() && relayState()!=="connecting") await connectRelay(id);
    },
  };

  const remoteEnabled=computed(()=>settingsStore.settings().remoteFeaturesExperiment);
  let wasRemoteEnabled=false;
  effect(()=>{
    const previous=wasRemoteEnabled;
    wasRemoteEnabled=remoteEnabled();
    if (!previous || wasRemoteEnabled) return;
    untracked(()=>{
      if (viewingRelay() || (draftMode()?spawnOrigin():activeSession()?.origin)==="relay") switchWorkspace("local");
      if (sidebarTab()==="fleet") sidebarTab.set("sessions");
      if (!disconnecting() && (dialing() || relayLost() || relayState()!=="disconnected")) {
        void disconnectRelay().catch(err=>relayError.set(String(err)));
      }
    });
  });

  function privacyAccount() {
    return viewingRelay() ? relayAccounts().find(a=>a.accountId===relayAccountId() &&
      a.relayUrl===relayUrl() && !a.signedOut && a.hasSecretKey) : undefined;
  }

  async function saveRelayOnly(account:RelayAccountSummary,enabled:boolean) {
    const current=privacyAccount();
    if (!current || editorKey(account)!==editorKey(current) || relayBusy()) throw Error("Relay account changed.");
    relayClient.setRelayOnly(account.accountId,account.relayUrl,account.userId,enabled);
    relayAccounts.update(rows=>rows.map(a=>a===current?{...a,relayOnly:enabled}:a));
    if (enabled && relayState()==="connected") {
      // Reuse outage recovery so the open workspace and unsent text survive the redial.
      relayLost.set(true);
      await connectRelay(account.accountId,false,true);
      if (relayState()==="error") throw Error(relayError() || "Could not reconnect.");
    }
  }

  async function connectRelay(accountId?: string, openServer = false, reauthenticate = false) {
    if (!remoteEnabled() || relayBusy()) return;
    if (!reauthenticate && accountId && relayState()==="connected" && accountId===relayAccountId()) return;
    dialing.set(true);
    const revision=++relayRevision;
    relayConnectionId=undefined;
    earlyRefusals.clear();
    avatarReads.clear();
    selfPicture.set(null);
    const retry=relayLost() && !!accountId && relayAccountId()===accountId;
    const selected=activeSession();
    resumeAfterDial=retry && !draftMode() && selected?.origin==="relay"
      ? {revision,machine:selected.machineId,id:selected.sessionId,listed:false} : undefined;
    if (pending?.origin === "relay") finishSpawn("Connection changed. Your message was not sent.");
    batch(() => {
      clearCatalogs("relay");
      dialFailures.set({});
      relayState.set("connecting");
      refusal.set(null);
      relayAccountId.set(accountId ?? null);
      if (!retry) {
        if (shared.selected() || (machineFilter() !== "local" && machineFilter() !== "all") ||
            activeSession()?.origin === "relay") switchWorkspace("local");
        relayAccountLabel.set(null);
        if (spawnFailure()?.origin==="relay") spawnFailure.set(null);
        relayLost.set(false);
        lastRoster.set(null);
        relayUrl.set(relayAccounts().find(a => a.accountId === accountId)?.relayUrl ?? null);
        remoteMachines.set([]);
        clearRelayPlugins();
        shared.clear();
        relayProjects.set([]);
        relaySessions.set([]);
      }
      relayError.set(null);
    });
    try {
      const navigation = navigationRevision;
      const raw = await relayClient.connectAccount(accountId ?? null, null);
      if (revision!==relayRevision) {
        await relayClient.disconnect();
        return;
      }
      const res = JSON.parse(raw) as RelayAnswer;
      if (retry && (res.accountId!==accountId || res.relayUrl!==relayUrl())) {
        throw Error("Relay account changed. Select it again in Settings.");
      }
      if(res.credentialRefusal) return refuseCredential(res);
      relayConnectionId=res.connectionId;
      const early=res.connectionId && earlyRefusals.get(res.connectionId);
      if (early) return refuseCredential(early);
      if (retry) {
        await Promise.all([shared.refresh(), shared.loadAccess()]);
        if (revision!==relayRevision) return;
        const failure=shared.error() || shared.accessError();
        if (failure) throw Error(failure);
      }
      batch(() => {
        relayState.set("connected");
        relayLost.set(false);
        lastRoster.set(Date.now());
        relayAccountId.set(res.accountId ?? accountId ?? null);
        relayUrl.set(res.relayUrl ?? relayClient.relayUrl ?? null);
        relayAccountLabel.set(res.displayName || res.accountId || "Relay");
        if(Array.isArray(res.machines)) publishRelayRoster(res.machines);
        relayError.set(null);
      });
      refreshRelayPlugins();
      resumeListedChat();
      if (!retry) await Promise.all([shared.refresh(), shared.loadAccess()]);
      // A late server roster must not replace a newer Local, page or chat choice.
      if (openServer && navigation === navigationRevision && revision === relayRevision &&
          accountId === relayAccountId() && relayState() === "connected") {
        switchWorkspace("all", shared.workspaces()[0]?.workspaceId);
      }
    } catch (err) {
      if (revision!==relayRevision) return;
      relayConnectionId=undefined;
      if (retry) {
        shared.clear(true);
        try {await relayClient.disconnect();} catch { /* preserve first failure */ }
        if (revision!==relayRevision) return;
      }
      batch(() => {
        relayState.set("error");
        relayError.set(err instanceof Error ? err.message : String(err));
      });
    } finally {
      earlyRefusals.clear();
      dialing.set(false);
    }
  }

  async function disconnectRelay() {
    clearCatalogs("relay");
    if (spawnFailure()?.origin==="relay") spawnFailure.set(null);
    disconnecting.set(true);
    relayRevision++;
    avatarReads.clear();
    selfPicture.set(null);
    if (pending?.origin === "relay") finishSpawn("Connection changed. Your message was not sent.");
    publishEvents();
    batch(() => {
      shared.clear();
      refusal.set(null);
      relayState.set("disconnected");
      relayLost.set(false);
      lastRoster.set(null);
      remoteMachines.set([]);
      clearRelayPlugins();
      relaySessions.set([]);
      relayProjects.set([]);
      dialFailures.set({});
      if (machineFilter() !== "all" && machineFilter() !== "local") {
        machineFilter.set("all");
      }
    });
    try {
      await relayClient.disconnect();
    } finally {
      disconnecting.set(false);
    }
  }

  function forgetMembership(account:RelayAccountSummary,deleted:boolean) {
    const {accountId, relayUrl:url, userId}=account;
    batch(()=>{
      const scope = JSON.stringify([url,accountId]);
      const matches = (key:string) => JSON.parse(key)[0] === scope;
      transcriptCache.update(cache => Object.fromEntries(Object.entries(cache).filter(([key]) => !matches(key))));
      for (const field of [composerDraft, composerFiles, composerReads, composerAttachError, picked, sending,
        draftFiles, draftReads, draftAttachError, selectedView]) field.forget(matches);
      recovery.forget(matches);
      relayAccounts.update(rows=>rows.flatMap(a=>a.accountId!==accountId || a.userId!==userId || a.relayUrl!==url
        ? [a] : deleted ? [] : [{...a,signedOut:true}]));
      if (relayAccountId()!==accountId || relayUrl()!==url) return;
      relayAccountId.set(null);
      relayAccountLabel.set(null);
      relayUrl.set(null);
      relayError.set(null);
    });
  }

  type DeletionResult={kind:"deleted"|"administrator"|"password-required"|"password-incorrect"|"signed-out"|"workspace-in-use";
    cleanupFailed?:boolean;workspaces?:{id:string;name:string;reason?:string}[]};
  async function deleteAccount(account: RelayAccountSummary,password:string):Promise<DeletionResult> {
    const {accountId,relayUrl:url,userId}=account;
    if (!password || relayBusy() || !relayAccounts().some(a=>a.accountId===accountId && a.userId===userId &&
      a.relayUrl===url && !a.signedOut)) throw Error("The selected server changed.");
    signingOut.set(true);
    try {
      const outcome:DeletionResult=JSON.parse(await relayClient.deleteAccount(accountId,url,userId,password));
      if (outcome.kind!=="deleted") return outcome;
      try {
        if (relayAccountId()===accountId && relayUrl()===url) {
          switchWorkspace("local");
          await disconnectRelay();
        }
      } catch { outcome.cleanupFailed=true; }
      try { forgetMembership(account,true); } catch { outcome.cleanupFailed=true; }
      return outcome;
    } finally { signingOut.set(false); }
  }

  async function signOut(account: RelayAccountSummary) {
    const {accountId, relayUrl:url, userId} = account;
    const current = () => relayAccountId() === accountId && relayUrl() === url &&
      relayAccounts().some(a => a.accountId === accountId && a.userId === userId &&
        a.relayUrl === url && !a.signedOut);
    if (relayBusy() || !current()) throw Error("The selected server changed.");
    signingOut.set(true);
    try {
      const remote = !!shared.selected() || activeSession()?.origin === "relay" ||
        (draftMode() && spawnOrigin() === "relay") ||
        (machineFilter() !== "local" && machineFilter() !== "all");
      if (remote) switchWorkspace("local");
      await disconnectRelay();
      if (!current()) throw Error("The selected server changed.");
      let revoked = false;
      try {
        revoked = await relayClient.signOut(accountId, url, userId);
      } catch (error) {
        // Another client may already have signed out or removed the account.
        // Preserve drafts on a failed write if the account is still signed in.
        const accounts = JSON.parse(RelayAccounts.listAccounts(null)) as RelayAccountSummary[];
        relayAccounts.set(accounts);
        if (accounts.some(row => row.accountId === accountId && !row.signedOut)) throw error;
      }
      forgetMembership(account,false);
      return revoked;
    } finally {
      signingOut.set(false);
    }
  }

  // Only a fresh registry answer can evict a machine. Keep the read-only
  // snapshot through a relay outage and leave unsent drafts keyed to their
  // original host. Shared workspace folders are independent of this inventory.
  function publishRelayRoster(machines:RemoteMachineInfo[]) {
    const online=new Set(machines.filter(m=>m.online).map(m=>m.machineId));
    const scope=namespace("relay");
    const selected=activeSession();
    batch(()=>{
      publishEvents();
      remoteMachines.set(machines);
      if(selected?.origin==="relay" && !online.has(selected.machineId)) selectedSessionId.set(null);
      if(resumeAfterDial && !online.has(resumeAfterDial.machine)) resumeAfterDial=undefined;
      relaySessions.update(rows=>rows.filter(row=>online.has(row.machineId)));
      relayProjects.update(rows=>rows.filter(row=>!!row.machineId && online.has(row.machineId)));
      transcriptCache.update(cache=>{
        const stale=Object.keys(cache).filter(key=>{
          const [account,machine]=JSON.parse(key);
          return account===scope && !online.has(machine);
        });
        if(!stale.length) return cache;
        const next={...cache};
        for(const key of stale) delete next[key];
        return next;
      });
    });
  }

  // The pool supplies the backoff. One fresh roster covers every due dial,
  // including failures that arrived before connectAccount finished.
  const retryAt=new WeakMap<MachineDialFailure,number>();
  const refreshingRoster=signal<number|null>(null);
  let earlyInventory:{revision:number;frames:string[]}|undefined;
  let rosterError:{revision:number;message:string}|undefined;
  effect(()=>{
    if(relayState()!=="connected" || relayBusy() || refreshingRoster()===relayRevision) return;
    const failures=dialFailures();
    let earliest=Infinity;
    for(const machine of remoteMachines()) {
      const failure=failures[machine.machineId];
      if(machine.online && failure && Number.isFinite(failure.retryAfter))
        earliest=Math.min(earliest,retryAt.get(failure) ?? failure.retryAfter);
    }
    if(!Number.isFinite(earliest)) return;
    let timer:ReturnType<typeof setTimeout>;
    const wake=()=>{
      const remaining=earliest-Date.now();
      if(remaining>0) timer=setTimeout(wake,remaining);
      else void refreshRelayMachines();
    };
    timer=setTimeout(wake,Math.max(0,earliest-Date.now()));
    return ()=>clearTimeout(timer);
  });
  async function refreshRelayMachines() {
    if (relayState() !== "connected") return;
    const revision=relayRevision;
    if(refreshingRoster()===revision) return;
    refreshingRoster.set(revision);
    const waiting:string[]=[];
    earlyInventory={revision,frames:waiting};
    const failures=Object.values(dialFailures());
    const started=Date.now();
    try {
      const raw = await relayClient.refreshMachines();
      if (revision!==relayRevision) return;
      const res = JSON.parse(raw) as RelayAnswer;
      if(res.credentialRefusal) return refuseCredential(res);
      // Allow time for the dial result to arrive, but recover if the clock
      // changed or the pool skipped a dial. Newly emitted failures have
      // their own deadlines and are not in this snapshot.
      const finished=Date.now();
      for(const failure of failures) {
        if(failure.retryAfter<=started) retryAt.set(failure,finished+30_000);
        else if(failure.retryAfter<=finished) retryAt.set(failure,finished+250);
      }
      earlyInventory=undefined;
      if (Array.isArray(res.machines)) {
        publishRelayRoster(res.machines);
        lastRoster.set(Date.now());
        for(const frame of waiting) handleIncomingEvent("relay",frame);
        if(rosterError?.revision===revision && relayError()===rosterError.message) relayError.set(null);
        rosterError=undefined;
        refreshRelayPlugins();
      }
      await Promise.all([shared.refresh(), shared.loadAccess()]);
    } catch (err) {
      if (revision===relayRevision) {
        // A failed roster fetch never reached the pool. Delay the next
        // automatic attempt; manual Connect remains available immediately.
        const now=Date.now();
        for(const failure of failures) if(failure.retryAfter<=now) retryAt.set(failure,now+30_000);
        rosterError={revision,message:err instanceof Error ? err.message : String(err)};
        relayError.set(rosterError.message);
      }
    } finally {
      if(earlyInventory?.revision===revision) earlyInventory=undefined;
      if(refreshingRoster()===revision) refreshingRoster.set(null);
    }
  }

  // -------------------------------------------------------------------------
  // Session Column (I1 + I4) & Phase 3 Controls
  // -------------------------------------------------------------------------

  // The desktop sidebar shows all project groups together. Keep its last
  // explicit choice per machine, scoped to the current account and workspace.
  function chatScope(row:SessionSummary) {
    if (!row.origin || !row.machineId || (row.origin==="relay" && (!relayAccountId() || !relayUrl()))) return;
    return {contextId:JSON.stringify(["machine",namespace(row.origin),row.machineId]),
      workspaceId:row.origin==="relay"?shared.selected():""};
  }
  function selectInitialChat(rows:SessionSummary[]) {
    const first=rows[0];
    if (!first) return;
    const scope=chatScope(first);
    const saved=scope && recallSession(settingsStore.settings().selectionMemory,scope,undefined);
    const target=saved && rows.find(s=>s.origin===first.origin && s.machineId===first.machineId && s.sessionId===saved);
    selectSession((target || first).sessionId,false,false);
  }
  function attachChat(sess:SessionSummary) {
    const id=sess.sessionId;
    const fromSeq=transcripts()[id]?.lastSeq??0;
    if (sess.origin==="relay" && relayState()==="connected") relayClient.attachSession(id,fromSeq);
    else if (sess.origin==="local" && connectionState()==="connected") localClient.attachSession(id,fromSeq);
  }

  // An inbox click must not discard the current view if attachment fails.
  // Revalidate the scoped item, since ids can repeat across relay accounts.
  function openNotification(id:string) {
    publishEvents();
    const row=inbox.rows().find(item=>item.id===id);
    const session=row && inboxRoster().find(s=>s.sessionId===row.sessionId);
    if (!session)return false;
    try { attachChat(session); } catch { return false; }
    selectSession(session.sessionId,true);
    inbox.mark([row]);
    return true;
  }

  function selectSession(sessionId: string, attached = false, remember=true) {
    navigationRevision++;
    finishSpawn("Chat changed before creation completed. Your message was not sent.");
    publishEvents();
    const prevId = selectedSessionId();
    batch(() => {
      activeWorkspacePage.set(null);
      workspaceDialog.set(null);
      projectDialog.set(null);
      draftMode.set(false);
      modelPickerOpen.set(false);
      if (prevId !== sessionId) {
        const globals = referenceState().tabs.filter(tab=>tab.kind==="mcp" ||
          (tab.kind==="files" && tab.projectKey!==undefined));
        const foreground = globals.find(tab=>tab.id===referenceState().activeTabId);
        const swapped = switchSessionWorkspace(
          referenceMemory(),
          globals.reduce((state,tab)=>closeReferenceTab(state,tab.id),referenceState()),
          prevId,
          sessionId,
          REFERENCE_CAP,
        );
        referenceMemory.set(swapped.nextMemory);
        const next = swapped.nextState;
        referenceState.set(globals.length ? {
          tabs:[...next.tabs,...globals],
          activeTabId:foreground?.id ?? next.activeTabId ?? globals[0].id,
        } : next);
        if (swapped.dropped.length > 0) {
          workspaceNotice.set(
            `Remembered the ${REFERENCE_CAP} most recent references for the previous chat (${swapped.dropped.length} dropped).`,
          );
        } else {
          workspaceNotice.set(null);
        }
      }
      selectedSessionId.set(sessionId);
    });

    const sess = sessions().find((s) => s.sessionId === sessionId);
    const scope=remember && sess && chatScope(sess);
    if (scope && sess && listed().includes(sess) && !isSessionArchived(sess)) {
      const memory=settingsStore.settings().selectionMemory;
      if (recallSession(memory,scope,undefined)!==sessionId)
        settingsStore.update({selectionMemory:rememberSession(memory,scope,undefined,sessionId)});
    }
    const origin = sess?.origin;
    if (!attached && sess) {
      try { attachChat(sess); }
      catch (err) {
        const error=origin==="relay"?relayError:connectionError;
        error.set(err instanceof Error ? err.message : String(err));
      }
    }

    if (sess?.cwd) {
      void loadDirectory(sess.cwd, origin, sess.machineId);
      refreshGitStatus(sess.cwd);
    }
  }

  function createProjectForDraft() {
    openWorkspacePage("newProject", true);
  }

  function finishDraftProject(route: NonNullable<ReturnType<typeof projectFromDraft>>, id: string) {
    if (route !== projectFromDraft() || activeWorkspacePage() !== "newProject" || !draftMode() ||
        route.key !== draftKey() || route.machine !== draftMachine() || route.workspace !== shared.selected()) return;
    const entry = draftGroups().find(p => (route.workspace ? p.root.sharedId : p.root.projectId) === id);
    if (!entry) throw new Error("Project saved. Refresh the project list to choose it.");
    batch(() => {
      chooseDraftLocation(entry);
      draftLocationMenu.set("folder");
      closeWorkspacePage();
    });
  }

  const workspaceCreateRevision=signal<number|null>(null);
  const workspaceRequest=()=>relayState()==="connected" && workspaceCreateRevision()===relayRevision;
  function workspaceAdmission() {
    const revision=relayRevision;
    const account=relayAccountId();
    const url=relayUrl();
    const user=relayClient.relayUserId;
    const current=()=>revision===relayRevision && !!account && account===relayAccountId() &&
      !!url && url===relayUrl() && relayState()==="connected" && !!user && user===relayClient.relayUserId;
    type Admission={kind:"create";name:string;trustMode:"trusted"|"private"} | {kind:"consume";code:string} |
      {kind:"machine";key:string;trust:boolean} |
      {kind:"invitations"|"public"} | {kind:"accept"|"decline"|"request";id:string};
    async function run(action:Admission) {
      const write=action.kind!=="public" && action.kind!=="invitations";
      if (!current() || !url || !user || (write && workspaceRequest())) throw Error("Reconnect to this server and try again.");
      if (write) workspaceCreateRevision.set(revision);
      try {
        if (action.kind==="machine") {
          await enrollment.redeem(account!,url,action.key,action.trust);
          return;
        }
        const body=await relayClient.workspaceAdmission(JSON.stringify(action),url,user);
        if (!write) return current()?JSON.parse(body):[];
        if (action.kind==="consume" || action.kind==="accept" || action.kind==="create") {
          const workspace=JSON.parse(body);
          if (!workspace?.workspaceId) throw Error("Invalid workspace response.");
          // Pins are per server and workspace, not per account. Never forget a
          // private workspace because the initiating account disconnected.
          if (workspace.trustMode==="private" || (action.kind==="create" && action.trustMode==="private")) {
            await resolveWorkspaceTrust(url,{...workspace,trustMode:"private",projects:[]});
          }
          if (current()) await shared.refresh();
        }
      } finally {
        if (write && workspaceCreateRevision()===revision) workspaceCreateRevision.set(null);
      }
    }
    return {url,current,run};
  }
  async function createWorkspace(value:string) {
    const name=value.trim();
    const revision=relayRevision;
    const url=relayUrl();
    if (!name || workspaceRequest() || !url || relayState()!=="connected") {
      throw Error("A workspace cannot be created right now.");
    }
    workspaceCreateRevision.set(revision);
    try {
      const result=JSON.parse(await relayClient.createOrgWorkspace(name));
      if (typeof result?.workspaceId!=="string" || !result.workspaceId) throw Error("Invalid workspace response.");
      // A private workspace must stay pinned to the server that created it even
      // after switching accounts. Never offer a second POST for a pin failure.
      if (result.trustMode==="private") {
        try {await resolveWorkspaceTrust(url,{...result,projects:[]});}
        catch {if (revision===relayRevision) workspaceNotice.set("Workspace created. Could not save its privacy setting locally.");}
      }
      if (revision===relayRevision) await shared.refresh();
    } finally {
      if (workspaceCreateRevision()===revision) workspaceCreateRevision.set(null);
    }
  }
  function openWorkspacePage(page: WorkspacePageId | WorkspaceDialogId, fromDraft = false, invite:boolean|"machines"=false) {
    navigationRevision++;
    batch(() => {
      if (page === "workspaceSettings") {
        const filter = machineFilter();
        const workspace = shared.selected();
        const remote = !!workspace || (filter !== "all" && filter !== "local");
        workspaceTarget.set({
          remote, workspace, filter, invite:invite===true, machines:invite==="machines",
          name: workspace ? shared.workspaces().find(w => w.workspaceId === workspace)?.name ?? "Workspace"
            : machineDisplayName(filter, remote ? "relay" : "local"),
          accountId: remote ? relayAccountId() : null,
          url: remote ? relayUrl() : daemonUrl(),
        });
      }
      draftLocationMenu.set(null);
      if (page === "search" || page === "plugins" || page === "workspaceSettings") {
        if (page === "plugins") {
          pluginStoreMachine.set("");
          refreshPlugins();
        }
        projectDialog.set(null);
        workspaceDialog.set(page);
        return;
      }
      workspaceDialog.set(null);
      projectFromDraft.set(fromDraft ? {key:draftKey(),machine:draftMachine(),workspace:shared.selected()} : null);
      activeWorkspacePage.set(page);
      if (page === "home" && !shared.selected()) worktrees.list();
    });
  }

  function closeWorkspaceDialog() {
    if (!workspaceDialog()) return;
    workspaceDialog.set(null);
    resumeChatAfterNavigation();
  }

  function resumeChatAfterNavigation() {
    // A roster can arrive behind the overlay. Only resume automatic selection
    // when there's still nothing underneath it.
    if (activeWorkspacePage() || draftMode() || activeSession()) return;
    const rows=filteredSessions();
    if (rows.length) selectInitialChat(rows);
    else if (registryReady) openNewChatDraft();
  }

  function closeWorkspacePage() {
    batch(()=>{
      workspaceDialog.set(null);
      projectDialog.set(null);
      projectFromDraft.set(null);
      activeWorkspacePage.set(shared.selected() && !selectedSessionId() && !draftMode() ? "home" : null);
      if (!shared.selected() && !selectedSessionId()) resumeChatAfterNavigation();
    });
  }

  function openSettings(section: SettingsSection = "appearance") {
    navigationRevision++;
    batch(() => {
      machineSettingsTarget.set(null);
      settingsSection.set(section);
      settingsOpen.set(true);
    });
  }

  function requiresSignedGrants(id:string) {
    const w = shared.workspaces().find(row=>row.workspaceId===id);
    return !w || !!w.pinnedPrivate || !!w.trustUnknown || w.trustMode==="private";
  }
  function grantEditor() {
    const req = machineSettingsTarget()!;
    const remote = req.relay;
    return machineGrants(relayClient,req.machineId,()=>!!remote &&
      machineSettingsTarget()?.relay===remote && remote.accountId===relayAccountId() &&
      remote.url===relayUrl() && relayState()==="connected",
      requiresSignedGrants,shared.loadAccess);
  }
  const shareRequests=new Map<string,number>();
  const sharingLocked=()=>!shared.selected() || requiresSignedGrants(shared.selected());
  async function toggleMachineSharing(id:string) {
    const before=shared.sharing().get(id);
    const revision=relayRevision;
    const account=relayAccountId();
    const server=relayUrl();
    const current=()=>revision===relayRevision && !!account && account===relayAccountId() &&
      !!server && server===relayUrl() && relayState()==="connected";
    if (before===undefined || !current() || sharingLocked() || shared.checkingAccess() || shareRequests.get(id)===revision) return;
    shareRequests.set(id,revision);
    // A cached switch is not proof of ownership or permission to edit a private workspace.
    const editor=machineGrants(relayClient,id,current,requiresSignedGrants,async()=>{});
    let submitted=false;
    try {
      await editor.load();
      const report=editor.report();
      if (!sharingLocked() && !editor.locked() && report?.workspaceId && shared.sharing().get(id)===before && report.shared===before) {
        submitted=true;
        await editor.write({shared:!before});
      }
    } finally {
      editor.close();
      if (current()) await shared.loadAccess();
      if (shareRequests.get(id)===revision) shareRequests.delete(id);
    }
    if (!current() || !shared.sharing().has(id)) return;
    return submitted && shared.sharing().get(id)===!before;
  }
  const projectActionError=signal("");
  effect(()=>{
    namespace("relay");
    shared.selected();
    machineFilter();
    projectActionError.set("");
  });
  function reconnectProject(folder:ProjectInfo) {
    const {machineId,projectId,origin}=folder;
    if (!origin || (!machineId && origin==="relay") || !projectId) return;
    const known=(origin==="local"?localProjects:relayProjects)().find(p=>
      p.machineId===machineId && p.projectId===projectId && pathKey(p.path ?? "")===pathKey(folder.path ?? ""));
    if (!known) {
      projectActionError.set("The checkout has changed. Refresh the project before reconnecting.");
      return;
    }
    projectActionError.set("");
    try {
      const offline=machineOffline(origin,machineId ?? "local");
      if (offline) throw Error(offline);
      if (origin==="local") localClient.reconnectProject(projectId);
      else if (machineId) relayClient.reconnectProject(machineId,projectId);
    } catch(e) { projectActionError.set(String(e)); }
  }
  async function renameMachine(req:MachineSettingsRequest,name:string|null) {
    const revision=relayRevision;
    const {relay,machineId}=req;
    const user=relayClient.relayUserId;
    const current=()=>!!relay?.url && !!relay.accountId && relay.accountId===relayAccountId() &&
      user===relayClient.relayUserId && relay.url===relayUrl() && revision===relayRevision && relayState()==="connected";
    const original=remoteMachines().find(m=>m.machineId===machineId);
    if (!relay?.url || !user || !current() || machineSettingsTarget()?.relay!==relay ||
      !original?.defaultName || !shared.manageable().has(machineId) || (name!==null && !name.trim())) {
      throw Error("This machine is no longer editable.");
    }
    const row:RemoteMachineInfo=JSON.parse(await relayClient.renameMachine(machineId,name,relay.url,user));
    if (!current() || !remoteMachines().some(m=>m.machineId===machineId)) return false;
    if (row.machineId!==machineId || !row.name?.trim()) throw Error("Unexpected machine response.");
    remoteMachines.update(ms=>ms.map(m=>m.machineId!==machineId ? m :
      {...m,name:row.name,defaultName:row.defaultName,nameOverridden:row.nameOverridden}));
    return true;
  }

  function openMachineSettings(
    machineId?: string,
    section: MachineSettingsSection = "general",
    origin?: "local"|"relay",
    vendor?:VendorName,
  ) {
    const mid = machineId || activeMachineId() || "local";
    const remote = origin ? origin==="relay" : mid!=="local" && mid!==daemonInfo()?.machineId;
    const mname = machineDisplayName(mid,remote?"relay":"local");
    batch(() => {
      settingsOpen.set(false);
      if (section === "plugins") {
        refreshPlugins();
      }
      machineSettingsTarget.set({ machineId: mid, machineName: mname, vendor, section:remote && ["daemon","sandbox"].includes(section)?"general":section,
        relay:remote ? {accountId:relayAccountId(),url:relayUrl()} : undefined });
    });
  }

  function closeMachineSettings() {
    machineSettingsTarget.set(null);
  }

  function toggleSidebar() {
    sidebarHidden.update((v) => !v);
  }

  function rememberSearch(query: string) {
    const trimmed = query.trim();
    if (!trimmed) return;
    if (trimmed!==recentSearches()[0]) settingsStore.update({recentSearches:[trimmed,...recentSearches()]});
  }

  function clearRecentSearches() {
    settingsStore.update({recentSearches:[]});
  }

  const filing=sessionFiling({
    rows:()=>listed().filter(inSidebar),
    candidates:()=>{
      const local=boundLocalMachine({settings:settingsStore.settings,relayUrl,shared,remoteMachines,daemonInfo});
      if (!local) return listed();
      const visible=projects().filter(p=>p.machineId===local).map(p=>p.sharedId);
      return listed().filter(s=>visible.includes(registeredProject(s,projects())?.sharedId));
    },
    scope:()=>JSON.stringify([namespace("relay"),shared.selected(),machineFilter(),daemonInfo()?.machineId,
      shared.selected() && sidebarMachine()?.machineId]),
    selected:selectedSessionId,
    key:transcriptKey,
    block:(s,rename)=>{
      if (!s.origin || s.parentSessionId) return session.subagents.readOnlyAria;
      const user=s.origin==="relay" ? relayClient.relayUserId : "local-nsh";
      if (viewersFor(s).some(v=>v.userId===user && v.role==="observer")) return session.sessionHeader.doneObserver;
      return machineWriteBlock(s.origin,s.machineId) ??
        (!rename && !s.done && s.state!==undefined && s.state!=="dead" ? session.sessionHeader.doneRunning : null);
    },
    activity:s=>activityTime({transcripts},s) || NaN,
    send:(s,value)=>s.origin==="relay"
      ? typeof value==="boolean" ? relayClient.setDone(s.machineId,s.sessionId,value) :
        relayClient.renameSession(s.machineId,s.sessionId,value)
      : typeof value==="boolean" ? localClient.setDone(s.sessionId,value) : localClient.renameSession(s.sessionId,value),
    apply:row=>{
      const roster=row.origin==="relay"?relaySessions:localSessions;
      roster.update(rows=>rows.map(s=>transcriptKey(s)===transcriptKey(row)?row:s));
    },
  });
  const renameSession=(s:SessionSummary,name:string)=>filing.send(s,name.trim());
  const archiveSession=(s:SessionSummary)=>filing.send(s,true);
  const unarchiveSession=(s:SessionSummary)=>filing.send(s,false);

  function switchWorkspace(filter: string, workspace = "") {
    const keepArchive=activeWorkspacePage()==="archived" && !workspace;
    batch(() => {
      shared.selected.set(workspace);
      const remembered=workspace && filter==="all" && recallMachine(settingsStore.settings().selectionMemory,machineScope(workspace));
      machineFilter.set(remembered && sidebarHosts().some(m=>m.machineId===remembered)?remembered:filter);
      projectDialog.set(null);
      selectedSessionId.set(null);
      openNewChatDraft();
      if (workspace) {
        draftMode.set(false);
        openWorkspacePage("home");
      } else if (keepArchive) openWorkspacePage("archived");
    });
  }

  function openNewChatDraft(explicitCwd?: string, explicitMachineId?: string, entry?: ProjectEntry, origin?: "local" | "relay") {
    if (shared.selected() && !explicitMachineId && !sidebarMachine()) return;
    navigationRevision++;
    batch(() => {
      activeWorkspacePage.set(null);
      workspaceDialog.set(null);
      draftLocationMenu.set(null);
      projectFromDraft.set(null);
      draftWorkspace = shared.selected();
      const filter = machineFilter();
      const remoteFilter = filter !== "all" && filter !== "local";
      const target = explicitMachineId || (draftWorkspace ? sidebarMachine()?.machineId :
        remoteFilter ? filter : filter === "local" ? daemonInfo()?.machineId : activeMachineId());
      const local = target === "local" || target === daemonInfo()?.machineId ||
        localProjects().some(p => p.machineId === target);
      const implicitOrigin = remoteFilter ? "relay" : filter === "local" ? "local" : activeOrigin();
      spawnMachineId.set(target || "local");
      spawnOrigin.set(origin ?? (draftWorkspace ? "relay" : explicitMachineId ? (local ? "local" : "relay") : implicitOrigin));
      draftMode.set(true);
      // A project shortcut focuses this machine's existing draft. Reopening
      // it must neither cancel a pending start nor move text or staged files.
      if (pending && pending.key===draftKey() && pending.machine===draftMachine()) return;
      finishSpawn(null);
      draftError.set(null);
      if ((!explicitCwd && !entry) || recovery.exists() || draftFiles().length || draftReading()) return;
      const path = explicitCwd || "";
      const project = entry ?? draftGroups().find(p =>
        p.folders.some(f => pathKey(f.path || f.repoRoot || "") === pathKey(path)));
      const first = project?.folders[0];
      chooseDraftLocation(project ?? null, path || first?.path || first?.repoRoot || "");
    });
  }

  function cancelDraft() {
    if (!draftMode()) return;
    finishSpawn(null);
    assistance.cancel();
    recovery.clear();
    draftReads.set([]);
    draftFiles.set([]);
    draftAttachError.set(null);
    draftLocationMenu.set(null);
    draftError.set(null);
    draftMode.set(false);
    if (shared.selected() && !selectedSessionId() && !activeWorkspacePage()) openWorkspacePage("home");
  }

  async function attachFiles(origin: "local" | "relay", machine: string, cwd: string, files: PendingAttachment[],
    text: string, current: () => boolean) {
    const paths: {path: string}[] = [];
    const style = origin === "relay" ? remoteMachines().find(m => m.machineId === machine)?.pathStyle : daemonInfo()?.pathStyle;
    for (const file of files) {
      if (!current()) throw new Error("The chat or attachment destination changed. Review the draft and try again.");
      const client = origin === "relay" ? relayClient : localClient;
      const path = await client.uploadAttachment(machine, cwd, file.name, file.payload);
      paths.push({path:attachmentReference(file,path,cwd,style)});
    }
    if (!current()) throw new Error("The chat or attachment destination changed. Review the draft and try again.");
    return foldAttachmentPaths(text, paths);
  }

  // A read belongs to the draft or chat that initiated it, even across tab
  // switches. Discard and sign-out remove outstanding tickets: a late read
  // cannot revive a discarded file or unlock a newer read under the same key.
  type AttachmentReader=()=>Promise<{files:PendingAttachment[];error:string|null}>;
  async function stageAttachments(read:AttachmentReader, reads:typeof draftReads,
    files:typeof draftFiles, error:typeof draftAttachError, locked:()=>unknown) {
    if (locked()) return;
    const target=reads.key();
    const ticket=Symbol();
    reads.update(prev=>[...prev,ticket],target);
    error.set(null);
    let result:Awaited<ReturnType<AttachmentReader>>;
    try {
      result=await read();
    } catch(err) {
      result={files:[],error:err instanceof Error?err.message:"Could not attach files"};
    }
    batch(()=>{
      let valid=false;
      reads.update(prev=>{
        valid=prev.includes(ticket);
        return prev.filter(id=>id!==ticket);
      },target);
      if (!valid || (reads.key()===target && locked())) return;
      if (result.files.length) files.update(prev=>[...prev,...result.files],target);
      if (result.error) error.update(()=>result.error,target);
    });
  }

  function readDraftAttachments(read:AttachmentReader) {
    if (draftAttachmentBlock()) return Promise.resolve();
    return stageAttachments(read,draftReads,draftFiles,draftAttachError,()=>spawning() || assistance.planLocked());
  }

  function readComposerAttachments(read:AttachmentReader) {
    return stageAttachments(read,composerReads,composerFiles,composerAttachError,
      ()=>sending() || composerBlock() || assistance.planLocked() || activeSession()?.suspension);
  }

  async function spawnNewSession(initialPrompt?: string) {
    if (pending || draftReading()) return;
    if (!recovery.hasProvider()) {
      draftError.set(draftBlock() ?? spawnCatalog(settingsStore.settings().locale).draft.reasonProvider);
      return;
    }
    const machine = draftMachine();
    const origin = spawnOrigin();
    const cwd = spawnCwd().trim();
    const vendor = spawnVendor();
    const selected=resolvedDraftModel();
    const model=selected==="default"?null:selected;
    const permMode = draftPermissionMode();
    const job: Spawn = { machine, origin, key: draftKey(), text: (initialPrompt ?? draftText()).trim() };
    const intent=parseSlashInput(job.text,draftCommands());
    if(intent) {
      const t=session.commands;
      const name=job.text.slice(1).split(/\s/)[0];
      const problem=(message:string)=>draftError.set(message.replaceAll("{{name}}",()=>name));
      if(intent.kind==="model") {
        if(!draftCommandModels().some(m=>m.id===intent.id)) return problem(t.unavailable);
        draftModel.set(intent.id);
        draftText.set("");
        draftError.set(null);
        return;
      }
      if(intent.kind==="surface" && intent.surface==="share" && canShareDraft()) {
        draftError.set(null);
        draftText.set("");
        openWorkspacePage("workspaceSettings",false,"machines");
        return;
      }
      if(intent.kind==="openModelPicker" || intent.kind==="needsArgument") return problem(t.needsArgument);
      if(intent.kind==="needsInterval") return problem(t.needsInterval);
      if(intent.kind==="tooLong") return problem(t.tooLong.replace("{{limit}}",String(intent.limit)));
      if(intent.kind==="unsupported") return problem(t.unsupported);
      if(intent.kind!=="loopStatus" && !(intent.kind==="loop" && intent.schedule.mode==="interval")) return problem(t.refusedOnSend);
      if(draftFiles().length) return problem(spawnCatalog(settingsStore.settings().locale).draft.attachWithCommand);
      job.first=intent;
      job.text="";
    }
    const level=recovery.effort();
    if (level) job.effort={vendor,level};
    pending = job;
    spawnFailure.set(null);
    spawning.set(true);
    draftError.set(null);
    try {
      const reason = draftBlock() ?? draftProviderProblem();
      if (reason) throw new Error(reason);
      if (!cwd || cwd === ".") throw new Error("Choose a project folder before starting a chat.");
      const folder = draftFolder();
      if (!folder) throw new Error("Choose a current folder in this project.");
      if (!selected) throw new Error(spawnCatalog(settingsStore.settings().locale).draft.reasonModel);
      if (draftWorkspace !== shared.selected() || (draftWorkspace &&
        (origin !== "relay" || folder.workspaceId !== draftWorkspace || !folder.sharedId || !folder.checkoutId))) {
        throw new Error("Choose a current checkout in this workspace.");
      }
      const original = draftText();
      const files = draftFiles();
      if(files.length && draftAttachmentBlock()) throw new Error(draftAttachmentBlock());
      const group = draftProjectKey();
      if (group) job.location = {key:locationKey(),location:{projectKey:group,path:cwd}};
      let projectId = folder.projectId;
      // A checkout can be replaced at the same path during registration or upload.
      const current = () => {
        const next = draftFolder();
        if (pending===job && job.key===draftKey() && vendor===spawnVendor() && selected!==resolvedDraftModel())
          throw new Error(spawnCatalog(settingsStore.settings().locale).draft.reasonModel);
        return pending === job && job.key === draftKey() && origin === spawnOrigin() && machine === draftMachine() &&
          !draftBlock() && !draftProviderProblem() && vendor===spawnVendor() &&
          cwd === spawnCwd().trim() && draftFiles() === files && draftText() === original &&
          group === draftProjectKey() && !!next && next.projectId === projectId &&
          draftWorkspace === shared.selected() && next.workspaceId === folder.workspaceId &&
          next.checkoutId === folder.checkoutId && next.sharedId === folder.sharedId;
      };
      if (!projectId && folder.checkoutId && origin === "relay") {
        const registered = await shared.register(machine, cwd);
        if (pending !== job) return;
        projectId = registered.projectId;
        if (!current() || pathKey(registered.path || "") !== pathKey(cwd)) {
          throw new Error("The project folder changed. Review the draft and try again.");
        }
      }
      if (!projectId) throw new Error("Choose a registered project folder.");
      if (files.length) {
        job.text = await attachFiles(origin, machine, cwd, files, job.text, current);
        if (pending !== job) return;
        if (!current()) throw new Error("The project folder changed. Review the draft and try again.");
      }
      const client = origin === "relay" ? relayClient : localClient;
      job.requestId = client.spawnSession(JSON.stringify({
        machineId:machine, vendor, model, permissionMode:permMode==="ask"?undefined:permMode, projectId,
        checkoutId:folder.checkoutId, orgProjectId:folder.sharedId,
      }));
      job.timer = setTimeout(() => {
        if (pending === job) finishSpawn("No reply from the machine. Check your chats before retrying.");
      }, 30000);
    } catch (err) {
      if (job === pending) finishSpawn(err instanceof Error ? err.message : String(err));
    }
  }

  function machineOffline(origin: "local" | "relay", machine: string) {
    if (origin === "local") {
      if (connectionState() !== "connected") return "The local daemon is disconnected.";
      if (machine !== "local" && daemonInfo() && daemonInfo()?.machineId !== machine) return "The local machine has changed.";
    } else {
      if (relayState() !== "connected") return session.sessionPanel.composerRelayOffline;
      if (!remoteMachines().some(m => m.online && m.machineId === machine)) return "The selected machine is offline.";
    }
    return null;
  }

  function pluginWriteBlock(origin:"local"|"relay",machine:string) {
    return machineOffline(origin,machine) ??
      (origin==="relay" && !shared.manageable().has(machine) ? "Only the machine owner can change plugins." : null);
  }

  function machineWriteBlock(origin: "local" | "relay", machine: string) {
    return machineOffline(origin,machine) ??
      (origin === "relay" && !shared.writableMachine(machine) ? "You need write access to this machine." : null);
  }

  function writeBlock(sess: SessionSummary | null | undefined, resuming = false, route:"session"|"machine"="session") {
    if (!sess?.origin) return session.sessionPanel.composerNotLoaded;
    // The relay addresses session commands by ID. A deduplicated sidebar row
    // alone cannot tell the transport which copy to change.
    if (route==="session" && sess.origin==="relay" && relaySessions().some(row=>
      row.sessionId===sess.sessionId && row.machineId!==sess.machineId)) {
      return "Two machines reported this chat ID. Reconnect the intended machine before making changes.";
    }
    const userId = sess.origin === "relay" ? relayClient.relayUserId : "local-nsh";
    if (viewersFor(sess).some(v => v.userId === userId && v.role === "observer")) {
      return session.sessionPanel.composerObserver;
    }
    const unavailable = machineWriteBlock(sess.origin, sess.machineId);
    if (unavailable) return unavailable;
    if (sess.parentSessionId) return session.subagents.readOnlyAria;
    if (sess.state === "occupied") return session.sessionPanel.composerOccupied;
    if (!resuming && sess.suspension) return sess.suspension.reason === "rewound"
      ? session.rewind.suspended : session.providerFork.suspended;
    return sess.state === "alive" || sess.state === "dead" ? null : session.sessionPanel.composerNotLoaded;
  }

  // A copy lives in the transcript owner's vault, even when viewed over the relay.
  const dismissedThreats = signal(new Set<string>());
  type CopyStatus = {request:string;timer:ReturnType<typeof setTimeout>;error?:undefined} |
    {request?:undefined;error:string};
  const copyStatus = signal(new Map<string,CopyStatus>());
  function finishCopy(key:string,error?:string) {
    const current = copyStatus().get(key);
    if (current?.request) clearTimeout(current.timer);
    const next = new Map(copyStatus());
    if (error) next.set(key,{error});
    else next.delete(key);
    copyStatus.set(next);
  }
  // On success the daemon sends a lifecycle event; the refreshed roster no
  // longer carries cleanupThreat. Don't infer success from a send alone.
  effect(()=>{
    if (!copyStatus().size) return;
    const threatened = new Set(allRosters().filter(s=>s.state==="dead" && s.cleanupThreat).map(transcriptKey));
    for (const key of copyStatus().keys()) if (!threatened.has(key)) finishCopy(key);
  });
  const cleanupHint = computed(()=>{
    const chat = activeSession();
    if (draftMode() || chat?.state!=="dead" || !chat.cleanupThreat) return null;
    const key = transcriptKey(chat);
    if (dismissedThreats().has(key)) return null;
    const status = copyStatus().get(key);
    return {key,days:Math.max(0,Math.ceil(chat.cleanupThreat.daysLeft)),
      writable:!writeBlock(chat,true),pending:!!status?.request,error:status?.error};
  });
  function dismissThreat(key:string) {
    dismissedThreats.update(prev=>new Set(prev).add(key));
    finishCopy(key);
  }
  function keepCopy(key:string) {
    const hint = cleanupHint();
    const chat = activeSession();
    if (!chat || hint?.key!==key || !hint.writable || hint.pending) return;
    try {
      const request = (chat.origin==="relay"?relayClient:localClient).keepCopy(chat.sessionId);
      const timer = setTimeout(()=>{
        if (copyStatus().get(key)?.request===request) finishCopy(key,"Could not confirm the copy. Try again.");
      },30000);
      copyStatus.update(prev=>new Map(prev).set(key,{request,timer}));
    } catch (err) {
      finishCopy(key,err instanceof Error && err.message.trim() ? err.message : spawn.sendFailure.keepCopy);
    }
  }

  const resumeIdentity = (s?:SessionSummary|null) => s?.suspension
    ? JSON.stringify([transcriptKey(s),s.suspension.requestId,s.suspension.at]) : null;
  const resumeKey = computed(()=>draftMode() || writeBlock(activeSession(),true) ? null : resumeIdentity(activeSession()));
  type Resume = {request:string; timer:ReturnType<typeof setTimeout>} | {request?:undefined; error:string};
  const resumes = signal(new Map<string,Resume>());
  const resumeStatus = computed(()=>resumes().get(resumeIdentity(activeSession()) ?? ""));
  const resuming = computed(()=>!!resumeStatus()?.request);
  const resumeError = computed(()=>{
    const status = resumeStatus();
    return status && "error" in status ? status.error : "";
  });
  function finishResume(key:string,error?:string) {
    const pending = resumes().get(key);
    if (pending?.request) clearTimeout(pending.timer);
    const next = new Map(resumes());
    if (error) next.set(key,{error});
    else next.delete(key);
    resumes.set(next);
  }
  effect(()=>{
    if (!resumes().size) return;
    const current = new Set(allRosters().map(resumeIdentity));
    for (const key of resumes().keys()) if (!current.has(key)) finishResume(key);
  });
  function resumeSession(key:string|null) {
    const s = activeSession();
    if (!key || !s?.origin || key !== resumeKey() || resuming()) return;
    try {
      const request = (s.origin === "relay" ? relayClient : localClient).resumeSession(s.sessionId);
      const timer = setTimeout(()=>finishResume(key,"The machine did not answer. Refresh the chat before retrying."),30000);
      resumes.update(prev=>new Map(prev).set(key,{request,timer}));
    } catch (e) { finishResume(key,e instanceof Error ? e.message : String(e)); }
  }

  const takeover = takeoverState(activeSession, s => writeBlock(s) === session.sessionPanel.composerOccupied,
    (s, kill) => (s.origin === "relay" ? relayClient : localClient).takeoverSession(s.sessionId,kill),
    s => s.origin === "relay" ? relayClient.refreshSessions() : localClient.refresh(),
    message => workspaceNotice.set(message));
  effect(() => takeover.reconcile(allRosters()));

  const branch = branchState({
    active:activeSession, modelsFor,
    context:() => JSON.stringify([shared.selected(),machineFilter(),draftMode(),activeWorkspacePage()]),
    online:(origin,id) => origin === "relay" ? relayState() === "connected" &&
      remoteMachines().some(m=>m.machineId === id && m.online) :
      connectionState() === "connected" && (!daemonInfo()?.machineId || daemonInfo()?.machineId === id),
    targets:() => {
      const source = activeSession();
      const local = daemonInfo()?.machineId || (source?.origin === "local" ? source.machineId : undefined);
      const machines = remoteMachines().filter(m => !machineWriteBlock("relay",m.machineId))
        .map(m => ({...m,origin:"relay" as const}));
      if (shared.selected()) return machines.filter(m => projects().some(p => p.machineId === m.machineId && p.path));
      if (!local || machineWriteBlock("local",local) ||
        (source?.origin === "relay" && source.machineId === local)) return machines;
      return [{machineId:local,name:machineDisplayName(local,"local"),origin:"local" as const,
        capabilities:daemonInfo()?.capabilities ?? []},...machines.filter(m=>m.machineId !== local)];
    },
    folders:(origin,id) => (shared.selected() ? projects() : origin === "local" ? localProjects() : relayProjects())
      .filter(p=>origin === "local" || p.machineId === id).map(p=>p.path || p.repoRoot || "").filter(Boolean),
    send:(origin,args,exporting) => (origin === "relay" ? relayClient : localClient).branchSession(JSON.stringify(args),exporting),
    created:(origin,s) => {
      const other = sessions().find(row => row.sessionId === s.sessionId);
      if (other && (other.origin !== origin || other.machineId !== s.machineId)) return false;
      const roster = origin === "relay" ? relaySessions : localSessions;
      roster.update(rows=>[...rows.filter(row=>row.sessionId !== s.sessionId),{...s,origin}]);
      selectSession(s.sessionId);
      return true;
    },
  });
  const continuation = {
    add:(origin:"local"|"relay",s:SessionSummary)=>{
      const roster=origin==="relay"?relaySessions:localSessions;
      if (roster().some(row=>row.sessionId===s.sessionId && row.machineId!==s.machineId)) return false;
      roster.update(rows=>[...rows.filter(row=>row.sessionId!==s.sessionId),{...s,origin}]);
      return true;
    },
    target:(s:Pick<SessionSummary,"origin"|"machineId"|"cwd">,id:string)=>(s.origin==="relay"?relaySessions():localSessions()).find(row=>
      row.machineId===s.machineId && row.sessionId===id && row.cwd===s.cwd),
    id:()=>localClient.recoveryId(),
    active:()=>draftMode() || activeWorkspacePage() || settingsOpen() || pluginsOpen()?null:activeSession(),
    allowed:(s:SessionSummary,retry:boolean)=>!writeBlock(s,retry),
  };
  const providerFork = providerForkState({
    ...continuation,
    key:s=>JSON.stringify([namespace(s.origin),shared.selected(),s.origin==="relay"?relayClient.relayUserId:null,
      s.origin,s.machineId,s.sessionId,s.vendor,s.cwd]),
    machine:s=>providerMachine(s.origin,s.machineId),
    models:(s,v)=>modelsFor(s.origin,s.machineId,v),
    read:s=>readModelProfiles(s.origin,s.machineId),
    profile:(s,id)=>writeSession(s,(sid,remote)=>(remote?relayClient:localClient).switchProfile(sid,id)),
    check:(s,args)=>(s.origin==="relay"?relayClient:localClient).branchSession(JSON.stringify(args),true),
    launch:(s,args)=>(s.origin==="relay"?relayClient:localClient).switchProvider(JSON.stringify(args)),
    input:(s,text,id)=>{
      const effort=effortOptions(s,false)?.send ?? null;
      if (s.origin==="relay") relayClient.sendRecovered(s.machineId,s.sessionId,text,id,effort,replyLanguage());
      else localClient.sendRecovered(s.sessionId,text,id,effort,replyLanguage());
    },
    inspect:(s,id)=>{
      if (sessions().some(row=>row.sessionId===id && row.machineId===s.machineId && row.origin===s.origin)) selectSession(id);
    },
  });
  const rewind = rewindState({
    active:()=>draftMode() || activeWorkspacePage() || settingsOpen() || pluginsOpen()?null:activeSession(),
    context:origin=>JSON.stringify([namespace(origin),shared.selected(),origin==="relay"?relayClient.relayUserId:null]),
    allowed:(s,retry)=>!writeBlock(s,retry),
    id:()=>localClient.recoveryId(),
    request:(origin,args)=>(origin==="relay"?relayClient:localClient).rewindSession(JSON.stringify(args)),
    branch:(origin,args)=>(origin==="relay"?relayClient:localClient).branchSession(JSON.stringify(args),false),
    add:continuation.add,
    target:(s,id)=>{
      const row=continuation.target(s,id);
      return row?.vendor===s.vendor?row:undefined;
    },
    stage:(s,input,text,current)=>attachFiles(s.origin!,s.machineId,s.cwd,input.attachments.map((a,i)=>({
      id:String(i),payload:a.base64,type:a.mediaType,name:a.name || "recovered-"+(i+1),
      bytes:Math.floor(a.base64.replace(/=+$/, "").length * 3 / 4),
    })),text,current),
    input:(s,text,id,item)=>{
      const effort=item.effort ?? effortOptions(s,false)?.send ?? null;
      const language=item.replyLanguage?.trim() || replyLanguage();
      if (s.origin==="relay") relayClient.sendRecovered(s.machineId,s.sessionId,text,id,effort,language);
      else localClient.sendRecovered(s.sessionId,text,id,effort,language);
    },
  });
  const composerBlock = computed(() => writeBlock(activeSession()) ??
    (question().blocking ? session.question.composerBlocked : null));
  const contextControls = contextControlState({
    current: () => draftMode() || activeWorkspacePage() || settingsOpen() || pluginsOpen() ? null : activeSession(),
    writable: () => !writeBlock(activeSession()),
    online: s => !!s.origin && !machineOffline(s.origin,s.machineId),
    busy: () => activeTranscriptDisplay().activity.kind === "running",
    flush: publishEvents,
    send: (s,action) => (s.origin === "relay" ? relayClient : localClient).contextControl(s.sessionId,action),
  });
  const queue = messageQueue({
    active: () => draftMode() ? null : activeSession(),
    roster: () => allRosters().filter(s=>s.origin && !machineOffline(s.origin,s.machineId)),
    key: transcriptKey,
    writable: s => !writeBlock(s),
    mine: s => s.origin === "relay" ? relayClient.relayUserId : "local-nsh",
    account: s => s.origin === "relay" ? JSON.stringify([relayUrl(),relayAccountId()]) : "local",
    disconnected: s => !!s.origin && !!machineOffline(s.origin,s.machineId),
    online: (origin,machine) => !machineOffline(origin,machine),
    busy: () => activeTranscriptDisplay().activity.kind === "running",
    flush: publishEvents,
    send: (s,action,id) => writeSession(s,(sid,remote) =>
      (remote ? relayClient : localClient).queueAction(sid,action,id)),
  });
  const taskOutput = taskOutputReader(activeSession,activeReferenceTab,machineOffline,localClient,relayClient);
  localClient.onEvent((raw) => handleIncomingEvent("local", raw));
  relayClient.onEvent((raw) => {
    if (remoteEnabled() && !disconnecting() && (relayState()==="connected" || relayState()==="connecting")) {
      handleIncomingEvent("relay", raw);
    }
  });

  const draftWriteBlock = computed(() => machineWriteBlock(spawnOrigin(), spawnMachineId()) ??
    (spawnOrigin()==="relay" && !draftOnline() ? "The selected machine is outside this workspace." : null));
  const draftBlock = computed(() => draftWriteBlock() ??
    (recovery.unsupported() ? "The saved provider is unavailable. Choose a provider to continue." : null));
  function providerMachine(origin:"local"|"relay",id:string) {
    const machine=origin==="local"?daemonInfo():remoteMachines().find(m=>m.machineId===id);
    return machine?{...machine,capabilities:(machine.capabilities??[]) as VendorName[]}:undefined;
  }
  // A provider refusal blocks sending, but never the controls for correcting it.
  function draftVendorProblem(vendor:VendorName,context:"draft"|"menu"="draft") {
    const availability=vendorSelectable(providerMachine(spawnOrigin(),draftMachine()),
      providerRows().get(catalogKey(spawnOrigin(),draftMachine())),vendor);
    if(availability.selectable) return null;
    const copy=spawnCatalog(settingsStore.settings().locale);
    if(availability.reason==="testing") return machineWriteBlock(spawnOrigin(),draftMachine()) ?? copy.draft.vendorTesting;
    const label=PROVIDERS[vendor].label;
    if(context==="menu" || availability.reason==="failed")return copy.draft.vendorUnavailable.replace("{{vendor}}",label)+
      ". "+(availability.detail??copy.draft.vendorUnusable);
    const name=machineDisplayName(draftMachine(),spawnOrigin());
    const executable=PROVIDERS[vendor].executable;
    const detail=availability.detail??copy.vendorCli.fallback.replace(/<\/?(exe|env)>/g,"")
      .replace("{{exe}}",executable?.command??vendor).replace("{{vendor}}",label)
      .replace("{{env}}",executable?.envVar??copy.vendorCli.pathVariable);
    return copy.vendorUnavailableNote.lead.replace(/{{(machine|vendor)}}/g,(_,key)=>key==="machine"?name:label)+" "+detail;
  }
  const draftProviderProblem=computed(()=>recovery.hasProvider()?draftVendorProblem(spawnVendor()):spawnCatalog(settingsStore.settings().locale).draft.reasonProvider);
  const assistance=promptAssistance({
    key:t=>JSON.stringify([t.origin,t.machineId,namespace(t.origin)]),
    online:t=>!machineOffline(t.origin,t.machineId),
    target:()=>{
      const draft=draftMode();
      const chat=activeSession();
      if (!draft && !chat?.origin) return null;
      const origin=draft?spawnOrigin():chat!.origin!;
      const machineId=draft?draftMachine():chat!.machineId;
      const vendor=draft?spawnVendor():chat!.vendor;
      const path=draft?spawnCwd():chat!.cwd;
      const identity=JSON.stringify([shared.selected(),draft,draft?draftProject()?.key:chat!.sessionId,
        vendor,path,draft?resolvedDraftModel():chat!.pendingModel ?? chat!.model,
        draft?draftPermissionMode():chat!.permissionMode,effortOptions(chat,draft)?.send,
        (draft?draftFiles():composerFiles()).map(f=>f.id)]);
      return {origin,machineId,identity,context:vendor+" chat in "+path,
        blocked:draft?!!draftBlock() || spawning() || !path:!!composerBlock() || sending(),
        busy:!draft && activeTranscriptDisplay().activity.kind==="running"};
    },
    text:()=>draftMode()?draftText():composerDraft(),
    replace:text=>(draftMode()?draftText:composerDraft).set(text),
    send:(t,action)=>(t.origin==="relay"?relayClient:localClient).promptAction(JSON.stringify({machineId:t.machineId,...action})),
  });

  function writeSession(
    sess: SessionSummary | null | undefined,
    dispatch: (id: string, remote: boolean) => void,
    route:"session"|"machine"="session",
  ) {
    const reason = writeBlock(sess,false,route);
    if (!sess || reason) {
      workspaceNotice.set(reason);
      return false;
    }
    try {
      dispatch(sess.sessionId, sess.origin === "relay");
      return true;
    } catch (err) {
      workspaceNotice.set(err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  // The native call only confirms dispatch. A later daemon refusal carries
  // the client message id as requestId. Only recover text this client sent.
  type Sent = { sessionId: string; machineId: string; origin: "local" | "relay"; text: string; recipients?:MentionRef[]; plugin?:boolean };
  type Refusal = Sent & { reason: string; requestId: string; queueKey?:string };
  const sentMessages = new Map<string, Sent>();
  const refusals = signal<Refusal[]>([]);
  const sendFailure = computed(() => {
    const sess = activeSession();
    return refusals().find(f => sess && f.sessionId === sess.sessionId &&
      f.origin === sess.origin && f.machineId === sess.machineId) ?? queue.recovery();
  });

  const chatEfforts = signal(new Map<string,string>());
  function pinEffort(chat:SessionSummary,effort:string) {
    chatEfforts.update(prev=>new Map(prev).set(transcriptKey(chat),effort));
  }
  function effortOptions(chat:SessionSummary|null,draft:boolean,displayedId?:string) {
    if (draft && !recovery.hasProvider()) return null;
    const vendor = draft?spawnVendor():chat?.vendor;
    if (vendor!=="claude" && vendor!=="codex" && vendor!=="gemini") return null;
    const models = draft?machineModels().filter(m=>m.vendor===vendor):
      chat?.origin?modelsFor(chat.origin,chat.machineId,vendor):[];
    // The dial uses the same folded rows as the menu, including when the
    // pill shows a pending switch or a model recorded in the transcript.
    const options=displayedId===undefined?undefined:modelOptionsFor(vendorCatalog(models,vendor),vendor);
    // Delivery still follows the running binding, as in effortForMessage.
    const id=draft?resolvedDraftModel() ?? "":chat?.model ?? "default";
    const base=id.replace(/\[1m\]$/i,"");
    const model=options?modelOptionFor(options,displayedId):models.find(m=>m.id===id || m.id===base);
    const levels = effortLevelsFor(vendor,model,cliEffortLevels(options ?? models)).filter(isEffortWord);
    const choice = (draft ? recovery.effort() : chat ? chatEfforts().get(transcriptKey(chat)):undefined)
      ?? settingsStore.settings().effortByVendor[vendor];
    const defaultLevel = modelDefaultEffort(model);
    const current = !choice || choice==="default"?defaultLevel ?? "default":choice;
    return {vendor,levels,choice,current,defaultLevel,offered:effortOffered(choice ?? "default",model),
      send:effortToSend(choice,vendor,model)} as const;
  }
  function chooseEffort(level:string,draft:boolean) {
    const chat = activeSession();
    const options = effortOptions(chat,draft,draft?resolvedDraftModel() ?? "":selectedModel());
    if (!options || (draft?spawning() || draftBlock():!chat || writeBlock(chat)) ||
        (level!=="default" && !options.levels.includes(level))) return;
    if (draft) recovery.effort.set(level);
    else if (chat) rememberEffort(chat,options.vendor,level);
  }
  function rememberEffort(chat:SessionSummary,vendor:VendorName,level:string) {
    const prefs = {...settingsStore.settings().effortByVendor};
    if (level==="default") delete prefs[vendor];
    else prefs[vendor] = level;
    pinEffort(chat,level);
    settingsStore.update({effortByVendor:prefs});
  }

  function dispatchInput(sess: SessionSummary, text: string, recipients:MentionRef[] = [], allowSteer=true) {
    const { sessionId, machineId, origin } = sess;
    if (!origin) throw new Error(session.sessionPanel.composerNotLoaded);
    if (recipients.length && recipients.some(r=>r.relayUrl!==people().relayUrl)) {
      throw new Error("The relay changed. Select the recipients again.");
    }
    const steer = allowSteer && !recipients.length && queue.canSteer(sess);
    const payload = JSON.stringify(recipients);
    const preference = effortOptions(sess,false);
    const effort = preference?.send ?? null;
    const id = origin === "relay"
      ? relayClient.sendInput(sessionId, text, steer, payload,effort,replyLanguage())
      : localClient.sendInput(sessionId, text, null, steer, payload,effort,replyLanguage());
    if (preference?.choice && !chatEfforts().has(transcriptKey(sess))) pinEffort(sess,preference.choice);
    sentMessages.set(`${origin}:${id}`, { sessionId, machineId, origin, text,recipients });
    if (sentMessages.size > 64) sentMessages.delete(sentMessages.keys().next().value!);
  }

  function handleDelivery(origin: Sent["origin"], msg: Record<string, unknown>) {
    const accepted = msg.type === "session.inputAccepted";
    const id = accepted ? msg.clientMsgId : msg.requestId;
    if (typeof id !== "string") return;
    const key = `${origin}:${id}`;
    const sent = sentMessages.get(key);
    if (!sent || sent.origin !== origin || sent.sessionId !== msg.sessionId ||
      (origin === "relay" && msg.sourceMachineId !== sent.machineId)) return;
    sentMessages.delete(key);
    if (accepted) return;
    queue.delivered(transcriptKey(sent),sent.text);
    const message = String((msg as unknown as RawSessionEvent).event.data?.message ?? "").trim();
    const reason = /^unknown session \S+$/.test(message) ? spawn.sendFailure.unknownSession : message;
    refusals.update(prev => [...prev, { ...sent, reason, requestId: id }]);
    return true;
  }

  function dismissFailure(failure = sendFailure()) {
    if (failure?.queueKey) return queue.clearRecovery(failure.queueKey);
    refusals.update(prev => prev.filter(f => f !== failure));
  }

  function resendFailed() {
    publishEvents();
    if (question().blocking) return;
    const failure = sendFailure();
    if (failure && "plugin" in failure && failure.plugin) return;
    const sess = activeSession();
    if (failure?.text && sess && writeSession(sess, () => dispatchInput(sess, failure.text,
        "recipients" in failure ? failure.recipients : undefined))) dismissFailure(failure);
  }

  async function sendMessage(explicitText?: string) {
    publishEvents();
    const base = (explicitText ?? composerDraft()).trim();
    const files = composerFiles();
    const sess = activeSession();
    if (!sess?.origin || (!base && !files.length) || attachmentReads() || sending() || composerBlock()) return false;
    const target = chatKey();
    const original = composerDraft();
    sending.set(true);
    composerAttachError.set(null);
    try {
      const text = files.length
        ? await attachFiles(sess.origin, sess.machineId, sess.cwd, files, base, () =>
          chatKey() === target && activeSession()?.cwd === sess.cwd && !composerBlock() && composerFiles() === files)
        : base;
      publishEvents();
      const current = activeSession();
      if (!current || composerBlock() || chatKey() !== target || current.cwd !== sess.cwd || files !== composerFiles() || original !== composerDraft()) {
        throw new Error("The chat or message changed. Review your draft and try again.");
      }
      const mentions=resolveDraftMentions(text,picked());
      const sent = writeSession(current, () => {
        if (!files.length && !mentions.length && coins.intercept(text,{
          steer:queue.canSteer(current),effort:effortOptions(current,false)?.send,replyLanguage:replyLanguage()
        })) return;
        dispatchInput(current,text,mentions);
      });
      if (sent) {
        picked.update(()=>[],target);
        composerDraft.update(() => "",target);
        composerFiles.update(() => [],target);
        composerAttachError.update(() => null,target);
      }
      return sent;
    } catch (err) {
      composerAttachError.update(() => err instanceof Error ? err.message : String(err),target);
      return false;
    } finally {
      sending.update(() => false,target);
    }
  }

  const canInterrupt = () => !draftMode() && activeSession()?.state==="alive" && !decisionBlock() && !writeBlock(activeSession());
  const stallSnooze=draftField<{progressAt:string;at:number}|null>(chatKey,null);
  function recoverStall(key:string,progressAt:string,prompt:string) {
    publishEvents();
    const s=activeSession();
    const activity=activeTranscriptDisplay().activity;
    if (!s || !canInterrupt() || transcriptKey(s)!==key ||
        activity.kind!=="running" || activity.progressAt!==progressAt) return false;
    if (s.mode==="pty") return interruptActiveSession();
    return queue.continueTurn(s,prompt,activeTranscript().lastSeq,()=>writeSession(s,()=>dispatchInput(s,prompt,[],false)));
  }

  function interruptActiveSession() {
    return writeSession(activeSession(), (id, remote) =>
      remote ? relayClient.interruptSession(id) : localClient.interruptSession(id, null));
  }

  type Worker = import("../../packages/client/src/components/transcript/waiting-agents").BackgroundAgent;
  function canControlLoop(row:LoopRow) {
    return !draftMode() && !writeBlock(activeSession()) && activeTranscript().loop === row &&
      isControllable(row) && !isTerminal(row);
  }
  function changeLoop(status:"paused"|"active"|"cleared", row?:LoopRow) {
    publishEvents();
    // A later loop may have replaced the one whose Summary button was pressed.
    if (draftMode() || (row && !canControlLoop(row))) return false;
    return writeSession(activeSession(),(id,remote)=>(remote?relayClient:localClient).setLoopStatus(id,status));
  }
  function scheduleLoop(prompt:string,seconds:number) {
    return !draftMode() && writeSession(activeSession(),(id,remote)=>
      (remote?relayClient:localClient).setLoop(id,prompt,seconds));
  }

  function canStopSubagent(agent:Worker) {
    const parent = activeSession();
    return !draftMode() && parent?.status === "running" && parent.state === "alive" &&
      !writeBlock(parent) && agent.canStop === true && !!agent.subagentId &&
      activeTranscript().agents?.running.includes(agent) === true;
  }
  function stopSubagent(agent:Worker) {
    // Confirm the clicked report still belongs to the visible chat before
    // draining queued events: even a sibling tick rebuilds the derived rows.
    const owner = activeSession();
    if (!owner || !canStopSubagent(agent)) return;
    publishEvents();
    const current = activeSession();
    const latest = activeTranscript().agents?.running.find(a =>
      a.subagentId === agent.subagentId && a.toolCallId === agent.toolCallId);
    if (!current || transcriptKey(current) !== transcriptKey(owner) || !latest || !canStopSubagent(latest)) return;
    writeSession(current,(id,remote) => (remote ? relayClient : localClient).stopSubagent(id,latest.subagentId));
  }

  const selectedModel = computed(()=>{
    const chat=activeSession();
    const recorded=()=>activeTranscriptDisplay().recorded.model;
    if (chat?.state==="occupied") return recorded() || chat.model;
    return chat?.pendingModel || (!chat?.model || (chat.model==="default" && chat.state!=="dead")
      ? recorded() || chat?.model : chat.model);
  });
  const modelBinding = computed(() => {
    const s = activeSession();
    return !s || !s.vendor || draftMode() || activeWorkspacePage() || settingsOpen() || pluginsOpen() || writeBlock(s)
      ? null : JSON.stringify([transcriptKey(s),s.vendor,s.mode,s.model,s.pendingModel,selectedModel()]);
  });
  const modelRebind = signal<{binding:string;id:string;label:string}|null>(null);
  const modelBusy = () => {
    const s = activeSession();
    return !!s && s.state !== "dead" && (!s.modelSwitchDefers || !vendorCanSetModel(s.vendor as VendorName)) &&
      activeTranscriptDisplay().activity.kind === "running";
  };
  const modelPickerDisabled = computed(()=>!modelBinding() || activeSession()?.tracked !== true || modelBusy());
  const modelPickerReason = computed(()=>{
    const copy=sessionCatalog(settingsStore.settings().locale).transcript;
    return !modelBinding()?copy.modelUnavailableWhy:modelBusy()?copy.modelBusyWhy:undefined;
  });
  function openModelPicker() {
    publishEvents();
    if (modelPickerDisabled()) return false;
    modelPickerOpen.set(true);
    return true;
  }
  effect(()=>{
    const key = modelBinding();
    const state = activeSession()?.state;
    if (lastSwitch?.binding !== key || lastSwitch?.state !== state) lastSwitch = undefined;
    if (modelRebind() && modelRebind()?.binding !== key) modelRebind.set(null);
    if (modelPickerOpen() && modelPickerDisabled()) modelPickerOpen.set(false);
  });
  function chooseModel(modelId:string, confirmed?:NonNullable<ReturnType<typeof modelRebind>>) {
    publishEvents();
    modelPickerOpen.set(false);
    const s = activeSession();
    const binding = modelBinding();
    if (!binding || !s || !modelId || (confirmed && confirmed.binding !== binding)) return false;
    // Until the daemon answers, a second pick can withdraw the first one.
    const pending=lastSwitch?.binding===binding && Date.now()-lastSwitch.at<5000?lastSwitch.id:undefined;
    if (modelId === (pending ?? selectedModel())) return true;
    const restart = s.state !== "dead" && !vendorCanSetModel(s.vendor as VendorName);
    if (modelBusy()) {
      workspaceNotice.set(sessionCatalog(settingsStore.settings().locale).transcript.modelBusyWhy);
      return false;
    }
    if (restart && !confirmed) {
      const label = activeVendorModels().find(row=>row.id===modelId)?.label ?? modelId;
      modelRebind.set({binding,id:modelId,label});
      return true;
    }
    const sent = writeSession(s,(id,remote)=>{
      const client = remote ? relayClient : localClient;
      if (restart) client.rebindModel(id,modelId);
      else client.setModel(id,modelId);
    });
    if (sent) lastSwitch = {binding,id:modelId,at:Date.now(),state:s.state,sessionId:s.sessionId,machine:s.machineId,origin:s.origin};
    return sent;
  }
  function setSessionModel(modelId:string) {
    return chooseModel(modelId);
  }
  function confirmModelRebind() {
    const target = modelRebind();
    modelRebind.set(null);
    if (target) chooseModel(target.id,target);
  }

  function setSessionPermissionMode(mode: PermissionModeName) {
    writeSession(activeSession(), (id, remote) =>
      remote ? relayClient.setPermissionMode(id, mode) : localClient.setPermissionMode(id, mode, null));
  }

  const decisionBlock = computed(()=>{
    const s = activeSession();
    if (s?.state === "occupied") return session.sessionPanel.decisionOccupied;
    if (!s || s.status !== "running") return session.sessionPanel.decisionSessionEnded;
    const reason = writeBlock(s,false,"machine");
    return reason === session.sessionPanel.composerObserver ? session.sessionPanel.decisionObserver : reason;
  });
  function promptIdentity(p: ReturnType<typeof permission> | ReturnType<typeof question>) {
    const s = activeSession();
    if (!s || !p.requestId || !p.pending || p.resolution || p.withdrawal) return null;
    return JSON.stringify([transcriptKey(s),p.pending.event.kind,p.requestId,p.pending.seq]);
  }
  const questionIdentity = computed(()=>promptIdentity(question()));
  const permissionTarget = computed(()=>draftMode() || decisionBlock() ? null : promptIdentity(permission()));
  const questionTarget = computed(()=>draftMode() || decisionBlock() ? null : questionIdentity());
  const sentPrompts = signal(new Set<string>());
  function decidePermission(target:string|null,decision:"allow"|"deny") {
    publishEvents();
    if (!target || target !== permissionTarget() || sentPrompts().has(target)) return;
    const {requestId} = permission();
    const owner = activeSession();
    if (!owner || !writeSession(owner, (id, remote) => remote
      ? relayClient.decidePermission(owner.machineId,id,requestId,decision,"once")
      : localClient.decidePermission(id,requestId,decision,"once",null),"machine")) return;
    waitForReply(target);
  }

  function answerQuestion(target:string|null, reply:{
    outcome:"answered"|"skipped";
    answers:{questionId:string;optionIds:string[];other?:string}[];
    notes?:string;
  }) {
    publishEvents();
    const owner = activeSession();
    if (!owner || !target || target !== questionTarget() || sentPrompts().has(target)) return;
    const {requestId} = question();
    const payload = JSON.stringify(reply);
    if (!writeSession(owner, (id, remote) => remote
      ? relayClient.answerQuestion(owner.machineId,id,requestId,payload)
      : localClient.answerQuestion(id,requestId,payload),"machine")) return;
    waitForReply(target);
  }

  function waitForReply(target:string) {
    sentPrompts.update(previous=>new Set(previous).add(target));
    // A lost command must not leave a still-open request stuck on Sending.
    // Re-enable manual action only; never resend on a timer.
    setTimeout(()=>sentPrompts.update(previous=>{
      const next = new Set(previous);
      next.delete(target);
      return next;
    }),10000);
  }

  // -------------------------------------------------------------------------
  // Reference Column operations (I2, I3, Phase 2 & 3)
  // -------------------------------------------------------------------------

  function openPreviewPlaceholder() {
    referenceState.update((st) => openReferenceTab(st, createPlaceholderTab()));
  }

  function selectReferenceTab(tabId: string) {
    referenceState.update((st) => ({ ...st, activeTabId: tabId }));
  }

  function closeTab(tabId: string) {
    const target = referenceState().tabs.find((t) => t.id === tabId);
    if (target?.kind === "terminal" && !target.closed) {
      try {
        if (target.origin === "relay" && relayState() === "connected") {
          relayClient.closeShell(target.terminalId);
        } else if (target.origin === "local" && connectionState() === "connected") {
          localClient.closeShell(target.terminalId);
        }
      } catch {
        // ignore
      }
    }
    referenceState.update((st) => closeReferenceTab(st, tabId));
  }

  /** Phase 3: Open a Markdown link or file target directly in `<Editor>` at line. */
  function openLinkInReference(rawUrl: string) {
    if (/^https?:/i.test(rawUrl.trim())) {
      void openUrl(rawUrl.trim());
      return;
    }
    const target = markdownTarget(rawUrl, activeCwd());
    if (!target) return;
    void openFileInReference(target.path, target.line);
  }

  let nextFileRead=0;
  const ownsFileMachine=(origin:"local"|"relay",machine:string)=>!machineOffline(origin,machine) &&
    (origin==="local"?daemonInfo()?.machineId===machine:!!relayClient.relayUserId &&
      remoteMachines().some(m=>m.machineId===machine && m.ownerUserId===relayClient.relayUserId));
  async function registerFileFolder(origin:"local"|"relay",machine:string,path:string,current:()=>boolean) {
    const allowed=()=>current() && ownsFileMachine(origin,machine);
    if(!allowed()) throw Error("Only the machine owner can register a folder.");
    if(origin==="local") await changeProject({path},allowed);
    else await shared.register(machine,path);
  }
  const fileScope=(origin:"local"|"relay")=>origin==="local" ?
    JSON.stringify(["local",settingsStore.settings().daemonAddress ?? ""]) :
    JSON.stringify([namespace(origin),shared.selected()]);
  const sameFileMachine=(tab:FileReferenceTab)=>tab.scope===fileScope(tab.origin) &&
    !machineOffline(tab.origin,tab.machineId);
  function filesEditor(host:string) {
    const settings=settingsStore.settings();
    if (!settings.installedPlugins?.includes(REMOTE_FILES_ID) || settings.disabledAppPlugins?.includes(REMOTE_FILES_ID)) return;
    const rows=machinePlugins()[host];
    if (!Array.isArray(rows) || !hasRemoteFilesEditor(rows)) return;
    return rows.find(p=>p.manifest.id===REMOTE_FILES_ID)?.manifest.contributions?.find(c=>
      c.id===REMOTE_FILES_EDITOR && c.kind==="editor");
  }
  type FilesTab=Extract<ReferenceTab,{kind:"files"}>;
  const filesPinKey=(host:string)=>pluginPinKey(host,REMOTE_FILES_ID+":"+REMOTE_FILES_EDITOR);
  function projectFilesEditor(host:string) {
    const editor=filesEditor(host);
    return editor && (!editor.scope || editor.scope.min==="project") ? editor : undefined;
  }
  function filesPinned(host:string) {
    return (host!=="local" || !!daemonInfo()?.machineId) &&
      settingsStore.settings().pinnedPlugins[filesPinKey(host)]===true;
  }
  function setFilesPinned(host:string,pin:boolean) {
    if (host==="local" && !daemonInfo()?.machineId) return;
    if (pin && !projectFilesEditor(host)) return;
    const pinnedPlugins={...settingsStore.settings().pinnedPlugins};
    if (pin) pinnedPlugins[filesPinKey(host)]=true;
    else delete pinnedPlugins[filesPinKey(host)];
    settingsStore.update({pinnedPlugins});
  }
  // Project tabs keep their own checkout when another chat takes focus. Validate
  // against the full registry, not the sidebar's current machine filter.
  const fileProjects=computed(()=>shared.selected()?projects():[...localProjects(),...relayProjects()]);
  const fileGroups=computed(()=>projectEntries(fileProjects()));
  function projectFiles(host:string,key:string,directory?:string):FilesTab[] {
    const local=daemonInfo()?.machineId || "local";
    const origin=host===local?"local":"relay";
    const editor=projectFilesEditor(host);
    if (!editor ||
        machineOffline(origin,host) || (shared.selected() && origin==="local")) return [];
    const group=fileGroups().find(g=>g.key===key);
    if (!group) return [];
    const style=origin==="local"?daemonInfo()?.pathStyle:remoteMachines().find(m=>m.machineId===host)?.pathStyle;
    const scope=fileScope(origin);
    const machineId=origin==="local"?"local":host;
    const seen=new Set<string>();
    return group.folders.flatMap((folder):FilesTab[]=>{
      const checkout=folder.path || folder.repoRoot;
      if (!checkout?.trim() || (folder.origin??"local")!==origin ||
          (origin==="relay" && folder.machineId!==host)) return [];
      const root=directory ?? checkout;
      const windows=usesWindowsPaths(style==="windows" || style==="posix"?style:undefined,root);
      if (!root.trim() || (directory!==undefined &&
          !isUnderRoot(windows?checkout.toLowerCase():checkout,windows?root.toLowerCase():root))) return [];
      const id="project-files:"+JSON.stringify([scope,origin,machineId,origin==="local"?localHostGeneration():null,key,root,windows]);
      if (seen.has(id)) return [];
      seen.add(id);
      return [{kind:"files",id,title:editor.title || session.sessionHeader.files,
        scope,projectKey:key,machineId,origin,root,windows}];
    });
  }
  const chatFilesScope=(origin:"local"|"relay")=>JSON.stringify([
    fileScope(origin),shared.selected(),origin==="local"?localHostGeneration():null,
  ]);
  const workspaceFiles=computed(()=>{
    const s=activeSession();
    if (s?.state==="dead" && s.parentSessionId!==undefined) return;
    if (!s?.origin || draftMode() || !s.cwd?.trim() || machineOffline(s.origin,s.machineId)) return;
    const {origin,machineId,sessionId,cwd:root}=s;
    const localId=daemonInfo()?.machineId || "local";
    const host=origin==="local"?localId:machineId;
    if (origin==="relay" && (host==="local" || host===localId)) return;
    if (!filesEditor(host)) return;
    const style=origin==="local"?daemonInfo()?.pathStyle:remoteMachines().find(m=>m.machineId===machineId)?.pathStyle;
    const windows=usesWindowsPaths(style==="windows" || style==="posix"?style:undefined,root);
    // The roster key changes from "local" to the daemon id on discovery.
    // The session's own machine id and transport scope remain stable.
    const scope=chatFilesScope(origin);
    const id="files:"+JSON.stringify([scope,origin,machineId,sessionId,root,windows]);
    return {kind:"files" as const,id,title:session.sessionHeader.files,scope,sessionId,machineId,origin,root,windows};
  });
  function openWorkspaceFiles() {
    const target=workspaceFiles();
    if (target) referenceState.update(st=>openReferenceTab(st,target));
  }
  function filesAvailable(tab:FilesTab) {
    const host=tab.origin==="local"?daemonInfo()?.machineId || "local":tab.machineId;
    return tab.projectKey===undefined?workspaceFiles()?.id===tab.id:
      projectFiles(host,tab.projectKey,tab.root).some(t=>t.id===tab.id);
  }
  function canReopenFiles(tab:FilesTab) {
    return !!tab.sessionId && !!tab.root.trim() && tab.scope===chatFilesScope(tab.origin) &&
      !machineOffline(tab.origin,tab.machineId) &&
      (tab.origin==="local" || (tab.machineId!=="local" && tab.machineId!==daemonInfo()?.machineId));
  }
  function reopenProjectFiles(tab:FilesTab) {
    if (!canReopenFiles(tab) || tab.id!==activeReferenceTab()?.id || filesAvailable(tab)) return false;
    const host=tab.origin==="local"?daemonInfo()?.machineId || "local":tab.machineId;
    const checkout=fileGroups().flatMap(group=>projectFiles(host,group.key))
      .filter(t=>t.origin===tab.origin && isUnderRoot(t.windows?t.root.toLowerCase():t.root,
        t.windows?tab.root.toLowerCase():tab.root))
      .sort((a,b)=>b.root.length-a.root.length)[0];
    if (!checkout?.projectKey) return false;
    const target=projectFiles(host,checkout.projectKey,tab.root)[0];
    if (!target) return false;
    referenceState.update(st=>openReferenceTab(closeReferenceTab(st,tab.id),target));
    return true;
  }
  function openPluginStore(host:string) {
    batch(()=>{
      openWorkspacePage("plugins");
      pluginStoreMachine.set(host);
    });
  }
  function storeProject() {
    const chat=activeSession();
    const root=chat && registeredProject(chat,fileProjects().filter(p=>p.sharedRoot || (p.origin??"local")===chat.origin));
    return {root,key:draftMode()?draftProject()?.key:root && projectKey(root)};
  }
  type StudioTab=Extract<ReferenceTab,{kind:"studio"}>;
  const spendingAvailable=computed(()=>{
    const id="kax.gear-zero-assets";
    const host=daemonInfo()?.machineId;
    const row=host && machinePlugins()[host]?.find(p=>p.manifest.id===id);
    return !!row && row.enabled && !row.blocked?.length && !row.question &&
      !settingsStore.settings().disabledAppPlugins?.includes(id) && connectionState()==="connected";
  });
  const coins=messageCoinState({
    chat:()=>{
      const chat=activeSession();
      return !draftMode() && !activeWorkspacePage() && !providerFork.draft() && !shared.selected() &&
        chat?.origin==="local" && chat.machineId===daemonInfo()?.machineId && chat.cwd && chat.mode!=="pty" &&
        !chat.parentSessionId && spendingAvailable()?chat:null;
    },
    blocked:()=>!!composerBlock(),
    call:(s,action,params)=>localClient.messageCoins(s.machineId,s.sessionId,s.cwd,action,JSON.stringify(params)),
    ordinary:(s,text)=>!sending() && writeSession(s,()=>dispatchInput(s,text)),
  });
  pluginListeners.add(coins.receive);
  const blenderTarget=computed(()=>{
    const chat=activeSession(),id="kax.3d-previewer";
    if(!chat || draftMode() || activeWorkspacePage() || shared.selected() || chat.origin!=="local" ||
       !chat.cwd || chat.machineId!==daemonInfo()?.machineId || writeBlock(chat) || providerFork.draft()) return "";
    const available=machinePlugins()[chat.machineId];
    function version(pluginId:string){
      const plugin=available?.find(row=>row.manifest.id===pluginId);
      return plugin?.enabled && !plugin.question && !plugin.blocked?.length &&
        !settingsStore.settings().disabledAppPlugins?.includes(pluginId)?plugin.manifest.version:"";
    }
    const studio=version(id);
    return studio?JSON.stringify([localHostGeneration(),chat.machineId,chat.sessionId,chat.cwd,studio,version("kax.game-design")]):"";
  });
  function editorTargets(host:string,id:string,key=storeProject().key):StudioTab[] {
    const settings=settingsStore.settings();
    if (host==="local" && !daemonInfo()?.machineId) return [];
    const origin=host===daemonInfo()?.machineId?"local":"relay";
    const group=fileGroups().find(g=>g.key===key);
    if (!group || !host || machineOffline(origin,host) || (shared.selected() && origin==="local") ||
        !settings.installedPlugins?.includes(id) || settings.disabledAppPlugins?.includes(id)) return [];
    const row=machinePlugins()[host]?.find(p=>p.manifest.id===id);
    if (!row?.enabled || row.blocked?.length || row.question ||
        !row.manifest.contributions?.some(c=>c.kind==="editor" && c.id===id+".editor") ||
        !row.manifest.contributions.some(c=>c.kind==="service" && c.id===id+".service")) return [];
    const version=row.manifest.version;
    const binding=origin==="local"?localHostGeneration():namespace(origin);
    return group.folders.flatMap((f):StudioTab[]=>{
      const root=f.path || f.repoRoot;
      if (!root?.trim() || !f.projectId || (f.origin??"local")!==origin ||
          (origin==="relay" && f.machineId!==host)) return [];
      return [{kind:"studio",title:"UI Studio",origin,machineId:host,projectKey:group.key,root,version,
        id:"studio:"+JSON.stringify([fileScope(origin),binding,host,group.key,f.projectId,root,version])}];
    });
  }
  const studioTargets=(host:string)=>editorTargets(host,"kax.ui-studio");
  function assetTargets(key:string):AssetTab[]{
    const host=daemonInfo()?.machineId;
    if(!host || requiresRelayAuth() || shared.selected() || machineWriteBlock("local",host))return [];
    const id=assetsId;
    const editor=machinePlugins()[host]?.find(p=>p.manifest.id===id)?.manifest.contributions?.find(c=>c.id===id+".editor");
    if(!editor)return [];
    return editorTargets(host,id,key).filter(t=>t.machineId===host).map(t=>({...t,kind:"assets",
      origin:"local",id:"assets:"+t.id,title:editor.title || "Asset Library"}));
  }
  const assetsCurrent=(tab:AssetTab)=>assetTargets(tab.projectKey).some(t=>t.id===tab.id &&
    t.root===tab.root && t.machineId===tab.machineId && t.version===tab.version);
  const assets=assetLibrary(assetsCurrent,(tab,instance,method,raw)=>
    localClient.assetsAction(tab.machineId,tab.root,instance,method,raw),
    (tab,instance,method,raw)=>localClient.assetsReview(tab.machineId,tab.root,instance,method,raw));
  pluginListeners.add(assets.receive);
  function openAssets(tab:AssetTab){
    if(!assetsCurrent(tab))return;
    batch(()=>{
      activeWorkspacePage.set(null);
      referenceState.update(st=>openReferenceTab(st,tab));
    });
  }
  const syncTargets=computed<SyncTab[]>(()=>{
    const host=daemonInfo()?.machineId;
    if(!host || requiresRelayAuth() || shared.selected() || machineWriteBlock("local",host))return [];
    return editorTargets(host,syncId).map(t=>({...t,kind:"sync",origin:"local",id:"sync:"+t.id,title:"Gear Zero Sync"}));
  });
  function openSync(tab:SyncTab){
    if(!syncTargets().some(t=>t.id===tab.id && t.root===tab.root && t.machineId===tab.machineId))return;
    batch(()=>{
      workspaceDialog.set(null);
      activeWorkspacePage.set(null);
      referenceState.update(st=>openReferenceTab({...st,tabs:st.tabs.filter(row=>row.id!==tab.id)},{...tab}));
    });
  }
  const sync=syncHost({
    targets:syncTargets,open:openSync,
    context:()=>JSON.stringify([fileScope("local"),localHostGeneration(),syncTargets()[0]?.version,syncTargets()[0]?.projectKey]),
    send:(tab,instance,method,raw)=>localClient.syncAction(tab.machineId,tab.root,instance,method,raw),
  });
  pluginListeners.add(sync.receive);
  const studioCurrent=(tab:StudioTab)=>studioTargets(tab.machineId).some(t=>t.id===tab.id &&
    t.origin===tab.origin && t.root===tab.root && t.projectKey===tab.projectKey && t.version===tab.version);
  const studioName=(tab:StudioTab)=>machinePlugins()[tab.machineId]?.find(p=>p.manifest.id==="kax.ui-studio")?.manifest.name || "kax.ui-studio";
  function studioChats(tab:StudioTab) {
    if (!studioCurrent(tab) || machineWriteBlock(tab.origin,tab.machineId)) return [];
    return sessions().filter(chat=>chat.origin===tab.origin && chat.machineId===tab.machineId &&
      chat.mode!=="pty" && !chat.parentSessionId && !chat.automated && pathKey(chat.cwd)===pathKey(tab.root) &&
      !writeBlock(chat));
  }
  function sendStudioTask(tab:StudioTab,sessionId:string,text:string) {
    const chat=studioChats(tab).find(row=>row.sessionId===sessionId);
    if (!chat || !text.trim()) return false;
    try {
      const client=tab.origin==="relay"?relayClient:localClient;
      const id=client.studioTask(sessionId,text,studioName(tab),effortOptions(chat,false)?.send ?? null,replyLanguage());
      sentMessages.set(tab.origin+":"+id,{sessionId,machineId:tab.machineId,origin:tab.origin,text,plugin:true});
      if (sentMessages.size>64) sentMessages.delete(sentMessages.keys().next().value!);
      return true;
    } catch {return false;}
  }
  function openStudio(tab:StudioTab) {
    if (workspaceDialog()!=="plugins" || !studioCurrent(tab)) return;
    batch(()=>{
      workspaceDialog.set(null);
      activeWorkspacePage.set(null);
      referenceState.update(st=>openReferenceTab({...st,tabs:st.tabs.filter(row=>row.id!==tab.id)},{...tab}));
    });
  }
  function storeFileTargets(host:string):FilesTab[] {
    const {key,root}=storeProject();
    const choices=key?projectFiles(host,key):[];
    if (choices.length) return choices;
    const fallback=workspaceFiles();
    if (shared.selected() && (fallback?.origin!=="relay" || !root)) return [];
    const machine=fallback?.origin==="local"?daemonInfo()?.machineId || "local":fallback?.machineId;
    return fallback && host===machine?[fallback]:[];
  }
  // Tauri's band passes only a machine anchor to openPlugin. Unlike the
  // Store it can offer every registered project, never a chat-only fallback.
  const pinnedFiles=computed(()=>{
    const machine=sidebarMachine();
    if (!machine || !filesPinned(machine.machineId)) return;
    const {machineId:host,origin}=machine;
    if ((origin==="local")!==(host===(daemonInfo()?.machineId || "local"))) return;
    const editor=projectFilesEditor(host);
    if (!editor) return;
    const plugin=machinePlugins()[host]?.find(p=>p.manifest.id===REMOTE_FILES_ID);
    if (!plugin) return;
    return {host,origin,plugin,title:editor.title || session.sessionHeader.files,
      targets:fileGroups().flatMap(group=>projectFiles(host,group.key))};
  });
  function openProjectFiles(host:string,id:string,source:"store"|"pin") {
    if (workspaceDialog()!==(source==="store"?"plugins":null)) return;
    const pin=source==="pin"?pinnedFiles():undefined;
    const targets=source==="store"?storeFileTargets(host):pin?.host===host?pin.targets:[];
    const target=targets.find(t=>t.id===id);
    if (!target) return;
    batch(()=>{
      workspaceDialog.set(null);
      activeWorkspacePage.set(null);
      referenceState.update(st=>openReferenceTab(st,target));
    });
  }
  function setMarkdownMode(mode:"source"|"preview"|"sideBySide") {
    const tab=activeReferenceTab();
    if (!isMarkdown(tab)) return;
    if (mode==="sideBySide") {
      workspaceNotice.set("Side by side needs a column the buddy layout does not have. Use Open Preview to render it in place.");
      return;
    }
    updateReferenceTab(tab.id,current=>current===tab?{...tab,markdownMode:mode,
      targetLine:mode==="preview"?null:tab.targetLine}:current);
  }
  async function readDocumentImage(tab:FileReferenceTab,path:string) {
    if (!sameFileMachine(tab)) throw Error(session.images.unavailable);
    const client=tab.origin==="local"?localClient:relayClient;
    const result=JSON.parse(await client.readFile(tab.machineId,path,true));
    if (!sameFileMachine(tab) || !result.content || result.error) throw Error(session.images.unavailable);
    return result.content as string;
  }
  async function openFileInReference(
    path: string,
    targetLine?: number,
    explicitOrigin?: "local" | "relay",
    explicitMachineId?: string,
    onFailure?:(reason:string)=>void,
  ) {
    const origin = explicitOrigin ?? activeOrigin();
    const machineId = explicitMachineId ?? activeMachineId();
    const canRead =
      (origin === "relay" && relayState() === "connected") ||
      (origin === "local" && connectionState() === "connected");
    if (!path || !canRead) return;

    const scope=fileScope(origin);
    const id = fileTabId(JSON.stringify([scope,machineId,path]));
    const existing = referenceState().tabs.find((t) => t.id === id);
    if (existing && existing.kind === "file" && !existing.loading && !existing.error) {
      referenceState.update((st) =>
        openReferenceTab(st, { ...existing, targetLine: targetLine ?? existing.targetLine,
          markdownMode:targetLine?"source":existing.markdownMode }),
      );
      return;
    }

    const loadingTab: FileReferenceTab = {
      readId:++nextFileRead,
      scope,markdownMode:targetLine?"source":"preview",
      kind: "file",
      id,
      title: basenameOf(path),
      path,
      machineId,
      origin,
      language: LocalDaemon.detectLanguage(path),
      savedContent: "",
      content: "",
      bytes: 0,
      isBinary: false,
      targetLine: targetLine ?? null,
      loading: true,
      error: null,
    };
    referenceState.update((st) => openReferenceTab(st, loadingTab));
    fileStatusMessage.set(null);

    try {
      const raw =
        origin === "relay"
          ? await relayClient.readFile(machineId, path,false)
          : await localClient.readFile(machineId, path,false);
      const res = JSON.parse(raw) as {
        path: string;
        content: string;
        bytes: number;
        isBinary: boolean;
        language: string;
        error?: string | null;
      };
      updateReferenceTab(id, (tab) =>
        tab.kind==="file" && tab.readId===loadingTab.readId
          ? {
              ...tab,
              path: res.path || path,
              title: basenameOf(res.path || path),
              language: res.language || LocalDaemon.detectLanguage(path),
              savedContent: res.content ?? "",
              content: res.content ?? "",
              bytes: res.bytes ?? 0,
              isBinary: res.isBinary ?? false,
              loading: false,
              error: res.error ?? null,
            }
          : tab,
      );
    } catch (err) {
      updateReferenceTab(id, (tab) =>
        tab.kind==="file" && tab.readId===loadingTab.readId
          ? {
              ...tab,
              loading: false,
              error: err instanceof Error ? err.message : String(err),
            }
          : tab,
      );
    }
    const tab=referenceState().tabs.find(t=>t.id===id);
    if(tab?.kind==="file" && tab.readId===loadingTab.readId && tab.error) onFailure?.(tab.error);
  }

  function updateFileTabContent(tabId: string, nextValue: string) {
    updateReferenceTab(tabId, (tab) =>
      tab.kind === "file" ? { ...tab, content: nextValue } : tab,
    );
  }

  async function saveFileTab(tabId: string) {
    const tab = referenceState().tabs.find((t) => t.id === tabId);
    if (!tab || tab.kind !== "file" || tab.isBinary || tab.loading || tab.error || savingFileId()) return;
    if (!sameFileMachine(tab)) {
      fileStatusMessage.set("Reconnect to the original machine to save this file.");
      return;
    }

    batch(() => {
      savingFileId.set(tabId);
      fileStatusMessage.set("Saving...");
    });
    try {
      const raw =
        tab.origin === "relay"
          ? await relayClient.writeFile(tab.machineId, tab.path, tab.content)
          : await localClient.writeFile(tab.machineId, tab.path, tab.content);
      const res = JSON.parse(raw) as { error?: string | null; bytes?: number };
      if (res.error) {
        fileStatusMessage.set(`Save failed: ${res.error}`);
      } else {
        batch(() => {
          updateReferenceTab(tabId, (t) =>
            t.kind === "file" && t.readId===tab.readId
              ? {
                  ...t,
                  savedContent: tab.content,
                  bytes: typeof res.bytes === "number" ? res.bytes : tab.content.length,
                }
              : t,
          );
          fileStatusMessage.set("Saved");
        });
        if (tab.origin === "local" && activeCwd()) {
          refreshGitStatus(activeCwd());
        }
      }
    } catch (err) {
      fileStatusMessage.set(err instanceof Error ? err.message : String(err));
    } finally {
      savingFileId.set(null);
    }
  }

  async function saveActiveFile() {
    const tab = activeReferenceTab();
    if (!tab || tab.kind !== "file" || tab.isBinary) return;
    await saveFileTab(tab.id);
  }

  function openToolReview(callId: string, focus: number) {
    const edit = activeTranscriptDisplay().edits().byToolCall.get(callId)?.[focus];
    if (edit) openReview({kind:"tool",callId},edit.path);
  }

  const mcp = mcpState({
    active: () => draftMode() ? null : activeSession(),
    key: transcriptKey,
    status: () => activeTranscript().mcp,
    writable: s => !writeBlock(s),
    flush: publishEvents,
    send: (s,restart) => writeSession(s,(id,remote)=>(remote?relayClient:localClient).refreshMcp(id,restart)),
  });
  function openBackgroundShell(taskId:string) {
    const s = activeSession();
    const shell = activeTranscriptDisplay().board().shells.find(row=>row.taskId===taskId);
    if (!s?.origin || !shell) return;
    const tab:ReferenceTab = {
      kind:"task",id:JSON.stringify(["task",transcriptKey(s),taskId]),taskId,
      origin:s.origin,machineId:s.machineId,sessionId:s.sessionId,
      title:session.shells.paneTitle.replace("{{title}}",()=>shell.label),
    };
    referenceState.update(st=>openReferenceTab(st,tab));
  }

  function openMcp() {
    referenceState.update(st=>openReferenceTab(st,{kind:"mcp",id:"mcp",title:session.mcp.paneTitle}));
  }
  effect(()=>{
    if (activeReferenceTab()?.kind !== "mcp") mcp.cancel();
  });
  function openReview(scope: Extract<ReferenceTab, {kind:"review"}>["scope"], focus?: string) {
    const session = activeSession();
    if (!session) return;
    const key = transcriptKey(session);
    referenceState.update(st => openReferenceTab(st, {
      kind: "review", id: JSON.stringify(["review", key]), transcriptKey: key,
      scope, focus, title: "Changes",
    }));
  }

  function reviewIsCurrent(tab: Extract<ReferenceTab, {kind: "review"}>) {
    const session = activeSession();
    return !!session && transcriptKey(session) === tab.transcriptKey;
  }

  async function readReviewDiff(target:string) {
    const chat=activeSession(),owner=gitSummaryTarget();
    if (!owner || !chat?.origin) throw Error("No active checkout");
    const client=chat.origin==="relay"?relayClient:localClient;
    const result=VcsDiffResult.parse(JSON.parse(await client.vcsDiff(chat.sessionId,target)));
    if (owner!==gitSummaryTarget() || result.sessionId!==chat.sessionId || result.target!==target)
      throw Error("Checkout changed");
    if (result.error) throw Error(result.error);
    return result;
  }

  function reviewEdits(tab: Extract<ReferenceTab, {kind: "review"}>) {
    return reviewIsCurrent(tab) ? activeTranscriptDisplay().edits() : undefined;
  }

  let diffSequence=0;
  function openGitCommit(sha:string) {
    if (!gitSummaryTarget() || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha)) return;
    openDiffInReference(null,undefined,undefined,undefined,sha);
  }
  function openDiffInReference(
    relPath: string | null,
    explicitCwd?: string,
    explicitOrigin?: "local" | "relay",
    explicitSessionId?: string | null,
    commit?:string,
  ) {
    const cwd = explicitCwd || activeCwd();
    const origin = explicitOrigin ?? activeOrigin();
    const sessId = explicitSessionId !== undefined ? explicitSessionId : (activeSession()?.sessionId ?? null);
    if (!cwd && !(origin === "relay" && sessId)) return;

    const defaultLayout = settingsStore.settings().defaultDiffLayout;
    if (origin==="relay" || commit) {
      const owner=gitSummaryTarget();
      if (!owner || origin!==activeOrigin() || !sessId || sessId!==activeSession()?.sessionId) return;
      const id=JSON.stringify(["git",owner,commit,relPath]);
      const readId=++diffSequence;
      const loadingTab:DiffReferenceTab={kind:"diff",id,cwd:cwd||"",origin,sessionId:sessId,owner,readId,commit,
        path:relPath,title:commit?"Commit "+commit.slice(0,8):relPath?"Diff: "+basenameOf(relPath):"Remote Git Diff",
        language:relPath?LocalDaemon.detectLanguage(relPath):"plaintext",patch:"",layout:defaultLayout,loading:true,error:null};
      referenceState.update(st=>openReferenceTab(st,loadingTab));
      const finish=(patch:string,error:string|null,partial=false,binary=false)=>updateReferenceTab(id,tab=>
        tab.kind==="diff" && tab.readId===readId?{...tab,patch,partial,binary,loading:false,error}:tab);
      const client=origin==="relay"?relayClient:localClient;
      const targets=commit?["commit:"+commit]:relPath?["worktree:"+relPath]:gitStatus().files.map(f=>"worktree:"+f.path);
      void (async()=>{
        const patches:string[]=[];
        // Remote all-files diffs are assembled from individual requests. Stop
        // when the tab is replaced, or when the aggregate reaches its budget.
        let size=0,binary=false;
        for (const target of targets.slice(0,32)) {
          if (!referenceState().tabs.some(t=>t.kind==="diff" && t.readId===readId)) return;
          if(owner!==gitSummaryTarget()) throw Error("Checkout changed");
          const reply=VcsDiffResult.safeParse(JSON.parse(await client.vcsDiff(sessId,target)));
          if (!reply.success) throw Error("Invalid diff response");
          const result=reply.data;
          if(owner!==gitSummaryTarget() || result.sessionId!==sessId || result.target!==target) throw Error("Invalid diff response");
          if(result.error) throw Error(result.error);
          for (const file of result.files) {
            if(file.binary) binary=true;
            const remaining=2*1024*1024-size;
            if(file.patch.length>remaining) {
              patches.push(file.patch.slice(0,remaining));
              return finish(patches.join("\n"),null,true,binary);
            }
            size+=file.patch.length;
            patches.push(file.patch);
          }
          if(result.truncated) return finish(patches.join("\n"),null,true,binary);
        }
        finish(patches.join("\n"),null,targets.length>32,binary);
      })().catch(err=>finish("",err instanceof Error?err.message:String(err)));
      return;
    }
    const id=diffTabId(cwd || sessId || "local",relPath);
    if (!cwd) return;
    const raw = LocalGit.diff(cwd, relPath);
    let parsed: { patch?: string; language?: string; error?: string | null } = {};
    try {
      parsed = JSON.parse(raw) as typeof parsed;
    } catch {
      parsed = { error: "Failed to parse git diff output" };
    }
    const diffTab: DiffReferenceTab = {
      kind: "diff",
      id,
      title: relPath ? `Diff: ${basenameOf(relPath)}` : "Git Diff (All)",
      cwd,
      path: relPath,
      origin: "local",
      sessionId: null,
      language: parsed.language || (relPath ? LocalDaemon.detectLanguage(relPath) : "plaintext"),
      patch: parsed.patch ?? "",
      layout: defaultLayout,
      loading: false,
      error: parsed.error ?? null,
    };
    referenceState.update((st) => openReferenceTab(st, diffTab));
  }

  function toggleDiffLayout(tabId: string) {
    updateReferenceTab(tabId, (tab) =>
      tab.kind === "diff"
        ? { ...tab, layout: tab.layout === "split" ? "unified" : "split" }
        : tab,
    );
  }

  function refreshDiffTab(tabId: string) {
    const tab = referenceState().tabs.find((t) => t.id === tabId);
    if (!tab || tab.kind !== "diff") return;
    if (tab.owner && tab.owner!==gitSummaryTarget()) return;
    openDiffInReference(tab.path, tab.cwd, tab.origin ?? "local", tab.sessionId ?? null,tab.commit);
  }

  const inspectedChild=computed(()=>{
    const tab=activeReferenceTab();
    const parent=activeSession();
    if (tab?.kind!=="subagent" || !parent || draftMode()) return;
    const child=activeSessionSubagents().find(s=>s.sessionId===tab.sessionId);
    if (!child || tab.owner!==transcriptKey(parent)) return;
    const runs=delegationTargets();
    const linked=child.parentToolCallId && runs.get(child.parentToolCallId);
    const run=linked && linked.sessionId===child.sessionId?linked:
      Array.from(runs.values()).find(row=>row.sessionId===child.sessionId);
    const observer=keyboard.observer();
    const controls=subagentControls(run,!viewerId() || observer || parent.state!=="alive" || !!writeBlock(parent));
    const blocked=askParentBlock(parent.state,observer);
    const t=session.subagents;
    const reason=blocked?t[blocked.slice("session.subagents.".length) as keyof typeof t]:
      writeBlock(parent) ?? (!viewerId()?session.sessionPanel.composerNotLoaded:null);
    return {parent,child,run,controls,reason,key:JSON.stringify([tab.owner,child.sessionId,run?.toolCallId,run?.subagentId])};
  });
  function childAction(key:string,action:"input"|"stop"|"background"|"ask"|"parent"|"refresh",text="") {
    publishEvents();
    const current=inspectedChild();
    if (!current || current.key!==key) return false;
    const {parent,child,run,controls,reason}=current;
    if (action==="refresh") {
      openSubagentInReference(child.sessionId,run?.name,child.vendor);
      return true;
    }
    if (action==="ask" || action==="parent") {
      if (action==="ask") {
        if (reason) return false;
        const draft=askParentDraft((id,values)=>{
          const template=id==="session.subagents.askParentDraft"?session.subagents.askParentDraft:session.subagents.askParentDraftNoTool;
          return template.replace(/{{(name|id|tool)}}/g,(_,k:keyof typeof values)=>values[k]??"");
        },{vendor:child.vendor,sessionId:child.sessionId,title:child.name,run});
        composerDraft.set(draft+composerDraft());
      }
      closeTab(subagentTabId(child.sessionId));
      focusChat.update(n=>n+1);
      return true;
    }
    if (!run || !controls[action] || (action==="input" && !text.trim())) return false;
    const target=action==="background"?run.toolCallId:run.subagentId;
    if (!target) return false;
    return writeSession(parent,(id,remote)=>{
      const client=remote?relayClient:localClient;
      if (action==="stop") client.stopSubagent(id,target);
      else client.subagentAction(id,action,target,action==="input"?text.trim():"");
    });
  }

  /** Phase 3: Inspect a child subagent session beside the parent chat. */
  function openSubagentInReference(sessionId: string, title?: string, vendor?: string) {
    publishEvents();
    const child = activeSessionSubagents().find((s) => s.sessionId === sessionId);
    const parent=activeSession();
    if (!parent || !child) return;
    const tab: SubagentReferenceTab = {
      kind: "subagent",
      owner:transcriptKey(parent),
      id: subagentTabId(sessionId),
      title: title || child?.title || child?.name || `Subagent ${sessionId.slice(0, 8)}`,
      sessionId,
      vendor: vendor || child?.vendor || activeSession()?.vendor || "claude",
      status: child?.state || child?.status,
    };
    referenceState.update((st) => openReferenceTab(st, tab));

    const existing = transcripts()[sessionId];
    const fromSeq = existing ? existing.lastSeq : 0;
    const origin = child?.origin ?? activeOrigin();
    try {
      if (origin === "relay" && relayState() === "connected") {
        relayClient.attachSession(sessionId, fromSeq);
      } else if (origin === "local" && connectionState() === "connected") {
        localClient.attachSession(sessionId, fromSeq);
      }
    } catch {
      // ignore
    }
  }

  async function openTerminalInReference(explicitCwd?: string) {
    const origin = activeOrigin();
    const canOpen =
      (origin === "relay" && relayState() === "connected") ||
      (origin === "local" && connectionState() === "connected");
    if (!canOpen) return;

    const cwd = explicitCwd || activeCwd() || null;
    try {
      const raw =
        origin === "relay"
          ? await relayClient.openShell(cwd, 100, 28, activeSession()?.projectId ?? null)
          : await localClient.openShell(cwd, 100, 28, activeSession()?.projectId ?? null);
      const info = JSON.parse(raw) as ShellInfo;
      const tab: TerminalReferenceTab = {
        kind: "terminal",
        id: terminalTabId(info.terminalId),
        title: `Shell · ${basenameOf(info.shell || "terminal")}`,
        terminalId: info.terminalId,
        origin,
        cwd: info.cwd,
        shell: info.shell,
        closed: false,
        exitCode: null,
      };
      referenceState.update((st) => openReferenceTab(st, tab));
    } catch (err) {
      workspaceNotice.set(
        `Could not open terminal: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  function sendTerminalInput(origin: "local" | "relay", terminalId: string, data: string) {
    try {
      if (origin === "relay" && relayState() === "connected") {
        relayClient.sendShellInput(terminalId, data);
      } else if (origin === "local" && connectionState() === "connected") {
        localClient.sendShellInput(terminalId, data);
      }
    } catch {
      // ignore
    }
  }

  function resizeTerminal(
    origin: "local" | "relay",
    terminalId: string,
    cols: number,
    rows: number,
  ) {
    try {
      if (origin === "relay" && relayState() === "connected") {
        relayClient.resizeShell(terminalId, cols, rows);
      } else if (origin === "local" && connectionState() === "connected") {
        localClient.resizeShell(terminalId, cols, rows);
      }
    } catch {
      // ignore
    }
  }

  // -------------------------------------------------------------------------
  // Sidebar Files & Git Status
  // -------------------------------------------------------------------------

  // Checkout paths are only meaningful on the connection that reported them.
  // Invalidate both pending and displayed data even on an account change that
  // leaves the same machine id, chat id and path selected.
  // Keep the requested path independent of the reply and reset state. A
  // roster reorder must not redirect a user browsing another checkout.
  const requestedDir=signal("");
  const checkoutTarget=computed(()=>{
    const origin=activeOrigin();
    const sess=activeSession();
    const requested=requestedDir() || checkoutPath();
    let fallback:ProjectInfo|undefined;
    if (!sess?.cwd && requested) {
      const dir=pathKey(requested);
      let longest=-1;
      for (const p of checkoutFolders()) {
        const root=pathKey(p.path || p.repoRoot || "");
        if (root.length>longest && (dir===root || dir.startsWith(root+"/"))) {
          longest=root.length;
          fallback=p;
        }
      }
    }
    return JSON.stringify([fileScope(origin),origin,activeMachineId(),chatKey(),sess?.cwd,
      fallback?.projectId ?? fallback?.id,fallback?.checkoutId,fallback?.path || fallback?.repoRoot]);
  });
  const checkoutOwner=computed(()=>{
    const origin=activeOrigin();
    return JSON.stringify([checkoutTarget(),
      origin==="local"?connectionState():relayState(),origin==="local"?daemonInfo()?.pid:undefined]);
  });
  const gitSummaryTarget=computed(()=>{
    const chat=activeSession();
    if (!chat?.origin || draftMode() || !listed().includes(chat) || machineOffline(chat.origin,chat.machineId)) return null;
    return checkoutOwner();
  });
  function readGit<T>(signal:AbortSignal,schema:{safeParse:(event:unknown)=>{success:true;data:T}|{success:false}},
    send:(client:KaxClient|RelayFleetClient,sessionId:string,machineId:string)=>string):Promise<T> {
    const chat=activeSession(),owner=gitSummaryTarget();
    return new Promise((resolve,reject)=>{
      if (!chat?.origin || !owner || signal.aborted) return reject(Error("No active checkout"));
      const origin=chat.origin;
      const machine=origin==="local"?daemonInfo()?.machineId || chat.machineId:chat.machineId;
      const id=send(origin==="local"?localClient:relayClient,chat.sessionId,machine);
      const finish=()=>{
        clearTimeout(timer);
        gitListeners.delete(receive);
        signal.removeEventListener("abort",cancel);
      };
      const cancel=()=>{finish();reject(Error("Git summary cancelled"));};
      const receive:MachineListener=(via,event)=>{
        if (via!==origin || event.requestId!==id || event.sessionId!==chat.sessionId ||
            (via==="relay" && event.sourceMachineId!==chat.machineId)) return;
        finish();
        if (owner!==gitSummaryTarget()) return reject(Error("Checkout changed"));
        if (event.type==="session.history.result" && event.machineId!==machine) return reject(Error("History machine changed"));
        const result=schema.safeParse(event);
        if (result.success) resolve(result.data);
        else reject(Error("Invalid Git summary"));
      };
      const timer=setTimeout(()=>{finish();reject(Error("Git summary timed out"));},15000);
      gitListeners.add(receive);
      signal.addEventListener("abort",cancel);
    });
  }
  function readGitSummary(signal:AbortSignal):Promise<VcsSummaryResultMsg> {
    return readGit(signal,VcsSummaryResult,(client,id)=>client.vcsSummary(id));
  }
  const readGitRemote=(signal:AbortSignal)=>readGit(signal,VcsRemoteResult,(client,id)=>client.vcsRemote(id));
  const readSectionDiff=(signal:AbortSignal,target:string,limit:number)=>readGit(signal,VcsDiffResult,
    (client,id)=>client.sectionDiff(id,target,limit));
  const readGitHistory=(signal:AbortSignal,before?:string,budget?:number)=>readGit(signal,SessionHistoryResult,
    (client,id,machine)=>client.gitHistory(machine,id,before,budget));
  let dirTicket=0,gitTicket=0;
  let lastOwner=untracked(checkoutOwner);
  let lastTarget=untracked(checkoutTarget);
  function resetCheckout(){
    const next=checkoutOwner();
    if(lastOwner===next) return;
    lastOwner=next;
    lastTarget=checkoutTarget();
    dirTicket++;
    gitTicket++;
    batch(()=>{
      currentDir.set("");
      currentDirOrigin.set(activeOrigin());
      currentDirMachineId.set(activeMachineId());
      parentDir.set(null);
      dirEntries.set([]);
      dirError.set(null);
      dirLoading.set(false);
      gitStatus.set({isRepo:false,branch:"",files:[],error:null});
    });
  }
  effect(()=>{
    const owner=checkoutOwner();
    if(lastOwner===owner) return;
    return untracked(()=>{
      const reconnect=lastTarget===checkoutTarget();
      resetCheckout();
      const session=activeSession();
      if(!reconnect || !session?.cwd || !session.origin || draftMode() || machineOffline(session.origin,session.machineId)) return;
      const dir=session.cwd;
      const ticket=dirTicket;
      const timer=setTimeout(()=>{
        if(owner!==checkoutOwner() || ticket!==dirTicket || draftMode()) return;
        void loadDirectory(dir,session.origin,session.machineId);
        refreshGitStatus(dir);
      },0);
      return ()=>clearTimeout(timer);
    });
  });

  async function loadDirectory(
    path: string,
    explicitOrigin?: "local" | "relay",
    explicitMachineId?: string,
  ) {
    const origin = explicitOrigin ?? activeOrigin();
    const machineId = explicitMachineId ?? activeMachineId();
    if(origin!==activeOrigin() || machineId!==activeMachineId()) return;
    if(path) requestedDir.set(path);
    resetCheckout();
    const owner=checkoutOwner(), ticket=++dirTicket;
    const current=()=>ticket===dirTicket && owner===checkoutOwner();
    const canList =
      (origin === "relay" && relayState() === "connected") ||
      (origin === "local" && connectionState() === "connected");
    if (!path || !canList) return;

    batch(() => {
      if(!activeSession() && path!==currentDir()){
        gitTicket++;
        gitStatus.set({isRepo:false,branch:"",files:[],error:null});
      }
      dirLoading.set(true);
      dirError.set(null);
      dirEntries.set([]);
      parentDir.set(null);
      currentDir.set(path);
      currentDirOrigin.set(origin);
      currentDirMachineId.set(machineId);
    });
    try {
      const raw =
        origin === "relay"
          ? await relayClient.listDir(machineId, path)
          : await localClient.listDir(machineId, path);
      if(!current()) return;
      const res = JSON.parse(raw) as {
        path?: string;
        parent?: string | null;
        entries?: FsEntry[];
        error?: string;
      };
      batch(() => {
        if (res.error) {
          dirError.set(res.error);
          dirEntries.set([]);
        } else {
          currentDir.set(res.path ?? path);
          parentDir.set(res.parent ?? null);
          const sorted = [...(res.entries ?? [])].sort((a, b) => {
            if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
            return a.name.localeCompare(b.name);
          });
          dirEntries.set(sorted);
        }
      });
    } catch (err) {
      if(current()) dirError.set(err instanceof Error ? err.message : String(err));
    } finally {
      if(current()) dirLoading.set(false);
    }
  }

  function refreshGitStatus(cwd?: string) {
    resetCheckout();
    const dir = cwd || activeCwd();
    if (!dir || (activeSession()?.cwd && dir!==activeSession()?.cwd)) return;
    const owner=checkoutOwner(),ticket=++gitTicket;
    const current=()=>ticket===gitTicket && owner===checkoutOwner();

    if (activeOrigin() === "relay") {
      if (relayState() !== "connected") return;
      const mid = activeMachineId();
      void relayClient
        .vcsStatus(mid, dir, null)
        .then((raw) => {
          if(!current()) return;
          const res = JSON.parse(raw) as {
            root?:string;
            available?: boolean;
            kind?: string;
            files?: { path: string; status?: string; code?: string }[];
            error?: string | null;
          };
          if(res.root && res.root!==dir) throw Error("Git status returned for a different folder.");
          const files: GitChangedFile[] = (res.files ?? []).map((f) => {
            const code = (f.code || f.status || "M").slice(0, 2);
            return {
              path: f.path,
              code,
              staged: code.startsWith("A") || code.startsWith("M") || code.startsWith("D"),
              unstaged: code.endsWith("M") || code.endsWith("D"),
              untracked: code === "??" || f.status === "untracked",
            };
          });
          gitStatus.set({
            isRepo: Boolean(res.available),
            branch: res.kind ? `remote (${res.kind})` : "remote",
            files,
            error: res.error ?? null,
          });
        })
        .catch((err) => {
          if(!current()) return;
          gitStatus.set({
            isRepo: false,
            branch: "",
            files: [],
            error: err instanceof Error ? err.message : String(err),
          });
        });
      return;
    }

    try {
      const parsed = JSON.parse(LocalGit.status(dir)) as GitStatusState;
      gitStatus.set(parsed);
    } catch (err) {
      gitStatus.set({
        isRepo: false,
        branch: "",
        files: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let nextImageTab=0;
  function imageOwner() {
    const s=activeSession();
    return s?.origin ? JSON.stringify([s.origin==="local"?fileScope("local"):null,transcriptKey(s)]) : undefined;
  }
  const evidenceTarget=computed(()=>{
    const tab=activeReferenceTab(),chat=activeSession();
    if(tab?.kind!=="image" || !tab.path || !chat?.origin || tab.owner!==imageOwner() ||
       !/^data:image\/(png|jpeg|webp);base64,/.test(tab.url) || tab.origin!==chat.origin ||
       !chat.cwd || draftMode() || activeWorkspacePage() || providerFork.draft() || composerBlock() ||
       !registeredProject(chat,fileProjects().filter(p=>(p.origin??"local")===chat.origin)))return "";
    const root=normalizePath(chat.cwd),path=normalizePath(tab.path);
    if(path===root || !isUnderRoot(root,path))return "";
    return JSON.stringify([tab.id,tab.owner,chat.machineId,chat.sessionId,chat.cwd,path.slice(root.replace(/\/$/,"").length+1),
      shared.selected(),chat.origin==="local"?localHostGeneration():namespace("relay")]);
  });
  function evidenceEmpty(){
    return !composerDraft() && !composerFiles().length && !picked().length && !sending();
  }
  async function stageEvidence(key:string,file:PendingAttachment,body:string,valid:()=>boolean){
    const chat=activeSession();
    if(!chat?.origin || !key)throw Error("Open the original chat before staging evidence.");
    return attachFiles(chat.origin,chat.machineId,chat.cwd,[file],body,
      ()=>valid() && key===evidenceTarget() && evidenceEmpty());
  }
  function insertEvidence(key:string,text:string){
    if(!key || key!==evidenceTarget() || !evidenceEmpty())return false;
    composerDraft.set(text);
    focusChat.update(n=>n+1);
    return true;
  }
  // A workspace or cwd change does not change the reader. Switching accounts
  // or replacing the local endpoint does, including for background chats.
  for (const origin of ["local","relay"] as const) {
    let previous:string|undefined;
    effect(()=>{
      const scope=origin==="local"?fileScope(origin):namespace(origin);
      const changed=previous!==undefined && previous!==scope;
      previous=scope;
      if (!changed) return;
      function clear(state:ReferenceColumnState) {
        return state.tabs.reduce((next,t)=>t.kind==="image" && t.origin===origin?
          closeReferenceTab(next,t.id):next,state);
      }
      referenceState.update(clear);
      referenceMemory.update(memory=>Object.fromEntries(Object.entries(memory).map(([key,state])=>[key,clear(state)])));
    });
  }
  function openImage(owner:string|undefined,title:string,url:string,file?:string) {
    const origin=activeSession()?.origin;
    if (!origin || !owner || owner!==imageOwner() || !url) return false;
    const path=file ? parseFileTarget(file,activeSession()?.cwd)?.path : undefined;
    if (file && !path) return false;
    // Compare all bytes, not a filename, truncated data key or hash. A tool
    // may overwrite the same path between turns. Keep bytes out of tab IDs.
    referenceState.update(st=>{
      const match=st.tabs.find(t=>t.kind==="image" && t.owner===owner && t.path===path && t.url===url);
      return openReferenceTab(st,match ?? {
        kind:"image",id:"image-"+(++nextImageTab),origin,owner,title,path,url,
      });
    });
    return true;
  }
  async function readChatImage(path:string) {
    const s=activeSession();
    const target=parseFileTarget(path,s?.cwd);
    if (!s?.origin || !target || machineOffline(s.origin,s.machineId)) throw Error(session.images.unavailable);
    const key=imageOwner();
    const client=s.origin==="relay"?relayClient:localClient;
    const reply=JSON.parse(await client.readFile(s.machineId,target.path,true));
    if (key!==imageOwner()) throw Error(session.images.unavailable);
    if (reply.error || !reply.content) throw Error(reply.error || session.images.failed);
    return reply.content as string;
  }
  const engine=engineControl((action,receipt)=>LocalDaemon.engine(action,receipt),async()=>{
    if (!settingsStore.settings().daemonAddress && connectionState()!=="connecting") await connect();
  },()=>!settingsStore.settings().daemonAddress);
  const engineBlocked=computed(()=>connectionState()==="error" && !viewingRelay());
  const enrollment=machineEnrollment({
    engine,
    target:()=>({account:relayAccountId(),url:relayUrl(),online:relayState()==="connected" && !relayBusy(),
      custom:!!settingsStore.settings().daemonAddress,workspace:shared.workspaces().find(w=>w.workspaceId===shared.selected())}),
    navigation:()=>navigationRevision,
    add:(account,url,id,trust,key)=>relayClient.enrolMachine(account,url,id,trust,key),
    refresh:refreshRelayMachines,
    draft:id=>openNewChatDraft(undefined,id,undefined,"relay"),
  });
  return {
    readChatImage,imageOwner,openImage,
    evidenceTarget,evidenceEmpty,stageEvidence,insertEvidence,
    replies,
    ignoredFiles(origin:"local"|"relay",machine:string,root:string) {
      if (machineOffline(origin,machine)) return [];
      const scope=origin==="local" ? JSON.stringify([localHostGeneration(),daemonUrl(),daemonInfo()?.pid]) : fileScope(origin);
      return ignored(origin,scope,machine,root);
    },
    checkFile:probes.check,
    ownsFileMachine,registerFileFolder,
    fileProjects:(origin:"local"|"relay",machine:string)=>
      (origin==="local"?localProjects():relayProjects()).filter(p=>p.machineId===machine),
    machineHome:machineHomes(async(origin,machine)=>{
      if(machineOffline(origin,machine)) throw Error("Machine offline.");
      return (origin==="local"?localClient:relayClient).browseRoots(machine);
    }),
    onFileAction:(listener:MachineListener)=>{
      fileActionListeners.add(listener);
      return ()=>{fileActionListeners.delete(listener);};
    },
    openNative:(sessionId:string,machineId:string,path:string,action:"open"|"reveal",confirmed:boolean)=>{
      const s=activeSession();
      if (draftMode() || shared.selected() || s?.origin!=="local" || s.sessionId!==sessionId || s.machineId!==machineId ||
          !machineId || daemonInfo()?.machineId?.toLowerCase()!==machineId.toLowerCase() || connectionState()!=="connected")
        throw Error("This file is not on the connected local machine.");
      return localClient.openNative(machineId,sessionId,path,action,confirmed);
    },
    connectionState,
    connectionError,
    attemptedUrl,engineBlocked,
    daemonUrl,
    daemonInfo,
    lockSummary,
    relayAccounts,
    relayBusy,
    privacyAccount,
    saveRelayOnly,
    liveRelayOnly:()=>relayClient.relayOnly,
    peerConnected:()=>relayClient.peerConnected,
    outage,
    requiresRelayAuth,credentialProblem,
    reauthenticating:()=>reauthenticating()===relayIdentity(),
    beginReauthentication:()=>reauthenticating.set(relayIdentity()),
    cancelReauthentication:()=>reauthenticating.set(null),
    relayState,
    relayReconnecting:()=>relayState()==="connecting" && relayLost(),
    relayError,
    relayUrl,
    relayAccountLabel,
    relayAccountId,
    workspaceTarget,
    createWorkspace,
    workspaceAdmission,
    workspaceRequest,
    workspaceMembers,
    inviteManager,
    archiveManager,
    remoteMachines,
    dialFailures,
    machineFilter,
    sidebarTab,
    sessionSearch,
    projects,
    localProjects,
    worktrees,
    headerTree,
    shared,
    projectDialog,
    draftProject,
    draftGroups,
    draftLocationMenu,
    projectFromDraft,
    createProjectForDraft,
    finishDraftProject,
    draftOnline,
    draftCommands,
    draftCommandModels,
    draftModels,
    resolvedDraftModel,
    canShareDraft,
    draftMachine,
    draftFolder,
    chooseDraftLocation,
    importableFolders,
    refusedFolders,
    vetting,
    importing,
    awaitVetting,
    changeProject,
    previewFolder,
    engine,enrollment,
    browseLocal:()=>LocalDaemon.browseFolder(),
    browseExecutable:()=>LocalDaemon.browseExecutable(),
    diagnosticsSnapshot:()=>LocalDaemon.diagnosticsSnapshot(),
    officialRelay:()=>LocalDaemon.officialRelay(),
    thirdPartyNotices:()=>LocalDaemon.thirdPartyNotices(),
    exportTheme,exportingTheme,
    palette:settingsStore.palette,
    changelog:()=>LocalDaemon.changelog(),
    feedbackScreenshot:()=>LocalDaemon.feedbackScreenshot(),
    redactionHome:()=>LocalDaemon.redactionHome(),
    saveFeedback:(report:string)=>LocalDaemon.saveFeedback(report),
    sessions,
    listed,
    filteredSessions,
    archivedSessions,
    sidebarHosts,sidebarMachine,selectSidebarMachine,archiveMachine:sidebarMachine,
    recentFolders,
    chooseRecentFolder,
    selectedSessionId,
    activeSession,
    activeSessionSubagents,
    delegationTargets,
    sessionView,
    waitingExpanded,
    tasksExpanded,
    toggleSummarySection,
    activeTranscript,
    activeTranscriptDisplay,
    roundHistory:history,
    toggleRound,
    sentDisclosure,
    activeSummaryHasContent,
    activeApprovals,
    totalPendingApprovals,
    inbox,openNotification,
    alerts,
    sessionWorking,
    sessionMentions,
    providerWorking,
    activeViewers,
    viewerOverride:(id:string,version?:string,origin=activeSession()?.origin)=>{
      if (origin!=="relay" || viewerId(origin)!==id) return undefined;
      const own=selfPicture();
      return own && own.scope===namespace("relay") && own.user===id && own.version===version?own.picture:undefined;
    },
    viewerPicture,
    viewerId,
    keyboard,
    people,
    relayPeople,
    viewerOwed,
    canGrantViewerRole,
    grantViewerRole,
    machineModels,
    catalogs,
    activeVendorModels,
    catalogFor,
    modelSettingsKey,
    providerAuth:(origin:"local"|"relay",id:string,vendor:VendorName,action:string)=>{
      const reason=machineWriteBlock(origin,id);
      if (reason) throw new Error(reason);
      return (origin==="local"?localClient:relayClient).providerAuth(id,vendor,action);
    },
    providerModels:(origin:"local"|"relay",id:string,vendor:VendorName,edit:string|null)=>{
      const refusal=edit===null?machineOffline(origin,id):machineWriteBlock(origin,id);
      if (refusal) throw Error(refusal);
      return (origin==="local"?localClient:relayClient).providerModels(id,vendor,edit);
    },
    providerCli:(origin:"local"|"relay",id:string,vendor:VendorName,confirmed:string|null)=>{
      const refusal=machineWriteBlock(origin,id);
      if (refusal) throw Error(refusal);
      return (origin==="local"?localClient:relayClient).providerCli(id,vendor,confirmed);
    },
    providerExecutable:(origin:"local"|"relay",id:string,vendor:VendorName,method:string,path:string|null,version:string|null)=>
      (origin==="local"?localClient:relayClient).providerExecutable(id,vendor,method,path,version),
    providerControl:(origin:"local"|"relay",id:string,action:string,vendor:string,value:string|null)=>
      (origin==="local"?localClient:relayClient).providerControl(id,action,vendor,value),
    onProviderControl:(listener:MachineListener)=>{
      providerControlListeners.add(listener);
      return ()=>{providerControlListeners.delete(listener);};
    },
    readModelProfiles,
    endpointFor,
    activeOrigin,
    activeMachineId,
    activeCwd,
    modelPickerOpen,
    modelPickerDisabled,
    selectedModel,
    modelPickerReason,
    openModelPicker,
    commandPaletteOpen,
    settingsOpen,
    settingsSection,
    pluginsOpen,
    activeWorkspacePage,
    workspaceDialog,
    closeWorkspaceDialog,
    searchHistory:(origin:"local"|"relay",command:string)=>
      (origin==="local"?localClient:relayClient).searchHistory(command),
    searchOffline:machineOffline,
    onSearchResult:(listener:MachineListener)=>{
      searchListeners.add(listener);
      return ()=>{searchListeners.delete(listener);};
    },
    machineSettingsTarget,
    setupOpen,
    considerQuickSetup,
    sandbox:(action:"status"|"logs"|"setup"|"uninstall")=>LocalDaemon.sandbox(action),
    readSetupProviders:(machine:string)=>localClient.readProviders(machine),
    machineEnvironment:(id:string,body:object)=>localClient.machineEnvironment(id,JSON.stringify(body)),
    watchSetup:(listener:MachineListener)=>{
      setupListeners.add(listener);
      return ()=>{setupListeners.delete(listener);};
    },
    workspaceShortcutHolds,
    sidebarHidden,
    recentSearches,
    isSessionArchived,
    openWorkspacePage,
    closeWorkspacePage,
    openSettings,
    openMachineSettings,
    renameMachine,
    reconnectProject,
    projectActionError,
    grantEditor,
    toggleMachineSharing,
    computerUse:(origin:"local"|"relay",id:string,action:"read"|"install"|"grant"|"write",enabled:boolean|null)=>
      (origin==="local"?localClient:relayClient).computerUse(id,action,enabled),
    watchComputerUse:(listener:MachineListener)=>{
      computerListeners.add(listener);
      return ()=>{computerListeners.delete(listener);};
    },
    machineNode:(origin:"local"|"relay",id:string,action:"read"|"write"|"install",path:string|null,version:string|null)=>
      (origin==="local"?localClient:relayClient).machineNode(id,action,path,version),
    watchMachineNode:(listener:MachineListener)=>{
      nodeListeners.add(listener);
      return ()=>{nodeListeners.delete(listener);};
    },
    machineName:(origin:"local"|"relay",id:string,name:string|null,version:string|null)=>
      (origin==="local"?localClient:relayClient).machineName(id,name,version),
    watchMachineName:(listener:MachineListener)=>{
      nameListeners.add(listener);
      return ()=>{nameListeners.delete(listener);};
    },
    sharingLocked,
    closeMachineSettings,
    toggleSidebar,
    setSummaryOpen: settingsStore.setSummaryOpen,
    rememberSearch,
    clearRecentSearches,
    renameSession,
    filing,
    assistance,
    ownsPromptSettings:(machineId:string)=>!!relayClient.relayUserId &&
      remoteMachines().some(m=>m.machineId===machineId && m.ownerUserId===relayClient.relayUserId),
    modelsFor,
    archiveSession,
    unarchiveSession,
    settings: settingsStore.settings,
    settingsLoaded: settingsStore.loaded,
    problems:settingsStore.problems,
    updates:createUpdates(()=>settingsStore.settings().autoInstallUpdates,()=>settingsStore.update({autoInstallUpdates:true})),
    notificationPermission: settingsStore.notificationPermission,
    loadSettings: async (read?:Parameters<typeof settingsStore.load>[0]) => {
      await recovery.ready;
      return settingsStore.load(read);
    },
    updateSettings: settingsStore.update,
    localNameProblem,
    setLocalName: (raw:string)=>{
      const name=raw.trim();
      if (!name) return;
      if (name===settingsStore.settings().localDisplayName) {
        if (localNameProblem()) publishName(name);
        return;
      }
      settingsStore.update({localDisplayName:name});
    },
    resetSettings: settingsStore.reset,
    cycleTheme: settingsStore.cycleTheme,
    requestNotificationPermission: settingsStore.requestNotificationPermission,
    machinePlugins,
    pluginDetails:(id:string)=>{
      const rows=machinePlugins()[id];
      return rows && rosterDetails.get(rows);
    },
    pluginIcon:(origin:"local"|"relay",machine:string,id:string,file:"icon.png"|"icon.svg")=>
      (origin==="local"?localClient:relayClient).pluginIcon(machine,id,file),
    petSheet:(origin:"local"|"relay",machine:string)=>
      (origin==="local"?localClient:relayClient).desktopPetSheet(machine),
    githubPreview:(origin:"local"|"relay",machine:string,id:string,href:string)=>
      (origin==="local"?localClient:relayClient).githubPreview(machine,id,href),
    pickPluginFile:()=>NativePlugins.pickArchive(),
    pluginContext:(origin:"local"|"relay")=>origin==="local"?
      JSON.stringify([daemonInfo()?.machineId,daemonInfo()?.pid,daemonUrl()]):JSON.stringify([relayIdentity(),shared.selected()]),
    machineWriteBlock,pluginWriteBlock,
    readPluginConfig:(origin:"local"|"relay",id:string,pluginId:string)=>{
      const block=machineOffline(origin,id);
      if (block) throw Error(block);
      return (origin==="local"?localClient:relayClient).pluginAction(id,JSON.stringify({action:"readConfig",pluginId}));
    },
    pluginAction:(origin:"local"|"relay",id:string,raw:string)=>{
      const block=pluginWriteBlock(origin,id);
      if (block) throw Error(block);
      return (origin==="local"?localClient:relayClient).pluginAction(id,raw);
    },
    onPluginResult:(listener:MachineListener)=>{
      pluginListeners.add(listener);
      return ()=>{pluginListeners.delete(listener);};
    },
    spendingAvailable,
    blenderTarget,
    blenderCall:(key:string,method:string,params:unknown)=>{
      const chat=activeSession();
      if(!key || !chat || key!==blenderTarget()) throw Error("The original Blender chat or its permission changed.");
      return localClient.blenderSaves(chat.machineId,chat.sessionId,chat.cwd,method,JSON.stringify(params));
    },
    cancelBlenderExport:(key:string)=>{
      const [host,machine,session,root,studio]=JSON.parse(key);
      const plugin=machinePlugins()[machine]?.find(row=>row.manifest.id==="kax.3d-previewer");
      const chat=localSessions().find(row=>row.machineId===machine && row.sessionId===session && row.cwd===root);
      if(host===localHostGeneration() && machine===daemonInfo()?.machineId && !writeBlock(chat) &&
         plugin?.enabled && plugin.manifest.version===studio && !plugin.question && !plugin.blocked?.length &&
         !settingsStore.settings().disabledAppPlugins?.includes(plugin.manifest.id))
        localClient.blenderSaves(machine,session,root,"blender.cancel","{}");
    },
    coins,
    spendingSettings:(machine:string,action:string,server:string,value:string)=>{
      if (!settingsOpen() || settingsSection()!=="account" || machine!==daemonInfo()?.machineId ||
          !spendingAvailable()) throw Error("Local Settings are unavailable.");
      return localClient.spendingSettings(machine,action,server,value);
    },
    localPluginInventory,
    catalog,
    loadedPluginCount,
    refreshPlugins,
    transcripts,sessionTitle,chatKey,
    composerDraft,
    focusChat,
    personMatches,
    pickPerson,
    draftMentions,
    composerFiles,
    attachmentReads,
    readComposerAttachments,
    readDraftAttachments,
    draftReading,
    composerAttachError,
    draftAttachError,
    draftAttachmentBlock,
    sending,
    composerBlock,
    takeover,
    resumeSession, resumeKey, resuming, resumeError,
    cleanupHint, dismissThreat, keepCopy,
    branch,
    rewind,
    providerFork,
    draftWriteBlock,
    draftBlock,
    draftProviderProblem,
    draftHasProvider:recovery.hasProvider,
    draftVendorProblem,
    spawning,
    draftError,
    spawnFailure,
    draftFiles,
    draftMode,
    recovery,
    draftText,
    draftModel,
    draftPermissionMode,
    spawnVendor,
    spawnCwd,
    spawnMachineId,
    spawnOrigin,
    referenceState,
    activeReferenceTab,
    hasReferenceColumn,
    workspaceNotice,
    currentDir,
    currentDirOrigin,
    currentDirMachineId,
    parentDir,
    dirEntries,
    dirLoading,
    dirError,
    gitStatus,gitSummaryTarget,readGitSummary,readReviewDiff,readGitRemote,readGitHistory,readSectionDiff,openGitCommit,
    savingFileId,
    fileStatusMessage,
    machineDisplayName,
    connect,
    disconnect,
    refresh,
    reloadRelayAccounts,
    pictureEditor,
    exportAccount: (acc:RelayAccountSummary,key:string|null) =>
      relayClient.exportAccount(acc.accountId,acc.relayUrl,acc.userId,key),
    signInRequest: (acc:RelayAccountSummary,action:string) =>
      relayClient.signInRequest(acc.accountId,acc.relayUrl,acc.userId,action),
    accountRecovery: (acc:RelayAccountSummary,review:string|null) =>
      relayClient.accountRecovery(acc.accountId,acc.relayUrl,acc.userId,review),
    resetRecoveryIdentity:(acc:RelayAccountSummary,publicKey:string)=>
      relayClient.resetRecoveryIdentity(acc.accountId,acc.relayUrl,acc.userId,publicKey),
    serverLogin: {
      rotate:(a:RelayAccountSummary,publicKey:string,resume:boolean)=>
        relayClient.rotateCode(a.accountId,a.relayUrl,a.userId,publicKey,resume),
      saveKit:(text:string,name:string)=>relayClient.saveKit(text,name),
      refresh: reloadRelayAccounts,
      acknowledge: (id:string,code:string) => relayClient.acknowledgeCode(id,code),
      recover: (id:string,method:string,value:string) => relayClient.recoverDevice(id,method,value),
      proof: (url:string) => relayClient.registrationProof(url),
      cancelProof: () => relayClient.cancelRegistrationProof(),
      register: (url:string,email:string,password:string,name:string,proof:string) =>
        RelayFleetClient.registerAccount(url,email,password,name,proof),
      password: (url:string,email:string,password:string) => relayClient.passwordLogin(url,email,password),
      begin: (url:string) => relayClient.beginLogin(url),
      poll: () => relayClient.pollLogin(),
      cancel: () => relayClient.cancelLogin(),
      finish: async (accountId:string) => {
        reloadRelayAccounts();
        if (!relayAccounts().some(a=>a.accountId===accountId && !a.signedOut && a.hasSecretKey))
          throw Error("The saved server could not be loaded.");
        await connectRelay(accountId,true,true);
        if (relayState()!=="connected" || relayAccountId()!==accountId)
          throw Error(credentialProblem()?.detail ?? "Could not connect to the saved server.");
      },
    },
    connectRelay,
    disconnectRelay,
    signOut,
    deleteAccount,
    refreshRelayMachines,
    selectSession,
    async browseRemote(machineId: string, path?: string,origin:"local"|"relay"="relay") {
      const offline=machineOffline(origin,machineId);
      if (offline) throw new Error(offline);
      const client=origin==="local"?localClient:relayClient;
      const listing = JSON.parse(await (path ? client.listDir(machineId,path) : client.browseRoots(machineId)));
      if (listing.error) throw new Error(listing.error);
      return listing as {home?: string; roots?: {name:string;path:string}[]; path?:string; parent?:string; entries?:FsEntry[]; truncated?:boolean};
    },
    switchWorkspace,
    openNewChatDraft,
    cancelDraft,
    spawnNewSession,
    sendMessage,
    sendFailure,
    resendFailed,
    dismissFailure,
    interruptActiveSession, recoverStall, canInterrupt, stallSnooze,
    canStopSubagent,
    stopSubagent,
    canControlLoop,
    scheduleLoop,
    changeLoop,
    contextControls,
    queue,
    setSessionModel,
    effortOptions,chooseEffort,
    modelRebind,
    confirmModelRebind,
    setSessionPermissionMode,
    decidePermission,
    permission, permissionTarget, decisionBlock, sentPrompts,
    question, questionIdentity, questionTarget, answerQuestion,
    openPreviewPlaceholder,
    workspaceFiles,openWorkspaceFiles,filesAvailable,filesEditor,storeFileTargets,openProjectFiles,openPluginStore,pluginStoreMachine,
    pinnedFiles,filesPinned,setFilesPinned,projectFilesEditor,
    studioTargets,studioCurrent,openStudio,studioChats,studioName,sendStudioTask,
    syncTargets,sync,openSync,assetTargets,assetsCurrent,openAssets,assets,
    assetsDocument:(tab:AssetTab)=>assetsCurrent(tab)?localClient.assetsDocument(tab.machineId):Promise.resolve(null),
    assetsPreview:(tab:AssetTab,instance:string,ticket:unknown)=>assetsCurrent(tab)?
      localClient.assetsPreview(tab.machineId,tab.root,instance,JSON.stringify(ticket)):Promise.resolve(null),
    cancelAssetPreviews:(instance:string)=>localClient.cancelAssetPreviews(instance),
    syncDocument:(tab:SyncTab)=>sync.current(tab)?localClient.syncDocument(tab.machineId):Promise.resolve(null),
    sectionSessions:(origin:"local"|"relay",machine:string)=>(origin==="local"?localSessions():relaySessions())
      .filter(s=>s.machineId===machine && registeredChat(s)),
    sectionFiles:(origin:"local"|"relay",machine:string,id:string)=>worktreeFiles().get(presenceKey(origin,machine,id)),
    sectionTurn:(origin:"local"|"relay",machine:string,id:string)=>leases().get(presenceKey(origin,machine,id)),
    sectionEvents:(s:SessionSummary)=>{
      const events=[];
      for(let node=transcriptCache()[transcriptKey(s)]?.history;node;node=node.previous)events.push(node.event);
      return events.reverse();
    },
    sectionHost:()=>{
      const chat=activeSession();
      if(!chat?.origin || !registeredChat(chat) || draftMode() || activeWorkspacePage() ||
        machineOffline(chat.origin,chat.machineId))return;
      const local=chat.origin==="local";
      const machineId=local?daemonInfo()?.machineId:chat.machineId;
      if(!machineId || (!local && (machineId==="local" || machineId===daemonInfo()?.machineId ||
        shared.machineAccess(machineId)==="none")))return;
      return {machineId,origin:chat.origin,sessionId:chat.sessionId,workspacePath:chat.cwd||undefined,
        writable:!machineWriteBlock(chat.origin,machineId),
        context:JSON.stringify([namespace(chat.origin),shared.selected(),local?settingsStore.settings().daemonAddress:relayRevision])};
    },
    sectionDocument:(origin:"local"|"relay",machine:string,plugin:string,entry:string)=>
      (origin==="local"?localClient:relayClient).sectionDocument(machine,plugin,entry),
    sectionCall:(origin:"local"|"relay",raw:string)=>(origin==="local"?localClient:relayClient).sectionCall(raw),
    studioInstanceId:()=>localClient.recoveryId(),
    studioDocument:(tab:StudioTab)=>studioCurrent(tab)
      ? (tab.origin==="local"?localClient:relayClient).studioDocument(tab.machineId):Promise.resolve(null),
    studioRead:(tab:StudioTab,method:string,payload:string)=>{
      const service=machinePlugins()[tab.machineId]?.find(p=>p.manifest.id==="kax.ui-studio")
        ?.manifest.contributions?.find(c=>c.kind==="service" && c.id==="kax.ui-studio.service");
      if (!studioCurrent(tab) || !service?.methods?.some(m=>m.name===method && m.access==="read"))
        throw Error("UI Studio is no longer available.");
      return (tab.origin==="local"?localClient:relayClient).studioRead(tab.machineId,tab.root,method,payload);
    },
    reopenProjectFiles,canReopenFiles,
    selectReferenceTab,
    closeTab,
    openLinkInReference,
    sameFileMachine,readDocumentImage,setMarkdownMode,
    openFileInReference,
    updateFileTabContent,
    saveFileTab,
    saveActiveFile,
    openDiffInReference,
    openToolReview,
    openReview,
    mcp,
    openMcp,
    openBackgroundShell,taskOutput,
    reviewEdits,
    reviewIsCurrent,
    toggleDiffLayout,
    refreshDiffTab,
    openSubagentInReference,
    inspectedChild,
    childAction,
    openTerminalInReference,
    sendTerminalInput,
    resizeTerminal,
    subscribeTerminal,
    loadDirectory,
    refreshGitStatus,
  };
}

export type KaxStore = ReturnType<typeof createKaxStore>;
