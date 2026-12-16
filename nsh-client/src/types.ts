
export type ConnectionState = "disconnected" | "connecting" | "connected" | "error";

export type SidebarTab = "sessions" | "files" | "git" | "fleet";

export type VendorName = "claude" | "codex" | "gemini";

export type PermissionModeName = "ask" | "auto" | "bypass" | "plan";

export type ThemePreference = "system" | "light" | "dark";

export type DiffLayoutPreference = "split" | "unified";

export type WorkspacePageId = "home" | "projects" | "newProject" | "importProjects" | "archived";
export type WorkspaceDialogId = "workspaceSettings" | "search" | "plugins";

export type SettingsSection =
  | "appearance"
  | "notifications"
  | "keybindings"
  | "account"
  | "experiments"
  | "about";

export type MachineSettingsSection =
  | "computerUse"
  | "sandbox"
  | "node"
  | "promptEnhancement"
  | "general"
  | "daemon"
  | "providers"
  | "permissions"
  | "plugins";

export interface MachineSettingsRequest {
  vendor?: VendorName;
  relay?: {accountId:string|null;url:string|null};
  machineId: string;
  machineName: string;
  section: MachineSettingsSection;
}

export type PlanStepStatus = "pending" | "in_progress" | "completed";

export interface PlanStep {
  content: string;
  status: PlanStepStatus;
}

export interface SessionOutputItem {
  path: string;
  operation: "created" | "edited" | "deleted";
  line?: number;
}

export interface AppSettings {
  keybindings?: typeof import("./keybindings").defaults;
  installedPlugins?:string[];
  disabledAppPlugins?:string[];
  registryUrl?:string;
  catalogCheckedAt?:string;
  daemonAddress?:string;
  quickSetup:import("../../packages/client/src/store/quickSetup").QuickSetupProgress;
  localDisplayName: string;
  locale: import("../../packages/client/src/i18n/locale").LocaleSetting;
  replyLanguage: import("../../packages/client/src/store/replyLanguage").ReplyLanguageSetting;
  theme: ThemePreference;
  themePreset: string;
  notificationMode: import("../../packages/client/src/notifications/mode").NotificationMode;
  notifyBackgroundTasks: boolean;
  logLevel: import("../../packages/client/src/components/transcript/levels").LogLevel;
  fonts: import("../../packages/client/src/theme/fonts").FontSelection;
  stallMinutes:number;
  editorFontSize: number;
  editorSoftWrap: boolean;
  defaultDiffLayout: DiffLayoutPreference;
  sidebarWidth: number;
  recentSearches: string[];
  autoRegisterFolders: boolean;
  autoRegisterChosen: boolean;
  autoRegisteredFolders: string[];
  summaryCard: import("../../packages/client/src/components/summary/summaryModel").SummaryCardPrefs;
  summaryFolds: import("../../packages/client/src/components/summary/summaryModel").SummaryCardSections;
  effortByVendor: Partial<Record<VendorName,string>>;
  hiddenModelSources: import("../../packages/client/src/components/modelSources").HiddenModelSources;
  hiddenModels: import("../../packages/client/src/components/modelSources").HiddenModels;
  summaryAgents: import("../../packages/client/src/components/summary/summaryModel").SummarySubagentsPrefs;
  railAutoHide: boolean;
  pinnedSessions: string[];
  pinnedProjects: string[];
  collapsedProjects: Record<string,true>;
  pinnedPlugins: Record<string,true>;
  pluginWidgets: Record<string,import("../../packages/client/src/workbench/pluginWidgets").PluginWidgetPrefs>;
  hideProjectsWithoutLocalFolder: boolean;
  pluginConfirmationsOff: boolean;
  turnLockExperiment: boolean;
  remoteFeaturesExperiment: boolean;
  autoInstallUpdates:boolean;
  projectNames: Record<string, string>;
  lastChatLocations: import("../../packages/client/src/store/draftLocations").DraftLocations;
  selectionMemory: import("../../packages/client/src/store/selectionMemory").SelectionMemory;
  showAutomatedSessions: boolean;
  machineSessionViews: Record<string,import("../../packages/client/src/store/machineSessionView").MachineSessionView>;
}

