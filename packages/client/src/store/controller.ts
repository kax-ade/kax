import { ReplyCommandClient } from "../replyCommands/client.js";
import { ProviderAccountRequestError } from "./providerAccountErrors.js";
import type { StoreApi } from "zustand/vanilla";
import type {
  MachineProviderAccountsResultMsg,
  SessionContextMsg,
  SessionContextResultMsg,
  SessionPeerAccess,
  SessionPeerMode,
  SessionPeerResultMsg,
  MachineProviderCliPlanMsg,
  MachineProviderCliUpdatedMsg,
  CheckoutCreateRequest,
  ClientCommandMsg,
  FolderVerdictMsg,
  FsEntry,
  ProjectInspectResultMsg,
  ConfigEditRequestMsg,
  EnvironmentIssueMsg,
  EnvironmentUndoMsg,
  MachineEnvironmentFixResultMsg,
  CustomModelInput,
  PermissionMode,
  MachineInfo,
  MachineModel,
  MachineModelHarvest,
  MachineModelDefault,
  MachineModelVersion,
  LoopSchedule,
  MachinePluginBrokenMsg,
  MachinePluginStateMsg,
  MachinePluginUnreadableMsg,
  PluginInstallOutcomeMsg,
  PluginInstallRequestMsg,
  PluginScopeLevelMsg,
  PluginTurnOrigin,
  NodeRuntimeResolutionMsg,
  MachineProvider,
  PromptEnhancementSettingsMsg,
  PromptEnhanceResultMsg,
  MentionRef,
  MachineProviderVersion,
  OrgCheckoutInfo,
  OrgEvent,
  OrgProjectNode,
  OrgTree,
  OrgWorkspaceNode,
  ProjectInfo,
  ProviderAuthMode,
  ProviderExecutableMethod,
  ProviderProfileInput,
  RedeemableRole,
  PtyOutputMsg,
  PtySnapshotMsg,
  Role,
  DaemonEventMsg,
  SessionEventMsg,
  SessionHistoryResultMsg,
  SessionRoundsResultMsg,
  SessionBranchExportResultMsg,
  SessionRewindMsg,
  SessionRewindResultMsg,
  BranchPoint,
  SessionSummary,
  SessionTaskOutputResultMsg,
  SlashCommand,
  SpawnTargetMsg,
  VcsDiffResultMsg,
  VcsRemoteResultMsg,
  VcsStatusResult,
  VcsSummaryResultMsg,
  Vendor,
  PublicWorkspaceSummary,
  WorkspaceInvitationInfo,
  WorkspaceInviteLinkCreateRequest,
  WorkspaceInviteLinkInfo,
  WorkspaceInviteResponse,
  WorkspaceJoinRequestInfo,
  WorkspaceTrustMode,
  WorkspaceUpdateRequest,
  WorktreeInfo,
  WorkspaceMemberInfo,
  WorkspaceRole,
} from "@cadre/protocol";
/**
 * What the question card hands the controller.
 *
 * Declared here rather than imported from `@cadre/protocol` so the card depends on the *action* and
 * not on the wire: the command carries `sessionId` and `userId`, which the controller owns and a
 * card must not be able to set.
 */
export interface QuestionAnswerInput {
  outcome: "answered" | "skipped";
  answers: { questionId: string; optionIds: string[]; other?: string }[];
  notes?: string;
}
import { isBuiltinProviderPlugin, PLUGIN_CONTRIBUTION_KINDS, PROTOCOL_VERSION, SessionErrorData } from "@cadre/protocol";

/** Whether any built-in provider plugin (`cadre.claude`, …) is on in one roster and off in the other. */
function providerSwitchesChanged(
  before: readonly { manifest: { id: string }; enabled: boolean }[],
  after: readonly { manifest: { id: string }; enabled: boolean }[],
): boolean {
  const on = (roster: typeof before) =>
    roster.filter((plugin) => plugin.enabled && isBuiltinProviderPlugin(plugin.manifest.id)).map((plugin) => plugin.manifest.id).sort().join(",");
  return on(before) !== on(after);
}

/** Whether a roster carries a built-in provider plugin that is turned off. */
function providerSwitchedOff(roster: readonly { manifest: { id: string }; enabled: boolean }[]): boolean {
  return roster.some((plugin) => !plugin.enabled && isBuiltinProviderPlugin(plugin.manifest.id));
}
import { MultiMachineTransport, RelayCredentialRefusedError, RelayCredentials, RelayTransportClient, TransportClient, attributeMachineRecords, createBrowserPeer, relayAuthenticate } from "@cadre/transport/client";
import {
  localHello,
  resolveLoopbackToken,
  type LoopbackCredentials,
  type LoopbackTokenSource,
} from "../daemon/loopbackToken.js";
import type { KeyAccessFailure, MachineKeyPinStore } from "@cadre/transport/client";
import {
  SNAPSHOT_MAX_SESSIONS,
  TRANSCRIPT_MAX_EVENTS,
  SNAPSHOT_VERSION,
  startedAtMs,
  type RelaySnapshotStore,
  type CachedTranscript,
} from "./relaySnapshot.js";
import type { Engine } from "../engine/engine.js";
import { createDaemonSessionApi } from "../daemon/sessionApi.js";
export { ATTACH_BURST_MS } from "../daemon/sessionApi.js";
import { createDaemonFsClient, type DaemonFsClient } from "../fs/daemonClient.js";
import {
  createSearchClient,
  type SearchClient,
  type SearchProgress,
  type SearchQuery,
  type SearchRunOptions,
} from "../search/searchClient.js";
/**
 * `t`, not `useT()`: this module is not a component, so there is no hook to call.
 *
 * Every use below resolves its key **inside** the `failure` thunk or at the moment the failure is
 * recorded, never into a module-level `const`. That is the same rule `SessionHeader.setDoneReason`
 * follows and for the same reason: a table of strings built at module scope freezes whichever
 * language happened to be loaded when this file was first imported, and the controller is
 * constructed once and outlives every locale switch the reader makes.
 */
import { t as translate } from "../i18n/index.js";
import { localMachineKeyPins } from "../relay/machineKeyPins.js";
import { localWorkspaceTrustPins } from "../relay/workspaceTrustPins.js";
import { draftPaneMachineId } from "../workbench/draftPane.js";
import { closeDraftPane } from "../workbench/openDraft.js";
import {
  clearAllMachinePlugins as clearAllMirroredMachinePlugins,
  clearMachinePlugins as clearMirroredMachinePlugins,
  setMachinePlugins as mirrorMachinePlugins,
} from "../workbench/pluginRegistry.js";
import { LOCAL_CONTEXT_ID, type RelayUser, type SendFailure, type SessionState, type TakeoverStop } from "./store.js";
import { createRoamingSelectionSync } from "./roamingSelection.js";
import { HISTORY_TOTAL_MAX_BYTES, historySliceBytes } from "./historyBudget.js";
import {
  selectActiveServer,
  selectBoundLocalMachineId,
  selectLocalMachineId,
  selectLoopbackMachineId,
  selectRelayOffline,
  type ActiveScope,
  type JoinedServer,
  type ContextId,
  type PromptEnhancementSnapshot,
  type RelayContext,
  type ComputerUseSnapshot,
} from "./context.js";
import {
  acceptWorkspaceInvitation as acceptRelayWorkspaceInvitation,
  addWorkspaceMember as addRelayWorkspaceMember,
  createCheckout as createRelayCheckout,
  createOrgProject as createRelayOrgProject,
  createOrgWorkspace as createRelayOrgWorkspace,
  createWorkspaceInvitation as createRelayWorkspaceInvitation,
  createWorkspaceInvite as createRelayWorkspaceInvite,
  createWorkspaceInviteLink as createRelayWorkspaceInviteLink,
  createWorkspaceJoinRequest as createRelayWorkspaceJoinRequest,
  consumeWorkspaceInvite,
  decideWorkspaceJoinRequest as decideRelayWorkspaceJoinRequest,
  declineWorkspaceInvitation as declineRelayWorkspaceInvitation,
  deleteCheckout as deleteRelayCheckout,
  deleteOrgProject as deleteRelayOrgProject,
  fetchOrgTree,
  listMyInvitations as listRelayMyInvitations,
  listPublicWorkspaces as listRelayPublicWorkspaces,
  listWorkspaceInvitations as listRelayWorkspaceInvitations,
  listWorkspaceInviteLinks as listRelayWorkspaceInviteLinks,
  listWorkspaceJoinRequests as listRelayWorkspaceJoinRequests,
  listWorkspaceMembers as listRelayWorkspaceMembers,
  listProjectMembers as listRelayProjectMembers,
  setProjectMemberRole as setRelayProjectMemberRole,
  transferProjectOwnership as transferRelayProjectOwnership,
  removeWorkspaceMember as removeRelayWorkspaceMember,
  renameOrgProject as renameRelayOrgProject,
  renameWorkspace as renameRelayWorkspace,
  revokeWorkspaceInviteLink as revokeRelayWorkspaceInviteLink,
  setWorkspaceMemberRole as setRelayWorkspaceMemberRole,
  updateWorkspace as updateRelayWorkspace,
} from "../relay/org.js";
import { withRequestTimeout } from "../relay/timeout.js";
import { readMachineAccess, renameMachine as renameRelayMachine } from "../relay/permissions.js";
import { reachable } from "../relay/errors.js";
import { machineRosterIsStale } from "../relay/registry.js";
import { effortForMessage } from "../components/effort.js";
import type { DraftLocationReceipt } from "./draftLocations.js";
import { joinHistory } from "../components/transcript/joinHistory.js";
import { hostLanguageTags } from "../i18n/locale.js";
import { replyLanguageForMessage } from "./replyLanguage.js";

/**
 * One machine's whole Providers page, from one reading.
 *
 * `harvest` is `undefined` **only** for a daemon that does not report harvest state at all — an
 * older build. A current daemon that has attempted nothing sends an empty array, which is a
 * different and far more useful fact: it means "no harvest has been tried here", where a vendor
 * present with a non-`ok` outcome means "one was tried and it failed". Collapsing the two is the
 * defect this field exists to fix, so a reader must keep them apart.
 */
/**
 * **What one machine calls itself**, as the daemon's own answer -- the *default* it advertises to
 * every relay, not the name any particular workspace shows.
 *
 * The distinction is the whole feature: `MachineInfo.name` is what a workspace displays and may
 * have overridden, while this is the value underneath it. A settings field that edited the wrong
 * one would look right on the box you are sitting at and rename nothing anywhere else.
 */
/**
 * One machine's Node runtime, from one reading of `machine.node.result`: what the daemon would run
 * a plugin service with, and what it found at each place it looked -- see `NodeRuntimeResolution`.
 */
export interface MachineNodeSnapshot {
  resolution: NodeRuntimeResolutionMsg;
  /** What to send back as `expectedVersion` on the next write. */
  version: string;
  /** A managed download is running on that daemon right now. */
  installing: boolean;
}

/**
 * One machine's computer use, from one reading of `machine.computerUse.result`: the driver its
 * sessions would get, the owner's switch, whether a download is running, and whether a session
 * started now gets it. The store's own type, so a page reads the same thing a broadcast filed.
 */
export type MachineComputerUseSnapshot = ComputerUseSnapshot;

export interface MachineNameSnapshot {
  /** The configured default, or `null` when this machine advertises none. */
  name: string | null;
  /**
   * What the machine would fall back to with nothing configured — the value `cadre login --name`
   * defaults to.
   *
   * Carried so an editor can render the fallback as a placeholder. It is **the machine's** hostname
   * and not the reader's, which on a remote machine is somebody else's box entirely.
   */
  hostname: string;
  /** The compare-and-swap token to send back on the next write. See {@link MachineModelVersion}. */
  version: string;
}

export interface MachineProvidersSnapshot {
  providers: readonly MachineProvider[];
  models: readonly MachineModel[];
  harvest: readonly MachineModelHarvest[] | undefined;
  /** See {@link MachineModelsSnapshot.modelVersions}. */
  modelVersions: readonly MachineModelVersion[] | undefined;
  /**
   * The compare-and-swap tokens for the **auth** half, one per vendor (#419).
   *
   * A separate array from `modelVersions` because they describe different files — `providers.json`
   * and `config.json` — and one token over both would refuse a models edit for a provider write
   * nobody raced. `undefined` only for a daemon built before the field, exactly as `modelVersions`
   * is.
   */
  providerVersions: readonly MachineProviderVersion[] | undefined;
  /** See {@link MachineModelsSnapshot.modelDefaults}. */
  modelDefaults: readonly MachineModelDefault[] | undefined;
}

/**
 * **What one provider endpoint says it serves**, as the answer to a button press (#450).
 *
 * Deliberately *not* folded into {@link MachineProvidersSnapshot}: this is not a fact about the
 * machine, it is a fact about a third party's gateway at one instant, and nothing has been stored
 * when it arrives. A caller that wants to keep these ids writes them with
 * {@link Controller.writeMachineProviders}, under `expectedVersion`, exactly as if a person had
 * typed them.
 *
 * And **not a validity claim in either direction**. `set_model` answers success for an id no vendor
 * serves, and an aggregating proxy may route one it never advertised, so a listed id can still fail
 * at turn time and an unlisted one can still work.
 */
export interface DiscoveredProviderModels {
  vendor: Vendor;
  /** Which profile was asked, so a page with several can attribute the answer. */
  profileId: string;
  /** The URL that was asked, already redacted by the daemon. Never carries a credential. */
  endpoint: string;
  /** The ids the endpoint named, in its order. */
  modelIds: readonly string[];
  /** How many it named before the daemon's cap, so a truncated answer says so. */
  reported: number;
}

/**
 * One machine's model advertisement, and the token that says which edit of it this is.
 *
 * `modelVersions` is `undefined` **only** for a daemon that does not offer the check — one built
 * before #370. A caller with no token sends none, and such a daemon writes unconditionally, which is
 * exactly the behaviour that shipped before the field existed: the older peer loses the refusal, not
 * the write.
 */
export interface MachineModelsSnapshot {
  models: readonly MachineModel[];
  modelVersions: readonly MachineModelVersion[] | undefined;
  /**
   * Which model each vendor starts with on this machine when a spawn names none.
   *
   * `undefined` **only** for a daemon older than the setting; a *present* array that omits a vendor
   * is that vendor saying it has no default here, which is the ordinary state of a machine nobody
   * has configured. See `MachineModelDefaultsField`.
   */
  modelDefaults: readonly MachineModelDefault[] | undefined;
}

/**
 * One machine's whole plugin roster, from one reading of `machine.plugins.result`.
 *
 * Every package the daemon loaded from its two roots (bundled and installed --
 * `crates/cadred/src/plugins/packages.rs::load_roster`), joined against whether each is enabled on
 * this machine, echoed back rather than recomputed here; and beside it, the directories it found
 * and could not load. `broken` is always an array: a daemon that predates the loader sends none,
 * and "none reported" and "none broken" read the same to the Store.
 */
export interface MachinePluginsSnapshot {
  supportsProjectContext?: boolean;
  supportedLevels?: PluginScopeLevelMsg[];
  plugins: readonly MachinePluginStateMsg[];
  broken: readonly MachinePluginBrokenMsg[];
  /**
   * Entries the reader of this roster could not read, beside `broken` for the same reason and always
   * an array for the same reason: "none reported" and "none unreadable" read the same to the Store.
   * Filled by the tolerant reader a client runs on a roster its schema refuses -- see
   * `decodeDaemonEventTolerant` -- so it is empty on every daemon-originated result and on every
   * roster this build could read whole.
   */
  unreadable: readonly MachinePluginUnreadableMsg[];
  /**
   * Plugin ids with an install still running on the machine, as the daemon reports them.
   *
   * Always an array, for `broken`'s reason: a daemon that predates installs sends none, and "none
   * reported" and "nothing installing" mean the same thing to the Store -- whereas `undefined`
   * would have to be told apart from `[]` at every use for a distinction nothing acts on.
   */
  installing: readonly string[];
  /**
   * The package an install put there, as the daemon that installed it named it.
   *
   * `undefined` on every snapshot that is not an install's own reply -- a read, a set-enabled, an
   * uninstall, and the broadcast a *different* window's install produced. So a caller reads it off
   * the promise its own {@link Controller.installMachinePlugin} resolved with, and nowhere else.
   *
   * Optional rather than always-present, unlike `broken` and `installing`: those two are "none
   * reported" collapsing to "none", while here the absence is a real distinction the caller acts on
   * (an older daemon that installs without saying what it installed, versus a result that is not an
   * install's at all -- neither of which has an id to record).
   */
  installed?: PluginInstallOutcomeMsg;
}

/** One plugin's configured settings on a machine: values, and which secrets are set (never their values). */
export interface PluginConfigSnapshot {
  values: Readonly<Record<string, string>>;
  secretsSet: readonly string[];
  /** What the daemon found on its machine for a setting, in the order it would use them (#1384). */
  detected?: Readonly<Record<string, readonly string[]>>;
}

/**
 * The token to send back with the next write of `vendor`, or `undefined` when there is not one.
 *
 * A free function rather than a method on the snapshot so the surfaces that hold one — the Providers
 * page, and anything that reads models directly — cannot disagree about how a vendor is looked up in
 * it. Structurally typed rather than taking `MachineModelVersion[]`, so the models tokens and the
 * provider ones (#419) are looked up by the same three lines: two implementations of "find the row
 * for this vendor" is exactly the drift a shared token shape exists to avoid.
 */
export function versionFor(
  versions: readonly { readonly vendor: Vendor; readonly version: string }[] | undefined,
  vendor: Vendor,
): string | undefined {
  return versions?.find((entry) => entry.vendor === vendor)?.version;
}

/**
 * What a draft's `/` line asked for, run once the spawn it rode has a session. See
 * {@link Controller.spawnTo}. The four verbs that *need* a session and can wait for one; `/model`
 * changes the draft itself and never reaches here, and the surfaces are refused in a draft.
 */
export type FirstIntent =
  | { kind: "goal"; objective: string }
  | { kind: "goalStatus"; status: "active" | "paused" | "cleared" }
  | { kind: "loop"; prompt: string; schedule: LoopSchedule }
  | { kind: "loopStatus"; status: "active" | "paused" | "cleared" };

/**
 * A draft chat's first message, as {@link Controller.spawnTo} takes it.
 *
 * **An object rather than a bare string, so the origin has somewhere to go** (#1110). This path is
 * `sendInput` reached from a different direction, and it is the same shape that failed for
 * `host.sendImage`: a `string` parameter has no channel for a plugin's attribution, so the day a
 * plugin gains a "start a chat and ask X" gesture the turn would be recorded as the person's — with
 * nothing at the call site having had the opportunity to say otherwise. Handing the text over as a
 * named shape means a caller *sees* the field, and a future one that means to attribute cannot miss
 * that it did not.
 *
 * **Latent today**: nothing under `plugins/` or the workbench calls `spawnTo`, so no turn is
 * misattributed right now. It is fixed rather than filed because the fix is the shape, and a shape
 * is cheapest to change before the second caller exists — which is the whole lesson of #1110.
 */
export interface FirstMessage {
  text: string;
  /** Reasoning effort explicitly chosen in the draft composer. */
  effort?: string;
  /**
   * The plugin that asked for this turn, when one did — see `SessionInput.pluginOrigin`.
   *
   * Built by whoever dispatched the spawn, from the bridge's own identity, exactly as
   * `hostInstall.ts`'s `sendPluginTurn` builds it for the composer path. A human draft leaves it
   * absent, which is every caller today.
   */
  pluginOrigin?: PluginTurnOrigin;
}

/** What {@link Controller.branchSession} is asked for. */
export interface BranchRequest {
  sourceSessionId: string;
  /** The message branched from. Absent means the latest: the whole conversation. */
  at?: BranchPoint;
  vendor: Vendor;
  model?: string;
  /** The machine the new session runs on. */
  machineId: string;
  /** The folder it runs in. Absent means the source's own (same machine only). */
  cwd?: string;
  /** Sent as its first message. */
  followUp?: string;
  /** A frozen export, including for same-machine provider handovers. */
  seed?: SessionBranchExportResultMsg["seed"];
  requestId?: string;
  focus?: boolean;
  deferInput?: boolean;
  providerSwitch?: boolean;
  rewindRequestId?: string;
}

export class BranchPendingError extends Error {}

export interface Controller {
  readonly replyCommands?: ReplyCommandClient;
  connect(): Promise<void>;
  connectRelay(machineId: string): Promise<void>;
  connectRelayFanout(): Promise<void>;
  /**
   * Dial **the context that is active**, in whatever shape that context connects.
   *
   * What a Connect button means. `connect()` is the *local* dial specifically, and
   * the retired `ConnectionBar` header called it from every context - so pressing Connect in a relay
   * workspace
   * opened a socket to `daemonUrl`, let the relay pool go, and left the relay context reporting
   * "connected" over a local daemon's sessions (§7.2 of the local-mode UX spec).
   *
   * Not `switchContext(active)`, which §7.2 suggests: a switch **tears the connection down
   * first**, and that teardown clears the pending re-attach sets and the pty
   * state. Those exist precisely to survive a drop, and the Connect button is on screen exactly
   * when the connection is down - so routing it through a switch would silently turn a local
   * reconnect into "every open session panel stays on screen and is never re-attached". This
   * picks the dial without the teardown, which is what leaves local mode identical to today.
   */
  connectActive(): Promise<void>;
  /**
   * Replace the current connection with a fresh one of the **same shape**.
   *
   * For settings that are read when a transport is constructed and never again - `relayOnly`, which
   * becomes `iceTransportPolicy: "relay"` on every peer connection the transport builds. Changing one
   * of those on a live session does nothing until the transport is rebuilt, so a caller that means
   * "apply this now" has to say so, out loud, to the user first.
   *
   * Redials whatever succeeded last (`connectLocal`, `connectRelay(machineId)` or the fan-out pool)
   * rather than picking a path, so a client on a single-machine relay connection does not silently
   * become a fan-out one. A no-op when nothing has ever connected: there is no shape to restore.
   */
  reconnect(): Promise<void>;
  /**
   * Ask `GET /machines/access` again for the active relay context.
   *
   * The one surface that offers this is machine settings, which locks itself when the answer never
   * landed. A lock with no way out is a dead end, and the fetch has no retry of its own on purpose
   * (see `refreshMachineAccess`) -- so the page that is inconvenienced by the missing answer is the
   * thing that asks for it again.
   *
   * A no-op in a local context, which has no relay to ask and is never locked for want of one.
   */
  refreshMachineAccess(): Promise<void>;
  /** Populate saved relay contexts so the rail can show their workspaces before a relay is selected. */
  preloadRelayWorkspaces?(): Promise<void>;
  disconnect(): Promise<void>;
  switchContext(scope: ActiveScope): Promise<void>;
  disconnectContext(contextId: string): Promise<void>;
  /**
   * Spawn by `cwd`, with `args` the caller's own - `SpawnArgs` fields such as `mode` and `cols`/`rows`,
   * which decide whether the session is born with a terminal (§7.1). Defaults to `{}`, which is what
   * this method always sent and what leaves the daemon on its by-vendor adapter resolution.
   */
  spawn(machineId: string, vendor: Vendor, cwd: string, args?: Record<string, unknown>): void;
  /**
   * `firstMessage` is the composer-first half of a draft chat (design 2026-08-21 §3.6).
   *
   * `SpawnArgs` has no initial-prompt field and the daemon has no pending-input queue, so a chat
   * created from a draft cannot carry its message with it. It is held here against the spawn's
   * `requestId` instead and sent through the ordinary {@link Controller.sendInput} the moment the
   * `created` answering *that* request arrives. Passed **in** rather than registered by a second call
   * afterwards, because a direct daemon connection dispatches synchronously: `engine.send` can deliver
   * `created` before it returns, so a caller registering the text after the spawn would already have
   * missed it.
   *
   * `firstIntent` is the same idea for a draft whose line was a CADRE command (`/goal ship it`):
   * held against the same `requestId`, run on the same `created`, with the same awakening guard and
   * the same retirement — and never sent as text, because a CADRE command handed to the agent is the
   * two-engines failure the goal/loop design §11 exists to prevent. A draft passes one or the other.
   *
   * `firstMessage` is a {@link FirstMessage} rather than a bare string so that a turn a *plugin*
   * started has somewhere to carry its attribution — see that type for why the shape is the fix and
   * not the argument (#1110).
   */
  spawnTo(
    target: SpawnTargetMsg,
    vendor: Vendor,
    args: Record<string, unknown>,
    machineId?: string,
    firstMessage?: FirstMessage,
    firstIntent?: FirstIntent,
    draftLocation?: DraftLocationReceipt,
  ): void;
  openSession(sessionId: string): void;
  /**
   * "Branch in new chat" (#1027): start a new session carrying `sourceSessionId`'s conversation up
   * to `at` (absent: all of it), on the named vendor, model, machine and folder.
   *
   * Resolves with the new session's id once the daemon has created it — and the new chat is opened,
   * exactly as a spawn's is — or rejects with the daemon's reason. A branch to **another machine**
   * is two round trips: the source machine renders the conversation (`session.branchExport`, under
   * the caller's read right there), and the target starts it (`session.branch` with that seed, under
   * the caller's spawn right there). Nothing is granted that either machine would not grant alone.
   */
  branchSession(request: BranchRequest): Promise<string>;
  exportBranch(request: BranchRequest): Promise<NonNullable<SessionBranchExportResultMsg["seed"]>>;
  rewindSession(request: Omit<SessionRewindMsg, "type" | "machineId"> & { machineId?: string }): Promise<SessionRewindResultMsg>;
  resumeSession(sessionId: string): void;
  renameSession(sessionId: string, name: string): void;
  /**
   * Declare a conversation finished, or take that back.
   *
   * **Fire-and-forget, like {@link Controller.renameSession} and for the same reasons.** There is no
   * result event to correlate a promise against: the daemon answers a *successful* `session.setDone`
   * by re-broadcasting the whole `SessionSummary` through `emit_lifecycle`, which every viewer gets
   * and which is not this caller's answer to anything, and it answers a refusal with an ordinary
   * `session.event` error - the channel the transcript already renders. Wrapping that in a promise
   * would mean inventing a deadline for a command whose only failure mode already has a surface.
   *
   * **States the value rather than toggling**, because it crosses a relay and a retried toggle flips
   * twice (protocol §D5). Sending `done: true` twice is the same as sending it once.
   *
   * The boolean is **"it left this client"**, never "the daemon agreed", and it exists for one
   * caller: the undo affordance (§D8) must not offer to reverse something that never went anywhere.
   * A non-delivery also writes the usual `SendFailureNotice` for the session.
   */
  setSessionDone(sessionId: string, done: boolean): boolean;
  /**
   * Copy a dead session's vendor transcript into the local transcript vault (durability layers 2–3)
   * so the vendor's cleanup sweep cannot delete it (#998 §3 / #373).
   */
  keepTranscriptCopy(sessionId: string): boolean;
  /**
   * Pause, resume or clear the session's loop.
   *
   * **States the target status** rather than naming an action, for the reason `setSessionDone` does:
   * it crosses a relay, and a retried pause/resume toggle lands on the opposite of what was asked.
   *
   * Fire-and-forget for the same reason too — the daemon answers success by publishing a `loop`
   * event every viewer gets, and a refusal (a resume while another process holds the session)
   * through the ordinary session-error channel the transcript already renders.
   */
  setLoopStatus(sessionId: string, status: "active" | "paused" | "cleared"): boolean;
  /**
   * Set the session's standing objective — what `/goal <condition>` produces.
   *
   * **The composer parses this and the daemon runs it; the vendor never sees the text.** Forwarding
   * `/goal` would start the vendor's own continuation engine beside CADRE's, giving one session two
   * loops with no idea of each other — the failure the goal/loop design §11 exists to prevent, and
   * the one the GUI has been walking into since there was no client-side parse at all.
   *
   * Replaces whatever goal was set, which is what both vendor CLIs do: a session pursuing two
   * conditions has no defined stopping point.
   */
  setGoal(sessionId: string, objective: string): boolean;
  /** Pause, resume or clear the goal. States the target status, as {@link setLoopStatus} does. */
  setGoalStatus(sessionId: string, status: "active" | "paused" | "cleared"): boolean;
  /**
   * Set the session's loop — `/loop <interval> <prompt>`, or `/loop <prompt>` to let the agent pace
   * itself. Replaces any existing loop, and never reaches the vendor, for {@link setGoal}'s reasons.
   */
  setLoop(sessionId: string, prompt: string, schedule: LoopSchedule): boolean;
  /** Re-read external occupancy without starting or stopping an agent. */
  recheckSession(sessionId: string): void;
  attach(sessionId: string): void;
  detach(sessionId: string): void;
  /**
   * `mentions` is what decides whether the agent ever sees this message.
   *
   * Optional so the ~30 existing call sites keep meaning what they meant. Only what a picker chose
   * belongs here: the daemon does not parse `@name` out of `text`, deliberately, so an address like
   * `ops@example.com` can never silently withhold somebody's message.
   */
  sendInput(sessionId: string, text: string, mentions?: readonly MentionRef[], pluginOrigin?: { pluginId: string; contributionId?: string; name?: string }, recoveredPreferences?: { effort?: string; replyLanguage?: string }): void;
  /**
   * Withdraw one of **your own** queued messages. Silent when it has already gone — a `remove`
   * races the flush that would have delivered it, and the loser of that race is asking for
   * something that has already happened.
   */
  removeQueued(sessionId: string, queuedId: string): void;
  /** Withdraw everything **you** have queued on this session. */
  clearQueued(sessionId: string): void;
  /**
   * Send the queue now: the daemon stops the turn in progress and then delivers it.
   *
   * The same gesture Claude binds to Enter on an empty composer and Codex to Esc. Deliberately not
   * folded into {@link Controller.interrupt}: in a shared session one person's Stop must not fire
   * another person's queued message.
   */
  flushQueued(sessionId: string): void;
  /** 立即引导: hand one of **your own** waiting messages to the running turn now (#1443). */
  steerQueued(sessionId: string, queuedId: string): void;
  /** 等这一轮结束再发: take your own steering message back to wait for the turn's end (#1443). */
  deferQueued(sessionId: string, queuedId: string): void;
  /**
   * Subscribe to a session's **terminal bytes** (§7.2) and return the unsubscribe.
   *
   * Separate from {@link Controller.attach} because the two streams are separate on the wire and for
   * a reason: `pty.output` is only sent to connections that asked, so a chat-only view is not made
   * to carry a TUI's redraws. The frames are handed straight to the caller and **never written to
   * the store** - invariant I4 keeps PTY bytes out of the normalized log, and a zustand write per
   * output chunk would put a React render on every redraw of the agent's screen.
   */
  ptyAttach(sessionId: string, listener: (frame: PtySnapshotMsg | PtyOutputMsg) => void): () => void;
  /**
   * Ask for a fresh snapshot on an existing subscription - what a client does when it sees a gap in
   * `pty.output.seq`, since the byte channel has no `fromSeq` to resume from. Re-attaching is
   * idempotent on the daemon (`PtyBridge.attach` is keyed by connection), so this costs one snapshot
   * and does not disturb the subscription.
   */
  ptyResync(sessionId: string): void;
  /** Keystrokes for a session's terminal. `dataB64` is base64 of the raw bytes. */
  sendPtyInput(sessionId: string, dataB64: string): void;
  /**
   * Fit a session's terminal to the pane driving it.
   *
   * **Not a rebind**, which is the whole of the change it belongs to: this reaches `child.resize`
   * and costs a `SIGWINCH`, where the size used to be a property of the binding and moving it
   * restarted the agent. Who may is the daemon's decision (never an observer; the turn lease must be
   * free or theirs), and a refusal is silent - the screen simply stays as it is, which the caller
   * can already see. Callers still apply the same rule before sending, so the ordinary case is not a
   * message the daemon throws away.
   */
  resizePty(sessionId: string, cols: number, rows: number): void;
  /**
   * Move a conversation into `pty` mode: the T1 rebind that **restarts the agent process** (§4.1).
   *
   * `acceptTier: "T1"` is not a formality. The daemon computes the real tier and refuses anything
   * above what the caller consented to, so sending it is the client asserting the user asked for
   * this. Asking for the terminal view *is* that request, so the switch sends it - what was dropped
   * is the confirmation dialog in front of it, not the tier the daemon checks.
   *
   * `size` is the geometry the child is **born** at, and callers now leave it off: the terminal
   * fits itself to the pane on its first measurement ({@link resizePty}). It is kept for a caller
   * that genuinely knows one in advance.
   */
  enterPtyMode(sessionId: string, size?: { cols: number; rows: number }): void;
  /**
   * Stop the turn in progress without ending the session — the `Stop` button and Esc in the
   * activity strip.
   *
   * Nothing here is optimistic. The strip clears when the daemon publishes the settle
   * (`state_update { state: "idle", stopReason: "cancelled" }`), never on the click, because an
   * adapter whose interrupt does not take would otherwise leave a pane claiming a turn had stopped
   * while its output went on arriving.
   */
  interrupt(sessionId: string): void;
  /**
   * Ask the vendor for a session's MCP roster again — the refresh control in the MCP column.
   *
   * A **re-query, not a reconnect**: it reports where the servers stand, and a server that failed
   * to start is still failed afterwards. Only `codex` can be asked at all
   * ({@link vendorCanRequeryMcp}), which the panel checks before drawing the control rather than
   * discovering from a refusal — the daemon's answer arrives as a transcript error, not as a
   * resolved promise, so a button that learns from the refusal is a button that looks broken.
   *
   * Nothing here is optimistic, for the reason {@link interrupt} gives: the roster moves when the
   * daemon publishes an `mcp_status`, never on the click.
   */
  refreshMcp(sessionId: string): void;
  contextControl(sessionId: string, action: SessionContextMsg["action"]): Promise<SessionContextResultMsg>;
  /**
   * Stop one subagent of a session (`session.subagent.stop`) - the Stop in a subagent tab's header.
   * Not optimistic: the agent's next `subagent` event saying `cancelled` is the answer, and a
   * refusal (an observer, a vendor that cannot) comes back as the session's error.
   */
  stopSubagent(sessionId: string, subagentId: string): void;
  /** Move a foreground subagent to the background (`session.subagent.background`), by its spawn call. */
  backgroundSubagent(sessionId: string, toolCallId: string): void;
  /**
   * Send a direct user message to one subagent (`session.subagent.input`), addressed through its
   * parent session (#999). Only offered when the adapter's live report advertises `canInput: true`.
   */
  sendSubagentInput(sessionId: string, subagentId: string, text: string): void;
  /** Grant `sessionId` read or write peer access to `targetSessionId` (#2063). */
  grantSessionPeer?(sessionId: string, targetSessionId: string, access: SessionPeerAccess): void;
  /** Revoke `sessionId`'s peer access to `targetSessionId` (#2063). */
  revokeSessionPeer?(sessionId: string, targetSessionId: string): void;
  /**
   * Send a fire-and-forget session-to-session fork (default) or write command (#2063) and wait for
   * the daemon's correlated `session.peer.result`.
   */
  sendSessionPeer?(
    sessionId: string,
    targetSessionId: string,
    text: string,
    options?: { mode?: SessionPeerMode; cwd?: string },
  ): Promise<SessionPeerResultMsg>;
  /**
   * Restart the agent process on the binding it already has, resuming the conversation — what the
   * MCP column offers where a re-query is impossible, because starting the CLI again is the only
   * thing that reconnects a failed MCP server.
   *
   * `restart: true` with `acceptTier: "T1"`, and both halves are load-bearing. The flag exists
   * because a rebind that changes nothing is priced `null` and does nothing, so a restart cannot be
   * expressed by sending a binding back to itself. The tier is the client asserting that the user
   * was told the agent restarts — the daemon computes the real tier and refuses anything above what
   * the caller consented to, so this must not be sent without a confirmation in front of it.
   *
   * Deliberately not `interrupt: true`: a rebind requires idle, and stopping a turn somebody is
   * waiting on is a second destructive act that needs its own consent. The daemon refuses with a
   * reason the transcript shows.
   */
  restartAgent(sessionId: string): void;
  /** Restart a session on another configured provider instance of the same base vendor. */
  switchProvider?(sessionId: string, profileId: string): void;
  /**
   * Change the model a live conversation uses, in place — the composer's model picker.
   *
   * `session.setModel` and not `session.rebind`, and that is the whole reason this is one line: the
   * command exists precisely so a model picker needs no tier machinery. The daemon turns it into a
   * `T0` rebind with `acceptTier: "T0"`, so a vendor that cannot change in place is **refused**
   * rather than quietly restarted, and a model that is already the current one is a no-op the daemon
   * performs silently (`rebind_tier` answers `None`), which is what makes a picker re-asserting its
   * own state safe.
   *
   * Nothing here is optimistic. The trigger keeps showing the model the daemon last reported, and it
   * moves when the daemon says so — `binding_changed` updates the summary and leaves one line in the
   * transcript naming what answers now: `Switched model to X` for this command's own T0 rebind, and a
   * mode change or a restart says which of those it was instead. A picker that jumped on the click
   * would show a model the agent is not using for exactly the cases the daemon refuses: a turn still
   * in flight, or an observer.
   */
  setModel(sessionId: string, model: string): void;
  /**
   * Switch model via a T1 `session.rebind { to: { model }, acceptTier: "T1" }` on vendors that
   * must restart the agent process to change model (Codex, Gemini) (#998 §2).
   */
  rebindModel(sessionId: string, model: string): void;
  /**
   * Change how much of the approval gate is off, on a live conversation.
   *
   * `session.setPermissionMode`, a sibling front door to `setModel` above and one line for the same
   * reason: the change is always `T0`, so no tier machinery reaches this far.
   *
   * **Not optimistic, and here that is a safety property rather than a correctness one.** The pill
   * keeps showing the mode the daemon last reported and moves when the daemon says so, over
   * `binding_changed` and the summary. A pill that jumped on the click would draw "no approvals"
   * across a session the daemon had just refused to unlock — an observer, a collaborator asking for
   * `bypass`, a vendor with no plan mode — which is the one direction this control must never be
   * wrong in.
   */
  setPermissionMode(sessionId: string, mode: PermissionMode): void;
  decide(sessionId: string, requestId: string, decision: "allow" | "deny"): void;
  /**
   * Answer — or deliberately skip — an `agent_question`.
   *
   * Separate from {@link decide} rather than a richer decision, because the daemon's two handlers
   * are separate for a reason a client must not paper over: an answer is not a permission, and it
   * is authorized differently (`write`, without the turn lease).
   *
   * **Not optimistic.** The card waits for `question_answered`, as the permission bar waits for
   * `approval_resolved`: a refused answer — stale id, unauthorized, adapter error — must leave the
   * question answerable rather than showing a selection the agent never received.
   */
  answerQuestion(sessionId: string, requestId: string, answer: QuestionAnswerInput): void;
  /**
   * @param force proceed even though it takes an **unexpired** lease from somebody who has not
   * finished with it. Only ever passed from a confirmation the user actually gave — the daemon
   * refuses without it, and that refusal is what stops a one-click interruption.
   * @param kill end an occupying process **forcibly** if it will not stop when asked. Only ever
   * passed from the force-stop confirmation, which warns that the process is ended mid-write.
   *
   * While a take-over of an `occupied` session is stopping its process this is a no-op, from any
   * pane: one stop per session at a time (see `TakeoverStop`).
   */
  takeover(sessionId: string, force?: boolean, kill?: boolean): void;
  grantRole(sessionId: string, userId: string, role: Role): void;
  acquireTurn(sessionId: string): void;
  releaseTurn(sessionId: string): void;
  addProject(machineId: string, path: string): void;
  removeProject(projectId: string): void;
  /**
   * {@link removeProject}, **answered**: resolves once the daemon announces the project `removed`, and
   * rejects when the frame could not be sent, the machine left, or nothing came back in time.
   *
   * For a caller whose *next* write depends on this one having landed. The daemon spawns a task per
   * project command (`cadred`'s `host.rs`), so a `project.remove` and a `project.add` sent back to back
   * may run in either order -- and for an unfile (remove, then re-add with no parent) the wrong order
   * is the add answering "already registered" and the remove then forgetting the folder outright.
   * `project.remove` carries no `requestId`, so the answer is the broadcast `removed` for the id; that
   * is unambiguous because a project id is removed at most once.
   */
  removeDaemonProject(projectId: string): Promise<void>;
  reconnectProject(projectId: string): void;
  listProjects(): void;
  /** List a project's worktrees. `sizes` also measures each idle one (#1385) — a walk of its tree. */
  listWorktrees(projectId: string, opts?: { sizes?: boolean }): void;
  /**
   * Cut a linked worktree, and answer with it — or **reject with the daemon's own sentence**.
   *
   * Awaited rather than fire-and-forget so a form can show "a branch named `x` already exists" in the
   * dialog that asked (#1138). The daemon echoes the id this mints on the `worktree.lifecycle` that
   * answers it and on the `session.event{vcs}` refusal that declines it, so a failure here is *this*
   * request's failure and not an unrelated one's.
   */
  createWorktree(projectId: string, ref: string, base?: string): Promise<WorktreeInfo>;
  /**
   * Remove a linked worktree. `deleteRef` also deletes its branch; `force` removes a checkout with
   * uncommitted changes, which are then gone. Rejects with the daemon's reason — a live session in
   * it, or a dirty checkout without `force`.
   */
  removeWorktree(worktreeId: string, deleteRef?: boolean, force?: boolean, opts?: { onlyIfIdle?: boolean }): Promise<WorktreeInfo>;
  mergeWorktree(worktreeId: string, into?: string): void;
  openReview(worktreeId: string): void;
  browseRoots(machineId: string, opts?: { signal?: AbortSignal }): Promise<{ home: string; roots: { name: string; path: string }[]; separator: string; scoped?: boolean }>;
  /**
   * Hand a file to a machine's own desktop: `reveal` shows it in the file manager, `open` opens it
   * with the default program (#1378). Only a daemon reached over its local socket accepts it, and
   * only for a file inside a project, a worktree or `sessionId`'s directory. Rejects with an
   * `FsRequestError` whose `denied` is `executable` when opening would run the file and
   * `allowExecutable` was not set.
   */
  openNative(
    machineId: string,
    path: string,
    opts: { action: "reveal" | "open"; sessionId?: string; allowExecutable?: boolean },
  ): Promise<void>;
  browseDir(machineId: string, path: string, opts?: { signal?: AbortSignal; stat?: boolean }): Promise<{ machineId: string; path: string; parent: string | null; entries: FsEntry[]; truncated?: boolean }>;
  /**
   * Create a directory on a machine, parents included.
   *
   * Beside the two `browse` methods rather than folded into them because it is the first
   * *write* on this surface: browsing needs `observer`, and this needs `collaborator` or
   * better (`cadre-fs/src/authorizer.rs`). The default is mkdir -p semantics. Pass recursive: false when an operation must exclusively create a
   * fresh destination and refuse existing directories.
   */
  makeDir(machineId: string, path: string, opts?: { signal?: AbortSignal; recursive?: boolean }): Promise<void>;
  /**
   * Write a whole file to a machine, as bytes.
   *
   * `Uint8Array`, never a string: the content this exists for is images, and base64 in a JSON
   * frame costs about 2.6x what the binary `FS_WRITE_CHUNK` path costs (measured at 10 MiB).
   * `DaemonFsClient` does the chunking; the ceiling is the daemon's 64 MiB.
   */
  writeFile(
    machineId: string,
    path: string,
    bytes: Uint8Array,
    opts?: { signal?: AbortSignal; create?: boolean; overwrite?: boolean },
  ): Promise<void>;
  /**
   * Search conversation history across machines.
   *
   * On the controller rather than in the search panel because the panel is React and this is a
   * correlator with a lifetime: one `requestId` map and one set of deadlines belong to the
   * connection, not to whichever component happens to be mounted. It is also the seam a scenario
   * needs - the mock transport answers `session.search` like any other command, so the pane is
   * screenshot-able with no daemon and no injected fake.
   *
   * Resolves even when every machine failed; a machine's failure is a row in
   * `SearchProgress.coverage`, because a partial answer that reads as a complete one is the one
   * outcome this feature must never produce.
   */
  searchSessions(
    machineIds: readonly string[],
    query: SearchQuery,
    opts?: SearchRunOptions,
  ): Promise<SearchProgress>;
  /**
   * Register `path` on `machineId` and answer with the project that holds it.
   *
   * With `parentProjectId`, also file the folder under that project -- the local workspace's "add
   * folder to project" (#914) -- moving it out of whichever project held it. Without, a folder that is
   * already filed stays where it is.
   */
  addDaemonProject(
    machineId: string,
    path: string,
    parentProjectId?: string,
  ): Promise<{ projectId: string; path: string; parentProjectId?: string }>;
  /**
   * One machine's whole model advertisement: the vendor-harvested entries and the user-added ids
   * together, exactly as `MachineModel.source` distinguishes them.
   *
   * A command rather than a read of the roster, and the redundancy is deliberate -- see
   * `MachineModelsReadCmd`. The roster's `models` is a boot-time snapshot that arrives once per
   * connection; this is the read half of a setting somebody is editing, so it has to be askable
   * again after a write, and it has to work over a relay where `daemon.info` is never answered.
   *
   * Rejects rather than hanging: a daemon older than the command drops what it cannot parse and
   * answers nothing at all, so the only thing that distinguishes "not supported here" from "slow" is
   * the timeout.
   */
  readMachineModels(machineId: string): Promise<MachineModelsSnapshot>;
  /**
   * Read one machine's configured default name.
   *
   * Rejects rather than hanging when the daemon predates the command, for the reason
   * {@link readMachineModels} gives: it drops what it cannot parse and answers nothing, so the
   * timeout is the only thing that distinguishes "not supported here" from "slow".
   */
  readMachineName(machineId: string): Promise<MachineNameSnapshot>;
  /**
   * Ask one machine which of these folders are worth offering as a project (#1382): which `project.add`
   * would refuse, and which are temporary, CADRE's own, the system's, a scratch folder, or gone. One
   * verdict per path, in the order asked. Read-only.
   *
   * Rejects on a daemon that predates the command, for the reason {@link readMachineModels} gives;
   * the import page reads that as "no verdicts".
   */
  inspectProject(machineId: string, path: string): Promise<ProjectInspectResultMsg>;
  vetFolders(machineId: string, paths: readonly string[]): Promise<FolderVerdictMsg[]>;
  /**
   * Ask one machine what is wrong with its agents' setup that only it can see (#1380): MCP servers
   * nothing answers on, keys Codex ignores, a `notify` program that is gone, proxy and base-URL
   * variables naming dead addresses, catalogue models the endpoint does not serve. Read-only, and
   * owner-only over a relay. Rejects on a daemon that predates the command; Home reads that as
   * "no issues from the machine".
   */
  checkMachineEnvironment(machineId: string): Promise<EnvironmentIssueMsg[]>;
  /**
   * Make one vendor-file edit the check proposed, after the person confirmed it. The daemon backs
   * the file up first and answers with the backup and an undo token. Rejects with the daemon's
   * sentence when it refuses (the file changed since, or the caller is not the owner).
   */
  fixMachineEnvironment(machineId: string, edit: ConfigEditRequestMsg, expectedBefore: string | null): Promise<MachineEnvironmentFixResultMsg>;
  /** Put a fix's backup back. See `machine.environment.undo`. */
  undoMachineEnvironment(machineId: string, undo: EnvironmentUndoMsg): Promise<MachineEnvironmentFixResultMsg>;
  /**
   * Set or clear one machine's default name, and return the state after the write.
   *
   * `null` clears the setting, which stops the machine steering its name rather than putting every
   * workspace back to its hostname — see the daemon's `machine_name` module for why absence has to
   * mean that.
   *
   * `expectedVersion` is the token from the read this edit was computed from. Omitting it writes
   * unconditionally; sending a stale one is refused *unless* the write would change nothing, so a
   * relay redelivery is idempotent rather than a spurious conflict.
   */
  writeMachineName(machineId: string, name: string | null, expectedVersion?: string): Promise<MachineNameSnapshot>;
  /**
   * Read which Node one machine's daemon would run a plugin service with, and what else it can see.
   * Rejects rather than hanging on a daemon that predates the command, as {@link readMachineName}.
   */
  readMachineNode(machineId: string): Promise<MachineNodeSnapshot>;
  /**
   * Set or clear the explicit Node path on one machine, and return the resolution after the write.
   * `null` clears it and the daemon goes back to finding one. `expectedVersion` as
   * {@link writeMachineName}.
   */
  writeMachineNode(machineId: string, path: string | null, expectedVersion?: string): Promise<MachineNodeSnapshot>;
  /**
   * Ask one machine's daemon to download and install the managed Node, and return the resolution
   * once it has. Its own deadline ({@link ControllerOptions.installTimeoutMs}): this is a download,
   * not a file read.
   */
  installMachineNode(machineId: string): Promise<MachineNodeSnapshot>;
  /** Read one machine's computer use. Rejects rather than hanging on a daemon that predates it. */
  readMachineComputerUse(machineId: string): Promise<MachineComputerUseSnapshot>;
  /** Turn computer use on or off for the sessions one machine starts from now on. Owner only. */
  writeMachineComputerUse(machineId: string, enabled: boolean): Promise<MachineComputerUseSnapshot>;
  /**
   * Download and install the pinned computer-use driver on one machine. Its own deadline, as
   * {@link installMachineNode}: a download of tens of megabytes.
   */
  installMachineComputerUse(machineId: string): Promise<MachineComputerUseSnapshot>;
  /** Ask one machine's operating system for the driver's permissions (macOS). Owner only. */
  grantMachineComputerUse(machineId: string): Promise<MachineComputerUseSnapshot>;
  /** Restart Codex's shared app-server daemon using this machine's configured Codex CLI. */
  restartMachineCodexDaemon(machineId: string): Promise<void>;
  /**
   * What updating `vendor`'s CLI on this machine would do: the command, every running process of
   * it that will be closed (CADRE's own and the rest), and how many CADRE chats will be stopped.
   * Changes nothing. Rejects with the daemon's sentence when it refuses (not the owner, no update
   * command, no CLI found).
   */
  planProviderCliUpdate(machineId: string, vendor: Vendor): Promise<MachineProviderCliPlanMsg>;
  /**
   * Run the update `plan` describes -- the one the person confirmed. The daemon stops CADRE's chats
   * for the vendor, closes **only the processes in that plan** (each while its pid, executable and
   * start time still match), and runs the plan's command; it refuses if the command has changed
   * since. Resolves once the update has finished; rejects with why it failed.
   */
  updateProviderCli(
    machineId: string,
    plan: MachineProviderCliPlanMsg,
    /** Each chunk of the update command's output as it arrives, in order, before the promise settles. */
    onOutput?: (text: string) => void,
  ): Promise<MachineProviderCliUpdatedMsg>;
  /**
   * Read one machine's prompt-enhancement settings (#1001) and whether it can run one now. Also
   * records the answer on the machine row, which is what the composer's Enhance action reads.
   */
  readPromptEnhancement(machineId: string): Promise<PromptEnhancementSnapshot>;
  /**
   * Replace one machine's prompt-enhancement settings. Owner only: the daemon refuses anyone else,
   * and the refusal rejects this promise. `expectedVersion` as {@link writeMachineName}.
   */
  writePromptEnhancement(
    machineId: string,
    settings: PromptEnhancementSettingsMsg,
    expectedVersion?: string,
  ): Promise<PromptEnhancementSnapshot>;
  /**
   * Ask a machine to rewrite `draft` into a better prompt, on its own vendor CLI. Resolves with the
   * daemon's `prompt.enhance.result` -- an `error` outcome included, which is an answer rather than a
   * failure -- and rejects only when nothing answered.
   *
   * Aborting `signal` sends `prompt.enhance.cancel` and resolves at once with a `cancelled` outcome;
   * the daemon stops the vendor turn, and a late answer is ignored.
   */
  enhancePrompt(
    machineId: string,
    draft: string,
    options?: { context?: string; signal?: AbortSignal; purpose?: "plan" | "idea"; expectedSettingsVersion?: string },
  ): Promise<PromptEnhanceResultMsg>;
  /**
   * Ask a machine to harvest its vendors' model lists again, **starting a vendor process to do it**,
   * and return the state afterwards.
   *
   * The one method here that costs a process, and the reason is that the memo cannot be waited out.
   * A model list is harvested from a session's own handshake and keyed on the vendor executable's
   * size and mtime, so a `claude` that updates itself *correctly* invalidates its own entry — and
   * nothing refills it until the next session runs. A reader who has just upgraded and opened this
   * page is looking at the built-in floor with no way to ask for better.
   *
   * `vendor` omitted harvests every vendor the machine has an adapter for, which is what a page
   * recovering from an upgrade wants: it cannot know which vendor went stale until it has asked.
   *
   * Resolves with the same snapshot {@link readMachineModels} returns, so a caller needs no second
   * round trip. Rejects on the daemon's refusal (a build with no way to re-harvest) and on
   * {@link ControllerOptions.modelRefreshTimeoutMs}.
   */
  refreshMachineModels(machineId: string, vendor?: Vendor): Promise<MachineModelsSnapshot>;
  /**
   * Replace the user-added ids for one vendor on one machine, and return the state after the write.
   *
   * **A whole-list replace**, because that is the command's shape and not an accident of this
   * signature: `~/.cadre/config.json` is hand-editable, so an incremental add could only reason about
   * a list it did not last write, and a replace is idempotent across a relay retry. A caller removing
   * one id therefore sends the other ones back.
   *
   * `expectedVersion` is what makes the replace *conditional* rather than incremental (#370): pass
   * the token that came beside the list this replace was computed from — `versionFor(snapshot
   * .modelVersions, vendor)` — and the daemon refuses instead of overwriting a list somebody else
   * has moved. **The rejection is the point**, so a caller must show it and re-read rather than
   * retrying with the same token; retrying an unchanged write is safe, retrying a changed one is
   * asking to lose the other edit after all.
   *
   * Omitting it writes unconditionally, which is what a caller with no token from an older daemon
   * has to do.
   *
   * The resolved value is the daemon's own answer rather than the caller's `ids`, so two clients
   * editing one machine converge on what the daemon holds -- and so a vendor id the daemon dropped
   * from the custom list (because the vendor already reported it) is not shown as custom here.
   */
  writeMachineModels(
    machineId: string,
    vendor: Vendor,
    /**
     * The complete set of user-added models for `vendor`. An empty array removes them all.
     *
     * **Models rather than ids**, because a custom row now carries a name — see
     * {@link CustomModelInput}. The command is sent with `ids` beside them, derived from this list,
     * so a daemon older than the `models` field stores exactly what it always did.
     */
    models: readonly CustomModelInput[],
    expectedVersion?: string,
    /**
     * The model this machine should start `vendor` with when a spawn names none.
     *
     * **Three states, and `undefined` is the one that changes nothing**: absent keeps whatever is
     * stored, `""` clears it, anything else sets it. That is the command's own shape — and it has
     * to be, because `ids` is a whole-list replace and every caller that does not care about the
     * default sends exactly `undefined`. If absence cleared, adding one id would discard it.
     *
     * It is covered by the *same* `expectedVersion`: the token is a digest of the whole `models`
     * section, so two people setting different defaults refuse each other exactly as two people
     * adding different ids do.
     */
    defaultModel?: string,
  ): Promise<MachineModelsSnapshot>;
  /**
   * Everything the machine-settings **Providers** page renders, in one round trip.
   *
   * A separate method from {@link readMachineModels} rather than a widening of it, because the two
   * answer different questions: that one is the menu a composer needs, and this is the whole page —
   * how each vendor authenticates, what its CLI already has, the model list, and *what became of
   * the last harvest*. The harvest is the reason a second method exists at all: without it a
   * harvest that ran and failed is rendered as "nothing harvested yet", which is a lie.
   *
   * `models` and `harvest` come from one reading of the machine, so they cannot disagree about
   * which instant they describe.
   */
  readMachineProviders(machineId: string): Promise<MachineProvidersSnapshot>;
  /** Owner-only coding-provider logins; private replies never update the shared roster. */
  readMachineProviderAccounts?(machineId: string): Promise<MachineProviderAccountsResultMsg>;
  createMachineProviderAccount?(machineId: string, vendor: Vendor, name: string): Promise<MachineProviderAccountsResultMsg>;
  selectMachineProviderAccount?(machineId: string, vendor: Vendor, accountId?: string): Promise<MachineProviderAccountsResultMsg>;
  retireMachineProviderAccount?(machineId: string, vendor: Vendor, accountId: string): Promise<MachineProviderAccountsResultMsg>;
  refreshMachineProviderAccountQuota?(machineId: string, vendor: Vendor, accountId: string): Promise<MachineProviderAccountsResultMsg>;

  /**
   * **Spend a turn per vendor to find out which of them actually work on this machine.**
   *
   * Answers with the same {@link MachineProvidersSnapshot} a read does, because the verdict rides
   * `MachineProvider.probe` — so a caller that already renders providers needs no second shape, and
   * the daemon broadcasts an uncorrelated copy so every other window's picker updates too.
   *
   * `force` is what a **Test** button sends and the only thing that should: without it a verdict
   * still valid for the inputs that decided it is answered from the daemon's cache and costs
   * nothing, which is what lets the home page, the provider menu and the Providers page all ask on
   * mount between them spending at most one turn per vendor.
   *
   * `vendors` absent means every vendor the machine says it can launch. Naming one is how a Test
   * press on a single row is expressed — including for a vendor the machine reports as
   * *unavailable*, where the attempt and its error are what the reader asked for.
   */
  probeMachineProviders(
    machineId: string,
    options?: { vendors?: readonly Vendor[]; force?: boolean },
  ): Promise<MachineProvidersSnapshot>;
  /**
   * Replace one vendor's provider configuration, and return the state after the write.
   *
   * **Whole-list, exactly like {@link writeMachineModels}**, and with one addition that only
   * matters because a secret is involved: a profile whose `token` is `undefined` keeps whatever the
   * machine has stored, and `token: ""` clears it. That is what lets this client send a profile
   * list back having never received the secrets in it — the read shape carries `hasToken` and
   * nothing more.
   *
   * `expectedVersion` makes the replace *conditional*, exactly as {@link writeMachineModels}'s does
   * and for a larger stake (#419): pass `versionFor(snapshot.providerVersions, vendor)` and the
   * daemon refuses rather than overwriting a configuration somebody else has moved, which on this
   * command would drop a profile and the credential in it. **The rejection is the point**, so a
   * caller must show it and re-read rather than retrying with the same token. Omitting it writes
   * unconditionally, which is what a caller talking to an older daemon has to do.
   */
  writeMachineProviders(
    machineId: string,
    vendor: Vendor,
    config: { mode: ProviderAuthMode; activeProfileId?: string; profiles: readonly ProviderProfileInput[] },
    expectedVersion?: string,
  ): Promise<MachineProvidersSnapshot>;
  /**
   * **Choose how one vendor's program is found on a machine** — auto-detect, a path, or the
   * `CADRE_*_PATH` variable — and return the providers state after the machine has re-resolved it.
   *
   * `path` absent keeps the stored path, so switching methods never loses one; `""` clears it.
   * `expectedVersion` is that vendor's `executable.configVersion`, with the usual meaning: the
   * daemon refuses rather than overwriting a choice somebody else changed.
   */
  writeMachineProviderExecutable(
    machineId: string,
    vendor: Vendor,
    choice: { method: ProviderExecutableMethod; path?: string },
    expectedVersion?: string,
  ): Promise<MachineProvidersSnapshot>;
  /**
   * Turn a vendor's live subagent progress summaries on or off on a machine (#1034). Claude only;
   * answered with the page's ordinary snapshot. Optional so a controller that predates it simply
   * offers no switch.
   */
  writeMachineProviderProgressSummaries?(
    machineId: string,
    vendor: Vendor,
    enabled: boolean,
  ): Promise<MachineProvidersSnapshot>;
  /**
   * **Ask one profile's endpoint which models it serves** (#450).
   *
   * The reason this exists: CADRE otherwise learns a machine's ids from a built-in floor (the
   * vendor's catalogue) and a harvest (what the vendor CLI advertises), neither of which has ever
   * spoken to the endpoint a profile names. Measured against a real proxy, four of the floor's five
   * Claude ids were not served there and one that was is in no catalogue CADRE ships.
   *
   * **Never called on a render, a mount or a spawn.** It reaches a third-party host with the
   * machine's stored credential, so it is a button and nothing else. The daemon refuses it from
   * anyone but the machine's owner for the same reason.
   *
   * **It stores nothing.** Keeping the ids is a separate {@link writeMachineProviders} carrying
   * `expectedVersion`, so the #419 compare-and-swap stays the only writer of a profile and a fetch
   * that fails cannot leave a half-populated list. Every way an endpoint can decline — 404, a
   * timeout, an HTML error page, a shape nobody recognises, a rejected credential — rejects this
   * promise with the daemon's own sentence.
   */
  discoverProviderModels(
    machineId: string,
    vendor: Vendor,
    profileId: string,
  ): Promise<DiscoveredProviderModels>;
  /**
   * Every plugin this build bundles, and whether each is enabled on `machineId`.
   *
   * Mirrors {@link readMachineModels}: a command rather than a roster read, because a plugin's
   * enable state is a setting somebody is editing on the Machine Settings -> Plugins page, so it
   * has to be askable again after a write and it has to work over a relay where `daemon.info` is
   * never answered.
   */
  readMachinePlugins(machineId: string): Promise<MachinePluginsSnapshot>;
  /**
   * What a draft's `/` menu may offer on `machineId`, for `vendor` in `cwd` — the same merge a
   * session there would be advertised, read from the machine's disk because no agent is running to
   * be asked (`commands.list`). Rejects on timeout or with no connection; the caller falls back to
   * CADRE's own commands, which is what the composer offered before the daemon could answer this.
   */
  listCommands(machineId: string, vendor: Vendor, cwd: string): Promise<SlashCommand[]>;
  /**
   * Turn one plugin on or off for `machineId`, and return the roster after the change.
   *
   * The daemon answers with the state *after* the write (`crates/cadred/src/plugins.rs::answer`),
   * so a caller never has to re-read to learn what it now has. Disabling never discards the
   * plugin's own configuration or data -- it only stops the daemon from routing a `plugin.call` to
   * it and stops this client from offering its contributions anywhere else in the product.
   */
  setMachineSkillEnabled(machineId: string, pluginId: string, skill: string, enabled: boolean, options?: { stillWanted?: () => boolean }): Promise<MachinePluginsSnapshot>;
  setMachinePluginEnabled(
    machineId: string,
    pluginId: string,
    enabled: boolean,
    /**
     * The question this answers, when it answers §5.3's re-raised screen: the id the install
     * reported as `installed.question`. The daemon refuses an id that is no longer the open
     * question, because an install can land while the screen is up and the answer must not enable a
     * declaration the person never saw. Omitted by an ordinary Enable/Disable.
     */
    answering?: string,
  ): Promise<MachinePluginsSnapshot>;
  /**
   * Put a package on `machineId` -- from an archive already on that machine's disk, from a URL the
   * daemon downloads, or (once there is a registry to resolve it against) by id and version. Answers
   * with the roster after the install, so a caller learns what it now has.
   *
   * **The daemon is the only thing that opens the archive.** Nothing here reads a byte of it: the
   * caller hands over a path or a URL and the daemon unpacks, validates and decides -- see
   * `src/tauri/pluginArchive.ts` for why that split is the point rather than a convenience.
   *
   * Its own deadline ({@link ControllerOptions.installTimeoutMs}, 15 minutes) for the reason
   * {@link installMachineNode} has one: this is a download and an unpack on the *daemon's* link, and
   * the ordinary file deadline would reject a healthy install as a timeout.
   *
   * This is the **per-machine package layer** and not the app-wide `installedPlugins` record. A
   * caller that wants the plugin *offered* must also record it there once this resolves; the Plugin
   * Store does.
   */
  installMachinePlugin(machineId: string, source: PluginInstallRequestMsg): Promise<MachinePluginsSnapshot>;
  /**
   * Take a package off `machineId`, named either by the id it provides or by its package directory,
   * and answer with the roster afterwards.
   *
   * Exactly one of the two, which is the command's own rule (`validateUninstall`): `pluginId` is how
   * an installed plugin is removed, `directory` is how one the daemon *could not load* is -- a broken
   * package has no id to name it by, which is why the roster reports a directory for those. That
   * `directory` is **root-relative** (`hello-frame/1.0.0`), because root-relative is all the daemon
   * ever sends and all it accepts; it also refuses a directory that `installed.json` still names,
   * saying to delete by id instead, and the caller must show that refusal rather than swallow it.
   *
   * Deleting the only installed copy of an id that also ships bundled is how a machine is reverted to
   * the bundled twin -- the daemon stops shadowing it and the bundled package loads again.
   */
  uninstallMachinePlugin(
    machineId: string,
    target: { pluginId: string } | { directory: string },
  ): Promise<MachinePluginsSnapshot>;
  /**
   * Read one plugin's settings on `machineId` -- the ones its manifest declares (`settings`), as the
   * Plugin Store's form shows them. Secrets come back as names only; the daemon never sends a value.
   */
  readPluginConfig(machineId: string, pluginId: string): Promise<PluginConfigSnapshot>;
  /**
   * Write one plugin's settings and return the state after the write. `values` replaces every
   * non-secret setting it names (empty clears); a secret in `secrets` is set to the string given or
   * cleared with `null`, and one not named is kept -- the form never holds the current secret.
   */
  writePluginConfig(
    machineId: string,
    pluginId: string,
    values: Readonly<Record<string, string>>,
    secrets?: Readonly<Record<string, string | null>>,
  ): Promise<PluginConfigSnapshot>;
  /**
   * Fetch one page of transcript **older** than what this client holds, and fold it into
   * `store.history`.
   *
   * The one command that reaches history no attach can. A `session.attach` replays the daemon's
   * replay ring, which holds 1000 events and evicts from the front, and the mirror's own first read
   * takes only the last 1 MiB of the file -- so a reader who scrolls to the top of a long
   * conversation is at the top of the last few hundred lines of it, with no way to ask for the rest.
   *
   * Idempotent under repeated calls: the page's cursor comes from what is already held, and
   * `applyHistoryPage` de-duplicates on `seq`. Resolves `{ fetched: 0, hasMore: false }` once the
   * start of the conversation has been reached, so a caller driven by a scroll listener stops
   * asking on its own rather than needing to remember that it already did.
   *
   * Rejects on a timeout, exactly as {@link discoverProviderModels} does, and for the same reason:
   * a daemon that predates `session.history` drops what it cannot parse and answers nothing at all,
   * so the deadline is the only thing that can say "this machine cannot page history".
   */
  loadOlderHistory(sessionId: string, options?: { background?: boolean }): Promise<{ fetched: number; hasMore: boolean }>;
  /**
   * The last copy this window kept of a conversation, for a pane with nothing else to paint while
   * the daemon's own answer is on its way. Never merged into the live transcript - the daemon
   * numbers its replay ring from 0 on every start, so a cached `seq` names nothing live. Optional
   * because embedded replay-only controllers keep no cache.
   */
  readCachedTranscript?(sessionId: string, contextId?: ContextId): Promise<readonly SessionEventMsg[] | undefined>;
  readCachedTranscriptView?(sessionId: string, contextId?: ContextId): Promise<CachedTranscript | undefined>;
  cacheTranscriptView?(sessionId: string, contextId: ContextId, view: CachedTranscript): void;
  /** Embedded replay-only controllers can omit indexed history. */
  readSessionRounds?(sessionId: string, roundId?: string, cursor?: string, fastOpen?: boolean): Promise<SessionRoundsResultMsg>;
  readOpeningRounds?(sessionId: string): Promise<SessionRoundsResultMsg>;
  /** Non-destructive read of an already-resolved click-time prefetched round page, if any. */
  peekSessionRounds?(sessionId: string, cursor: string): SessionRoundsResultMsg | undefined;
  /**
   * Read one window of a background shell's output — the file Claude appends to while a `Bash`
   * call runs in the background (`docs/superpowers/specs/2026-09-07-claude-shells-design.md`).
   *
   * Stateless: `offset` absent asks for the tail; pass the reply's `offset` back to read what was
   * appended since. `offset === size` on the reply means caught up. A pane that follows a running
   * command asks once a second; nothing here remembers that it did.
   *
   * Rejects on a carried `error` (the file is not on that machine, the id is malformed, the session
   * is not Claude's), on the deadline (a daemon that predates the command answers nothing), and
   * when the machine leaves the pool — exactly as {@link loadOlderHistory} does.
   */
  readTaskOutput(sessionId: string, taskId: string, offset?: number): Promise<{ text: string; offset: number; size: number }>;
  /**
   * The session's checkout as git sees it: branch, worktree, ahead/behind, recent commits and
   * uncommitted changes (#1063). Answered by the daemon on the session's own machine, and refused to
   * anyone who may not read the session.
   *
   * `notRepo` is an ordinary answer (the folder is not a git repository), not a rejection.
   */
  readVcsSummary(sessionId: string): Promise<VcsSummaryResultMsg>;
  /** One unified diff: `worktree:<path>` for a file's uncommitted changes, `commit:<sha>` for a commit. */
  /**
   * One diff. `maxBytes` bounds the patch bytes the daemon assembles, and **absent means the
   * daemon's own default** (512 KiB) — which is right for the desktop client, whose transport
   * carries it, and wrong for a plugin, whose reply the frame bridge refuses above 64 KiB. The
   * plugin path therefore always names one (`plugins/pluginDataBridge.ts`).
   */
  readVcsDiff(sessionId: string, target: string, maxBytes?: number): Promise<VcsDiffResultMsg>;
  /** Best-effort GitHub data for the session's remote. `unavailable` when `gh` cannot answer. */
  readVcsRemote(sessionId: string): Promise<VcsRemoteResultMsg>;
  /**
   * Every changed file under one checkout root on `machineId`, from the VCS plugin that claims the
   * root's kind (owner, 2026-10-21). `ignored` asks for ignored files too. A root no VCS knows
   * resolves `available: false`; a provider that failed rejects with its sentence.
   */
  readVcsStatus(machineId: string, root: string, ignored?: boolean): Promise<VcsStatusResult>;
  /**
   * One **byte-bounded** page of a session's transcript, for the plugin data family.
   *
   * Separate from {@link loadOlderHistory} rather than reusing it, for three reasons that are all
   * about what the caller is: it takes a `maxBytes` the caller chooses (the plugin path clamps to
   * the bridge's envelope, which is smaller than any transcript window), it returns the raw events
   * instead of applying them to the store — a plugin's read must not move the reader's scrollback —
   * and it does not consume the store's own cursor, because a plugin paging does not advance where
   * the person is reading.
   */
  readSessionHistory(sessionId: string, before: string | undefined, maxBytes: number): Promise<SessionHistoryResultMsg>;
  createWorkspace(name: string, trustMode?: WorkspaceTrustMode): Promise<OrgWorkspaceNode>;
  joinWorkspace(code: string): Promise<void>;
  renameWorkspace(workspaceId: string, name: string): Promise<void>;
  updateWorkspace?(workspaceId: string, patch: WorkspaceUpdateRequest): Promise<void>;
  createWorkspaceInvitation?(
    workspaceId: string,
    body: { email?: string; userId?: string; role: RedeemableRole },
  ): Promise<WorkspaceInvitationInfo>;
  listWorkspaceInvitations?(workspaceId: string): Promise<WorkspaceInvitationInfo[]>;
  listMyInvitations?(serverId?: string): Promise<WorkspaceInvitationInfo[]>;
  acceptWorkspaceInvitation?(invitationId: string): Promise<void>;
  declineWorkspaceInvitation?(invitationId: string): Promise<void>;
  listPublicWorkspaces?(serverId?: string): Promise<PublicWorkspaceSummary[]>;
  createWorkspaceJoinRequest?(workspaceId: string, message?: string): Promise<WorkspaceJoinRequestInfo>;
  listWorkspaceJoinRequests?(workspaceId: string): Promise<WorkspaceJoinRequestInfo[]>;
  decideWorkspaceJoinRequest?(
    workspaceId: string,
    userId: string,
    decision: "approve" | "deny",
  ): Promise<WorkspaceJoinRequestInfo>;
  /**
   * Name a machine within the active workspace, or pass `null` to drop the name so it follows its
   * daemon's own default again.
   *
   * Resolves to nothing, like `renameWorkspace`: the relay answers with the row it wrote and also
   * broadcasts `registry.machine.updated` to everyone who can see the machine — this client
   * included — so applying the reply here as well would be a second write of one fact. What the
   * caller needs back is whether it succeeded, which is the promise.
   *
   * A refusal arrives as `NotOwnerError` (the relay's uniform 401) or a `relayFailure`; both are
   * for the caller to render, because only it knows what the user was trying to do.
   */
  renameMachine(machineId: string, name: string | null): Promise<void>;
  /**
   * Mint a single-use invite. **Does not refresh the org tree**, unlike every other write here: an
   * invite creates no workspace, project or membership, so a refetch would cost a round trip to
   * learn nothing - and the code is in the response, not in the tree.
   */
  createWorkspaceInvite(workspaceId: string, role: RedeemableRole): Promise<WorkspaceInviteResponse>;
  createWorkspaceInviteLink?(
    workspaceId: string,
    body: Partial<WorkspaceInviteLinkCreateRequest>,
  ): Promise<WorkspaceInviteLinkInfo>;
  listWorkspaceInviteLinks?(workspaceId: string): Promise<WorkspaceInviteLinkInfo[]>;
  revokeWorkspaceInviteLink?(workspaceId: string, linkId: string): Promise<void>;
  /** A read, so it refreshes nothing: a settings pane calling this on render must not loop. */
  listWorkspaceMembers(workspaceId: string): Promise<WorkspaceMemberInfo[]>;
  listProjectMembers(projectId: string): Promise<WorkspaceMemberInfo[]>;
  setProjectMemberRole(projectId: string, userId: string, role: RedeemableRole | undefined): Promise<void>;
  transferProjectOwnership(projectId: string, userId: string): Promise<void>;
  /**
   * Make sure this client can put a name to the people it may @-mention, without waiting for one of
   * them to show up in a presence roster.
   *
   * **The gap this closes.** `knownUsers` was fed by presence and by whoever happened to open the
   * workspace members page, so on a fresh start the only mentionable people were those *currently
   * attached* — which is the exact opposite of what the feature is for. You @ somebody precisely
   * because they are not watching (design D2), and a colleague who had simply not been seen since
   * the app launched could not be named at all.
   *
   * Idempotent per workspace: the roster is a directory, not live state, and re-reading it on every
   * panel that mounts would be one HTTP call per chat opened.
   */
  ensureDirectory(): Promise<void>;
  addWorkspaceMember(workspaceId: string, userId: string, role: WorkspaceRole): Promise<void>;
  setWorkspaceMemberRole(workspaceId: string, userId: string, role: WorkspaceRole): Promise<void>;
  removeWorkspaceMember(workspaceId: string, userId: string): Promise<void>;
  createOrgProject(workspaceId: string, name: string): Promise<OrgProjectNode>;
  /**
   * Rename a project, then refetch the tree.
   *
   * The refetch is what makes the new name appear: the tree is what names a project in a relay
   * context (`session-list.ts`'s `indexOrg`), so the switcher's title, its rows and every label
   * derived from `ProjectEntry.name` follow from it and nothing has to be patched by hand.
   *
   * Resolves to nothing, like `renameWorkspace` and unlike `createOrgProject`: the row the relay
   * echoes is already in the tree by the time this settles, and returning a second copy of it is an
   * invitation to render the stale one.
   */
  renameOrgProject(projectId: string, name: string): Promise<void>;
  /**
   * Delete a workspace project -- `DELETE /projects/{id}`, the relay's whole cascade -- then refetch
   * the tree, which is what makes it leave the switcher. Machines keep their daemon projects; see
   * `relay/org.ts`'s `deleteOrgProject`.
   */
  deleteOrgProject(projectId: string): Promise<void>;
  createCheckout(projectId: string, body: CheckoutCreateRequest): Promise<OrgCheckoutInfo>;
  deleteCheckout(checkoutId: string): Promise<void>;
  /**
   * Release what this controller owns: the filesystem correlator it created, and with it that
   * correlator's subscription to the engine.
   *
   * Optional because a hand-written `Controller` in a test is not obliged to have anything to
   * release. Call it before building a second controller on the same engine - two live correlators
   * on one wire both see every event, and only their ids keep them apart.
   */
  dispose?(): void;
  /**
   * Forget everything cached for one relay membership — its roster snapshot and every conversation
   * kept against it (`relaySnapshot.ts`).
   *
   * Called on sign-out, where the alternative is a cache of somebody's project paths and session
   * names surviving the membership it belonged to. Deliberately **not** part of the sign-out that
   * keeps the device keypair: archives stay readable because their grants are sealed to that key,
   * but this is a copy of data the relay will hand over again on the next sign-in.
   *
   * Optional for {@link dispose}'s reason, and a no-op when no cache was supplied.
   */
  forgetRelayCache?(serverId: string): Promise<void>;
  /**
   * Shared relay bearer-token cache for `server` so `RelayRegistry`, `fetchOrgTree`, and
   * `MultiMachineTransport` coalesce onto one `/auth/challenge` + `/auth/verify` handshake instead
   * of running three redundant auth sequences on cold relay load.
   */
  relayCredentialsFor?(server: RelayUser & { serverId: string }): RelayCredentials;
}

/**
 * The pause between two background history pages. Long enough that a page (up to 1 MiB of
 * transcript resolved on the machine, then folded into the store) does not crowd the live stream,
 * short enough that a p95 session (8 MiB, about eight pages) is read in a few seconds.
 */
export const HISTORY_PREFETCH_DELAY_MS = 250;
/**
 * How long a cold `recent:opening` request gets before the canonical `recent:` fallback starts on
 * its own. Large transcripts return a provisional preview in one RTT and kick off `recent:` right
 * away in `.then()`; short and cached transcripts return canonical rounds directly, so keeping this
 * above a typical remote RTT avoids firing a redundant `recent:` RPC while the canonical reply is
 * already in flight.
 */
export const OPENING_CANONICAL_HEAD_START_MS = 250;

export interface ControllerOptions {
  /**
   * Read every attached session's history to its start in the background. Default `true`; a test
   * that asserts the exact frames an attach sends turns it off.
   */
  historyPrefetch?: boolean;
  /** The pause before each background history page. Default {@link HISTORY_PREFETCH_DELAY_MS}. */
  historyPrefetchDelayMs?: number;
  fsTimeoutMs?: number;
  /**
   * How long a branch (#1027) may take to be created: a transcript read, and a vendor process
   * started — which for a native fork is the CLI resuming the source.
   */
  branchTimeoutMs?: number;
  /**
   * Where the local daemon's loopback capability token comes from (#746) - the desktop host, which
   * reads it from `daemon.lock`. The daemon requires it by default, so a controller with no source
   * dials without one and is refused by any daemon that was not started with
   * `CADRE_REQUIRE_TOKEN=0`. `undefined` in a browser tab, which has no local daemon to reach.
   */
  loopbackToken?: LoopbackTokenSource;
  /**
   * The deadline on {@link Controller.discoverProviderModels}. Defaults to 20s.
   *
   * Its own knob, and longer than {@link fsTimeoutMs}, because it is the one command whose work is
   * a request to a **third party's host**: `cadred::discovery` gives that host ten seconds and then
   * answers with a sentence naming the wait, and a client deadline shorter than the daemon's would
   * report a client timeout for a case the machine was about to explain properly.
   */
  discoveryTimeoutMs?: number;
  /**
   * The deadline on {@link Controller.probeMachineProviders}. Defaults to 2 minutes.
   *
   * Its own knob, and much longer than {@link fsTimeoutMs}, because the daemon's work here is up to
   * three **vendor turns** run in sequence, each with its own 30s deadline (`PROBE_TIMEOUT`) —
   * so the machine's own worst case is 90s plus the cold start of each CLI. A client deadline
   * shorter than that would report a timeout for verdicts the daemon was about to file, and the
   * next read would then show them arriving from nowhere.
   */
  providerProbeTimeoutMs?: number;
  /**
   * The deadline on {@link Controller.installMachineNode}. Defaults to 15 minutes -- a ~30 MiB
   * download from nodejs.org on whatever link the *daemon's* machine has, verified and unpacked
   * before it is answered. The daemon's own download deadline is the same figure, so the answer a
   * slow link gets is the daemon's sentence, not this client's.
   */
  installTimeoutMs?: number;
  /**
   * How long a `prompt.enhance` may take before the client gives up. Past the daemon's own 120s
   * deadline, so the daemon's timeout is what a reader sees rather than a silent local one.
   */
  enhanceTimeoutMs?: number;
  /**
   * The deadline on {@link Controller.refreshMachineModels}. Defaults to 40s.
   *
   * Its own knob and the longest of the three, for {@link discoveryTimeoutMs}'s reason applied to a
   * *local* process: a refresh starts the vendor's own CLI and waits up to 30s for its handshake
   * (`MODEL_HARVEST_TIMEOUT`), so a client deadline under that would report a client timeout for a
   * harvest the daemon was still about to file. The extra ten seconds cover the spawn itself, which
   * on a cold binary is not instant.
   */
  modelRefreshTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  /**
   * Where a failure with **no session to render it on** is said out loud.
   *
   * `SendFailureNotice` is keyed by session, so it covers everything a conversation can refuse or
   * fail to carry. Two classes of failure have no session at all and were therefore perfectly
   * silent:
   *
   * - a project or worktree command that never left (`project.add`, `worktree.remove`,
   *   `worktree.merge` are addressed to a project, not to a conversation), and
   * - the daemon's own report of a VCS failure, which arrives as a session event on the pseudo-session
   *   `"vcs"` (`packages/daemon/src/projects/project-manager.ts`) - an id no roster, sidebar row or
   *   panel has ever had, so `applyEvent` files the message where nothing renders it.
   *
   * A seam rather than a direct import of `workbench/problems.ts`: the store layer holds no reference
   * to a rendering surface anywhere else either, and a controller in a test must be able to observe
   * these without one. Absent means the old behaviour - the failure is dropped - which is what a
   * hand-written controller in a test should get.
   */
  onProblem?: (what: string, detail: string) => void;
  /**
   * The other half of {@link onProblem}: this failure is over.
   *
   * A workbench problem is held until something takes it away - there is no timeout - so a notice
   * reported on a blip would sit over a relay that had since answered, which is the same
   * "the screen disagrees with reality" complaint this whole retry path exists to fix.
   */
  onProblemResolved?: (what: string) => void;
  /**
   * Key-grant fetch failures, as diagnosis rather than as a notice.
   *
   * Deliberately **not** {@link onProblem}: see {@link keyAccessHandlers} for why that notice was
   * retired. Absent means the line is dropped, which is what it is for -- a caller that wants to
   * see these in a test or a log attaches, and nothing else has to know.
   */
  onKeyAccessLog?: (line: string) => void;
  /**
   * Where machine key pins are kept, per relay (issue #876). Test hook: absent means
   * `localStorage`, see `relay/machineKeyPins.ts`.
   */
  machineKeyPins?: (relayUrl: string) => MachineKeyPinStore;
  /**
   * The relay transport's own telemetry lines (#750) -- chunk drops, refused frames, data-path
   * changes. Handed to every `RelayTransportClient` as its `log` sink, which otherwise defaults to
   * `console.error`: a place nobody can look in a packaged build. Absent keeps that default.
   */
  onRelayLog?: (line: string) => void;
  /**
   * Redial policy after a connection drops on its own. Test hook; the defaults are
   * {@link RECONNECT_BASE_MS} / {@link RECONNECT_MAX_MS}.
   */
  reconnect?: { baseMs?: number; maxMs?: number; enabled?: boolean };
  /**
   * How long a message sent before the connection dropped may go unconfirmed after it, before it is
   * reported as not delivered. Test hook; the default is {@link UNCONFIRMED_GRACE_MS}.
   */
  unconfirmedGraceMs?: number;
  /**
   * Retry policy for the workspace list. Test hook; the defaults are
   * {@link ORG_RETRY_ATTEMPTS} / {@link ORG_RETRY_BASE_MS} / {@link ORG_RETRY_MAX_MS}.
   *
   * `enabled: false` is for a test whose subject is something else on the same clock: the retry is a
   * background timer over `GET /org`, so a case that counts fetches or asserts an empty timer queue
   * has to be able to silence it without also having to model it.
   */
  orgRetry?: { baseMs?: number; maxMs?: number; attempts?: number; enabled?: boolean };
  /**
   * The filesystem correlator. Defaults to one built on this controller's engine - the *same*
   * implementation the Explorer uses, which is the drift D1 set out to remove: the picker used to
   * browse over the protocol while the file tree browsed over Tauri.
   */
  fsClient?: DaemonFsClient;
  /**
   * The search correlator. Defaults to one built on this controller's engine, beside `fsClient`
   * and for the same reason: a test that wants to watch the wire supplies its own.
   */
  searchClient?: SearchClient;
  /**
   * Where a relay context's roster and conversations are remembered, so an outage can still show
   * them (`relaySnapshot.ts`).
   *
   * A seam rather than a `ConfigStore` import, for {@link onProblem}'s reason: nothing else in the
   * store layer holds a reference to a storage implementation, and a controller in a test must be
   * constructible without one. **Absent means no caching at all** - nothing is written, nothing is
   * seeded - which is exactly what a hand-written controller in a test should get.
   */
  snapshots?: RelaySnapshotStore;
}

/**
 * The one machine a local context has (§4.2.1) - the **seed** for it, not the last word on its
 * identity. `machineId: "local"` is only cadred's id while it is bound to no relay; from the first
 * binding on it renames itself after that binding and stamps every session and project with the
 * cuid, so `daemon.info.result` replaces this id with the one the daemon actually uses. See the
 * handler for what went wrong while this constant was believed.
 *
 * Written only while the single direct connection is live, so `online` is always true; "the daemon
 * is down" is a connection state, rendered by `DaemonUnavailable`, not an offline machine row.
 * `lastSeenAt: ""` keeps scenarios and screenshots deterministic.
 */
export const LOCAL_MACHINE: MachineInfo = {
  machineId: "local",
  name: "This machine",
  online: true,
  lastSeenAt: "",
  capabilities: [],
};

/** The only string `TransportClient.connect()` ever rejects with; carries no diagnostic value. */
const EMPTY_TRANSPORT_ERROR = "websocket connection error";

/**
 * How long the roster snapshot and a conversation wait before being written.
 *
 * Both are leading-edge and are not re-armed (see `scheduleSnapshotWrite`), so these are "at most one
 * write per N ms" rather than "N ms of quiet first" - the difference matters because the busiest
 * moment is the one most worth having a copy of.
 */
const SNAPSHOT_WRITE_DEBOUNCE_MS = 2_000;
const TRANSCRIPT_WRITE_DEBOUNCE_MS = 3_000;
/** How many local sessions may be written between two bounds of their family. See `scheduleTranscriptWrite`. */
const LOCAL_TRANSCRIPT_PRUNE_EVERY = 25;

/**
 * The pseudo-session `cadred` reports project and worktree failures on.
 *
 * `ProjectManager.replyError` stamps every refusal - a worktree git refused to remove, a merge
 * conflict, a `project.add` on a path that is not a repository - as a `session.event` on the literal
 * id `"vcs"` (`packages/daemon/src/projects/project-manager.ts`). Nothing has ever registered a
 * session by that id, so it is an **orphan** in exactly the sense the spawn gate below tests for -
 * which is how a refused "Discard worktree" came to be rendered as an unrelated spawn's failure
 * reason. Named here so both halves (report it; never attribute it to a spawn) read from one
 * constant.
 */
const VCS_SESSION_ID = "vcs";

/**
 * How long inbound `session.event` frames accumulate before they are applied to the store.
 *
 * **A timer rather than a microtask, and that is the fix rather than a tuning knob.** A microtask
 * runs at the end of the task that scheduled it, and a WebSocket dispatches every frame in a task of
 * its own — so a microtask buffer folds a burst only when the burst was already synchronous. The
 * doc block above `bufferSessionEvent` records the measurement from the other direction: these
 * frames arrive *strictly one per microtask checkpoint*, "a microtask buffer has nothing to collapse
 * them with". That was written about `session.lifecycle`; it is just as true of the transcript, and
 * there the cost is not a redundant publish but a whole-array conversion and a re-render.
 *
 * Measured against this machine's daemon on 2026-08-30: a `session.attach` replay delivered **297
 * events in 3ms as 297 separate messages**, and therefore 297 publishes. That is the "bubbles appear
 * one by one, flashing, for several seconds" — the seconds were the renders, never the wire.
 *
 * 16ms is one frame at 60Hz: long enough to fold a burst that arrives in 3ms, short enough to be
 * invisible on a live turn. **Throttle, not debounce** — the window is armed by the first frame and
 * not extended by the ones after it, so a conversation streaming continuously flushes every 16ms
 * instead of starving until it stops.
 */
const SESSION_EVENT_FLUSH_MS = 16;

/** What a command that never reached a transport is explained by. */
const NO_CONNECTION_DETAIL = "There is no connection to the daemon, so nothing was sent. Reconnect and try again.";

/** Redial backoff after a working connection drops. It doubles up to RECONNECT_MAX_MS. */
export const RECONNECT_BASE_MS = 1_000;
/**
 * How long after a drop a message sent before it may stay unconfirmed. Long enough for a redial and
 * the re-attach's replay, which is what confirms a message that did arrive; short enough that the
 * reader is told while they still remember what they typed.
 */
export const UNCONFIRMED_GRACE_MS = 10_000;

/** A confirmed send whose `user_message` has not been seen yet. See `echoesOwed` in {@link createController}. */
interface OwedEcho {
  /** Its `clientMsgId`; absent for a part of a notice that was a draft rather than a send. */
  id?: string;
  text: string;
}

/** A message on its way that nothing has confirmed yet. See `unconfirmed` in {@link createController}. */
interface UnconfirmedSend {
  sessionId: string;
  text: string;
  mentions: readonly MentionRef[];
  /** The highest seq the transcript held when it was sent: a replayed `user_message` at or below it is older. */
  afterSeq: number;
  /** When it is judged; set only once the connection has been in trouble. */
  deadline?: number;
}
export const RECONNECT_MAX_MS = 30_000;

/**
 * How many times the workspace list is fetched before the failure is put in front of the user.
 *
 * `GET /org` happens once per connect and on an incoming `org` event, so nothing routine asks a
 * second time: an org event describes a *change*, and a quiet relay never sends one. Before these
 * retries a single failed fetch left the sidebar empty until the window was restarted.
 */
export const ORG_RETRY_ATTEMPTS = 4;
/** First backoff step for {@link ORG_RETRY_ATTEMPTS}; doubles per attempt. */
export const ORG_RETRY_BASE_MS = 1_000;
/** Ceiling on that step, so the four attempts are spent inside about ten seconds. */
export const ORG_RETRY_MAX_MS = 5_000;
/** What the user is told when the workspace list could not be fetched. */
export const ORG_TREE_UNAVAILABLE = "The workspace list could not be loaded";

/**
 * A tree's memberships, as one comparable string.
 *
 * Ids only, and **sorted**: this answers "did my membership change", which is the question the
 * machine roster depends on. A rename or a new project is not that question, and the relay does not
 * promise an order — `/org` sorting differently between two calls would otherwise read as a join.
 */
function workspaceIdsOf(tree: OrgTree): string {
  return tree.workspaces.map((workspace) => workspace.workspaceId).sort().join("\n");
}

/**
 * Key-access failures are **logged and not shown**.
 *
 * They used to raise a workbench problem per machine -- "<name> has not been shared with you" --
 * because the state was reachable *silently*: the relay admitted a workspace member to a machine's
 * room while releasing its keys only to the owner or an explicit sharee, so a client could be
 * connected, online, and unable to decrypt a single frame with nothing on screen to say why.
 *
 * Two things retired it. The relay now resolves `/keys` through the same lattice as `/sessions`
 * (see `listKeyGrants`), so a permission the grid grants no longer ends in a blind session; and
 * what remains -- a machine you genuinely may not read -- is stated ambiently by the badge under
 * its name, which is a fact about the machine rather than an alarm about the app.
 *
 * The seam is kept because the *transient* case has no other voice: a 5xx or an unreadable grant
 * now looks exactly like a quiet machine. That was the deliberate trade (an outage that heals
 * itself never interrupted anybody either), and this is where a future signal would go.
 */
export function keyAccessHandlers(
  log: (line: string) => void,
  /**
   * Where the *permanent* refusals are kept, when the caller has somewhere to keep them.
   *
   * Optional so the log-only shape stays a one-argument call, and so a test can exercise either
   * half alone. See {@link SessionState.machineKeyRefusals} for why they are kept at all and for
   * why this is still not a notice.
   */
  record?: (machineId: string, reason?: string) => void,
): {
  onKeyAccessFailure: (failure: KeyAccessFailure) => void;
  onKeyAccessRestored: (machineId: string) => void;
} {
  return {
    onKeyAccessFailure: (failure) => {
      log(`key access failed for ${failure.machineId}: ${failure.reason}` +
        (failure.permanent ? " (permanent)" : ""));
      // A transient failure *clears* the record rather than leaving the last permanent one
      // standing: it is a later answer from the same relay about the same machine, and a 5xx over
      // a stale 401 means the refusal is no longer what we know.
      record?.(failure.machineId, failure.permanent ? failure.reason : undefined);
    },
    onKeyAccessRestored: (machineId) => {
      log(`key access restored for ${machineId}`);
      record?.(machineId, undefined);
    },
  };
}

export function createController(store: StoreApi<SessionState>, engine: Engine, options: ControllerOptions = {}): Controller {
  const replyCommands = new ReplyCommandClient(engine);
  const fsTimeoutMs = options.fsTimeoutMs ?? 10_000;
  const branchTimeoutMs = options.branchTimeoutMs ?? 60_000;
  // Two minutes: the daemon's own worst case is three 30s vendor turns in sequence plus their cold
  // starts, and a client that gave up first would report a timeout for verdicts it was about to be
  // handed. See {@link ControllerOptions.providerProbeTimeoutMs}.
  const providerProbeTimeoutMs = options.providerProbeTimeoutMs ?? 120_000;
  const installTimeoutMs = options.installTimeoutMs ?? 15 * 60_000;
  const enhanceTimeoutMs = options.enhanceTimeoutMs ?? 150_000;
  const modelRefreshTimeoutMs = options.modelRefreshTimeoutMs ?? 40_000;
  const discoveryTimeoutMs = options.discoveryTimeoutMs ?? 20_000;
  // Where the loopback capability token comes from (#746). Injected rather than imported so the
  // store layer keeps knowing nothing about the platform, and so a test can hand it a fixed source.
  const loopbackToken = options.loopbackToken;
  // `idPrefix` is a *label*; the client appends its own random component, so two controllers on one
  // engine cannot mint the same correlation id. A supplied client belongs to its supplier and is
  // not disposed here.
  const ownedFsClient = options.fsClient ? undefined : createDaemonFsClient(engine, { timeoutMs: fsTimeoutMs, idPrefix: "cli-fs" });
  const fsClient = options.fsClient ?? ownedFsClient!;
  const ownedSearchClient = options.searchClient ? undefined : createSearchClient(engine, { idPrefix: "cli-search" });
  const searchClient = options.searchClient ?? ownedSearchClient!;
  // Deadlined, so a relay that accepts the socket and never answers fails instead of hanging.
  // Wrapped here rather than in each relay helper: this is the one value every one of them is
  // handed, so a helper written tomorrow inherits the bound without knowing about it.
  const fetchImpl = withRequestTimeout(options.fetchImpl ?? fetch);
  let msgCounter = 0;
  let selectOnNextCreate = false;
  /**
   * Session ids this connection has already seen a `created` for. A second one names a conversation
   * being *re-executed* (awakened, rebound), never a spawn landing.
   */
  const createdSessionIds = new Set<string>();
  /**
   * How many `session.spawn` commands are still waiting for an answer, so an orphan error can be
   * attributed to one.
   *
   * A **count**, not a flag, and a Codex review is why: with a boolean, two spawns in flight and one
   * of them succeeding disarmed the wait, so the *other* one's refusal was dropped and went back to
   * being silent. Counting means one answer retires one request, whichever order they arrive in.
   *
   * Separate from `selectOnNextCreate` even though both are armed together: that one is a *focus*
   * request a caller may reasonably not want (nothing forces `spawn` to select), and this is the wait
   * itself. Collapsing them would tie whether a failure is reported to whether focus was asked for.
   */
  let spawnsAwaitingAnswer = 0;
  /**
   * The `requestId` of every spawn this controller sent that has not been answered.
   *
   * What {@link spawnsAwaitingAnswer} could never supply: *which* spawn a refusal answers. The count
   * knows only that some spawn is outstanding, so with two in flight the banner showed the reason
   * belonging to whichever refusal arrived — its own comment recorded that as residual. A daemon
   * that echoes `requestId` on the refusal turns the guess into a lookup.
   *
   * The count stays as the fallback for a daemon too old to echo one. Both are drained by the same
   * answer, so a mixed pair (one correlated, one not) still retires exactly one request each.
   *
   * **Random per request, not a random prefix plus a counter.** The ids are broadcast to every
   * connection on the daemon, so a predictable one is a value another relay client can *reuse*: seeing
   * `spawn-abc123-1` tells you `spawn-abc123-2` is next, and a spawn sent under that id makes our
   * banner report their refusal. A per-request draw removes the prediction, and two draws remove the
   * accidental collision as well — 12 base-36 characters is ~62 bits, against ~31 for one draw shared
   * by a whole controller. This is not a security boundary (a peer that can send `session.spawn` can
   * already spawn); it is about two honest clients never being confused for each other.
   */
  const pendingSpawnRequests = new Set<string>();
  /**
   * The first message of a draft chat, waiting for the session it was written for.
   *
   * Keyed by the spawn's `requestId` and drained by the `created` that echoes it. See
   * {@link Controller.spawnTo} for why the text is handed over with the spawn rather than registered
   * beside it.
   *
   * **Correlated strictly, with no positional fallback**, unlike {@link pendingSpawnRequests} above.
   * That set can afford to retire its oldest entry on an un-correlated answer because being wrong
   * costs a *banner* pointing at the wrong spawn. Being wrong here would send somebody's prompt into
   * a conversation they did not write it for -- a colleague's session, over a relay, on a daemon too
   * old to echo an id. The other outcome is that the draft simply stays on screen with its text
   * intact beside the session that started, which is recoverable in one click. Every daemon this
   * client ships against echoes the id (`session.lifecycle` carries `requestId`), so this is the
   * fail-safe direction rather than a missing feature.
   */
  interface PendingDraft {
    machineId: string | undefined;
    draftLocation: DraftLocationReceipt | undefined;
  }
  const pendingFirstMessages = new Map<string, FirstMessage & PendingDraft>();
  /**
   * The command half of the same idea: a draft whose line was `/goal …` or `/loop …`. Same key, same
   * correlation rule, same lifetime — every path that forgets a first message forgets this too — and
   * on landing it runs a command rather than sending text. See {@link Controller.spawnTo}.
   */
  const pendingFirstIntents = new Map<string, { intent: FirstIntent } & PendingDraft>();
  const nextSpawnRequestId = (): string => {
    const entropy = `${Math.random().toString(36).slice(2, 8)}${Math.random().toString(36).slice(2, 8)}`;
    const requestId = `spawn-${entropy}-${++msgCounter}`;
    pendingSpawnRequests.add(requestId);
    return requestId;
  };
  let fanoutTransport: MultiMachineTransport | undefined;
  let fanoutUnsubscribe: (() => void) | undefined;
  /** Released with {@link fanoutUnsubscribe}: see {@link scheduleFanoutRetry}. */
  let fanoutDialUnsubscribe: (() => void) | undefined;
  /**
   * Released with {@link fanoutUnsubscribe}: the pool's attributed-event channel, which is the only
   * place "this machine answered `session.list`" can be observed. See `listedMachines`.
   */
  let fanoutListUnsubscribe: (() => void) | undefined;
  /**
   * The machine a single-machine relay dial is bound to, or `undefined` on every other transport.
   *
   * `connectRelayMachine` connects to one machine over a bare `RelayTransportClient`, which has no
   * per-machine channel to attribute an answer with -- but it does not need one, because the caller
   * *chose* the machine. Recorded so `session.list.result` on that transport can be credited to it,
   * and cleared by the teardown so it can never credit the next connection's answer to the last
   * connection's machine.
   */
  let singleMachineDial: string | undefined;
  let fanoutRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let fanoutRetryAt: number | undefined;
  let orgRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let orgRetryAttempt = 0;
  /** Which server {@link orgRetryAttempt} is counting for; see `scheduleOrgRetry`. */
  let orgRetryServerId: string | undefined;
  const pendingFanoutAdds = new Set<string>();
  /**
   * Machines the pool is holding over a **loopback** client rather than a relay one.
   *
   * The route lives in the client object - `clientFactory` is consulted once per dial - so this is
   * what lets the reconciler know a member needs *replacing* when the relay comes back, rather than
   * leaving it on a socket that bypasses the relay for the life of the window.
   *
   * Belongs to the pool being held, so it is cleared by `disposeFanoutReconciler` alongside the dial
   * failures and the outstanding questions: the next pool starts from nothing known.
   */
  const loopbackMembers = new Set<string>();
  /** Where a relay context's roster and conversations are remembered, when a caller supplied one. */
  const snapshots = options.snapshots;
  let snapshotTimer: ReturnType<typeof setTimeout> | undefined;
  /** One pending transcript write per session; see {@link scheduleTranscriptWrite}. */
  const transcriptTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const transcriptViews = new Map<string, { view: CachedTranscript; revision: SessionEventMsg | undefined }>();
  // Small lifetime tokens fence late replies without retaining the closed transcript itself.
  const transcriptLifetimes = new Map<string, { closed: boolean }>();
  const transcriptKey = (contextId: ContextId, sessionId: string) => JSON.stringify([contextId, sessionId]);
  function reopenTranscript(sessionId: string): void {
    const key = transcriptKey(store.getState().active.contextId, sessionId);
    if (transcriptLifetimes.get(key)?.closed !== false) transcriptLifetimes.set(key, { closed: false });
  }
  function transcriptClosed(sessionId: string, contextId = store.getState().active.contextId): boolean {
    return transcriptLifetimes.get(transcriptKey(contextId, sessionId))?.closed === true;
  }
  const transcriptRevision = (events: readonly SessionEventMsg[]) => {
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]!;
      if (event.event.kind === "user_message" || event.event.kind === "assistant_text" || event.event.kind === "state_update") return event;
    }
    return undefined;
  };
  /**
   * Local sessions written since the local family was last bounded; `undefined` until the first
   * write of a run, which bounds it once. See `scheduleTranscriptWrite`.
   */
  let localWrittenSincePrune: Set<string> | undefined;

  /**
   * The sessions a panel is currently subscribed to, so they can be re-subscribed after a drop.
   *
   * The daemon forgets every attachment when a connection closes (`manager.ts`, `onDisconnect`) and
   * replays backlog only from `attach`. On the client side `SessionPanel`'s attach effect is keyed
   * on `known`, which does not flip when the socket dies - so nothing re-fires, and everything the
   * agent said while the connection was gone becomes a permanent hole in the transcript.
   *
   * **Counted, not a set.** The same session can legitimately be open in two editor groups
   * (`workbench/panes.tsx` says so explicitly), so two panels attach it and closing either one
   * detaches. A boolean membership would drop the session on the first close - telling the daemon
   * to stop sending to a connection the surviving panel is still reading, and leaving that panel
   * out of the reconnect replay.
   */
  const attachCounts = new Map<string, number>();
  const attachContexts = new Map<string, ContextId>();

  /**
   * The same bookkeeping for the **terminal** channel, and kept apart from {@link attachCounts} on
   * purpose: `session.attach` and `pty.attach` are independent subscriptions, so a chat tab closing
   * must not stop the bytes a terminal tab beside it is still rendering, and vice versa. Counted for
   * the reason the other one is - two terminal panes on one session are legitimate.
   */
  const ptyAttachCounts = new Map<string, number>();
  const ptySubscriptions = new Set<() => void>();
  /**
   * Terminals waiting to be re-subscribed after a drop.
   *
   * The daemon forgets every `pty.attach` when a connection closes, and a byte channel gives the
   * client no signal that it has: no gap arrives, because no frames arrive at all. Without this a
   * terminal view survives a reconnect looking perfectly alive and is permanently dead. Drained by
   * {@link resumeAttachments} for exactly the reason the transcript's set is - a list result is the
   * one event that proves this connection can route this session.
   */
  const pendingPtyResume = new Set<string>();

  /**
   * Sessions waiting to be re-attached, and the reason this is not simply done on `connected`.
   *
   * A fan-out reports "connected" the instant `MultiMachineTransport.connect()` resolves, which is
   * before any machine has joined it: an attach sent then is routed by `sessionMachine`, which is
   * empty, and dropped without a trace. The pool learns which machine owns which session from
   * `session.list.result`, and every connect path asks for that list - the direct daemon and the
   * single relay client from their connect, the pool once per machine it adds. So the list result
   * is the one signal that means "this connection can route this session", on all three transports.
   */
  const pendingResume = new Set<string>();
  const sessionsApi = createDaemonSessionApi((command) => engine.send(command));

  function attachOnce(sessionId: string): boolean {
    return sessionsApi.attachOnce(sessionId, () => resumeSeq(sessionId));
  }

  /**
   * Messages typed here that the daemon has not answered for yet, by their `clientMsgId`.
   *
   * The half of "you did that and nothing happened" that had no mechanism. `send()` below covers a
   * command that never *left* - a dead transport - and hands the draft back. A command that left and
   * was **refused** (§7.2 R3: somebody else holds the turn, an owner made you an observer) arrives as
   * an ordinary `error` session event, and nothing tied it to a particular message: the user was
   * told "Alice holds the turn" while their own words were already gone, because assistant-ui clears
   * its composer on submit and this is the only surviving copy.
   *
   * `cadred` now echoes the refused command's `clientMsgId` as `SessionEvent.requestId`, which is
   * what makes this a correlation rather than a guess - an unrelated error on the same session (a
   * refused rebind, a failed approval) carries no id and hands nothing back.
   *
   * Bounded, and cleared on a reconnect with everything else: an entry whose answer never comes
   * (a daemon too old to echo the id, a connection that dropped mid-command) would otherwise be
   * retained for the life of the app.
   */
  /**
   * Workspaces whose member roster has already been folded into `knownUsers`.
   *
   * A directory rather than live state, so it is read once: without this, every chat opened would be
   * another HTTP call for a list that had not changed. Cleared for a workspace whose read failed, so
   * the next switch retries.
   */
  const directoryFetched = new Set<string>();
  /**
   * A message **we** have put on the wire, held until the daemon either takes it or refuses it.
   *
   * The `pluginOrigin` rides along, and it is not decoration on the way back: a refusal is answered
   * by `clientMsgId`, and what the client does with the text it gets back depends on whose text it
   * was — a person's is handed to the composer to send again, a plugin's is reported and dropped.
   * See the refusal path in `handle`.
   */
  const sentText = new Map<string, { sessionId: string; text: string; pluginOrigin?: PluginTurnOrigin }>();
  const MAX_REMEMBERED_SENDS = 64;

  /**
   * A person's message the transport accepted and the daemon has not yet been seen to take.
   *
   * `engine.send` returning true means the frame left this process, not that it arrived: a relay
   * socket that is already dead accepts a write, and its bounded outbound queue drops what does not
   * fit, with nothing but a log line. On a phone that is the common case rather than the edge - a
   * prompt sent just before the screen locks - and assistant-ui has already cleared the composer, so
   * the text would be gone with no sign it never got there.
   *
   * Confirmed, and dropped from here, by any of the daemon's answers: `session.inputAccepted` for
   * this id, a refusal for it (the refusal path reports that itself), our own entry in the session's
   * `queue.state`, or our own `user_message`. A daemon that echoes `clientMsgId` on `user_message`
   * (#1503) confirms exactly the send it names; an older one sends no id, and then the echo is
   * matched by text and must be **newer than the transcript was when it was sent** - the steer and
   * held-mention paths send nothing else, and a replay of an older, identical message must not
   * count. Only ever *judged* after the connection has been in trouble
   * ({@link suspectUnconfirmed}), because a healthy connection's slow answer is not a failure.
   */
  const unconfirmed = new Map<string, UnconfirmedSend>();
  const MAX_UNCONFIRMED_SENDS = 32;
  /**
   * Per session, the notice this mechanism raised and the sends it stands for, kept so a confirmation
   * that arrives *after* the grace period - the daemon's `inputAccepted`, the queue, the replay - takes
   * back exactly its own part rather than leaving a "Send again" that would run the prompt twice.
   *
   * Identified by the notice **object**, not its text: anything else that writes this session's
   * notice replaces the object, and from then on the notice is not this mechanism's to change.
   */
  const reportedNotices = new Map<string, { failure: SendFailure; parts: { id?: string; entry: UnconfirmedSend }[] }>();
  /**
   * Per session, our messages the daemon has taken whose `user_message` has not been seen yet. That
   * echo belongs to the send already confirmed, so it is consumed here instead of vouching for a
   * second, identical message that may be the one that was lost. Kept with the send's id, so an
   * echo that names it (#1503) settles exactly its own entry; only an id-less echo goes by text.
   */
  const echoesOwed = new Map<string, OwedEcho[]>();
  /**
   * Per session, the seqs of our own `user_message`s already weighed. A re-attach replays from the
   * last seq held *inclusive*, so the same echo arrives twice, and the second time it must not count
   * again - it would vouch for an identical message sent after it and lost.
   *
   * **What text matching cannot settle, stated.** Against a daemon that predates `clientMsgId` on
   * `user_message`, two messages with the same text sent around one drop can be told apart only by
   * order: an accepted one whose notice the reader dismissed, or an older queued copy draining, can
   * be taken for the lost one. A daemon that echoes the id (#1503) never reaches this path - its echo
   * confirms the send it names or nothing - so the ambiguity is confined to older daemons.
   */
  const weighedEchoSeqs = new Map<string, Set<number>>();
  /** Per session, the queue entries already seen, so only an entry *new* since a send can confirm it. */
  const seenQueueEntries = new Map<string, Set<string>>();
  let unconfirmedTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * `sessionId` -> the texts **we** have queued that the daemon still holds.
   *
   * The anti-stranding half of the feature, and the reason a non-durable daemon-side queue is an
   * acceptable design rather than a lossy one. A queue is out-of-band state: it is not a numbered
   * event, so it does not survive a daemon restart or a mirror eviction, and the client is never
   * told that it went. Without this, the composer would have cleared on send and the text would be
   * gone — which is the failure the whole feature is designed against (openai/codex#37974).
   *
   * Kept in step by the `queue.state` ingest, so an entry that was *delivered* leaves here too and
   * is never handed back. Only what a disconnect strands survives to reach
   * {@link returnQueuedDrafts}.
   */
  const queuedShadow = new Map<string, { text: string; pluginOrigin?: PluginTurnOrigin }[]>();

  /**
   * Put anything we had queued back where the person can see it, and forget it.
   *
   * Called on every drop and every deliberate disconnect — the two moments the daemon's answer
   * stops coming. It writes through the `sendFailures` slot, which is the mechanism that already
   * exists for "this text left the composer and did not arrive", so a reader sees the same
   * affordance they see for a refused send rather than a second kind of notice.
   */
  function returnQueuedDrafts(): void {
    // **The rendered queue goes with the shadow, and forgetting this was a real defect.** These
    // entries are what *this connection* last heard; a restarted daemon broadcasts no empty
    // `queue.state` for a queue it has forgotten, so leaving them on screen would show messages
    // that no longer exist anywhere — beside the composer draft this function has just restored,
    // i.e. the same text twice. Found by an independent review.
    store.getState().clearQueues();
    /*
      And the command advertisement, for a sharper version of the same reason. A stale queue shows
      a message that no longer exists; a stale `cadre` command is one this client would *dispatch*,
      against a daemon that has not said it can. There is no shadow copy to restore here and there
      should not be: an advertisement is the daemon's word about its own capabilities, so the honest
      state before it has spoken again is "nothing offered".
    */
    store.getState().clearCommands();
    /*
      **A stranded message is recovered by whose it was, not as one blob (#1110 review).**

      Every layer of this used to keep only the *text*, which was fine while a draft was the only
      thing a stranded message could become. It is not: the text of a plugin's turn is not the
      person's to resend, and the draft slot returns it through the human composer, which passes no
      origin — so a plugin's stranded message would be resubmitted as a **human** turn. That is the
      same misattribution as the refusal path's, reached by a different route (a daemon restart
      instead of a refusal), so it gets the same answer: report it, name the plugin, do not offer
      the words back.

      Partitioned rather than per-notice because these are two different things said to one reader,
      and `sendFailures` is one slot per session (see `send`). The person's messages join into one
      draft exactly as they did; a plugin's become one sentence naming it. Only the *first* plugin is
      named when several are stranded, and that is stated rather than hidden. Reaching it needs no
      restart and no race: two plugin sends into one busy session, then an ordinary disconnect, is
      enough — `returnQueuedDrafts` runs on any lost or deliberately closed connection. The slot is
      one notice per session, so the alternative is a row per plugin in a strip built to read as one
      thing; naming the first is a choice about that shape, not a claim that the case is rare.
    */
    for (const [sessionId, stranded] of queuedShadow) {
      if (stranded.length === 0) continue;
      const mine = stranded.filter((entry) => entry.pluginOrigin === undefined);
      const strandedPlugin = stranded.find((entry) => entry.pluginOrigin !== undefined)?.pluginOrigin;
      /*
        **The same rule `send` applies, and it is load-bearing here for a new reason.**

        The slot is one per session, and a failure carrying the reader's own text must not be
        displaced by one that carries none — that is why `send` refuses to overwrite a draft-bearing
        failure with a textless one, and the reason is unchanged. What is new is that this function
        can now produce a *textless* notice where it never used to: a queue whose only stranded entry
        is a plugin's. Without this guard that notice would overwrite a person's draft — their only
        surviving copy of what they typed — to tell them about somebody else's message.

        **The residual, stated rather than hidden: skipping the iteration drops the plugin's sentence
        too.** So a session that has both a draft-bearing failure and a plugin-only stranded queue
        shows the person's words and says nothing about the plugin. That is the direction to fail in
        — the alternative loses text that cannot be recovered, where this loses a sentence about a
        message whose fate the disconnect left unknown — the daemon may still hold it, or may have
        delivered it — but it is a loss, not a clean answer.
        **Both fields can be written together and the type already allows it**, as the branch below
        does; what the pair's rule is about is narrower, and it is about the reader: a notice whose
        only subject is a plugin's turn must not offer that text back as theirs. So merging here
        would be a rendering decision rather than a type one, and it is left as the residual above
        rather than taken on this pass.
      */
      if (!mayDisplace(sessionId, mine.length > 0)) continue;
      // Both halves can be present here — one slot per session, and a disconnect can strand a
      // person's message and a plugin's at once — which is why this composes rather than reusing
      // `undelivered`, whose shape is one message. The *sentences* are shared, so the three paths
      // still cannot disagree about how either is worded.
      store.getState().setSendFailure(sessionId, {
        sessionId,
        what: translate("spawn.sendFailure.message"),
        // Joined rather than one notice each: the slot is one per session (see `send`), and a queue
        // is read as one thing anyway. Blank-line separated, matching how the daemon would have
        // joined them for the agent — and only the reader's own, because a plugin's is not theirs.
        ...(mine.length === 0 ? {} : { draft: mine.map((entry) => entry.text).join("\n\n") }),
        ...(strandedPlugin === undefined ? {} : { plugin: pluginNote(strandedPlugin) }),
      });
    }
    queuedShadow.clear();
  }

  /**
   * The sentence naming the plugin whose turn did not land — one string, every path.
   *
   * The same one the transcript uses for the same claim, resolved here rather than in the component
   * for the reason `sendFailure`'s own block gives: the controller records these at the moment of the
   * failure. Shared rather than written twice, because a refusal, a dead connection and a stranded
   * queue are three ways to fail and only one sentence to say who composed what was lost — and the
   * stranded case, which builds its own notice, is exactly where a copy would have drifted.
   */
  /**
   * **May this notice replace what the slot already holds?** — one rule, every failure path.
   *
   * The slot is one per session. A notice carrying the reader's own text must not be displaced by
   * one carrying none, because the draft is the only surviving copy of what they typed (assistant-ui
   * has already cleared the composer) while the displacing notice describes a message whose fate is
   * unknown — the daemon may still hold it, or may have delivered it, and it may never have left
   * this app at all. This was `send`'s rule before any of #1110, and it is now every failure path's,
   * because two of them learned to produce textless notices and only `send` knew the rule.
   *
   * The direction is deliberate: losing the person's words costs something unrecoverable, and losing
   * a sentence about somebody else's message costs a sentence.
   */
  function mayDisplace(sessionId: string, carriesDraft: boolean): boolean {
    return carriesDraft || store.getState().sendFailures.get(sessionId)?.draft === undefined;
  }

  function pluginNote(pluginOrigin: PluginTurnOrigin): string {
    return translate("session.transcript.composedByPlugin", {
      plugin: pluginOrigin.name ?? pluginOrigin.pluginId,
    });
  }

  /**
   * **What a message that did not land becomes for the reader** — one decision, per message.
   *
   * A message can fail to arrive three ways, and all three used to answer with the same shape: a
   * `draft` holding the text, so the reader could send it again. For a turn the *reader* typed that
   * is right — assistant-ui has cleared the composer, so the draft is the only surviving copy of
   * their words, and the notice tells them to resend it. For a turn a *plugin* composed it is
   * exactly wrong, and it is wrong in the same way every time: the draft returns through the human
   * composer, whose `sendInput` passes no `pluginOrigin`, so resending records a **human** turn —
   * the misattribution the attribution field exists to prevent, arrived at from the other end. The
   * plugin's text was never the person's to resend, and no composer ever held it.
   *
   * So all three paths now answer by *whose turn it was* rather than by which one failed, and the
   * first two share this function. That is the point: the paths were what disagreed, and the third
   * one to be written had no way to know what the other two had decided.
   *
   * **The third does not call it, and that is a shape difference rather than an exception.** A
   * disconnect can strand a person's message *and* a plugin's at once, and *this implementation*
   * answers with one of the two — a `draft` or a `plugin`, never both. The type permits both
   * (`SendFailure` has them independently optional) and the recovery takes advantage of that;
   * `returnQueuedDrafts` composes its own notice for the mixed case, and shares [`pluginNote`] and
   * the `draft` convention with this one so the wording still cannot drift.
   */
  function undelivered(
    sessionId: string,
    text: string,
    pluginOrigin?: PluginTurnOrigin,
    /**
     * The daemon's own words, when it answered at all. Absent for the two paths with no answer —
     * a transport that never carried the send and a queue a disconnect stranded — which is the
     * distinction `SendFailure.reason` exists to draw: a refusal will be refused again until
     * something changes, and a dead connection is worth retrying.
     */
    reason?: string,
    /** The @-mentions the message carried, so a resend by hand carries them again. */
    mentions?: readonly MentionRef[],
  ): SendFailure {
    return {
      sessionId,
      what: translate("spawn.sendFailure.message"),
      ...(reason === undefined ? {} : { reason }),
      ...(pluginOrigin === undefined
        ? { draft: text, ...(mentions !== undefined && mentions.length > 0 ? { draftMentions: [...mentions] } : {}) }
        : { plugin: pluginNote(pluginOrigin) }),
    };
  }

  /**
   * The daemon's refusal, in words the reader can act on where the daemon's own are a dead end.
   *
   * **`unknown session <id>` is the one rewritten (#1371).** It is true and useless: the reader is
   * looking at the conversation the daemon says does not exist, and sending again only earns the
   * same sentence. What it means is that the daemon on that machine no longer has the conversation
   * at all (an engine older than the CLI-update fix retired it outright), so nothing typed into this
   * pane will ever arrive - the way forward is a new conversation, carrying the text the notice
   * hands back. Every other refusal is quoted verbatim, as before.
   */
  function refusalReason(message: string): string {
    return /^unknown session \S+$/.test(message.trim())
      ? translate("spawn.sendFailure.unknownSession")
      : message;
  }

  function rememberSentText(sessionId: string, clientMsgId: string, text: string, pluginOrigin?: PluginTurnOrigin): void {
    sentText.set(clientMsgId, { sessionId, text, ...(pluginOrigin === undefined ? {} : { pluginOrigin }) });
    while (sentText.size > MAX_REMEMBERED_SENDS) {
      const oldest = sentText.keys().next();
      if (oldest.done === true) break;
      sentText.delete(oldest.value);
    }
  }

  /**
   * A human turn, on its way to a session.
   *
   * A named closure rather than only a method on the returned object, because {@link handle} calls it
   * too: a draft chat's first message is delivered from inside the `created` handler and must go by
   * exactly this route, not a second one. Two paths into `session.input` would mean two answers to
   * "what happens when it does not go", and this one already has one.
   */
  function sendInput(
    sessionId: string,
    text: string,
    mentions: readonly MentionRef[] = [],
    /**
     * The plugin that asked for this turn, when one did.
     *
     * Threaded to the wire rather than kept client-side, so the attribution reaches every viewer and
     * survives a restart — see `SessionInput.pluginOrigin`. The daemon carries it into the
     * `user_message`, which is what makes it an attribution rather than a badge the sender's own
     * window draws for itself.
     */
    pluginOrigin?: { pluginId: string; contributionId?: string; name?: string },
    recoveredPreferences?: { effort?: string; replyLanguage?: string },
  ): void {
    const { userId } = store.getState();
    /**
     * `${userId}-${counter}` alone is not unique across two tabs signed in as the same user, and
     * this id is now a *correlation key*: the daemon echoes it on a refusal, and two clients that
     * minted the same one would read each other's answers. The draw is the same trick
     * `nextSpawnRequestId` uses and for the same reason - honest clients never confused for each
     * other - rather than a security boundary.
     */
    const clientMsgId = `${userId}-${Math.random().toString(36).slice(2, 8)}-${++msgCounter}`;
    const fork = Object.entries(store.getState().forkDrafts).find(([, draft]) =>
      draft.contextId === store.getState().active.contextId && draft.sessionId === sessionId && draft.submittedText === text);
    if (fork !== undefined) store.getState().setForkDraft(fork[0], { ...fork[1], clientMsgId });
    // Remembered *before* the send, because a refusal can arrive inside it: `handle` is
    // synchronous on a direct daemon connection, so the error event can be dispatched before
    // `engine.send` has returned.
    rememberSentText(sessionId, clientMsgId, text, pluginOrigin);
    // The level the composer's effort picker chose, on every message: the daemon applies it only when
    // it changes, and a session rebuilt since starts at the vendor's level until a message says so.
    const resolved = effortForMessage(store.getState(), sessionId);
    // A level inherited from the vendor's preference becomes this chat's own the moment it is sent,
    // so changing what new chats start at later does not change what this one shows — or leave it
    // showing Default while the agent keeps the level it was given.
    if (resolved !== undefined && store.getState().sessionEfforts[sessionId] === undefined) {
      store.getState().pinSessionEffort(sessionId, resolved.choice);
    }
    const effort = recoveredPreferences?.effort ?? resolved?.send;
    // Restated with every message, because a rule said once is what drifted in #1383. See
    // `replyLanguage.ts`.
    const replyLanguage = recoveredPreferences?.replyLanguage ?? replyLanguageForMessage(store.getState().replyLanguage, store.getState().locale, hostLanguageTags());
    reportDelivery(
      sessionsApi.input({
        sessionId,
        userId,
        text,
        clientMsgId,
        mentions: [...mentions],
        /**
         * **Always true from this client**, which is what makes the composer behave the way both
         * vendor CLIs do: typing while the agent works queues instead of interrupting.
         *
         * It is an upper bound on waiting, not a promise of it — an idle session sends through, and
         * the daemon drains a queue in front of the next delivered message either way. A daemon that
         * predates the field ignores it and behaves exactly as it does today.
         */
        queueWhenBusy: fork === undefined,
        /**
         * **Steer by default** when this session's agent can take a message mid-turn (#1443): the
         * agent reads it at its next tool-call gap without the turn stopping. Only meaningful beside
         * `queueWhenBusy`, and ignored by the daemon when the agent cannot, so a session that never
         * advertised `canSteer` keeps the queue exactly as before.
         */
        steer: fork === undefined && store.getState().steerable.has(sessionId),
        ...(pluginOrigin === undefined ? {} : { pluginOrigin }),
        ...(effort === undefined ? {} : { effort }),
        ...(replyLanguage === undefined ? {} : { replyLanguage }),
      }),
      { sessionId, failure: () => ({ ...undelivered(sessionId, text, pluginOrigin, undefined, mentions), clientMsgId }) },
    );
    // A person's turn only: a plugin's is not theirs to resend (see `undelivered`), and a fork
    // draft keeps its own copy until its `inputAccepted` arrives.
    if (pluginOrigin === undefined && fork === undefined && store.getState().sendFailures.get(sessionId)?.draft !== text) {
      unconfirmed.set(clientMsgId, {
        sessionId,
        text,
        mentions: [...mentions],
        afterSeq: resumeSeq(sessionId),
      });
      while (unconfirmed.size > MAX_UNCONFIRMED_SENDS) {
        const oldest = unconfirmed.keys().next();
        if (oldest.done === true) break;
        unconfirmed.delete(oldest.value);
      }
    }
  }

  /**
   * The connection has just been in trouble: give every message still unconfirmed a short while to
   * be confirmed by the replay a re-attach brings, then report the rest as not delivered.
   *
   * Reported through the ordinary `sendFailures` notice, with the text, so the reader can send it
   * again by hand. **Never resent automatically**: the message may have reached the daemon and only
   * its answer been lost, and a duplicate prompt runs the agent twice.
   */
  function suspectUnconfirmed(): void {
    for (const [id, draft] of Object.entries(store.getState().forkDrafts)) {
      if (draft.rewind && draft.contextId === store.getState().active.contextId && draft.sessionId !== undefined && draft.submittedText !== undefined) {
        store.getState().setForkDraft(id, { ...draft, submittedText: undefined, uncertain: true });
      }
    }
    const deadline = Date.now() + (options.unconfirmedGraceMs ?? UNCONFIRMED_GRACE_MS);
    // Only what was outstanding *when* the trouble happened: a message sent after the connection
    // recovered is on a healthy connection and is not judged by this drop's clock.
    for (const entry of unconfirmed.values()) entry.deadline ??= deadline;
    armUnconfirmedTimer();
  }

  function armUnconfirmedTimer(): void {
    if (unconfirmedTimer !== undefined) clearTimeout(unconfirmedTimer);
    unconfirmedTimer = undefined;
    let next: number | undefined;
    for (const entry of unconfirmed.values()) {
      if (entry.deadline !== undefined && (next === undefined || entry.deadline < next)) next = entry.deadline;
    }
    if (next === undefined) return;
    unconfirmedTimer = setTimeout(judgeUnconfirmed, Math.max(0, next - Date.now()));
  }

  function judgeUnconfirmed(): void {
    unconfirmedTimer = undefined;
    if (disposed) return;
    const now = Date.now();
    const due = new Map<string, { id: string; entry: UnconfirmedSend }[]>();
    for (const [id, entry] of [...unconfirmed]) {
      if (entry.deadline === undefined || entry.deadline > now) continue;
      unconfirmed.delete(id);
      due.set(entry.sessionId, [...(due.get(entry.sessionId) ?? []), { id, entry }]);
    }
    for (const [sessionId, lost] of due) {
      /*
        One notice per session, so every message lost there goes into it - each written over the last
        would leave only the newest recoverable. A draft already on screen is kept too, whoever raised
        it: it is the reader's text, and this must not be the thing that discards it.
      */
      const current = store.getState().sendFailures.get(sessionId);
      const mine = reportedNotices.get(sessionId);
      const parts = mine !== undefined && mine.failure === current
        ? [...mine.parts]
        : current?.draft !== undefined
          ? [{ entry: { sessionId, text: current.draft, mentions: current.draftMentions ?? [], afterSeq: Number.POSITIVE_INFINITY } }]
          : [];
      parts.push(...lost);
      writeReportedNotice(sessionId, parts, current?.plugin);
    }
    armUnconfirmedTimer();
  }

  /** Write (or clear) the notice for `parts`, and remember it as this mechanism's. */
  function writeReportedNotice(sessionId: string, parts: { id?: string; entry: UnconfirmedSend }[], plugin?: string): void {
    if (parts.length === 0) {
      reportedNotices.delete(sessionId);
      store.getState().setSendFailure(sessionId);
      return;
    }
    const mentions = new Map<string, MentionRef>();
    for (const part of parts) for (const mention of part.entry.mentions) mentions.set(JSON.stringify(mention), mention);
    const failure: SendFailure = {
      ...undelivered(sessionId, parts.map((part) => part.entry.text).join("\n\n"), undefined, undefined, [...mentions.values()]),
      ...(plugin === undefined ? {} : { plugin }),
    };
    store.getState().setSendFailure(sessionId, failure);
    reportedNotices.set(sessionId, { failure, parts });
  }

  /**
   * The daemon has a message after all - `matches` says which. Stops waiting for an unconfirmed one,
   * or takes its part out of the notice this mechanism raised for it, if that notice is still the one
   * on screen. Returns the send it confirmed, if any - its id and text - for {@link oweEcho}.
   */
  function confirmDelivered(sessionId: string, matches: (id: string | undefined, entry: UnconfirmedSend) => boolean): OwedEcho | undefined {
    for (const [id, entry] of unconfirmed) {
      if (entry.sessionId === sessionId && matches(id, entry)) {
        unconfirmed.delete(id);
        armUnconfirmedTimer();
        return { id, text: entry.text };
      }
    }
    const mine = reportedNotices.get(sessionId);
    if (mine === undefined) return undefined;
    const current = store.getState().sendFailures.get(sessionId);
    if (mine.failure !== current) {
      reportedNotices.delete(sessionId); // dismissed, or replaced by something else: not ours now
      return undefined;
    }
    const at = mine.parts.findIndex((part) => part.id !== undefined && matches(part.id, part.entry));
    if (at < 0) return undefined;
    const [confirmed] = mine.parts.splice(at, 1);
    writeReportedNotice(sessionId, mine.parts, current.plugin);
    return confirmed === undefined ? undefined : { id: confirmed.id, text: confirmed.entry.text };
  }

  /** An acceptance or a queue entry confirmed a send: its `user_message` is owed and is not evidence. */
  function oweEcho(sessionId: string, echo: OwedEcho | undefined): void {
    if (echo === undefined) return;
    const owed = [...(echoesOwed.get(sessionId) ?? []), echo];
    echoesOwed.set(sessionId, owed.slice(-MAX_UNCONFIRMED_SENDS));
  }

  /** Settle the owed echo at `at`, if there is one. */
  function payEcho(sessionId: string, owed: OwedEcho[] | undefined, at: number): boolean {
    if (owed === undefined || at < 0) return false;
    owed.splice(at, 1);
    if (owed.length === 0) echoesOwed.delete(sessionId);
    return true;
  }

  /*
    The four automation verbs the `/` menu dispatches. Each is one line for the reason `setModel` is:
    the protocol verbs were built for these commands and have been waiting for a caller —
    `session.goal.set`'s own docstring names `/goal <condition>` as what produces it. What was
    missing was never the daemon; it was anything in the GUI that could say it.

    **`goalSet` and `loopSet` carry the reader's own words**, so unlike the two status verbs they are
    *not* textless: the objective and the prompt are text somebody typed and would have to retype,
    which is exactly what the `draft` slot exists to preserve on a failed send. The status verbs are
    textless like `setSessionDone`: none of the user's typing is in them, so they must not displace a
    failed message still holding the only copy of what somebody wrote.

    Closures rather than methods so `runFirstIntent` — the `created` handler running a draft's
    command — reaches them the same way the composer does.
  */
  function goalSet(sessionId: string, objective: string): boolean {
    return send(
      { type: "session.goal.set", sessionId, objective },
      { sessionId, failure: () => ({ sessionId, what: translate("spawn.sendFailure.goal"), draft: objective }) },
    );
  }
  function goalSetStatus(sessionId: string, status: "active" | "paused" | "cleared"): boolean {
    return send(
      { type: "session.goal.setStatus", sessionId, status },
      { sessionId, failure: () => ({ sessionId, what: translate("spawn.sendFailure.goalStatus") }) },
    );
  }
  function loopSet(sessionId: string, prompt: string, schedule: LoopSchedule): boolean {
    return send(
      { type: "session.loop.set", sessionId, prompt, schedule },
      { sessionId, failure: () => ({ sessionId, what: translate("spawn.sendFailure.loop"), draft: prompt }) },
    );
  }
  function loopSetStatus(sessionId: string, status: "active" | "paused" | "cleared"): boolean {
    return send(
      { type: "session.loop.setStatus", sessionId, status },
      { sessionId, failure: () => ({ sessionId, what: translate("spawn.sendFailure.loopStatus") }) },
    );
  }

  /** A draft's `/` command, run against the session its spawn produced. See `pendingFirstIntents`. */
  function runFirstIntent(sessionId: string, intent: FirstIntent): void {
    switch (intent.kind) {
      case "goal":
        goalSet(sessionId, intent.objective);
        return;
      case "goalStatus":
        goalSetStatus(sessionId, intent.status);
        return;
      case "loop":
        loopSet(sessionId, intent.prompt, intent.schedule);
        return;
      case "loopStatus":
        loopSetStatus(sessionId, intent.status);
        return;
      default:
        return;
    }
  }

  function removeQueued(sessionId: string, queuedId: string): void {
    const { userId } = store.getState();
    send({ type: "session.queue.remove", sessionId, userId, queuedId });
  }

  function clearQueued(sessionId: string): void {
    const { userId } = store.getState();
    send({ type: "session.queue.clear", sessionId, userId });
  }

  function flushQueued(sessionId: string): void {
    const { userId } = store.getState();
    send({ type: "session.queue.flush", sessionId, userId });
  }

  function steerQueued(sessionId: string, queuedId: string): void {
    const { userId } = store.getState();
    send({ type: "session.queue.steer", sessionId, userId, queuedId });
  }

  function deferQueued(sessionId: string, queuedId: string): void {
    const { userId } = store.getState();
    send({ type: "session.queue.defer", sessionId, userId, queuedId });
  }

  /**
   * Hand a command to the engine, and remember when it did not go.
   *
   * **A command carrying no text of the user's may not displace one that does**, in either direction,
   * and that rule became load bearing the moment the buttons started reporting: the slot is one per
   * session, so a failed "Take the keyboard" on a session whose composer draft is sitting in it
   * *replaced the draft* with a notice about the keyboard, and a *successful* one cleared it outright -
   * as though the message had been sent. Both destroy the only surviving copy of what was typed
   * (assistant-ui clears its composer on submit), which is the thing this whole mechanism exists to
   * keep.
   *
   * So a report whose failure carries no `draft` writes only into a slot that is empty or holds another
   * textless failure. It is not silence: a session with a draft pending is one the reader is already
   * looking at a notice on.
   *
   * The residual, stated: two *different* pieces of text - a failed message and a failed rename - still
   * contend for one slot, and the later one wins. One notice per session is the store's shape, and a
   * queue nobody can tell apart is not obviously better than the newest answer.
   */
  function send(command: ClientCommandMsg, report?: { sessionId: string; failure: () => SendFailure }): boolean {
    return reportDelivery(engine.send(command), report);
  }

  function reportDelivery(delivered: boolean, report?: { sessionId: string; failure: () => SendFailure }): boolean {
    if (!report) return delivered;
    const failure = report.failure();
    if (!mayDisplace(report.sessionId, failure.draft !== undefined)) return delivered;
    // A refused key is the one non-delivery the connection is *not* to blame for, so it supplies
    // its own reason rather than taking the notice's "reconnect and try again" default.
    const reason = failure.reason
      ?? keyRefusalReason(store.getState().sessions.get(report.sessionId)?.machineId);
    // Scoped to the session that failed, in both directions. A single global slot would let one
    // session's successful send erase another session's only surviving draft.
    store.getState().setSendFailure(report.sessionId, delivered ? undefined : { ...failure, reason });
    return delivered;
  }

  /**
   * Drop the failures that carry no text, and **keep the ones that do**.
   *
   * This used to be `clearSendFailures()`, and the recovery the notice recommends is what made that
   * wrong: `SendFailureNotice` holds the only surviving copy of a failed send (assistant-ui clears its
   * composer on submit) and tells the reader to "Reconnect and send it again" - while `teardownConnection`
   * runs on `disconnect()`, `reconnect()` and `switchContext()`, so following the advice destroyed the
   * draft. Measured: type into a dead connection, press Enter, click another workspace, and the text is
   * gone with nothing anywhere that ever held it.
   *
   * A failure with no `draft` is dropped as before - a refused keystroke or a refused decision has no
   * text of the user's in it, and its explanation belongs to a connection that is gone.
   *
   * A draft **does** survive a switch to another relay context, where its `sessionId` addresses a
   * different daemon. That is deliberate: the notice renders on that session's panel and nowhere else,
   * so the cost of a stale one is a dismissable card on a session the reader has to go and open, and
   * the cost of the alternative is their words.
   */
  function dropDraftlessSendFailures(): void {
    const held = store.getState().sendFailures;
    const kept = new Map([...held].filter(([, failure]) => failure.draft !== undefined));
    if (kept.size === held.size) return; // nothing to drop, so nothing to notify about
    /**
     * One write, rather than a `setSendFailure(id)` per entry.
     *
     * `store.subscribe` runs synchronously, so N deletions are N notifications - and each one publishes
     * a half-cleared map that a subscriber could act on, or write back into, while this loop is still
     * reading the snapshot it decided from. Nothing in this app writes `sendFailures` from a
     * subscriber today; the point is that this cannot be made wrong by one that starts to. There is no
     * store action for "keep some", and inventing one would put a rule about drafts in the state
     * container rather than beside the reasoning for it.
     */
    store.setState({ sendFailures: kept });
  }

  /**
   * The machine's own name for a message about it, or its id when the roster has not arrived.
   *
   * Read at report time rather than captured, because a key refusal can be reported before the
   * `/machines` snapshot lands - the transport fetches grants during `connect`, which is earlier.
   */
  function machineName(machineId: string): string {
    return store.getState().machines.get(machineId)?.name ?? machineId;
  }

  /** See {@link keyAccessHandlers}: logged for diagnosis, recorded for the notices in {@link send}. */
  const keyAccess = keyAccessHandlers(
    (line) => options.onKeyAccessLog?.(line),
    (machineId, reason) => store.getState().setMachineKeyRefusal(machineId, reason),
  );
  /** Every relay client's telemetry sink. See {@link ControllerOptions.onRelayLog}. */
  const relayLog = options.onRelayLog ? { log: options.onRelayLog } : {};

  /**
   * Machine key pinning for every relay client (issue #876): trust on first use. A grant from a key
   * other than the pinned one is still refused by the transport and logged through its sink, but no
   * longer raised as a workbench problem (#980): in a trusted workspace the relay re-seals keys
   * itself, so the warning was custody UI with nothing for the reader to do.
   */
  function machineKeyPinning(relayUrl: string): { machineKeyPins: MachineKeyPinStore } {
    return { machineKeyPins: options.machineKeyPins?.(relayUrl) ?? localMachineKeyPins(relayUrl) };
  }

  /**
   * Whether a relay transport for `machineId` may consult `/relay-key` or accept relay-sealed
   * grants (issue #981). Returns `false` whenever the machine's workspace is `private` OR has been
   * locally pinned `private` against downgrade.
   */
  function allowRelayKeyForMachine(relayUrl: string, serverId: string, machineId: string): boolean {
    const state = store.getState();
    const binding = state.daemonBindings?.find((b) => b.machineId === machineId);
    if (binding?.trustMode === "private") return false;

    const pins = localWorkspaceTrustPins(relayUrl);
    const workspaces = state.contexts.get(serverId)?.org?.workspaces ?? [];
    const candidateWorkspaceIds = new Set<string>();
    if (binding?.workspaceId) candidateWorkspaceIds.add(binding.workspaceId);
    for (const ws of workspaces) {
      if (ws.projects.some((p) => p.checkouts.some((c) => c.machineId === machineId))) {
        candidateWorkspaceIds.add(ws.workspaceId);
      }
    }
    if (state.active.contextId === serverId && state.active.workspaceId) {
      candidateWorkspaceIds.add(state.active.workspaceId);
    }

    for (const workspaceId of candidateWorkspaceIds) {
      if (pins.isPinnedPrivate(workspaceId)) return false;
      const ws = workspaces.find((w) => w.workspaceId === workspaceId);
      if (ws?.trustMode === "private") {
        pins.pinPrivate(workspaceId);
        return false;
      }
    }
    return true;
  }

  /**
   * Why a command addressed to this machine cannot arrive, in the reader's language, or nothing.
   *
   * The relay's own wording (`the relay refused the key grants (401)`) is deliberately not passed
   * through: it is a status line for a log, not an explanation of what to do about it. What is
   * held in the store decides *whether* there is a sentence; this decides what it says.
   */
  function keyRefusalReason(machineId: string | undefined): string | undefined {
    if (machineId === undefined || !store.getState().machineKeyRefusals.has(machineId)) return undefined;
    return translate("spawn.sendFailure.keyRefused", { machine: machineName(machineId) });
  }

  /**
   * A `session.spawn` that never left the client.
   *
   * `spawn` is the one command whose non-delivery had no voice at all: nothing awaits its
   * `requestId`, so a dropped spawn produced no session, no error, and no notice - the dialog
   * closed on an app that looked like it was still thinking. Every *answered* refusal already
   * lands in {@link SessionState.spawnFailure}; this puts the unanswerable one in the same place,
   * which is the notice the reader is already looking at for the other kind.
   *
   * The two waits armed by the caller are wound back with it. `spawnsAwaitingAnswer` is the gate
   * that lets an uncorrelated error be read as *this* spawn's refusal, and `selectOnNextCreate`
   * hands focus to the next session created by anyone - a colleague's, over the relay - so a spawn
   * that never happened must leave neither standing.
   */
  function spawnUndelivered(machineId: string): void {
    spawnsAwaitingAnswer = Math.max(0, spawnsAwaitingAnswer - 1);
    selectOnNextCreate = false;
    store.getState().setSpawnFailure({
      // No session exists and none ever will for this request; the field is what makes an answered
      // refusal's transcript entry findable, and there is no entry to find.
      sessionId: "",
      reason: keyRefusalReason(machineId) ?? translate("spawn.spawnFailureNotice.notSent"),
    });
  }

  /** Say a failure that belongs to no session out loud. See {@link ControllerOptions.onProblem}. */
  function reportProblem(what: string, detail: string): void {
    options.onProblem?.(what, detail);
  }

  /** Take a reported failure back down once the thing it was about has worked. */
  function resolveProblem(what: string): void {
    options.onProblemResolved?.(what);
  }

  /**
   * The same contract as {@link send} for a command addressed to a **project**, not a conversation.
   *
   * `project.add`, `worktree.remove` and `worktree.merge` have no `sessionId`, so there is no
   * `SendFailureNotice` to render their non-delivery and they were silent: the Explorer's "Discard
   * worktree" on a dead connection dropped its command and left the worktree on screen, which is
   * indistinguishable from a discard that ran and failed - and from one that is still running.
   */
  function sendProjectCommand(command: ClientCommandMsg, what: string): boolean {
    const delivered = engine.send(command);
    if (!delivered) reportProblem(what, NO_CONNECTION_DETAIL);
    return delivered;
  }

  /**
   * Stop waiting out the backoff and dial now, because a person just asked for something.
   *
   * `scheduleReconnect` doubles from a second to thirty, which is right for a daemon that is staying
   * down and wrong for a reader who is looking at the window: after a restart (a rebuild, an update,
   * the Start button) the app can be seven seconds into a sixteen-second wait while the daemon has
   * been up since the second one, and opening a conversation then sits on a dead connection until
   * the timer fires. Measured: a click during a backoff window took 10.5 s and 17.7 s to show any
   * text, against 0.7 s for the same click with a live socket.
   *
   * A redial the *reader* caused cannot crash-loop — the thing that made `scheduleReconnect` back
   * off — so this cancels the pending timer and dials at once. The attempt counter is left alone:
   * a failed dial here still grows the next automatic wait, so a flapping daemon is not hammered.
   * Nothing happens while a dial is already in the air, and nothing at all once connected.
   */
  function redialSooner(): void {
    if (disposed || !reconnectEnabled || !lastConnect || redialling) return;
    if (store.getState().connection === "connected") return;
    cancelReconnect();
    void runReconnect();
  }

  function sendSessionRounds(
    sessionId: string,
    roundId?: string,
    cursor?: string,
    fastOpen?: boolean,
  ): Promise<SessionRoundsResultMsg> {
    return askVcs<SessionRoundsResultMsg>(sessionId, `session.rounds ${sessionId}`,
      (requestId, machineId) => ({ type: "session.rounds", requestId, machineId, sessionId,
        ...(roundId === undefined ? {} : { roundId }), ...(cursor === undefined ? {} : { cursor }) }), pendingRounds,
      fastOpen && roundId === undefined ? Math.min(4_000, fsTimeoutMs) : fsTimeoutMs).then((result) => {
        if (result.sessionId !== sessionId || result.roundId !== roundId) throw new Error("round history reply names a different session or round");
        return result;
      });
  }

  function isCanonicalOpeningReply(result: SessionRoundsResultMsg): boolean {
    return result.error === undefined && result.rounds.length > 0 && result.rounds.every((round) =>
      !round.id.startsWith("opening:") && typeof round.revision === "string" && round.revision.length > 0);
  }

  /**
   * Short-lived opening round reads started at click time (`openSession`) so the wire round-trip
   * overlaps with VS Code workbench tab opening and `SessionPanel` mounting instead of waiting
   * until `useRoundHistory`'s passive effect runs. Keyed by `(contextId, sessionId, cursor)`.
   */
  const PREFETCH_ROUNDS_TTL_MS = 5_000;
  const prefetchedRounds = new Map<string, {
    promise: Promise<SessionRoundsResultMsg>;
    resolved?: SessionRoundsResultMsg;
    at: number;
    machineId: string;
  }>();
  const prefetchTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Monotonic per-open token so a late reply from a closed tab cannot cancel a reopened tab. */
  let prefetchAttemptSeq = 0;
  const prefetchAttempts = new Map<string, number>();
  /** Tracks sessions whose canonical `recent:` read was already claimed by the mounted panel. */
  const canonicalPrefetchClaimed = new Set<string>();
  /** Short grace window per machine between consecutive round-index pages so background `session.history` does not cut in front of the next page. */
  const roundIndexPagingUntil = new Map<string, number>();

  function cancelCanonicalPrefetchTimer(timerKey: string): void {
    const timer = prefetchTimers.get(timerKey);
    if (timer !== undefined) {
      clearTimeout(timer);
      prefetchTimers.delete(timerKey);
    }
  }

  function startRoundPrefetch(
    contextId: string,
    sessionId: string,
    machineId: string,
    cursor: string,
  ): Promise<SessionRoundsResultMsg> {
    const key = `${contextId}\u0000${sessionId}\u0000${cursor}`;
    const existing = prefetchedRounds.get(key);
    if (existing !== undefined && performance.now() - existing.at < PREFETCH_ROUNDS_TTL_MS) {
      return existing.promise;
    }
    const entry: {
      promise: Promise<SessionRoundsResultMsg>;
      resolved?: SessionRoundsResultMsg;
      at: number;
      machineId: string;
    } = {
      promise: undefined as unknown as Promise<SessionRoundsResultMsg>,
      at: performance.now(),
      machineId,
    };
    const promise = sendSessionRounds(sessionId, undefined, cursor, true).then((result) => {
      entry.resolved = result;
      return result;
    });
    entry.promise = promise;
    // Avoid unhandled rejection if the user switches away before SessionPanel consumes it.
    promise.catch(() => {
      if (prefetchedRounds.get(key) === entry) prefetchedRounds.delete(key);
    });
    prefetchedRounds.set(key, entry);
    if (prefetchedRounds.size > 16) prefetchedRounds.delete(prefetchedRounds.keys().next().value!);
    return promise;
  }

  function prefetchOpeningRounds(sessionId: string): void {
    if (disposed || attachCounts.has(sessionId)) return;
    const state = store.getState();
    if (state.connection !== "connected") return;
    const session = state.sessions.get(sessionId);
    if (session === undefined) return;
    const contextId = state.active.contextId;
    const cacheKey = `${contextId}\u0000${sessionId}\u0000${session.machineId}`;
    const hasCachedView = transcriptViews.get(cacheKey)?.view.rounds !== undefined;
    const timerKey = `${contextId}\u0000${sessionId}`;
    const attemptId = ++prefetchAttemptSeq;
    prefetchAttempts.set(timerKey, attemptId);
    cancelCanonicalPrefetchTimer(timerKey);
    canonicalPrefetchClaimed.delete(timerKey);
    if (!hasCachedView && (session.vendor === "codex" || session.vendor === "claude" || session.vendor === "gemini")) {
      const kickCanonical = () => {
        if (prefetchAttempts.get(timerKey) !== attemptId) return;
        cancelCanonicalPrefetchTimer(timerKey);
        if (disposed || canonicalPrefetchClaimed.has(timerKey)) return;
        if (store.getState().active.contextId !== contextId) return;
        if (store.getState().activeSessionId !== sessionId) return;
        void startRoundPrefetch(contextId, sessionId, session.machineId, "recent:");
      };
      prefetchTimers.set(timerKey, setTimeout(kickCanonical, OPENING_CANONICAL_HEAD_START_MS));
      void startRoundPrefetch(contextId, sessionId, session.machineId, "recent:opening")
        .then(
          (result) => {
            if (prefetchAttempts.get(timerKey) !== attemptId) return;
            if (isCanonicalOpeningReply(result)) {
              // Short or warm-cached sessions already returned canonical rounds on the first RPC.
              cancelCanonicalPrefetchTimer(timerKey);
              canonicalPrefetchClaimed.add(timerKey);
              return;
            }
            kickCanonical();
          },
          () => {
            kickCanonical();
          },
        );
    } else {
      void startRoundPrefetch(contextId, sessionId, session.machineId, "recent:");
    }
  }

  function clearPrefetchedRoundsForSession(sessionId: string): void {
    const prefix = `\u0000${sessionId}\u0000`;
    for (const key of [...prefetchedRounds.keys()]) {
      if (key.includes(prefix)) prefetchedRounds.delete(key);
    }
    const suffix = `\u0000${sessionId}`;
    for (const [key, timer] of [...prefetchTimers]) {
      if (key.endsWith(suffix)) {
        clearTimeout(timer);
        prefetchTimers.delete(key);
      }
    }
    for (const key of [...prefetchAttempts.keys()]) {
      if (key.endsWith(suffix)) prefetchAttempts.delete(key);
    }
    for (const key of [...canonicalPrefetchClaimed]) {
      if (key.endsWith(suffix)) canonicalPrefetchClaimed.delete(key);
    }
  }

  function clearAllPrefetchedRounds(): void {
    prefetchedRounds.clear();
    for (const timer of prefetchTimers.values()) clearTimeout(timer);
    prefetchTimers.clear();
    prefetchAttempts.clear();
    canonicalPrefetchClaimed.clear();
    roundIndexPagingUntil.clear();
  }

  function openSession(sessionId: string) {
    /**
     * A draft tab is not a session, and must not be treated as one.
     *
     * The editor-to-session mirror in `AppShell` calls this for **whatever tab became active**, and a
     * draft chat rides the session editor under a synthetic id (`workbench/draftPane.ts`). Left
     * unguarded, focusing a draft tab would write that id into `activeSessionId` and its selection
     * memory - so a reload would try to restore a session that never existed - and, worse, would
     * `session.attach` an unknown id. The daemon answers that with an orphan error, which is exactly
     * the shape the correlation above reads as *a refused spawn*: clicking your own draft tab while a
     * spawn was in flight would have raised "No session was started" over a spawn that was fine.
     */
    if (draftPaneMachineId(sessionId) !== undefined) return;
    reopenTranscript(sessionId);
    // The click is the signal that somebody is waiting for an answer now.
    redialSooner();
    store.getState().setActiveSession(sessionId);
    // Deliberately not counted in `attachCounts`: the panel this opens calls `attach` on mount and
    // `detach` on unmount, and one paired source of truth is what keeps the count from drifting up
    // for sessions no panel is watching any more.
    //
    // `resumeSeq`, not 0. This asked for the whole conversation on every click, which for a session
    // the window already held meant the daemon replayed its entire ring (up to 1000 events, one
    // frame each) as duplicates - and a duplicate still cost a store publish and a label refresh
    // per open tab. A first open still sends 0, because that is what `resumeSeq` returns when
    // there is no transcript yet.
    // Put `recent:opening` onto the wire *before* `session.attach` so the daemon registers the
    // opening read first and lets its small preview reply enter the outbound transport ahead of
    // any multi-hundred-kilobyte attach replay burst.
    prefetchOpeningRounds(sessionId);
    attachOnce(sessionId);
  }

  /**
   * The seq to resume a session's transcript from.
   *
   * `Session.buffered(fromSeq)` is **inclusive**, so this asks for the last event we already hold
   * again rather than for the next one. That is deliberate: `insertBySeq` de-duplicates on
   * (seq, kind), so a repeat costs nothing, while an off-by-one in the other direction is a line
   * of the conversation that no longer exists anywhere in the UI.
   */
  function resumeSeq(sessionId: string): number {
    const events = store.getState().transcripts.get(sessionId);
    if (!events || events.length === 0) return 0;
    let highest = 0;
    for (const event of events) if (event.seq > highest) highest = event.seq;
    return highest;
  }

  /**
   * Re-attach the sessions this list result proves the connection can now route.
   *
   * A session is only dropped from {@link pendingResume} once the attach has actually been handed
   * to a transport - `engine.send` reports that now, and a resume that vanished into a socket that
   * had already gone is the exact failure this whole path exists to fix.
   */
  function resumeAttachments(sessionIds: Iterable<string>): void {
    for (const sessionId of sessionIds) {
      if (pendingResume.has(sessionId)
        && sessionsApi.attach(sessionId, resumeSeq(sessionId))) {
        pendingResume.delete(sessionId);
      }
      // No `fromSeq`: the terminal channel has none. The snapshot this answers with is the whole
      // recovery, and it is why a re-attached terminal shows a coherent screen rather than the
      // fragment that happens to arrive next.
      if (pendingPtyResume.has(sessionId) && engine.send({ type: "pty.attach", sessionId })) {
        pendingPtyResume.delete(sessionId);
      }
    }
  }

  // -- redial ----------------------------------------------------------------

  const reconnectBaseMs = options.reconnect?.baseMs ?? RECONNECT_BASE_MS;
  const reconnectMaxMs = options.reconnect?.maxMs ?? RECONNECT_MAX_MS;
  const reconnectEnabled = options.reconnect?.enabled ?? true;
  const orgRetryAttempts = options.orgRetry?.attempts ?? ORG_RETRY_ATTEMPTS;
  const orgRetryBaseMs = options.orgRetry?.baseMs ?? ORG_RETRY_BASE_MS;
  const orgRetryMaxMs = options.orgRetry?.maxMs ?? ORG_RETRY_MAX_MS;
  const orgRetryEnabled = options.orgRetry?.enabled ?? true;
  /** How to get back where we were. Set only by a connect that actually succeeded. */
  let lastConnect: (() => Promise<void>) | undefined;
  /**
   * Whether a live connection is currently *expected*. False while dialling, after a failed dial,
   * and after a deliberate disconnect - which is what keeps the engine's own "disconnected"
   * announcements (it emits one whenever a dial fails) from being mistaken for a connection lost
   * under us, and a Retry button from turning into a background retry loop.
   */
  let connectionExpected = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectAttempt = 0;
  /**
   * Whether a dial is running *as* a redial right now. See {@link redialAfterFailure}, which is the
   * only reader: `runReconnect` already arms the next window when its own dial settles, so a failed
   * dial inside one must not arm a second.
   */
  let redialling = false;
  /** Set by {@link Controller.dispose}: nothing may dial, schedule or claim success afterwards. */
  let disposed = false;

  function cancelReconnect(): void {
    if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }

  function scheduleReconnect(): void {
    if (disposed || !reconnectEnabled || !lastConnect) return;
    cancelReconnect();
    const delay = Math.min(reconnectBaseMs * 2 ** reconnectAttempt, reconnectMaxMs);
    reconnectAttempt += 1;
    store.getState().setConnection("reconnecting", store.getState().connectionError);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void runReconnect();
    }, delay);
  }

  async function runReconnect(): Promise<void> {
    const dial = lastConnect;
    if (disposed || !dial) return;
    redialling = true;
    try {
      await dial();
    } catch {
      // The dial already wrote its own outcome into the store; the retry below is the answer here.
    } finally {
      redialling = false;
    }
    // `connectionExpected` is set by a dial that worked. Still false means still down. A dial that
    // was superseded while it was away lands here too and may schedule - which is why
    // `connectSucceeded` cancels: the winner's success has to be able to call off a timer a loser
    // set while it was in flight.
    if (!connectionExpected) scheduleReconnect();
  }

  /**
   * The engine's connection state, which is now the *only* place a connection lost under us can be
   * observed from. Optional on the interface (a hand-written `Engine` in a test need not have it),
   * so a missing subscription degrades to today's behaviour rather than throwing.
   */
  /**
   * The transport dropped and redialled by itself, and the engine never went `disconnected` - so the
   * status handler below, which is where every re-attach used to come from, never ran.
   *
   * The relay socket does exactly this on a network blip, and on every resume of a phone whose OS
   * killed it in the background. It loses no command it had buffered, which is why the transport
   * keeps quiet, but every *event* the daemon emitted meanwhile went to a connection that no longer
   * existed. Without this the viewer received what came after the gap and nothing from inside it,
   * permanently, with no sign anything was missing.
   *
   * The relay pool's routing survived, so it can try immediately. On loopback a daemon restart
   * can remove a session entirely; wait for the fresh roster before reattaching.
   */
  const unsubscribeReconnect = engine.onReconnect?.(() => {
    if (disposed || !connectionExpected) return;
    // The next attach asks from the highest seq *held*; a batch still buffered would be counted
    // as missing and asked for again, or worse, ignored as if it had arrived.
    flushSessionEvents();
    // The redialled socket carries none of the old attachments.
    sessionsApi.resetAttachments();
    for (const sessionId of attachCounts.keys()) pendingResume.add(sessionId);
    for (const sessionId of ptyAttachCounts.keys()) pendingPtyResume.add(sessionId);
    const state = store.getState();
    if (lastConnect === connectLocal && state.active.contextId === LOCAL_CONTEXT_ID) {
      const machineId = selectLocalMachineId(state);
      if (machineId !== undefined) state.awaitSessionList(machineId);
    } else {
      resumeAttachments(new Set([...attachCounts.keys(), ...ptyAttachCounts.keys()]));
    }
    // Replaying open chats cannot recover lifecycle changes for chats that were never open.
    sessionsApi.list();
    suspectUnconfirmed();
  });
  const unsubscribeStatus = engine.onStatusChange?.((status) => {
    if (disposed) return;
    if (status === "connected") {
      reconnectAttempt = 0;
      return;
    }
    if (status !== "disconnected" || !connectionExpected) return;
    // The connection went away without anybody asking: say so where the dot, the badge and the
    // Disconnect button are drawn from, name the reason, and start redialling.
    connectionExpected = false;
    suspectUnconfirmed();
    // The daemon dropped every attachment with the socket.
    sessionsApi.resetAttachments();
    for (const sessionId of attachCounts.keys()) pendingResume.add(sessionId);
    /*
      Drop the @-mention badges, because the reconnect will re-seed them and a *clear* that happened
      while we were away has no event to arrive on.

      The relay's seed carries only the sessions a user is still owed something in; a session whose
      count reached zero during the outage is simply absent from it, so a store that kept its old
      value would show a badge nobody can clear until the next unrelated change. Emptying first makes
      the seed authoritative rather than additive. Raised by an independent review.
    */
    store.getState().clearMentions();
    for (const sessionId of ptyAttachCounts.keys()) pendingPtyResume.add(sessionId);
    /**
     * The terminal state this connection reported dies with it.
     *
     * `pty.activity` is edge-triggered, so a session that was working when the socket went away will
     * never receive its `idle: true` - the daemon sent it to a connection that no longer exists. Held
     * across the gap, that last edge would leave the chat view claiming an agent is working for as
     * long as the window stays open, which is worse than saying nothing. The re-attach in
     * `resumeAttachments` answers with a fresh snapshot (so the size returns), and the next edge says
     * what the terminal is doing; until then the honest answer is "not known".
     */
    // Same reason as in `dispose`: the next attach asks from the highest seq *held*, so a buffered
    // batch dropped at the drop would leave a gap nothing asks for again.
    flushSessionEvents();
    store.getState().clearPtyState();
    returnQueuedDrafts();
    forgetPresence();
    // The pool the engine has just let go must stop being fed. `reconcileFanout` is driven by a
    // store subscription, so without this a machine coming online during the backoff would be
    // added to a transport nothing is reading from - a second, invisible fan-out alongside the one
    // the redial builds.
    disposeFanoutReconciler();
    fanoutTransport = undefined;
    // Every roster was one connection's answer, and so was every failure to give one. Forgotten
    // together, so the redial re-asks from nothing known: a plugin installed during the outage is
    // seen, and a read that failed against the socket we lost is not held against the next one.
    /*
      **The roster is deliberately *not* marked stale here**, and that is a correction.

      It was, and it was a defect with a much larger blast radius than the feature: the transport
      dropping and the relay being unreachable are independent axes. A relay restart - or just the
      one pooled machine's daemon restarting - runs this teardown while the relay is perfectly
      reachable, and marking every row seeded here made the reconciler decline to dial any of them.
      Only a roster snapshot clears that set, and the registry socket's reconnect does not fetch one,
      so the end state was a green relay, a full sidebar, nothing dialled, and no bar on screen to
      explain it. Raised by an independent review.

      `setRelayReachability("offline")` owns the marking now, which is the axis that actually means
      "what you are looking at is a report". The rows stay either way: emptying them is what an
      outage used to amount to, and an empty sidebar answers none of the questions a reader has at
      that moment.
    */
    forgetAllMachinePlugins();
    failPendingForConnection("the connection went away before the daemon answered");
    store.getState().setConnection("disconnected", engine.lastCloseReason?.());
    store.getState().setTransportMode(undefined);
    scheduleReconnect();
  });

  /**
   * Forget who was watching, for the reason {@link SessionState.ptyIdle} is forgotten.
   *
   * `presence` is a roster of *other connections currently attached*, and the daemon maintains it by
   * broadcasting a new list whenever one joins or leaves. Every one of those broadcasts is addressed
   * to a connection that no longer exists, so a list held across a drop is frozen at the instant the
   * socket died and will keep naming colleagues who have since closed the session for as long as the
   * window stays open - a live-looking claim about other people made from data that cannot refresh.
   *
   * Safe to drop because the daemon **replays it on attach**: `Manager.attach` calls `emitPresence`
   * for the attaching connection (`packages/daemon/src/manager.ts`), and `resumeAttachments` re-attaches
   * every session a panel is still watching. So the gap is exactly the gap in the connection.
   *
   * The turn lease deliberately stays. It is replayed on attach too, but `turns` is also what the panel
   * draws "Alice holds the keyboard" from, and clearing it renders "Keyboard free" - which is a
   * *different* live claim rather than an absence. What must not survive is the client **computing new
   * assertions** from the frozen value, which is the countdown; see `LeaseCountdown`.
   */
  function forgetPresence(): void {
    const { active, contexts, patchContext } = store.getState();
    if ((contexts.get(active.contextId)?.presence.size ?? 0) === 0) return;
    patchContext(active.contextId, (ctx) => ctx.presence.clear());
  }

  function disposeFanoutReconciler() {
    fanoutUnsubscribe?.();
    fanoutUnsubscribe = undefined;
    fanoutDialUnsubscribe?.();
    fanoutDialUnsubscribe = undefined;
    fanoutListUnsubscribe?.();
    fanoutListUnsubscribe = undefined;
    cancelFanoutRetry();
    pendingFanoutAdds.clear();
    // The loopback routing belongs to the pool being let go. Left behind it would have the next
    // pool's reconciler try to "swap back" a member that pool never dialled.
    loopbackMembers.clear();
    // The unreachable set belongs to the pool being let go. Left behind, it would mark rows
    // unreachable for a transport that no longer exists - and the next pool starts from nothing
    // known, not from another pool's verdict.
    store.getState().clearMachineDialFailures();
    /*
      And the outstanding questions, for the same reason and in the same breath: "we have asked this
      machine what it is running" is a fact about a connection, so it cannot outlive one. Left behind
      it would spin every row of the next pool from the moment it appears, on questions nobody asked
      it -- a spinner that only a fresh answer could clear, over a machine that may never be dialled.
    */
    store.getState().clearAwaitedSessionLists();
  }

  function cancelFanoutRetry(): void {
    if (fanoutRetryTimer !== undefined) clearTimeout(fanoutRetryTimer);
    fanoutRetryTimer = undefined;
    fanoutRetryAt = undefined;
  }

  /**
   * Come back to an unreachable machine when its backoff window closes.
   *
   * Without this the only thing that ever retries a machine is the next store update, and a store
   * can go quiet for hours - so a machine that was briefly unreachable would stay out of the pool
   * until something unrelated happened to notify.
   *
   * One timer, held at the **earliest** outstanding deadline, and re-armed after it fires: a later
   * machine's window is still open when the earlier one's expires, and `addMachine` declines it
   * silently, so without {@link rearmFanoutRetry} that machine would have no timer at all and would
   * again wait for unrelated store traffic. Reconsidering every machine is not the same as
   * scheduling the next one.
   */
  function scheduleFanoutRetry(at: number): void {
    if (disposed || !Number.isFinite(at)) return;
    if (fanoutRetryTimer !== undefined && fanoutRetryAt !== undefined && fanoutRetryAt <= at) return;
    cancelFanoutRetry();
    fanoutRetryAt = at;
    fanoutRetryTimer = setTimeout(() => {
      fanoutRetryTimer = undefined;
      fanoutRetryAt = undefined;
      reconcileFanout();
      rearmFanoutRetry();
    }, Math.max(0, at - Date.now()));
  }

  /**
   * Arm the next window that is still in the future.
   *
   * The "still in the future" part is what keeps this from spinning: a machine being dialled *right
   * now* holds the window that has just expired, so including it would schedule a timer for a
   * moment already past, which would fire immediately, find the dial in flight and re-arm again.
   * The in-flight dial reports its own next window when it settles.
   */
  function rearmFanoutRetry(): void {
    const now = Date.now();
    let earliest: number | undefined;
    for (const failure of fanoutTransport?.machineDialFailures() ?? []) {
      if (failure.final || !Number.isFinite(failure.retryAfter) || failure.retryAfter <= now) continue;
      if (earliest === undefined || failure.retryAfter < earliest) earliest = failure.retryAfter;
    }
    if (earliest !== undefined) scheduleFanoutRetry(earliest);
  }

  /**
   * Drop a machine from the pool **and forget what its client said**.
   *
   * `removeMachine` already clears the dial failure, for a reason that applies word for word to the
   * key refusal beside it: the record was one client's answer, and the client is gone. Leaving it
   * standing is worse than merely stale, because the refusal is not displayed on its own - it is the
   * *explanation* attached to the next action that fails. A machine that has gone offline fails the
   * next send for the ordinary reason, and would have been explained with "its owner has not released
   * a key to you", sending the reader to ask for permission they may already have.
   */
  function forgetMachine(transport: MultiMachineTransport, machineId: string): void {
    transport.removeMachine(machineId);
    store.getState().setMachineKeyRefusal(machineId, undefined);
    // And the question we will never get an answer to. A machine that comes back is dialled afresh
    // and asked afresh; carrying the old question would make its row spin from the instant the
    // registry calls it online again, before anything had asked it anything.
    store.getState().settleSessionList(machineId);
    // And what it said about its plugins, for the same reason. `failPendingForMachine` below rejects
    // the read still on the wire, which would otherwise land a `failed` marker for a machine that has
    // simply left - the one state that refuses to ask again when it comes back.
    forgetMachinePlugins(machineId);
    // And what this client was still waiting to hear from it. See `failPendingForMachine`.
    failPendingForMachine(machineId);
  }

  function reconcileFanout() {
    const transport = fanoutTransport;
    if (!transport) return;
    const state = store.getState();
    const connected = new Set(transport.connectedMachines());
    const offline = selectRelayOffline(state);
    // The same selector the `clientFactory` consults, so the two cannot disagree about which member
    // is on which route - see `selectLoopbackMachineId`.
    const bound = selectLoopbackMachineId(state);
    /*
      **Which machines are worth dialling, which is a different question in each of the two states.**

      While the relay is reachable: its online rows, minus anything still marked seeded (a roster
      push clears that set, so the exclusion only covers the instant between reachability flipping
      and the new roster landing).

      While it is not: **exactly one machine, and it need not be in the roster at all.** That last
      part is the whole reason this is a list rather than a filter over `state.machines` - on a first
      boot with the relay down there is no snapshot and therefore no roster, and a filter would have
      found nothing to dial and left the reader with a daemon that was running and unreachable.

      And no *other* machine is dialled while offline, seeded or not: it is relay-unreachable by
      definition, so a dial can only fail - once per backoff window, for as long as the window is
      open, stamping a cached row with a failure it did not earn.
    */
    const targets: string[] = offline
      ? (bound === undefined ? [] : [bound])
      : [...state.machines.values()]
          .filter((row) => row.online && !state.seededMachines.has(row.machineId))
          .map((row) => row.machineId);
    /*
      **The relay came back, and this machine is in the pool on the wrong route.**

      `removeMachine` then a fresh dial, because the route lives in the client object: the factory is
      consulted once per dial, so the only way back onto the relay is to build another one.

      **Before the add loop, not after it.** After it, `connected` still held this member when the
      loop ran, so the add was skipped and the re-dial waited on some *later* store update - which on
      an otherwise-idle, fully-disconnected client may never come. Removing first means the loop
      below sees it absent and re-adds it on this same pass. Raised by an independent review.

      Deliberately **not** `forgetMachine`: the machine id is identical on either route, the sessions
      are the same sessions, and dropping them would blank the sidebar at the exact moment the outage
      ended.
    */
    for (const machineId of [...loopbackMembers]) {
      if (offline && machineId === bound) continue;
      loopbackMembers.delete(machineId);
      pendingFanoutAdds.delete(machineId);
      connected.delete(machineId);
      transport.removeMachine(machineId);
    }
    for (const machineId of targets) {
      if (connected.has(machineId) || pendingFanoutAdds.has(machineId)) continue;
      // Asking on every store update is deliberate and no longer a hot loop: this runs for every
      // transcript line, and `addMachine` is the single place that decides whether a dial is due -
      // a machine inside its backoff window is declined there rather than dialled here. Guarding it
      // a second time from this side would only duplicate the rule, in the file that cannot enforce
      // it.
      pendingFanoutAdds.add(machineId);
      /*
        The question, recorded where it is asked. `addMachine` sends `session.list` to the machine the
        moment its dial succeeds, so this is the point at which an answer becomes outstanding - and
        recording it here rather than inside the pool keeps the fact in the store, which is where a
        row can read it. See `SessionState.awaitingSessionList` for why the question is what is
        recorded rather than the answer.

        **Not for a machine inside its backoff window.** The pool declines that dial outright, so
        nothing is asked and the question would stand until the connection was torn down. Read rather
        than repaired afterwards: settling from this callback would write to the store from inside the
        loop a store subscription drives, and that re-entry destabilised the fan-out suite when it was
        tried. A machine with no standing failure is one `addMachine` will really dial.
      */
      if (!state.machineDialFailures.has(machineId)) {
        store.getState().awaitSessionList(machineId);
      }
      /*
        Which route this dial is taking, recorded where the *decision* is made.

        The `clientFactory` is what actually builds the client, and recording it there would be the
        obvious place - but the factory is only consulted when a dial really happens, so the record
        would be unobservable to anything that has not opened a socket. Here it is a straight
        consequence of `bound`, which the factory reads through the same selector, so the two agree
        by construction rather than by bookkeeping.

        A disagreement is possible in principle (the state could move between this line and the
        dial) and is harmless: the next pass removes the member and re-adds it once.
      */
      if (machineId === bound) loopbackMembers.add(machineId);
      void transport.addMachine(machineId).finally(() => {
        pendingFanoutAdds.delete(machineId);
      });
    }
    /*
      **The machine we are actually talking to is live, and its row has to say so.**

      Two things went wrong without this, and they contradicted each other on screen. The offline
      marking covers every row including this one, so the box the reader is sitting at was drawn as a
      dated cached row whose `+` refused - while `SessionPanel` correctly left its composer *enabled*,
      because that surface asks about the machine rather than about the roster. And on a boot with no
      snapshot there is no row at all, so it arrived as a synthetic group (`known: false`) with the
      same refusal, in the one case where nothing else works either. Both raised by an independent
      review; the scenario had been hand-correcting the first, which is how it stayed hidden.

      One rule fixes both: a machine this client has a working connection to is not a report about
      the past. `markMachineReached` writes the row if the roster lacks it and takes it out of the
      seeded set either way — a store action rather than a helper here, so the offline scenario can
      pose this state by invoking the rule instead of imitating it.

      **`machineReady`, not `bound !== undefined`, and not `connectedMachines`.** The row claims
      `online: true`, and that claim has to be backed by a socket. A binding only says the daemon
      *said* it is enrolled here; the dial that follows is async and can fail (a refused socket, the
      wrong port, a daemon that is starting). Marking on the binding alone put the reader's own
      machine under ONLINE with a live `+` and no date, for a machine nothing could reach — the same
      two-surfaces-disagreeing defect this code exists to remove, moved into the failed-dial case.
      `connectedMachines` is no better: the pool claims a slot the instant it starts dialling, which
      is why it has a second question. Raised by a second review, of the fix that introduced it.
    */
    if (bound !== undefined && transport.machineReady(bound)) {
      store.getState().markMachineReached(state.active.contextId, bound, state.machineNames[bound]);
    }
    for (const machineId of connected) {
      /*
        The loopback member is exempt from eviction while the relay is down.

        This loop reads the roster's `online`, and the roster is exactly what cannot be trusted during
        an outage: a seeded row may say `false` (recorded as the relay went away) or the machine may
        not be in the roster at all (a first boot with no snapshot). Either way `machine?.online` is
        falsy and this loop would drop the one connection that is actually working - immediately after
        the loop above dialled it, on the same pass.
      */
      if (offline && machineId === bound) continue;
      const machine = state.machines.get(machineId);
      if (machine?.online) continue;
      pendingFanoutAdds.delete(machineId);
      forgetMachine(transport, machineId);
      store.getState().removeMachineSessions(machineId);
      store.getState().removeMachineProjects(machineId);
    }
    // A machine the registry has stopped calling online is not "unreachable", it is gone - and the
    // loop above cannot reach it, because it never made it into the pool. Without this its dial
    // failure outlives it and the row keeps reporting a dial nobody is attempting any more.
    for (const failure of transport.machineDialFailures()) {
      // Same exemption as above: while offline the roster cannot say whether this box is reachable,
      // and this one is - a failed loopback dial is retried by the pool's own backoff, not forgotten.
      if (offline && failure.machineId === bound) continue;
      if (state.machines.get(failure.machineId)?.online) continue;
      pendingFanoutAdds.delete(failure.machineId);
      forgetMachine(transport, failure.machineId);
    }
  }

  function requestWorktrees(project: ProjectInfo) {
    if (project.vcs.capabilities.isolation !== "none") {
      engine.send({ type: "worktree.list", projectId: project.projectId });
    }
  }

  /**
   * Per-server shared `RelayCredentials` so `RelayRegistry`, `fetchOrgTree`, and
   * `MultiMachineTransport` share one bearer token and singleflight auth handshake.
   * Keyed by `serverId` (never embedding `secretKey` in the map key) and replaced whenever
   * `relayUrl` or `publicKey` changes.
   */
  const sharedRelayCreds = new Map<string, { relayUrl: string; publicKey: string; credentials: RelayCredentials }>();
  function relayCredentialsFor(server: RelayUser & { serverId: string }): RelayCredentials {
    const existing = sharedRelayCreds.get(server.serverId);
    if (existing && existing.relayUrl === server.relayUrl && existing.publicKey === server.publicKey) {
      return existing.credentials;
    }
    const credentials = new RelayCredentials(
      () => relayAuthenticate(server.relayUrl, server.publicKey, server.secretKey, reachable(fetchImpl)),
    );
    sharedRelayCreds.set(server.serverId, {
      relayUrl: server.relayUrl,
      publicKey: server.publicKey,
      credentials,
    });
    return credentials;
  }

  // Roam per-user scope selection memory across devices for relay servers (#2064).
  const roamingSelection = createRoamingSelectionSync({
    getMemory: () => store.getState().selectionMemory,
    applyRemote: (serverId, remote, options) => {
      store.getState().hydrateRelaySelectionMemory(serverId, remote, options);
    },
    credentialsFor: (server) => relayCredentialsFor(server),
    fetchImpl,
  });

  /**
   * The request stamp that orders `GET /org` answers per relay. See {@link refreshOrgTree}, and
   * `machineAccessSeq` for the same rule on the fetch beside it.
   */
  const orgTreeSeq = new Map<string, number>();

  function refreshFolderSessions(machineId: string): void {
    if (fanoutTransport) {
      fanoutTransport.listMachineSessions(machineId);
    } else if (machineId === (singleMachineDial ?? selectLocalMachineId(store.getState()))) {
      sessionsApi.list();
    }
  }

  function checkoutLocations(tree: OrgTree): Map<string, { machineId: string; location: string }> {
    const locations = new Map<string, { machineId: string; location: string }>();
    for (const workspace of tree.workspaces) {
      for (const project of workspace.projects) {
        for (const checkout of project.checkouts) {
          locations.set(JSON.stringify([workspace.workspaceId, project.projectId, checkout.checkoutId]), {
            machineId: checkout.machineId,
            location: JSON.stringify([checkout.machineId, checkout.path, checkout.daemonProjectId]),
          });
        }
      }
    }
    return locations;
  }

  async function refreshOrgTree(serverOverride?: JoinedServer): Promise<void> {
    const server = serverOverride ?? selectActiveServer(store.getState());
    if (!server) {
      cancelOrgRetry();
      store.getState().setOrgTree(undefined);
      return;
    }
    // Addressed to the server that asked, not to whatever is in front when the fetch lands.
    // `setOrgTree` defaults to the *current* active context, so a context switch during the
    // request filed a relay's workspaces under the local context - where the org sidebar would
    // then render for a daemon that has no org at all, and nothing would correct it.
    //
    /*
      And a **newer answer for the same relay always wins**, which is `refreshMachineAccess`'s
      `machineAccessSeq` rule applied to the tree beside it, for reasons that are if anything
      stronger here.

      Two refreshes of one relay are routinely in flight together - a connect, an inbound `org`
      event, and every mutation below that awaits one - and nothing makes the network return them in
      the order they were sent. The older reply landing second wrote its tree over the newer one, so
      a workspace you had just joined *disappeared again* until something asked a third time. It also
      defeated the membership comparison below: the late reply compares against the `before` it read
      when it started, sees no change, and stays silent about a roster that has just been made stale.

      Claimed before the first await, so the ordering is by request rather than by arrival.
    */
    const seq = (orgTreeSeq.get(server.serverId) ?? 0) + 1;
    orgTreeSeq.set(server.serverId, seq);
    /*
      The connection this refresh was asked for, so a failure that lands after it was torn down
      cannot arm a retry for it. `teardownConnection` cancels the retry timer, but a `GET /org`
      still in flight at that moment failed *afterwards* and armed a fresh one -- which then signed
      in and asked again, on its whole backoff schedule, for a connection that no longer existed
      (#993). Every connect path claims a new generation before it calls this, so the refresh that
      owns the retry for the next connection is always a current one.
    */
    const generation = connectGeneration;
    try {
      // Read before the fetch lands, so what is compared below is the tree this refresh replaces
      // rather than one a concurrent refresh may have written in the meantime.
      const before = store.getState().contexts.get(server.serverId)?.org;
      const rawTree = await fetchOrgTree(server, fetchImpl, relayCredentialsFor(server));
      // Issue #981 downgrade protection: pin every `private` workspace locally, and never accept a
      // relay-claimed downgrade back to `trusted` for a workspace already pinned `private`.
      const trustPins = localWorkspaceTrustPins(server.relayUrl);
      const tree: OrgTree = {
        ...rawTree,
        workspaces: rawTree.workspaces.map((ws) => {
          const resolved = trustPins.resolve(ws.workspaceId, ws.trustMode);
          return resolved.mode === "private" && ws.trustMode !== "private"
            ? { ...ws, trustMode: "private" as const }
            : ws;
        }),
      };
      // Superseded: a newer refresh of this relay is in flight or has already landed, and it owns
      // the tree, the retry and the notice. `finally` still runs, so the access badge is refreshed
      // either way - it is per-caller and has an ordering rule of its own.
      if (disposed || orgTreeSeq.get(server.serverId) !== seq) return;
      cancelOrgRetry(server.serverId);
      store.getState().setOrgTree(tree, server.serverId);
      // Hydrate roamed scope selection memory once per connected relay server (#2064).
      void roamingSelection.hydrate(server);
      if (before && selectActiveServer(store.getState())?.serverId === server.serverId) {
        const previous = checkoutLocations(before);
        const current = checkoutLocations(tree);
        const affected = new Set<string>();
        for (const [id, checkout] of previous) {
          if (current.get(id)?.location !== checkout.location) affected.add(checkout.machineId);
        }
        for (const [id, checkout] of current) {
          if (previous.get(id)?.location !== checkout.location) affected.add(checkout.machineId);
        }
        for (const machineId of affected) refreshFolderSessions(machineId);
      }
      /*
        A workspace arriving or leaving changes **which machines this user may see**, and nothing on
        the wire says so: `GET /machines` answers the machines of the workspaces you are a member of,
        and a `registry` event is only ever sent to somebody already entitled to hear it. So the
        roster this client fetched at boot is the roster of whatever you were a member of *then* —
        which on the first-join path is nothing at all, and is why a colleague's machine rendered as
        a bare cuid until the app was restarted.

        Compared rather than signalled unconditionally, because this function also runs on every
        connect and every inbound `org` event, and a `GET /machines` per transcript-adjacent event is
        a cost with nothing to show for it. `before === undefined` is the *first* tree for this
        server, where the roster fetch is already in flight beside it and there is nothing to
        correct.
      */
      if (before !== undefined && workspaceIdsOf(before) !== workspaceIdsOf(tree)) {
        machineRosterIsStale();
      }
      // Only by the relay in front of the user, for the reason `cancelOrgRetry` takes an owner one
      // line up: the problem is keyed by its `what` **globally**, so it describes whichever relay is
      // on screen. A `GET /org` still in flight when the user stepped onto another relay comes back
      // to a sidebar nobody is looking at, and clearing here would take down a notice that belongs
      // to the relay they actually switched to - which is still failing, and now says nothing.
      if (selectActiveServer(store.getState())?.serverId === server.serverId) {
        resolveProblem(ORG_TREE_UNAVAILABLE);
      }
    } catch (error) {
      /*
       * The tree this server already had is **kept**.
       *
       * This used to `setOrgTree(undefined)`, which is the whole reason a blip was permanent: the
       * workspace list is fetched once per connect, so one failed `GET /org` cleared the sidebar and
       * nothing ever asked again. `selectActiveWorkspace` then falls through to "No workspace" and
       * the org sidebar to "No projects yet", on a connection that is still green - a screen that
       * cannot be told apart from a relay you have been given nothing on.
       *
       * A failed refresh is not evidence that the org is empty, so it no longer says so.
       *
       * Nor does a **superseded** failure arm anything: a newer refresh of this relay owns the
       * retry, and letting a late refusal spend a window would report an outage that the request
       * behind it may have already disproved.
       */
      if (orgTreeSeq.get(server.serverId) === seq && generation === connectGeneration) {
        scheduleOrgRetry(server.serverId, error);
      }
    } finally {
      /*
        Same triggers as the tree, and deliberately *after* it: this is a badge as well as a gate,
        and it must never be the reason the sidebar is empty. It has its own try/catch for the same
        reason -- see `refreshMachineAccess`.

        In a `finally` rather than at the end of the success path, which is where it used to sit. A
        failed `GET /org` skipped the access fetch entirely, so the status stayed `unasked` and the
        machine-settings gate could not tell "the relay refused you" from "nobody asked" -- the
        exact ambiguity the status exists to remove. The two calls are independent; only their
        order matters.
      */
      void refreshMachineAccess(server);
    }
  }

  /**
   * Fetch what this user may do on each machine, for the badge under every machine name.
   *
   * # It fails quietly, on purpose
   *
   * No automatic retry, no notice, and the previous answer is kept. A badge is ambient: a machine
   * whose access could not be re-read is far better drawn with the permission it had a minute ago
   * than with none, and a failure here is not evidence that anything changed. The org tree gets
   * retries because an empty sidebar is indistinguishable from an empty account; a missing badge is
   * indistinguishable from nothing at all, which is the correct amount of alarm for it.
   *
   * What it does record is the *status*, so that the one surface which cannot shrug -- machine
   * settings, where "we do not know" used to mean "go ahead and try" -- can lock itself and say
   * why. That page owns the retry, through {@link Controller.refreshMachineAccess}: a person
   * looking at a locked page is a much better trigger to ask again than a timer nobody asked for.
   *
   * `server` is passed in rather than re-read, so a context switch mid-flight files the answer
   * under the relay that asked -- the same hazard `setOrgTree`'s `contextId` argument exists for.
   *
   * # And a newer answer for the same relay always wins
   *
   * That argument only orders answers *across* relays. Two refreshes of the **same** one can be in
   * flight together -- a `connect` and an inbound `org` event a moment apart -- and nothing makes
   * the network return them in the order they were sent, so the older reply landing second would
   * paint a permission that has since changed. `machineAccessSeq` is the stamp that settles it, and
   * it doubles as the `disposed` check: a controller that has been torn down must not write into a
   * store its replacement is already using.
   */
  const machineAccessSeq = new Map<string, number>();

  async function refreshMachineAccess(server: RelayUser & { serverId: string }): Promise<void> {
    // Before the *first* store write, not only before the reply. A `refreshOrgTree` whose `finally`
    // runs after teardown, or a settings page pressing its retry on a controller that has been
    // replaced, would otherwise write into a store its successor is already using -- which is the
    // hazard the `disposed` check at the reply exists for, one step earlier.
    if (disposed) return;
    const seq = (machineAccessSeq.get(server.serverId) ?? 0) + 1;
    machineAccessSeq.set(server.serverId, seq);
    // Before the await, so a reader that renders between the first ask and its reply sees `pending`
    // rather than `unasked`. A no-op from any other status; see `setMachineAccessPending`.
    store.getState().setMachineAccessPending(server.serverId);
    try {
      const rows = await readMachineAccess(server.relayUrl, server, fetchImpl, relayCredentialsFor(server));
      if (disposed || machineAccessSeq.get(server.serverId) !== seq) return;
      // The rows verbatim. The store derives the permission map, the sharing map and the manage set
      // from them, so the three cannot land out of step; see `setMachineAccess`.
      store.getState().setMachineAccess(rows, server.serverId);
    } catch (error) {
      // Still not a notice and still not a retry of its own; see above. The map keeps whatever it
      // last knew, and a context that has an answer keeps saying `loaded`.
      //
      // What is new is that a context with **no** answer now says `failed` instead of staying
      // silent. A badge can afford to render nothing for "we do not know"; a settings page cannot,
      // because "nothing" there meant *editable*, and the write was refused after the click.
      if (!disposed && machineAccessSeq.get(server.serverId) === seq) {
        store.getState().setMachineAccessFailed(server.serverId);
      }
      // And it is not silent in the log either. `onKeyAccessLog` is the seam for it -- same
      // subject, one seam - and `main.tsx` now attaches one, which it never did (#439).
      options.onKeyAccessLog?.(`machine access refresh failed: ${String(error)}`);
    }
  }

  /**
   * Stand down the org-tree retry: the tree landed, or there is no relay context to load one for.
   *
   * `owner` is the server whose answer is standing it down. A late success for the relay you just
   * switched *away* from must not disarm the one you switched *to* - the two outages are unrelated,
   * and that timer is the only thing that will fill the new sidebar. Called with no argument for the
   * teardown cases, where nothing should stay armed whoever owns it.
   */
  function cancelOrgRetry(owner?: string): void {
    if (owner !== undefined && orgRetryServerId !== undefined && orgRetryServerId !== owner) return;
    if (orgRetryTimer !== undefined) clearTimeout(orgRetryTimer);
    orgRetryTimer = undefined;
    orgRetryAttempt = 0;
    orgRetryServerId = undefined;
  }

  /**
   * Come back for the workspace list after a failed fetch, and say so once out of tries.
   *
   * Counted per server rather than globally: switching relays is a fresh question, and inheriting
   * the previous one's attempt count would spend a new server's retries on the old one's outage.
   */
  function scheduleOrgRetry(serverId: string, error: unknown): void {
    if (disposed || !orgRetryEnabled) return;
    // A revoked device or a suspended account (#203 §F) is final: asking again cannot change the
    // answer, and "The workspace list could not be loaded" would sit beside the notice that says
    // what actually happened, which the machine-list registry raises for the same server.
    if (error instanceof RelayCredentialRefusedError) {
      // And a retry an earlier outage armed goes too, or it would sign in again regardless.
      cancelOrgRetry(serverId);
      return;
    }
    // A failure that landed after a switch elsewhere is nobody's problem any more: the sidebar it
    // would have filled is not on screen, and switching back reconnects and asks again. Arming for
    // it here would hand the current server's counter to a context nobody is looking at.
    if (selectActiveServer(store.getState())?.serverId !== serverId) return;
    if (orgRetryServerId !== serverId) {
      orgRetryAttempt = 0;
      orgRetryServerId = serverId;
    }
    if (orgRetryTimer !== undefined) return;
    orgRetryAttempt += 1;
    if (orgRetryAttempt >= orgRetryAttempts) {
      // Reported only once the retries are spent, so a blip that heals itself never interrupts.
      reportProblem(ORG_TREE_UNAVAILABLE, error instanceof Error ? error.message : String(error));
      // The budget is spent for *this* outage, not for the rest of the session. An incoming `org`
      // event or a reconnect is a fresh reason to ask, and inheriting an exhausted counter would
      // give that attempt one try and no retries at all.
      orgRetryAttempt = 0;
      orgRetryServerId = undefined;
      return;
    }
    orgRetryTimer = setTimeout(() => {
      orgRetryTimer = undefined;
      void refreshOrgTree();
    }, Math.min(orgRetryMaxMs, orgRetryBaseMs * 2 ** (orgRetryAttempt - 1)));
  }

  function requireActiveServer() {
    const server = selectActiveServer(store.getState());
    if (!server) throw new Error("no active relay context");
    store.getState().ensureContextForServer(server);
    return server;
  }

  /**
   * One request waiting for the machine it was addressed to.
   *
   * **`machineId` is on the base type and not on the two entries that happened to need it**, and
   * that is the fix for a whole class of leak rather than a convenience. Every pending map here
   * used to rely solely on its own {@link fsTimeoutMs} deadline, so a machine leaving the fan-out
   * pool left its requests in flight - and an answer that arrived afterwards was applied as though
   * the machine were still there. For `session.history` that was not merely a stale promise: the
   * resolve path writes into `SessionState.history`, `removeMachineSessions` had just emptied that
   * map, and a machine coming back brings its sessions under the **same** `sessionId` (the id is the
   * transcript's, not the connection's) - so the returning session adopted its predecessor's
   * scrollback. `applyHistoryPage` now guards the write too; this closes the request.
   *
   * See {@link failPendingForMachine} for what happens to one when its machine goes.
   */
  interface Pending<T> {
    resolve: (value: T) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    /** The machine this request was addressed to. */
    machineId: string;
  }
  type PendingRequest = Omit<Pending<never>, "resolve">;
  const pendingRequests = new Set<Map<string, PendingRequest>>();

  function createPendingMap<Entry extends PendingRequest>(): Map<string, Entry> {
    const map = new Map<string, Entry>();
    pendingRequests.add(map);
    return map;
  }

  const pendingAdd = createPendingMap<Pending<ProjectInfo>>();
  let reqCounter = 0;
  /**
   * The tag is per-controller and random, so no two clients mint the same id.
   *
   * A lifecycle event is a **machine-wide broadcast** - every client watching the machine sees every
   * add - so `settleAdd` is keyed on an id that two clients must never both be waiting on. The
   * millisecond stamp made a collision unlikely; the tag makes it impossible without relying on two
   * clocks disagreeing. (Raised by an independent review.)
   */
  const reqTag = Math.random().toString(36).slice(2, 8);
  const disposedRequestError = () => new Error("controller disposed before the daemon answered");
  function ensureControllerOpen(): void {
    if (disposed) throw disposedRequestError();
  }
  const nextRequestId = () => {
    ensureControllerOpen();
    return `cli-${reqTag}-${Date.now().toString(36)}-${(++reqCounter).toString(36)}`;
  };

  function settleAdd(requestId: string, payload: ProjectInfo) {
    const entry = pendingAdd.get(requestId);
    if (!entry) return;
    pendingAdd.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(payload);
  }

  /**
   * A pending `project.add` gives up, because the daemon said no.
   *
   * **`requestId` when the refusal carries one, all of them when it does not.** The relay-side owner
   * gate (`cadred`'s `RelayProjectHost`) stamps the refused command's id onto the error, so the
   * common case rejects exactly the add that was refused. `ProjectManager`'s own failures - a
   * refused discard, a merge conflict, a bad path - reply with a bare message and no id, and for
   * those the only handle is that the error arrived on this connection's own caller-scoped reply
   * channel. `pendingAdd` holds only adds, so the worst the fallback can do is give up on an add
   * because a *different* project write of this user's failed at the same instant; ten seconds of a
   * spinner is the alternative.
   *
   * Without this a refusal was surfaced as a notice (see the caller) and the promise still ran its
   * full {@link fsTimeoutMs}, so the spawn dialog sat spinning for ten seconds after the user had
   * already been told why it would fail. The reason is passed through rather than reworded: it is
   * the daemon's sentence, and the dialog has room for it.
   */
  function failAdds(reason: string, requestId?: string) {
    const waiting = requestId !== undefined
      ? (pendingAdd.has(requestId) ? [[requestId, pendingAdd.get(requestId)!] as const] : [])
      : [...pendingAdd.entries()];
    for (const [id, entry] of waiting) {
      pendingAdd.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
  }

  /**
   * The `worktree.create` / `worktree.remove` calls in flight, by `requestId`.
   *
   * Its own map rather than a second use of {@link pendingAdd}, for the reason {@link pendingModels}
   * records: {@link failAdds} gives up on every entry it holds when an uncorrelated refusal arrives,
   * so a worktree removal parked there would be cancelled by an unrelated `project.add` failing at
   * the same instant. Both halves of this map are correlated by the daemon, so that fallback would
   * have nothing to add anyway.
   */
  const pendingWorktree = createPendingMap<Pending<WorktreeInfo>>();

  /**
   * The awaited `project.remove`s in flight, **by project id** -- the one handle the answer carries.
   * See {@link Controller.removeDaemonProject}.
   */
  const pendingRemove = createPendingMap<Pending<void>>();
  /** The one promise every caller waiting on a project's removal shares. See `removeDaemonProject`. */
  const removeWaits = new Map<string, Promise<void>>();
  /**
   * End the awaited removals a daemon refusal is **about** -- and only those.
   *
   * Not every uncorrelated refusal, which is what `failAdds` falls back to, because the cost here is
   * of a different order. A rejected wait is what tells an unfile not to register the folder again,
   * so a refusal that belonged to something else -- a merge conflict in another chat, a refused
   * discard -- arriving while a removal was in flight would let that removal land with nothing to
   * follow it: the folder forgotten by a control that promised to keep it. So a refusal ends a wait
   * only when it is provably that wait's:
   *
   * - `unknown project <id>` is `require_project`'s refusal, and names the project (`manager.rs`);
   * - the owner gate refuses by *caller* (`cadred`'s `RelayProjectHost`), so it is the answer to
   *   every project write this caller has in flight, every removal included.
   *
   * Anything else leaves the wait to its broadcast or its deadline.
   */
  function failRemoves(reason: string) {
    const unknown = /^unknown project (\S+)$/.exec(reason)?.[1];
    const ownerOnly = reason.startsWith("only the machine's owner can change its projects");
    for (const [projectId, entry] of [...pendingRemove]) {
      if (!(ownerOnly || projectId === unknown)) continue;
      pendingRemove.delete(projectId);
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
  }
  function settleRemove(projectId: string) {
    const entry = pendingRemove.get(projectId);
    if (!entry) return;
    pendingRemove.delete(projectId);
    clearTimeout(entry.timer);
    entry.resolve();
  }

  /**
   * Which machine a worktree write is bound for — the **same** machine the transport routes it to.
   *
   * `Pending.machineId` is what {@link failPendingForMachine} sweeps a request with when a machine
   * leaves the pool, so it has to be the real one and it has to come from the same place the routing
   * does: the project's own record. `""` is returned when the store does not hold the project — a
   * row from a list this client has since dropped — and an empty tag matches no machine id, so such a
   * request is simply not swept early and falls to its own deadline instead of being rejected on
   * another machine's departure.
   */
  function worktreeMachine(projectId: string | undefined, worktreeId: string | undefined): string {
    const state = store.getState();
    if (projectId !== undefined) return state.projects.get(projectId)?.machineId ?? "";
    if (worktreeId === undefined) return "";
    for (const [holder, list] of state.worktrees) {
      if (list.some((worktree) => worktree.worktreeId === worktreeId)) {
        return state.projects.get(holder)?.machineId ?? "";
      }
    }
    return "";
  }

  /**
   * How long a worktree write may take before the caller is told it did not answer.
   *
   * Longer than {@link fsTimeoutMs}, and deliberately: `git worktree add` writes a whole checkout —
   * a large repository on a slow disk is tens of seconds — while every `fs.*` call this client makes
   * is a stat or a page of bytes. The cost of the longer window is a slow *failure*; the cost of the
   * shorter one is a successful creation reported as a failure, which is worse.
   */
  const worktreeTimeoutMs = 30_000;

  function settleWorktree(requestId: string, worktree: WorktreeInfo) {
    const entry = pendingWorktree.get(requestId);
    if (!entry) return;
    pendingWorktree.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(worktree);
  }

  /**
   * The pending worktree write a refusal names, if it names one — and **nothing when it does not.**
   *
   * Deliberately narrower than {@link failAdds}, which falls back to every waiter it holds. That
   * fallback is safe there because `pendingAdd` holds only adds and a bare `project.add` refusal is
   * necessarily about one of them; here it is not, and the asymmetry is the point: a
   * `session.event{vcs}` error is how *every* project and worktree failure is reported, and only
   * `worktree.create` and `worktree.remove` carry a `requestId` at all. A failed **merge**, a failed
   * **list**, a failed `project.add` — none of them name a request, and all of them arrive here. So an
   * uncorrelated error that rejected the whole map would report an ongoing creation as failed because
   * an unrelated merge a moment earlier did. The promise would then be gone while the command went on
   * to succeed, which is the one outcome a caller cannot recover from.
   *
   * What an uncorrelated error therefore means for these two is ***nothing known***, and the request
   * keeps its own deadline. The daemon correlates both commands (they are the only two it does), so
   * this is the old-daemon path, where a 30-second timeout is the honest answer. (Raised by an
   * independent review.)
   */
  function failWorktrees(reason: string, requestId: string | undefined) {
    if (requestId === undefined) return;
    const entry = pendingWorktree.get(requestId);
    if (entry === undefined) return;
    pendingWorktree.delete(requestId);
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
  }

  /**
   * The `machine.models` reads and writes in flight, by `requestId`.
   *
   * Its own map rather than a second use of {@link pendingAdd}, because {@link failAdds} exists: a
   * bare `project.add` refusal with no id gives up on *every* entry of that map, and a model read
   * parked in it would be cancelled by an unrelated folder registration failing at the same instant.
   *
   * Reads and writes share the map because they share an answer -- `machine.models.result` is sent
   * for both, and a write is answered with the state after it, so the two settle identically.
   */
  // `machineId` comes off {@link Pending} - the result does not carry one (`machine.models.result`
  // is `{requestId, models}`), so the request this client made is the only record of which machine
  // answered.
  const pendingModels = createPendingMap<Pending<MachineModelsSnapshot> & { seq: number }>();

  /**
   * Issue order for `machine.models` commands, and the newest order already written to the roster.
   *
   * Correlation settles each promise with its own answer, which is a different question from *which
   * answer is newest*. A read issued before a write can resolve after it -- open the settings page,
   * click Add before the read lands -- and its snapshot predates the write, so applying it would put
   * the old list back and lose exactly the id that was just added.
   *
   * So an answer is written to the roster only when nothing newer already has been. Per machine,
   * because two machines' lists are unrelated; the counter is global because it only ever has to be
   * monotonic.
   *
   * Raised by an independent review, which was right that the first version's "a read is the freshest
   * statement the machine has made" was unsupported.
   */
  let modelsIssued = 0;
  const modelsApplied = new Map<string, number>();

  /**
   * **Correlated strictly, with no positional fallback.**
   *
   * A result carrying no `requestId` is not this client's answer to anything it can prove, and under
   * fan-out one client holds a connection per machine: settling the oldest pending entry would answer
   * a read of machine A with machine B's model list, which is worse than the timeout it avoids.
   */
  function settleModels(requestId: string | undefined, snapshot: MachineModelsSnapshot) {
    if (requestId === undefined) return;
    const entry = pendingModels.get(requestId);
    if (!entry) return;
    const models = snapshot.models;
    pendingModels.delete(requestId);
    clearTimeout(entry.timer);
    /*
      Written onto the roster as well as handed to the caller.

      The daemon answers a write with the state *after* it, so this is the advertisement, not an echo
      of what was sent - and the roster is where `useAvailableModels` reads. Without this, a model id
      added in machine settings stays invisible to the composer until the next connection
      re-advertises it, which is the one thing somebody who just added it is about to try.

      Guarded by issue order, not by arrival: see `modelsApplied`. The caller's promise still resolves
      either way, because a superseded answer is a stale *roster* update and a perfectly good reply to
      the question that was asked.
    */
    if ((modelsApplied.get(entry.machineId) ?? 0) < entry.seq) {
      modelsApplied.set(entry.machineId, entry.seq);
      store.getState().setMachineModels(entry.machineId, [...models]);
    }
    entry.resolve(snapshot);
  }

  /**
   * Send one `machine.models` command and wait for the result that echoes its id.
   *
   * The timeout is the only thing that distinguishes a daemon older than these commands from a slow
   * one: the union is additive, so such a daemon drops what it cannot parse and answers nothing at
   * all. {@link fsTimeoutMs} is reused rather than given a knob of its own -- this is the same class
   * of round trip as a directory listing, and a second timeout constant would only be a second thing
   * to keep in step.
   */
  /**
   * A `machine.models` command the daemon **refused or failed**, which does not arrive as a result.
   *
   * `crates/cadred/src/models.rs` answers a refused write ("only the machine's owner can change which
   * models it offers") and an unwritable config file with a `session.event{kind: error}` on the `vcs`
   * sentinel, carrying the command's `requestId` -- the same channel `ProjectManager` uses, because it
   * is the only one the protocol gives an arbitrary failure. Without this the promise would sit for
   * the full {@link fsTimeoutMs} and then report a *timeout*, which is the one thing that failure was
   * not: the daemon answered immediately, and answered with a sentence worth showing.
   *
   * Returns whether it claimed the error, so the `vcs` branch below does not also file it as a
   * version-control failure and give up on every pending folder registration.
   */
  function failModels(requestId: string, reason: string): boolean {
    const entry = pendingModels.get(requestId);
    if (!entry) return false;
    pendingModels.delete(requestId);
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
    return true;
  }

  /**
   * The `session.history` reads in flight, by `requestId`.
   *
   * Its own map for the reason {@link pendingModels} is not a second use of `pendingAdd`: it settles
   * on a different result type, and one map holding both would need a discriminant at every use to
   * recover a fact the caller already knew.
   *
   * Keyed **only** by `requestId`, with no positional fallback. One client holds a connection per
   * machine under fan-out, so settling the oldest entry would answer a scroll-up in one
   * conversation with another conversation's history -- silently, and prepended as though it
   * belonged there.
   *
   * The `machineId` {@link Pending} carries is what lets {@link failPendingForMachine} give up on a
   * page whose machine has left the pool, rather than resolving it into a store that has already
   * forgotten the session. This map had no machine at all until then, and that was the bug.
   */
  const pendingHistory = createPendingMap<Pending<SessionHistoryResultMsg>>();
  const pendingRounds = createPendingMap<Pending<SessionRoundsResultMsg>>();

  /** `session.branchExport` replies in flight (#1027), correlated strictly like history pages. */
  const pendingBranchExport = createPendingMap<Pending<SessionBranchExportResultMsg>>();
  const pendingRewinds = createPendingMap<Pending<SessionRewindResultMsg> & { sessionId: string; action: SessionRewindMsg["action"]; contextId: string }>();
  /**
   * `session.branch` requests in flight, by the `requestId` their `created` (or refusal) will carry.
   * Resolved with the new session's id. The spawn bookkeeping runs beside it — the same request id
   * is in `pendingSpawnRequests` — so focus and the refusal gate behave exactly as for a spawn.
   */
  const pendingBranches = createPendingMap<Pending<string> & { focus?: boolean }>();

  /**
   * Forget a branch request everywhere it was recorded: its pending entry, its timer, and its id in
   * `pendingSpawnRequests` (which is only there so a refusal is correlated as ours). The one exit
   * for every way a branch ends, so a timeout or a departed machine cannot leave a late answer to
   * be read as a spawn's.
   */
  function retireBranch(requestId: string): void {
    const entry = pendingBranches.get(requestId);
    if (entry !== undefined) clearTimeout(entry.timer);
    pendingBranches.delete(requestId);
    pendingSpawnRequests.delete(requestId);
  }

  function settleBranchExport(result: SessionBranchExportResultMsg): void {
    const entry = pendingBranchExport.get(result.requestId);
    if (!entry) return;
    pendingBranchExport.delete(result.requestId);
    clearTimeout(entry.timer);
    if (result.error !== undefined || result.seed === undefined) {
      entry.reject(new Error(result.error ?? translate("session.branch.errorNoReason")));
    } else entry.resolve(result);
  }

  /** Correlated strictly, with no positional fallback -- see {@link settleModels}. */
  function settleHistory(result: SessionHistoryResultMsg): void {
    const entry = pendingHistory.get(result.requestId);
    if (!entry) return;
    pendingHistory.delete(result.requestId);
    clearTimeout(entry.timer);
    /*
      A carried `error` is rejected rather than resolved as an empty page, and the distinction is
      the reader's: "there is nothing older" ends the scroll-up, while "this machine would not say"
      is a failure a caller may want to retry or surface. Resolving both as `{ fetched: 0 }` would
      make a refused read indistinguishable from the start of the conversation, and the scroll-up
      would stop for good on a session that was merely momentarily unreadable.
    */
    if (result.error !== undefined) entry.reject(new Error(result.error));
    else entry.resolve(result);
  }

  /** `session.taskOutput`, parked the way history pages are and swept by the same departure. */
  const pendingTaskOutput = createPendingMap<Pending<SessionTaskOutputResultMsg>>();

  function settleTaskOutput(result: SessionTaskOutputResultMsg): void {
    const entry = pendingTaskOutput.get(result.requestId);
    if (!entry) return;
    pendingTaskOutput.delete(result.requestId);
    clearTimeout(entry.timer);
    if (result.error !== undefined) entry.reject(new Error(result.error));
    else entry.resolve(result);
  }

  /**
   * `vcs.summary`, `vcs.diff` and `vcs.remote` (#1063): one map each, parked and swept like every
   * other read here. The git sections are a read of the session's checkout on its own machine, so
   * they take the same deadline, the same departure sweep and the same carried-`error` rejection.
   */
  const pendingVcsSummary = createPendingMap<Pending<VcsSummaryResultMsg>>();
  const pendingVcsDiff = createPendingMap<Pending<VcsDiffResultMsg>>();
  const pendingVcsRemote = createPendingMap<Pending<VcsRemoteResultMsg>>();
  const pendingVcsStatus = createPendingMap<Pending<VcsStatusResult>>();

  function settleVcs<T extends { requestId: string; error?: string | undefined }>(
    map: Map<string, Pending<T>>,
    result: T,
  ): void {
    const entry = map.get(result.requestId);
    if (!entry) return;
    map.delete(result.requestId);
    clearTimeout(entry.timer);
    if (result.error !== undefined) entry.reject(new Error(result.error));
    else entry.resolve(result);
  }

  function askVcs<T extends { requestId: string; error?: string | undefined }>(
    sessionId: string,
    what: string,
    command: (requestId: string, machineId: string) => ClientCommandMsg,
    map: Map<string, Pending<T>>,
    timeoutMs = fsTimeoutMs,
  ): Promise<T> {
    const machineId = store.getState().sessions.get(sessionId)?.machineId;
    // An archived session read in the page has no machine behind it and no checkout to read.
    if (machineId === undefined) return Promise.reject(new Error(`${what}: no machine is known for ${sessionId}`));
    return new Promise<T>((resolve, reject) => {
      const requestId = nextRequestId();
      const timer = setTimeout(() => {
        map.delete(requestId);
        reject(new Error(`${what} timeout`));
      }, timeoutMs);
      map.set(requestId, { timer, reject, machineId, resolve });
      const sent = engine.send(command(requestId, machineId));
      if (!sent) {
        map.delete(requestId);
        clearTimeout(timer);
        reject(new Error(`${what} was not sent: no connection to this machine`));
      }
    });
  }

  function askModels(
    machineId: string,
    what: string,
    command: (requestId: string) => ClientCommandMsg,
    /**
     * Longer than `fsTimeoutMs` for the one command whose work is a vendor process rather than a
     * file read. See {@link ControllerOptions.modelRefreshTimeoutMs}; every other caller wants the
     * shared deadline and says so by omitting this.
     */
    timeoutMs: number = fsTimeoutMs,
  ): Promise<MachineModelsSnapshot> {
    return new Promise<MachineModelsSnapshot>((resolve, reject) => {
      const requestId = nextRequestId();
      const timer = setTimeout(() => {
        pendingModels.delete(requestId);
        reject(new Error(`${what} timeout`));
      }, timeoutMs);
      pendingModels.set(requestId, { resolve, reject, timer, machineId, seq: ++modelsIssued });
      // `send` reports whether anything carried the frame. A command that never left would otherwise
      // sit for the full timeout before saying so, and the reason it did not leave (no connection,
      // no route to that machine under fan-out) is knowable right now.
      if (!engine.send(command(requestId))) {
        pendingModels.delete(requestId);
        clearTimeout(timer);
        reject(new Error(`${what} was not sent: no connection to this machine`));
      }
    });
  }

  /**
   * The `machine.providers` reads and writes in flight, by `requestId`.
   *
   * Its own map for the reason {@link pendingModels} is not a second use of `pendingAdd`: the two
   * families settle on different result types, and one map holding both would need a discriminant
   * at every use to recover a fact the caller already knew.
   *
   * It shares {@link modelsIssued} / {@link modelsApplied}, though, and that sharing is the point:
   * both families carry a model list onto the roster, so a providers read that started before a
   * models write must not be allowed to put the pre-write list back merely because it landed second.
   */
  const pendingProviderAccounts = createPendingMap<Pending<MachineProviderAccountsResultMsg>>();
  function askProviderAccounts(machineId: string, command: (requestId: string) => ClientCommandMsg) {
    return new Promise<MachineProviderAccountsResultMsg>((resolve, reject) => {
      const requestId = nextRequestId();
      const timer = setTimeout(() => {
        pendingProviderAccounts.delete(requestId);
        reject(new ProviderAccountRequestError("timeout"));
      }, fsTimeoutMs);
      pendingProviderAccounts.set(requestId, { resolve, reject, timer, machineId });
      if (!engine.send(command(requestId))) {
        pendingProviderAccounts.delete(requestId);
        clearTimeout(timer);
        reject(new ProviderAccountRequestError("disconnected"));
      }
    });
  }
  function failProviderAccounts(requestId: string, reason: string, denied: unknown): boolean {
    const entry = pendingProviderAccounts.get(requestId);
    if (!entry) return false;
    pendingProviderAccounts.delete(requestId);
    clearTimeout(entry.timer);
    entry.reject(denied === "native-account-owner-required" ? new ProviderAccountRequestError("forbidden", reason) : new Error(reason));
    return true;
  }

  const pendingProviders = createPendingMap<Pending<MachineProvidersSnapshot> & { seq: number }>();

  /** Correlated strictly, with no positional fallback — see {@link settleModels}. */
  function settleProviders(requestId: string | undefined, snapshot: MachineProvidersSnapshot) {
    if (requestId === undefined) return;
    const entry = pendingProviders.get(requestId);
    if (!entry) return;
    pendingProviders.delete(requestId);
    clearTimeout(entry.timer);
    // The models half of the answer goes onto the roster, exactly as a `machine.models.result`
    // does: this frame carries the same advertisement, so a composer that reads the roster must
    // not be left a version behind because the page that refreshed it was the Providers page.
    if ((modelsApplied.get(entry.machineId) ?? 0) < entry.seq) {
      modelsApplied.set(entry.machineId, entry.seq);
      store.getState().setMachineModels(entry.machineId, [...snapshot.models]);
    }
    entry.resolve(snapshot);
  }

  /**
   * The `machine.providers.discover` calls in flight, by `requestId`.
   *
   * Its own map for the reason {@link pendingProviders} is not a second use of {@link pendingModels}
   * — it settles on a different type. It shares **none** of the roster bookkeeping those two do, and
   * that is the point rather than an omission: a discovered list is what an *endpoint* says it
   * serves, not what this machine advertises, so putting it on the roster would make a composer
   * offer ids the machine has never been configured with.
   */
  const pendingDiscovery = createPendingMap<Pending<DiscoveredProviderModels>>();

  function settleDiscovery(requestId: string | undefined, found: DiscoveredProviderModels) {
    if (requestId === undefined) return;
    const entry = pendingDiscovery.get(requestId);
    if (!entry) return;
    pendingDiscovery.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(found);
  }

  /** A refused or failed `machine.providers.discover`. See {@link failModels}. */
  function failDiscovery(requestId: string, reason: string): boolean {
    const entry = pendingDiscovery.get(requestId);
    if (!entry) return false;
    pendingDiscovery.delete(requestId);
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
    return true;
  }

  /** A refused or failed `machine.providers` command. See {@link failModels}. */
  function failProviders(requestId: string, reason: string): boolean {
    const entry = pendingProviders.get(requestId);
    if (!entry) return false;
    pendingProviders.delete(requestId);
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
    return true;
  }

  /**
   * The `machine.name` reads and writes in flight, by `requestId`.
   *
   * Its own map for the reason {@link pendingProviders} is: it settles on a different type, and one
   * map holding two would need a discriminant nothing on the wire supplies.
   */
  const pendingName = createPendingMap<Pending<MachineNameSnapshot>>();

  /** Correlated strictly, with no positional fallback -- see {@link settleModels}. */
  function settleName(requestId: string | undefined, snapshot: MachineNameSnapshot) {
    if (requestId === undefined) return;
    const entry = pendingName.get(requestId);
    if (!entry) return;
    pendingName.delete(requestId);
    clearTimeout(entry.timer);
    // The relay owns its display names. On the direct socket, show the daemon's real hostname.
    if (localIdentityUrl === store.getState().daemonUrl && store.getState().active.contextId === "local") {
      const row = store.getState().machines.values().next().value;
      if (row && row.name !== snapshot.hostname) {
        store.getState().setMachines([{ ...row, name: snapshot.hostname }], "local");
      }
    }
    entry.resolve(snapshot);
  }

  /** A refused or failed `machine.name` command. See {@link failModels}. */
  function failName(requestId: string, reason: string): boolean {
    const entry = pendingName.get(requestId);
    if (!entry) return false;
    pendingName.delete(requestId);
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
    return true;
  }

  function askName(
    machineId: string,
    what: string,
    command: (requestId: string) => ClientCommandMsg,
  ): Promise<MachineNameSnapshot> {
    return new Promise<MachineNameSnapshot>((resolve, reject) => {
      const requestId = nextRequestId();
      const timer = setTimeout(() => {
        pendingName.delete(requestId);
        reject(new Error(`${what} timeout`));
      }, fsTimeoutMs);
      pendingName.set(requestId, { resolve, reject, timer, machineId });
      if (!engine.send(command(requestId))) {
        pendingName.delete(requestId);
        clearTimeout(timer);
        reject(new Error(`${what} was not sent: no connection to this machine`));
      }
    });
  }

  /** The `project.vetFolders` questions in flight, by `requestId` (#1382). Its own map, as {@link pendingName}. */
  const pendingProjectInspect = createPendingMap<Pending<ProjectInspectResultMsg>>();

  const pendingVet = createPendingMap<Pending<FolderVerdictMsg[]>>();

  function settleVet(requestId: string, folders: FolderVerdictMsg[]): void {
    const entry = pendingVet.get(requestId);
    if (!entry) return;
    pendingVet.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(folders);
  }

  /** A refused `project.vetFolders` (a relay caller who is not the owner). See {@link failName}. */
  function failVet(requestId: string, reason: string): boolean {
    const entry = pendingVet.get(requestId);
    if (!entry) return false;
    pendingVet.delete(requestId);
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
    return true;
  }

  /**
   * The `machine.environment.*` commands in flight (#1380), by `requestId`. One map for the three:
   * each settles on its own result type, and a refusal is claimed by id whichever it was.
   */
  const pendingEnvironment = createPendingMap<Pending<unknown>>();

  function settleEnvironment(requestId: string, value: unknown): void {
    const entry = pendingEnvironment.get(requestId);
    if (!entry) return;
    pendingEnvironment.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(value);
  }

  function failEnvironment(requestId: string, reason: string): boolean {
    const entry = pendingEnvironment.get(requestId);
    if (!entry) return false;
    pendingEnvironment.delete(requestId);
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
    return true;
  }

  function askEnvironment<T>(machineId: string, label: string, timeoutMs: number, build: (requestId: string) => ClientCommandMsg): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const requestId = nextRequestId();
      const timer = setTimeout(() => {
        pendingEnvironment.delete(requestId);
        reject(new Error(`${label} timeout`));
      }, timeoutMs);
      // Each request settles with its own result type; the map holds them all, so `T` is erased here.
      pendingEnvironment.set(requestId, { resolve: resolve as (value: unknown) => void, reject, timer, machineId });
      if (!engine.send(build(requestId))) {
        pendingEnvironment.delete(requestId);
        clearTimeout(timer);
        reject(new Error(`${label} was not sent: no connection to this machine`));
      }
    });
  }

  /** The `machine.node` reads, writes and installs in flight, by `requestId`. Its own map, as {@link pendingName}. */
  const pendingNode = createPendingMap<Pending<MachineNodeSnapshot>>();
  const pendingCodexDaemon = createPendingMap<Pending<void>>();
  const pendingCliPlan = createPendingMap<Pending<MachineProviderCliPlanMsg>>();
  const pendingCliUpdate = createPendingMap<Pending<MachineProviderCliUpdatedMsg>>();
  /** Where an in-flight update's streamed output goes, by request; dropped when the update settles. */
  const cliOutputSinks = new Map<string, (text: string) => void>();
  function failCli(requestId: string, reason: string): boolean {
    for (const pending of [pendingCliPlan, pendingCliUpdate] as Map<string, Pending<unknown>>[]) {
      const entry = pending.get(requestId);
      if (!entry) continue;
      pending.delete(requestId);
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      return true;
    }
    return false;
  }

  function failCodexDaemon(requestId: string, reason: string): boolean {
    const entry = pendingCodexDaemon.get(requestId);
    if (!entry) return false;
    pendingCodexDaemon.delete(requestId);
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
    return true;
  }

  /**
   * Every `machine.node.result`, correlated or not, updates the machine row the Plugin Store reads
   * (`nodeRuntime`); a correlated one also settles its caller. The broadcast after another window's
   * write or install is what keeps two windows' Settings pages agreeing.
   */
  function settleNode(machineId: string, requestId: string | undefined, snapshot: MachineNodeSnapshot) {
    store.getState().setMachineNodeRuntime(machineId, snapshot.resolution);
    if (requestId === undefined) return;
    const entry = pendingNode.get(requestId);
    if (!entry) return;
    pendingNode.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(snapshot);
  }

  /** A refused or failed `machine.node` command. See {@link failName}. */
  function failNode(requestId: string, reason: string): boolean {
    const entry = pendingNode.get(requestId);
    if (!entry) return false;
    pendingNode.delete(requestId);
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
    return true;
  }

  function askNode(
    machineId: string,
    what: string,
    timeoutMs: number,
    command: (requestId: string) => ClientCommandMsg,
  ): Promise<MachineNodeSnapshot> {
    return new Promise<MachineNodeSnapshot>((resolve, reject) => {
      const requestId = nextRequestId();
      const timer = setTimeout(() => {
        pendingNode.delete(requestId);
        reject(new Error(`${what} timeout`));
      }, timeoutMs);
      pendingNode.set(requestId, { resolve, reject, timer, machineId });
      if (!engine.send(command(requestId))) {
        pendingNode.delete(requestId);
        clearTimeout(timer);
        reject(new Error(`${what} was not sent: no connection to this machine`));
      }
    });
  }

  /** The `machine.computerUse` commands in flight, by `requestId`. Its own map, as {@link pendingNode}. */
  const pendingComputerUse = createPendingMap<Pending<MachineComputerUseSnapshot>>();
  /**
   * The order this window asked in, and the newest ask whose answer is on each machine's row. The
   * daemon answers each command on its own task, so a slow read can land after a write sent later;
   * filed regardless, it would put the page back on the state before the write.
   */
  let computerUseAsks = 0;
  const computerUseTicket = new Map<string, number>();
  const computerUseFiled = new Map<string, number>();

  /**
   * Every `machine.computerUse.result`, correlated or not, updates the machine row the page reads;
   * a correlated one also settles its caller. The broadcast after another window's switch or install
   * is what keeps two windows' pages agreeing.
   */
  function settleComputerUse(machineId: string, requestId: string | undefined, snapshot: MachineComputerUseSnapshot) {
    // A broadcast reports a write that has finished, so it is at least as new as anything asked so
    // far; a correlated answer is filed only when nothing newer is on the row already.
    const ticket = requestId === undefined ? computerUseAsks : computerUseTicket.get(requestId);
    if (requestId !== undefined) computerUseTicket.delete(requestId);
    if (ticket === undefined || ticket >= (computerUseFiled.get(machineId) ?? 0)) {
      if (ticket !== undefined) computerUseFiled.set(machineId, ticket);
      store.getState().setMachineComputerUse(machineId, snapshot);
    }
    if (requestId === undefined) return;
    const entry = pendingComputerUse.get(requestId);
    if (!entry) return;
    pendingComputerUse.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(snapshot);
  }

  /** A refused or failed `machine.computerUse` command. See {@link failName}. */
  function failComputerUse(requestId: string, reason: string): boolean {
    const entry = pendingComputerUse.get(requestId);
    if (!entry) return false;
    pendingComputerUse.delete(requestId);
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
    return true;
  }

  function askComputerUse(
    machineId: string,
    what: string,
    timeoutMs: number,
    command: (requestId: string) => ClientCommandMsg,
  ): Promise<MachineComputerUseSnapshot> {
    return new Promise<MachineComputerUseSnapshot>((resolve, reject) => {
      const requestId = nextRequestId();
      computerUseTicket.set(requestId, ++computerUseAsks);
      const timer = setTimeout(() => {
        computerUseTicket.delete(requestId);
        pendingComputerUse.delete(requestId);
        reject(new Error(`${what} timeout`));
      }, timeoutMs);
      pendingComputerUse.set(requestId, { resolve, reject, timer, machineId });
      if (!engine.send(command(requestId))) {
        pendingComputerUse.delete(requestId);
        clearTimeout(timer);
        reject(new Error(`${what} was not sent: no connection to this machine`));
      }
    });
  }

  /** The `machine.promptEnhancement` reads and writes in flight, by `requestId`. */
  const pendingPromptSettings = createPendingMap<Pending<PromptEnhancementSnapshot>>();
  /** The `prompt.enhance` requests in flight, by `requestId`. */
  const pendingEnhance = createPendingMap<Pending<PromptEnhanceResultMsg>>();

  /**
   * Every `machine.promptEnhancement.result`, correlated or not, updates the machine row the
   * composer reads; a correlated one also settles its caller. The broadcast after another window's
   * write is what makes every composer show or hide its Enhance action together.
   */
  function settlePromptSettings(machineId: string, requestId: string | undefined, snapshot: PromptEnhancementSnapshot) {
    store.getState().setMachinePromptEnhancement(machineId, snapshot);
    if (requestId === undefined) return;
    const entry = pendingPromptSettings.get(requestId);
    if (!entry) return;
    pendingPromptSettings.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(snapshot);
  }

  /** A refused `machine.promptEnhancement` command. See {@link failName}. */
  function failPromptSettings(requestId: string, reason: string): boolean {
    const entry = pendingPromptSettings.get(requestId);
    if (!entry) return false;
    pendingPromptSettings.delete(requestId);
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
    return true;
  }

  function askPromptSettings(
    machineId: string,
    what: string,
    command: (requestId: string) => ClientCommandMsg,
  ): Promise<PromptEnhancementSnapshot> {
    return new Promise<PromptEnhancementSnapshot>((resolve, reject) => {
      const requestId = nextRequestId();
      const timer = setTimeout(() => {
        pendingPromptSettings.delete(requestId);
        reject(new Error(`${what} timeout`));
      }, fsTimeoutMs);
      pendingPromptSettings.set(requestId, { resolve, reject, timer, machineId });
      if (!engine.send(command(requestId))) {
        pendingPromptSettings.delete(requestId);
        clearTimeout(timer);
        reject(new Error(`${what} was not sent: no connection to this machine`));
      }
    });
  }

  function settleEnhance(result: PromptEnhanceResultMsg) {
    const entry = pendingEnhance.get(result.requestId);
    if (!entry) return;
    pendingEnhance.delete(result.requestId);
    clearTimeout(entry.timer);
    entry.resolve(result);
  }

  function askProviders(
    machineId: string,
    what: string,
    command: (requestId: string) => ClientCommandMsg,
    /**
     * Longer than `fsTimeoutMs` for the one `machine.providers.*` command whose work is a **vendor
     * turn** rather than a file read — see {@link ControllerOptions.providerProbeTimeoutMs}. Every
     * other caller here wants the shared deadline and says so by omitting this, exactly as
     * {@link askModels}' callers do.
     */
    timeoutMs: number = fsTimeoutMs,
  ): Promise<MachineProvidersSnapshot> {
    return new Promise<MachineProvidersSnapshot>((resolve, reject) => {
      const requestId = nextRequestId();
      const timer = setTimeout(() => {
        pendingProviders.delete(requestId);
        reject(new Error(`${what} timeout`));
      }, timeoutMs);
      pendingProviders.set(requestId, { resolve, reject, timer, machineId, seq: ++modelsIssued });
      if (!engine.send(command(requestId))) {
        pendingProviders.delete(requestId);
        clearTimeout(timer);
        reject(new Error(`${what} was not sent: no connection to this machine`));
      }
    });
  }

  /**
   * The `machine.plugins` reads and writes in flight, by `requestId`.
   *
   * Its own map for the reason {@link pendingModels} is not a second use of `pendingAdd`: the two
   * families settle on different result types, and one map holding both would need a discriminant
   * at every use to recover a fact the caller already knew.
   *
   * Its own `seq`/`applied` pair rather than sharing {@link modelsIssued}/{@link modelsApplied}:
   * those guard the **models** roster specifically, and a plugin roster is unrelated data -- sharing
   * the counter would let a `machine.plugins` write silently supersede a `machine.models` read that
   * is still in flight, which is not a race these two ever have.
   */
  const pendingPlugins = createPendingMap<Pending<MachinePluginsSnapshot> & { seq: number }>();
  let pluginsIssued = 0;
  const pluginsApplied = new Map<string, number>();
  const pluginRevisions = new Map<string, number>();

  /** Apply one roster in issue order to both copies the workbench reads. */
  function applyPlugins(
    machineId: string,
    snapshot: MachinePluginsSnapshot,
    seq: number,
    revision: number | undefined,
  ) {
    if (revision !== undefined) {
      if ((pluginRevisions.get(machineId) ?? -1) > revision) return;
      pluginRevisions.set(machineId, revision);
      pluginsApplied.set(machineId, Math.max(pluginsApplied.get(machineId) ?? 0, seq));
    } else {
      if ((pluginsApplied.get(machineId) ?? 0) >= seq) return;
      pluginsApplied.set(machineId, seq);
    }
    store.getState().setMachinePlugins(machineId, snapshot.plugins, { supportsProjectContext: snapshot.supportsProjectContext, supportedLevels: snapshot.supportedLevels, broken: snapshot.broken, unreadable: snapshot.unreadable, installing: snapshot.installing }, store.getState().active.contextId);
    // The app-wide installed set is seeded once, from the first roster this install ever sees: an
    // existing user keeps the plugins they had enabled, and a fresh install records the defaults
    // (`DEFAULT_INSTALLED_PLUGINS`: the theme, the pet and the full core set, including providers).
    // Nothing after that first answer re-seeds (spec §3).
    store.getState().seedInstalledPlugins(snapshot.plugins.filter((plugin) => plugin.enabled).map((plugin) => plugin.manifest.id));
    mirrorMachinePlugins(machineId, snapshot.plugins);
    pluginRoster.set(machineId, { phase: "known" });
  }

  /**
   * Settle this window's request, or apply a daemon broadcast naming its machine.
   *
   * A result without either identity remains unusable and is ignored for compatibility with the
   * original response shape. New daemons include `machineId` on every result and omit `requestId`
   * only on the post-write broadcast sent to the other local windows.
   */
  function settlePlugins(
    requestId: string | undefined,
    reportedMachineId: string | undefined,
    revision: number | undefined,
    snapshot: MachinePluginsSnapshot,
  ) {
    if (requestId === undefined) {
      // An unsolicited legacy result has no globally comparable order, so applying it could let a
      // stale window overwrite a newer correlated write. New daemons broadcast both fields.
      if (reportedMachineId !== undefined && revision !== undefined) {
        applyPlugins(reportedMachineId, snapshot, ++pluginsIssued, revision);
      }
      return;
    }
    const entry = pendingPlugins.get(requestId);
    if (!entry) return;
    pendingPlugins.delete(requestId);
    clearTimeout(entry.timer);
    if (reportedMachineId !== undefined && reportedMachineId !== entry.machineId) {
      entry.reject(new Error(
        `machine.plugins.result named ${reportedMachineId}, expected ${entry.machineId}`,
      ));
      return;
    }
    // Written onto the roster as well as handed to the caller, guarded by issue order rather than
    // arrival, for the reason `settleModels` guards `modelsApplied`: a read issued before a write
    // can resolve after it, and applying it unconditionally would put the pre-write roster back.
    applyPlugins(entry.machineId, snapshot, entry.seq, revision);
    entry.resolve(snapshot);
  }

  const pendingPluginConfig = createPendingMap<Pending<PluginConfigSnapshot> & { pluginId: string }>();

  function askPluginConfig(
    machineId: string,
    pluginId: string,
    what: string,
    command: (requestId: string) => ClientCommandMsg,
  ): Promise<PluginConfigSnapshot> {
    return new Promise<PluginConfigSnapshot>((resolve, reject) => {
      const requestId = nextRequestId();
      const timer = setTimeout(() => {
        pendingPluginConfig.delete(requestId);
        reject(new Error(`${what} timeout`));
      }, fsTimeoutMs);
      pendingPluginConfig.set(requestId, { resolve, reject, timer, machineId, pluginId });
      if (!engine.send(command(requestId))) {
        pendingPluginConfig.delete(requestId);
        clearTimeout(timer);
        reject(new Error(`${what} was not sent: no connection to this machine`));
      }
    });
  }

  function settlePluginConfig(event: Extract<DaemonEventMsg, { type: "machine.plugins.config.result" }>): void {
    if (event.requestId === undefined) return;
    const entry = pendingPluginConfig.get(event.requestId);
    if (!entry) return;
    pendingPluginConfig.delete(event.requestId);
    clearTimeout(entry.timer);
    if (event.machineId !== entry.machineId || event.pluginId !== entry.pluginId) {
      entry.reject(new Error(
        `machine.plugins.config.result named ${event.machineId}/${event.pluginId}, expected ${entry.machineId}/${entry.pluginId}`,
      ));
      return;
    }
    entry.resolve({
      values: event.values,
      secretsSet: event.secretsSet,
      ...(event.detected === undefined ? {} : { detected: event.detected }),
    });
  }

  const pendingPeerSend = createPendingMap<
    Pending<SessionPeerResultMsg> & {
      contextId: string;
      sessionId: string;
      targetSessionId: string;
      mode: SessionPeerMode;
    }
  >();
  function askPeerSend(
    sessionId: string,
    targetSessionId: string,
    text: string,
    options?: { mode?: SessionPeerMode; cwd?: string },
  ): Promise<SessionPeerResultMsg> {
    return new Promise((resolve, reject) => {
      const requestId = nextRequestId();
      const state = store.getState();
      const machineId = state.sessions.get(sessionId)?.machineId ?? "";
      const contextId = state.active.contextId;
      const mode: SessionPeerMode = options?.mode ?? "fork";
      const timer = setTimeout(() => {
        pendingPeerSend.delete(requestId);
        reject(new Error("session.peer.send timed out"));
      }, 35_000);
      pendingPeerSend.set(requestId, {
        resolve,
        reject,
        timer,
        machineId,
        contextId,
        sessionId,
        targetSessionId,
        mode,
      });
      const sent = engine.send({
        type: "session.peer.send",
        requestId,
        sessionId,
        targetSessionId,
        userId: state.userId,
        text,
        ...(options?.mode ? { mode: options.mode } : {}),
        ...(options?.cwd ? { cwd: options.cwd } : {}),
      });
      if (!sent) {
        pendingPeerSend.delete(requestId);
        clearTimeout(timer);
        reject(new Error("session.peer.send was not sent: no connection to this machine"));
      }
    });
  }

  const pendingContext = createPendingMap<Pending<SessionContextResultMsg> & { sessionId: string }>();
  function askContext(sessionId: string, action: SessionContextMsg["action"]): Promise<SessionContextResultMsg> {
    return new Promise((resolve, reject) => {
      const requestId = nextRequestId();
      const machineId = store.getState().sessions.get(sessionId)?.machineId ?? "";
      const timer = setTimeout(() => {
        pendingContext.delete(requestId);
        reject(new Error(translate("session.contextControls.timeout")));
      }, 35_000);
      pendingContext.set(requestId, { resolve, reject, timer, machineId, sessionId });
      if (!engine.send({ type: "session.context", requestId, sessionId, userId: store.getState().userId, action })) {
        pendingContext.delete(requestId);
        clearTimeout(timer);
        reject(new Error(translate("session.contextControls.notSent")));
      }
    });
  }

  /**
   * A draft's `commands.list`, one promise per ask. See {@link Controller.listCommands}.
   *
   * Its own map for the reason {@link pendingPlugins} has one: the answer is a command list, and a
   * shared map would need a discriminant at every use to recover what the caller already knew.
   */
  const pendingCommandLists = createPendingMap<Pending<SlashCommand[]> & { vendor: Vendor; cwd: string }>();

  function askCommands(machineId: string, vendor: Vendor, cwd: string): Promise<SlashCommand[]> {
    const what = `commands.list ${machineId}`;
    return new Promise<SlashCommand[]>((resolve, reject) => {
      const requestId = nextRequestId();
      const timer = setTimeout(() => {
        pendingCommandLists.delete(requestId);
        reject(new Error(`${what} timeout`));
      }, fsTimeoutMs);
      pendingCommandLists.set(requestId, { resolve, reject, timer, machineId, vendor, cwd });
      if (!engine.send({ type: "commands.list", machineId, vendor, cwd, requestId })) {
        pendingCommandLists.delete(requestId);
        clearTimeout(timer);
        reject(new Error(`${what} was not sent: no connection to this machine`));
      }
    });
  }

  function settleCommandList(event: Extract<DaemonEventMsg, { type: "commands.list.result" }>): void {
    const entry = pendingCommandLists.get(event.requestId);
    if (!entry) return;
    pendingCommandLists.delete(event.requestId);
    clearTimeout(entry.timer);
    // The daemon echoes what it was asked; an answer about another folder is not this answer.
    if (event.vendor !== entry.vendor || event.cwd !== entry.cwd) {
      entry.reject(new Error(`commands.list.result named ${event.vendor}/${event.cwd}, expected ${entry.vendor}/${entry.cwd}`));
      return;
    }
    entry.resolve(event.commands);
  }

  /** A refused or failed `machine.plugins.config` command. See {@link failPlugins}. */
  function failPluginConfig(requestId: string, reason: string): boolean {
    const entry = pendingPluginConfig.get(requestId);
    if (!entry) return false;
    pendingPluginConfig.delete(requestId);
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
    return true;
  }

  /** A refused or failed `machine.plugins` command. See {@link failModels}. */
  function failPlugins(requestId: string, reason: string): boolean {
    const entry = pendingPlugins.get(requestId);
    if (!entry) return false;
    pendingPlugins.delete(requestId);
    clearTimeout(entry.timer);
    entry.reject(new Error(reason));
    return true;
  }

  /**
   * `timeoutMs` defaults to the ordinary file deadline, and is widened by exactly one caller:
   * {@link Controller.installMachinePlugin}, which downloads and unpacks an archive. See there.
   */
  function askPlugins(
    machineId: string,
    what: string,
    command: (requestId: string) => ClientCommandMsg,
    timeoutMs: number = fsTimeoutMs,
  ): Promise<MachinePluginsSnapshot> {
    return new Promise<MachinePluginsSnapshot>((resolve, reject) => {
      const requestId = nextRequestId();
      const timer = setTimeout(() => {
        pendingPlugins.delete(requestId);
        reject(new Error(`${what} timeout`));
      }, timeoutMs);
      pendingPlugins.set(requestId, { resolve, reject, timer, machineId, seq: ++pluginsIssued });
      if (!engine.send(command(requestId))) {
        pendingPlugins.delete(requestId);
        clearTimeout(timer);
        reject(new Error(`${what} was not sent: no connection to this machine`));
      }
    });
  }

  /**
   * How far this controller has got with each machine's plugin roster.
   *
   * A machine with no entry has never been asked (or has been forgotten and may be asked again);
   * the three phases are what happened to the asking:
   *
   * - `pending` -- a `machine.plugins.read` is on the wire. Holds the promise, so a second appearance
   *   of the same machine - and an explicit {@link Controller.readMachinePlugins} racing it - joins
   *   that request instead of issuing a duplicate.
   * - `known` -- a roster has been applied to the store and to `pluginRegistry`. Nothing asks again
   *   until the machine leaves or the connection does.
   * - `failed` -- the read did not arrive: refused on send, timed out, or answered with an error.
   *   Held rather than cleared, because {@link reconcileMachinePlugins} runs on **every** store
   *   update - clearing it would re-ask on the next transcript line, and a machine that cannot
   *   answer would be asked hundreds of times a minute. The retry is an edge (the machine coming
   *   back online, or a reconnect), not a poll.
   */
  type PluginRosterState =
    | { phase: "pending"; read: Promise<MachinePluginsSnapshot> }
    | { phase: "known" }
    | { phase: "failed" };
  const pluginRoster = new Map<string, PluginRosterState>();
  /** Prevent a synchronous store notification during teardown from re-reading the old socket. */
  let suppressPluginReconcile = false;

  /**
   * Read `machineId`'s plugin roster, or join the read already in flight for it.
   *
   * The one path both the automatic read and {@link Controller.readMachinePlugins} take, so a
   * Settings page opened while the automatic read is still on the wire is handed *that* request's
   * promise and settles with it, rather than issuing a second command for the same answer. Only a
   * `pending` entry is shared: a roster that is already `known` is re-read on demand, because
   * Settings asking again is a refresh and must reach the daemon.
   */
  function ensureMachinePlugins(machineId: string): Promise<MachinePluginsSnapshot> {
    const held = pluginRoster.get(machineId);
    if (held?.phase === "pending") return held.read;
    const read = askPlugins(machineId, `machine.plugins.read ${machineId}`, (requestId) => ({
      type: "machine.plugins.read",
      machineId,
      requestId,
    }));
    const entry: PluginRosterState = { phase: "pending", read };
    pluginRoster.set(machineId, entry);
    /*
      Only the failure is recorded from here; the success is recorded by `settlePlugins`, at the
      instant a roster is actually applied. And it is recorded only while this read is still the
      machine's own: `forgetMachinePlugins` deletes the entry synchronously when the machine goes,
      and this handler runs a microtask later - without the identity check it would put a `failed`
      marker back for a machine that has just gone offline, which is exactly the state that would
      then refuse to ask again when it came back.

      This also handles the rejection, so an automatic read that nobody awaited cannot surface as an
      unhandled one. An explicit caller attaches its own handler to the same promise.
    */
    read.catch(() => {
      if (pluginRoster.get(machineId) === entry) {
        pluginRoster.set(machineId, { phase: "failed" });
        store.getState().setMachinePluginsError(machineId, "unavailable");
      }
    });
    return read;
  }

  /** Forget everything learned or attempted about one machine's roster, so its return re-asks. */
  function forgetMachinePlugins(machineId: string): void {
    pluginRoster.delete(machineId);
    // A daemon's revision counter belongs to its current process, not to the machine forever. A
    // machine that leaves the pool may return after its daemon restarted at revision zero; keeping
    // the old high-water mark would discard that fresh roster and every write until the new daemon
    // happened to count past the old process.
    pluginRevisions.delete(machineId);
    store.getState().clearMachinePlugins(machineId);
    clearMirroredMachinePlugins(machineId);
  }

  /** The same, for every machine: the connection that answered is gone. */
  function forgetAllMachinePlugins(): void {
    suppressPluginReconcile = true;
    try {
      pluginRoster.clear();
      // The next connection may terminate at a newly started daemon whose revision counter begins
      // at zero. Revisions are comparable only inside one connection generation.
      pluginRevisions.clear();
      store.getState().clearAllMachinePlugins();
      clearAllMirroredMachinePlugins();
      localMachineIdSettled = false;
    } finally {
      suppressPluginReconcile = false;
    }
  }

  /**
   * Whether a command addressed to `machineId` has anywhere to go *right now*.
   *
   * Outside fan-out the engine holds one connection and the send itself is the whole answer. Inside
   * it, the registry publishes a machine as online well before the pool has dialled
   * it, and a send to an undialled machine is refused - which would mark the machine `failed` and
   * leave it that way until its next online edge, having waited out a dial that was seconds away.
   * So inside fan-out the question is put to the pool: `machineReady` is true once the dial has
   * actually connected, and the roster subscription asks again on the store update that follows.
   *
   * This used to answer "local context, no fan-out" -- the plugin system's v1 fence. It came down
   * with the daemon and the transport learning to answer and route these commands per machine; a
   * remote session's Plugins menu, its Asset Studio and its Plugin Store all hang off this reading.
   */
  function machinePluginsReachable(machineId: string): boolean {
    // One connection: `engine.send` itself reports a command that could not leave, which is what a
    // disconnected socket produces, so nothing is decided here that the send would not decide better.
    if (fanoutTransport === undefined) return true;
    return fanoutTransport.machineReady(machineId);
  }

  /**
   * Ask every online machine for its plugin roster, once.
   *
   * Driven by a store subscription rather than by any one arrival path, because the paths a machine
   * row can enter application state by are several and only the store sees them all: `daemon.info`
   * upgrading the local row, `registry.machine.online` and the relay's `GET /machines` (both applied
   * by `AppShell`, not by this file), a context switch, a scenario seed. What they have in common is
   * the row, so the row is what this watches.
   *
   * **Settings is deliberately not the trigger.** The roster is what `pluginRegistry` answers
   * `unknown` from until it lands, and a workbench restoring a plugin tab at boot has to wait on
   * that answer - so a read that only happened when somebody opened Machine Settings left restored
   * tabs frameless until they did.
   *
   * Runs on every store update, which includes every transcript line, so the phase map above is the
   * whole of the cost in the steady state: one `Map` lookup per online machine, no allocation, and
   * no command.
   */
  /**
   * Whether what the active context holds is **the relay's own answer**, and so worth recording.
   *
   * Three conditions, and the third is the one that is easy to miss. Reachability being `online` is
   * not enough on its own: between the relay answering and its roster landing, the store still holds
   * whatever the *cache* put there, and saving that back would stamp a week-old roster with a fresh
   * `takenAt` — the bar would then report it as seconds old, which is a confident wrong answer and
   * exactly what the marking path already refuses to do. `snapshotTakenAt` is the marker: `setMachines`
   * clears it when a live roster lands, so its absence means everything held came from the relay.
   * Raised by an independent review.
   */
  function worthSaving(state: SessionState): boolean {
    const context = state.contexts.get(state.active.contextId);
    return context?.kind === "relay"
      && context.relayReachability === "online"
      && context.machines.size > 0
      && context.snapshotTakenAt === undefined;
  }

  /**
   * Record the active relay context to disk, debounced, so an outage has something to show.
   *
   * **Never while offline**, which is the load-bearing half. The store then holds the *cache's own*
   * contents - that is what seeding did - so writing it back would stamp a fresh `takenAt` on data
   * from the last time the relay answered, and the bar would report a week-old roster as seconds old.
   *
   * Leading-edge debounce with no re-arm: this runs from the same store subscription as the plugin
   * reconciler, which means once per transcript line, and re-arming on each would push the write out
   * indefinitely while an agent was talking - the case where there is most worth saving.
   */
  function scheduleSnapshotWrite(): void {
    if (disposed || snapshots === undefined || snapshotTimer !== undefined) return;
    if (!worthSaving(store.getState())) return;
    snapshotTimer = setTimeout(() => {
      snapshotTimer = undefined;
      const now = store.getState();
      const ctx = now.contexts.get(now.active.contextId);
      // Re-read rather than closed over: the window has moved on by a couple of seconds, and the
      // context may have switched or the relay gone away inside it.
      if (ctx === undefined || !worthSaving(now)) return;
      const sessions: Record<string, SessionSummary[]> = {};
      for (const session of ctx.sessions.values()) {
        (sessions[session.machineId] ??= []).push(session);
      }
      const projects: Record<string, ProjectInfo[]> = {};
      for (const project of ctx.projects.values()) {
        (projects[project.machineId] ??= []).push(project);
      }
      const serverId = ctx.contextId;
      void snapshots.save(serverId, {
        version: SNAPSHOT_VERSION,
        takenAt: Date.now(),
        machines: [...ctx.machines.values()],
        sessions,
        projects,
        org: ctx.org,
      });
      /*
        Bound the transcript family to the sessions the roster still names, **most recent first**.

        Sorted rather than taken in Map order, which is insertion order: the roster arrives in
        whatever order the relay listed it, so slicing that would keep an arbitrary fifty and could
        prune the conversation the reader had open a minute ago. `startedAt` is the sort key because
        it is the one timestamp every summary carries — `lastActivityAt` would be better and is not
        available for a session this window never attached to, which is most of them.

        Not awaited by the save and deliberately after it: an unpruned document costs disk, not
        correctness, so this must never be the thing that delays or fails a snapshot write.
      */
      const keep = [...ctx.sessions.values()]
        // `startedAtMs`, not `Date.parse`: a cached summary may carry a malformed date, and a `NaN`
        // makes the comparator inconsistent rather than merely wrong. See its own note.
        .sort((a, b) => startedAtMs(b) - startedAtMs(a))
        .slice(0, SNAPSHOT_MAX_SESSIONS)
        .map((session) => [session.machineId, session.sessionId] as const);
      void snapshots.prune(serverId, keep);
    }, SNAPSHOT_WRITE_DEBOUNCE_MS);
  }

  /**
   * Keep a copy of one conversation, so an outage can still show it - and so the next first open of
   * it, after a restart, has something to paint before the daemon answers (`readCachedTranscript`).
   *
   * Debounced per session and **not** re-armed, for `scheduleSnapshotWrite`'s reason: this is called
   * as events arrive, and re-arming on each would mean a busy agent's conversation was never written
   * at all. Skipped while the relay is unreachable, because the events held then may themselves have
   * come out of this cache. A local context never seeds from it, so it is written whenever connected.
   *
   * What is written is **what the pane shows**: the history pages joined to the replay ring, not the
   * ring alone. For a mirrored conversation the ring holds only the last few dozen events, and the
   * rest of the screen is history - so a ring-only copy painted as a first frame would be a sliver.
   */
  function scheduleTranscriptWrite(sessionId: string, sourceContextId?: ContextId): void {
    if (disposed || snapshots === undefined) return;
    const state = store.getState();
    // Bound to the context it was scheduled in, not whichever is active three seconds later: a
    // switch inside the window would otherwise write - or skip - some other context's session.
    const contextId = sourceContextId ?? state.active.contextId;
    const timerKey = `${contextId}\u0000${sessionId}`;
    if (transcriptTimers.has(timerKey)) return;
    if (!transcriptWorthSaving(state.contexts.get(contextId))) return;
    transcriptTimers.set(timerKey, setTimeout(() => {
      transcriptTimers.delete(timerKey);
      writeTranscript(sessionId, contextId);
    }, TRANSCRIPT_WRITE_DEBOUNCE_MS));
  }

  function writeTranscript(sessionId: string, contextId: ContextId): void {
    if (snapshots === undefined || disposed) return;
    const ctx = store.getState().contexts.get(contextId);
    if (ctx === undefined || !transcriptWorthSaving(ctx)) return;
    // Bounded before the join, so a session whose history was read deep costs the same as one
    // that was not: only the newest stretch can survive the store's own cap anyway.
    const pages = ctx.history.get(sessionId)?.events ?? [];
    const machineId = ctx.sessions.get(sessionId)?.machineId;
    const viewKey = `${contextId}\u0000${sessionId}\u0000${machineId}`;
    const retained = transcriptViews.get(viewKey);
    const replay = ctx.transcripts.get(sessionId) ?? [];
    const view = retained?.revision === transcriptRevision(replay) ? retained?.view : undefined;
    if (view === undefined) transcriptViews.delete(viewKey);
    const events = view?.events ?? joinHistory(
      pages.length > TRANSCRIPT_MAX_EVENTS ? pages.slice(-TRANSCRIPT_MAX_EVENTS) : pages, replay,
    );
    if (events.length === 0 || machineId === undefined) return;
    // The completion callback must not retain the whole context while a disk write is pending.
    const local = ctx.kind === "local";
    void snapshots.saveTranscript(contextId, machineId, sessionId, {
      takenAt: Date.now(),
      ...(view?.rounds === undefined ? {} : { rounds: view.rounds }),
      // Slice before serialising: deeply read history need not be copied into the saved preview.
      events: events.length > TRANSCRIPT_MAX_EVENTS ? events.slice(-TRANSCRIPT_MAX_EVENTS) : [...events],
    }).then(() => {
      // A local context has no roster to prune against. Bound its saved previews by write recency.
      if (!local || disposed) return;
      if (localWrittenSincePrune !== undefined) {
        localWrittenSincePrune.add(sessionId);
        if (localWrittenSincePrune.size < LOCAL_TRANSCRIPT_PRUNE_EVERY) return;
      }
      localWrittenSincePrune = new Set();
      void snapshots.pruneOldest(contextId, SNAPSHOT_MAX_SESSIONS);
    });
  }

  /** Whether a conversation held in this context is the daemon's own account, and so worth keeping. */
  function transcriptWorthSaving(context: RelayContext | undefined): boolean {
    if (context === undefined) return false;
    if (context.kind === "relay") return context.relayReachability === "online";
    return context.connection === "connected";
  }

  /**
   * The copy {@link scheduleTranscriptWrite} kept of this conversation, for a pane that has nothing
   * else to paint yet. `undefined` on a miss, and on any failure: this is a head start, never a source.
   */
  async function readCachedTranscript(
    sessionId: string,
    contextId?: ContextId,
  ): Promise<readonly SessionEventMsg[] | undefined> {
    const held = await loadCachedTranscript(sessionId, contextId);
    return held === undefined || held.events.length === 0 ? undefined : held.events;
  }

  async function readCachedTranscriptView(sessionId: string, contextId?: ContextId): Promise<CachedTranscript | undefined> {
    const held = await loadCachedTranscript(sessionId, contextId);
    // Old replay-only copies have a different layout. Rewarm them from the round index once.
    return held?.rounds === undefined ? undefined : held;
  }

  async function loadCachedTranscript(sessionId: string, contextId?: ContextId): Promise<CachedTranscript | undefined> {
    if (snapshots === undefined) return undefined;
    const state = store.getState();
    const context = state.contexts.get(contextId ?? state.active.contextId);
    const machineId = context?.sessions.get(sessionId)?.machineId;
    if (context === undefined || machineId === undefined) return undefined;
    const held = await snapshots.loadTranscript(context.contextId, machineId, sessionId).catch(() => undefined);
    return held;
  }

  /**
   * Put a cached conversation in the pane when there is no live connection to attach to.
   *
   * Only when the pane would otherwise be **empty**: a session this window has already been watching
   * holds the real thing, and overwriting it with an older copy would lose the end of the
   * conversation on a re-open. Checked here and again inside `seedTranscript`, because this check
   * happens before an await and a live attach can land inside it.
   */
  function seedCachedTranscript(sessionId: string): void {
    if (snapshots === undefined) return;
    const state = store.getState();
    if (!selectRelayOffline(state)) return;
    if ((state.transcripts.get(sessionId)?.length ?? 0) > 0) return;
    const context = state.contexts.get(state.active.contextId);
    const machineId = context?.sessions.get(sessionId)?.machineId;
    if (context === undefined || machineId === undefined) return;
    const serverId = context.contextId;
    const key = transcriptKey(serverId, sessionId);
    const lifetime = transcriptLifetimes.get(key);
    void snapshots.loadTranscript(serverId, machineId, sessionId).then((held) => {
      if (held === undefined || transcriptLifetimes.get(key) !== lifetime || transcriptClosed(sessionId, serverId)) return;
      store.getState().seedTranscript(serverId, sessionId, held.events);
    });
  }

  function reconcileMachinePlugins(): void {
    if (disposed || suppressPluginReconcile) return;
    hasDeferredPluginMachines = false;
    const state = store.getState();
    /*
      A machine that has gone offline - or left the roster outright - forgets what was learned about
      it and what failed. Its return is then a genuine edge that asks again: the roster it had may
      be stale (a plugin installed while it was away), and a read that failed against the connection
      it lost must not be held against the connection it comes back on.
    */
    for (const machineId of [...pluginRoster.keys()]) {
      if (state.machines.get(machineId)?.online !== true) forgetMachinePlugins(machineId);
    }
    if (state.connection !== "connected") return;
    let deferred = false;
    for (const machine of state.machines.values()) {
      if (!machine.online || pluginRoster.has(machine.machineId)) continue;
      /*
        The local row before `daemon.info.result` has landed is a placeholder that does not yet know
        its own id: `LOCAL_MACHINE` claims `"local"`, and a daemon bound to a relay renames itself
        after that binding. Asking now would spend a round trip filing the answer under an id that
        is about to be replaced - and would mirror it into `pluginRegistry` under a name no restored
        tab refers to. One result later the row states its id and this asks once, correctly. A
        daemon that really is `"local"` (never bound) says so in that same result.
      */
      if (!localMachineIdSettled && (machine.machineId === LOCAL_MACHINE.machineId
        || (state.active.contextId === "local" && localIdentityUrl === state.daemonUrl))) {
        deferred = true;
        continue;
      }
      if (!machinePluginsReachable(machine.machineId)) {
        deferred = true;
        continue;
      }
      void ensureMachinePlugins(machine.machineId);
    }
    hasDeferredPluginMachines = deferred;
  }

  /**
   * Whether `daemon.info.result` has told us the local daemon's own id. See the guard in
   * {@link reconcileMachinePlugins}; cleared with the connection that answered.
   */
  let localMachineIdSettled = false;

  /**
   * Whether the last {@link reconcileMachinePlugins} pass skipped at least one online machine
   * waiting on external readiness (`localMachineIdSettled` or `transport.machineReady`). While
   * true, the next store update re-checks readiness even when `state.machines` itself did not
   * change (e.g. a post-dial `session.list.result` with `sessions: []` updating `contexts`); once
   * every online machine has been queried, streaming updates skip the pass completely.
   */
  let hasDeferredPluginMachines = false;

  /**
   * The single driver of {@link reconcileMachinePlugins}.
   *
   * One subscription for the whole controller rather than one per machine or one per arrival path,
   * because the reconciler is written to be idempotent and cheap: it re-derives everything from the
   * store on each notification and the phase map absorbs the repeats. Registered here, beside the
   * state it reads, so the two cannot drift apart; released in {@link Controller.dispose}, which is
   * the only thing that may stop it - a disconnect must *keep* watching, since the row going offline
   * is what forgets a machine's roster.
   */
  const unsubscribePlugins = store.subscribe((state, prev) => {
    const relayOfflineChanged = selectRelayOffline(state) !== selectRelayOffline(prev);
    if (
      hasDeferredPluginMachines
      || state.machines !== prev.machines
      || state.connection !== prev.connection
      || state.active.contextId !== prev.active.contextId
      || state.daemonUrl !== prev.daemonUrl
      || relayOfflineChanged
    ) {
      reconcileMachinePlugins();
    }
    if (
      state.machines !== prev.machines
      || state.sessions !== prev.sessions
      || state.projects !== prev.projects
      || state.org !== prev.org
      || state.seededMachines !== prev.seededMachines
      || state.active.contextId !== prev.active.contextId
      || state.connection !== prev.connection
      || relayOfflineChanged
    ) {
      scheduleSnapshotWrite();
    }
  });
  /*
    And once for the state that is already there, which no subscription will ever announce. A
    controller built over a store that was seeded first - a scenario, a restored context, a second
    controller over a live store in a test - would otherwise ask nothing until something unrelated
    happened to notify. Safe to run this early: every map it touches is initialised above it, and a
    store that is not yet `connected` (the ordinary case at construction) returns from it having sent
    nothing.
  */
  reconcileMachinePlugins();

  /**
   * Give up on every request still waiting for a machine that has left the fan-out pool.
   *
   * Called from {@link forgetMachine}, which is where "this machine is gone" is decided, and it is
   * the general form of the leak `applyHistoryPage`'s roster guard closes from the other side. Five
   * maps park a promise here and none of them used to be cancellable: each relied solely on its own
   * {@link fsTimeoutMs} deadline, so a departed machine cost the caller ten seconds of spinner and
   * then a *timeout* - which is the one thing the failure was not.
   *
   * `session.history` is the case that made this urgent rather than tidy. Its resolve path writes
   * into `SessionState.history`, and `removeMachineSessions` had just deleted that session's slice;
   * a reply already on the wire wrote it back, and a machine returning under the same `sessionId`
   * (the ordinary case - the id is the transcript's) adopted it.
   *
   * ## Why not a generation counter compared at resolve
   *
   * That was the shape this was specified as, and it is weaker in two ways. Compared *at resolve* it
   * cannot reject early, so the caller still waits out the deadline for an answer already known to
   * be dead. And the only generation that avoids recording a `machineId` is a **global** one, which
   * cancels requests to machines that never left; `machineId` is in lexical scope at all five `set`
   * sites, so recording it costs one property and removes the false positive outright. With the
   * sweep in place a resolve-time check would also be unreachable: a `requestId` is unique per
   * controller ({@link reqTag}), so a reply for a swept entry finds no entry and is dropped one map
   * lookup earlier than a generation could have dropped it.
   *
   * `pendingFirstMessages` holds no promise - it holds the words a failed spawn should put back in
   * the composer - so its entries are forgotten rather than rejected, exactly as the connection-drop
   * path already forgets all of them.
   */
  function failPendingForMachine(machineId: string): void {
    const reason = `${machineId} left the machine pool before it answered`;
    const maps: Map<string, Omit<Pending<never>, "resolve">>[] =
      [
        pendingAdd,
        pendingModels,
        pendingName,
        pendingVet,
        pendingProjectInspect,
        pendingEnvironment,
        pendingNode,
        pendingComputerUse,
        pendingCodexDaemon,
        pendingCliPlan,
        pendingCliUpdate,
        pendingPromptSettings,
        pendingEnhance,
        pendingProviders,
        pendingProviderAccounts,
        pendingPlugins,
        pendingPluginConfig,
        pendingCommandLists,
        pendingContext,
        pendingDiscovery,
        pendingHistory,
        pendingRounds,
        pendingTaskOutput,
        pendingBranchExport,
        pendingRewinds,
        pendingVcsSummary,
        pendingVcsDiff,
        pendingVcsRemote,
        pendingVcsStatus,
        pendingWorktree,
        pendingRemove,
      ];
    for (const [requestId, entry] of [...pendingBranches]) {
      if (entry.machineId !== machineId) continue;
      retireBranch(requestId);
      entry.reject(new BranchPendingError(reason));
    }
    for (const map of maps) {
      // Snapshotted rather than iterated live. Deleting the *current* entry mid-iteration is
      // defined behaviour for a `Map`, so this is not fixing a bug - it removes the need for the
      // reader to know that rule, at the cost of one array of at most a handful of entries.
      for (const [requestId, entry] of [...map]) {
        if (entry.machineId !== machineId) continue;
        map.delete(requestId);
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
    }
    for (const [key, held] of [...prefetchedRounds]) {
      if (held.machineId === machineId) prefetchedRounds.delete(key);
    }
    for (const [requestId, held] of [...pendingFirstMessages]) {
      if (held.machineId === machineId) pendingFirstMessages.delete(requestId);
    }
    for (const [requestId, held] of [...pendingFirstIntents]) {
      if (held.machineId === machineId) pendingFirstIntents.delete(requestId);
    }
  }

  /**
   * Give up on every **read** still on the wire, because the wire is gone.
   *
   * A restart (a rebuild, an update, the Start button) closes the socket with requests in flight and
   * the daemon never saw them. Nothing settled them, so each sat for its whole deadline — ten
   * seconds for a page of round history or session history — and the pane that asked showed nothing
   * until it expired. Opening a conversation was therefore ten seconds slow exactly once after any
   * restart, which is the case a person meets every time they update.
   *
   * Only the reads. A write may already have landed before the socket went, and rejecting it would
   * tell the caller it did not when the file on disk says otherwise; those keep their deadline and
   * their ambiguity, which the reconnect path already handles.
   *
   * **Rejected rather than re-issued here.** The engine is about to redial, and what should be asked
   * again is a question for the caller that knows whether anybody is still looking at the answer —
   * a round index that was being drawn, a history page somebody scrolled to. The rejection says
   * plainly that the connection went, so a caller can tell it from a refusal and ask again.
   */
  function failPendingForConnection(reason: string): void {
    clearAllPrefetchedRounds();
    const reads: Map<string, Omit<Pending<never>, "resolve">>[] = [
      pendingContext,
      pendingHistory,
      pendingRounds,
      pendingTaskOutput,
      pendingBranchExport,
      pendingRewinds,
      pendingVcsSummary,
      pendingVcsDiff,
      pendingVcsRemote,
      pendingVcsStatus,
    ];
    for (const map of reads) {
      // Snapshotted for the reason `failPendingForMachine` gives.
      for (const [requestId, entry] of [...map]) {
        map.delete(requestId);
        clearTimeout(entry.timer);
        entry.reject(new Error(reason));
      }
    }
  }

  /**
   * `session.event` frames are buffered and applied as one batch on the following microtask.
   *
   * A `session.attach` replays the daemon's ring one frame at a time - up to 1000 of them - and
   * every frame used to be its own store publish: a `contexts` Map, a `transcripts` Map, a fresh
   * events array and a projected state object allocated, then every mounted selector run
   * synchronously, then the transcript's whole-array conversion re-done. That conversion is O(held)
   * by construction (tool pairing and id uniqueness need every event), so asking for it N times made
   * opening a long session quadratic: 3,824ms at 4,000 events, measured 2026-08-28. One conversion
   * over the largest session in the local corpus, 11,335 events, is 5.1ms.
   *
   * A microtask rather than a timer: it drains before paint, so nothing renders a half-applied
   * burst, and a synchronous run of frames off one socket read coalesces into a single publish.
   */
  /*
   * **`session.lifecycle` is deliberately NOT buffered here, and was for one release.**
   *
   * #500 added it, on the reasoning that titles arrive one frame per conversation and each one
   * rebuilds the chat list. The reasoning was right about the cost and wrong about the cure, which
   * two measurements settled:
   *
   * * `src/store/wire-arrival.e2e.test.ts` drives a real daemon and finds these frames arrive
   *   **strictly one per microtask checkpoint** — mean 1.0, busiest 1, over 40 frames. A microtask
   *   buffer has nothing to collapse them with.
   * * Deleting the deferral moved the fixture's burst-of-eight case not at all: 0.37x of the
   *   one-per-task cost either way. React 18 already batches the renders within a task, so the only
   *   thing the buffer saved was redundant zustand publishes — real, but below the noise floor
   *   against the renders.
   *
   * So it bought nothing measurable and cost a deferred-write invariant: an uncorrelated lifecycle
   * no longer applied on the tick it arrived, which one PTY test had to be taught to await. What
   * actually absorbed the storm is `SessionRow` being `memo`ised. Reverted rather than left in, on
   * the principle that an inert mechanism in a file this ordering-sensitive is a liability.
   */
  let pendingSessionEvents: SessionEventMsg[] = [];
  let pendingSessionContext: ContextId | undefined;
  let sessionEventFlushQueued = false;
  let sessionEventFlushTimer: ReturnType<typeof setTimeout> | undefined;

  function flushSessionEvents(): void {
    if (sessionEventFlushTimer !== undefined) {
      clearTimeout(sessionEventFlushTimer);
      sessionEventFlushTimer = undefined;
    }
    sessionEventFlushQueued = false;
    if (pendingSessionEvents.length === 0) return;
    const batch = pendingSessionEvents;
    const contextId = pendingSessionContext;
    pendingSessionEvents = [];
    pendingSessionContext = undefined;
    store.getState().applySessionEvents(batch, contextId);
    /*
      And keep a copy of every conversation this batch touched.

      Here rather than per frame, because this is the one funnel every buffered event passes through
      and it already knows which sessions changed. `scheduleTranscriptWrite` is itself debounced and
      declines while offline, so a replay burst costs one `Set` per flush and no disk at all.
    */
    if (snapshots !== undefined) {
      const touched = new Set<string>();
      for (const event of batch) {
        if (event.type === "session.event") touched.add(event.sessionId);
      }
      for (const sessionId of touched) scheduleTranscriptWrite(sessionId);
    }
  }

  /**
   * Buffer one frame, bound to the scope it arrived in.
   *
   * The context is captured **here** rather than read at flush time, which the synchronous write it
   * replaces got for free: a microtask is a window, and `switchContext` inside one would have landed
   * a machine's events in whatever scope the window had moved to. A run that spans a switch is
   * flushed at the boundary instead of being merged across it.
   */
  function bufferSessionEvent(event: SessionEventMsg): void {
    if (transcriptClosed(event.sessionId)) return;
    const contextId = store.getState().active.contextId;
    if (pendingSessionEvents.length > 0 && pendingSessionContext !== contextId) flushSessionEvents();
    pendingSessionContext = contextId;
    pendingSessionEvents.push(event);
    if (sessionEventFlushQueued) return;
    sessionEventFlushQueued = true;
    sessionEventFlushTimer = setTimeout(flushSessionEvents, SESSION_EVENT_FLUSH_MS);
  }

  /**
   * Bounds how long a take-over stop reads as in flight when no answer comes back at all - a dropped
   * connection, or a daemon that predates `requestId` on take-over refusals. The daemon's own budget
   * is a five-second graceful wait plus, with `kill`, a five-second wait for the forced stop, then
   * the awakening; a minute covers that with room, and expiring is what keeps a lost answer from
   * leaving the control disabled for good.
   */
  const TAKEOVER_STOP_TIMEOUT_MS = 60_000;
  const takeoverStopTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function setTakeoverStop(sessionId: string, stop: TakeoverStop | undefined): void {
    const timer = takeoverStopTimers.get(sessionId);
    if (timer !== undefined && stop?.pending === undefined) {
      clearTimeout(timer);
      takeoverStopTimers.delete(sessionId);
    }
    store.getState().setTakeoverStop(sessionId, stop);
  }

  /**
   * Settle the take-over stops this frame answers.
   *
   * A refusal is matched by the `requestId` the daemon echoes off the refused command, so only the
   * take-over this client sent is settled by it. Success has no reply of its own - it is the
   * conversation leaving `occupied` (awakened here, or the process exiting by itself) - so any
   * session no longer occupied forgets its stop, which also keeps a later occupation from
   * inheriting a stale "Force stop".
   */
  function settleTakeoverStops(event: DaemonEventMsg): void {
    const stops = store.getState().takeoverStops;
    if (stops.size === 0) return;
    if (event.type === "session.event" && event.event.kind === "error" && event.requestId !== undefined) {
      const stop = stops.get(event.sessionId);
      if (stop?.pending !== undefined && stop.pending.clientMsgId === event.requestId) {
        const data = SessionErrorData.safeParse(event.event.data);
        const message = data.success ? data.data.message : "";
        // A forced stop that was refused is not offered again: the daemon only says `stopFailed`
        // for a refusal `kill` can change, and it just did not.
        const forceable = data.success && data.data.takeover === "stopFailed" && !stop.pending.kill ? message : undefined;
        setTakeoverStop(event.sessionId, {
          forceable,
          pid: forceable === undefined ? undefined : store.getState().sessions.get(event.sessionId)?.occupant?.pid,
        });
      }
    }
    const sessions = store.getState().sessions;
    for (const [sessionId, stop] of [...store.getState().takeoverStops]) {
      const session = sessions.get(sessionId);
      if (session?.state !== "occupied") setTakeoverStop(sessionId, undefined);
      // Still occupied, but by a different process: the failure was about the one that left.
      else if (stop.forceable !== undefined && session.occupant?.pid !== stop.pid) {
        setTakeoverStop(sessionId, { pending: stop.pending });
      }
    }
  }

  const unsubscribeEvents = engine.onEvent((incoming) => {
    if (disposed) return;
    const event = singleMachineDial === undefined ? incoming : attributeMachineRecords(singleMachineDial, incoming);
    /*
     * Deferred only when the rest of this handler has nothing to say about the frame. Everything
     * below inspects a `session.event` in exactly two cases - an `error`, which may be a refusal to
     * re-route to a terminal or a banner, and a correlated one, which may settle a pending spawn -
     * and both read state the batch would not have written yet. A replay burst is neither: its
     * frames are `assistant_text`/`tool_call`/`tool_result` with no `requestId`, which is precisely
     * the run worth coalescing.
     */
    const deferred = event.type === "session.event" && event.event.kind !== "error" && event.requestId === undefined;
    if (deferred) {
      bufferSessionEvent(event);
    } else {
      /*
       * Everything applied synchronously lands after the buffered run, never before it: a
       * `session.lifecycle` that overtook the events preceding it on the wire would end a session
       * before its last lines arrived, and `resumeSeq` would then re-attach from the wrong seq.
       */
      flushSessionEvents();
    }
    const maybeOrgEvent = event as typeof event | OrgEvent;
    // Only the *store write* is deferred. Everything below this line still runs for every frame in
    // arrival order, because a `session.event` is not only a transcript line: `binding_changed`
    // re-attaches a terminal and re-reads its size, an `error` may be a refusal to route to a
    // terminal or a banner, and a correlated one settles a pending spawn. Returning early here
    // skipped all of that - it cost four PTY rebind tests, which is what caught it.
    if (!deferred && !(event.type === "session.event" && transcriptClosed(event.sessionId))) {
      const state = store.getState();
      // The successful dial, not just the selected workspace, identifies a complete local roster.
      if (event.type === "session.list.result" && connectionExpected && lastConnect === connectLocal
        && state.active.contextId === LOCAL_CONTEXT_ID) {
        const reported = new Set(event.sessions.map((session) => session.sessionId));
        for (const sessionId of state.sessions.keys()) {
          if (!reported.has(sessionId)) writeTranscript(sessionId, LOCAL_CONTEXT_ID);
        }
        state.applyEvent(event, LOCAL_CONTEXT_ID, true);
      } else {
        state.applyEvent(event);
      }
    }
    settleTakeoverStops(event);
    store.getState().setTransportMode(engine.transportInfo());
    // Keep late creation answers after the branch promise times out. A retry must never spawn
    // another agent merely because the first answer arrived after its client-side deadline.
    if (
      event.type === "session.list.result"
      || event.type === "session.lifecycle"
      || (event.type === "session.event" && event.event.kind === "error")
      || event.type === "session.inputAccepted"
    ) {
      const forkDrafts = store.getState().forkDrafts;
      for (const id in forkDrafts) {
        if (!Object.prototype.hasOwnProperty.call(forkDrafts, id)) continue;
        const draft = forkDrafts[id]!;
        if (draft.contextId !== store.getState().active.contextId) continue;
        const recovered = event.type === "session.list.result" && draft.sessionId === undefined && draft.requestId !== undefined
          ? event.sessions.find((session) => session.machineId === draft.source.machineId && session.branchedFrom?.requestId === draft.requestId)
          : undefined;
        if (recovered !== undefined) {
          store.getState().setForkDraft(id, { ...draft, sessionId: recovered.sessionId, submittedText: undefined,
            ...(draft.rewind ? { uncertain: undefined } : {}), error: undefined });
          sessionsApi.attach(recovered.sessionId, 0);
        } else if (event.type === "session.lifecycle" && event.change === "created"
          && event.requestId !== undefined && event.requestId === draft.requestId
          && (draft.rewind === undefined || draft.sessionId === undefined)) {
          const waiting = pendingBranches.has(event.requestId);
          store.getState().setForkDraft(id, { ...draft, sessionId: event.sessionId,
            submittedText: waiting ? draft.submittedText : undefined,
            ...(draft.rewind ? { uncertain: undefined } : {}), error: undefined });
          // Listen before the daemon follows through with the first input, even if the pane closed.
          sessionsApi.attach(event.sessionId, 0);
        } else if (event.type === "session.event" && event.event.kind === "error"
          && event.requestId !== undefined && event.requestId === draft.requestId && draft.sessionId === undefined) {
          store.getState().setForkDraft(id, { ...draft, requestId: undefined,
            submittedText: undefined,
            error: String((event.event.data as { message?: unknown })?.message ?? "") });
        } else if (event.type === "session.inputAccepted" && event.sessionId === draft.sessionId
          && (draft.submittedText !== undefined || draft.rewind !== undefined) && event.clientMsgId === draft.clientMsgId) {
          if (event.recoverySaved === false) {
            store.getState().setForkDraft(id, { ...draft, submittedText: undefined, uncertain: true });
          } else if (draft.rewind && !draft.rewind.recovery) {
            store.getState().setForkDraft(id, { ...draft, submittedText: undefined, uncertain: undefined, clientMsgId: undefined,
              rewind: { ...draft.rewind, acceptedInput: true } });
          } else {
            const next = draft.rewind?.recovery?.followUps[draft.rewind.inputIndex];
            if (draft.rewind !== undefined) {
              store.getState().setForkDraft(id, { ...draft, text: next?.text ?? "", submittedText: undefined, clientMsgId: undefined, uncertain: undefined,
                rewind: { ...draft.rewind, inputIndex: draft.rewind.inputIndex + 1 } });
            } else {
              store.getState().setForkDraft(id, undefined);
              void closeDraftPane(id);
              openSession(event.sessionId);
            }
          }
        } else if (event.type === "session.event" && event.sessionId === draft.sessionId
          && event.event.kind === "error" && draft.submittedText !== undefined
          && event.requestId !== undefined && event.requestId === draft.clientMsgId) {
          store.getState().setForkDraft(id, { ...draft, submittedText: undefined,
            error: String((event.event.data as { message?: unknown })?.message ?? "") });
        }
      }
    }
    if (maybeOrgEvent.type === "org") {
      store.getState().applyOrgEvent(maybeOrgEvent);
      void refreshOrgTree();
    }
    /*
      The answer, on the two transports that carry no attribution of their own.

      The fan-out pool has `onMachineEvent` and is handled where it is built; these are the paths
      with exactly one machine on the far side, where the connection *is* the attribution:

      - the **local** context, whose roster is the one synthesized row (`selectLocalMachineId`, which
        answers only when there is exactly one - so an unadopted or absent row marks nothing rather
        than guessing);
      - a **single-machine relay** dial, which knows the id it asked because it chose it.

      Without this arm a row on either path would wait for an answer that had already arrived, and a
      machine with no sessions would spin for the life of the window.
    */
    if (event.type === "session.list.result") {
      const state = store.getState();
      const single = singleMachineDial
        ?? (state.contexts.get(state.active.contextId)?.kind === "local"
          ? selectLocalMachineId(state)
          : undefined);
      if (single !== undefined) state.settleSessionList(single);
    }
    if (event.type === "project.lifecycle" && event.change === "added" && event.requestId) {
      settleAdd(event.requestId, event.project);
    }
    if (event.type === "project.lifecycle" && event.change === "removed") {
      settleRemove(event.project.projectId);
    }
    /**
     * A worktree write this client asked for, answered.
     *
     * `created` and `removed` both arrive here — the event is the same one the daemon broadcasts, and
     * the `requestId` is what tells *our* request apart from a colleague's over the relay (#1138).
     * `merged` carries none, because nothing awaits a merge.
     */
    if (event.type === "worktree.lifecycle" && event.requestId) {
      settleWorktree(event.requestId, event.worktree);
    }
    if (event.type === "machine.models.result") {
      settleModels(event.requestId, {
        models: event.models,
        modelVersions: event.modelVersions,
        modelDefaults: event.modelDefaults,
      });
    }
    if (event.type === "session.history.result") {
      settleHistory(event);
    }
    if (event.type === "session.rounds.result") {
      if (pendingRounds.get(event.requestId)?.machineId === event.machineId) {
        const provisionalOpening = event.rounds.some((round) => round.id.startsWith("opening:"));
        const pagingContinues = event.roundId === undefined && event.error === undefined
          && (event.hasMore || provisionalOpening);
        if (pagingContinues) {
          roundIndexPagingUntil.set(event.machineId, performance.now() + 250);
        } else if (event.roundId === undefined) {
          roundIndexPagingUntil.delete(event.machineId);
        }
        settleVcs(pendingRounds, event);
        if (pendingRounds.size === 0 && historyQueue.length > 0) scheduleHistory();
      }
    }
    if (event.type === "session.rewind.result") {
      const entry = pendingRewinds.get(event.requestId);
      if (entry && entry.machineId === event.machineId && entry.sessionId === event.sessionId
        && entry.action === event.action && entry.contextId === store.getState().active.contextId) {
        pendingRewinds.delete(event.requestId);
        clearTimeout(entry.timer);
        entry.resolve(event);
      }
    }
    if (event.type === "session.branchExport.result") {
      settleBranchExport(event);
    }
    if (event.type === "session.taskOutput.result") {
      settleTaskOutput(event);
    }
    if (event.type === "vcs.summary.result") {
      settleVcs(pendingVcsSummary, event);
    }
    if (event.type === "vcs.diff.result") {
      settleVcs(pendingVcsDiff, event);
    }
    if (event.type === "vcs.remote.result") {
      settleVcs(pendingVcsRemote, event);
    }
    if (event.type === "vcs.status.result") {
      settleVcs(pendingVcsStatus, event);
    }
    if (event.type === "project.inspect.result") {
      const entry = pendingProjectInspect.get(event.requestId);
      if (entry?.machineId === event.machineId) {
        pendingProjectInspect.delete(event.requestId); clearTimeout(entry.timer); entry.resolve(event);
      }
    }
    if (event.type === "project.vetFolders.result") {
      settleVet(event.requestId, event.folders);
    }
    if (event.type === "machine.environment.result") {
      settleEnvironment(event.requestId, event.issues);
    }
    if (event.type === "machine.environment.fix.result") {
      settleEnvironment(event.requestId, event);
    }
    if (event.type === "machine.name.result") {
      settleName(event.requestId, {
        name: event.name,
        hostname: event.hostname,
        version: event.version,
      });
    }
    if (event.type === "machine.promptEnhancement.result") {
      settlePromptSettings(event.machineId, event.requestId, {
        settings: event.settings,
        version: event.version,
        ready: event.ready,
        ...(event.planReview === undefined ? {} : { planReview: event.planReview }),
        ...(event.ideaChat === undefined ? {} : { ideaChat: event.ideaChat }),
        ...(event.blocked === undefined ? {} : { blocked: event.blocked }),
      });
    }
    if (event.type === "prompt.enhance.result") {
      settleEnhance(event);
    }
    if (event.type === "machine.providerCli.output") {
      // Only for an update this controller is still waiting on, from the machine it asked.
      if (pendingCliUpdate.get(event.requestId)?.machineId === event.machineId) cliOutputSinks.get(event.requestId)?.(event.text);
    }
    if (event.type === "machine.providerCli.planned" || event.type === "machine.providerCli.updated") {
      const pending: Map<string, Pending<never>> = event.type === "machine.providerCli.planned" ? pendingCliPlan : pendingCliUpdate;
      const entry = pending.get(event.requestId);
      if (entry?.machineId === event.machineId) {
        pending.delete(event.requestId);
        clearTimeout(entry.timer);
        entry.resolve(event as never);
      }
    }
    if (event.type === "machine.codexDaemon.result") {
      const entry = pendingCodexDaemon.get(event.requestId);
      if (entry?.machineId === event.machineId) {
        pendingCodexDaemon.delete(event.requestId);
        clearTimeout(entry.timer);
        entry.resolve();
      }
    }
    if (event.type === "machine.node.result") {
      settleNode(event.machineId, event.requestId, {
        resolution: event.resolution,
        version: event.version,
        installing: event.installing,
      });
    }
    if (event.type === "machine.computerUse.result") {
      settleComputerUse(event.machineId, event.requestId, {
        resolution: event.resolution,
        enabled: event.enabled,
        installing: event.installing,
        active: event.active,
      });
    }
    if (event.type === "machine.providerAccounts.result") {
      const entry = pendingProviderAccounts.get(event.requestId);
      if (entry?.machineId === event.machineId) {
        pendingProviderAccounts.delete(event.requestId);
        clearTimeout(entry.timer);
        entry.resolve(event);
      }
    }
    if (event.type === "machine.providers.result") {
      settleProviders(event.requestId, {
        providers: event.providers,
        models: event.models,
        harvest: event.harvest,
        modelVersions: event.modelVersions,
        providerVersions: event.providerVersions,
        modelDefaults: event.modelDefaults,
      });
    }
    if (event.type === "machine.providers.discovered") {
      settleDiscovery(event.requestId, {
        vendor: event.vendor,
        profileId: event.profileId,
        endpoint: event.endpoint,
        modelIds: event.modelIds,
        reported: event.reported,
      });
    }
    if (event.type === "machine.plugins.result") {
      /*
        **A provider plugin changes what the machine can run**, which the client reads from
        `daemon.info` (`capabilities`, `unavailable`) rather than from the roster. So a roster that
        turns Claude on or off re-asks it, and every picker follows now rather than at the next
        reconnect -- whichever window, CLI or collaborator made the change, since each roster write is
        broadcast to every window. A window's *first* roster re-asks when it has a provider off: the
        connect's own `daemon.info` may have been answered before somebody turned it off, and there is
        no earlier roster to compare with. Only for the local daemon: a relay machine's capabilities
        arrive with its `uplink.hello`, and until it next connects a spawn there is refused with the
        daemon's sentence.
      */
      const before = event.machineId === undefined ? undefined : store.getState().machines.get(event.machineId)?.plugins;
      if (store.getState().contexts.get(store.getState().active.contextId)?.kind === "local"
        && (before === undefined ? providerSwitchedOff(event.plugins) : providerSwitchesChanged(before, event.plugins))) {
        engine.send({ type: "daemon.info" });
      }
      settlePlugins(event.requestId, event.machineId, event.revision, {
        plugins: event.plugins,
        supportsProjectContext: event.supportsProjectContext,
        supportedLevels: event.supportedLevels,
        broken: event.broken ?? [],
        unreadable: event.unreadable ?? [],
        installing: event.installing ?? [],
        installed: event.installed,
      });
    }
    if (event.type === "machine.plugins.config.result") {
      settlePluginConfig(event);
    }
    if (event.type === "session.peer.result") {
      const pending = pendingPeerSend.get(event.requestId);
      if (pending) {
        const state = store.getState();
        const eventMachineId = state.sessions.get(event.sessionId)?.machineId ?? "";
        const machineOk = !pending.machineId || !eventMachineId || pending.machineId === eventMachineId;
        const matched =
          pending.contextId === state.active.contextId
          && pending.sessionId === event.sessionId
          && pending.targetSessionId === event.targetSessionId
          && pending.mode === event.mode
          && machineOk;
        if (!matched) {
          pendingPeerSend.delete(event.requestId);
          clearTimeout(pending.timer);
          pending.reject(new Error("session.peer.result response mismatch"));
        } else {
          pendingPeerSend.delete(event.requestId);
          clearTimeout(pending.timer);
          if (!event.ok) pending.reject(new Error(event.error ?? "session.peer.send refused"));
          else pending.resolve(event);
        }
      }
    }
    // A draft's `/` menu asked; the answer finds its promise or is nobody's and is dropped.
    if (event.type === "session.context.result") {
      const pending = pendingContext.get(event.requestId);
      if (pending) {
        pendingContext.delete(event.requestId);
        clearTimeout(pending.timer);
        if (pending.sessionId !== event.sessionId) pending.reject(new Error(translate("session.contextControls.invalidResponse")));
        else if (!event.ok) pending.reject(new Error(event.error ?? translate("session.contextControls.refused")));
        else pending.resolve(event);
      }
    }
    if (event.type === "commands.list.result") {
      settleCommandList(event);
    }
    if (event.type === "project.list.result") {
      for (const p of event.projects) requestWorktrees(p);
    }
    if (event.type === "project.lifecycle" && event.change === "added") {
      requestWorktrees(event.project);
    }
    // A relay workspace registers folders through the org tree; its checkout refresh above owns
    // the session re-list, even when the same operation also registered the folder on the daemon.
    if (event.type === "project.lifecycle" && store.getState().active.contextId === LOCAL_CONTEXT_ID
        && (event.change === "added" || event.change === "removed")) {
      refreshFolderSessions(event.project.machineId);
    }
    /**
     * A refusal, surfaced where a dismissable notice can render it - by two routes, in this order.
     *
     * §7.2 R3 enforces every write in `cadred`, and it refuses **by name** - "Alice holds the turn",
     * "observer role is read-only". Those arrive as ordinary `session.event` errors, which is fine
     * for a chat view (the transcript renders them) and useless for a terminal, which shows no
     * transcript at all. So a keystroke that reached nothing would be perfectly silent.
     *
     * Read here rather than out of the store, because the store cannot keep them: `replyError` stamps
     * every refusal `seq: 0`, and `insertBySeq` de-duplicates on (seq, kind) - so the *second* time
     * somebody types into a session they do not hold, the transcript already holds a seq-0 error and
     * drops the new one. Only the wire sees each refusal.
     *
     * **Correlated first, and that is the precise route.** A refusal carrying the `requestId` the
     * daemon echoed off a `session.input` this controller sent names the message it refused, so the
     * text goes back with the notice.
     *
     * **The terminal gate second**, unchanged: this client has a terminal open on that session, so
     * the notice has somewhere to render, and its wording is deliberately about **the daemon** rather
     * than about a keystroke. The gate proves a terminal is open, not that a `pty.input` caused this
     * - a refused `session.rebind`, a refused takeover and a refused approval all reach the same
     * connection, and calling one of those "the terminal refused that" would be a confident
     * mis-attribution. A session with no terminal here and no correlation keeps today's behaviour
     * exactly: the error goes to the transcript and nowhere else.
     */
    if (event.type === "session.event" && event.event.kind === "error") {
      const data = event.event.data as { message?: unknown; operation?: unknown } | null | undefined;
      const message = String(data?.message ?? "").trim();
      /**
       * **A refused message, handed back.**
       *
       * When the refusal names a send this controller is still waiting on, the reader gets their own
       * words with it. That is the difference between a notice they can act on and one that tells
       * them to retype from memory: the composer was cleared on submit, so at this instant the draft
       * exists nowhere else in the app.
       *
       * Attributed by `requestId`, never by proximity in time - an id the daemon echoed off the very
       * command it refused cannot be confused with an error that merely arrived nearby.
       */
      /*
        A `machine.models` refusal, claimed first and by id alone.

        It lands on the same `vcs` sentinel a refused `project.add` does, so it has to be taken out of
        the way *before* the branch below reads that id as "a version-control action failed" - which
        would both mis-name the failure and, through `failAdds`, abandon every folder registration in
        flight. See `failModels`.
      */
      const reason = message === "" ? "the daemon refused the change and gave no reason" : message;
      // The Providers pair rides the same sentinel and needs the same claim, for the same reason:
      // an unclaimed refusal would be filed as a version-control failure and take every pending
      // folder registration down with it.
      const modelsRefused =
        event.requestId !== undefined
        && (failModels(event.requestId, reason)
          || failProviders(event.requestId, reason)
          || failProviderAccounts(event.requestId, reason, (event.event.data as { denied?: unknown }).denied)
          // The machine-name pair rides the same sentinel and needs the same claim: unclaimed, its
          // refusal would be filed as a version-control failure and take every pending folder
          // registration down with it.
          || failName(event.requestId, reason)
          // The import page's folder check (#1382), refused through `models::refusal` on the
          // same sentinel when a relay caller is not the owner.
          || (() => {
            const entry = pendingProjectInspect.get(event.requestId);
            if (!entry) return false;
            pendingProjectInspect.delete(event.requestId); clearTimeout(entry.timer); entry.reject(new Error(reason)); return true;
          })()
          || failVet(event.requestId, reason)
          // The environment check and its fixes (#1380), refused through `models::refusal` too.
          || failEnvironment(event.requestId, reason)
          || failCodexDaemon(event.requestId, reason)
          // The CLI update pair refuses through `models::refusal` too (`crates/cadred/src/provider_cli.rs`).
          || failCli(event.requestId, reason)
          // The Node runtime triple rides the same sentinel too (`crates/cadred/src/node_runtime.rs`
          // and a failed install both answer through `models::refusal`).
          || failNode(event.requestId, reason)
          // Computer use answers a refusal or a failed install the same way
          // (`crates/cadred/src/computer_use.rs`).
          || failComputerUse(event.requestId, reason)
          // Prompt enhancement's settings pair answers a refused write through `models::refusal`
          // too (`crates/cadred/src/prompt_enhance.rs`), on the same sentinel.
          || failPromptSettings(event.requestId, reason)
          // And the discovery command, which rides the same sentinel and needs the same claim:
          // every way an endpoint can decline arrives here, and unclaimed it would be filed as a
          // version-control failure and take every pending folder registration down with it.
          || failDiscovery(event.requestId, reason)
          // The plugin roster's own pair, riding the same sentinel for the same reason
          // (`crates/cadred/src/plugins.rs::answer`, e.g. an unknown plugin id or a non-owner
          // write): unclaimed, it would be filed as a version-control failure too.
          || failPlugins(event.requestId, reason)
          || failPluginConfig(event.requestId, reason));
      const correlated = event.requestId === undefined ? undefined : sentText.get(event.requestId);
      // The session has to agree as well as the id. `emitError` **broadcasts** two of the refusals it
      // stamps (an unknown session, a read-only mirror), so a second tab signed in as the same user
      // can put its own `clientMsgId` on this connection's wire - and if the two ever minted the same
      // id, an error about *their* session would hand back *this* session's delivered message. The
      // id carries a per-controller token to make that collision vanishingly unlikely; this makes it
      // harmless when it happens anyway.
      const refused = !modelsRefused && correlated?.sessionId === event.sessionId ? correlated : undefined;
      if (refused !== undefined) {
        sentText.delete(event.requestId as string);
        unconfirmed.delete(event.requestId as string);
        /*
          **The same guard the other two paths apply (#1110 review).**

          `undelivered` answers with a textless notice for a plugin's turn, and writing it
          unconditionally would destroy a draft the reader is still holding — the sequence is a
          retained draft, then a plugin's send, then that send's refusal. `send` has always refused
          this overwrite; this path acquired the same hazard when it learned to produce a textless
          notice.
        */
        if (message !== "" && mayDisplace(refused.sessionId, refused.pluginOrigin === undefined)) {
          /*
            **A message the daemon refused is handled like the other two failure paths** (#1110).

            The reader's own turn is handed back as a draft to send again; a plugin's is reported and
            dropped. That decision lives in `undelivered` for this path and for the transport one —
            the stranded-queue path composes its own notice, because it can have both at once, and
            shares the wording instead.
          */
          store.getState().setSendFailure(
            refused.sessionId,
            { ...undelivered(refused.sessionId, refused.text, refused.pluginOrigin, refusalReason(message)), clientMsgId: event.requestId },
          );
        }
      } else if (!modelsRefused && event.sessionId === VCS_SESSION_ID) {
        const operation = data?.operation;
        if (operation === "project.list" || operation === "worktree.list") {
          reportProblem(
            operation === "project.list" ? "Could not list projects" : "Could not list worktrees",
            message === "" ? "the daemon gave no reason" : message,
          );
          // Background reads have no request id and cannot settle an unrelated write.
          return;
        }
        /**
         * The daemon's report of a **project or worktree** failure, which had nowhere to go.
         *
         * `ProjectManager.replyError` puts a refused discard, a merge conflict and a failed
         * `project.add` on the pseudo-session {@link VCS_SESSION_ID}; nothing registers a session by
         * that id, so `applyEvent` files the message under a transcript no panel is watching and the
         * user sees the action simply not happen. This is the surface for it - and reporting it here
         * is also what stops it being read as *something else's* failure: see the spawn gate below,
         * which excludes this id for that reason.
         */
        const refusedId = typeof event.requestId === "string" ? event.requestId : undefined;
        // Titled by what was refused when the id says so (#1382): a folder refused as a project --
        // the home directory, say -- read as "a version-control action failed", which named neither
        // the action nor the reason, and sent the reader looking at git.
        reportProblem(
          refusedId !== undefined && pendingAdd.has(refusedId)
            ? "A folder could not be added as a project"
            : "A version-control action failed",
          message === "" ? "the daemon gave no reason" : message,
        );
        // And whoever is *awaiting* a project or worktree write hears it now rather than at their
        // deadline. Correlated first: an id settles exactly the request it names, and only a refusal
        // without one falls back to every waiter of its kind. The two maps are settled separately
        // because a bare refusal is *known* to be about an add (`project.add` is the only project
        // write with no correlation the client uses) and merely *possible* for a worktree write.
        failAdds(
          message === "" ? "the daemon refused the project" : message,
          refusedId,
        );
        failWorktrees(message === "" ? "the daemon refused the worktree" : message, refusedId);
        // An awaited `project.remove` carries no id, so only an uncorrelated refusal can be its own --
        // a correlated one names some other request -- and `failRemoves` narrows even those to the
        // ones that provably are.
        if (refusedId === undefined) failRemoves(message === "" ? "the daemon refused the removal" : message);
      } else if (ptyAttachCounts.has(event.sessionId) && message !== "") {
        store.getState().setSendFailure(event.sessionId, {
          sessionId: event.sessionId,
          what: translate("spawn.sendFailure.refused"),
          reason: message,
        });
      }
    }
    /**
     * A spawn that produced no session at all - the one failure nothing in the UI could show.
     *
     * `cadred` refuses a spawn with `emitError(this.newId(), …)`: a session event carrying an id it
     * mints for the refusal and then never registers. So the error arrives for a session that has no
     * roster entry, no sidebar row and no panel; `applyEvent` files it under `transcripts` where
     * nothing is watching, and the user sees the Spawn dialog close and then *nothing*, with no clue
     * whether the agent is starting or the request died.
     *
     * **Two gates, the precise one first.** `session.spawn` now carries a `requestId` the daemon
     * echoes on the refusal (`@cadre/protocol`, `SessionEvent.requestId`), so a refusal that names a
     * request *this controller* is still waiting on is attributed outright - no guessing from the
     * session id, which is one the daemon invented for the refusal and never registered. That closes
     * the residual this comment used to record: with two spawns in flight the banner now shows the
     * reason belonging to the one that caused it, not to whichever answer landed.
     *
     * The old gate stays underneath, unchanged, for a daemon that predates the echo: **a spawn we
     * sent is still waiting** for an answer, and the id is one the store has never had a session for.
     * An error on a *known* session is the transcript's business (and the terminal's, above) - only
     * an orphan id can be a spawn refusal. The count is decremented on either path, so one refusal
     * retires one request rather than one refusal disarming every outstanding spawn.
     *
     * **What this still cannot distinguish**, stated rather than implied - an earlier version of this
     * comment called the gate "unambiguous", which a Codex review was right to reject:
     *
     * - On the fallback path only, an orphan error that is **not** a spawn refusal. The other
     *   producer is a failed archive fork, which `cadred` reports on the `newSessionId` the fork
     *   dialog minted (`manager.ts`). That path is REST rather than this engine and its dialog shows
     *   its own error, but the daemon's session event still arrives here - so a fork failing inside a
     *   spawn's window can be reported as the spawn's. Both messages amount to "no session was
     *   started", which is true of either. A correlated refusal cannot be confused with it: the fork
     *   answers no `session.spawn` and carries no `requestId`.
     *
     * **{@link VCS_SESSION_ID} is excluded outright**, and it was by far the commoner producer of a
     * wrong pairing: every project and worktree failure the daemon reports is an orphan error, so a
     * refused "Discard worktree" arriving while a spawn was in flight was rendered as *that spawn's*
     * reason - "No session was started: git worktree remove: fatal: ..." - over a spawn that was
     * still running and would probably succeed. Unlike the fork case this one is not a judgement
     * call: `"vcs"` is a literal the daemon reserves, so an error on it is never a spawn's answer.
     *
     * The residual costs a *wrong pairing* of a true message. It invents no failure, and it was
     * silence before.
     */
    // A refusal that names a request answers *that* request and no other. So an id we hold settles
    // it as ours, and an id we do not hold settles it as somebody else's - which is the second thing
    // the correlation buys: a colleague's failed spawn over the relay used to be indistinguishable
    // from ours whenever a spawn of ours happened to be in flight, and the fallback gate below would
    // have raised their reason in our banner.
    const correlation = event.type === "session.event" ? event.requestId : undefined;
    const answeredRequest = correlation !== undefined && pendingSpawnRequests.has(correlation)
      ? correlation
      : undefined;
    const notOurs = correlation !== undefined && answeredRequest === undefined;
    /*
      A refused **branch** (#1027) is answered in the dialog that asked, and owns none of the spawn
      wait below: it never armed the fallback count or the focus flag, so it must not spend a
      concurrent spawn's, nor raise the spawn banner.
    */
    const refusedBranch =
      event.type === "session.event" && event.event.kind === "error" && answeredRequest !== undefined
        ? pendingBranches.get(answeredRequest)
        : undefined;
    if (refusedBranch !== undefined && answeredRequest !== undefined && event.type === "session.event") {
      const message = String((event.event.data as { message?: unknown }).message ?? "").trim();
      retireBranch(answeredRequest);
      refusedBranch.reject(new Error(message === "" ? translate("session.branch.errorNoReason") : message));
    }
    if (
      refusedBranch === undefined &&
      event.type === "session.event" &&
      event.event.kind === "error" &&
      !notOurs &&
      (answeredRequest !== undefined
        || (spawnsAwaitingAnswer > 0
          && event.sessionId !== VCS_SESSION_ID
          && !store.getState().sessions.has(event.sessionId)))
    ) {
      if (answeredRequest !== undefined) pendingSpawnRequests.delete(answeredRequest);
      /**
       * The draft's message is dropped from the queue, and **left in the draft**.
       *
       * There is no session to send it to and there never will be for this request, so keeping the
       * entry would only leave it to be flushed into whatever `created` came along next. The draft
       * itself is untouched on purpose (§3.6): the failure notice is already on screen, and the one
       * thing that must survive a spawn that failed after `addDaemonProject` is what the person
       * wrote.
       */
      if (answeredRequest !== undefined) {
        pendingFirstMessages.delete(answeredRequest);
        pendingFirstIntents.delete(answeredRequest);
      }
      // Floored at zero: a correlated refusal is authoritative on its own, so it must not drive the
      // count negative when the fallback gate would not have fired for it.
      spawnsAwaitingAnswer = Math.max(0, spawnsAwaitingAnswer - 1);
      // `selectOnNextCreate` is the other half of the same wait: leaving it armed would hand the
      // next session created by *anyone* - a mirror discovered on disk, a colleague's spawn over
      // the relay - the focus this refused spawn asked for.
      selectOnNextCreate = false;
      const message = String((event.event.data as { message?: unknown }).message ?? "").trim();
      store.getState().setSpawnFailure({
        sessionId: event.sessionId,
        reason: message === "" ? "the daemon gave no reason" : message,
      });
    }
    /**
     * Whether a terminal is working *right now* (§7.2 R1), which the transcript cannot tell a reader.
     *
     * **Not gated on `ptyAttachCounts`, and that is the whole point.** `pty.activity` is broadcast
     * rather than fanned out to byte subscribers, precisely so a *chat* view can show the affordance
     * without a `pty.attach` - taking one out to discard every byte would put a TUI's whole redraw
     * traffic on the wire to render one dot. So this is held per session for any view that wants it.
     *
     * Edge-triggered, so it is state and not a stream: `idle: false` when bytes start after quiet,
     * `idle: true` after the daemon's debounce of silence. The daemon replays the current edge to a
     * connection that attaches (`manager.ts`, in `attach`), which is what makes clearing it on a drop
     * safe - see the `onStatusChange` handler.
     */
    if (event.type === "pty.activity") store.getState().setPtyIdle(event.sessionId, event.idle);
    /**
     * The session's send queue, replaced wholesale.
     *
     * **Also where the shadow copy is reconciled.** An entry of ours that the daemon still holds is
     * remembered; one it no longer holds was either delivered or removed, and either way we stop
     * holding it. What that leaves behind is precisely the entries a *disconnect* strands, which
     * {@link returnQueuedDrafts} then hands back to the composer.
     */
    if (event.type === "session.inputAccepted") {
      oweEcho(event.sessionId, confirmDelivered(event.sessionId, (id) => id === event.clientMsgId));
    }
    if (event.type === "session.event" && event.event.kind === "user_message") {
      const data = event.event.data as { userId?: string; text?: string; clientMsgId?: unknown };
      if (data.userId === store.getState().userId && typeof data.clientMsgId === "string") {
        /*
          **The daemon named the send (#1503): confirm that one and nothing else.** No text, no
          order, no replay bookkeeping - an echo of a send already confirmed, a replay of one already
          weighed, and an identical message that is not this one all simply match nothing. Falling
          back to text when the id matches nothing would bring back exactly the ambiguity the id
          removes, so it does not.
        */
        const id = data.clientMsgId;
        confirmDelivered(event.sessionId, (sentId) => sentId === id);
        const owed = echoesOwed.get(event.sessionId);
        payEcho(event.sessionId, owed, owed?.findIndex((echo) => echo.id === id) ?? -1);
      } else if (data.userId === store.getState().userId && typeof data.text === "string") {
        // A daemon older than `clientMsgId` on `user_message`: match by text and order.
        const text = data.text;
        const seq = event.seq;
        const weighed = weighedEchoSeqs.get(event.sessionId) ?? new Set<number>();
        const replayed = weighed.has(seq);
        weighed.add(seq);
        if (weighed.size > MAX_REMEMBERED_SENDS) weighed.delete(weighed.values().next().value as number);
        weighedEchoSeqs.set(event.sessionId, weighed);
        const owed = replayed ? undefined : echoesOwed.get(event.sessionId);
        const paid = payEcho(event.sessionId, owed, owed?.findIndex((echo) => echo.text === text) ?? -1);
        if (!paid && !replayed && unconfirmed.size + reportedNotices.size > 0) {
          confirmDelivered(event.sessionId, (_id, sent) => sent.text === text && seq > sent.afterSeq);
        }
      }
    }
    if (event.type === "queue.state") {
      store.getState().setQueue(event.sessionId, event.entries);
      const mine = store.getState().userId;
      // Queued is held by the daemon: from here the queue strip and `returnQueuedDrafts` answer for it.
      // Only an entry this client had not seen before can be a send's confirmation - an identical
      // message queued earlier must not vouch for one that was lost.
      const seen = seenQueueEntries.get(event.sessionId) ?? new Set<string>();
      for (const entry of event.entries) {
        if (entry.userId === mine && !seen.has(entry.id)) {
          // By id when the daemon names the send (#1503): by text, an identical send that was lost
          // would be confirmed by this one's entry, and this one again by its own echo.
          const byId = entry.clientMsgId;
          oweEcho(
            event.sessionId,
            confirmDelivered(event.sessionId, (id, sent) => (byId === undefined ? sent.text === entry.text : id === byId)),
          );
        }
      }
      const current = new Set(event.entries.map((entry) => entry.id));
      if (current.size > 0) seenQueueEntries.set(event.sessionId, current);
      else seenQueueEntries.delete(event.sessionId);
      /**
       * **The whole entry is shadowed, not just its text** (#1110 review). What a stranded message
       * becomes on the way back depends on who composed it — a person's is a draft to send again, a
       * plugin's is a report — and keeping only the string threw that away one layer below where it
       * is used.
       */
      queuedShadow.set(
        event.sessionId,
        event.entries
          .filter((entry) => entry.userId === mine)
          .map((entry) => ({
            text: entry.text,
            ...(entry.pluginOrigin === undefined ? {} : { pluginOrigin: entry.pluginOrigin }),
          })),
      );
      if (queuedShadow.get(event.sessionId)?.length === 0) queuedShadow.delete(event.sessionId);
    }

    /*
      What the composer's `/` menu may offer here. Replaced wholesale, empty list included — see
      `SessionState.commands`, whose disconnect rule `returnQueuedDrafts` enforces beside the queue's.
    */
    if (event.type === "session.commands") {
      store.getState().setCommands(event.sessionId, event.commands);
      store.getState().setSteerable(event.sessionId, event.canSteer === true);
    }
    /**
     * The binding's terminal size, which only a snapshot carries (§7.3).
     *
     * The **size**, not the bytes: I4 keeps PTY output out of the store and this respects that - a
     * snapshot arrives once per attach, and the write is value-equal so a re-attach at the same size
     * publishes nothing. What it buys is a size picker that can mark the size already in effect;
     * `SessionSummary` does not carry `cols`/`rows`, so there is no other source.
     */
    if (event.type === "pty.snapshot") {
      store.getState().setPtySize(event.sessionId, { cols: event.cols, rows: event.rows });
    }
    /**
     * A rebind, which invalidates everything this client knows about that session's terminal.
     *
     * `cadred` is explicit about whose job this is: it replaces the `PtyBridge` on a rebind and
     * "subscribers are not carried across either - a client learns of the restart from
     * `binding_changed` and re-attaches, which is what gets it a snapshot of the *new* terminal"
     * (`manager.ts`). Nothing did. A size change keeps `mode: "pty"`, so `TerminalView`'s attach
     * effect - which is keyed on the mode - does not re-run, and the new bridge's `seq` restarts at 0
     * while the view still expects a high one: `ptyAction` calls that `ignore`, so a terminal would
     * sit on the old screen, silently dropping every byte of the new one, for the life of the tab.
     *
     * Three consequences, in order:
     *
     * 1. **The size** comes from `to.cols`/`to.rows`, which the daemon fills in from the PTY it
     *    actually allocated rather than from what was asked for. This is the only source a *chat*
     *    view has - `SessionSummary` carries no size and a snapshot only reaches byte subscribers -
     *    so it is what keeps the size action from naming a size the session left behind.
     * 2. **The activity edge is dropped** when the process restarted: it described the old one, and
     *    no closing edge follows a PTY that is gone. Unknown until the new terminal reports, which is
     *    the honest state and is what the three-state indicator exists for.
     * 3. **Any terminal open here re-attaches**, which is the daemon's stated contract above. The
     *    snapshot it answers with resets the view's screen, its sequence cursor and its size in one
     *    go, so nothing else has to be reset by hand.
     *
     * Read structurally because `session.event.data` is `unknown` in protocol - every consumer of an
     * event payload in this codebase reads it that way.
     *
     * There is deliberately no "and if `to` is not a PTY, clear it" branch: every rebind that leaves
     * PTY mode is a restart (only a T0 model change is not, and that stays in the mode it was in), so
     * the clear above already covers it - and `session.lifecycle`, which follows every rebind with the
     * new summary, clears it a second time through `forgetPtyStateForNonPty`. A third path would be
     * one nothing could distinguish.
     */
    if (event.type === "session.event" && event.event.kind === "binding_changed") {
      const data = (event.event.data ?? {}) as { restarted?: unknown; to?: { mode?: unknown; cols?: unknown; rows?: unknown } };
      const to = data.to ?? {};
      if (data.restarted === true) store.getState().forgetPtySession(event.sessionId);
      if (to.mode === "pty" && typeof to.cols === "number" && typeof to.rows === "number") {
        store.getState().setPtySize(event.sessionId, { cols: to.cols, rows: to.rows });
      }
      // Only for a session this client actually has a terminal on: `pty.attach` for one it is not
      // watching would subscribe this connection to a byte stream nobody is rendering.
      if (data.restarted === true && ptyAttachCounts.has(event.sessionId)) {
        if (!engine.send({ type: "pty.attach", sessionId: event.sessionId })) {
          pendingPtyResume.add(event.sessionId);
        }
      }
    }
    if (event.type === "session.lifecycle" && event.change === "created") {
      /**
       * A spawn landed, so no later orphan error can be blamed on it.
       *
       * **`alive` only.** A `created` for anything else is discovery finding a transcript on disk,
       * which happens on its own schedule and has nothing to do with our request; letting one
       * retire a pending spawn would swallow the refusal arriving a moment later and put the
       * silence back. The state is the right test rather than the old origin class, because what
       * disqualifies such a `created` is that nothing of ours is executing it — which is also true
       * of a discovered session that is merely dead.
       *
       * **And only when it is not visibly somebody else's.** The residual this comment used to
       * record — "another *client's* app-managed spawn landing inside our window" — is now visible
       * whenever the daemon echoes a `requestId`: an id we do not hold names a request that is not
       * ours, so it must not retire our wait. Left in, a colleague's spawn landing over the relay
       * drained the count and the refusal *we* were waiting for was then dropped as unattributable,
       * which is the exact silence this whole surface exists to end.
       */
      const foreignCreated = event.requestId !== undefined && !pendingSpawnRequests.has(event.requestId);
      /**
       * A **repeat** `created` for an id is not a spawn's answer.
       *
       * Awakening resumes a conversation *in place*, under the id it already had, and emits a
       * `created` that is `alive` and carries no `requestId` — exactly the shape the fallback below
       * treats as "our spawn landed". Left alone, typing into a dead session would retire somebody
       * else's pending spawn and swallow the refusal that spawn was about to get.
       *
       * Counted here rather than read from the store deliberately: the store has already applied
       * this very event by the time this runs, so `sessions.has` answers "yes" for a first `created`
       * too and would disqualify every spawn there is.
       */
      const alreadyKnown = createdSessionIds.has(event.sessionId);
      // A branch's `created` (#1027) answers the branch alone: it spends none of the spawn wait.
      const createdBranch = event.requestId === undefined ? undefined : pendingBranches.get(event.requestId);
      createdSessionIds.add(event.sessionId);
      if (
        createdBranch === undefined
        && event.summary.state === "alive"
        && !foreignCreated
        && !alreadyKnown
        && spawnsAwaitingAnswer > 0
      ) {
        spawnsAwaitingAnswer -= 1;
      }
      // The success half of the same correlation: the daemon echoes the `requestId` on the `created`
      // that answers a spawn, so the request is retired by the answer it actually got.
      //
      // Retired **by position** when it carries no id, so the two trackers cannot drift apart: an
      // older daemon echoes nothing, and deleting only on a match would leave one entry per
      // successful spawn in the set for the life of the connection. A `Set` iterates in insertion
      // order, so the oldest outstanding request is the one this answer belongs to as far as
      // anything here can tell — which is exactly the accuracy the fallback path has.
      if (event.requestId !== undefined) {
        pendingSpawnRequests.delete(event.requestId);
        if (createdBranch !== undefined) {
          retireBranch(event.requestId);
          // Opened here, for this request, rather than through the shared focus flag a concurrent
          // spawn may be holding or may already have spent.
          if (!alreadyKnown && createdBranch.focus !== false) openSession(event.sessionId);
          createdBranch.resolve(event.sessionId);
        }
      } else if (event.summary.state === "alive" && !alreadyKnown) {
        const oldest = pendingSpawnRequests.values().next();
        if (oldest.done !== true) pendingSpawnRequests.delete(oldest.value);
      }
      // Focus follows the same rule as the wait. Left unconditional, a `created` that *names another
      // client's request* — one we have just established is not ours — opened their session in our
      // editor and disarmed the flag, so our own session arrived a moment later unfocused.
      if (selectOnNextCreate && createdBranch === undefined && !foreignCreated && !alreadyKnown) {
        selectOnNextCreate = false;
        openSession(event.sessionId);
      }
      /**
       * The draft's message, delivered into the session it was written for.
       *
       * Deliberately **after** `openSession` above, which is what puts `session.attach` on the wire
       * for this session - so the connection is subscribed before the input goes out, the order a
       * person typing into an open chat produces. (The *pane* is a React effect away and is not
       * waited for; nothing about transcript delivery depends on it, because delivery is per
       * connection rather than per pane.)
       *
       * **The entry is retired whenever its request is answered, and only *sent* when the answer is
       * a spawn landing.** `alreadyKnown` names a repeat `created` for an id - an awakening - and a
       * draft's message must not be replayed into a conversation that has been running for an hour;
       * but the entry has still been answered, and leaving it in the map on that branch would keep
       * it for the life of the connection.
       *
       * Retiring the draft is the last step and is what removes the placeholder row - the real
       * session's own row is already in the roster by now, so the swap happens in one render rather
       * than as a gap.
       */
      const first = event.requestId === undefined ? undefined : pendingFirstMessages.get(event.requestId);
      if (first !== undefined && event.requestId !== undefined) {
        pendingFirstMessages.delete(event.requestId);
        if (!alreadyKnown) {
          // The same funnel every other send goes through, so a plugin-started chat's first turn is
          // attributed exactly as a plugin's later one is — and a human draft, which is every caller
          // today, passes no origin and is unaffected. See `FirstMessage` (#1110).
          if (first.effort !== undefined) store.getState().setEffort(event.summary.vendor, event.sessionId, first.effort);
          if (first.draftLocation !== undefined) store.getState().rememberChatLocation(first.draftLocation.key, first.draftLocation.location);
          sendInput(event.sessionId, first.text, [], first.pluginOrigin);
          if (first.machineId !== undefined) store.getState().discardDraft(first.machineId);
        }
      }
      // The command half, on identical terms. See `pendingFirstIntents`.
      const intent = event.requestId === undefined ? undefined : pendingFirstIntents.get(event.requestId);
      if (intent !== undefined && event.requestId !== undefined) {
        pendingFirstIntents.delete(event.requestId);
        if (!alreadyKnown) {
          if (intent.draftLocation !== undefined) store.getState().rememberChatLocation(intent.draftLocation.key, intent.draftLocation.location);
          runFirstIntent(event.sessionId, intent.intent);
          if (intent.machineId !== undefined) store.getState().discardDraft(intent.machineId);
        }
      }
    }
    // The connection has proved it can route these sessions - see `pendingResume`. Under fan-out
    // one result speaks for one machine, so this runs per result rather than once per connect.
    if (event.type === "session.list.result" && (pendingResume.size > 0 || pendingPtyResume.size > 0)) {
      resumeAttachments(event.sessions.map((session) => session.sessionId));
    }
    // A roster is what gives an attached session a machine to read its history from, so a panel
    // opened before the connection could route it starts its background read here.
    if (event.type === "session.list.result") {
      for (const session of event.sessions) if (attachCounts.has(session.sessionId)) queueHistory(session.sessionId);
    }
    /**
     * What the local daemon says it can execute, filed on the one machine a local context has.
     *
     * `connectLocal` seeds the roster with {@link LOCAL_MACHINE}, a constant that can only claim the
     * id and the name - a client-side literal cannot know which vendors are installed, still less
     * which `(vendor, mode)` pairs have a working adapter. `daemon.info.result` is where the daemon
     * says both, so the row is upgraded in place and every surface that asks the roster about a
     * machine (`SpawnModeChoice`, the capability chips) gets the same answer for the local daemon it
     * already gets for a relay-attached one.
     *
     * Absent `adapters` means "this daemon predates mode advertisement"; `[]` would mean that the
     * machine can run nothing. Each response replaces these advertised fields while retaining the
     * plugin roster and other independently loaded machine data.
     *
     * **`unavailable` is kept for the same reason `capabilities` is, and dropping it was a real
     * defect.** It is the other half of the same statement - the supported vendors this machine
     * cannot launch, each with the resolver's own sentence naming the executable it looked for and
     * the two fixes - and it is carried by `daemon.info.result` alone. Thrown away here, every
     * surface downstream could see *that* a vendor was missing and had to invent *why*: the terminal
     * notes settled on "node-pty failed to load", which is a native-module hunt handed to somebody
     * whose actual problem is a CLI they never installed. An absent value clears an earlier reason
     * when a provider is enabled again.
     *
     * **And it is where the row learns its own id**, which turned out to matter more than any of the
     * capability fields; see `machineId` below.
     */
    if (event.type === "daemon.info.result") {
      const local = store.getState().contexts.get("local");
      /**
       * The id the daemon stamps its own work with, **adopted rather than assumed**.
       *
       * {@link LOCAL_MACHINE} can only claim `"local"`, which is cadred's own id right up to the
       * moment it is bound to a relay. From the first binding on, the daemon renames itself after
       * that binding - `bindings.first().machine_id`, `crates/cadred/src/daemon.rs` - and stamps
       * every `SessionSummary` and every registered project with the cuid.
       *
       * The client went on saying `"local"`, so the roster held one machine and every session named
       * another. `groupSessionsByMachine` did the only thing it could with that: synthesize an
       * off-roster group, titled by the raw cuid, holding *all* of the daemon's sessions, with
       * `known: false` on it - which surfaces as "CADRE does not know what you may do on this
       * machine, so its settings are read-only until it does", said about the box the user is
       * sitting at, over a loopback socket. The real machine row sat beside it holding nothing.
       *
       * **Read from `machineId`, and deliberately not from `bindings[0]`.** The first draft of this
       * derived it here, which is right only when the binding predates the daemon. `bindings` is
       * recomputed from the live uplink set on every call, because the enrolment UI has to see a
       * binding the moment one is made; the stamp is fixed at startup and never re-applied to work
       * already reported. Enrol a running daemon -- the ordinary onboarding order, app first, then
       * enrol -- and the two disagree for the rest of the process: `bindings[0]` names the cuid
       * while every session on disk still says `"local"`. Adopting from it there renamed the row to
       * an id nothing carried and rebuilt the very off-roster group described above, mirror image.
       *
       * So the daemon states the answer and this reads it. Its `first()` rule stays on the daemon's
       * side, where it belongs, and a second binding still must not move the id: every project is
       * filed by `(machineId, path)` and would drop off this machine's settings page if it did.
       */
      const advertised = event.machineId;
      /*
        An id already adopted outranks the seed when *this* result does not state one.

        Only reachable against a daemon too old to send the field, since a daemon that has it always
        does (`Some(...)`, never conditional). For that daemon the old hazard stands: it fixes the id
        it stamps at startup and does not restamp what it has already reported, so falling back to
        `"local"` on a later result would put the roster back out of step with sessions naming the
        cuid, with no binding left to recover the right answer from. Raised by an independent review.
      */
      const previousMachine = local?.machines.values().next().value;
      const machineId = advertised ?? previousMachine?.machineId ?? LOCAL_MACHINE.machineId;
      if (store.getState().active.contextId === "local" && previousMachine !== undefined) {
        /*
          The outstanding question follows the row's new name.

          `connectLocal` asks under the seed id, because that is what the row is called until this
          result lands. Renaming the row without moving the question would leave `"local"` waiting
          for an answer nothing will ever file under it, and the renamed row waiting for nothing --
          so the spinner would stop at the moment of adoption rather than at the moment of the
          answer. Raised by an independent review.
        */
        if (machineId !== previousMachine.machineId
          && store.getState().awaitingSessionList.has(previousMachine.machineId)) {
          store.getState().settleSessionList(previousMachine.machineId);
          store.getState().awaitSessionList(machineId);
        }
        /*
          **Before** the write, not after: `setMachines` publishes synchronously, so the reconciler
          runs inside the call below and would find the flag still false - skipping the very row the
          result has just named, and then waiting for some unrelated store update to come back to it.
          Set here rather than at the top of the handler because this branch is where the id is
          actually adopted; a result for a context that has gone has told this client nothing.
        */
        localMachineIdSettled = true;
        const {
          adapters: _adapters, unavailable: _unavailable, pathStyle: _pathStyle, models: _models,
          ...machineData
        } = previousMachine;
        store.getState().setMachines([{
          ...LOCAL_MACHINE,
          // Capability refreshes after provider toggles must retain separately loaded machine data.
          ...machineData,
          machineId,
          online: true,
          capabilities: event.capabilities,
          ...(event.adapters === undefined ? {} : { adapters: event.adapters }),
          ...(event.unavailable === undefined ? {} : { unavailable: event.unavailable }),
          // Until this result lands the workbench infers path rules from the paths themselves (#33).
          ...(event.pathStyle === undefined ? {} : { pathStyle: event.pathStyle }),
          /*
            A daemon that harvests its model list from real sessions has nothing to say until one has
            run, so absent means "not known yet" and an empty array would mean "runs no models".

            Without this line the advertisement reaches a relay machine through `MachineInfo` and
            never reaches the local one, so the composer would offer models on every box except the
            one in front of you.
          */
          ...(event.models === undefined ? {} : { models: event.models }),
        }], "local");
      }
    }
  });

  /**
   * Connection attempts are not cancellable — `engine.connect` owns the socket and settles on its
   * own schedule — so each attempt instead claims a generation and writes state only while it is
   * still the newest. Without this, a slow attempt that is superseded (boot dialling the local
   * daemon while the user switches to a relay, a Retry pressed twice) reports its own outcome over
   * the winner's: a connected relay flips to `error` when the abandoned local socket finally
   * rejects. Bumped by every connect path and by `disconnectEngine`, so a disconnect also orphans
   * whatever is in flight.
   */
  let connectGeneration = 0;
  let localIdentityUrl: string | undefined;
  let localRosterUrl: string | undefined;
  function beginConnectAttempt(): () => boolean {
    const mine = ++connectGeneration;
    localIdentityUrl = undefined;
    /*
      Cleared here, at the one choke point every dial passes through, rather than in each teardown.

      `connectRelayFanout` is called *without* a teardown first - `useEnrolThisMachine` does exactly
      that to pick up a newly enrolled machine - so a `singleMachineDial` left over from an earlier
      `connectRelayMachine` would survive into the fan-out, where every machine's answer would also
      settle that stale id. Whichever path claims this next sets it again after its own await.
      (Raised by an independent review.)
    */
    singleMachineDial = undefined;
    // A dial in progress is not a live connection, and the engine announces "disconnected" from
    // inside a failed `connectWith` - so this has to be false before that can be heard, or a
    // failed dial would schedule a redial of its own on top of the one that started it.
    connectionExpected = false;
    cancelReconnect();
    return () => mine === connectGeneration;
  }

  /** Remember what worked, so an unexpected drop has something to dial. */
  function connectSucceeded(dial: () => Promise<void>): void {
    if (disposed) return;
    lastConnect = dial;
    connectionExpected = true;
    reconnectAttempt = 0;
    // A dial that lost a race can still schedule a redial on its way out (it sees
    // `connectionExpected` false because the winner had not finished yet). The winner's success is
    // the only place with the standing to call that timer off - without this it fires later and
    // tears down a connection that is working.
    cancelReconnect();
  }

  /**
   * The last loopback token read, per URL.
   *
   * A cache, not a value carried in a closure, and that is what makes a `client.hello` (#746)
   * correct for a connection the controller did not open: a transport may open another socket of
   * its own accord (an automatic re-establish, a pool member's retry), and the hello supplier then
   * runs *later* than the dial that read the token. Reading the newest entry at that moment means
   * such a socket carries the token of the daemon that is answering now; the entry is refreshed on
   * every dial the controller does make, and a new token always accompanies a new handshake the
   * controller itself initiates.
   *
   * It is also what lets the fan-out pool's `clientFactory` - which is synchronous, so it cannot
   * await anything - hand its loopback client a token at all.
   */
  const loopbackTokens = new Map<string, LoopbackCredentials | undefined>();

  /** The boot nonce for `url`'s daemon, for the identity check's legacy path (#995 §1). */
  function loopbackBootNonce(url: string) {
    return () => loopbackTokens.get(url)?.bootNonce;
  }

  async function readLoopbackToken(url: string): Promise<LoopbackCredentials | undefined> {
    if (!loopbackToken) return undefined;
    const token = await resolveLoopbackToken(loopbackToken, url);
    loopbackTokens.set(url, token);
    return token;
  }

  /** The `client.hello` for a direct dial of `url`, with whatever token is current for it. */
  function loopbackHello(url: string, identity: { userId: string; name: string }) {
    return () => localHello(identity, loopbackTokens.get(url));
  }

  // Repeating hello updates the daemon's cached identity and broadcasts fresh session presence.
  const unsubscribeLocalName = store.subscribe((state, previous) => {
    if (state.name === previous.name || localIdentityUrl === undefined
      || !connectionExpected || state.connection !== "connected"
      || state.contexts.get(state.active.contextId)?.kind !== "local") return;
    engine.send(localHello({ userId: state.userId, name: state.name }, loopbackTokens.get(localIdentityUrl)));
  });

  const unsubscribeRoamingSelection = store.subscribe((state, previous) => {
    if (state.servers !== previous.servers) {
      const currentIds = new Set(state.servers.map((s) => s.serverId));
      for (const prev of previous.servers) {
        if (!currentIds.has(prev.serverId)) roamingSelection.forget(prev.serverId);
      }
    }
    if (state.selectionMemory !== previous.selectionMemory) {
      const server = selectActiveServer(state);
      if (server !== undefined) roamingSelection.onSelectionChanged(server);
    }
  });

  async function connectLocal(): Promise<void> {
    const isCurrent = beginConnectAttempt();
    const { daemonUrl, setConnection } = store.getState();
    if (localRosterUrl !== undefined && localRosterUrl !== daemonUrl) store.getState().setMachines([], "local");
    let handshakenName: string | undefined;
    setConnection("connecting");
    try {
      /**
       * The hello rides the dial rather than following it.
       *
       * Sent from here after the await it would not be first on the wire: the transport flushes the
       * commands it buffered during the handshake inside the socket's own `open` listener, a
       * microtask ahead of this line. The UI renders before the socket exists, so a command sent
       * during those milliseconds would arrive on a connection with no identity - which the daemon's
       * authorizers refuse outright and permanently, blaming the caller for not having said hello.
       *
       * The token is read *before* the dial and captured here, so the hello the supplier builds is
       * the one the daemon is handed - and read every time rather than cached, because the daemon
       * mints a fresh one per boot (#746).
       */
      if (loopbackToken) {
        await readLoopbackToken(daemonUrl);
        if (!isCurrent()) return;
      }
      // The supplier reads the cache at each socket open rather than closing over this one value,
      // so a socket the transport re-establishes later still carries the token daemon.lock holds.
      await engine.connect(daemonUrl, {
        handshake: () => {
          const { userId, name } = store.getState();
          handshakenName = name;
          return localHello({ userId, name }, loopbackTokens.get(daemonUrl));
        },
        bootNonce: loopbackBootNonce(daemonUrl),
      });
      if (!isCurrent()) return;
      localIdentityUrl = daemonUrl;
      localRosterUrl = daemonUrl;
      connectSucceeded(connectLocal);
      setConnection("connected");
      // A save after the socket's hello but before connect resolves still belongs on this socket.
      const { userId, name } = store.getState();
      if (handshakenName !== undefined && handshakenName !== name) {
        engine.send(localHello({ userId, name }, loopbackTokens.get(daemonUrl)));
      }
      const held = store.getState().contexts.get("local")?.machines.values().next().value;
      const machine = held === undefined ? LOCAL_MACHINE : { ...held, online: true };
      store.getState().setMachines([machine], "local");
      store.getState().setTransportMode(engine.transportInfo());
      store.getState().awaitSessionList(machine.machineId);
      /**
       * Ask the daemon what it can run.
       *
       * The one command in this handshake whose answer is about the *machine* rather than about the
       * conversations on it, and the local counterpart of the `MachineInfo` a relay client is handed
       * by `GET /machines`. Without it the local roster's single row carries the empty
       * {@link LOCAL_MACHINE} capabilities forever, and a spawn surface has to guess which modes are
       * available on the machine it is running on - the guess this field exists to remove.
       *
       * Free of preconditions: `daemon.info` is exempt from the loopback token requirement and
       * answered by the daemon's control host before any session state is touched (§7.3). A daemon
       * that does not answer simply leaves the row as it was.
       */
      engine.send({ type: "daemon.info" });
      void askName(machine.machineId, "local hostname", (requestId) => ({
        type: "machine.name.read", machineId: machine.machineId, requestId,
      })).catch(() => {});
      sessionsApi.list();
      engine.send({ type: "project.list" });
    } catch (err) {
      if (!isCurrent()) return;
      const message = err instanceof Error ? err.message : String(err);
      // Suppress the transport's one content-free rejection string so DaemonUnavailable can
      // split cleanly into "nothing is listening" (no reason) vs. a real, stated reason.
      setConnection("error", message === EMPTY_TRANSPORT_ERROR ? undefined : message);
      store.getState().setMachines([], "local");
    }
  }

  async function connectRelayMachine(machineId: string): Promise<void> {
    const isCurrent = beginConnectAttempt();
    store.getState().setConnection("connecting");
    try {
      // Inside the try, not before it. `requireActiveServer` throws when there is no relay
      // context, and outside the try that throw escapes every caller - all of which are `void`ed -
      // so `switchContext` left the app disconnected, on the new scope, showing no error and making
      // no attempt. It is a connection failure like any other and belongs in `setConnection`.
      const server = requireActiveServer();
      // Before the dial, not after it - see `connectRelayFanoutActive`.
      void refreshOrgTree();
      await engine.connectWith(new RelayTransportClient({
        relayUrl: server.relayUrl,
        machineId,
        identity: { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey },
        fetchImpl,
        peerFactory: typeof RTCPeerConnection === "undefined" ? undefined : createBrowserPeer,
        relayOnly: server.relayOnly,
        allowRelayKey: allowRelayKeyForMachine(server.relayUrl, server.serverId, machineId),
        ...keyAccess,
        ...machineKeyPinning(server.relayUrl),
        ...relayLog,
      }));
      if (!isCurrent()) return;
      connectSucceeded(() => connectRelayMachine(machineId));
      // See `singleMachineDial`: this transport's answers belong to the machine it was pointed at.
      singleMachineDial = machineId;
      store.getState().awaitSessionList(machineId);
      store.getState().setConnection("connected");
      store.getState().setTransportMode(engine.transportInfo());
      engine.send({
        type: "client.hello",
        userId: server.userId,
        name: server.displayName,
        protocolVersion: PROTOCOL_VERSION,
        supportedContributionKinds: [...PLUGIN_CONTRIBUTION_KINDS],
      });
      sessionsApi.list();
      engine.send({ type: "project.list" });
    } catch (err) {
      if (!isCurrent()) return;
      store.getState().setConnection("error", err instanceof Error ? err.message : String(err));
      redialAfterFailure(() => connectRelayMachine(machineId));
    }
  }

  async function connectRelayFanoutActive(): Promise<void> {
    const isCurrent = beginConnectAttempt();
    store.getState().setConnection("connecting");
    try {
      // Inside the try - see `connectRelayMachine`. This is the path `switchContext` takes when a
      // workspace is clicked, so the escaping throw was the one a user actually met.
      const server = requireActiveServer();
      /*
        **The workspace list is asked for before the dial, and not gated on it.**

        `GET /org` is a plain authenticated HTTP call to the relay. It shares nothing with the
        transport but the host name, so a socket that is slow to come up - or that never comes up at
        all - is no reason to have no workspaces: the rail falls back to the pins, and a first-time
        joiner has none, so what they saw was an empty rail on a network that was merely slow. This
        line used to sit at the end of the success path, which made the whole sidebar conditional on
        a WebRTC/socket handshake completing.

        `void`, so the dial is not held up behind it either, and the two proceed together. A failure
        here is retried on its own schedule (`scheduleOrgRetry`) and again by every redial below.
      */
      void refreshOrgTree();
      disposeFanoutReconciler();
      // Only consulted if the relay drops and this machine's own daemon is dialled directly; read
      // now so the first such dial has it. Skipped outright where there is no host to ask (a
      // browser tab), so that path does not gain even a microtask of delay before the pool.
      if (loopbackToken) {
        await readLoopbackToken(store.getState().daemonUrl);
        if (!isCurrent()) return;
      }
      const pool = new MultiMachineTransport({
        relayUrl: server.relayUrl,
        identity: { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey },
        credentials: relayCredentialsFor(server),
        clientHello: {
          userId: server.userId,
          name: server.displayName,
          protocolVersion: PROTOCOL_VERSION,
          supportedContributionKinds: [...PLUGIN_CONTRIBUTION_KINDS],
        },
        fetchImpl,
        peerFactory: typeof RTCPeerConnection === "undefined" ? undefined : createBrowserPeer,
        relayOnly: server.relayOnly,
        scopedLoopback: (machineId) => loopbackToken !== undefined
          && selectBoundLocalMachineId(store.getState()) === machineId,
        /*
          **The one machine reachable without the relay, while the relay cannot be reached.**

          Read at dial time rather than decided when the pool is built, because the answer moves: the
          same machine id must go back onto a `RelayTransportClient` the moment the relay returns, and
          a captured decision would pin it to loopback for the life of the pool. `undefined` for every
          other machine takes the pool's own relay client.

          The hello rides the dial (`handshake`) for the reason `connectLocal` gives: a broadcast
          issued while this socket is still CONNECTING is buffered and flushed inside the socket's own
          `open` listener, a microtask ahead of the pool's `client.hello` - so it would reach the
          daemon on a connection with no identity, which its authorizers refuse outright. The pool
          then sends its own hello too; a repeated hello carrying the same identity is a no-op by
          design (`crates/cadre-daemon/src/manager.rs` - "a hello arrives on every connect").
        */
        clientFactory: (machineId) => {
          const current = store.getState();
          if (machineId !== selectLoopbackMachineId(current)) return undefined;
          const url = current.daemonUrl;
          /*
            The factory is synchronous - the pool builds a client per machine on demand - so the
            token (#746) cannot be awaited here. This kicks off a fresh read for the next socket and
            hands the client a supplier that consults the cache when the socket *opens*, which is
            when the transport calls it: by then the read has almost always landed, so a daemon that
            restarted since the last dial is handed its own new token rather than the dead one. If
            it has not landed, this dial is refused and the pool's own retry carries it - the same
            path a relay-offline machine's first dial already takes.
          */
          void readLoopbackToken(url);
          return new TransportClient(url, {
            handshake: loopbackHello(url, { userId: server.userId, name: server.displayName }),
            bootNonce: loopbackBootNonce(url),
          });
        },
        allowRelayKey: (machineId) => allowRelayKeyForMachine(server.relayUrl, server.serverId, machineId),
        ...keyAccess,
        ...machineKeyPinning(server.relayUrl),
        ...relayLog,
      });
      fanoutTransport = pool;
      await engine.connectWith(pool);
      if (!isCurrent()) return;
      connectSucceeded(connectRelayFanoutActive);
      store.getState().setConnection("connected");
      store.getState().setTransportMode(engine.transportInfo());
      fanoutUnsubscribe = store.subscribe((state, prev) => {
        if (
          state.machines !== prev.machines
          || state.seededMachines !== prev.seededMachines
          || state.active !== prev.active
          || state.daemonBindings !== prev.daemonBindings
          || selectRelayOffline(state) !== selectRelayOffline(prev)
        ) {
          reconcileFanout();
        }
      });
      // Published where the machine rows are drawn from, and used to schedule the retry. An
      // unreachable machine that produced no signal at all is what let a green "online" dot sit
      // above a machine whose every command was being dropped.
      fanoutDialUnsubscribe = pool.onMachineDialChange(({ machineId, failure }) => {
        store.getState().setMachineDialFailure(machineId, failure);
        if (failure) {
          /*
            A dial that failed never got as far as asking, so the question `reconcileFanout` recorded
            optimistically is not outstanding - nothing will ever answer it.

            Settled **here** rather than in the reconciler's own `finally`, which is where it belongs
            on a first reading and where it must not go: that callback runs inside the loop a store
            subscription drives, and a write from it re-enters the loop for a machine that is still
            online and still unconnected. Measured, not feared - the fan-out block's worker died
            partway through the file with the settle in that position, and completed without it.
            This site is already a store writer for the same event, so it costs no new publish.
          */
          store.getState().settleSessionList(machineId);
          if (!failure.final && Number.isFinite(failure.retryAfter)) {
            scheduleFanoutRetry(failure.retryAfter);
          }
        }
      });
      /*
        Which machines have said what they are running, from the one channel that can tell.

        `engine.onEvent` cannot: an empty `session.list.result` names no machine, so the ordinary
        stream carries "answered with nothing" and "not answered yet" as identical frames. The pool
        knows, because the subscription is per machine. See `SessionState.listedMachines`.
      */
      fanoutListUnsubscribe = pool.onMachineEvent((machineId, event) => {
        if (event.type === "session.list.result") store.getState().settleSessionList(machineId);
      });
      reconcileFanout();
    } catch (err) {
      if (!isCurrent()) return;
      fanoutTransport = undefined;
      disposeFanoutReconciler();
      store.getState().setConnection("error", err instanceof Error ? err.message : String(err));
      redialAfterFailure(connectRelayFanoutActive);
    }
  }

  /**
   * Come back to a relay dial that **never succeeded**.
   *
   * `scheduleReconnect` is armed from `lastConnect`, and `connectSucceeded` is the only thing that
   * ever set it -- "remember what worked". So a dial that failed on its *first* attempt left nothing
   * to remember and nothing to retry: the app sat in `error` for the life of the window, and the way
   * out was to restart it or find something to click. That is precisely the boot case on a slow
   * network, which is where it was reported from.
   *
   * Only for the relay shapes. A failed local dial is a daemon that is not running, and
   * `LocalDaemonProvider`'s probe already reconnects the moment one appears -- a redial loop beside
   * it would be a second answer to a question that has one.
   *
   * Deliberately *not* `connectSucceeded`: nothing succeeded, so the badge, the flush and the
   * attempt counter must all stay where they are. This sets the redial target and arms the timer,
   * and `scheduleReconnect` owns the backoff and the cap from there.
   */
  function redialAfterFailure(dial: () => Promise<void>): void {
    if (disposed) return;
    lastConnect = dial;
    // `runReconnect` arms the next window itself once its dial settles, so arming here as well
    // would spend two attempts' worth of backoff growth per cycle. Only a dial nobody is already
    // looping over needs a timer from this side.
    if (!redialling) scheduleReconnect();
  }

  async function disconnectEngine(): Promise<void> {
    await teardownConnection();
  }

  /**
   * The teardown, handing back **the generation token it claimed**.
   *
   * Split out of {@link disconnectEngine} for {@link reconnectNow}, which has to know whether it is
   * still the newest operation once the teardown it started has finished awaiting. It cannot claim a
   * token of its own afterwards - that would be a *fresh* generation and therefore current by
   * construction, which is no check at all - and it cannot claim one before, because this function
   * bumps the counter itself. The token this call made is the only one that answers the question.
   */
  async function teardownConnection(keepLocalRoster = false): Promise<() => boolean> {
    const isCurrent = beginConnectAttempt(); // orphan any attempt still in flight, and stand the redial down
    // Deliberate: there is nothing to get back to, and a pending redial would undo the disconnect
    // a second later.
    lastConnect = undefined;
    pendingResume.clear();
    pendingPtyResume.clear();
    // The next connection - to this daemon or another context's - carries no attachments yet.
    sessionsApi.resetAttachments();
    /**
     * A spawn whose answer went with the socket is not outstanding any more.
     *
     * Left armed it would outlive the connection that sent it, and the first orphan error after a
     * reconnect - or after a switch to another relay context entirely - would be reported as that
     * spawn's refusal. The **notice** is deliberately *not* cleared here: it records something that
     * did happen, and a reader should not lose the daemon's explanation because the connection blipped
     * while they were reading it. Send failures follow the same rule now - see
     * {@link dropDraftlessSendFailures}.
     */
    spawnsAwaitingAnswer = 0;
    // Same reasoning for the correlated half. A `requestId` is only meaningful to the daemon that
    // was sent it, so carrying one across a reconnect - or across a switch to another relay context
    // - would let a stranger's echo of a colliding id land as this controller's answer.
    pendingSpawnRequests.clear();
    /**
     * The draft messages waiting for a `created` that this connection will never deliver.
     *
     * Dropped rather than carried, and the draft they came from is untouched: after a reconnect the
     * spawn's answer is gone, so the honest state is the one the user can act on -- their words still
     * in the composer, and the Send button live again.
     */
    pendingFirstMessages.clear();
    pendingFirstIntents.clear();
    // And the messages waiting to hear whether they were refused, for exactly the same reason: the
    // answer is never coming from this connection, and a `clientMsgId` that collides after a
    // reconnect would hand back a draft belonging to a command nobody refused.
    sentText.clear();
    // Not cleared with `sentText`: these are judged by what the next connection replays, which is
    // the one place the answer to "did it arrive" can still come from.
    suspectUnconfirmed();
    selectOnNextCreate = false;
    dropDraftlessSendFailures();
    store.getState().clearPtyState();
    returnQueuedDrafts();
    /**
     * What the *departing* relay said about our keys is not news about the next one.
     *
     * Re-established on connect - the transport fetches grants during `connect`, so a refusal that
     * still holds is restated within the handshake. Carrying it would make a genuine "there is no
     * connection" failure explain itself with a key refusal instead, and a switch to another relay
     * inherit an answer that relay never gave.
     */
    for (const machineId of store.getState().machineKeyRefusals.keys()) {
      store.getState().setMachineKeyRefusal(machineId, undefined);
    }
    forgetPresence();
    disposeFanoutReconciler();
    fanoutTransport = undefined;
    // See `singleMachineDial`. Cleared here rather than only on the next dial, so an answer arriving
    // after the teardown cannot be credited to a machine this controller is no longer talking to.
    singleMachineDial = undefined;
    // Same as the drop path above: the rosters and the failures belonged to the connection being
    // handed back, and a switch to another relay must not inherit either.
    forgetAllMachinePlugins();
    // The workspace list belonged to the connection being let go. A retry timer for it would fire
    // against a controller with no active relay, where `refreshOrgTree` can only clear the tree -
    // and it would outlive the connection that armed it.
    cancelOrgRetry();
    // And so does anything already said about it. A workbench problem has no timeout, so once the
    // budget was spent there was no timer left to stand down and the notice simply stayed - going on
    // to describe the *next* relay, which may be answering perfectly well. `AppShell` clears
    // `MACHINE_LIST_UNAVAILABLE` in its effect cleanup for exactly this reason; this is that rule on
    // the other of the two fetches.
    resolveProblem(ORG_TREE_UNAVAILABLE);
    const wasLocal = store.getState().contexts.get(store.getState().active.contextId)?.kind === "local";
    // The engine detaches immediately. Never write connection state after the transport's close:
    // by then the user may already have switched and connected to a different context.
    const closing = Promise.resolve(engine.disconnect()).catch(() => {});
    store.getState().setConnection("disconnected");
    store.getState().setTransportMode(undefined);
    if (wasLocal) {
      const state = store.getState();
      state.setMachines(keepLocalRoster ? [...state.machines.values()].map((row) => ({ ...row, online: false })) : [], "local");
    }
    await closing;
    return isCurrent;
  }

  async function reconnectNow(): Promise<void> {
    // Captured **before** the disconnect: `disconnectEngine` clears `lastConnect` deliberately (a
    // deliberate disconnect has nothing to get back to), so reading it afterwards would always be
    // `undefined` and this would silently leave the app disconnected.
    const dial = lastConnect;
    if (!dial) return;
    const isCurrent = await teardownConnection(true);
    /**
     * Stand down if something newer started while the teardown was awaiting.
     *
     * The teardown is awaited, so the gap before the dial is one the user can act in: the consent
     * dialog closes first, and they can press Disconnect or click another workspace immediately.
     * Both routes go through `beginConnectAttempt` and bump the counter behind this token; without
     * the check, this reconnect would land last and resurrect a connection the user had just closed,
     * or dial the context they had just left.
     */
    if (!isCurrent()) return;
    await dial();
  }

  /**
   * The dial the active context takes, with no teardown of its own. See {@link Controller.connectActive}.
   *
   * The relay shape is the fan-out pool rather than `connectRelayMachine`, for the same reason
   * `switchContext` picks it: it is what a relay context connects as by default, and it is the only
   * shape that can be dialled from cold - a single-machine relay connection is a choice made in
   * `MachinesSection`, and reproducing it here would need a machine id nobody has asked for.
   */
  async function connectActive(): Promise<void> {
    const state = store.getState();
    if (state.contexts.get(state.active.contextId)?.kind === "relay") await connectRelayFanoutActive();
    else await connectLocal();
  }

  async function switchContext(scope: ActiveScope): Promise<void> {
    const { active, connection } = store.getState();
    replyCommands.reset();
    // Workspaces are views of one membership's roster, not separate relay connections.
    if (scope.contextId === active.contextId && scope.workspaceId !== active.workspaceId
      && (connection === "connecting" || connection === "connected") && fanoutTransport !== undefined) {
      store.getState().setActiveScope(scope);
      return;
    }
    void teardownConnection(true);
    store.getState().setActiveScope(scope);
    // By server id, which is what a relay context is keyed by: matching on the relay url would
    // hand back whichever of your identities on that server happened to be stored first, and two
    // identities on one relay would take turns being each other.
    const server = store.getState().servers.find((candidate) => candidate.serverId === scope.contextId);
    if (server) {
      store.getState().ensureContextForServer(server);
      /*
        **The cache is read beside the dial, not before it.**

        `void`, so the sidebar is not waiting on a disk read: `seedRelaySnapshot` declines to apply
        into a context that already has a live roster, so the two race safely in either order and a
        live answer always wins. Awaiting it here would put a file read in front of every workspace
        switch for the benefit of the one case where the relay is down.
      */
      const serverId = server.serverId;
      void snapshots?.load(serverId).then((held) => {
        if (held !== undefined) store.getState().seedRelaySnapshot(serverId, held);
      });
    }
    await connectActive();
  }

  async function exportBranch(request: BranchRequest): Promise<NonNullable<SessionBranchExportResultMsg["seed"]>> {
    const source = store.getState().sessions.get(request.sourceSessionId);
    if (source === undefined) throw new Error(translate("session.branch.errorUnknownSource"));
    const exported = await new Promise<SessionBranchExportResultMsg>((resolve, reject) => {
      const requestId = nextRequestId();
      const timer = setTimeout(() => {
        pendingBranchExport.delete(requestId);
        reject(new Error(translate("session.branch.errorSourceSilent")));
      }, fsTimeoutMs);
      pendingBranchExport.set(requestId, { resolve, reject, timer, machineId: source.machineId });
      if (!engine.send({ type: "session.branchExport", machineId: source.machineId,
        requestId, sessionId: request.sourceSessionId, vendor: request.vendor,
        ...(request.at === undefined ? {} : { at: request.at }),
        ...(request.model === undefined ? {} : { model: request.model }),
      })) {
        pendingBranchExport.delete(requestId);
        clearTimeout(timer);
        reject(new Error(translate("session.branch.errorSourceOffline")));
      }
    });
    if (exported.seed === undefined) throw new Error(exported.error ?? translate("session.branch.errorNoReason"));
    if ((request.providerSwitch && exported.providerSwitchSupported !== true)
      || (request.deferInput && exported.deferInputSupported !== true)) {
      throw new Error(translate("session.providerFork.upgradeRequired"));
    }
    return exported.seed;
  }

  // -- background history reader -------------------------------------------

  /**
   * One `session.history` request per session in flight, shared by the background reader and the
   * scroll-to-top reader. See `loadOlderHistory`.
   */
  const historyInFlight = new Map<string, Promise<{ fetched: number; hasMore: boolean }>>();
  /**
   * The sessions whose history is being read in the background, in turn.
   *
   * **Attached sessions only, one page at a time across all of them.** A session is queued when a
   * panel attaches it and when a roster arrives naming it (the attach may have happened before the
   * connection could route it), and it leaves the queue when it is detached, reaches the start of
   * its conversation, hits the memory budget (`historyBudget.ts`), is evicted, or a page fails. The
   * queue is round-robin, so a 60 MiB session does not hold up a short one opened after it.
   *
   * A failed page is not retried here: a daemon that predates `session.history` answers with a
   * timeout every time, and retrying would spend a request every ten seconds for ever. The next
   * attach or roster tries again.
   */
  const historyQueue: string[] = [];
  let historyPumping = false;
  let historyTimer: ReturnType<typeof setTimeout> | undefined;
  const historyPrefetch = options.historyPrefetch ?? true;
  const historyPrefetchDelayMs = options.historyPrefetchDelayMs ?? HISTORY_PREFETCH_DELAY_MS;

  /** Whether the background reader has anything left to read for this session. */
  function historyWanted(sessionId: string): boolean {
    if (!attachCounts.has(sessionId)) return false;
    const state = store.getState();
    if (state.sessions.get(sessionId)?.machineId === undefined) return false;
    const held = state.history.get(sessionId);
    if (held !== undefined && (!held.hasMore || held.capped === true || held.evicted === true)) return false;
    return historyRoomLeft(state);
  }

  /**
   * Whether the history budget can take another page without growing past its total.
   *
   * The store evicts *closed* sessions to make room, but never an open one (`historyBudget.ts`), so
   * once open sessions alone fill {@link HISTORY_TOTAL_MAX_BYTES} a further page has nowhere to go.
   * Asking here, before the request, is what keeps the overshoot to the one page already in flight
   * rather than one page per open chat.
   */
  function historyRoomLeft(state: SessionState): boolean {
    let total = 0;
    let evictable = 0;
    for (const [contextId, ctx] of state.contexts) {
      for (const [id, slice] of ctx.history) {
        const bytes = historySliceBytes(slice);
        total += bytes;
        if (contextId !== state.active.contextId || !state.historyOpen.has(id)) evictable += bytes;
      }
    }
    return total - evictable < HISTORY_TOTAL_MAX_BYTES;
  }

  function queueHistory(sessionId: string): void {
    if (!historyPrefetch || disposed || !historyWanted(sessionId)) return;
    if (!historyQueue.includes(sessionId)) historyQueue.push(sessionId);
    // Reading from the moment it is queued, not from its first request: a Summary opened in the
    // pause before that request would otherwise be told this session's history is not being read.
    store.getState().setHistoryReading(sessionId, true);
    scheduleHistory();
  }

  function dropHistory(sessionId: string): void {
    const index = historyQueue.indexOf(sessionId);
    if (index >= 0) historyQueue.splice(index, 1);
    store.getState().setHistoryReading(sessionId, false);
  }

  /**
   * The next page, after a pause. The pause is what makes this a *background* reader: a page is up
   * to 1 MiB of transcript resolved on the machine and folded into the store, and back-to-back
   * pages would compete with the live stream and with the reader's own typing.
   */
  function scheduleHistory(): void {
    if (historyPumping || historyTimer !== undefined || historyQueue.length === 0 || disposed) return;
    historyTimer = setTimeout(() => {
      historyTimer = undefined;
      void pumpHistory();
    }, historyPrefetchDelayMs);
  }

  const HISTORY_ROUND_YIELD_MAX_MS = 5_000;
  let historyDeferredSince: number | undefined;

  async function pumpHistory(): Promise<void> {
    if (historyPumping || disposed) return;
    // Yield to active round-index / opening-preview reads on the same machine so background 1 MiB
    // history pages do not compete with cold-open first paint on bandwidth, daemon worker threads,
    // or JSON parsing — bounded so overlapping round reads cannot starve the history queue.
    const nextSessionId = historyQueue[0];
    if (nextSessionId !== undefined && (pendingRounds.size > 0 || roundIndexPagingUntil.size > 0)) {
      const nextMachineId = store.getState().sessions.get(nextSessionId)?.machineId;
      const now = performance.now();
      let competingRoundRead = false;
      for (const pending of pendingRounds.values()) {
        if (nextMachineId === undefined || pending.machineId === nextMachineId) {
          competingRoundRead = true;
          break;
        }
      }
      if (!competingRoundRead && nextMachineId !== undefined) {
        const until = roundIndexPagingUntil.get(nextMachineId);
        if (until !== undefined) {
          if (until > now) competingRoundRead = true;
          else roundIndexPagingUntil.delete(nextMachineId);
        }
      }
      if (competingRoundRead) {
        historyDeferredSince ??= now;
        if (now - historyDeferredSince < HISTORY_ROUND_YIELD_MAX_MS) {
          scheduleHistory();
          return;
        }
      }
    }
    historyDeferredSince = undefined;
    const sessionId = historyQueue.shift();
    if (sessionId === undefined) return;
    if (!historyWanted(sessionId)) {
      dropHistory(sessionId);
      scheduleHistory();
      return;
    }
    historyPumping = true;
    store.getState().setHistoryReading(sessionId, true);
    let failed = false;
    try {
      await controller.loadOlderHistory(sessionId, { background: true });
    } catch {
      // Background work: the scroll-to-top reader owns the visible failure card. See the queue.
      failed = true;
    } finally {
      historyPumping = false;
    }
    if (disposed) return;
    // A roster or a second attach may have queued it again while the page was in flight (a
    // reconnect does exactly that), and that entry is a fresh request to read it: keep it.
    const requeued = historyQueue.includes(sessionId);
    if (!failed && historyWanted(sessionId)) {
      if (!requeued) historyQueue.push(sessionId);
    } else if (!requeued) {
      store.getState().setHistoryReading(sessionId, false);
    }
    scheduleHistory();
  }

  const controller: Controller = {
    connect: connectLocal,
    exportBranch,
    rewindSession(request) {
      if (disposed) return Promise.reject(disposedRequestError());
      const state = store.getState();
      const source = state.sessions.get(request.sessionId);
      const machineId = source?.machineId ?? request.machineId;
      if (!machineId || (source && request.machineId !== undefined && source.machineId !== request.machineId)) return Promise.reject(new Error(translate("session.branch.errorUnknownSource")));
      return new Promise((resolve, reject) => {
        if (pendingRewinds.has(request.requestId)) { reject(new Error(translate("session.rewind.inProgress"))); return; }
        const timer = setTimeout(() => { pendingRewinds.delete(request.requestId);
          reject(new Error(translate("session.rewind.silent"))); }, branchTimeoutMs);
        pendingRewinds.set(request.requestId, { resolve, reject, timer, sessionId: request.sessionId,
          machineId, action: request.action, contextId: state.active.contextId });
        if (!engine.send({ ...request, type: "session.rewind", machineId })) {
          pendingRewinds.delete(request.requestId); clearTimeout(timer);
          reject(new Error(translate("session.branch.errorSourceOffline")));
        }
      });
    },
    connectRelay: connectRelayMachine,
    connectRelayFanout: connectRelayFanoutActive,
    connectActive,
    reconnect: reconnectNow,
    async refreshMachineAccess() {
      // Resolved here rather than taken as an argument: the caller is a settings page that knows a
      // machine id and nothing about relay memberships, and `selectActiveServer` is already the one
      // answer to "which relay is this window on".
      const server = selectActiveServer(store.getState());
      if (!server) return;
      await refreshMachineAccess(server);
    },
    async preloadRelayWorkspaces() {
      const servers = [...store.getState().servers];
      await Promise.allSettled(servers.map(async (server) => {
        store.getState().ensureContextForServer(server);
        const context = store.getState().contexts.get(server.serverId);
        if (context?.org === undefined) {
          const held = await snapshots?.load(server.serverId);
          if (held !== undefined) store.getState().seedRelaySnapshot(server.serverId, held);
        }
        await refreshOrgTree(server);
      }));
    },
    replyCommands,
    disconnect: disconnectEngine,
    async forgetRelayCache(serverId) {
      sharedRelayCreds.delete(serverId);
      await snapshots?.clear(serverId);
    },
    switchContext,
    async disconnectContext(contextId) {
      if (store.getState().active.contextId === contextId) {
        await switchContext({ contextId: "local" });
      }
      store.getState().removeContext(contextId);
    },
    spawn(machineId, vendor, cwd, args = {}) {
      selectOnNextCreate = true;
      spawnsAwaitingAnswer += 1;
      // The previous failure is this request's answer being superseded: leaving it up would let a
      // stale banner sit over a spawn that is now in flight.
      store.getState().setSpawnFailure(undefined);
      if (!engine.send({ type: "session.spawn", machineId, vendor, cwd, args, requestId: nextSpawnRequestId() })) {
        spawnUndelivered(machineId);
      }
    },
    spawnTo(target, vendor, args, machineId, firstMessage, firstIntent, draftLocation) {
      selectOnNextCreate = true;
      spawnsAwaitingAnswer += 1;
      store.getState().setSpawnFailure(undefined);
      const requestId = nextSpawnRequestId();
      // Registered **before** the send, for the reason `rememberSentText` is: on a direct daemon
      // connection `engine.send` dispatches synchronously, so the `created` this text belongs to can
      // arrive inside the call below. The whole `FirstMessage` is stored, origin included — the
      // replay at the `created` handler passes it straight to `sendInput`.
      if (firstMessage !== undefined) pendingFirstMessages.set(requestId, { ...firstMessage, machineId, draftLocation });
      if (firstIntent !== undefined) pendingFirstIntents.set(requestId, { intent: firstIntent, machineId, draftLocation });
      // "local" (not "gui"): the daemon echoes command.machineId into the session summary, and
      // only "local" matches the synthesized local machine, so the session groups correctly.
      if (!engine.send({
        type: "session.spawn", machineId: machineId ?? "local", vendor, target, args, requestId,
      })) {
        // The first message goes with it. There is no session for it to be flushed into and no
        // `created` will ever arrive to carry it, so leaving the entry would hand this text to
        // whichever spawn succeeded next - the same mistake the refusal path at `handle` avoids.
        pendingFirstMessages.delete(requestId);
        pendingFirstIntents.delete(requestId);
        spawnUndelivered(machineId ?? "local");
      }
    },
    openSession,
    resumeSession(sessionId) {
      if (disposed) return;
      send({ type: "session.resume", sessionId, clientMsgId: nextRequestId() },
        { sessionId, failure: () => ({ sessionId, what: translate("session.providerFork.resume") }) });
    },
    async branchSession(request) {
      ensureControllerOpen();
      const contextAtEntry = store.getState().active.contextId;
      const source = store.getState().sessions.get(request.sourceSessionId);
      if (source === undefined && request.seed === undefined && request.rewindRequestId === undefined) throw new Error(translate("session.branch.errorUnknownSource"));
      const sourceMachine = source?.machineId ?? request.machineId;
      const crossMachine = request.machineId !== sourceMachine;
      // Another machine cannot read the source, so it is handed the conversation, rendered on the
      // machine that holds it for the target it is going to.
      let seed = request.seed;
      if (crossMachine && seed === undefined) {
        seed = await exportBranch(request);
        if (disposed || store.getState().active.contextId !== contextAtEntry) {
          throw new Error(translate("session.providerFork.contextChanged"));
        }
      }
      // The daemon defaults a same-machine branch to the source's folder, so only a choice travels.
      const cwd = request.cwd;
      if (request.providerSwitch) {
        await exportBranch({ ...request, deferInput: true });
        if (disposed || store.getState().active.contextId !== contextAtEntry) throw new Error(translate("session.providerFork.contextChanged"));
      }
      if (crossMachine && cwd === undefined) throw new Error(translate("session.branch.errorNeedsFolder"));
      return new Promise<string>((resolve, reject) => {
        // Minted into `pendingSpawnRequests` so the refusal path correlates it as ours; the focus flag
        // and the fallback count are a spawn's and are left alone (see `retireBranch`).
        const requestId = request.requestId ?? nextSpawnRequestId();
        pendingSpawnRequests.add(requestId);
        const timer = setTimeout(() => {
          retireBranch(requestId);
          reject(new BranchPendingError(translate("session.branch.errorTargetSilent")));
        }, branchTimeoutMs);
        pendingBranches.set(requestId, { resolve, reject, timer, machineId: request.machineId, focus: request.focus });
        const followUp = request.followUp?.trim() === "" ? undefined : request.followUp;
        const sent = engine.send({
          type: "session.branch",
          machineId: request.machineId,
          requestId,
          sourceSessionId: request.sourceSessionId,
          vendor: request.vendor,
          ...(crossMachine ? { sourceMachineId: sourceMachine } : {}),
          ...(request.at === undefined ? {} : { at: request.at }),
          ...(request.model === undefined ? {} : { model: request.model }),
          ...(cwd === undefined ? {} : { cwd }),
          ...(followUp === undefined ? {} : { followUp }),
          ...(request.deferInput === undefined ? {} : { deferInput: request.deferInput }),
          ...(request.providerSwitch === undefined ? {} : { providerSwitch: request.providerSwitch }),
          ...(seed === undefined ? {} : { seed }),
          ...(request.rewindRequestId === undefined ? {} : { rewindRequestId: request.rewindRequestId }),
        });
        if (!sent) {
          retireBranch(requestId);
          reject(new Error(translate("session.branch.errorTargetOffline")));
        }
      });
    },
    renameSession(sessionId, name) {
      if (disposed) return;
      send(
        // Minted the same way every other correlated command's is (`nextRequestId`), and sent even
        // though nothing awaits it here: the id is what lets the daemon's refusal name *this*
        // rename. Renaming is permission-gated, so an observer's is refused - and the name they
        // typed exists nowhere but this client, which cannot hand back the right one if two renames
        // are in flight and the error says only that "a" rename was turned down.
        { type: "session.rename", sessionId, name, requestId: nextRequestId() },
        // The typed name goes back with the notice. The row reverts to the old name the moment the
        // rename is submitted - the store only changes when the daemon answers - so on a dead
        // connection this is the only place the name the user typed still exists.
        { sessionId, failure: () => ({ sessionId, what: translate("spawn.sendFailure.rename"), draft: name }) },
      );
    },
    setSessionDone(sessionId, done) {
      return send(
        { type: "session.setDone", sessionId, done },
        // No `draft`: there is nothing of the user's text in this, so it takes the textless slot and
        // cannot displace a failed message or a failed rename that is still holding the only copy of
        // what somebody typed (see `send`).
        {
          sessionId,
          failure: () => ({
            sessionId,
            what: translate(done ? "spawn.sendFailure.markDone" : "spawn.sendFailure.notDone"),
          }),
        },
      );
    },
    keepTranscriptCopy(sessionId) {
      return send(
        { type: "session.keepCopy", sessionId, requestId: nextRequestId() },
        {
          sessionId,
          failure: () => ({
            sessionId,
            what: translate("spawn.sendFailure.keepCopy"),
          }),
        },
      );
    },
    // The four automation verbs are closures (`loopSetStatus` and the three beside it) rather than
    // bodies here, because the `created` handler runs a draft's command through the same functions.
    setLoopStatus: loopSetStatus,
    setGoal: goalSet,
    setGoalStatus: goalSetStatus,
    setLoop: loopSet,
    recheckSession(sessionId) {
      reportDelivery(sessionsApi.list(), { sessionId, failure: () => ({ sessionId, what: translate("session.sessionPanel.occupiedRetry") }) });
    },
    attach(sessionId) {
      reopenTranscript(sessionId);
      attachContexts.set(sessionId, store.getState().active.contextId);
      attachCounts.set(sessionId, (attachCounts.get(sessionId) ?? 0) + 1);
      // Opened now: most recently viewed for the history budget, and its history read in the
      // background so the Summary's plan does not depend on the reader scrolling to the top.
      store.getState().setHistoryOpen(sessionId, true);
      store.getState().touchHistory(sessionId);
      queueHistory(sessionId);
      /*
        A cached conversation is the only thing that can fill this pane while the relay is down: the
        attach below has no transport to reach that machine on, so no transcript will ever arrive.
        Declines unless the pane is empty and the relay really is unreachable.
      */
      seedCachedTranscript(sessionId);
      // `resumeSeq`, not 0: a panel that mounts while the connection is down attaches for real
      // only on the next connect, and by then the store may already hold part of the transcript.
      if (!attachOnce(sessionId)) {
        // Nothing carried it, so this session is one the next live connection has to catch up.
        pendingResume.add(sessionId);
      }
    },
    detach(sessionId) {
      const remaining = (attachCounts.get(sessionId) ?? 0) - 1;
      if (remaining > 0) {
        // Another pane is still reading this session: `session.detach` is per *connection*, so
        // sending it here would stop the daemon feeding the panel that stayed open.
        attachCounts.set(sessionId, remaining);
        return;
      }
      attachCounts.delete(sessionId);
      clearPrefetchedRoundsForSession(sessionId);
      // Drain the final burst and start the saved preview write before releasing its source arrays.
      flushSessionEvents();
      const contextId = attachContexts.get(sessionId) ?? store.getState().active.contextId;
      attachContexts.delete(sessionId);
      writeTranscript(sessionId, contextId);
      const timerKey = `${contextId}\u0000${sessionId}`;
      const timer = transcriptTimers.get(timerKey);
      if (timer !== undefined) clearTimeout(timer);
      transcriptTimers.delete(timerKey);
      const machineId = store.getState().contexts.get(contextId)?.sessions.get(sessionId)?.machineId;
      transcriptViews.delete(`${timerKey}\u0000${machineId}`);
      transcriptLifetimes.set(transcriptKey(contextId, sessionId), { closed: true });
      historyInFlight.delete(sessionId);
      store.getState().releaseTranscript(sessionId, contextId);
      pendingResume.delete(sessionId);
      dropHistory(sessionId);
      store.getState().setHistoryOpen(sessionId, false);
      sessionsApi.detach(sessionId);
      // A closed chat's history is now evictable, which may be the room a chat still open was
      // refused for (`historyRoomLeft`): offer the open ones their turn again. `queueHistory` skips
      // any with nothing left to read, so this is a no-op for the usual case.
      for (const open of attachCounts.keys()) queueHistory(open);
    },
    sendInput,
    removeQueued,
    clearQueued,
    flushQueued,
    steerQueued,
    deferQueued,
    ptyAttach(sessionId, listener) {
      if (disposed) return () => {};
      // Its own engine subscription rather than a shared registry: `engine.onEvent` already
      // multicasts and survives a transport swap, so a per-view handler is the whole mechanism.
      const unsubscribe = engine.onEvent((event) => {
        if (disposed) return;
        if (event.type !== "pty.snapshot" && event.type !== "pty.output") return;
        if (event.sessionId !== sessionId) return;
        listener(event);
      });
      ptySubscriptions.add(unsubscribe);
      ptyAttachCounts.set(sessionId, (ptyAttachCounts.get(sessionId) ?? 0) + 1);
      // A subscribe that could not be delivered is one the next live connection owes us. Attaching
      // while the socket is down is normal: a restored terminal tab mounts before boot connects.
      if (!engine.send({ type: "pty.attach", sessionId })) pendingPtyResume.add(sessionId);
      return () => {
        // Idempotent: React calls an effect's cleanup twice under StrictMode, and a second
        // decrement would take the count below the panes that are still open.
        if (!ptySubscriptions.delete(unsubscribe)) return;
        unsubscribe();
        const remaining = (ptyAttachCounts.get(sessionId) ?? 0) - 1;
        if (remaining > 0) {
          // `pty.detach` is per *connection*, so sending it now would stop the bytes reaching the
          // terminal pane that stayed open.
          ptyAttachCounts.set(sessionId, remaining);
          return;
        }
        ptyAttachCounts.delete(sessionId);
        pendingPtyResume.delete(sessionId);
        engine.send({ type: "pty.detach", sessionId });
      };
    },
    ptyResync(sessionId) {
      if (!engine.send({ type: "pty.attach", sessionId })) pendingPtyResume.add(sessionId);
    },
    sendPtyInput(sessionId, dataB64) {
      send(
        { type: "pty.input", sessionId, dataB64 },
        // No draft: these are keystrokes, and the terminal has not echoed them (the echo comes back
        // from the PTY), so there is no text of the user's to hand back. What matters is that a
        // keystroke which reached nothing does not look like one that was typed.
        { sessionId, failure: () => ({ sessionId, what: translate("spawn.sendFailure.keystrokes") }) },
      );
    },
    resizePty(sessionId, cols, rows) {
      // No `send(..., { failure })` wrapper, unlike `sendPtyInput`. A keystroke that reached nothing
      // has to be told about because the user typed it and it is gone; a resize that reached nothing
      // leaves the screen exactly as it was, and a notice per `ResizeObserver` tick would be noise
      // about something nobody did on purpose.
      engine.send({ type: "pty.resize", sessionId, cols, rows });
    },
    enterPtyMode(sessionId, size) {
      send(
        {
          type: "session.rebind",
          sessionId,
          to: {
            mode: "pty",
            // **Omitted when the caller names none**, rather than defaulted to 80x24 here. The daemon
            // has the same default and applies it to the child it starts, so sending it changed
            // nothing - and now that the terminal fits the pane a moment later, a size on this message
            // is a claim about a rectangle the caller has not measured. The one caller that names a
            // size is a caller that genuinely knows one.
            ...(size === undefined ? {} : { cols: size.cols, rows: size.rows }),
          },
          acceptTier: "T1",
          // Deliberately not `interrupt`: §4.2 makes a rebind require idle, and interrupting a turn
          // the agent is in the middle of is a second destructive act that needs its own consent.
          // The daemon refuses with a reason, which the transcript shows.
          interrupt: false,
        },
        // The terminal tab opens on the click, not on the answer, so a rebind that never left leaves
        // a pane sitting on "Waiting for the terminal..." for a session that was never asked to
        // restart. `TerminalView` renders this notice, which is what turns that wait into a reason.
        { sessionId, failure: () => ({ sessionId, what: translate("spawn.sendFailure.terminalSwitch") }) },
      );
    },
    interrupt(sessionId) {
      const { userId } = store.getState();
      send(
        { type: "session.interrupt", sessionId, userId },
        // A stop that never left has to say so. Silence reads as a stop the daemon ignored, and the
        // next thing the user does about that is press it again — or give up and kill the session.
        { sessionId, failure: () => ({ sessionId, what: translate("spawn.sendFailure.stop") }) },
      );
    },
    stopSubagent(sessionId, subagentId) {
      const { userId } = store.getState();
      send(
        { type: "session.subagent.stop", sessionId, userId, subagentId },
        { sessionId, failure: () => ({ sessionId, what: translate("spawn.sendFailure.stop") }) },
      );
    },
    backgroundSubagent(sessionId, toolCallId) {
      const { userId } = store.getState();
      send(
        { type: "session.subagent.background", sessionId, userId, toolCallId },
        { sessionId, failure: () => ({ sessionId, what: translate("spawn.sendFailure.stop") }) },
      );
    },
    sendSubagentInput(sessionId, subagentId, text) {
      const { userId } = store.getState();
      send(
        { type: "session.subagent.input", sessionId, userId, subagentId, text },
        { sessionId, failure: () => ({ sessionId, what: translate("spawn.sendFailure.message"), draft: text }) },
      );
    },
    grantSessionPeer(sessionId, targetSessionId, access) {
      const { userId } = store.getState();
      send(
        { type: "session.peer.grant", sessionId, targetSessionId, userId, access },
        { sessionId, failure: () => ({ sessionId, what: "session.peer.grant" }) },
      );
    },
    revokeSessionPeer(sessionId, targetSessionId) {
      const { userId } = store.getState();
      send(
        { type: "session.peer.revoke", sessionId, targetSessionId, userId },
        { sessionId, failure: () => ({ sessionId, what: "session.peer.revoke" }) },
      );
    },
    sendSessionPeer(sessionId, targetSessionId, text, options) {
      return askPeerSend(sessionId, targetSessionId, text, options);
    },
    contextControl(sessionId, action) { return askContext(sessionId, action); },
    refreshMcp(sessionId) {
      const { userId } = store.getState();
      send(
        { type: "session.mcp.refresh", sessionId, userId },
        // A refresh that never left has to say so. The roster is unchanged either way, so silence
        // is indistinguishable from a vendor that answered with the same list — which is exactly
        // the ambiguity the control exists to remove.
        { sessionId, failure: () => ({ sessionId, what: translate("spawn.sendFailure.mcpRefresh") }) },
      );
    },
    restartAgent(sessionId) {
      send(
        {
          type: "session.rebind",
          sessionId,
          // Nothing but the restart: every other field of a target describes a difference, and this
          // asks for the binding it already has, started again.
          to: { restart: true },
          acceptTier: "T1",
          // See the interface: a rebind requires idle, and interrupting a turn is a second
          // destructive act with its own consent. The daemon's refusal reaches the transcript.
          interrupt: false,
        },
        { sessionId, failure: () => ({ sessionId, what: translate("spawn.sendFailure.restart") }) },
      );
    },
    switchProvider(sessionId, profileId) {
      send(
        {
          type: "session.rebind",
          sessionId,
          to: { profileId },
          acceptTier: "T1",
          interrupt: false,
        },
        { sessionId, failure: () => ({ sessionId, what: translate("spawn.sendFailure.restart") }) },
      );
    },
    setPermissionMode(sessionId, mode) {
      const { userId } = store.getState();
      send(
        // `userId` travels, unlike `session.setModel`'s: an auto-allowed request is recorded against
        // whoever switched the gate off, so the daemon needs a name to put in the ledger rather
        // than only a connection to attribute to.
        { type: "session.setPermissionMode", sessionId, userId, mode },
        // A switch that never left is the dangerous one, exactly as for the model: the pill would
        // sit on the old mode while the reader believed they had changed it — and in this control
        // half the failures are refusals the daemon means, so the notice is how they get read.
        {
          sessionId,
          failure: () => ({ sessionId, what: translate("spawn.sendFailure.permissionMode") }),
        },
      );
    },
    setModel(sessionId, model) {
      send(
        // No `userId`: `SessionSetModel` carries none. The daemon attributes the command to the
        // connection it arrived on, which is also how it knows whether the sender is an observer -
        // a field here would be a claim the daemon does not consult.
        { type: "session.setModel", sessionId, model },
        // A switch that never left is the one failure the transcript cannot report, and it is the
        // dangerous one: the picker would sit on the new model while every following prompt ran on
        // the old, which is the silent-wrong-model shape #149 C6 already cost us once.
        { sessionId, failure: () => ({ sessionId, what: translate("spawn.sendFailure.modelSwitch") }) },
      );
    },
    rebindModel(sessionId, model) {
      send(
        {
          type: "session.rebind",
          sessionId,
          to: { model },
          acceptTier: "T1",
          interrupt: false,
        },
        { sessionId, failure: () => ({ sessionId, what: translate("spawn.sendFailure.modelSwitch") }) },
      );
    },
    decide(sessionId, requestId, decision) {
      const { userId } = store.getState();
      send(
        { type: "permission.decision", sessionId, requestId, userId, decision, scope: "once" },
        { sessionId, failure: () => ({ sessionId, what: translate("spawn.sendFailure.decision", { decision }) }) },
      );
    },
    answerQuestion(sessionId, requestId, answer) {
      const { userId } = store.getState();
      send(
        {
          type: "question.answer",
          sessionId,
          requestId,
          userId,
          outcome: answer.outcome,
          answers: answer.answers,
          ...(answer.notes === undefined ? {} : { notes: answer.notes }),
        },
        {
          sessionId,
          failure: () => ({
            sessionId,
            what: translate(
              answer.outcome === "skipped"
                ? "spawn.sendFailure.questionSkip"
                : "spawn.sendFailure.questionAnswer",
            ),
          }),
        },
      );
    },
    takeover(sessionId, force = false, kill = false) {
      const { userId } = store.getState();
      const stopping = store.getState().sessions.get(sessionId)?.state === "occupied";
      if (stopping && store.getState().takeoverStops.get(sessionId)?.pending !== undefined) return;
      const clientMsgId = `${userId}-${++msgCounter}`;
      // Best-effort follow: selects/attaches the next session created (shared with spawn). Not
      // correlated to this exact takeover - see plan out-of-scope.
      selectOnNextCreate = true;
      // `force` travels only from a confirmation the user actually gave. It is what lets the daemon
      // refuse to take an unexpired lease out of somebody's hands on a single click, and passing it
      // unconditionally here would defeat that refusal from the one side that must not.
      // A take-over that never left asked for nothing, so its focus request must not outlive it:
      // left armed, the next session created by *anybody* - a mirror found on disk, a colleague's
      // spawn over the relay - would take the window this one asked for.
      // Recorded before the send: a synchronous transport can answer inside it.
      if (stopping) {
        setTakeoverStop(sessionId, { ...store.getState().takeoverStops.get(sessionId), pending: { clientMsgId, kill } });
        takeoverStopTimers.set(sessionId, setTimeout(() => {
          takeoverStopTimers.delete(sessionId);
          const stop = store.getState().takeoverStops.get(sessionId);
          if (stop?.pending?.clientMsgId === clientMsgId) setTakeoverStop(sessionId, { ...stop, pending: undefined });
        }, TAKEOVER_STOP_TIMEOUT_MS));
      }
      if (!send(
        { type: "session.takeover", sessionId, userId, force, kill, clientMsgId },
        { sessionId, failure: () => ({ sessionId, what: translate("spawn.sendFailure.takeOver") }) },
      )) {
        selectOnNextCreate = false;
        if (stopping) setTakeoverStop(sessionId, { ...store.getState().takeoverStops.get(sessionId), pending: undefined });
      }
    },
    grantRole(sessionId, userId, role) {
      send(
        { type: "role.grant", sessionId, userId, role },
        // Named, because the control snaps back to the role the store still holds: without the name
        // an owner cannot tell which of several viewers the failed change was for.
        { sessionId, failure: () => ({ sessionId, what: translate("spawn.sendFailure.roleChange", { userId }) }) },
      );
    },
    acquireTurn(sessionId) {
      send(
        { type: "turn.acquire", sessionId },
        { sessionId, failure: () => ({ sessionId, what: translate("spawn.sendFailure.keyboardRequest") }) },
      );
    },
    releaseTurn(sessionId) {
      send(
        { type: "turn.release", sessionId },
        { sessionId, failure: () => ({ sessionId, what: translate("spawn.sendFailure.keyboardRelease") }) },
      );
    },
    addProject(machineId, path) {
      sendProjectCommand({ type: "project.add", machineId, path }, "The project was not added");
    },
    removeProject(projectId) {
      sendProjectCommand({ type: "project.remove", projectId }, "The project was not removed");
    },
    removeDaemonProject(projectId) {
      if (disposed) return Promise.reject(disposedRequestError());
      /*
        Already asked: wait on the same answer rather than send a second remove the daemon would
        refuse as an unknown project once the first lands. One shared promise, so every way the
        first settles -- broadcast, refusal, deadline, the machine leaving -- settles them all.
      */
      const existing = removeWaits.get(projectId);
      if (existing !== undefined) return existing;
      const machineId = store.getState().projects.get(projectId)?.machineId ?? "";
      const wait = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRemove.delete(projectId);
          reject(new Error(`project.remove timeout: ${projectId}`));
        }, fsTimeoutMs);
        pendingRemove.set(projectId, { resolve, reject, timer, machineId });
        if (!sendProjectCommand({ type: "project.remove", projectId }, "The project was not removed")) {
          pendingRemove.delete(projectId);
          clearTimeout(timer);
          reject(new Error(`project.remove was not sent: no connection to this machine (${projectId})`));
        }
      });
      const shared = wait.finally(() => { removeWaits.delete(projectId); });
      removeWaits.set(projectId, shared);
      return shared;
    },
    reconnectProject(projectId) {
      // The one button offered for an unhealthy project. A press of it that reached nothing is the
      // most misleading silence of the set: the reader concludes the reconnect was attempted and
      // failed, i.e. that the *project* is beyond help, rather than that their click went nowhere.
      sendProjectCommand({ type: "project.reconnect", projectId }, "The project was not reconnected");
    },
    listProjects() {
      engine.send({ type: "project.list" });
    },
    listWorktrees(projectId, opts) {
      engine.send({ type: "worktree.list", projectId, ...(opts?.sizes === true ? { sizes: true } : {}) });
    },
    createWorktree(projectId, ref, base) {
      return new Promise((resolve, reject) => {
        const requestId = nextRequestId();
        // No machine argument, and none is needed: `MultiMachineTransport` routes `worktree.create`
        // by `projectId` and `worktree.remove` by `worktreeId`, so the command reaches the daemon
        // that owns the project and cannot be addressed to the wrong one from here.
        const timer = setTimeout(() => {
          pendingWorktree.delete(requestId);
          reject(new Error(`worktree.create timeout: ${ref}`));
        }, worktreeTimeoutMs);
        pendingWorktree.set(requestId, { resolve, reject, timer, machineId: worktreeMachine(projectId, undefined) });
        // Spread, never an explicit `undefined`: it would serialise as `null`, which the daemon's
        // `.optional()` refuses.
        if (!engine.send({ type: "worktree.create", projectId, ref, requestId, ...(base === undefined ? {} : { base }) })) {
          pendingWorktree.delete(requestId);
          clearTimeout(timer);
          reject(new Error(`worktree.create was not sent: no connection to this machine (${ref})`));
        }
      });
    },
    removeWorktree(worktreeId, deleteRef, force, opts) {
      return new Promise((resolve, reject) => {
        const requestId = nextRequestId();
        const timer = setTimeout(() => {
          pendingWorktree.delete(requestId);
          reject(new Error(`worktree.remove timeout: ${worktreeId}`));
        }, worktreeTimeoutMs);
        pendingWorktree.set(requestId, { resolve, reject, timer, machineId: worktreeMachine(undefined, worktreeId) });
        if (!engine.send({
          type: "worktree.remove",
          worktreeId,
          requestId,
          ...(deleteRef === undefined ? {} : { deleteRef }),
          ...(force === undefined ? {} : { force }),
          // The cleanup's removal (#1385): the daemon re-judges idleness now and refuses otherwise.
          ...(opts?.onlyIfIdle === true ? { onlyIfIdle: true } : {}),
        })) {
          pendingWorktree.delete(requestId);
          clearTimeout(timer);
          // The common case on a machine whose worktrees have not been listed: `worktree.remove`
          // routes by the id the daemon gave in a listing, so a row from a stale list cannot be
          // addressed. Said plainly rather than left to time out.
          reject(new Error(`worktree.remove was not sent: no connection to this machine (${worktreeId})`));
        }
      });
    },
    mergeWorktree(worktreeId, into) {
      sendProjectCommand(
        into ? { type: "worktree.merge", worktreeId, into } : { type: "worktree.merge", worktreeId },
        "The worktree was not merged",
      );
    },
    openReview(worktreeId) {
      sendProjectCommand({ type: "worktree.openReview", worktreeId }, "The review was not opened");
    },
    browseRoots(machineId, opts = {}) {
      return fsClient.roots(machineId, opts);
    },
    openNative(machineId, path, opts) {
      return fsClient.openNative(machineId, path, opts);
    },
    searchSessions(machineIds, query, opts = {}) {
      return searchClient.searchAll(machineIds, query, opts);
    },
    browseDir(machineId, path, opts = {}) {
      // `stat: false`: a directory picker shows names, and asking the daemon to stat every entry of
      // a directory nobody will read is the N+1 in reverse - paid for nothing.
      return fsClient.listDir(machineId, path, { ...opts, stat: opts.stat ?? false });
    },
    makeDir(machineId, path, opts = {}) {
      return fsClient.mkdir(machineId, path, { ...opts, recursive: opts.recursive ?? true });
    },
    writeFile(machineId, path, bytes, opts = {}) {
      return fsClient.writeFile(machineId, path, bytes, opts);
    },
    addDaemonProject(machineId, path, parentProjectId) {
      return new Promise((resolve, reject) => {
        const requestId = nextRequestId();
        const timer = setTimeout(() => { pendingAdd.delete(requestId); reject(new Error(`project.add timeout: ${path}`)); }, fsTimeoutMs);
        pendingAdd.set(requestId, {
          resolve: (project) => resolve({
            projectId: project.projectId,
            path: project.path,
            // The daemon's answer about filing, so a caller can tell a daemon that filed the folder
            // from one too old to know the field and registered it as a project of its own (#914).
            ...(project.parentProjectId === undefined ? {} : { parentProjectId: project.parentProjectId }),
          }),
          reject,
          timer,
          machineId,
        });
        // Checked, exactly as `askModels` checks it. A frame that never left cannot be answered, so
        // waiting out {@link fsTimeoutMs} to say so leaves the caller with ten seconds of nothing --
        // which is indistinguishable from "selecting a folder did nothing at all".
        // Spread, never `parentProjectId: undefined`: an explicit `undefined` serialises as `null`,
        // which the daemon's `.optional()` refuses.
        const filing = parentProjectId === undefined ? {} : { parentProjectId };
        if (!engine.send({ type: "project.add", machineId, path, requestId, ...filing })) {
          pendingAdd.delete(requestId);
          clearTimeout(timer);
          reject(new Error(`project.add was not sent: no connection to this machine (${path})`));
        }
      });
    },
    readMachineModels(machineId) {
      return askModels(machineId, `machine.models.read ${machineId}`, (requestId) => ({ type: "machine.models.read", machineId, requestId }));
    },
    inspectProject(machineId, path) {
      return new Promise<ProjectInspectResultMsg>((resolve, reject) => {
        const requestId = nextRequestId();
        const timer = setTimeout(() => { pendingProjectInspect.delete(requestId); reject(new Error("Folder inspection timed out. Reopen with an up-to-date daemon.")); }, Math.max(fsTimeoutMs, 30_000));
        pendingProjectInspect.set(requestId, { resolve, reject, timer, machineId });
        if (!engine.send({ type: "project.inspect", machineId, path, requestId })) {
          pendingProjectInspect.delete(requestId); clearTimeout(timer); reject(new Error("No connection to inspect this machine."));
        }
      });
    },
    vetFolders(machineId, paths) {
      return new Promise<FolderVerdictMsg[]>((resolve, reject) => {
        const requestId = nextRequestId();
        const timer = setTimeout(() => {
          pendingVet.delete(requestId);
          reject(new Error(`project.vetFolders ${machineId} timeout`));
        }, fsTimeoutMs);
        pendingVet.set(requestId, { resolve, reject, timer, machineId });
        if (!engine.send({ type: "project.vetFolders", machineId, paths: [...paths], requestId })) {
          pendingVet.delete(requestId);
          clearTimeout(timer);
          reject(new Error(`project.vetFolders ${machineId} was not sent: no connection to this machine`));
        }
      });
    },
    checkMachineEnvironment(machineId) {
      // A check connects to every address it finds and may run `codex doctor`, so it gets longer
      // than a file read.
      return askEnvironment<EnvironmentIssueMsg[]>(machineId, `machine.environment.check ${machineId}`, Math.max(fsTimeoutMs, 120_000),
        (requestId) => ({ type: "machine.environment.check", machineId, requestId }));
    },
    fixMachineEnvironment(machineId, edit, expectedBefore) {
      // Longer than the daemon can take: a fix may re-ask codex which keys it ignores (`codex doctor`,
      // then `codex features list`, 45s each), and a deadline that expired before a write that then
      // succeeded would lose its Undo.
      return askEnvironment<MachineEnvironmentFixResultMsg>(machineId, `machine.environment.fix ${machineId}`, Math.max(fsTimeoutMs, 120_000),
        (requestId) => ({ type: "machine.environment.fix", machineId, requestId, edit, expectedBefore }));
    },
    undoMachineEnvironment(machineId, undo) {
      return askEnvironment<MachineEnvironmentFixResultMsg>(machineId, `machine.environment.undo ${machineId}`, Math.max(fsTimeoutMs, 120_000),
        (requestId) => ({ type: "machine.environment.undo", machineId, requestId, undo }));
    },
    readMachineName(machineId) {
      return askName(machineId, `machine.name.read ${machineId}`, (requestId) => ({ type: "machine.name.read", machineId, requestId }));
    },
    writeMachineName(machineId, name, expectedVersion) {
      return askName(machineId, `machine.name.write ${machineId}`, (requestId) => ({
        type: "machine.name.write",
        machineId,
        name,
        requestId,
        // Spread rather than passed as `undefined`, for the reason `writeMachineModels` spreads its
        // own: an explicit `undefined` serialises as `null`, which the daemon's `.min(1).optional()`
        // refuses.
        ...(expectedVersion === undefined ? {} : { expectedVersion }),
      }));
    },
    readMachineNode(machineId) {
      return askNode(machineId, `machine.node.read ${machineId}`, fsTimeoutMs, (requestId) => ({ type: "machine.node.read", machineId, requestId }));
    },
    writeMachineNode(machineId, path, expectedVersion) {
      return askNode(machineId, `machine.node.write ${machineId}`, fsTimeoutMs, (requestId) => ({
        type: "machine.node.write",
        machineId,
        path,
        requestId,
        // Spread for the reason `writeMachineName` spreads its own: an explicit `undefined`
        // serialises as `null`, which the daemon's `.min(1).optional()` refuses.
        ...(expectedVersion === undefined ? {} : { expectedVersion }),
      }));
    },
    readPromptEnhancement(machineId) {
      return askPromptSettings(machineId, `machine.promptEnhancement.read ${machineId}`, (requestId) => ({
        type: "machine.promptEnhancement.read",
        machineId,
        requestId,
      }));
    },
    writePromptEnhancement(machineId, settings, expectedVersion) {
      return askPromptSettings(machineId, `machine.promptEnhancement.write ${machineId}`, (requestId) => ({
        type: "machine.promptEnhancement.write",
        machineId,
        settings,
        requestId,
        // Spread for the reason `writeMachineName` spreads its own: an explicit `undefined`
        // serialises as `null`, which the daemon's `.min(1).optional()` refuses.
        ...(expectedVersion === undefined ? {} : { expectedVersion }),
      }));
    },
    enhancePrompt(machineId, draft, options = {}) {
      return new Promise<PromptEnhanceResultMsg>((resolve, reject) => {
        const requestId = nextRequestId();
        const timer = setTimeout(() => {
          pendingEnhance.delete(requestId);
          reject(new Error("prompt.enhance timeout"));
        }, enhanceTimeoutMs);
        // Aborted before it began: nothing is sent, so nothing is spent.
        if (options.signal?.aborted === true) {
          clearTimeout(timer);
          resolve({ type: "prompt.enhance.result", machineId, requestId, outcome: "cancelled" });
          return;
        }
        pendingEnhance.set(requestId, { resolve, reject, timer, machineId });
        const sent = engine.send({
          type: "prompt.enhance",
          machineId,
          requestId,
          draft,
          ...(options.purpose === undefined ? {} : { purpose: options.purpose }),
          ...(options.expectedSettingsVersion === undefined ? {} : { expectedSettingsVersion: options.expectedSettingsVersion }),
          ...(options.context === undefined ? {} : { context: options.context }),
        });
        if (!sent) {
          pendingEnhance.delete(requestId);
          clearTimeout(timer);
          reject(new Error("prompt.enhance was not sent: no connection to this machine"));
          return;
        }
        /*
          **Cancel answers at once.** The daemon also answers `cancelled`, but only after its reply
          crosses back; the reader pressed Cancel and is owed the draft back now. The entry is
          removed first, so the daemon's own `cancelled` -- or an answer that crossed the cancel on
          the wire -- finds nothing and is dropped rather than overwriting the restored draft.
        */
        options.signal?.addEventListener(
          "abort",
          () => {
            if (!pendingEnhance.delete(requestId)) return;
            clearTimeout(timer);
            engine.send({ type: "prompt.enhance.cancel", machineId, requestId });
            resolve({ type: "prompt.enhance.result", machineId, requestId, outcome: "cancelled" });
          },
          { once: true },
        );
      });
    },
    restartMachineCodexDaemon(machineId) {
      return new Promise<void>((resolve, reject) => {
        const requestId = nextRequestId();
        // The daemon gives its CLI 30 seconds; leave room for transport on either side.
        const timer = setTimeout(() => {
          pendingCodexDaemon.delete(requestId);
          reject(new Error(`machine.codexDaemon.restart ${machineId} timeout`));
        }, 40_000);
        pendingCodexDaemon.set(requestId, { resolve, reject, timer, machineId });
        if (!engine.send({ type: "machine.codexDaemon.restart", machineId, requestId })) {
          failCodexDaemon(requestId, "the restart was not sent: no connection to this machine");
        }
      });
    },
    planProviderCliUpdate(machineId, vendor) {
      return new Promise<MachineProviderCliPlanMsg>((resolve, reject) => {
        const requestId = nextRequestId();
        const timer = setTimeout(() => {
          pendingCliPlan.delete(requestId);
          reject(new Error(`machine.providerCli.plan ${machineId} timeout`));
        }, 15_000);
        pendingCliPlan.set(requestId, { resolve, reject, timer, machineId });
        if (!engine.send({ type: "machine.providerCli.plan", machineId, requestId, vendor })) {
          failCli(requestId, "the request was not sent: no connection to this machine");
        }
      });
    },
    updateProviderCli(machineId, plan, onOutput) {
      let requestId = "";
      const settled = new Promise<MachineProviderCliUpdatedMsg>((resolve, reject) => {
        requestId = nextRequestId();
        if (onOutput !== undefined) cliOutputSinks.set(requestId, onOutput);
        // The daemon gives the vendor's updater ten minutes (it downloads a release), plus the
        // seconds it spends closing processes; leave room for transport on either side.
        const timer = setTimeout(() => {
          pendingCliUpdate.delete(requestId);
          reject(new Error(`machine.providerCli.update ${machineId} timeout`));
        }, 630_000);
        pendingCliUpdate.set(requestId, { resolve, reject, timer, machineId });
        const { vendor, command, processes, sessionIds } = plan;
        if (!engine.send({ type: "machine.providerCli.update", machineId, requestId, vendor, command, processes, sessionIds })) {
          failCli(requestId, "the update was not sent: no connection to this machine");
        }
      });
      // However it settles -- answer, refusal, timeout, a machine leaving -- the sink goes with it.
      return settled.finally(() => cliOutputSinks.delete(requestId));
    },
    installMachineNode(machineId) {
      return askNode(machineId, `machine.node.install ${machineId}`, installTimeoutMs, (requestId) => ({ type: "machine.node.install", machineId, requestId }));
    },
    readMachineComputerUse(machineId) {
      return askComputerUse(machineId, `machine.computerUse.read ${machineId}`, fsTimeoutMs, (requestId) => ({ type: "machine.computerUse.read", machineId, requestId }));
    },
    writeMachineComputerUse(machineId, enabled) {
      return askComputerUse(machineId, `machine.computerUse.write ${machineId}`, fsTimeoutMs, (requestId) => ({ type: "machine.computerUse.write", machineId, enabled, requestId }));
    },
    installMachineComputerUse(machineId) {
      return askComputerUse(machineId, `machine.computerUse.install ${machineId}`, installTimeoutMs, (requestId) => ({ type: "machine.computerUse.install", machineId, requestId }));
    },
    grantMachineComputerUse(machineId) {
      return askComputerUse(machineId, `machine.computerUse.grant ${machineId}`, fsTimeoutMs, (requestId) => ({ type: "machine.computerUse.grant", machineId, requestId }));
    },
    refreshMachineModels(machineId, vendor) {
      return askModels(
        machineId,
        `machine.models.refresh ${machineId}`,
        (requestId) => ({ type: "machine.models.refresh", machineId, requestId, ...(vendor ? { vendor } : {}) }),
        modelRefreshTimeoutMs,
      );
    },
    writeMachineModels(machineId, vendor, models, expectedVersion, defaultModel) {
      // Copied rather than passed through, because the command is validated as a mutable array and
      // the caller's list is `readonly` by signature -- and because a caller must not be able to
      // change what was sent after the frame is queued.
      return askModels(
        machineId,
        `machine.models.write ${machineId}`,
        (requestId) => ({
          type: "machine.models.write",
          machineId,
          vendor,
          /*
            **Both fields, always, and they are the same list.**

            `ids` is what a daemon older than the `models` field reads, and it is still required by
            the command — so sending only `models` would be a write that such a daemon parses as
            "remove every custom model". Deriving it here rather than asking the caller for two
            lists is what stops the two ever disagreeing; see `MachineModelsWriteCmd.models`.
          */
          ids: models.map((model) => model.id),
          models: models.map((model) => ({
            id: model.id,
            // Spread for the reason `expectedVersion` is below: the field is `.optional()`, and a
            // transport that serialises `undefined` as `null` would fail the daemon's parse rather
            // than mean "no name".
            ...(model.name === undefined ? {} : { name: model.name }),
          })),
          // Spread rather than always-present: the field is `.optional()` on the command, and
          // sending `expectedVersion: undefined` through a transport that serialises `undefined` as
          // `null` would fail the daemon's parse rather than mean "no token".
          ...(expectedVersion === undefined ? {} : { expectedVersion }),
          // Spread for the same reason and with a second one on top: absent is a *meaning* here
          // ("keep the stored default"), so `defaultModel: null` on the wire would not merely fail
          // the parse, it would be the wrong request even if it parsed. `""` is deliberately not
          // caught by this guard — clearing is what an empty string is for.
          ...(defaultModel === undefined ? {} : { defaultModel }),
          requestId,
        }),
      );
    },
    readMachineProviderAccounts(machineId) {
      return askProviderAccounts(machineId, (requestId) => ({ type: "machine.providerAccounts.read", machineId, requestId }));
    },
    createMachineProviderAccount(machineId, vendor, name) {
      return askProviderAccounts(machineId, (requestId) => ({ type: "machine.providerAccounts.create", machineId, requestId, vendor, name }));
    },
    selectMachineProviderAccount(machineId, vendor, accountId) {
      return askProviderAccounts(machineId, (requestId) => ({ type: "machine.providerAccounts.select", machineId, requestId, vendor, ...(accountId === undefined ? {} : { accountId }) }));
    },
    retireMachineProviderAccount(machineId, vendor, accountId) {
      return askProviderAccounts(machineId, (requestId) => ({ type: "machine.providerAccounts.retire", machineId, requestId, vendor, accountId }));
    },
    refreshMachineProviderAccountQuota(machineId, vendor, accountId) {
      return askProviderAccounts(machineId, (requestId) => ({ type: "machine.providerAccounts.quota", machineId, requestId, vendor, accountId }));
    },
    readMachineProviders(machineId) {
      return askProviders(machineId, `machine.providers.read ${machineId}`, (requestId) => ({
        type: "machine.providers.read",
        machineId,
        requestId,
      }));
    },
    probeMachineProviders(machineId, options) {
      return askProviders(
        machineId,
        `machine.providers.probe ${machineId}`,
        (requestId) => ({
          type: "machine.providers.probe",
          machineId,
          // Spread rather than always-present, for the reason every other optional field here is:
          // absent is a *meaning* on this command ("every vendor the machine can launch"), so a
          // transport that serialises `undefined` as `null` would fail the daemon's parse rather
          // than express it. Copied for the reason `writeMachineProviders` copies its profiles.
          ...(options?.vendors === undefined ? {} : { vendors: [...options.vendors] }),
          ...(options?.force === undefined ? {} : { force: options.force }),
          requestId,
        }),
        providerProbeTimeoutMs,
      );
    },
    writeMachineProviders(machineId, vendor, config, expectedVersion) {
      return askProviders(machineId, `machine.providers.write ${machineId}`, (requestId) => ({
        type: "machine.providers.write",
        machineId,
        vendor,
        mode: config.mode,
        ...(config.activeProfileId === undefined ? {} : { activeProfileId: config.activeProfileId }),
        // Spread rather than always-present, for the reason `writeMachineModels` spreads its own:
        // the field is `.optional()`, and a transport that serialises `undefined` as `null` would
        // fail the daemon's parse rather than mean "no token".
        ...(expectedVersion === undefined ? {} : { expectedVersion }),
        // Copied, for the reason `writeMachineModels` copies its ids: the command is validated as a
        // mutable array, and a caller must not be able to change what was sent after it is queued.
        // **Including the nested `models`**, which a spread does not reach — an independent review
        // caught the shallow version promising a stability it did not have.
        profiles: config.profiles.map((profile) => ({ ...profile, models: [...profile.models] })),
        requestId,
      }));
    },
    writeMachineProviderProgressSummaries(machineId, vendor, enabled) {
      return askProviders(machineId, `machine.providers.progressSummaries.write ${machineId}`, (requestId) => ({
        type: "machine.providers.progressSummaries.write",
        machineId,
        vendor,
        enabled,
        requestId,
      }));
    },
    writeMachineProviderExecutable(machineId, vendor, choice, expectedVersion) {
      return askProviders(machineId, `machine.providers.executable.write ${machineId}`, (requestId) => ({
        type: "machine.providers.executable.write",
        machineId,
        vendor,
        method: choice.method,
        // Spread for the reason every optional field on these commands is: absent means "keep the
        // stored path", and a transport that serialised `undefined` as `null` would fail the parse.
        ...(choice.path === undefined ? {} : { path: choice.path }),
        ...(expectedVersion === undefined ? {} : { expectedVersion }),
        requestId,
      }));
    },
    listCommands(machineId, vendor, cwd) {
      return askCommands(machineId, vendor, cwd);
    },
    readMachinePlugins(machineId) {
      if (!machinePluginsReachable(machineId)) {
        return Promise.reject(new Error(`no connection to ${machineId} yet`));
      }
      // Through the shared path rather than straight to `askPlugins`: a Settings page opened while
      // the automatic read is still on the wire settles with *that* request instead of issuing a
      // second command for the same answer. A roster already `known`, or one that `failed`, is still
      // re-read here - Settings asking again is a refresh and has to reach the daemon.
      return ensureMachinePlugins(machineId);
    },
    async setMachineSkillEnabled(machineId, pluginId, skill, enabled, options) {
      // An old daemon ignores unknown optional fields. Never let it interpret this as a plugin toggle.
      const snapshot = await ensureMachinePlugins(machineId);
      if (options?.stillWanted?.() === false) throw new Error("The skill-control connection changed.");
      const plugin = snapshot.plugins.find(item => item.manifest.id === pluginId);
      if (!plugin?.agentSkills?.some(item => item.name === skill)) throw new Error("This daemon does not support individual control of that packaged skill.");
      return askPlugins(machineId, `machine.plugins.setEnabled ${machineId}`, requestId => ({
        type: "machine.plugins.setEnabled", machineId, pluginId, skill, enabled, requestId,
      }));
    },
    setMachinePluginEnabled(machineId, pluginId, enabled, answering) {
      if (!machinePluginsReachable(machineId)) {
        return Promise.reject(new Error(`no connection to ${machineId} yet`));
      }
      return askPlugins(machineId, `machine.plugins.setEnabled ${machineId}`, (requestId) => ({
        type: "machine.plugins.setEnabled",
        machineId,
        pluginId,
        enabled,
        // Spread rather than always-present: the field is `.optional()`, and a transport that
        // serialised `undefined` as `null` would fail the daemon's parse.
        ...(answering === undefined ? {} : { answering }),
        requestId,
      }));
    },
    installMachinePlugin(machineId, source) {
      if (!machinePluginsReachable(machineId)) {
        return Promise.reject(new Error(`no connection to ${machineId} yet`));
      }
      return askPlugins(
        machineId,
        `machine.plugins.install ${machineId}`,
        (requestId) => ({ type: "machine.plugins.install", machineId, source, requestId }),
        // The one caller that widens the deadline: a URL install downloads on the daemon's link and
        // then unpacks, and `fsTimeoutMs` would reject a healthy install as a timeout.
        installTimeoutMs,
      );
    },
    uninstallMachinePlugin(machineId, target) {
      if (!machinePluginsReachable(machineId)) {
        return Promise.reject(new Error(`no connection to ${machineId} yet`));
      }
      return askPlugins(machineId, `machine.plugins.uninstall ${machineId}`, (requestId) => ({
        type: "machine.plugins.uninstall",
        machineId,
        // Spread rather than always-present, for the reason `writeMachineModels` spreads its own: the
        // fields are `.optional()`, a transport that serialises `undefined` as `null` would fail the
        // daemon's parse -- and here it would also break the command's one cross-field rule, which is
        // that *exactly one* of the two is named (`validateUninstall`).
        ...("pluginId" in target ? { pluginId: target.pluginId } : { directory: target.directory }),
        requestId,
      }));
    },
    readPluginConfig(machineId, pluginId) {
      if (!machinePluginsReachable(machineId)) {
        return Promise.reject(new Error(`no connection to ${machineId} yet`));
      }
      return askPluginConfig(machineId, pluginId, `machine.plugins.config.read ${machineId}`, (requestId) => ({
        type: "machine.plugins.config.read",
        machineId,
        pluginId,
        requestId,
      }));
    },
    writePluginConfig(machineId, pluginId, values, secrets) {
      if (!machinePluginsReachable(machineId)) {
        return Promise.reject(new Error(`no connection to ${machineId} yet`));
      }
      return askPluginConfig(machineId, pluginId, `machine.plugins.config.write ${machineId}`, (requestId) => ({
        type: "machine.plugins.config.write",
        machineId,
        pluginId,
        values: { ...values },
        ...(secrets === undefined ? {} : { secrets: { ...secrets } }),
        requestId,
      }));
    },
    discoverProviderModels(machineId, vendor, profileId) {
      return new Promise<DiscoveredProviderModels>((resolve, reject) => {
        const requestId = nextRequestId();
        const what = `machine.providers.discover ${machineId}`;
        /*
          **The daemon's own budget plus a margin, not `fsTimeoutMs`.**

          `cadred::discovery::DISCOVERY_TIMEOUT` gives the endpoint ten seconds and then answers
          with a sentence naming the wait. A client deadline shorter than that would report a
          *client* timeout for a case the machine was about to explain properly, so this one is
          longer on purpose and only fires when the daemon itself has gone quiet.
        */
        const timer = setTimeout(() => {
          pendingDiscovery.delete(requestId);
          reject(new Error(`${what} timeout`));
        }, discoveryTimeoutMs);
        pendingDiscovery.set(requestId, { resolve, reject, timer, machineId });
        const sent = engine.send({
          type: "machine.providers.discover",
          machineId,
          vendor,
          profileId,
          requestId,
        });
        if (!sent) {
          pendingDiscovery.delete(requestId);
          clearTimeout(timer);
          reject(new Error(`${what} was not sent: no connection to this machine`));
        }
      });
    },
    loadOlderHistory(sessionId, options) {
      /*
        **One page per session in flight, shared by everybody who asks.** The background reader and a
        reader scrolling to the top both page through the same cursor, and two requests sent from the
        same cursor fetch the same window twice. The second caller is handed the first one's answer.
      */
      const running = historyInFlight.get(sessionId);
      if (running !== undefined) return running;
      const request = requestOlderHistory().finally(() => {
        if (historyInFlight.get(sessionId) === request) historyInFlight.delete(sessionId);
      });
      historyInFlight.set(sessionId, request);
      return request;

      function requestOlderHistory(): Promise<{ fetched: number; hasMore: boolean }> {
        const state = store.getState();
        let held = state.history.get(sessionId);
        // An evicted session asked for again starts over from the newest window. See `touchHistory`.
        if (held?.evicted === true) {
          state.touchHistory(sessionId);
          held = store.getState().history.get(sessionId);
        }
        // The start of the conversation has already been reached, so there is nothing to ask for and
        // asking would cost a round trip to be told so again. `hasMore` can only be false here once a
        // page has said so; a session with no page yet has no entry at all.
        if (held !== undefined && !held.hasMore) {
          return Promise.resolve({ fetched: 0, hasMore: false });
        }
        // The per-session memory budget was reached: the *background* reader holds no more of this
        // session's history. A reader scrolling up is still answered — the budget bounds what is
        // read without anybody asking, not how far a person may scroll. See `historyBudget.ts`.
        if (held?.capped === true && options?.background === true) {
          return Promise.resolve({ fetched: 0, hasMore: true });
        }
        const machineId = state.sessions.get(sessionId)?.machineId;
        // The context and the cursor this page is asked for in: a reply is applied to *them*, not
        // to whichever context is active when it lands. See `applyHistoryPage`'s `before`.
        const contextId = store.getState().active.contextId;
        const key = transcriptKey(contextId, sessionId);
        const lifetime = transcriptLifetimes.get(key);
        const before = held?.cursor;
        if (machineId === undefined) {
          return Promise.reject(new Error(`session.history: no machine is known for ${sessionId}`));
        }
        return new Promise<{ fetched: number; hasMore: boolean }>((resolve, reject) => {
          const requestId = nextRequestId();
          const what = `session.history ${sessionId}`;
          const timer = setTimeout(() => {
            pendingHistory.delete(requestId);
            reject(new Error(`${what} timeout`));
          }, fsTimeoutMs);
          pendingHistory.set(requestId, {
            timer,
            reject,
            machineId,
            resolve: (result) => {
              if (transcriptLifetimes.get(key) !== lifetime || transcriptClosed(sessionId, contextId)) {
                resolve({ fetched: 0, hasMore: true });
                return;
              }
              /*
                Converted to `session.event` frames on the way in, so everything downstream of the
                store -- the transcript converter, the tool pairing, the announcer -- reads one shape.

                `ts` is carried verbatim: it is the stamp the *vendor* wrote, so a page resolved today
                out of a three-week-old transcript is not dated today. That is issue #455 applied to a
                paged read, and it is what leaves the transcript's day separators something to find.
              */
              const events: SessionEventMsg[] = result.events.map((page) => ({
                type: "session.event" as const,
                sessionId,
                seq: page.seq,
                ts: page.ts,
                event: page.event,
              }));
              store.getState().applyHistoryPage(sessionId, {
                events,
                ...(result.cursor === undefined ? {} : { cursor: result.cursor }),
                hasMore: result.hasMore,
                ...(before === undefined ? {} : { before }),
              }, contextId);
              // History is most of what a mirrored conversation's pane shows, so it is what the copy
              // kept for the next first open has to hold. Debounced per session, like every other write.
              scheduleTranscriptWrite(sessionId, contextId);
              resolve({ fetched: events.length, hasMore: result.hasMore });
            },
          });
          const sent = engine.send(sessionsApi.history({
            machineId,
            requestId,
            sessionId,
            // The window bounds are left to the daemon's defaults: the client has no reason to differ
            // yet, and a second place that decides how big a page is would be a second thing to keep
            // in step with the protocol's ceilings.
            ...(held?.cursor === undefined ? {} : { before: held.cursor }),
          }));
          if (!sent) {
            pendingHistory.delete(requestId);
            clearTimeout(timer);
            reject(new Error(`${what} was not sent: no connection to this machine`));
          }
        });
      }
    },
    readTaskOutput(sessionId, taskId, offset) {
      const machineId = store.getState().sessions.get(sessionId)?.machineId;
      if (machineId === undefined) {
        return Promise.reject(new Error(`session.taskOutput: no machine is known for ${sessionId}`));
      }
      return new Promise<{ text: string; offset: number; size: number }>((resolve, reject) => {
        const requestId = nextRequestId();
        const what = `session.taskOutput ${sessionId}/${taskId}`;
        const timer = setTimeout(() => {
          pendingTaskOutput.delete(requestId);
          reject(new Error(`${what} timeout`));
        }, fsTimeoutMs);
        pendingTaskOutput.set(requestId, {
          timer,
          reject,
          machineId,
          resolve: (result) => resolve({ text: result.text, offset: result.offset, size: result.size }),
        });
        const sent = engine.send({
          type: "session.taskOutput",
          machineId,
          requestId,
          sessionId,
          taskId,
          // The byte budget is the daemon's default, for `loadOlderHistory`'s reason.
          ...(offset === undefined ? {} : { offset }),
        });
        if (!sent) {
          pendingTaskOutput.delete(requestId);
          clearTimeout(timer);
          reject(new Error(`${what} was not sent: no connection to this machine`));
        }
      });
    },
    readVcsSummary(sessionId) {
      return askVcs<VcsSummaryResultMsg>(
        sessionId,
        `vcs.summary ${sessionId}`,
        (requestId, machineId) => ({ type: "vcs.summary", machineId, requestId, sessionId }),
        pendingVcsSummary,
      );
    },
    readVcsDiff(sessionId, target, maxBytes) {
      return askVcs<VcsDiffResultMsg>(
        sessionId,
        `vcs.diff ${sessionId} ${target}`,
        (requestId, machineId) => ({
          type: "vcs.diff",
          machineId,
          requestId,
          sessionId,
          target,
          // **Omitted rather than sent as `undefined`.** The field is optional on the wire and an
          // older daemon ignores it either way, but a command carrying an explicit `undefined` is a
          // different object from one that does not carry it — and this is the shape a test
          // compares. Only a caller that named a budget puts one on the wire.
          ...(maxBytes === undefined ? {} : { maxBytes }),
        }),
        pendingVcsDiff,
      );
    },
    readVcsStatus(machineId, root, ignored) {
      const what = `vcs.status ${root}`;
      return new Promise<VcsStatusResult>((resolve, reject) => {
        const requestId = nextRequestId();
        const timer = setTimeout(() => {
          pendingVcsStatus.delete(requestId);
          reject(new Error(`${what} timeout`));
        }, fsTimeoutMs);
        pendingVcsStatus.set(requestId, { timer, reject, machineId, resolve });
        const sent = engine.send({ type: "vcs.status", requestId, machineId, root, ...(ignored ? { ignored } : {}) });
        if (!sent) {
          pendingVcsStatus.delete(requestId);
          clearTimeout(timer);
          reject(new Error(`${what} was not sent: no connection to this machine`));
        }
      });
    },
    readVcsRemote(sessionId) {
      return askVcs<VcsRemoteResultMsg>(
        sessionId,
        `vcs.remote ${sessionId}`,
        (requestId, machineId) => ({ type: "vcs.remote", machineId, requestId, sessionId }),
        pendingVcsRemote,
      );
    },
    readCachedTranscript,
    readCachedTranscriptView,
    cacheTranscriptView(sessionId, contextId, view) {
      const ctx = store.getState().contexts.get(contextId);
      const machineId = ctx?.sessions.get(sessionId)?.machineId;
      if (disposed || machineId === undefined || transcriptClosed(sessionId, contextId)) return;
      const key = `${contextId}\u0000${sessionId}\u0000${machineId}`;
      transcriptViews.delete(key);
      transcriptViews.set(key, { view, revision: transcriptRevision(ctx?.transcripts.get(sessionId) ?? []) });
      if (transcriptViews.size > SNAPSHOT_MAX_SESSIONS) transcriptViews.delete(transcriptViews.keys().next().value!);
      scheduleTranscriptWrite(sessionId, contextId);
    },
    readOpeningRounds(sessionId) {
      return controller.readSessionRounds!(sessionId, undefined, "recent:opening", true);
    },
    peekSessionRounds(sessionId, cursor) {
      const key = `${store.getState().active.contextId}\u0000${sessionId}\u0000${cursor}`;
      const prefetched = prefetchedRounds.get(key);
      if (prefetched === undefined || performance.now() - prefetched.at >= PREFETCH_ROUNDS_TTL_MS) {
        return undefined;
      }
      return prefetched.resolved;
    },
    readSessionRounds(sessionId, roundId, cursor, fastOpen) {
      if (roundId === undefined && cursor !== undefined) {
        const contextId = store.getState().active.contextId;
        if (cursor === "recent:") {
          const timerKey = `${contextId}\u0000${sessionId}`;
          cancelCanonicalPrefetchTimer(timerKey);
          canonicalPrefetchClaimed.add(timerKey);
        }
        const key = `${contextId}\u0000${sessionId}\u0000${cursor}`;
        const prefetched = prefetchedRounds.get(key);
        if (prefetched !== undefined) {
          prefetchedRounds.delete(key);
          if (performance.now() - prefetched.at < PREFETCH_ROUNDS_TTL_MS) return prefetched.promise;
        }
      }
      return sendSessionRounds(sessionId, roundId, cursor, fastOpen);
    },
    readSessionHistory(sessionId, before, maxBytes) {
      return askVcs<SessionHistoryResultMsg>(
        sessionId,
        `session.history ${sessionId}`,
        (requestId, machineId) => sessionsApi.history({
          machineId,
          requestId,
          sessionId,
          maxBytes,
          ...(before === undefined ? {} : { before }),
        }),
        pendingHistory,
      );
    },
    async createWorkspace(name, trustMode) {
      const server = requireActiveServer();
      const workspace = await createRelayOrgWorkspace(
        server,
        trustMode === undefined ? { name } : { name, trustMode },
        fetchImpl,
      );
      if (trustMode === "private" || workspace.trustMode === "private") {
        localWorkspaceTrustPins(server.relayUrl).pinPrivate(workspace.workspaceId);
      }
      await refreshOrgTree();
      return workspace;
    },
    async joinWorkspace(code) {
      const server = requireActiveServer();
      await consumeWorkspaceInvite(server, code, fetchImpl);
      await refreshOrgTree();
    },
    async renameWorkspace(workspaceId, name) {
      const server = requireActiveServer();
      await renameRelayWorkspace(server, workspaceId, name, fetchImpl);
      await refreshOrgTree();
    },
    async updateWorkspace(workspaceId, patch) {
      const server = requireActiveServer();
      await updateRelayWorkspace(server, workspaceId, patch, fetchImpl);
      await refreshOrgTree();
    },
    async createWorkspaceInvitation(workspaceId, body) {
      const server = requireActiveServer();
      return createRelayWorkspaceInvitation(server, workspaceId, body, fetchImpl);
    },
    async listWorkspaceInvitations(workspaceId) {
      const server = requireActiveServer();
      return listRelayWorkspaceInvitations(server, workspaceId, fetchImpl);
    },
    async listMyInvitations(serverId) {
      const server = serverId
        ? store.getState().servers.find((candidate) => candidate.serverId === serverId)
        : requireActiveServer();
      if (!server) throw new Error(`Server ${serverId} is not joined.`);
      return listRelayMyInvitations(server, fetchImpl);
    },
    async acceptWorkspaceInvitation(invitationId) {
      const server = requireActiveServer();
      await acceptRelayWorkspaceInvitation(server, invitationId, fetchImpl);
      await refreshOrgTree();
    },
    async declineWorkspaceInvitation(invitationId) {
      const server = requireActiveServer();
      await declineRelayWorkspaceInvitation(server, invitationId, fetchImpl);
    },
    async listPublicWorkspaces(serverId) {
      const server = serverId
        ? store.getState().servers.find((candidate) => candidate.serverId === serverId)
        : requireActiveServer();
      if (!server) throw new Error(`Server ${serverId} is not joined.`);
      return listRelayPublicWorkspaces(server, fetchImpl);
    },
    async createWorkspaceJoinRequest(workspaceId, message) {
      const server = requireActiveServer();
      return createRelayWorkspaceJoinRequest(server, workspaceId, message, fetchImpl);
    },
    async listWorkspaceJoinRequests(workspaceId) {
      const server = requireActiveServer();
      return listRelayWorkspaceJoinRequests(server, workspaceId, fetchImpl);
    },
    async decideWorkspaceJoinRequest(workspaceId, userId, decision) {
      const server = requireActiveServer();
      const result = await decideRelayWorkspaceJoinRequest(server, workspaceId, userId, decision, fetchImpl);
      if (decision === "approve") await refreshOrgTree();
      return result;
    },
    async renameMachine(machineId, name) {
      const server = requireActiveServer();
      // `(relayUrl, identity)` rather than the `RelayUser` the org calls take: the machine plane's
      // wrappers mint their own bearer. Same seam `refreshMachineAccess` uses, one file over.
      await renameRelayMachine(server.relayUrl, server, machineId, name, fetchImpl, relayCredentialsFor(server));
      // No refresh: the roster arrives by push. See the interface.
    },
    // No `refreshOrgTree`: see the interface. The tree does not carry invites.
    async createWorkspaceInvite(workspaceId, role) {
      const server = requireActiveServer();
      return createRelayWorkspaceInvite(server, workspaceId, role, fetchImpl);
    },
    async createWorkspaceInviteLink(workspaceId, body) {
      const server = requireActiveServer();
      return createRelayWorkspaceInviteLink(server, workspaceId, body, fetchImpl);
    },
    async listWorkspaceInviteLinks(workspaceId) {
      const server = requireActiveServer();
      return listRelayWorkspaceInviteLinks(server, workspaceId, fetchImpl);
    },
    async revokeWorkspaceInviteLink(workspaceId, linkId) {
      const server = requireActiveServer();
      await revokeRelayWorkspaceInviteLink(server, workspaceId, linkId, fetchImpl);
    },
    async ensureDirectory() {
      const workspaceId = store.getState().active.workspaceId;
      // Nothing to read against: a direct daemon connection has no relay roster, and a context with
      // no workspace chosen has no list to ask for. Presence still fills the directory in both.
      const server = selectActiveServer(store.getState());
      if (workspaceId === undefined || server === undefined) return;
      const directoryKey = `${server.serverId}:${workspaceId}`;
      if (directoryFetched.has(directoryKey)) return;
      directoryFetched.add(directoryKey);
      try {
        // Folded into `knownUsers` here rather than by the reader, so every caller of the roster
        // enriches the directory whether or not it remembers to.
        const members = await listRelayWorkspaceMembers(server, workspaceId, fetchImpl);
        store.getState().rememberUsers(
          members.map((member) => ({ userId: member.userId, name: member.displayName })),
          server.serverId,
        );
      } catch {
        /*
          Swallowed, and the reason is what it costs: nothing the reader asked for is missing. The
          picker falls back to whoever is attached — exactly the behaviour that shipped before this
          existed — and a banner saying a background name lookup failed would be noise on a path
          nobody initiated. Retried on the next workspace switch, since the guard is per workspace.
        */
        directoryFetched.delete(directoryKey);
      }
    },
    listProjectMembers(projectId) {
      return listRelayProjectMembers(requireActiveServer(), projectId, fetchImpl);
    },
    setProjectMemberRole(projectId, userId, role) {
      return setRelayProjectMemberRole(requireActiveServer(), projectId, userId, role, fetchImpl);
    },
    async transferProjectOwnership(projectId, userId) {
      await transferRelayProjectOwnership(requireActiveServer(), projectId, userId, fetchImpl);
    },
    async listWorkspaceMembers(workspaceId) {
      const server = requireActiveServer();
      const members = await listRelayWorkspaceMembers(server, workspaceId, fetchImpl);
      /*
        Every roster read is also a directory update, and this is the cheapest place to take one.

        `knownUsers` is otherwise fed only by presence, which means somebody who has never been seen
        attached has no name -- and an **offline** colleague is exactly who @-mentions exist for. So
        an old message naming them rendered as `departed` purely because nobody had looked them up.
        Folding the roster in here fixes that for every caller of this method at once, rather than
        making each one remember to.
      */
      store.getState().rememberUsers(
        members.map((member) => ({ userId: member.userId, name: member.displayName })),
        server.serverId,
      );
      return members;
    },
    async addWorkspaceMember(workspaceId, userId, role) {
      const server = requireActiveServer();
      await addRelayWorkspaceMember(server, workspaceId, { userId, role }, fetchImpl);
      await refreshOrgTree();
    },
    async setWorkspaceMemberRole(workspaceId, userId, role) {
      const server = requireActiveServer();
      await setRelayWorkspaceMemberRole(server, workspaceId, userId, role, fetchImpl);
      await refreshOrgTree();
    },
    async removeWorkspaceMember(workspaceId, userId) {
      const server = requireActiveServer();
      await removeRelayWorkspaceMember(server, workspaceId, userId, fetchImpl);
      await refreshOrgTree();
    },
    async createOrgProject(workspaceId, name) {
      const server = requireActiveServer();
      const project = await createRelayOrgProject(server, workspaceId, { name }, fetchImpl);
      await refreshOrgTree();
      return project;
    },
    async renameOrgProject(projectId, name) {
      const server = requireActiveServer();
      await renameRelayOrgProject(server, projectId, name, fetchImpl);
      await refreshOrgTree();
    },
    async deleteOrgProject(projectId) {
      const server = requireActiveServer();
      await deleteRelayOrgProject(server, projectId, fetchImpl);
      await refreshOrgTree();
    },
    async createCheckout(projectId, body) {
      const server = requireActiveServer();
      const checkout = await createRelayCheckout(server, projectId, body, fetchImpl);
      await refreshOrgTree();
      return checkout;
    },
    async deleteCheckout(checkoutId) {
      const server = requireActiveServer();
      await deleteRelayCheckout(server, checkoutId, fetchImpl);
      await refreshOrgTree();
    },
    relayCredentialsFor,
    dispose() {
      // `disposed` first: an in-flight dial can still resolve after this returns, and without the
      // flag its `connectSucceeded` would repopulate `lastConnect` and start the redial loop again
      // on a controller nobody is using.
      if (disposed) return;
      disposed = true;
      connectionExpected = false;
      unsubscribeEvents();
      for (const unsubscribe of ptySubscriptions) unsubscribe();
      ptySubscriptions.clear();
      ptyAttachCounts.clear();
      sharedRelayCreds.clear();
      replyCommands.dispose();
      // Land what arrived before the teardown rather than dropping it. These frames were received
      // on a live connection and are already accounted for by `resumeSeq`, so a batch abandoned in
      // the buffer would leave a gap that the next attach - which asks from the highest seq *held* -
      // would never ask for again.
      flushSessionEvents();
      cancelReconnect();
      cancelOrgRetry();
      unsubscribeStatus?.();
      unsubscribeReconnect?.();
      if (unconfirmedTimer !== undefined) clearTimeout(unconfirmedTimer);
      unsubscribePlugins();
      unsubscribeLocalName();
      unsubscribeRoamingSelection();
      roamingSelection.dispose();
      lastConnect = undefined;
      pendingResume.clear();
      pendingPtyResume.clear();
      for (const [requestId, entry] of pendingBranches) {
        retireBranch(requestId);
        entry.reject(new BranchPendingError("controller disposed before the daemon confirmed the branch"));
      }
      for (const map of pendingRequests) {
        for (const entry of map.values()) {
          clearTimeout(entry.timer);
          entry.reject(disposedRequestError());
        }
        map.clear();
      }
      cliOutputSinks.clear();
      for (const [sessionId, timer] of takeoverStopTimers) {
        clearTimeout(timer);
        const stop = store.getState().takeoverStops.get(sessionId);
        if (stop?.pending) store.getState().setTakeoverStop(sessionId, { ...stop, pending: undefined });
      }
      takeoverStopTimers.clear();
      clearAllPrefetchedRounds();
      disposeFanoutReconciler();
      // The cache writers are the last timers left. Cleared rather than left to fire: they read the
      // store on the way out, and a write scheduled by a controller nobody is using would record
      // whatever context the *next* one happens to have made active.
      if (snapshotTimer !== undefined) clearTimeout(snapshotTimer);
      snapshotTimer = undefined;
      for (const timer of transcriptTimers.values()) clearTimeout(timer);
      transcriptTimers.clear();
      transcriptViews.clear();
      transcriptLifetimes.clear();
      attachContexts.clear();
      if (historyTimer !== undefined) clearTimeout(historyTimer);
      historyTimer = undefined;
      historyQueue.length = 0;
      // Nothing will read these any more, so nothing may go on saying it is.
      for (const sessionId of store.getState().historyReading) store.getState().setHistoryReading(sessionId, false);
      ownedFsClient?.dispose();
      ownedSearchClient?.dispose();
    },
  };
  return controller;
}