export interface MachinePluginContribution {
  target?:string;
  mode?:string;
  version?:string;
  handler?:string;
  runtime?:string;
  name?:string;
  entry?:string;
  panel?:string;
  sizeHint?:string;
  icon?:{glyph:string;tone:string};
  provider?: {providerId:string};
  scope?: {min:string;max:string};
  methods?: {name:string;access:string}[];
  id?: string;
  kind?: string;
  title?: string;
  label?: string;
}

export interface MachinePluginManifest {
  settings?: import("../../packages/protocol/src/plugins").PluginSettingFieldMsg[];
  icon?: {glyph:string;tone:string};
  id: string;
  name: string;
  version: string;
  description?: string;
  permissions?: string[];
  contributions?: MachinePluginContribution[];
}

export interface MachinePluginState {
  iconFile?:"icon.png"|"icon.svg";
  installed?: {source:string;installedAt?:string};
  enabled: boolean;
  lifecycleState?: string;
  blocked?: string[];
  question?: string;
  manifest: MachinePluginManifest;
}

export interface InstalledDaemonPlugin {
  id: string;
  name: string;
  version: string;
  description?: string | null;
  path: string;
  hasNativeUiPackage: boolean;
  nativeUiPackagePath?: string | null;
}

export interface InstalledNshPackage {
  fileName: string;
  path: string;
  bytes: number;
}

export interface NativePluginInventory {
  pluginsDir: string;
  exists: boolean;
  daemonPackages: InstalledDaemonPlugin[];
  nshPackages: InstalledNshPackage[];
}

export interface LockSummary {
  found: boolean;
  stateDir: string;
  lockPath: string;
  port: number;
  pid: number | null;
  startedAt: string | null;
  hasToken: boolean;
  error: string | null;
}

export interface DaemonInfo {
  pathStyle?: string;
  bindings?: {relayUrl:string; machineId:string; workspaceId?:string}[];
  plugins?: import("../../packages/client/src/components/terminalAvailability").MachineAdvertisement["plugins"];
  adapters?: import("../../packages/protocol/src/binding").MachineCapability[];
  unavailable?: import("../../packages/protocol/src/binding").VendorUnavailable[];
  capabilities?: string[];
  kaxVersion?: string;
  protocolVersion?: string;
  build?: {commit:string;committedAt:string};
  machineId?: string;
  pid?: number;
  port?: number;
  stateDir?: string;
  activeSessions?: number;
  startedBy?: string;
}

export interface MachineModel {
  origin?: import("../../packages/protocol/src/binding").MachineModel["origin"];
  efforts?: string[];
  defaultEffort?: string;
  source?: string;
  id: string;
  label: string;
  vendor: VendorName | string;
  description?: string;
  resolvedModel?: string;
}

export interface ProjectInfo {
  health?: import("../../packages/protocol/src/vcs").ProjectInfo["health"];
  origin?: "local"|"relay";
  vcs?: import("../../packages/protocol/src/vcs").ProjectInfo["vcs"];
  workspaceId?: string;
  sharedId?: string;
  checkoutId?: string;
  sharedRoot?: boolean;
  parentProjectId?: string;
  id?: string;
  projectId?: string;
  name: string;
  path?: string;
  repoRoot?: string;
  machineId?: string;
}

export interface SessionSummary {
  userNamed?: boolean;
  profileId?: string;
  mode?: import("../../packages/protocol/src/binding").SessionMode;
  suspension?: import("../../packages/protocol/src/events").SessionSummary["suspension"];
  cleanupThreat?: import("../../packages/protocol/src/events").SessionSummary["cleanupThreat"];
  branchedFrom?: import("../../packages/protocol/src/events").SessionSummary["branchedFrom"];
  occupant?: {kind:"process" | "unnamed"; pid?:number; processName?:string; procStart?:string; cwd?:string};
  worktreeId?: string;
  repoRoot?: string;
  sessionId: string;
  machineId: string;
  vendor: VendorName | string;
  cwd: string;
  name?: string;
  title?: string;
  model?: string;
  endpoint?: string;
  pendingModel?: string;
  modelSwitchDefers?: boolean;
  permissionMode?: PermissionModeName | string;
  state?: string;
  status?: string;
  lastSeq: number;
  startedAt?: string;
  modifiedAt?: string;
  titlePending?: boolean;
  projectId?: string;
  parentSessionId?: string;
  parentToolCallId?: string;
  automated?: boolean;
  tracked?: boolean;
  spawnSource?: import("../../packages/protocol/src/events").SessionSummary["spawnSource"];
  spawnSourceDetail?: string;
  done?: boolean;
  /** Transport origin: `"local"` loopback daemon or `"relay"` E2E remote machine. */
  origin?: "local" | "relay";
}

export interface PresenceViewer {
  verified?: boolean;
  role?: string;
  userId: string;
  name: string;
  avatar?: string;
}

export interface RelayAccountSummary {
  relayOnly?: boolean;
  accountId: string;
  displayName: string;
  relayUrl: string;
  userId: string;
  signedOut: boolean;
  hasSecretKey: boolean;
}

export interface RemoteMachineInfo {
  workspaceId?: string;
  defaultName?: string;
  nameOverridden?: boolean;
  plugins?: DaemonInfo["plugins"];
  adapters?: import("../../packages/protocol/src/binding").MachineCapability[];
  machineId: string;
  name: string;
  online: boolean;
  capabilities: string[];
  ownerName?: string;
  ownerUserId?: string;
  lastSeenAt?: string;
  pathStyle?: string;
}

export interface MachineDialFailure {
  attempts: number;
  reason: string;
  retryAfter: number;
}

export type TranscriptEntryKind =
  | "user"
  | "assistant"
  | "thought"
  | "tool_call"
  | "tool_result"
  | "subagent"
  | "status"
  | "error";

export interface TranscriptEntry {
  log?:import("../../packages/client/src/components/transcript/convert").KaxLogData;
  mentions?: import("../../packages/protocol/src/mentions").MentionRef[];
  authorId?:string;
  automationOrigin?:string;
  pluginOrigin?:import("../../packages/client/src/components/transcript/convert").KaxPluginOrigin;
  branchPoint?: import("../../packages/protocol/src/branch").BranchPoint;
  id: string;
  seq: number;
  ts: string;
  kind: TranscriptEntryKind;
  title?: string;
  text: string;
  toolName?: string;
  toolCallId?: string;
  providerMetadata?: unknown;
  disclosureKey?: object;
  filePath?: string;
  fileLine?: number;
  subagentSessionId?: string;
  isError?: boolean;
}

export interface PendingApproval {
  requestId: string;
  sessionId: string;
  toolName: string;
  summary: string;
  rawInput?: string;
  ts: string;
}

export interface FsEntry {
  name: string;
  path: string;
  isDir: boolean;
  size?: number;
  mtime?: number;
}

export interface GitChangedFile {
  path: string;
  code: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
}

export interface GitStatusState {
  isRepo: boolean;
  branch: string;
  files: GitChangedFile[];
  error: string | null;
}

export interface ShellInfo {
  terminalId: string;
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
  controlling: boolean;
  createdAt: string;
  projectId?: string;
}

export interface RawSessionEvent {
  type: "session.event";
  vendorTimestamp?: boolean;
  sessionId: string;
  seq: number;
  ts?: string;
  event: {
    kind: string;
    data?: Record<string, unknown> | null;
  };
}
