import { loadSessionPins, sessionPinKey } from "./sessionPins.js";
import { parseQuickSetup, type QuickSetupProgress } from "./quickSetup.js";
import { durableForkDrafts, loadForkDrafts, type ForkDraft, type ForkDraftMap } from "./forkDrafts.js";
import { loadPluginPins, loadProjectPins, pluginPinKey, projectPinKey } from "./pins.js";
import { carryPromotedName, forgetLocalProjectName, loadLocalProjectNames, renameLocalProject, type LocalProjectNames } from "./localProjects.js";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { MachineDialFailure, TransportInfo } from "@kax/transport/client";
import type {
  DaemonEventMsg,
  FileStatusEntry,
  MachineAccess,
  MachineModel,
  MachinePermission,
  MachinePluginStateMsg,
  MentionRef,
  NodeRuntimeResolutionMsg,
  OrgEvent,
  OrgTree,
  PresenceViewer,
  ProjectInfo,
  QueueEntry,
  RegistryEvent,
  SessionEventMsg,
  SessionSummary,
  SlashCommand,
  Vendor,
  Viewer,
  WorkspaceTrustMode,
  WorktreeInfo,
  WorktreeStatus,
} from "@kax/protocol";
import { DEFAULT_REGISTRY_URL } from "@kax/protocol";
import { parseRegistryUrl } from "../plugins/registryUrl.js";
import type { PluginCatalogSnapshot } from "../plugins/catalogCheck.js";
import {
  collapseDuplicateIdentities,
  deriveServerId,
  emptyContext,
  projectActive,
  sameAccount,
  type ActiveScope,
  type ConnectionState,
  type ContextId,
  type MachineAccessStatus,
  type MachinePluginCapability,
  type MachineRow,
  type PromptEnhancementSnapshot,
  type ComputerUseSnapshot,
  type JoinedServer,
  type PinnedWorkspace,
  type RelayContext,
  type RelayReachability,
  type SessionHistorySlice,
} from "./context.js";
import { evictedHistorySlice, historyEventBytes, historyEvictions, historySliceBytes, HISTORY_SESSION_MAX_BYTES, HISTORY_TOTAL_MAX_BYTES } from "./historyBudget.js";
import type { RelaySnapshot } from "./relaySnapshot.js";
import {
  DEFAULT_MACHINE_SESSION_VIEW,
  machineSessionViewsEqual,
  isDefaultMachineSessionView,
  loadMachineSessionViews,
  type MachineSessionView,
} from "./machineSessionView.js";
import { loadRoundMemory, rememberRound, type RoundMemory } from "./roundMemory.js";
import { clampSessionSidebarWidth, SESSION_SIDEBAR_DEFAULT_WIDTH } from "./sessionSidebar.js";
import {
  emptySelectionMemory,
  forgetContext,
  loadSelectionMemory,
  mergeRelaySelectionMemory,
  recallMachine,
  recallProject,
  recallSession,
  forgetSession,
  rememberMachine,
  rememberProject,
  rememberSession,
  scopeKey,
  type SelectionMemory,
} from "./selectionMemory.js";
import type { SelectionMemoryState } from "@kax/protocol";
import { readPluginWidgetPrefs, type PluginWidgetPrefs } from "../workbench/pluginWidgets.js";
import { migratedPluginId, migratedPluginThemeId } from "../plugins/builtinPluginIds.js";
import { CORE_PLUGIN_IDS } from "../plugins/corePlugins.js";
import { clearWorkbenchProblem, reportWorkbenchProblem } from "../workbench/problems.js";
import {
  clearDraft,
  draftIsDurable,
  durableDrafts,
  emptyDrafts,
  loadDrafts,
  persistableDrafts,
  putDraft,
  type DraftChat,
  type DraftMap,
} from "./drafts.js";
import { loadDraftLocations, rememberDraftLocation, type DraftLocation, type DraftLocations } from "./draftLocations.js";
import type { Theme, ThemeMode } from "../theme/schema.js";
import { DEFAULT_FONTS, type FontSelection } from "../theme/fonts.js";
import { DEFAULT_THEME } from "../theme/builtins/index.js";
import { isLocaleSetting, type LocaleSetting } from "../i18n/locale.js";
import { DEFAULT_REPLY_LANGUAGE, isReplyLanguageSetting, type ReplyLanguageSetting } from "./replyLanguage.js";
import { DEFAULT_LOG_LEVEL, isLogLevel, type LogLevel } from "../components/transcript/levels.js";
import { DEFAULT_NOTIFICATION_MODE, isNotificationMode, type NotificationMode } from "../notifications/mode.js";
import { DEFAULT_STALL_MINUTES, isStallMinutes } from "../components/transcript/stall.js";
import { loadHiddenModelSources, loadHiddenModels, withHiddenModels, type HiddenModelSources, type HiddenModels, type ModelSourceTag } from "../components/modelSources.js";
import { DEFAULT_EFFORT, loadEffortByVendor, type EffortByVendor } from "../components/effort.js";
import { keepsUpgradedFolders, keptFolderAdditions } from "../components/keptFolders.js";
import {
  DEFAULT_SUMMARY_CARD_PREFS,
  loadSummaryCardPrefs,
  loadSummaryCardSections,
  loadSummarySubagents,
  rememberSectionFold,
  rememberSubagentsView,
  type SummaryCardMode,
  type SummaryCardPrefs,
  type SummaryCardSections,
  type SummarySectionId,
  type SummarySubagentsPrefs,
  type SummarySubagentsView,
} from "../components/summary/summaryModel.js";
// Types only, and from a module that imports no VS Code: the store holds buddy
// mode's per-session memory (I4) but knows nothing about editor groups.
import type { BuddyReferenceMemory } from "../workbench/buddyLayout.js";
import type { CredentialStore, ResolvedCredentials } from "./credentials.js";
import { SETTINGS_DOC, type ConfigStore } from "./configStore.js";
import { isVersion } from "../../scripts/changelog.mjs";

export type { ConnectionState } from "./context.js";

/**
 * The chords this app owns, as stored.
 *
 * Every member is required, so adding one is a change every stored document is behind on - which is
 * exactly why `loadKeybindings` exists rather than the record being spread out of storage. A missing
 * member would arrive as `undefined`, typed as a `string`, and `useKeybindings` would then compare
 * every keypress against it.
 */
export interface KeyBindings { navBack: string; navForward: string; openSearch: string; closeSession: string; toggleSidebar: string; toggleRailAutoHide: string; enhancePrompt: string }

/**
 * A command of this session's that did not take effect.
 *
 * Two causes, one slot. It began as "a command that never left the client" - `engine.send` reports
 * non-delivery, and this is where that report is kept so a human can see it - and PTY mode adds the
 * other half: a write the daemon **received and refused**. §7.2 R3 puts lease enforcement in
 * `kaxd`, so a keystroke sent while somebody else holds the turn is answered by name and reaches
 * no process. Both are "you did something and nothing happened", both need the same dismissable
 * notice in the same place, and splitting them would mean two mechanisms for one sentence.
 *
 * It carries the **draft** for the case that matters most: assistant-ui clears its composer on
 * submit, so without the text here a message typed into a dead connection is gone with no copy
 * anywhere - which is the failure this exists to stop. A refusal carries a `reason` instead: the
 * daemon's own words, which are written to be read.
 *
 * Held **per session**, and that is not tidiness. A single slot makes one session's successful send
 * erase another's only surviving draft, and one session's failure overwrite another's - so the
 * mechanism that exists to stop text disappearing would be the thing that lost it.
 */
/**
 * A take-over that has to stop a process outside KAX, per session.
 *
 * Held in the store rather than in the pane because "one stop per session at a time" is a property
 * of the session, not of a view: the overlay over the composer and the terminal note both send
 * `session.takeover`, a session can be open in two panes, and a guard local to one of them would
 * guard none of the others. The daemon refuses an overlapping stop too (`stopInProgress`); this is
 * what keeps the client from asking.
 */
export interface TakeoverStop {
  /** Sent and not yet answered: the daemon is asking the process to stop and waiting for it. */
  pending?: { clientMsgId: string; kill: boolean };
  /**
   * The daemon's sentence for the last graceful stop that failed in a way a forced stop can end
   * (`takeover: "stopFailed"`). Present is what offers "Force stop".
   */
  forceable?: string;
  /**
   * The occupant's pid when the stop failed. The offer is about *that* process: if the session is
   * still occupied but by another one, the failure says nothing about it and is dropped.
   */
  pid?: number;
}

export interface SendFailure {
  sessionId: string;
  /** Correlates a single failed input; aggregate or command notices omit it. */
  clientMsgId?: string;
  /** What did not take effect, in the user's terms ("Your message", "Your keystrokes"). */
  what: string;
  /** The exact text that was typed, when there was one. */
  draft?: string;
  /**
   * The people the draft @-mentioned, so sending it again by hand mentions them again. Absent where
   * the failed send carried none, and on every notice whose draft is not a chat message.
   */
  draftMentions?: readonly MentionRef[];
  /**
   * Why, when the daemon said. Present exactly for a command that *was* delivered and refused;
   * absent means it never left, which is the only case the connection can be blamed for.
   */
  reason?: string;
  /**
   * The plugin that composed the turn, already resolved to a sentence — see `controller.ts`'s
   * failure paths.
   *
   * **Present for any notice about a plugin's message, including one that also carries a draft.**
   * The two are not exclusive, and an earlier version of this comment said they were: a disconnect
   * can strand a person's message and a plugin's at once, and that recovery deliberately reports
   * both in one notice — the draft is the reader's own words and says nothing about who composed
   * them, while this names the plugin whose message was lost beside it. What *is* exclusive is the
   * narrower claim this field was introduced for: a notice whose only subject is a plugin's turn
   * carries no `draft`, because handing that text back would invite the reader to resend somebody
   * else's words as their own (#1110).
   *
   * A resolved string rather than the raw origin, because the controller is not a component and
   * resolves every `what`/`reason` at the moment it records one — see `spawn.sendFailure`.
   */
  plugin?: string;
}

/**
 * A spawn that never produced a session, and why.
 *
 * Deliberately **not** a {@link SendFailure}: that one is keyed by session, and a spawn that fails
 * has no session to key it by. `kaxd` refuses a spawn by `emitError(this.newId(), …)` - a session
 * event stamped with an id it invents on the spot and then never registers - so the refusal arrives
 * for a `sessionId` nothing in the store has ever heard of. `applyEvent` files it under
 * `transcripts`, no panel is watching that id, no sidebar row exists for it, and the whole failure
 * is **silent**: the Spawn dialog closed, nothing appeared, and no message anywhere said why. Every
 * refusal on that path lands here - an unresolvable adapter or vendor, a `target` that resolves to
 * nothing, a conversation already running, a `cwd` the agent cannot start in.
 *
 * A single slot rather than a map, because it is keyed by nothing: the failed spawn has no identity,
 * and a second failed spawn supersedes the first rather than joining a queue nobody can tell apart.
 */
export interface SpawnFailure {
  /** The daemon's own words. It is the only thing that says *which* refusal this was. */
  reason: string;
  /** The session id the daemon invented for the refusal, kept so the transcript entry is findable. */
  sessionId: string;
}

export const DEFAULT_KEYBINDINGS: KeyBindings = {
  navBack: "Alt+ArrowLeft",
  navForward: "Alt+ArrowRight",
  // Discord's and VS Code's chord for the same idea - search across everything rather than within
  // what is open. Taken deliberately: a user who reaches for it here means the thing it means there.
  openSearch: "Ctrl+Shift+F",
  /*
    The platform's own close-tab chord (#975): Cmd+W on macOS, Ctrl+W elsewhere. `w` in lower case
    because `eventToCombo` records `KeyboardEvent.key`, which is `w` unless Shift is held. It only
    ever closes the *view* of a chat: the session keeps running and stays in the sidebar.
  */
  closeSession: typeof navigator !== "undefined" && /Mac/i.test(navigator.platform) ? "Meta+w" : "Ctrl+w",
  /*
    Hide or show the session column: Cmd+B on macOS, Ctrl+B elsewhere - the chord Codex and VS Code
    both give their sidebar, and the one VS Code's own workbench answers inside this window, which is
    why `useKeybindings` claims it in the capture phase.
  */
  toggleSidebar: typeof navigator !== "undefined" && /Mac/i.test(navigator.platform) ? "Meta+b" : "Ctrl+b",
  /*
    Auto-hide or pin the workspace rail (frameless design, 2026-10-27, §6): the chat-list chord plus
    Alt, so the two collapsible columns sit on neighbouring keys.
  */
  toggleRailAutoHide: typeof navigator !== "undefined" && /Mac/i.test(navigator.platform) ? "Meta+Alt+b" : "Ctrl+Alt+b",
  /*
    The composer's Enhance prompt (#1001): Cmd+Shift+E on macOS, Ctrl+Shift+E elsewhere. `E` in upper
    case because Shift is held, which is what `eventToCombo` records. Answered by the composer the
    reader is in rather than by `useKeybindings`, so a split editor's other pane does not hear it --
    and while it is the default, either modifier still works, as the shortcut always has
    (`matchesEnhanceShortcut`).
  */
  enhancePrompt: typeof navigator !== "undefined" && /Mac/i.test(navigator.platform) ? "Meta+Shift+E" : "Ctrl+Shift+E",
};

/** How many past queries the recent list keeps. Long enough to be useful, short enough to scan. */
export const RECENT_SEARCH_LIMIT = 10;

/*
 * There is no sidebar-section state here any more. The sidebar held two stacked, independently
 * hideable sections - chats and files - and the file tree has been deleted (`workbench/views.tsx`).
 * What is left is one permanently visible view, so there is nothing to record: the `sidebarSections`
 * key that older installs wrote to `kax.settings` is simply not read, and drops out of the file on
 * the next save.
 */

/**
 * Which arrangement the editor part is held to. See
 * `docs/superpowers/specs/2026-08-12-buddy-mode-layout-design.md`.
 *
 * - `buddy` - the session takes the left group and everything else sits beside it,
 *   enforced (`workbench/buddyLayout.ts`).
 * - `workbench` - VS Code's own behaviour, unmodified. Nothing enforces anything.
 *
 * **Workbench is withdrawn, not deleted.** The GUI offered it in exactly one place,
 * Settings → Appearance, and that section is gone; nothing a user can reach sets
 * this to `"workbench"` any more. Everything that *implements* the mode is still
 * here and still exercised - the scenarios pin it (`scenarios/registry.tsx`), the
 * e2e suite drives it, and `AppShell` still reads this to decide whether buddy's
 * arrangement is enforced - so bringing the choice back is a matter of restoring
 * the settings section, not of rebuilding the mode.
 */
export type LayoutMode = "buddy" | "workbench";

/**
 * Buddy, per §1: a user who wants an IDE can have one, but a user who wants a chat
 * with files next to it should not have to build that arrangement by hand. Since
 * the choice was withdrawn it is not merely the default but the only mode any
 * install arrives in - see the load path, which declines to honour a stored one.
 *
 * Applies to an existing install too - `layoutMode` is absent from settings written
 * before this shipped, so those load the default like a fresh one.
 */
export const DEFAULT_LAYOUT_MODE: LayoutMode = "buddy";

export interface RelayUser {
  relayUrl: string;
  userId: string;
  publicKey: string;
  secretKey: string;
  displayName: string;
  relayOnly?: boolean;
}

/**
 * Returned by a {@link SessionState.patchContext} callback that changed nothing, so the publish can
 * be skipped.
 *
 * **A symbol rather than `false`, so the signal cannot be given by accident.** A concise arrow body
 * returns the value of its expression, and assigning a boolean is ordinary
 * (`(ctx) => ctx.relayOnly = false`); under a `boolean` contract that write would type-check and
 * then be silently discarded. Nothing produces this symbol implicitly.
 */
export const UNCHANGED: unique symbol = Symbol("patchContext.unchanged");

export interface SessionState {
  quickSetup: QuickSetupProgress;
  setQuickSetup(progress: QuickSetupProgress): void;
  /** Window-only modal ownership; never persisted as readiness. */
  quickSetupActive: boolean;
  setQuickSetupActive(active: boolean): void;
  daemonUrl: string;
  /**
   * The plugin registry the Store browses, as typed in Settings › Connection.
   *
   * One registry, not a list (spec 2026-09-08 §3.5): a catalog row's *Get* names one base and the
   * daemon is handed that base, so two would need a source per row and a rule for which wins an id
   * collision — decisions this release has no need to make.
   *
   * Always a value: {@link DEFAULT_REGISTRY_URL} out of the box, so a fresh install browses the
   * official catalog rather than an empty page. Held to {@link parseRegistryUrl} on the way in from
   * the field *and* on the way in from storage, because the document is a file a person can edit and
   * a base the client cannot address makes the catalog silently empty.
   */
  registryUrl: string;
  /**
   * The last thing the registry said, and which base said it. **In memory**, so a relaunch starts
   * with nothing known and reads the catalog once; see {@link shouldCheckCatalog} for why that is
   * the rule rather than a timer.
   */
  pluginCatalog?: PluginCatalogSnapshot;
  /**
   * When the catalog was last read *successfully*, RFC 3339. Persisted, because the once-a-day
   * bound has to survive the page being closed and the app being restarted — a timer would restart
   * with the component and bound nothing.
   *
   * A failure deliberately does **not** stamp this: the in-memory snapshot is what stops a refusal
   * being re-asked within the run, and a relaunch is the retry.
   */
  pluginCatalogCheckedAt?: string;
  /**
   * How many installed packages have a newer, runnable version — what the workspace nav's Plugins
   * entry badges. In memory and written by the Store, which is the only surface that knows which
   * machine's roster the catalog was compared against.
   */
  pluginUpdateCount: number;
  userId: string;
  name: string;
  servers: JoinedServer[];
  pinnedWorkspaces: PinnedWorkspace[];
  contexts: Map<ContextId, RelayContext>;
  active: ActiveScope;
  /** Context id restored at boot (§4.5). Only the id is persisted; the workspace comes from pins. */
  lastContextId?: string;
  /**
   * The last **membership** the window was scoped to, which is not the same as `lastContextId`:
   * that one records `"local"` too, and this must not, because its whole job is to survive a hop to
   * Local. See `selectRailServer`.
   */
  lastServerId?: string;
  /**
   * The project the window is scoped to - a `ProjectEntry.key`, so either a registered project id
   * or a `cwd:` key for a directory inferred from session cwds. An unknown key simply falls back to
   * the first entry rather than emptying the list.
   *
   * **Not persisted on its own any more.** It is a projection of {@link selectionMemory} for the
   * active scope, restored by `setActiveScope` and written by `setActiveProjectKey`; a second stored
   * copy would be a second answer to "which project", with no scope attached to say which workspace
   * it belonged to.
   */
  activeProjectKey?: string;
  /**
   * What each scope was last left looking at - the project per workspace, the session per project.
   * See `selectionMemory.ts` and
   * `docs/superpowers/specs/2026-08-20-scope-selection-memory-design.md`.
   */
  selectionMemory: SelectionMemory;
  /**
   * Machines whose session list is folded away in the chat list, by machine id.
   *
   * A record rather than an array so a row can test membership without scanning, and because that is
   * also the shape that survives `JSON.parse` without a length to validate. Uncapped: machine ids are
   * bounded by machines the user has, unlike the `cwd:` keys that forced a cap on
   * {@link selectionMemory}.
   */
  collapsedMachines: Record<string, true>;
  /**
   * Project (or folder) headings whose chats are folded away in the chat list, by `SidebarGroup.key`.
   *
   * The same shape and the same persistence as {@link collapsedMachines}, one level down: sparse,
   * so an absent key is "expanded" and the document holds only what the reader folded. Keyed by
   * the heading rather than by machine, so a project folded on one machine's list reads folded on
   * another's - it is the project the reader put away, not one box's view of it.
   */
  collapsedProjects: Record<string, true>;
  /**
   * The plugins this app has installed -- the app-wide layer of plugin enablement, over the
   * per-machine `enabled` bit each daemon holds (spec §3, D5). An `app`-level contribution (a theme,
   * the pet) is offerable iff its plugin is here; a machine-level one iff it is here **and** enabled
   * on the machine. `undefined` means this install has never recorded an answer: nothing is
   * installed, and the first roster to arrive seeds the set from what was enabled there, so an
   * existing user keeps their plugins. Strict rather than permissive on purpose: "everything until
   * told otherwise" would flash the pet at every fresh boot until the roster landed.
   */
  installedPlugins?: string[];
  zeroPluginsSplitVersion?: number;
  /** `1` once the Git plugin has been added to an existing installed set (see the loader). */
  gitPanelDefaultVersion?: number;
  /** `2` once the full core set, including providers, has been added to an existing installed set. */
  corePluginDefaultVersion?: number;
  /** Installed app-level plugins temporarily turned off on this client. */
  disabledAppPlugins?: string[];
  /**
   * Where each plugin widget sits and whether it is showing, keyed by `JSON.stringify([pluginId,
   * contributionId])`. Lived in its own `localStorage` key before the GUI document existed;
   * `hostInstall.ts` adopts that key once. See `workbench/pluginWidgets.ts`.
   */
  pluginWidgets: Record<string, PluginWidgetPrefs>;
  /**
   * **Let installed plugins act without asking.**
   *
   * Off by default, and the name says what it does rather than what it is: with this on, a plugin's
   * gated actions — typing into a session, writing to the machine, sending data off it — run without
   * the confirmation the host would otherwise draw (see D4, `pluginBridge.ts`).
   *
   * It is **per user, not per plugin**, which is the honest shape of the choice: a per-plugin
   * exemption would have to name plugins the user has not installed yet, and the thing being decided
   * is whether *this person* wants to be asked, not whether *that plugin* is trustworthy.
   *
   * What it does **not** cover, and the Settings copy says so: a `node` service. A service is a child
   * process of the daemon running with the daemon's own reach and no authorization of its own, so
   * the gesture rule cannot bind it either way — see the packages spec and §6.1 of the panel/data
   * design.
   */
  pluginConfirmationsOff: boolean;
  /**
   * Which rounds of which conversations the reader has opened or folded **by hand**.
   *
   * Sparse and capped; see `roundMemory.ts` for why it stores disagreements with the default rather
   * than states, and why that is what keeps it small. A round's *default* is derived — expanded
   * while it runs, folded once it has finished — so this record is only consulted to override one.
   */
  roundMemory: RoundMemory;
  /**
   * How each machine's session list is ordered and how far back it reaches, by machine id.
   *
   * Sparse in the same way {@link collapsedMachines} is: an absent entry means the default, so the
   * document does not grow an entry per machine the user has ever expanded.
   */
  machineSessionViews: Record<string, MachineSessionView>;
  pinnedSessions: Record<string, true>;
  /**
   * Projects the reader keeps at the top of the list, by `ProjectEntry.key`. See `store/pins.ts`.
   */
  pinnedProjects: Record<string, true>;
  /** Plugin contributions the reader keeps above the chats, keyed per machine. */
  pinnedPlugins: Record<string, true>;
  /**
   * The machine the sidebar is scoped to -- the window's top-level selection.
   *
   * Projected from {@link selectionMemory} per workspace rather than stored flat, exactly as
   * `activeProjectKey` is: a machine of one relay workspace names nothing in the next.
   * `undefined` before a roster has arrived, which the sidebar reports rather than guessing at.
   */
  activeMachineId?: string;
  /**
   * Whether the focused editor tab is a **session** at all.
   *
   * The active project is derived from the focused tab, and a plugin tab, Settings or the Plugin
   * Store has none -- so the sidebar needs to tell "this session, in this project" apart from
   * "something that is not a session". `activeSessionId` cannot answer it: the mirror leaves the
   * last session in place when a non-session tab takes focus, deliberately, because closing a
   * plugin tab should put the reader back on the chat they were in.
   *
   * **Tri-state, and the third state is the one that matters.** `undefined` means *no editor has
   * reported yet* -- the window has just opened and the editor part has not said what is in it.
   * That is not the same as "something which is not a session is focused", and collapsing the two
   * cost a regression: the sidebar cleared `activeProjectKey` on mount, before any tab existed, and
   * `useRememberedSession` reads that key to find which session to restore -- so the session a
   * reader left open was silently not restored. While it is `undefined` the derivation leaves the
   * key alone and whatever the boot restored stands.
   *
   * Not persisted. It describes the window right now, and a restored `true` would claim a session
   * tab is focused before any tab exists.
   */
  sessionEditorActive?: boolean;
  /**
   * The last name each machine was seen under, by machine id.
   *
   * **A cache of the roster, never a source of truth.** A live roster entry always wins; this is
   * consulted only when the roster has nothing to say, which is exactly when the alternative is a
   * raw cuid. `nameFor` falls back to the machine id (#410, deliberately, over the old "Unknown
   * machine"), and the id really is the more useful answer *of those two* — but a machine this
   * client has met before has a third and better one, and had simply been throwing it away.
   *
   * Off-roster is an ordinary state, not an error: a machine that is offline, moved to another
   * workspace, or enrolled after this client's last roster fetch. It is also what a removed folder
   * used to leave behind (see `removeFolder`), which is how this was reported — a sidebar row
   * reading `cmt9n1b3b0009a1aomsxfr570`.
   *
   * Sparse and uncapped for {@link collapsedMachines}'s reason: keys are bounded by machines the
   * user has actually seen, unlike the `cwd:` keys that forced a cap on {@link selectionMemory}.
   */
  machineNames: Record<string, string>;
  /** Last successfully created chat's location, scoped to workspace and machine. */
  lastChatLocations: DraftLocations;
  /**
   * The unclaimed folders the local workspace still lists as projects (#944), by chat-list entry
   * key (`cwd:<folder>`).
   *
   * **A local workspace no longer turns every folder a session ran in into a project.** It lists
   * what the user created or imported, plus these. A fresh install keeps none, and "Import all local
   * sessions" is how its folders come in. An install that upgraded keeps the folders it was showing:
   * see {@link localKeptBefore}, which fills this list as the daemon reports its sessions.
   *
   * Nothing here writes to the daemon. Registering a folder widens what its conversations may be
   * published to (`kaxd::mirror::publish_scope`), so an upgrade must not register anything the
   * user did not ask for. Keeping a folder listed is a client-side view; importing it is the user's
   * action.
   */
  localKeptFolders: readonly string[];
  /**
   * When this install upgraded past #944, or `undefined` for one that started after it.
   *
   * Set once, the first time a settings document written before #944 is read, and written back. From
   * then on every local session whose conversation was last written at or before this moment has its
   * folder added to {@link localKeptFolders} (`keptFolderAdditions`). A rule over sessions rather
   * than a snapshot, because the daemon reports older conversations in the background after it
   * boots, and a snapshot of the first list would miss them.
   *
   * A document that cannot be read or parsed is treated as an upgrade too, the safe direction: it
   * may hold settings from before #944, and treating it as fresh would hide every folder it listed.
   */
  localKeptBefore: string | undefined;
  /**
   * Keep promoted folders in memory only, never writing them: this launch's settings came from a
   * document that could not be parsed, and boot leaves such a document on disk so it can be
   * recovered by hand. A promotion is not something the user did, so it must not be the write that
   * replaces it. A setting the user changes still writes, exactly as before #944.
   */
  localKeptVolatile: boolean;
  /**
   * **Local project names** — the one thing the machine's registry has no field for. See
   * `localProjects.ts`.
   *
   * The daemon stays the single writer of which folders are in a project; this holds only what a
   * project is *called*, keyed by its root folder (`machineId:daemonProjectId`). Always an object,
   * never `undefined`: there is nothing to migrate, and "no names" and "unreadable" are the same
   * answer — the project is named after its directory.
   *
   * Local only. A shared workspace's projects are the relay's rows, and `org` is read instead.
   */
  localProjectNames: LocalProjectNames;
  /** Unsent chats, one per machine. See `drafts.ts`. */
  drafts: DraftMap;
  forkDrafts: ForkDraftMap;
  connection: ConnectionState;
  connectionError?: string;
  transportMode?: TransportInfo;
  sessions: Map<string, SessionSummary>;
  projects: Map<string, ProjectInfo>;
  /** Local only. Absent on older daemons that still send unregistered sessions. */
  localImportableFolders?: Extract<DaemonEventMsg, { type: "project.list.result" }>["importableFolders"];
  worktrees: Map<string, WorktreeInfo[]>;
  worktreeStatuses: Map<string, WorktreeStatus>;
  worktreeFiles: Map<string, FileStatusEntry[]>;
  machines: Map<string, MachineRow>;
  /** See {@link RelayContext.machineAccess} - what this caller may do on each machine. */
  machineAccess: Map<string, MachinePermission>;
  /** See {@link RelayContext.machineSharing} - which of *this user's own* machines are on offer. */
  machineSharing: Map<string, boolean>;
  /** See {@link RelayContext.machineManage} - which machines this caller may rename. */
  machineManage: Set<string>;
  /** See {@link RelayContext.machineAccessStatus} - whether anybody has answered, and how it went. */
  machineAccessStatus: MachineAccessStatus;
  /** See {@link ActiveProjection.relayScoped} - whether the machines here are reached over a relay. */
  relayScoped: boolean;
  /** See {@link RelayReachability} - whether the relay behind this context can be reached. */
  relayReachability: RelayReachability;
  /** See {@link RelayContext.relayOfflineSince} - when the current outage began. */
  relayOfflineSince?: number;
  /** See {@link RelayContext.seededMachines} - which rows are a cached report rather than live. */
  seededMachines: Set<string>;
  /** See {@link RelayContext.snapshotTakenAt} - when the cached rows were recorded. */
  snapshotTakenAt?: number;
  transcripts: Map<string, SessionEventMsg[]>;
  /** See {@link SessionHistorySlice} - paged-in history, kept apart from the live stream. */
  history: Map<string, SessionHistorySlice>;
  /** Loaded edits and round prompts for Review, scoped to context and session; not persisted. */
  roundHistoryViews: Map<string, readonly SessionEventMsg[]>;
  /**
   * The sessions whose history the background reader is paging in right now — what the Summary
   * toggle's "reading history" mark and `plugin.data.sessions.plan`'s `reading` answer read. A new
   * set per change, so a selector on it publishes.
   */
  historyReading: ReadonlySet<string>;
  /**
   * The sessions a panel has open (the controller's attach count above zero). The history budget
   * never evicts one of these: see `historyBudget.ts`.
   */
  historyOpen: ReadonlySet<string>;
  /** See {@link RelayContext.liveEventAt} - which of the held events are witnesses to activity. */
  liveEventAt: Map<string, string>;
  presence: Map<string, PresenceViewer[]>;
  /** See {@link RelayContext.mentions} - outstanding @-mentions, by session then user. */
  mentions: Map<string, Record<string, number>>;
  /**
   * Everyone this client can currently put a name to, by `userId`.
   *
   * **Accumulating, and deliberately never pruned.** Its job is to answer "who is `u-2`" for a
   * message written an hour ago, so forgetting somebody the moment they detach would make an old
   * mention un-nameable exactly when the reader scrolls back to it. Presence tops it up for free on
   * every roster; `rememberUsers` is how a fetched workspace roster gets in.
   *
   * Relay-scoped by construction: it lives per context, and a `userId` means nothing outside the
   * relay that minted it (see `MentionRef.relayUrl`).
   */
  knownUsers: Map<string, { userId: string; name: string }>;
  /**
   * `takenFrom` is present only on a forced hand-over, and only until the next `turn` event
   * replaces it — which is right: it describes a *moment*, not a standing condition.
   */
  turns: Map<string, { holder: Viewer | null; expiresAt: string | null; takenFrom?: Viewer }>;
  activeSessionId?: string;
  /**
   * The machine whose *draft* the editor area is showing, when that is what it is showing.
   *
   * A second field rather than a widened `activeSessionId`, because a draft id must never reach the
   * wire or the selection memory (`workbench/draftPane.ts`, `Controller.openSession`). It exists so
   * the sidebar can highlight what is on screen: without it a new chat highlights nothing, and the
   * session that happened to be open before it stays lit under a pane it no longer has anything to
   * do with.
   */
  activeDraftMachineId?: string;
  /** Per session, the last command that could not be handed to a transport. See {@link SendFailure}. */
  sendFailures: Map<string, SendFailure>;
  /** Per session, the take-over stopping its occupying process. See {@link TakeoverStop}. */
  takeoverStops: Map<string, TakeoverStop>;
  /** The last spawn that produced no session, until dismissed. See {@link SpawnFailure}. */
  spawnFailure?: SpawnFailure;
  /**
   * Subagents that have just landed and should be opened beside their parents, oldest first.
   *
   * Pushed by whatever asks for a child to be opened - a board row, a strip row, the previewer's
   * list - and drained by `AppShell`, which opens each subagent editor and takes them off - the same shape as the
   * `activeSessionId` → `openSessionEditor` effect, and for the same reason: the controller must not
   * import the workbench. **Not `activeSessionId`**, deliberately. A subagent is opened as a
   * *reference* in buddy mode (`workbench/subagentPane.tsx`), so the parent stays the conversation
   * the window is about and the child is something open next to it.
   *
   * A list rather than one slot: two requests can land before React runs the effect, and a slot
   * would keep the second and lose the first.
   */
  subagentsToOpen: readonly string[];
  /**
   * Per session, text waiting to be put into that session's composer the next time its pane is on
   * screen (#999: a subagent tab's "Ask the parent to message it"). The pane that consumes it puts it
   * in its composer the way typing would and clears the entry; nothing here ever sends.
   */
  composerSeeds: ReadonlyMap<string, string>;
  /**
   * Per session, the last `pty.activity` edge: `false` = the terminal is working now, `true` = quiet.
   *
   * **Absent means "never reported", which is not the same as either value** - a daemon that predates
   * the signal, a session that has produced no edge yet, and a connection that has just come back all
   * land here, and each must render as *unknown* rather than as a session that is busy forever. See
   * protocol's `PtyActivity` for the contract and `SessionPanel` for the three-state render.
   *
   * Top-level rather than inside {@link RelayContext}, for the reason `sendFailures` is: this is what
   * *this connection* last heard, not a property of the session the way its transcript or its turn
   * holder is. The edges are lost when the socket goes - no `idle: true` arrives for a connection that
   * is already gone - so it is cleared on every disconnect (`controller.ts`), which a per-context map
   * that survives a reconnect would get wrong.
   *
   * **Not context-scoped, and it cannot leak across contexts.** A relay context surfaces the same
   * `sessionId` a local context does, so an unscoped key would be a real hazard if two contexts' state
   * could coexist - and it cannot: one engine is connected at a time, `switchContext` goes through
   * `disconnectEngine` (which clears this), and `applyEvent` has a single production caller that never
   * passes a `contextId`, so no roster of a background context is ever applied. Both facts are load
   * bearing; a second live connection writing into a non-active context would have to scope these.
   */
  ptyIdle: Map<string, boolean>;
  /**
   * Per session, the messages waiting for the agent to reach a turn boundary.
   *
   * **The daemon's list, not this client's.** A queue is shared session state — a colleague's
   * pending message is in here too — so it is replaced wholesale by each `queue.state` rather than
   * merged with anything local. A session absent from the map has nothing queued, which is also
   * what a daemon that predates queueing produces: it sends no `queue.state`, so the strip never
   * appears and the composer keeps its old behaviour.
   *
   * Top-level and cleared on disconnect for exactly the reasons {@link SessionState.ptyIdle} is:
   * this is what *this connection* last heard, and a queue that survived a reconnect would show
   * messages a restarted daemon has already forgotten. What stops that being a loss is
   * `queuedShadow` in `controller.ts`, which returns the text to the composer.
   */
  queues: Map<string, readonly QueueEntry[]>;
  /**
   * Per session, the commands the composer's `/` menu may offer.
   *
   * Held on exactly the terms {@link SessionState.queues} is — the daemon's list, replaced
   * wholesale, absent when there is nothing, and dropped on disconnect. A session absent from the
   * map offers no menu at all, which is also what a daemon predating this event produces: it sends
   * no `session.commands`, so `/` opens nothing and a command typed by hand still travels to the
   * vendor as text, exactly as it did before.
   *
   * Dropping on disconnect matters more here than it does for a queue. A `kax` entry is one this
   * client *dispatches*, so a stale list does not merely show something untrue — it would act on
   * the session through a daemon that never advertised the capability.
   */
  commands: Map<string, readonly SlashCommand[]>;
  /**
   * Sessions whose running agent can take a message mid-turn as a **steer** (#1443).
   *
   * From `session.commands.canSteer`, on {@link SessionState.commands}' terms: what this connection
   * last heard, dropped on disconnect. Absent — a daemon or agent that cannot — means a message sent
   * mid-turn waits for the turn boundary, and the queue offers no steer controls.
   */
  steerable: ReadonlySet<string>;
  /**
   * Per session, the terminal size the last `pty.snapshot` reported - the *binding's* size (§7.3).
   *
   * Not on `SessionSummary`: the daemon flattens `mode`, `model` and `endpoint` onto the roster but
   * not `cols`/`rows`, so a snapshot is the only place a client learns them. Held because the size
   * picker has to be able to say which size is the current one; without it a control offering
   * "80x24 / 100x30 / 120x36" could not mark the one already in effect, and confirming the current
   * size would restart the agent to change nothing.
   *
   * Known only while some pane in this client has a terminal attached, which is why every reader
   * treats `undefined` as "not known" rather than as the 80x24 default.
   */
  ptySize: Map<string, { cols: number; rows: number }>;
  /**
   * Machines the fan-out cannot reach, keyed by `machineId`.
   *
   * Not part of `MachineInfo` and not per context, for the same reason `sendFailures` is not: this
   * is what *this client's* pool found, not what the registry says. The registry reports a machine
   * whose daemon is heartbeating as `online`, and it can be right while our own dial into it keeps
   * failing - so the two answers are kept apart rather than one overwriting the other. A row that
   * draws an online dot for a machine whose commands are being dropped is the defect this exists to
   * make visible.
   */
  machineDialFailures: Map<string, MachineDialFailure>;
  /**
   * Machines this client has **asked** for a session list and not yet heard from.
   *
   * Beside {@link machineDialFailures} and global for its reason, word for word: this is what *this
   * client* is waiting on, not what the registry says. It shares that field's lifecycle exactly --
   * `disposeFanoutReconciler` clears both, because a pool being let go takes every question it asked
   * with it and the next one starts from nothing outstanding.
   *
   * # Why the session map cannot answer this
   *
   * The same ambiguity `machineAccessStatus` exists to remove, one subsystem over: a machine with no
   * sessions and a machine that has not replied both leave `sessions` with nothing under their id.
   * The frames are byte-identical too -- `session.list.result` with `sessions: []` names no machine
   * anywhere in its payload -- so the *answer* has to be attributed by the transport, which knows
   * which subscription a frame arrived on. See `MultiMachineTransport.onMachineEvent`.
   *
   * # It records the question, not the absence of an answer
   *
   * The obvious shape is the mirror of this -- "machines that have answered" -- and it is wrong in a
   * way worth recording, because the first draft of this feature used it. Absence then means
   * "waiting", so **every** surface that puts a roster in the store has to remember to say that its
   * machines have replied, or its rows spin forever: `scenarios/seed.ts`, four test harnesses, and
   * every future call site. One missed writer is a permanent spinner over sessions that are sitting
   * right there on screen.
   *
   * Recording the question inverts that. Nothing is outstanding unless something asked, so a seeded
   * store, a fixture and a screenshot are all quiet by construction, and a missed writer costs the
   * spinner rather than inventing one. The failure direction is the whole argument.
   */
  awaitingSessionList: Set<string>;
  /**
   * The `(relayUrl, machineId)` bindings the local daemon reports, mirrored out of its probe.
   *
   * Store state rather than a hook read because the fan-out reconciler needs it and is not a
   * component. `undefined` means "the daemon has not answered" and `[]` means "answered, enrolled
   * with nothing" - the same distinction `daemon/enrolment.ts` draws, and the reason
   * {@link selectBoundLocalMachineId} can decline to guess.
   *
   * Not persisted: it describes a running process, and a remembered copy would name a machine this
   * box is no longer enrolled as. It is also absent in a browser tab, which has no daemon probe -
   * so the offline bypass it feeds is desktop-only by construction.
   */
  daemonBindings?: readonly { relayUrl: string; machineId: string; workspaceId?: string; trustMode?: WorkspaceTrustMode }[];
  /**
   * Machines the relay has refused this user a decryption key for, keyed by `machineId`, holding
   * the relay's own words.
   *
   * **Not a notice.** The standing "<name> has not been shared with you" banner was retired
   * deliberately (see `keyAccessHandlers`) and this does not bring it back: nothing renders this
   * map on its own. It is the *explanation* attached to an action that did not take effect - a
   * message, a rename, a spawn - because that is the one moment the reader is owed one.
   *
   * Why it has to be held at all: a refused machine admits this client to its room and then drops
   * every frame in both directions, so the connection is healthy and the app is mute. Without this
   * the notice for such a send reads "there is no connection to the daemon. Reconnect and send it
   * again", which is advice that cannot work.
   *
   * Permanent refusals only - a 401/403, which only the machine's owner can change. A 5xx or an
   * unreadable grant is a blip the next fetch clears, and a command dropped during one is not
   * worth telling anybody about.
   */
  machineKeyRefusals: Map<string, string>;
  themeId: string;
  themeMode: ThemeMode;
  /**
   * The stored *preference*, not the resolved locale: `"system"` means follow the host, the same
   * way `themeMode: "system"` follows `prefers-color-scheme`. `i18n/bootstrap.ts` resolves it and
   * drives i18next; nothing here reads a resolved value.
   */
  locale: LocaleSetting;
  /**
   * Whether a new chat starts with the **1M context window**, where the chosen model has one.
   *
   * `true` out of the box, and the default is the whole product decision: 1M is what somebody wants
   * unless they say otherwise, and #408 took `[1m]` off the machine-settings list precisely so it
   * could be a switch in the chat UI instead of a second row per model.
   *
   * **A preference, not a claim about any model.** It is read by the new-chat composer only, and
   * what it selects between is two ids the machine *advertised* (see `ModelOption.longContextId`) -
   * so it can never produce a suffix for a model that has no 1M variant, whatever it says. A live
   * session's switch does not read this at all: there the running model is the daemon's word, and
   * this store has no business overriding it.
   */
  longContext: boolean;
  /**
   * Whether a staged app update installs itself during startup, without asking.
   *
   * **Why launch and not quit.** The obvious design is to apply an update as the app closes, and no
   * *silent* form of it exists here: Tauri's updater passes `/R` to the NSIS installer in both of its
   * silent modes (`passive`, `quiet`), and the template's `.onInstSuccess` relaunches the app when it
   * sees that flag, so an on-quit install would reopen the window the user had just closed. Only
   * `basicUi` omits `/R`, and it is interactive and set globally, so buying an on-quit path with it
   * would make every install interactive. At launch the same relaunch is exactly right - it leaves
   * them running the new version, which is what they asked for.
   *
   * `false` out of the box, and the banner offers to set it: nothing surprising happens on a
   * machine whose owner has never opted in. Sessions are unaffected either way - the daemon is
   * detached and survives the app being replaced.
   */
  autoInstallUpdates: boolean;
  /**
   * The version whose "What's new" was last shown, so the next launch on a newer build shows what
   * changed since (`WhatsNewOnLaunch`). `undefined` when this launch found no settings document -
   * a fresh install, which is recorded without showing anything; `null` when a document exists that
   * predates the field - an existing user upgrading, who is shown the current version's notes.
   */
  lastSeenVersion: string | null | undefined;
  /**
   * The language agents are asked to reply in, restated with every message (#1383). `off` sends
   * nothing. See `replyLanguage.ts` for why it is restated and why it is the app's setting.
   */
  replyLanguage: ReplyLanguageSetting;
  /**
   * Whether the local workspace **registers detected folders by itself**: every folder a local
   * session ran in that no project holds becomes a project as soon as it is seen, with no import
   * click, and so does every folder that appears later.
   *
   * Chosen on the quick setup's *Import sessions* step. **On for a fresh install, off for an
   * upgraded one**: an install that already had settings chose what to import by hand, and on a
   * machine shared with a workspace a registered folder may publish its conversations, so turning
   * this on for it silently would publish what it had deliberately left out. Off, the workspace lists
   * only what the person created or imported, which is #944's empty start. Nothing runs while the
   * setup is still to be shown or open (`useAutoRegisterFolders`), so a fresh install can turn it off
   * before a single folder is registered.
   */
  autoRegisterFolders: boolean;
  /**
   * The detected folders {@link autoRegisterFolders} has already acted on, as
   * `JSON.stringify([machineId, path])`, so each one is registered **at most once**.
   *
   * Without it a project removed by hand would come straight back: its sessions are still on disk,
   * so the folder is detected again the moment it stops being a project. Recorded whether the
   * register worked or not, for the same reason — a folder the daemon refuses is not retried in a
   * loop. Turning the switch off and on again does not clear it: what it remembers is that a folder
   * was offered, not the switch's position.
   */
  autoRegisteredFolders: readonly string[];
  /**
   * Whether the person has set {@link autoRegisterFolders} themselves, here or on the home page.
   *
   * Auto register waits while the setup is still to be shown, so a fresh install can turn it off
   * first. A person who flipped the switch has seen it, so the wait no longer applies: without this,
   * turning it on from the home page while the setup was still pending would show "on" and register
   * nothing.
   */
  autoRegisterChosen: boolean;
  /**
   * Whether the **turn-lock** row above the composer is drawn, and the hand-over it confirms.
   *
   * A labelled experiment, chosen in Settings › Experiments, and `false` out of the box: the alpha
   * ships **shared-queue**, and DESIGN.md §13 lists "shared-queue vs turn-lock" as the open UX
   * question that "needs user testing with real pairs". This switch *is* that test - a pair can put
   * both clients on it and say which one they wanted.
   *
   * It replaced `?features=turn-lock` (`features.ts`), which was a query parameter on a URL nobody
   * is given: a user could not reach the experiment, let alone report on it, and the one e2e spec
   * that drives the row had to hand-build the URL. The lock itself is unaffected by this either way
   * - the daemon stamps every turn with whoever holds it, `turn.acquire` still works, and the
   * transcript still says who wrote what. What is on is asking a reader to *manage* a lease with a
   * countdown before they type.
   *
   * Persisted like `logLevel`, not per-session: it describes the person's workflow, and a setting
   * that reset on reconnect would be re-chosen every time.
   */
  turnLockExperiment: boolean;
  /**
   * Whether the **remote** half of the desktop app is offered: joining a server, its workspaces in the
   * rail, the account rows that belong to one, and restoring a relay context at boot.
   *
   * A labelled experiment, chosen in Settings › Experiments, and `false` out of the box: the first
   * public release is local-only, so the relay is built and kept but not put in front of anyone who
   * did not ask for it. It hides; it does not disable the daemon's relay code, and a binding made
   * earlier is left alone. Read through `useRemoteFeatures`, never directly, because the web build
   * has no local daemon and nothing to fall back to, so there the answer is always yes.
   *
   * Persisted like `turnLockExperiment`, and as strictly: on only for a literal `true`.
   */
  remoteFeaturesExperiment: boolean;
  /**
   * List the sessions scripts and agents started — `claude -p`, Agent SDK jobs, `codex exec` — which
   * the daemon marks `automated` (#977). **Off by default**: a machine running agent reviews all day
   * mirrors tens of them, and they bury the conversations people had. Settings › General, and the
   * "N hidden" line under the list, switch it. Persisted like `turnLockExperiment`.
   */
  showAutomatedSessions: boolean;
  /**
   * The session column's width in CSS pixels, set by dragging its right edge and held inside
   * `sessionSidebar.ts`'s bounds. Per device: it is a fact about the window it was dragged in.
   */
  sessionSidebarWidth: number;
  /**
   * The session column is hidden, so the chat takes the window's width. Switched by the chat-list
   * toggle (beside the machine selector, or before the title when hidden) and the `toggleSidebar` chord. Persisted like `turnLockExperiment`: hidden only
   * for a literal `true`, so a document that cannot be read never opens with the list gone.
   */
  sessionSidebarHidden: boolean;
  /**
   * The workspace rail auto-hides: it takes no width and slides in over the chat list when the pointer
   * reaches the window's left edge (frameless design, 2026-10-27, §6). Persisted with the same
   * strictness as `sessionSidebarHidden`: only a literal `true` hides it.
   */
  workspaceRailAutoHide: boolean;
  /**
   * When a session that needs the person — a finished task, a permission to approve, a question, an
   * @-mention — becomes a desktop notification. See `notifications/mode.ts` for the three values;
   * `background` out of the box. Persisted per device like `showAutomatedSessions`: whether this
   * machine should make noise is a fact about the machine the person is sitting at.
   */
  notificationMode: NotificationMode;
  /**
   * After how many minutes without any progress a running turn is called stuck: the activity line
   * offers "Interrupt and continue", and a desktop notification is posted (#1396). `0` is off. One
   * of `STALL_MINUTES_OPTIONS`; per device, like {@link notificationMode}.
   */
  stallMinutes: number;
  /**
   * Whether a background task of a chat - a plugin job such as an image generation - finishing,
   * failing or getting stuck posts a desktop notification (#1387). On by default; per device, like
   * {@link notificationMode}, which still decides whether anything is posted at all.
   */
  notifyBackgroundTasks: boolean;
  /**
   * The model sources switched off in a machine's Models list ("Show"), per vendor. Persisted, so
   * a source a person hid stays hidden across restarts, and honoured by the menus a chat's model is
   * picked from as well as by the list itself. Per device, like the rest of this document.
   */
  hiddenModelSources: HiddenModelSources;
  /**
   * Single models hidden from a machine's model menus, per machine and engine, by identity (#1373).
   * Persisted per device like {@link hiddenModelSources}; see `HiddenModels` for why it lives here
   * rather than on the machine.
   */
  hiddenModels: HiddenModels;
  /**
   * The reasoning effort each vendor's new chats start at: the level last picked for that vendor,
   * in a chat or on the new-chat card. Persisted per device, like the model preferences beside it.
   * Absent leaves the level to the vendor.
   */
  effortByVendor: EffortByVendor;
  /**
   * The reasoning effort picked in a chat, by session id, for this run of the app. A chat with no
   * entry follows {@link effortByVendor}. Not persisted: the level a session runs at is the vendor's
   * once it restarts, so a stored entry would describe a choice the next message has to make again.
   */
  sessionEfforts: Readonly<Record<string, string>>;
  /**
   * Whether a chat's Summary card starts open, per mode (#1031): `wide` — pinned beside the text
   * column in a panel of its own at or above the breakpoint — and `narrow`, a popover behind the
   * header's toggle. **Global**, not per workspace: it describes how a person likes to read a chat,
   * and a card that reopened in every workspace after being closed in one would be re-closed forever.
   * Each explicit open or close rewrites its mode's default; see `useSummaryCard`.
   */
  summaryCard: SummaryCardPrefs;
  /**
   * Which of the card's sections the reader has folded away, by section id (#1077).
   *
   * **Global**, like {@link summaryCard} and for its reason: it describes how this person likes to
   * read a chat. Sparse, so an absent entry means the section is expanded - the default for every
   * one of them. See `summaryModel.ts` for the ids and why `git-*` is a string there rather than an
   * import from the plugin boundary.
   */
  summaryCardSections: SummaryCardSections;
  /**
   * How far each session's Subagents section is unfolded (#1077), by session id.
   *
   * **Per session, unlike {@link summaryCardSections}**: the fold is a preference, this is a claim
   * about one conversation's agents, and a session that ran forty of them should not leave the next
   * chat's section unfolded on its behalf. Sparse - `default` is the absence of an entry.
   */
  summarySubagents: SummarySubagentsPrefs;
  /**
   * The quietest machinery row a transcript will draw — `error` shows least, `trace` shows all.
   *
   * A conversation's transcript carries two kinds of thing: what was said, and the machinery around
   * it. The second used to arrive unfiltered, and it is not a small amount: measured over 496 local
   * Claude transcripts, four vendor phases alone accounted for 1,421 rows a reader had to scroll
   * past — background-task notifications, interruption markers, local command output and Codex
   * compaction summaries, several of them printing the vendor's raw payload verbatim.
   *
   * `info` out of the box, which withholds all four while keeping every row that reports something
   * that *happened to the conversation* — an interruption, a compaction, a rebind, an exit. See
   * `transcript/levels.ts` for the ladder and what sits on each rung.
   *
   * **Persisted, not per-session**, like the theme and the locale: it describes how this person
   * reads a transcript, and a setting that reset per session would be re-chosen constantly. Every
   * transcript in the window follows it, including a decrypted archive — the filter lives in the
   * converter, which both paths share.
   */
  logLevel: LogLevel;
  /** Persisted like the theme, and read by `AppShell` to decide whether to enforce buddy mode. */
  layoutMode: LayoutMode;
  /**
   * I4: per session, the right group's editors as they were when that session was
   * last on screen - identity, order, and which one was active.
   *
   * **Not persisted, and that is deliberate.** It describes a window's arrangement
   * rather than a preference: a resource remembered here is reopened on the next
   * session switch, and one that has since been deleted would be a list of files
   * that no longer exist waiting in localStorage for a machine that may not be the
   * one that wrote it. The editor part already persists what is open across a
   * reload; this only has to survive a session switch.
   */
  buddyReferences: Map<string, BuddyReferenceMemory>;
  fonts: FontSelection;
  /**
   * Themes read from the user's own theme files, and only those. Built-ins and plugin themes are
   * not stored: `theme/availableThemes.ts` derives the full list from this, the built-in array and
   * the local machine's plugin roster, so there is no second writer to race.
   */
  userThemes: Theme[];
  dockLayout?: unknown;
  keybindings: KeyBindings;
  /**
   * Past global-search queries, newest first and capped at {@link RECENT_SEARCH_LIMIT}.
   *
   * Persisted, unlike the results: a query is a sentence the user composed and may want again, and
   * it is small. The *results* are not stored at all - they would be a claim about machines that
   * were reachable at some past moment, which is the one thing this feature must never imply.
   */
  recentSearches: string[];
  org: OrgTree | undefined;

  setConnection(state: ConnectionState, error?: string, contextId?: ContextId): void;
  /**
   * Whether the relay behind a context can be reached. See {@link RelayReachability}.
   *
   * A no-op on the local context, and idempotent: the registry publishes on every socket event, and
   * the fan-out reconciler runs on every store update.
   */
  setRelayReachability(reachability: RelayReachability, contextId?: ContextId): void;
  /** Mirror the local daemon's relay bindings in. See {@link SessionState.daemonBindings}. */
  setDaemonBindings(bindings: readonly { relayUrl: string; machineId: string; workspaceId?: string; trustMode?: WorkspaceTrustMode }[] | undefined): void;
  /**
   * Apply a persisted snapshot into a relay context that has **no live roster yet**.
   *
   * Declines otherwise, which is what lets the disk read and the dial race safely in either order:
   * a live answer always wins, and testing the roster rather than a flag means there is no second
   * piece of state that could disagree with it.
   */
  seedRelaySnapshot(contextId: ContextId, snapshot: RelaySnapshot): void;
  /** Put a cached transcript in the pane when there is no live connection to attach to. */
  seedTranscript(contextId: ContextId, sessionId: string, events: readonly SessionEventMsg[]): void;
  /**
   * **This client has a working connection to this machine**, so its row is not a report about the
   * past — however the roster came to be on screen.
   *
   * Written when the fan-out reaches a machine without the relay's help, which today means the one
   * it dials over loopback during an outage. It writes the row if the roster lacks it and takes it
   * out of the seeded set either way, so the row keeps its `+` and its liveness.
   *
   * An action rather than a helper inside the controller because a scenario has to be able to pose
   * this state, and the alternative was a fixture re-implementing the rule beside the production
   * copy — which is exactly how the first version of the offline scenario came to be asserting
   * against itself instead of against the app.
   */
  markMachineReached(contextId: ContextId, machineId: string, name?: string): void;
  setTransportMode(info?: TransportInfo, contextId?: ContextId): void;
  setActiveSession(sessionId: string | undefined): void;
  /**
   * The reader closed this chat's view (#975): deselect it if it is the one on screen, and forget it
   * in every remembered slot so neither `useRememberedSession` nor a reload puts it back. The session
   * itself is untouched - it keeps running and stays listed.
   */
  deselectSession(sessionId: string): void;
  /** Report whether a session editor holds focus. See {@link SessionState.sessionEditorActive}. */
  setSessionEditorActive(active: boolean): void;
  /**
   * Point `activeProjectKey` at the project the focused tab belongs to.
   *
   * **Not `setActiveProjectKey`**, and the difference is not cosmetic. That one is a *choice*: it
   * writes selection memory and restores the session that project was last left on. Both are
   * wrong for a derived value -- the session restore would fight the derivation in a loop (focus
   * a session, derive its project, clear the session because that project has none remembered,
   * derive nothing), and the memory write would save settings on every tab switch.
   *
   * So this sets the key without touching the session, and **remembers a real project without
   * forgetting one**: `undefined` is the state a plugin tab puts the window in, and erasing the
   * memory there would make opening Settings cost you the project you were in.
   *
   * It does write selection memory, which the first version did not -- and that was a regression
   * with a long fuse. The session slot is keyed `(scope, projectKey)`, so a restart recalls the
   * project first and the session in it second; with nothing ever written to the project half,
   * `recallProject` returned nothing for every user who had never used the *old* switcher, and the
   * conversation they left open was not restored. Remembering the derived key restores exactly the
   * behaviour the chosen key used to provide.
   */
  setDerivedProjectKey(key: string | undefined): void;
  /**
   * Apply an authoritative roamed selection memory snapshot for one relay server (#2064).
   *
   * Replaces only `serverId`'s entries while leaving `"local"` and other servers untouched.
   * When this server is currently active, fills unset project/machine selections (or replaces them
   * on a 409 lineage conflict when `forceActive` is true).
   */
  hydrateRelaySelectionMemory(
    serverId: ContextId,
    remote: SelectionMemoryState,
    options?: { forceActive?: boolean },
  ): void;
  /** Record (or, with no `failure`, clear) this session's undelivered command. */
  setSendFailure(sessionId: string, failure?: SendFailure): void;
  /** Drop every recorded failure - what a deliberate disconnect and a fresh connection do. */
  clearSendFailures(): void;
  /** Record (or, with no `stop`, forget) this session's take-over stop. */
  setTakeoverStop(sessionId: string, stop?: TakeoverStop): void;
  /** Record (or, with no `failure`, dismiss) the spawn that produced no session. */
  setSpawnFailure(failure?: SpawnFailure): void;
  /** Hand a just-created subagent to the shell to open. */
  queueSubagentToOpen(sessionId: string): void;
  /** Say these have been opened. Only the named ids go, so a push that races the drain is kept. */
  takeSubagentsToOpen(sessionIds: readonly string[]): void;
  /** Leave `text` for `sessionId`'s composer. A second seed before the first is taken replaces it. */
  seedComposer(sessionId: string, text: string): void;
  /** Say the seed for `sessionId` was put in a composer, if it is still `text`. */
  takeComposerSeed(sessionId: string, text: string): void;
  /** Record a `pty.activity` edge for one session. See {@link SessionState.ptyIdle}. */
  setPtyIdle(sessionId: string, idle: boolean): void;
  /**
   * Replace one session's send queue with what the daemon just reported.
   *
   * A replace rather than a merge: `queue.state` is complete for the session, which is what lets an
   * empty list clear the strip. See {@link SessionState.queues}.
   */
  setQueue(sessionId: string, entries: readonly QueueEntry[]): void;
  /** Drop every queue — what a disconnect does, since these are one connection's news. */
  clearQueues(): void;
  /**
   * Replace one session's command advertisement. An empty list removes it.
   *
   * A replace rather than a merge, for {@link setQueue}'s reason: `session.commands` is complete
   * for the session, and that completeness is what lets a vendor's list shrink.
   */
  setCommands(sessionId: string, commands: readonly SlashCommand[]): void;
  /** Drop every advertisement — what a disconnect does. See {@link SessionState.commands}. */
  clearCommands(): void;
  /** Record whether a session's agent can steer. See {@link SessionState.steerable}. */
  setSteerable(sessionId: string, canSteer: boolean): void;
  /** Record the terminal size a snapshot reported. See {@link SessionState.ptySize}. */
  setPtySize(sessionId: string, size: { cols: number; rows: number }): void;
  /**
   * Forget one session's terminal state - what a rebind does to it.
   *
   * A restart replaces the PTY, so the previous binding's activity edge describes a process that no
   * longer exists and its size describes a screen nobody is looking at. Both have to go together and
   * without waiting for a closing edge that will never come.
   */
  forgetPtySession(sessionId: string): void;
  /**
   * Forget every terminal's activity and size - what a connection going away does.
   *
   * Both are what one connection reported: an `idle: false` whose matching `idle: true` was lost with
   * the socket would otherwise leave a session reading "working" for as long as the window stays open,
   * and a size belongs to a binding that may not survive the daemon that held it.
   */
  clearPtyState(): void;
  /** Record (or, with no `failure`, clear) a machine the pool cannot reach. */
  setMachineDialFailure(machineId: string, failure?: MachineDialFailure): void;
  /** Record or clear a machine's key refusal. See {@link SessionState.machineKeyRefusals}. */
  setMachineKeyRefusal(machineId: string, reason?: string): void;
  /** Forget every unreachable machine - what tearing the pool down does. */
  clearMachineDialFailures(): void;
  /**
   * A session list has been asked of this machine. See {@link SessionState.awaitingSessionList}.
   *
   * Both of these are idempotent and cheap on a repeat: a reconnect re-asks and re-answers for every
   * machine, and publishing a new Set for a fact already held would rebuild the chat list for
   * nothing.
   */
  awaitSessionList(machineId: string): void;
  /** That machine answered (or is gone). Nothing is outstanding for it any more. */
  settleSessionList(machineId: string): void;
  /** Nothing is outstanding at all - what tearing the pool down does, beside its dial failures. */
  clearAwaitedSessionLists(): void;
  setDaemonUrl(url: string): void;
  /**
   * Keep a registry base. **Refuses anything {@link parseRegistryUrl} refuses**, silently, because
   * the field beside it is what says why — a store that accepted `ftp://…` would persist a value
   * every later read has to re-refuse. The value stored is the trimmed one.
   */
  setRegistryUrl(url: string): void;
  /**
   * Record what the registry answered. A successful read also stamps
   * {@link SessionState.pluginCatalogCheckedAt} — one call, so the two can never disagree about
   * whether a check happened.
   */
  setPluginCatalog(snapshot: PluginCatalogSnapshot, at?: Date): void;
  /** See {@link SessionState.pluginUpdateCount}. */
  setPluginUpdateCount(count: number): void;
  setUserId(userId: string): void;
  /** Add or refresh names in {@link SessionState.knownUsers}. Later names win. */
  rememberUsers(users: readonly { userId: string; name: string }[], contextId?: string): void;
  /**
   * Forget every @-mention count in the active context.
   *
   * Called when the connection drops, so the reconnect's seed is authoritative rather than additive:
   * a badge cleared while this client was away is *absent* from the seed, not zeroed in it, so
   * keeping the old value would strand it on screen. Deliberately **not** exposed as a
   * per-session clear -- there is no caller who knows better than "all of them" here.
   */
  clearMentions(): void;
  /** Set the local workspace display name. Blank names are refused. */
  setName(name: string): void;
  /**
   * Persist a joined server, replacing the row for the same identity if there is one.
   *
   * Idempotent per *identity*, not per id - see the implementation for why an incoming
   * `serverId` never overwrites a stored one.
   */
  addServer(server: JoinedServer): void;
  /** By {@link JoinedServer.serverId}. Drops that server's pins with it. */
  removeServer(serverId: string): void;
  /**
   * Record the relay-only (hide-my-IP) preference for one server.
   *
   * Its own action rather than `addServer({ ...server, relayOnly })` at each call site, because
   * the preference lives in **two** places and both have to move together: the persisted server,
   * which is what the next connection reads (`requireActiveServer` -> the transport's
   * `relayOnly` option -> `iceTransportPolicy: "relay"`), and the context identity, which
   * `ensureContextForServer` copies it into once and then never revisits - that function returns
   * early for a context that already exists, so a toggle used to leave the identity holding the value
   * the server had at join time. Two writers of one fact is how they disagreed.
   *
   * **It does not touch a live connection.** The policy is fixed when a peer connection is built, so
   * changing it is a reconnect, and a reconnect is the caller's to ask for and the user's to consent
   * to. See `RelayOnlySwitch`.
   */
  setRelayOnly(serverId: string, relayOnly: boolean): void;
  ensureContextForServer(server: JoinedServer): void;
  pinWorkspace(pin: PinnedWorkspace): void;
  unpinWorkspace(pin: PinnedWorkspace): void;
  upsertContext(ctx: RelayContext): void;
  /**
   * Mutate one context and publish the result.
   *
   * `mutate` may return {@link UNCHANGED} to mean **"I changed nothing"**, which skips the publish
   * entirely. That is not an optimization detail the callers can ignore: a store publish notifies
   * every subscriber synchronously, and one of them refreshes every open tab's label, so a no-op
   * write on a hot path (a re-delivered replay event) costs as much as a real one.
   *
   * Only return it if the callback really left the draft alone. It runs before the return value is
   * seen, so a mutation followed by {@link UNCHANGED} is a change that gets discarded.
   */
  patchContext(contextId: ContextId, mutate: (ctx: RelayContext) => void | typeof UNCHANGED): void;
  removeContext(contextId: ContextId): void;
  setActiveScope(scope: ActiveScope): void;
  setMachines(machines: MachineRow[], contextId?: ContextId): void;
  /**
   * Replace one machine's advertised model list, wherever that machine is.
   *
   * The daemon answers a `machine.models` command with the state *after* it, so a write already
   * carries everything the roster needs -- and without writing it down, a model id added in machine
   * settings is invisible to the composer until the next connection re-advertises it, which is the
   * one thing somebody who just added it is about to try.
   *
   * Scoped by machine rather than by context because the caller has an id and not a context: the
   * settings modal is opened from a row, and under fan-out that row's machine may sit in a context
   * other than the active one.
   */
  setMachineModels(machineId: string, models: MachineModel[]): void;
  /**
   * Replace one machine's plugin roster in its owning connection context. Same shape as
   * {@link setMachineModels} and for the same reason: `machine.plugins.result` answers a
   * `machine.plugins.setEnabled` with the state *after* the change, and without writing it down a
   * disabled plugin would still show enabled to the session header's action row until the next
   * `machine.plugins.read`.
   */
  /**
   * Record one machine's roster and what its daemon can do with it. The third argument is the
   * capability: the older boolean alone, or the object that also carries `supportedLevels`.
   */
  setMachinePlugins(machineId: string, plugins: readonly MachinePluginStateMsg[], capability?: boolean | MachinePluginCapability, contextId?: ContextId): void;
  setMachinePluginsError(machineId: string, error: string): void;
  /** Drop a roster learned from a connection that no longer exists. */
  clearMachinePlugins(machineId: string): void;
  /** Drop every connection-scoped plugin roster without removing the machine rows themselves. */
  clearAllMachinePlugins(): void;
  /** Record which Node one machine's daemon resolves, from a `machine.node.result`. */
  setMachineNodeRuntime(machineId: string, nodeRuntime: NodeRuntimeResolutionMsg): void;
  /** Record one machine's prompt-enhancement snapshot (#1001), from a read, a write or a broadcast. */
  setMachinePromptEnhancement(machineId: string, promptEnhancement: PromptEnhancementSnapshot): void;
  /** Record one machine's computer use, from a read, a write, an install or a broadcast. */
  setMachineComputerUse(machineId: string, computerUse: ComputerUseSnapshot): void;
  applyRegistryEvent(event: RegistryEvent, contextId?: ContextId): void;
  removeMachineSessions(machineId: string, contextId?: ContextId): void;
  removeMachineProjects(machineId: string, contextId?: ContextId): void;
  setThemeId(id: string): void;
  setThemeMode(mode: ThemeMode): void;
  setLocale(locale: LocaleSetting): void;
  /** See {@link SessionState.longContext}. Persisted like the theme and the locale. */
  setLongContext(on: boolean): void;
  /** See {@link SessionState.autoInstallUpdates}. Set from the update banner's third option. */
  setAutoInstallUpdates(on: boolean): void;
  /** See {@link SessionState.lastSeenVersion}. Set when "What's new" closes, or silently on a fresh install. */
  setLastSeenVersion(version: string): void;
  /** See {@link SessionState.replyLanguage}. Set from Settings › Appearance. */
  setReplyLanguage(setting: ReplyLanguageSetting): void;
  /** See {@link SessionState.autoRegisterFolders}. Set from the quick setup's import step or the home page; marks it {@link SessionState.autoRegisterChosen}. */
  setAutoRegisterFolders(on: boolean): void;
  /** Record folders as handled. See {@link SessionState.autoRegisteredFolders}. */
  markAutoRegistered(keys: readonly string[]): void;
  /** See {@link SessionState.turnLockExperiment}. Set from Settings › Experiments. */
  setTurnLockExperiment(on: boolean): void;
  /** See {@link SessionState.remoteFeaturesExperiment}. Set from Settings › Experiments. */
  setRemoteFeaturesExperiment(on: boolean): void;
  /** See {@link SessionState.showAutomatedSessions}. Set from Settings › General and the list. */
  setShowAutomatedSessions(on: boolean): void;
  /** See {@link SessionState.sessionSidebarWidth}. Set when a drag of the column's edge ends. */
  setSessionSidebarWidth(width: number): void;
  /** See {@link SessionState.sessionSidebarHidden}. Set from the rail and the `toggleSidebar` chord. */
  setSessionSidebarHidden(hidden: boolean): void;
  /** See {@link SessionState.workspaceRailAutoHide}. Set from the rail's pin and the `toggleRailAutoHide` chord. */
  setWorkspaceRailAutoHide(autoHide: boolean): void;
  /** See {@link SessionState.notificationMode}. Set from Settings › Notifications. */
  setNotificationMode(mode: NotificationMode): void;
  /** See {@link SessionState.stallMinutes}. Set from Settings › Notifications. */
  setStallMinutes(minutes: number): void;
  /** See {@link SessionState.notifyBackgroundTasks}. Set from Settings › Notifications. */
  setNotifyBackgroundTasks(on: boolean): void;
  /** See {@link SessionState.hiddenModelSources}. Set from a machine's Models list. */
  setHiddenModelSources(vendor: Vendor, hidden: readonly ModelSourceTag[]): void;
  /** See {@link SessionState.hiddenModels}. Set from a machine's Models list. */
  setHiddenModels(machineId: string, vendor: Vendor, ids: readonly string[]): void;
  /**
   * Pick a reasoning effort for `vendor`: for the chat `sessionId` when there is one, and as what the
   * vendor's next new chat starts at either way. See {@link SessionState.effortByVendor}.
   */
  setEffort(vendor: Vendor, sessionId: string | undefined, effort: string): void;
  /** Record `effort` as the chat's own, leaving the vendor's preference alone. */
  pinSessionEffort(sessionId: string, effort: string): void;
  /** See {@link SessionState.summaryCard}. Set by opening or closing a chat's Summary card. */
  setSummaryCardDefault(mode: SummaryCardMode, open: boolean): void;
  /**
   * Fold or unfold one of the card's sections (#1077).
   *
   * `false` **withdraws** the entry rather than storing it, exactly as `setMachineCollapsed` does:
   * expanded is the default, so the document holds only the sections the reader has folded.
   */
  setSummarySectionFolded(id: SummarySectionId, folded: boolean): void;
  /**
   * Move one session's Subagents section between its three states (#1077). `"default"` withdraws
   * the entry, for {@link setSummarySectionFolded}'s reason.
   */
  setSummarySubagentsView(sessionId: string, view: SummarySubagentsView): void;
  /** See {@link SessionState.logLevel}. Set from Appearance settings. */
  setLogLevel(level: LogLevel): void;
  setLayoutMode(mode: LayoutMode): void;
  /** Record one session's right group. See {@link SessionState.buddyReferences}. */
  rememberBuddyReferences(sessionId: string, memory: BuddyReferenceMemory): void;
  setFonts(fonts: FontSelection): void;
  setUserThemes(themes: Theme[]): void;
  setDockLayout(layout: unknown): void;
  /** A complete list may remove absent sessions; a partial relay list only upserts. */
  applyEvent(event: DaemonEventMsg, contextId?: ContextId, completeSessionList?: boolean): void;
  /**
   * `applyEvent` for a run of `session.event` frames, folded into **one** publish.
   *
   * Same routing, same provenance rule and same de-duplication as the single-event case: this is
   * the batched spelling of it, not a second policy. What it removes is the per-frame overhead,
   * which is the whole cost of opening a long session - a `session.attach` replays up to the ring's
   * 1000 events one frame at a time, and each one used to allocate a `contexts` Map, a
   * `transcripts` Map, a fresh events array and a projected state object, then run every mounted
   * selector synchronously.
   *
   * Measured on 2026-08-28: N sequential appends cost 3,824ms at N=4,000 and scaled quadratically,
   * because the transcript's conversion memo is O(held) per publish and was being asked N times.
   * One conversion over the largest real session in the local corpus (11,335 events) is 5.1ms. The
   * quadratic was never slow calls; it was the count of them.
   */
  applySessionEvents(events: readonly SessionEventMsg[], contextId?: ContextId): void;
  /**
   * Fold one `session.history` page into {@link SessionState.history}.
   *
   * **Prepends**, because a page always covers the stretch *below* what is already held: the reader
   * scrolls up, the cursor moves back, and each answer is older than the last.
   *
   * De-duplicated on `seq`, which is a transcript byte offset and therefore stable across windows
   * (`packages/protocol/src/history.ts` says why that matters). So a page re-requested after a
   * reconnect, or one whose window overlapped its predecessor's, costs a comparison rather than a
   * duplicated message.
   *
   * `cursor`/`hasMore` are taken from **this** page, since they describe the oldest thing held --
   * which is exactly what a page prepended at the front becomes.
   *
   * **Dropped for a session that is not on the roster.** See the guard in the implementation.
   */
  applyHistoryPage(
    sessionId: string,
    /**
     * `before` is the cursor the page was asked for with, when it was asked for with one: a page
     * that no longer continues the slice is dropped. See the implementation.
     */
    page: { events: readonly SessionEventMsg[]; cursor?: string; hasMore: boolean; before?: string },
    contextId?: ContextId,
  ): void;
  /**
   * A panel opened this session: mark it recently viewed for the history budget's eviction order,
   * and clear an eviction tombstone so its history is read again. A no-op for a session with no
   * slice yet — its first page stamps `viewedAt` itself.
   */
  touchHistory(sessionId: string, contextId?: ContextId): void;
  /** Record whether the background reader is reading this session's history now. */
  setHistoryReading(sessionId: string, reading: boolean): void;
  /** Record whether a panel has this session open, for the history budget's eviction. */
  setHistoryOpen(sessionId: string, open: boolean): void;
  /** Release a closed pane's payloads; the roster, drafts and send state remain available. */
  releaseTranscript(sessionId: string, contextId: ContextId): void;

  setKeybindings(bindings: KeyBindings): void;
  /** Push a query onto the recent list, newest first, de-duplicated. Empty text is ignored. */
  rememberSearch(query: string): void;
  /** Forget every past query. The list is a record of what the user typed, so it must be erasable. */
  clearRecentSearches(): void;
  setMachineCollapsed(machineId: string, collapsed: boolean): void;
  /** Fold or unfold one project heading's chats. Persists; `false` withdraws the entry. */
  setProjectCollapsed(groupKey: string, collapsed: boolean): void;
  /** Enable or disable an installed app-level plugin without uninstalling it. Persists. */
  setAppPluginEnabled(pluginId: string, enabled: boolean): void;
  /** Add or remove one plugin from the app-wide installed set (spec §3). Persists. */
  setPluginInstalled(pluginId: string, installed: boolean): void;
  /**
   * Record the installed set for an install that never had one; a no-op once any answer exists.
   * The seed is what the machine had enabled **plus** {@link DEFAULT_INSTALLED_PLUGINS}.
   */
  seedInstalledPlugins(pluginIds: readonly string[]): void;
  /** Replace the widget preferences wholesale; `workbench/pluginWidgets.ts` is the only writer. */
  setPluginWidgets(prefs: Record<string, PluginWidgetPrefs>): void;
  /** Turn the plugin-confirmation bypass on or off. See {@link SessionState.pluginConfirmationsOff}. */
  setPluginConfirmationsOff(off: boolean): void;
  /**
   * Record the reader's expansion choice for one round, or withdraw it with `undefined`.
   *
   * `slot` comes from `roundSlot`/`toolRunSlot` in `roundMemory.ts` rather than being built here, so
   * the two halves of the key are minted in one place.
   */
  setRoundExpanded(slot: string, choice: boolean | undefined): void;
  /** Set one machine's session-list order and horizon. See {@link SessionState.machineSessionViews}. */
  setSessionPinned(machineId: string, sessionId: string, pinned: boolean): void;
  /** Pin a project to the top of the chat list. See {@link SessionState.pinnedProjects}. */
  setProjectPinned(entryKey: string, pinned: boolean): void;
  /** Keep these unclaimed local folders listed. See {@link SessionState.localKeptFolders}. */
  keepLocalFolders(entryKeys: readonly string[]): void;
  /**
   * Name a local project. The name is the one thing a local project has that the daemon's registry
   * has no field for, and this is the only place it is written.
   *
   * A workspace project is not named here — the relay holds that name and `renameOrgProject` writes
   * it — and this is a no-op for one, because the caller is expected to route by the record's scope
   * (`ProjectGeneralSection`). It writes unconditionally rather than refusing an unknown key: a name
   * is stored by the root folder's identity, which only the caller can know, so a refusal here could
   * not tell "not a project" from "not this machine's" without re-deriving what it deliberately does
   * not re-derive.
   */
  renameLocalProject(key: string, name: string): void;
  /**
   * Drop a deleted local project's name, so a folder registered at the same root later starts from
   * its directory's name rather than inheriting one from a project the user deleted. Written like a
   * rename -- it is the user's own action -- so it persists even on a volatile launch.
   */
  forgetLocalProjectName(key: string): void;
  /**
   * Carry a local project's name across a **promotion** — the daemon re-rooting a project on a
   * different folder of its own, keeping every id. See `localProjects.ts` `carryPromotedName`.
   *
   * A consequence of a user action rather than a user action itself, so it is written like one: the
   * carry persists, because it cannot be recomputed later — it is read off the roster *before* the
   * promoted folder lost its parent. But a launch whose settings document could not be read holds
   * the carry in memory only, matching `keepLocalFolders`: a document boot could not parse is left
   * on disk for hand recovery, and this must not be the write that replaces it.
   *
   * Read from the **context's roster as it stands**, which is the pre-event one because the caller
   * runs this before the upsert that applies the event.
   */
  adoptPromotedProjectName(promoted: ProjectInfo, contextId: ContextId): void;
  /** Pin one plugin contribution above the chats. See {@link SessionState.pinnedPlugins}. */
  setPluginPinned(machineId: string, contributionRef: string, pinned: boolean): void;
  /** Scope the sidebar to one machine. See {@link SessionState.activeMachineId}. */
  setActiveMachineId(machineId: string | undefined): void;
  setMachineSessionView(machineId: string, view: MachineSessionView): void;
  /**
   * Forget every machine's session-list choice.
   *
   * For the scenario harness, which shares one origin across every scenario it renders, so a
   * scenario that narrows a window would otherwise leak it into the next one navigated to.
   */
  clearMachineSessionViews(): void;
  /** Merge a patch into one machine's draft, creating it if absent. */
  setDraft(machineId: string, patch: Partial<DraftChat>): void;
  rememberChatLocation(key: string, location: DraftLocation): void;
  setForkDraft(id: string, draft: ForkDraft | undefined): void;
  discardDraft(machineId: string): void;
  /** The draft's tab was closed. Keeps it only if it is durable; see `draftIsDurable`. */
  closeDraft(machineId: string): void;
  /** Which draft the editor area is showing, or `undefined` when it is showing a session. */
  setActiveDraft(machineId: string | undefined): void;
  setActiveProjectKey(key: string | undefined): void;
  setOrgTree(tree: OrgTree | undefined, contextId?: ContextId): void;
  /**
   * Record `GET /machines/access`. A whole-map replace, because the route answers with the whole
   * list and a merge would leave a machine the user just lost access to wearing its old badge
   * forever. See {@link RelayContext.machineAccess}.
   *
   * It takes the **rows**, not two maps, and derives both here: the answer carries one permission
   * and one sharing state per machine, and a caller splitting them would be a second place that has
   * to remember they came from one fetch. The whole-map replace argument applies to `sharing` twice
   * over -- a machine whose owner just switched it off must not keep the shared glyph.
   */
  setMachineAccess(rows: readonly MachineAccess[], contextId?: ContextId): void;
  /**
   * The **first** `GET /machines/access` for this context has been sent.
   *
   * A no-op from any status but `unasked`, and both exclusions matter:
   *
   * - from `loaded`, because a refresh in flight is not a reason to stop believing the permission
   *   already on screen;
   * - from `failed`, because `pending` is the *optimistic* status and optimism is only ever
   *   justified by ignorance. Once a fetch has failed, letting the next attempt re-enter `pending`
   *   would unlock the settings page for the length of every retry -- and the org-tree retry loop
   *   calls this on a timer, so that is a lock flickering open on its own rather than a moment.
   *   (Raised by an independent review, twice over.)
   *
   * See {@link MachineAccessStatus}.
   */
  setMachineAccessPending(contextId?: ContextId): void;
  /**
   * The fetch threw and nothing has ever answered for this context — the state that used to be
   * indistinguishable from "not asked yet", and therefore from permission to edit (#439).
   *
   * Also a no-op once an answer has landed, for the reason {@link MachineAccessStatus} gives: a
   * failed refresh is not evidence that the answer changed.
   */
  setMachineAccessFailed(contextId?: ContextId): void;
  applyOrgEvent(event: OrgEvent, contextId?: ContextId): void;
}

const STORAGE_KEY = "kax.settings";

interface PersistedSettings {
  quickSetup: QuickSetupProgress;
  daemonUrl: string;
  /** See {@link SessionState.registryUrl}. */
  registryUrl: string;
  /** See {@link SessionState.pluginCatalogCheckedAt}. The catalog itself is not persisted. */
  pluginCatalogCheckedAt?: string;
  userId: string;
  name: string;
  lastContextId?: string;
  lastServerId?: string;
  servers: JoinedServer[];
  pinnedWorkspaces: PinnedWorkspace[];
  themeId: string;
  themeMode: ThemeMode;
  locale: LocaleSetting;
  longContext: boolean;
  autoInstallUpdates: boolean;
  /** See {@link SessionState.lastSeenVersion}. Absent in a fresh install's defaults. */
  lastSeenVersion?: string | null;
  /** Absent in every document written before #1383, which reads as `off`. */
  replyLanguage?: ReplyLanguageSetting;
  autoRegisterFolders: boolean;
  /** See {@link SessionState.autoRegisteredFolders}. */
  autoRegisteredFolders?: string[];
  /** See {@link SessionState.autoRegisterChosen}. */
  autoRegisterChosen?: boolean;
  turnLockExperiment: boolean;
  remoteFeaturesExperiment: boolean;
  showAutomatedSessions: boolean;
  sessionSidebarWidth: number;
  sessionSidebarHidden: boolean;
  workspaceRailAutoHide: boolean;
  notificationMode: NotificationMode;
  stallMinutes: number;
  notifyBackgroundTasks: boolean;
  hiddenModelSources: HiddenModelSources;
  hiddenModels: HiddenModels;
  effortByVendor: EffortByVendor;
  summaryCard: SummaryCardPrefs;
  /** See {@link SessionState.summaryCardSections}. */
  summaryCardSections: SummaryCardSections;
  /** See {@link SessionState.summarySubagents}. */
  summarySubagents: SummarySubagentsPrefs;
  logLevel: LogLevel;
  layoutMode: LayoutMode;
  fonts: FontSelection;
  dockLayout?: unknown;
  keybindings: KeyBindings;
  selectionMemory: SelectionMemory;
  collapsedMachines: Record<string, true>;
  collapsedProjects: Record<string, true>;
  installedPlugins?: string[];
  zeroPluginsSplitVersion?: number;
  /** `1` once the Git plugin has been added to an existing installed set (see the loader). */
  gitPanelDefaultVersion?: number;
  /** `2` once the full core set, including providers, has been added to an existing installed set. */
  corePluginDefaultVersion?: number;
  /** Installed app-level plugins temporarily turned off on this client. */
  disabledAppPlugins?: string[];
  pluginWidgets: Record<string, PluginWidgetPrefs>;
  /** See {@link SessionState.pluginConfirmationsOff}. */
  pluginConfirmationsOff: boolean;
  roundMemory: RoundMemory;
  machineNames: Record<string, string>;
  machineSessionViews: Record<string, MachineSessionView>;
  pinnedSessions: Record<string, true>;
  pinnedProjects: Record<string, true>;
  pinnedPlugins: Record<string, true>;
  lastChatLocations: DraftLocations;
  /** See {@link SessionState.localKeptFolders}. */
  localKeptFolders: string[];
  /**
   * See {@link SessionState.localKeptBefore}. A document with neither this nor `localKeptFolders`
   * predates #944, and reading one sets it.
   */
  localKeptBefore: string | undefined;
  /**
   * Set only on the fallback for a document that could not be parsed, and never written: see
   * {@link SessionState.localKeptVolatile}.
   */
  settingsUnreadable?: true;
  drafts: DraftMap;
  forkDrafts: ForkDraftMap;
  /** Past search queries, newest first. See {@link SessionState.recentSearches}. */
  recentSearches: string[];
  /** See {@link SessionState.localProjectNames}. Absent means none, which is also an unreadable map. */
  localProjectNames?: LocalProjectNames;
}

/**
 * The stored shape of the field {@link SelectionMemory} replaced.
 *
 * A single global `activeProjectKey`, with no scope attached. It is still *read*, once, to seed the
 * memory of the scope the launch that wrote it was on - see `loadSettings` - and never written
 * again. Without that the first boot after upgrading forgets whichever project the user had open.
 */
type StoredActiveProjectKey = { activeProjectKey?: unknown };

/**
 * The three shapes a server can have **in storage**, newest first: a `serverId` (this version), an
 * `accountId` (the version that called a membership an account), or neither (every version that
 * keyed a context by its relay url). A pin has the same three, its oldest naming a `relayUrl`.
 * `loadSettings` upgrades all of them on the way in.
 */
type StoredServer = Omit<JoinedServer, "serverId"> & { serverId?: string; accountId?: string };
type StoredPin = { workspaceId: string; serverId?: string; accountId?: string; relayUrl?: string; name?: string };

/**
 * The `name` half of a stored pin, or nothing.
 *
 * Spread rather than assigned so that an absent name stays absent under
 * `exactOptionalPropertyTypes`, and validated rather than trusted because `settings.json` is a file
 * on disk that a person can edit: a non-string here would reach `initials()`, which calls `.trim()`.
 * An empty name is dropped for the same reason it would be useless - the rail falls back to the id,
 * which at least identifies the workspace.
 */
function namePart(pin: StoredPin): { name?: string } {
  return typeof pin.name === "string" && pin.name.trim() !== "" ? { name: pin.name } : {};
}

function isRelayUser(value: unknown): value is RelayUser {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.relayUrl === "string"
    && typeof candidate.userId === "string"
    && typeof candidate.publicKey === "string"
    && typeof candidate.secretKey === "string"
    && typeof candidate.displayName === "string"
    && (candidate.relayOnly === undefined || typeof candidate.relayOnly === "boolean");
}

/**
 * What a launch with nothing stored starts from.
 *
 * Computed per call rather than held as a constant because `userId` is random: two callers that
 * both fall back must not be handed the *same* generated id, and a module constant would also be
 * shared mutable state across the tests that construct a store each.
 */
/** What this install calls its user before the desktop app has said who is logged in. */
export const DEFAULT_LOCAL_NAME = "Me";

/** `n` random lower-case letters and digits. */
function randomIdChars(n: number): string {
  let out = "";
  while (out.length < n) out += Math.random().toString(36).slice(2);
  return out.slice(0, n);
}

/**
 * Whether `name` is still a placeholder this install made up, rather than one a person or the OS
 * gave it: the default name, or the old default of the id itself (`gui-4k2j9x`).
 */
export function isPlaceholderName(name: string, userId: string): boolean {
  return name === DEFAULT_LOCAL_NAME || name === "" || (name === userId && /^(gui|local)-[a-z0-9]+$/.test(userId));
}

function defaultSettings(): PersistedSettings {
  // `local-` + 8 characters: this install's id on its own machine. Never shown — see `name`.
  const userId = `local-${randomIdChars(8)}`;
  return {
    quickSetup: parseQuickSetup(undefined, true),
    daemonUrl: "ws://127.0.0.1:7878",
    // The official catalog, so a fresh install has something to browse. A self-hosted fork points
    // the *setting* at its own registry; the dev stack's `http://localhost:8792` is that setting's
    // value on a developer's machine and never this default.
    registryUrl: DEFAULT_REGISTRY_URL,
    userId,
    // A name a person reads, not the id: "Me" until the desktop app supplies the login name
    // (`adoptLoginName`). The id was the name once, which is how chats came to say "gui-4k2j9x".
    name: DEFAULT_LOCAL_NAME,
    themeId: DEFAULT_THEME.id,
    themeMode: "system",
    locale: "system",
    // On out of the box. See {@link SessionState.longContext}.
    longContext: true,
    // Off out of the box, unlike `longContext`: this one installs software without being asked, so
    // it waits for an explicit yes. See {@link SessionState.autoInstallUpdates}.
    autoInstallUpdates: false,
    // Off out of the box: nothing is added to anybody's prompts until they ask. See
    // {@link SessionState.replyLanguage}.
    replyLanguage: DEFAULT_REPLY_LANGUAGE,
    // On for a fresh install; `parseSettings` turns it off for an existing document. See
    // {@link SessionState.autoRegisterFolders}.
    autoRegisterFolders: true,
    // Off out of the box: the alpha ships shared-queue. See {@link SessionState.turnLockExperiment}.
    turnLockExperiment: false,
    // Off out of the box: the first public release is local-only. See
    // {@link SessionState.remoteFeaturesExperiment}.
    remoteFeaturesExperiment: false,
    // Hidden out of the box. See {@link SessionState.showAutomatedSessions}.
    showAutomatedSessions: false,
    // The width the column had while it was fixed, and shown. See {@link SessionState.sessionSidebarWidth}.
    sessionSidebarWidth: SESSION_SIDEBAR_DEFAULT_WIDTH,
    sessionSidebarHidden: false,
    workspaceRailAutoHide: false,
    // Only while the app is not in front. See {@link SessionState.notificationMode}.
    notificationMode: DEFAULT_NOTIFICATION_MODE,
    // See {@link SessionState.stallMinutes}.
    stallMinutes: DEFAULT_STALL_MINUTES,
    // See {@link SessionState.notifyBackgroundTasks}.
    notifyBackgroundTasks: true,
    // Every source shown. See {@link SessionState.hiddenModelSources}.
    hiddenModelSources: {},
    hiddenModels: {},
    // The vendor's own level. See {@link SessionState.effortByVendor}.
    effortByVendor: {},
    // Pinned when there is room, behind the toggle when there is not. See {@link SessionState.summaryCard}.
    summaryCard: DEFAULT_SUMMARY_CARD_PREFS,
    // Every section expanded, and every session's Subagents section in its default state: the
    // absence of an entry is the default for both. See {@link SessionState.summaryCardSections}.
    summaryCardSections: {},
    summarySubagents: {},
    // See {@link SessionState.logLevel}: withholds the four noisiest vendor phases and keeps
    // everything that reports something happening to the conversation.
    logLevel: DEFAULT_LOG_LEVEL,
    layoutMode: DEFAULT_LAYOUT_MODE,
    fonts: DEFAULT_FONTS,
    servers: [],
    pinnedWorkspaces: [],
    keybindings: DEFAULT_KEYBINDINGS,
    selectionMemory: emptySelectionMemory(),
    collapsedMachines: {},
    collapsedProjects: {},
    pluginWidgets: {},
    pluginConfirmationsOff: false,
    roundMemory: {},
    machineNames: {},
    machineSessionViews: {},
    pinnedSessions: {},
    pinnedProjects: {},
    pinnedPlugins: {},
    lastChatLocations: {},
    // A launch with nothing stored is a fresh install: it infers no project (#944).
    localKeptFolders: [],
    localKeptBefore: undefined,
    localProjectNames: {},
    drafts: emptyDrafts(),
    forkDrafts: {},
    recentSearches: [],
  };
}

/** The stored kept-folder list, validated entry by entry. Anything that is not a list is none. */
function loadKeptFolders(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}

/**
 * The #944 upgrade moment for a document that exists, or `undefined` for one written after it.
 *
 * A stored moment is kept. A document with no kept list at all was written before #944, so this
 * launch is the upgrade and the moment is now. A document with a kept list and no moment was written
 * by a fresh install of this version, which keeps nothing it did not import.
 */
function loadKeptBefore(parsed: { localKeptFolders?: unknown; localKeptBefore?: unknown }): string | undefined {
  if (typeof parsed.localKeptBefore === "string" && !Number.isNaN(Date.parse(parsed.localKeptBefore))) {
    return parsed.localKeptBefore;
  }
  return Array.isArray(parsed.localKeptFolders) ? undefined : new Date().toISOString();
}

/**
 * Validate a stored keybinding record, member by member.
 *
 * Not spread, and this is the bug that motivated writing it: {@link KeyBindings} gained a third
 * member, and every document written before that has only two. A spread would put `undefined` into
 * a slot typed `string`, and `useKeybindings` compares each keypress against these values - so the
 * new chord would be dead on precisely the installs that have been running longest, with nothing to
 * say why. A member that is not a non-empty string falls back to the default for that member alone.
 */
function loadKeybindings(value: unknown, fallback: KeyBindings): KeyBindings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fallback;
  const stored = value as Record<string, unknown>;
  const pick = (key: keyof KeyBindings): string =>
    typeof stored[key] === "string" && stored[key].length > 0 ? (stored[key] as string) : fallback[key];
  return {
    navBack: pick("navBack"),
    navForward: pick("navForward"),
    openSearch: pick("openSearch"),
    closeSession: pick("closeSession"),
    toggleSidebar: pick("toggleSidebar"),
    toggleRailAutoHide: pick("toggleRailAutoHide"),
    enhancePrompt: pick("enhancePrompt"),
  };
}

/** A stored RFC 3339 timestamp, or nothing when it is not one. */
function timestampOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : undefined;
}

/** A stored registry base if the field would have accepted it, else the default. */
function registryUrlOr(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const parsed = parseRegistryUrl(value);
  return parsed.ok ? parsed.url : fallback;
}

/**
 * Validate a stored recent-search list.
 *
 * Capped on the way *in* as well as on the way out: a document written by a future build with a
 * longer list must not make this one render a hundred rows, and a hand-edited array of objects must
 * not reach a component that expects strings.
 */
function loadRecentSearches(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const text = entry.trim();
    if (text.length === 0 || out.includes(text)) continue;
    out.push(text);
    if (out.length >= RECENT_SEARCH_LIMIT) break;
  }
  return out;
}

/**
 * Validate a stored collapsed-machines record.
 *
 * Only `true` is accepted as a value, so a `false` written by a future build that decided to store
 * both states reads as "not collapsed" rather than as a truthy object. Keys are taken as they come:
 * a machine id the roster no longer has costs one dead entry, and dropping it here would forget the
 * fold on a machine that is merely offline.
 */
/**
 * `undefined` for anything but an array: absence is the "never recorded" state and must not be
 * invented.
 *
 * A built-in's flat id is read as the namespaced one it was renamed to (`builtinPluginIds.ts`).
 * Read-time rather than a one-shot rewrite, because that is what makes it *once*: the value is
 * persisted in its migrated form by the next write, and mapping an already-migrated id is a no-op,
 * so nothing has to remember whether the rename has happened. A document holding both forms --
 * possible only across a downgrade and back -- collapses to one entry, or the plugin would be
 * offered twice.
 */
function loadInstalledPlugins(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const migrated = value
    .filter((id): id is string => typeof id === "string" && id.length > 0)
    .map(migratedPluginId);
  return [...new Set(migrated)];
}

function loadCollapsedMachines(value: unknown): Record<string, true> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const collapsed: Record<string, true> = {};
  for (const [machineId, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === true) collapsed[machineId] = true;
  }
  return collapsed;
}

/**
 * One remembered folder per machine, with anything that is not a path dropped.
 *
 * Same shape of validation as {@link loadCollapsedMachines}, and same reason: this document is
 * hand-editable and older launches wrote versions of it that knew nothing about this field.
 */
/**
 * The context every window starts on, and the one whose machine row is a placeholder.
 *
 * Named because three rules turn on it now: which context a stray `setMachines` lands in, which
 * remembered name is not worth keeping, and which roster holds *this box* — the one machine whose
 * daemon the app's own settings may configure.
 *
 * Exported for the third of those. A second file spelling `"local"` for itself would be a duplicate
 * of a constant whose whole point is that one place decides it.
 */
export const LOCAL_CONTEXT_ID = "local";

/**
 * The remembered names, minus the one entry that should never have been written.
 *
 * `"local"` is kaxd's id for itself while it is bound to no relay, so no relay roster ever carries
 * that id and **nothing can correct an entry filed under it**. Builds before `setMachines` stopped
 * recording the local context's placeholder wrote `{"local": "This machine"}` into this document,
 * and `nameFor` then titled every off-roster row for the seed id after it — a machine called "This
 * machine" that no machine ever was, sitting in the sidebar beside the real ones.
 *
 * Dropped on the way in because fixing the write site cannot reach a document already on disk. The
 * sibling case needs no migration: a name mis-filed under a real cuid is overwritten by that
 * machine's next roster push, which is the correction this key can never get.
 */
function loadMachineNames(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([machineId, name]) =>
    machineId !== LOCAL_CONTEXT_ID && typeof name === "string" && name !== ""));
}

/**
 * Parse and upgrade one stored settings blob, whoever stored it.
 *
 * Split out of `loadSettings` when config moved to `~/.kax`, so that **both** sources go through
 * the same parser: every legacy upgrade below (`relayUser`, `accountId`, relay-url-keyed pins and
 * `lastContextId`, and the single global `activeProjectKey`) has to apply to a blob read out of a
 * file exactly as it did to one read out of `localStorage`. Two parsers would mean a desktop install
 * that upgraded once in the browser era and then never again.
 *
 * `upgraded` is the caller's cue to write the result back; this function never writes, because the
 * two callers write to different places.
 */
function parseSettings(raw: string | null | undefined): {
  settings: PersistedSettings;
  upgraded: boolean;
  /**
   * This read upgraded the document past #944: it set `localKeptBefore`. Reported apart from
   * `upgraded` because it is the one upgrade both targets write back, once. An unwritten moment
   * would be re-taken as a later "now" at every launch, and a folder first used in between would be
   * kept as though it predated the upgrade.
   */
  keptBeforeSet: boolean;
  /** Missing core plugins were added and must be saved by either config target. */
  corePluginsAdded?: boolean;
} {
  const fallback = defaultSettings();
  if (raw === null || raw === undefined) return { settings: fallback, upgraded: false, keptBeforeSet: false };
  /*
    A document that exists and is empty -- a truncated file -- is not a fresh install: it may be what
    is left of settings from before #944, and treating it as fresh would hide every folder it listed.
    It has nothing in it to recover, so the moment is written like any upgrade's.
  */
  if (raw.trim() === "") {
    return { settings: { ...fallback, quickSetup: parseQuickSetup(undefined), localKeptBefore: new Date().toISOString(), autoRegisterFolders: false, lastSeenVersion: null }, upgraded: false, keptBeforeSet: true };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<Omit<PersistedSettings, "servers" | "pinnedWorkspaces">> & {
      pinnedWorkspaces?: unknown;
      servers?: unknown;
      relayAccounts?: unknown;
      relayUser?: unknown;
      workspaces?: unknown;
      legacyMigratedAt?: unknown;
    } & StoredActiveProjectKey;
    /*
     * Three upgrades, oldest first.
     *
     * `relayUser` was the single-identity era: one relay, one identity, no list. It becomes a
     * one-element list, exactly as before.
     *
     * Then the list, under `relayAccounts` and keyed by `accountId` - the era that called a
     * membership an account. There is no account any more (the local workspace needs no identity at
     * all), so the key becomes `servers` and the field `serverId`. The *value* is untouched: an
     * `accountId` was already `relayUrl#userId`, which is what {@link deriveServerId} still mints,
     * so a rename is the whole migration and a `lastContextId` naming one keeps resolving.
     *
     * The oldest list had neither: no id at all, and pins named a `relayUrl`, because the relay url
     * *was* the identity. Every such row gets the derived id, and every pin is rewritten to the id
     * of the row on its relay. A pin naming a relay with no server is dropped rather than kept
     * unresolvable - the same "treat as absent" rule `boot.ts` applies to a `lastContextId` it
     * cannot place.
     *
     * That oldest data cannot contain two rows on one relay, so "the row on this relay" is
     * unambiguous whenever a legacy pin resolves: the version that wrote those blobs replaced by
     * relay url (`addServer` filtered `existing.relayUrl !== server.relayUrl`), so joining as a
     * second user on a server *overwrote* the first and the list held at most one row per relay.
     * Hand-edited storage could hold two; the first would then take the relay-keyed pins, which is
     * why this is stated rather than assumed silently.
     */
    const newest = Array.isArray(parsed.servers) ? parsed.servers as StoredServer[] : undefined;
    const legacyAccounts = Array.isArray(parsed.relayAccounts) ? parsed.relayAccounts as StoredServer[] : undefined;
    const older: StoredServer[] = legacyAccounts
      ?? (isRelayUser(parsed.relayUser)
        ? [{
            relayUrl: parsed.relayUser.relayUrl,
            userId: parsed.relayUser.userId,
            publicKey: parsed.relayUser.publicKey,
            secretKey: parsed.relayUser.secretKey,
            displayName: parsed.relayUser.displayName,
            relayOnly: parsed.relayUser.relayOnly,
          }]
        : []);
    /*
     * Newest first, then anything only the older key knows about - a **union**, not a preference.
     *
     * No version of this app writes two of these keys at once (`saveSettings` replaces the whole
     * blob, and each version writes only its own name for the list), so a blob holding both is
     * either hand-edited or the residue of some future partial writer. Taking `servers` and
     * discarding `relayAccounts` outright would then throw away a membership - the secret key
     * included, which is not recoverable - to honour a key that says nothing about it. Merging
     * cannot: the rows are matched by *identity*, relay plus user, the same rule `addServer` uses,
     * so a row present under both names is one membership and stays one row.
     */
    const storedServers: StoredServer[] = newest === undefined
      ? older
      : [
          ...newest,
          ...older.filter((row) => !newest.some((kept) => (
            kept.relayUrl === row.relayUrl && kept.userId === row.userId
          ))),
        ];
    /*
     * A legacy key *present* is an upgrade, even when it is empty and even when `servers` supersedes
     * it: an install that has never joined a server still has `relayAccounts: []`, and leaving it
     * there would make every later boot re-read a name this version does not write. The write-back
     * is what retires it.
     */
    let upgraded = legacyAccounts !== undefined || isRelayUser(parsed.relayUser);
    const servers: JoinedServer[] = storedServers.map((stored) => {
      const { accountId, ...server } = stored;
      if (server.serverId) return server as JoinedServer;
      upgraded = true;
      return { ...server, serverId: accountId ?? deriveServerId(server) };
    });
    const serverIdForRelay = (relayUrl: string): string | undefined =>
      servers.find((server) => server.relayUrl === relayUrl)?.serverId;

    const storedPins: StoredPin[] = Array.isArray(parsed.pinnedWorkspaces)
      ? parsed.pinnedWorkspaces as StoredPin[]
      : [];
    const pinnedWorkspaces: PinnedWorkspace[] = [];
    for (const pin of storedPins) {
      // An `accountId` is a `serverId` under its old name, so it carries over as-is; only the field
      // name is stale, which is why it still counts as an upgrade.
      const keyed = pin.serverId ?? pin.accountId;
      if (keyed !== undefined) {
        if (pin.serverId === undefined) upgraded = true;
        pinnedWorkspaces.push({ serverId: keyed, workspaceId: pin.workspaceId, ...namePart(pin) });
        continue;
      }
      upgraded = true;
      const serverId = pin.relayUrl === undefined ? undefined : serverIdForRelay(pin.relayUrl);
      if (serverId !== undefined) pinnedWorkspaces.push({ serverId, workspaceId: pin.workspaceId, ...namePart(pin) });
    }

    /*
     * `lastContextId` went the same way. It is a context id, so a stored relay url has to be
     * translated or the restore silently lands somewhere else on the first boot after upgrading.
     * An id that already names a server, or `"local"`, is left alone; anything unplaceable is
     * left alone too, because `boot.ts` ignores what it cannot resolve and a rewrite here could
     * only turn one unresolvable value into another.
     */
    const storedLastContextId = parsed.lastContextId;
    let lastContextId = storedLastContextId;
    if (
      storedLastContextId !== undefined
      && storedLastContextId !== "local"
      && !servers.some((server) => server.serverId === storedLastContextId)
    ) {
      const serverId = serverIdForRelay(storedLastContextId);
      if (serverId !== undefined) {
        lastContextId = serverId;
        upgraded = true;
      }
    }

    /*
     * The fourth upgrade: one global `activeProjectKey` becomes one entry of the scope-keyed
     * memory. The scope it belonged to is knowable - it is the scope this launch would have
     * restored, i.e. `lastContextId` plus that server's pin - so the entry is filed there rather
     * than under Local, which is where a naive read would put it (the store is constructed on the
     * local context and only switches afterwards, so the first `setActiveScope` would have
     * attributed a relay workspace's project to the local daemon).
     *
     * Skipped once there is memory to keep, so a downgrade-then-upgrade round trip cannot resurrect
     * a stale key over live memory. The gate is **"did the stored memory yield anything"**, not
     * "was the field absent": a `selectionMemory` that is present but unreadable (`null`, `{}`, a
     * string) loads as empty, and gating on absence would then drop the legacy key *and* leave it
     * in storage unmigrated, so the same boot would lose the selection every time. Raised by an
     * independent review.
     */
    let installedPlugins = loadInstalledPlugins(parsed.installedPlugins);
    let disabledAppPlugins = loadInstalledPlugins(parsed.disabledAppPlugins);
    if ((parsed.zeroPluginsSplitVersion ?? 0) < 1) {
      if (installedPlugins?.includes("kax.gear-zero-sync") && !installedPlugins.includes("kax.gear-zero-help")) {
        installedPlugins = [...installedPlugins, "kax.gear-zero-help"];
        if (disabledAppPlugins?.includes("kax.gear-zero-sync")) disabledAppPlugins = [...disabledAppPlugins, "kax.gear-zero-help"];
      }
      if (installedPlugins?.includes("kax.gear-zero-sync")) upgraded = true;
    }
    /*
      The Summary card's git section is the `kax.git-panel` plugin's and nothing else's since the
      built-in copy was removed (#1226), so an install whose set was seeded before Git joined
      `DEFAULT_INSTALLED_PLUGINS` would show no git at all (#1157). Added once, the way the daemon
      turns it on once (`migrate_git_default`): an uninstall afterwards holds.
    */
    if ((parsed.gitPanelDefaultVersion ?? 0) < 1 && installedPlugins !== undefined && !installedPlugins.includes(GIT_PANEL_PLUGIN_ID)) {
      installedPlugins = [...installedPlugins, GIT_PANEL_PLUGIN_ID];
      upgraded = true;
    }
    // Daemon defaults cannot install plugins in an app that already recorded its installed set.
    let corePluginsAdded = false;
    if ((parsed.corePluginDefaultVersion ?? 0) < 2 && installedPlugins !== undefined) {
      const installed = new Set(installedPlugins);
      const missing = CORE_PLUGIN_IDS.filter((id) => !installed.has(id));
      if (missing.length > 0) {
        installedPlugins = [...installedPlugins, ...missing];
        upgraded = true;
        corePluginsAdded = true;
      }
    }
    let selectionMemory = loadSelectionMemory(parsed.selectionMemory);
    const storedNothing = Object.keys(selectionMemory.projects).length === 0
      && Object.keys(selectionMemory.sessions).length === 0;
    if (storedNothing && typeof parsed.activeProjectKey === "string") {
      const contextId = lastContextId ?? "local";
      /*
        The **same first-matching-pin rule** `selectScopeForServer` resolves a boot scope by, and
        deliberately so: that is the workspace this launch would have landed on, so the entry is
        filed exactly where the first `setActiveScope` will look for it. Two rules here would file
        the key under a workspace boot never visits, which is indistinguishable from losing it.
      */
      const workspaceId = pinnedWorkspaces.find((pin) => pin.serverId === contextId)?.workspaceId;
      selectionMemory = rememberProject(selectionMemory, { contextId, workspaceId }, parsed.activeProjectKey);
      upgraded = true;
    }

    /*
     * The fifth upgrade: one account reached at two addresses becomes one row (§1.2 of the
     * multi-machine identity design).
     *
     * Here rather than in `addServer` because `addServer` can only stop a *new* duplicate: a machine
     * that already has the pair would keep it forever, since signing in on either address updates
     * one row and leaves the other beside it. Both are needed, and this one runs once -- `collapsed`
     * feeds `upgraded`, so the write-back below retires it.
     *
     * After `lastContextId`, because a restored context id can name a row this is about to drop and
     * has to move with it; the two earlier upgrades that touch it are about *translating* a legacy
     * value, which is a different question and settled first.
     */
    const collapsedIdentities = collapseDuplicateIdentities(servers, pinnedWorkspaces, lastContextId);
    if (collapsedIdentities.collapsed) {
      lastContextId = collapsedIdentities.lastContextId;
      upgraded = true;
    }

    const {
      pinnedWorkspaces: _parsedPinnedWorkspaces,
      servers: _parsedServers,
      relayAccounts: _parsedRelayAccounts,
      relayUser: _parsedRelayUser,
      workspaces: _parsedWorkspaces,
      legacyMigratedAt: _parsedLegacyMigratedAt,
      activeProjectKey: _parsedActiveProjectKey,
      ...persistedFields
    } = parsed;
    const settings = {
      ...fallback,
      ...persistedFields,
      // The collapsed pair, which is the input unchanged when there was nothing to collapse -- see
      // the fifth upgrade above. Taken from one object so the two cannot be updated independently:
      // servers without their remapped pins is exactly the orphaning the remap exists to prevent.
      servers: collapsedIdentities.servers,
      pinnedWorkspaces: collapsedIdentities.pinnedWorkspaces,
      // After the spread: `persistedFields` still carries the *stored* one, which may be a relay
      // url this version cannot resolve.
      lastContextId,
      // After the spread too, and for `installedPlugins`' reason: a plugin theme's id is derived
      // from its contribution id, so the built-ins' rename moved `zero-theme-zero` to
      // `kax-zero-theme-zero` and a stored choice would otherwise resolve to nothing and fall
      // back to another theme (`selectThemeId`). A `themeId` that is not a renamed one -- every
      // built-in theme, every user file -- is returned as it came.
      themeId: migratedPluginThemeId(typeof persistedFields.themeId === "string" ? persistedFields.themeId : fallback.themeId),
      // Fixed rather than spread, and no longer merely validated: the stored value is not
      // read at all. An unknown one never was - it would leave a window that enforces
      // nothing and explains nothing, because every reader tests for `"buddy"` - and
      // `"workbench"` now joins it, because the settings section that chose it is gone.
      // Honouring it would open an install in a mode with no way out of it, which is worse
      // than overriding a preference the user can no longer express. In-memory
      // `setLayoutMode` is untouched; this is only about what a *saved* setting can do.
      //
      // Ignored rather than erased: nothing rewrites storage here, so an old `"workbench"`
      // sits there until the next settings write flattens it to whatever is in memory. That
      // is deliberately unspecified, because nothing reads it - a revival restores the
      // section *and* this line together, and decides then whether a preference chosen
      // before the withdrawal is one it wants to honour.
      layoutMode: DEFAULT_LAYOUT_MODE,
      // Validated rather than spread. `parsed` is a *cast*, not a parse, so a hand-edited or
      // downgrade-written `"klingon"` would arrive typed as a `LocaleSetting` and be handed
      // straight to `changeLanguage`, which would then resolve nothing and render bare keys.
      locale: isLocaleSetting(persistedFields.locale) ? persistedFields.locale : fallback.locale,
      // Same rule as the locale, and the same reason: `parsed` is a cast rather than a parse, so a
      // hand-edited `"yes"` would arrive typed as a boolean and read as *on* wherever it is tested.
      // Anything that is not a boolean - including the key being absent, which is every document
      // written before this shipped - is the default.
      longContext: typeof persistedFields.longContext === "boolean"
        ? persistedFields.longContext
        : fallback.longContext,
      // A document written before the switch existed is an install that already chose what to
      // import, so it keeps that manual behaviour: **off**, not the fresh-install default. See
      // {@link SessionState.autoRegisterFolders}.
      autoRegisterFolders: persistedFields.autoRegisterFolders === true,
      autoRegisteredFolders: loadKeptFolders(persistedFields.autoRegisteredFolders),
      autoRegisterChosen: persistedFields.autoRegisterChosen === true,
      // Validated rather than trusted, and this one *has* to be: `settings` is a document on disk
      // a person can edit, and an unrecognised string reaching `rank()` returns -1 - which compares
      // as more severe than `error` and would hide every machinery row in every transcript, with
      // nothing on screen to say why. A bad value falls back to the default alone.
      logLevel: isLogLevel(persistedFields.logLevel) ? persistedFields.logLevel : fallback.logLevel,
      // Same strictness, and it matters more here: anything that is not literally `true` must read
      // as *off*, because the failure direction is installing software nobody agreed to.
      autoInstallUpdates: persistedFields.autoInstallUpdates === true,
      // An existing document without the field is a user upgrading to the first build that has it:
      // `null`, which shows the current notes once. Never `undefined` here - that means fresh install.
      lastSeenVersion: typeof persistedFields.lastSeenVersion === "string" && isVersion(persistedFields.lastSeenVersion) ? persistedFields.lastSeenVersion : null,
      // Validated like the locale: a hand-edited value this build does not offer is `off`, never a
      // string handed to the daemon as a language.
      replyLanguage: isReplyLanguageSetting(persistedFields.replyLanguage) ? persistedFields.replyLanguage : DEFAULT_REPLY_LANGUAGE,
      /*
        Validated rather than spread, for `logLevel`'s reason and one of its own: `parsed` is a cast,
        so a hand-edited `"ftp://x"` would arrive typed as a string and be handed to
        `createRegistryClient`, which would answer `baseUrl: undefined` and make every catalog read
        fail with a message nothing on the page draws. A value the field would refuse falls back to
        the default alone, and the trimmed form is what is kept.
      */
      registryUrl: registryUrlOr(persistedFields.registryUrl, fallback.registryUrl),
      quickSetup: parseQuickSetup(parsed.quickSetup),
      // Assigned after the spread rather than left to it, so an unparseable stored value is
      // *replaced* rather than carried through. A timestamp that cannot be read must read as "never
      // checked", which is what `shouldCheckCatalog` does with `undefined`; a far-future one is
      // handled there too, because dropping it here would be a second opinion about the same fact.
      pluginCatalogCheckedAt: timestampOrUndefined(persistedFields.pluginCatalogCheckedAt),
      // Same strictness: an experiment is on only when somebody literally switched it on.
      turnLockExperiment: persistedFields.turnLockExperiment === true,
      remoteFeaturesExperiment: persistedFields.remoteFeaturesExperiment === true,
      /*
        Same strictness, and it matters more here than for either neighbour: this is the switch that
        removes a gate. A truthy reading of a hand-edited `"true"` would let every installed plugin
        act without asking, so anything but a literal `true` is off.
      */
      pluginConfirmationsOff: persistedFields.pluginConfirmationsOff === true,
      // Same strictness: anything but a literal `true` keeps them hidden, the default.
      showAutomatedSessions: persistedFields.showAutomatedSessions === true,
      // Held inside the bounds this build draws, whatever wrote the document.
      sessionSidebarWidth: clampSessionSidebarWidth(persistedFields.sessionSidebarWidth),
      // Same strictness: anything but a literal `true` opens with the list on screen.
      sessionSidebarHidden: persistedFields.sessionSidebarHidden === true,
      // Same strictness: anything but a literal `true` keeps the rail pinned.
      workspaceRailAutoHide: persistedFields.workspaceRailAutoHide === true,
      // An unrecognised value takes the default alone, as `logLevel` does.
      notificationMode: isNotificationMode(persistedFields.notificationMode)
        ? persistedFields.notificationMode
        : fallback.notificationMode,
      // Anything that is not one of the offered choices takes the default, as above.
      stallMinutes: isStallMinutes(persistedFields.stallMinutes) ? persistedFields.stallMinutes : fallback.stallMinutes,
      // Only a literal `false` turns it off: a document that predates the switch keeps it on.
      notifyBackgroundTasks: persistedFields.notifyBackgroundTasks !== false,
      // Entry by entry: an unknown vendor or tag costs that entry alone.
      hiddenModelSources: loadHiddenModelSources(persistedFields.hiddenModelSources),
      // Machine by machine and vendor by vendor, like the map above.
      hiddenModels: loadHiddenModels(persistedFields.hiddenModels),
      // Entry by entry, like the map above.
      effortByVendor: loadEffortByVendor(persistedFields.effortByVendor),
      // Validated per mode: a hand-edited non-boolean takes that mode's default alone.
      summaryCard: loadSummaryCardPrefs(persistedFields.summaryCard),
      // Both validated entry by entry, and both drop what they cannot read rather than defaulting
      // it: an id that is no longer a section, and a state that is not one of the three, cost that
      // entry alone. See `summaryModel.ts`.
      summaryCardSections: loadSummaryCardSections(persistedFields.summaryCardSections),
      summarySubagents: loadSummarySubagents(persistedFields.summarySubagents),
      // After the spread, for the same reason `lastContextId` is: `persistedFields` carries the raw
      // stored value, and this one has been validated entry by entry and possibly migrated.
      selectionMemory,
      // Same rule: `parsed` is a cast rather than a parse, so a hand-edited file could put anything
      // here. Both are validated entry by entry and a bad entry costs that entry.
      collapsedMachines: loadCollapsedMachines(parsed.collapsedMachines),
      // Validated the same way: it is the same shape, a record of `true`.
      collapsedProjects: loadCollapsedMachines(parsed.collapsedProjects),
      installedPlugins, disabledAppPlugins, zeroPluginsSplitVersion: 1, gitPanelDefaultVersion: 1, corePluginDefaultVersion: 2,
      pluginWidgets: readPluginWidgetPrefs(parsed.pluginWidgets),
      roundMemory: loadRoundMemory(parsed.roundMemory),
      machineNames: loadMachineNames(parsed.machineNames),
      machineSessionViews: loadMachineSessionViews(parsed.machineSessionViews),
      pinnedSessions: loadSessionPins(parsed.pinnedSessions),
      pinnedProjects: loadProjectPins(parsed.pinnedProjects),
      pinnedPlugins: loadPluginPins(parsed.pinnedPlugins),
      lastChatLocations: loadDraftLocations(parsed.lastChatLocations),
      // After the spread and never defaulted: the fallback is the *fresh-install* answer, and a
      // document that exists but lacks the keys is an upgrade, which must keep what it shows.
      localKeptFolders: loadKeptFolders(parsed.localKeptFolders),
      localKeptBefore: loadKeptBefore(parsed),
      // Same rule again, and for these two the *reason* is a member this build added: see
      // `loadKeybindings` on why a spread leaves an older document one chord short.
      keybindings: loadKeybindings(persistedFields.keybindings, fallback.keybindings),
      // A map of project names, not a defaulted list: no names and an unreadable map are one answer.
      localProjectNames: loadLocalProjectNames(parsed.localProjectNames),
      recentSearches: loadRecentSearches(parsed.recentSearches),
      // `durableDrafts` on the way in as well as on the way out: a build that shipped before the
      // durability rule wrote folderless drafts to this document, and closing one deliberately does
      // not rewrite settings -- nothing durable changed by construction. So without a filter here a
      // legacy entry comes back on every boot and no amount of closing it makes it stay gone.
      // `loadDrafts` stays a parser and says nothing about durability; this is the boundary.
      drafts: durableDrafts(loadDrafts(parsed.drafts)),
      forkDrafts: loadForkDrafts(parsed.forkDrafts),
    };
    /*
     * Written back only when something was actually upgraded, so a boot that changed nothing does
     * not touch storage. Without this the derived ids and rewritten pins would live in memory only
     * and be re-derived on every launch - harmless while the derivation is pure, but it would go
     * wrong the moment ids stop being derivable (a backend-issued id, a `userId` that changes).
     */
    return {
      settings,
      upgraded: upgraded || Object.prototype.hasOwnProperty.call(parsed, "relayUser"),
      keptBeforeSet: settings.localKeptBefore !== undefined && parsed.localKeptBefore !== settings.localKeptBefore,
      corePluginsAdded,
    };
  } catch (error) {
    // Said rather than swallowed. Falling back to the defaults is right - a client that cannot boot
    // over a corrupt preference file is worse - but doing it silently means the user sees their
    // theme, locale and keybindings reset with nothing anywhere to explain why. The damaged document
    // is left on disk: boot only writes when it is migrating (see `ResolvedSettings.migrated`), so
    // it stays recoverable by hand. Raised by an independent review.
    console.warn("[kax] stored settings could not be read and were ignored", error);
    // An upgrade as far as #944 is concerned: the document exists and may predate it, so its
    // folders are kept rather than hidden. Not written, for the reason above.
    return {
      settings: { ...fallback, quickSetup: parseQuickSetup(undefined), localKeptBefore: new Date().toISOString(), autoRegisterFolders: false, settingsUnreadable: true },
      upgraded: false,
      keptBeforeSet: false,
    };
  }
}

/**
 * The settings this launch starts from when nobody has handed them over: the `localStorage` copy.
 *
 * Still the whole story for the web target, and for the desktop target it is the **migration
 * source** and the fallback for a machine read that failed. `resolveSettings` is what boot calls.
 */
function loadSettings(): PersistedSettings {
  if (typeof localStorage === "undefined") return defaultSettings();
  const { settings, upgraded, keptBeforeSet } = parseSettings(localStorage.getItem(STORAGE_KEY));
  // Written back only when something was actually upgraded, so a boot that changed nothing does not
  // touch storage. See the note above `parseSettings` for why the write is the caller's job.
  if (upgraded || keptBeforeSet) saveSettings(settings);
  return settings;
}

/** One config document's contents, parsed and upgraded. Exported for tests and `resolveSettings`. */
export function settingsFromDocument(raw: string | undefined): PersistedSettings {
  return parseSettings(raw).settings;
}

/**
 * The accounts `localStorage` holds, with every legacy shape already upgraded.
 *
 * Exported for the local {@link CredentialStore}, which is the web target's real store and the
 * desktop target's fallback. Goes through `loadSettings` rather than reading the key directly so the
 * `relayUser` / `relayAccounts` upgrades apply here too - a browser tab that has not been opened
 * since those renames must not read as signed out.
 */
export function readPersistedServers(): JoinedServer[] {
  return loadSettings().servers;
}

/**
 * The machine's config store once boot has confirmed it answered, or `undefined` on the
 * `localStorage` path.
 *
 * Module-level for the same reason {@link credentialsAreExternal} is: `saveSettings` is a free
 * function, and this is a property of the *target* decided once at boot rather than of a session.
 */
let externalConfig: ConfigStore | undefined;

/**
 * Serialised, not merely fired.
 *
 * `saveSettings` is synchronous - it is called from React event handlers - while a file write is an
 * `invoke` away. Two writes started independently can land in either order, and for a
 * whole-document write that means an *older* settings blob can be the last one on disk. Chaining
 * makes the last write the last intent. The same discipline, and the same reasoning, as the
 * credential `writeThrough` below.
 */
let pendingConfigWrite: Promise<unknown> = Promise.resolve();

/**
 * The newest body not yet handed to the store, and whether a drain is running.
 *
 * Chaining kept the *ordering* right and got the *volume* wrong. Every write appended another link,
 * which was invisible while every writer was a click -- a theme, a keybinding -- and stopped being
 * invisible when draft text arrived: the composer persists per keystroke (design D6), so typing two
 * hundred characters queued two hundred whole-document writes and two hundred IPC round trips, with
 * the last one landing long after the typing stopped.
 *
 * Latest-wins collapses that to one write per completed write, which is the right semantics for a
 * document that is rewritten whole anyway -- an intermediate blob has no value once a newer one
 * exists. Ordering is preserved for the same reason it was before: there is only ever one writer in
 * flight, and it always takes the newest body.
 */
let queuedConfigBody: string | undefined;
let drainingConfig = false;

/**
 * Which config location the live drain belongs to.
 *
 * Bumped by {@link resetConfigLocationForTests}, which cannot cancel a write already awaiting its
 * store. The chained version had the same un-cancellable write, but it kept no shared queue -- so a
 * stale continuation could only finish writing to its own store, which is harmless. Sharing a queue
 * makes it able to do two things that are not: take a body queued for the *new* store and write it to
 * the old one, and clear `drainingConfig` out from under a drain that is still running, which admits
 * two concurrent drains. The generation is what makes a stale drain notice it is stale.
 *
 * Raised by an independent review of the coalescing change.
 */
let configGeneration = 0;

/** The workbench problem a failed settings write raises, and clears once a later write lands. */
export const SETTINGS_WRITE_FAILED = "Your settings could not be saved, so they will not survive a restart";

/** Raised at launch when the machine's config store could not be read (#750). */
export const CONFIG_STORE_UNAVAILABLE =
  "This machine's settings store could not be opened, so settings changed here stay in this window";

/** Raised at launch when the machine's credential store could not be read (#750). */
export const CREDENTIAL_STORE_UNAVAILABLE =
  "This machine's credential store could not be opened, so sign-ins and sign-outs here are not saved to it";

/**
 * The workbench problem a failed credential-store write raises, per operation and per account
 * (`writeThrough`).
 *
 * Worded for the consequence rather than the mechanism: a failed sign-out leaves the *machine*
 * signed in, which is the one outcome a user would otherwise never discover. Keyed per account, so
 * one account's success cannot take down another's failure, and so a user holding several can tell
 * which one it is.
 */
export function credentialWriteFailed(operation: string, account: string): string {
  switch (operation) {
    case "a sign-out":
      return `Signing out of ${account} could not be saved on this machine, so it may still be signed in`;
    case "an account":
      return `Signing in to ${account} could not be saved on this machine, so it will not be remembered after a restart`;
    default:
      return `Saving ${operation} for ${account} on this machine failed`;
  }
}

/** How an account is named on a card: who, and on which relay host. */
function accountLabel(relayUrl: string, userId: string, displayName?: string): string {
  let host = relayUrl;
  try {
    host = new URL(relayUrl).host || relayUrl;
  } catch {
    /* keep the URL as given */
  }
  return `${displayName && displayName.length > 0 ? displayName : userId} on ${host}`;
}

/**
 * Queue `body`, and start draining if nothing else is.
 *
 * The drain loop is what lets {@link pendingConfigWrite} keep meaning "everything queued has
 * landed": it resolves when the queue is *empty*, not when one write finished, so
 * {@link configWritesSettled} still gates the migration correctly against a write that arrived while
 * an earlier one was in flight.
 */
function queueConfigWrite(store: ConfigStore, body: string): void {
  queuedConfigBody = body;
  if (drainingConfig) return;
  drainingConfig = true;
  const generation = configGeneration;
  pendingConfigWrite = (async () => {
    try {
      // Checked *before* taking a body, not after: a stale drain that took one would write a document
      // meant for the new store into the old one.
      while (generation === configGeneration && queuedConfigBody !== undefined) {
        const next = queuedConfigBody;
        queuedConfigBody = undefined;
        try {
          await store.write(SETTINGS_DOC, next);
          if (generation === configGeneration) {
            lastConfigWriteFailed = false;
            clearWorkbenchProblem(SETTINGS_WRITE_FAILED);
          }
        } catch (error: unknown) {
          // Not thrown: the in-memory state is already correct and the caller - a click, or a
          // keystroke - cannot act on the failure. But it is *said* (#750): otherwise the only sign
          // is a preference that quietly did not survive a restart. The card clears itself on the
          // next write that lands. The flag is what lets the *migration* act on it.
          if (generation === configGeneration) {
            lastConfigWriteFailed = true;
            reportWorkbenchProblem(SETTINGS_WRITE_FAILED, error);
          } else {
            console.error("[kax] a settings write for a store since replaced failed", error);
          }
        }
      }
    } finally {
      // Only ever clears its own drain. A stale one that cleared this would hand a second drain the
      // right to start beside the one still running.
      if (generation === configGeneration) drainingConfig = false;
    }
  })();
}

/**
 * Whether the most recent config write failed.
 *
 * Recorded rather than only logged because the migration has to *act* on it: clearing the
 * `localStorage` copy is only safe once the machine actually has one, and `saveSettings` is
 * synchronous so its caller cannot see the outcome. See {@link configWritesSettled}.
 */
let lastConfigWriteFailed = false;

function saveSettings(s: PersistedSettings): void {
  const body = JSON.stringify(s);
  if (externalConfig) {
    queueConfigWrite(externalConfig, body);
    return;
  }
  if (typeof localStorage === "undefined") { lastConfigWriteFailed = true; return; }
  try {
    localStorage.setItem(STORAGE_KEY, body);
    lastConfigWriteFailed = false;
  } catch {
    // Preferences stay usable in memory, but recovery must not stop its source until its reference
    // is saved. Expose quota/disabled storage through the existing persistence gate.
    lastConfigWriteFailed = true;
  }
}

/** What {@link resolveSettings} settled on, and whether the machine's copy answered. */
export interface ResolvedSettings {
  settings: PersistedSettings;
  /**
   * `true` only when the machine store was reached **successfully**. Everything else keys off this,
   * so the app stops writing `localStorage` only once something else is known to hold the config.
   */
  external: boolean;
  /**
   * `true` when the machine held **no** document and these settings therefore came from
   * `localStorage` - i.e. this launch is the one that has to copy them over.
   *
   * Boot writes only when this is set. Without it every launch rewrote the whole document from the
   * snapshot it had just read, which turns two open windows from ordinary last-writer-wins into "the
   * one that started later silently reverts the other", with no user change involved at all. Raised
   * by an independent review.
   */
  migrated: boolean;
  /**
   * The machine's document was read and this launch added core plugins or upgraded it past #944 (`localKeptBefore`), so
   * boot writes it back once. Not `migrated`, which also forgets the `localStorage` copy.
   */
  persist?: boolean;
  /** Why the machine store was not used, when it was meant to be. Logged, not thrown. */
  problem?: string;
}

/**
 * Decide where this launch's config comes from.
 *
 * # The failure mode is the design
 *
 * The same shape as `resolveCredentials`, and for the same reason: a packaged window has the IPC
 * bridge but the read can still fail. Throwing would refuse to start over a theme preference;
 * treating the machine as authoritative anyway would *discard* the `localStorage` copy that is still
 * the only one. So a failure falls back to the local copy with `external: false` - the behaviour
 * that shipped before this existed - and reports the problem for a log line.
 *
 * # Migration is "the document does not exist"
 *
 * Not "the document is empty", which is the distinction {@link ConfigStore.read} exists to preserve:
 * a machine that has written config before must never have a stale webview blob adopted over the top
 * of it. And the migration deliberately does **not** write here - `persistSettingsNow` does, after
 * `adoptCredentials` has run, so the first external write is already redacted of `servers`. Writing
 * it here would copy the device secret key and the `usk` into the config file, which is precisely
 * what moving credentials to `~/.kax/accounts` was for.
 */
export async function resolveSettings(config: ConfigStore): Promise<ResolvedSettings> {
  if (!config.external) return { settings: loadSettings(), external: false, migrated: false };
  try {
    const raw = await config.read(SETTINGS_DOC);
    if (raw !== undefined) {
      const { settings, keptBeforeSet, corePluginsAdded } = parseSettings(raw);
      return { settings, external: true, migrated: false, ...(keptBeforeSet || corePluginsAdded ? { persist: true } : {}) };
    }
    return { settings: loadSettings(), external: true, migrated: true };
  } catch (error) {
    const cached = typeof localStorage !== "undefined" && localStorage.getItem(STORAGE_KEY) !== null;
    const settings = loadSettings();
    return {
      // A document that could not be read may predate #944: keep its folders (see `localKeptBefore`).
      settings: { ...settings, quickSetup: cached ? settings.quickSetup : parseQuickSetup(undefined), localKeptBefore: settings.localKeptBefore ?? new Date().toISOString() },
      external: false,
      migrated: false,
      problem: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Record where config lives, and hand back the settings to start from.
 *
 * Called once, from `main.tsx`, before the store exists - the same contract `adoptCredentials` has,
 * and for the same reason: `createSessionStore` is synchronous and 400-odd call sites depend on it
 * staying that way, so the async read is hoisted out rather than pushed in.
 */
export function adoptConfig(resolved: ResolvedSettings, config: ConfigStore): PersistedSettings {
  if (resolved.external) externalConfig = config;
  if (resolved.problem) {
    // Not thrown: the fallback already kept the app usable, and a launch that works with a warning
    // beats one that refuses to start. Worth seeing, though - it means config will not persist to
    // the machine and this window is running on the webview copy.
    console.warn(`[kax] the machine config store could not be used (${resolved.problem}) -- falling back to localStorage`);
    // Said, too (#750): a window running on its own copy will not share settings with the machine.
    reportWorkbenchProblem(CONFIG_STORE_UNAVAILABLE, resolved.problem);
  }
  return resolved.settings;
}

/**
 * Drop the `localStorage` copy, once the machine holds the real one.
 *
 * The migration is only finished when the old copy is gone - the same rule the credential move
 * follows. Called after `persistSettingsNow`, never before: clearing first and then failing to write
 * would lose the config outright.
 */
export function forgetLocalSettings(): void {
  if (typeof localStorage === "undefined") return;
  localStorage.removeItem(STORAGE_KEY);
}

/** Test seam: forget what {@link adoptConfig} recorded. */
export function resetConfigLocationForTests(): void {
  externalConfig = undefined;
  pendingConfigWrite = Promise.resolve();
  queuedConfigBody = undefined;
  drainingConfig = false;
  // Retires any drain still awaiting the store this reset is walking away from. See
  // {@link configGeneration}.
  configGeneration += 1;
  lastConfigWriteFailed = false;
}

/**
 * Wait for the queued config writes, and answer whether the last one landed.
 *
 * The migration and recovery gate. `saveSettings` is synchronous and only *queues* the write, so
 * clearing the `localStorage` copy on the next line meant a rejected `invoke`, or a process that exited first,
 * left **no** copy anywhere - the one failure a migration must not have. Raised by an independent
 * review.
 * Recovery deliberately waits for the whole document queue: later snapshots also contain its
 * reference, and any final write failure conservatively refuses a new apply.
 */
export async function configWritesSettled(): Promise<boolean> {
  await pendingConfigWrite;
  return !lastConfigWriteFailed;
}

/** Test seam: await the serialised config writes, which are fire-and-forget in production. */
export async function flushConfigWritesForTests(): Promise<void> {
  await pendingConfigWrite;
}

/**
 * Whether `~/.kax` holds this launch's credentials, so `localStorage` must not.
 *
 * Module-level rather than store state because {@link saveSettings} is a free function and this is a
 * property of the *target*, not of a session: it is decided once at boot by `resolveCredentials` and
 * does not change while the app runs. `false` until told otherwise, which is what keeps a browser tab
 * and a failed machine-store read on the path that shipped before this existed.
 */
let credentialsAreExternal = false;

/**
 * Record where credentials live, and hand back the servers to start from.
 *
 * Called once, from `main.tsx`, before the store exists — see `createSessionStore`'s own note on why
 * the read cannot happen inside it.
 */
export function adoptCredentials(resolved: ResolvedCredentials): JoinedServer[] {
  credentialsAreExternal = resolved.external;
  if (resolved.problem) {
    // Not thrown: the fallback already kept the app usable, and a launch that works with a warning is
    // better than one that refuses to start. Worth seeing, though - it means the machine store is
    // unreachable and this window is running on the older, plaintext copy.
    console.warn(`[kax] the machine credential store could not be used (${resolved.problem}) -- falling back to localStorage`);
    // Said, too (#750): every sign-in and sign-out in this window now skips the machine's store, so
    // an account signed out here stays signed in there, with nothing else to say so.
    reportWorkbenchProblem(CREDENTIAL_STORE_UNAVAILABLE, resolved.problem);
  }
  return resolved.servers;
}

/**
 * Write the settings blob now.
 *
 * Called once after a successful migration, because {@link adoptCredentials} only sets a flag: without
 * this, `servers: []` reached `localStorage` only when some *later* action happened to save, so a
 * launch that migrated and then closed left the whole secret-bearing blob behind - the one thing the
 * migration exists to remove. Raised by an independent review.
 */
/**
 * Whether boot writes the settings document once, before anything else could.
 *
 * Only when there is something to finish: credentials that moved out, a `localStorage` copy being
 * migrated to the machine, or the #944 upgrade moment this launch took (`ResolvedSettings.persist`),
 * which would otherwise be re-taken as a later "now" on every launch until some setting happened to
 * be written. Writing on **every** launch turned two open windows from ordinary last-writer-wins
 * into "whichever started later silently reverts the other".
 */
export function bootWritesSettings(
  credentials: { external: boolean },
  settings: Pick<ResolvedSettings, "migrated" | "persist">,
): boolean {
  return credentials.external || settings.migrated || settings.persist === true;
}

export function persistSettingsNow(store: StoreApi<SessionState>): void {
  saveSettings(currentSettings(() => store.getState()));
}

/** Test seam: forget what {@link adoptCredentials} recorded. */
export function resetCredentialLocationForTests(): void {
  credentialsAreExternal = false;
}

function currentSettings(get: () => SessionState): PersistedSettings {
  const s = get();
  return {
    quickSetup: s.quickSetup,
    daemonUrl: s.daemonUrl,
    registryUrl: s.registryUrl,
    pluginCatalogCheckedAt: s.pluginCatalogCheckedAt,
    userId: s.userId,
    name: s.name,
    lastContextId: s.lastContextId,
    lastServerId: s.lastServerId,
    /*
     * Empty when the machine holds them. Writing a second copy into `localStorage` would recreate the
     * two-stores-that-disagree problem the move exists to fix, and would leave the secrets in the
     * webview profile they were moved out of. Only `servers` is affected: every other key here is a UI
     * preference the CLI has no opinion about, and moving those into a file the CLI parses would be a
     * different mistake.
     */
    servers: credentialsAreExternal ? [] : s.servers,
    pinnedWorkspaces: s.pinnedWorkspaces,
    themeId: s.themeId,
    themeMode: s.themeMode,
    locale: s.locale,
    longContext: s.longContext,
    logLevel: s.logLevel,
    autoInstallUpdates: s.autoInstallUpdates,
    lastSeenVersion: s.lastSeenVersion,
    replyLanguage: s.replyLanguage,
    autoRegisterFolders: s.autoRegisterFolders,
    autoRegisteredFolders: [...s.autoRegisteredFolders],
    autoRegisterChosen: s.autoRegisterChosen,
    turnLockExperiment: s.turnLockExperiment,
    remoteFeaturesExperiment: s.remoteFeaturesExperiment,
    showAutomatedSessions: s.showAutomatedSessions,
    sessionSidebarWidth: s.sessionSidebarWidth,
    sessionSidebarHidden: s.sessionSidebarHidden,
    workspaceRailAutoHide: s.workspaceRailAutoHide,
    notificationMode: s.notificationMode,
    stallMinutes: s.stallMinutes,
    notifyBackgroundTasks: s.notifyBackgroundTasks,
    hiddenModelSources: s.hiddenModelSources,
    hiddenModels: s.hiddenModels,
    effortByVendor: s.effortByVendor,
    summaryCard: s.summaryCard,
    summaryCardSections: s.summaryCardSections,
    summarySubagents: s.summarySubagents,
    layoutMode: s.layoutMode,
    fonts: s.fonts,
    dockLayout: s.dockLayout,
    keybindings: s.keybindings,
    recentSearches: s.recentSearches,
    selectionMemory: s.selectionMemory,
    collapsedMachines: s.collapsedMachines,
    collapsedProjects: s.collapsedProjects,
    installedPlugins: s.installedPlugins,
    zeroPluginsSplitVersion: 1,
    gitPanelDefaultVersion: 1,
    corePluginDefaultVersion: 2,
    disabledAppPlugins: s.disabledAppPlugins,
    pluginWidgets: s.pluginWidgets,
    pluginConfirmationsOff: s.pluginConfirmationsOff,
    roundMemory: s.roundMemory,
    machineNames: s.machineNames,
    machineSessionViews: s.machineSessionViews,
    pinnedSessions: s.pinnedSessions,
    pinnedProjects: s.pinnedProjects,
    pinnedPlugins: s.pinnedPlugins,
    lastChatLocations: s.lastChatLocations,
    localKeptFolders: [...s.localKeptFolders],
    localKeptBefore: s.localKeptBefore,
    localProjectNames: s.localProjectNames,
    /*
      `persistableDrafts` rather than `durableDrafts`, which is the only asymmetry between this and
      the boot path above, and it is deliberate (#438). The text cap belongs to the *write*: applied
      on the way in as well, an older build would truncate a draft a newer one had saved whole, and
      the loss would look like a crash rather than a rule.
    */
    drafts: persistableDrafts(s.drafts),
    forkDrafts: durableForkDrafts(s.forkDrafts),
  };
}

/** Value equality for {@link TransportInfo}; see `setTransportMode` for why identity will not do. */
function sameTransportInfo(a: TransportInfo | undefined, b: TransportInfo | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.mode === b.mode && a.relayOnly === b.relayOnly;
}

/**
 * Do two queue entries carry the same plugin attribution?
 *
 * Field by field rather than by identity, because the two sides come from two separate `queue.state`
 * payloads: the daemon rebuilds the struct on every broadcast (`state.rs::queue_state`), so even an
 * unchanged queue arrives as a fresh object and a reference comparison would report a change every
 * time. `undefined` and `undefined` match, which is the ordinary case — almost every queued message
 * is a person's.
 *
 * Only the three fields the protocol declares, and no deep equality: an extra key a newer daemon
 * sends is not something this build can render, so it must not be something that makes the strip
 * re-render either.
 */
function samePluginOrigin(a: QueueEntry["pluginOrigin"], b: QueueEntry["pluginOrigin"]): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.pluginId === b.pluginId && a.contributionId === b.contributionId && a.name === b.name;
}

/**
 * An ISO timestamp as milliseconds, with anything unparseable and anything absent reading as the
 * epoch - so a malformed `ts` can never displace a watermark that parses.
 */
function epoch(iso: string | undefined): number {
  if (iso === undefined) return 0;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Which sessions in an incoming roster snapshot have to give up their `liveEventAt` watermark.
 *
 * A watermark is a claim that an event arrived while a binding of ours was executing the
 * conversation. The roster is what that claim was made against, so a snapshot saying the session is
 * **not** alive is also a statement that the claim was made against a state that turned out to be
 * wrong - a roster the remote machine had already moved on from, which relay lag can deliver in
 * either order. Without this the mis-recorded value was permanent: nothing else clears the map, and
 * transcripts survive a reconnect.
 *
 * Retracting is free, never merely a downgrade, because *this very message carries the replacement*.
 * A snapshot's `modifiedAt` already includes every event the daemon emitted while the session was
 * alive (`on_emitted` advances the two together), so dropping the watermark falls back to a value
 * that is at least as fresh as anything an honest witness could have contributed.
 *
 * Returns the ids to delete rather than deleting through the draft, so a roster refresh that
 * retracts nothing does not touch - and therefore does not copy and republish - the map.
 */
/**
 * Whether two summaries say the same thing, for the purpose of skipping a publish.
 *
 * A field-wise comparison rather than `JSON.stringify`, because key order is not guaranteed to be
 * stable across two objects that came off different code paths — one built by the daemon's
 * serialiser, one already in the map — and a stringify that disagreed on order would report every
 * summary as changed and quietly disable the early-out it exists to enable.
 *
 * Deliberately conservative: an unknown key added to `SessionSummary` later makes this return
 * `false` and publish, which is the old behaviour. The failure mode is a wasted render, never a
 * stale row.
 */
function sameSummary(held: SessionSummary | undefined, incoming: SessionSummary): boolean {
  if (held === undefined) return false;
  if (held === incoming) return true;
  const keys = new Set([...Object.keys(held), ...Object.keys(incoming)]);
  for (const key of keys) {
    /*
      Presence before value, so `{}` and `{ mode: undefined }` are *not* equal.

      By value alone they are, and calling them equal would keep the held object and with it the old
      *shape* — visible to `Object.keys`, `"mode" in summary`, and anything that spreads a summary.
      No frame off the wire can carry an explicit `undefined` (JSON has no such value), so this is
      unreachable from the socket today; it is reachable from a test or a future in-process producer,
      and it is one comparison. (Raised by an independent review.)
    */
    if (Object.hasOwn(held, key) !== Object.hasOwn(incoming, key)) return false;
    const a = (held as unknown as Record<string, unknown>)[key];
    const b = (incoming as unknown as Record<string, unknown>)[key];
    // Every field of a `SessionSummary` is a primitive or absent, so `!==` is the whole comparison.
    // A nested object would compare by identity and land on `false`, i.e. publish — see above.
    if (a !== b) return false;
  }
  return true;
}

function retractable(
  context: RelayContext | undefined,
  incoming: readonly SessionSummary[],
): string[] {
  if (!context || context.liveEventAt.size === 0) return [];
  return incoming
    .filter(({ sessionId, state }) => context.liveEventAt.has(sessionId) &&
      (state === "dead" || (state === "occupied" && context.sessions.get(sessionId)?.state === "alive")))
    .map((summary) => summary.sessionId);
}

/**
 * Use only events the roster has not already accounted for. A mirror's first attach can assign
 * fresh sequence numbers to old records, so also require explicit vendor time for an occupied
 * session. Unmarked records (including from older daemons) may carry the reader's clock.
 */
function isWitness(summary: SessionSummary | undefined, event: SessionEventMsg): boolean {
  return summary !== undefined && event.seq > summary.lastSeq &&
    (summary.state === "alive" || (summary.state === "occupied" && event.vendorTimestamp === true));
}

function insertBySeq(list: SessionEventMsg[], event: SessionEventMsg): SessionEventMsg[] {
  // The ordinary case, and the only one on a live stream: an event newer than everything held.
  // The list is kept sorted, so a `seq` above the last one cannot duplicate an existing entry and
  // cannot land anywhere but the end - which is what lets both the scan and the sort be skipped.
  // A copy is still made: the array identity is what the transcript's conversion memo and React
  // key their work on, so appending in place would render nothing.
  const last = list[list.length - 1];
  if (last !== undefined && event.seq > last.seq) return [...list, event];

  /**
   * Out-of-band, and therefore not in the numbered stream at all.
   *
   * The daemon stamps per-connection replies (`replyError`/`emitError`) with a negative `seq`,
   * because they are answers to *this* connection rather than facts about the session - they are in
   * no replay ring and no archive, and two of them are genuinely two events.
   *
   * So they append and are never deduplicated. Both of the alternatives are wrong in ways that were
   * shipped: **deduplicating** on `(seq, kind)` drops every refusal after the first, so a user who
   * is refused twice is told once; and **sorting** by `seq` puts a negative one at the *front* of
   * the transcript, above the first message, which reads as though the session opened with an
   * error. The sort below is only reachable for real stream events now, where `seq` is a position.
   */
  if (event.seq < 0) return [...list, event];

  // A real event arriving out of order. Dedupe on `seq` alone: within the numbered stream it is
  // unique by construction, so a match is a replay of something already held.
  if (list.some((e) => e.seq === event.seq)) return list;
  const next = [...list, event];
  next.sort((a, b) => a.seq - b.seq);
  return next;
}

/**
 * {@link insertBySeq} for a run of events, building **one** array instead of one per event.
 *
 * The fast path is the whole point: a replay arrives in `seq` order, so the common case is a single
 * `[...list, ...run]`. Anything that is not strictly newer than what precedes it falls back to
 * `insertBySeq` for that event alone, so out-of-order delivery, the negative-`seq` out-of-band rule
 * and the de-duplication of a re-delivered replay all keep behaving exactly as they do one at a
 * time - this is a spelling of that function, not a second copy of its policy.
 *
 * Returns the *same* array when nothing was inserted, because every consumer downstream
 * (`ActivityLine`, `AgentBoard`, `permissionBarState`, the conversion memo) is memoized on the array
 * identity and treats a new one as "something changed".
 */
function insertManyBySeq(
  list: SessionEventMsg[], events: readonly SessionEventMsg[], onInsert: (event: SessionEventMsg) => void,
): SessionEventMsg[] {
  let next = list;
  let appended: SessionEventMsg[] | undefined;
  for (const event of events) {
    const last = appended?.[appended.length - 1] ?? next[next.length - 1];
    if (last !== undefined && event.seq > last.seq) {
      // Strictly newer than everything held, so it cannot duplicate and cannot land anywhere but
      // the end. Collect it and pay for one copy at the end of the run.
      (appended ??= []).push(event);
      onInsert(event);
      continue;
    }
    if (appended !== undefined) {
      next = [...next, ...appended];
      appended = undefined;
    }
    const inserted = insertBySeq(next, event);
    if (inserted !== next) onInsert(event);
    next = inserted;
  }
  return appended === undefined ? next : [...next, ...appended];
}

/**
 * Drop the terminal state of every session the roster says is not running in a terminal.
 *
 * `pty.activity` is **edge-triggered**, so leaving PTY mode produces no closing edge for the binding
 * that ended: a conversation taken `pty` -> `sdk` -> `pty` would otherwise come up in whatever state
 * the *previous* terminal was last seen in, and a "working now" light left over from a process that no
 * longer exists is exactly the busy-forever failure the three-state render exists to avoid. The size
 * goes for the same reason - it described the old binding, and §7.3 makes size a property of the
 * binding rather than of the conversation.
 *
 * Returns `undefined` when there is nothing to drop, so the caller can skip the write entirely: this
 * runs on `session.list.result`, which arrives on every connect for every session.
 */
function forgetPtyStateForNonPty(
  state: SessionState,
  summaries: readonly SessionSummary[],
): Pick<SessionState, "ptyIdle" | "ptySize"> | undefined {
  const stale = summaries
    .filter((summary) => summary.mode !== "pty")
    .map((summary) => summary.sessionId)
    .filter((sessionId) => state.ptyIdle.has(sessionId) || state.ptySize.has(sessionId));
  if (stale.length === 0) return undefined;
  const ptyIdle = new Map(state.ptyIdle);
  const ptySize = new Map(state.ptySize);
  for (const sessionId of stale) {
    ptyIdle.delete(sessionId);
    ptySize.delete(sessionId);
  }
  return { ptyIdle, ptySize };
}

/**
 * The context fields that are Maps, and therefore the ones `patchContext` would otherwise copy
 * ten at a time. Declared once so the draft's lazy copying and its materialization cannot drift.
 */
const CONTEXT_MAPS = [
  "sessions",
  "projects",
  "worktrees",
  "worktreeStatuses",
  "worktreeFiles",
  "machines",
  "presence",
  "mentions",
  "knownUsers",
  "turns",
  "transcripts",
  "history",
  "liveEventAt",
] as const satisfies readonly (keyof RelayContext)[];

function reproject(
  set: StoreApi<SessionState>["setState"],
  contexts: Map<ContextId, RelayContext>,
  active: ActiveScope,
): void {
  set({ contexts, ...projectActive(contexts, active) });
}

/**
 * @param options.servers The accounts this launch starts with, from `adoptCredentials`. Omitted, the
 *   `localStorage` copy is used, which is what every test and the web target want.
 * @param options.credentials Where account writes go. Omitted, they are persisted by `saveSettings`
 *   exactly as before.
 *
 * # Why the servers arrive as an argument
 *
 * Reading `~/.kax` needs `await invoke(...)` and this function is synchronous, called at module
 * scope by `main.tsx`. The alternative - construct empty and hydrate - was rejected: it renders a
 * signed-out shell on every launch, and `bootConnect` reads `servers` to decide which context to
 * restore, so it would race the hydration and land on the wrong one.
 */
/** The Git plugin: since #1226 it draws the Summary card's only git section. */
export const GIT_PANEL_PLUGIN_ID = "kax.git-panel";

/**
 * The bundled plugins a **fresh install** starts with (#752): the theme and the pet, which are
 * app-level, self-contained and run no service -- and Git (#1157), because the Summary card's git
 * section is that plugin's alone since the built-in copy was removed (#1226); leaving it out took
 * git away from every default user. Core provides the Summary's session overview. The daemon turns
 * both on to match (`migrate_git_default`, `migrate_core_default`). `frame-runtime` is not in the list because it is not
 * a plugin - it is the bridge library `desktop-pet` imports, and it ships inside that bundle.
 *
 * Everything else that is bundled - the studio plugins (`gear-zero-*`, `godot-play`, `ui-studio`,
 * `asset-studio`, `3d-previewer`) - stays bundled and starts **off**. The store page is where
 * somebody who wants one turns it on. Built-in providers and GitHub are also installed app-wide
 * by the core set, even when the first roster comes from an older daemon without them.
 *
 * **Only a fresh install.** This is read in exactly one place, {@link SessionState.seedInstalledPlugins},
 * which does nothing once `installedPlugins` has *any* recorded answer - including an empty one. So
 * an existing install keeps precisely the set it has: nothing it enabled is disabled, and nothing it
 * uninstalled comes back. Git and the core set are added once to an existing set by the settings loader
 * (`gitPanelDefaultVersion`, `corePluginDefaultVersion`) for the reasons above.
 */
export const DEFAULT_INSTALLED_PLUGINS: readonly string[] = ["kax.zero-theme", "kax.desktop-pet", ...CORE_PLUGIN_IDS];

export function createSessionStore(options: {
  servers?: JoinedServer[];
  credentials?: CredentialStore;
  /**
   * The settings this launch starts from, already read and upgraded by `resolveSettings`.
   *
   * Passed in rather than read here because on the desktop they come out of a **file**, which is an
   * `invoke` away, and this function is synchronous by contract - 433 call sites across 56 files
   * depend on that, and `bootConnect` reads `servers` immediately, so a store that hydrated later
   * would race it. Omitted, the `localStorage` copy is read exactly as it always was, which is what
   * keeps every one of those callers working unchanged.
   */
  settings?: PersistedSettings;
} = {}): StoreApi<SessionState> {
  const initial = options.settings ?? loadSettings();
  if (options.servers) initial.servers = options.servers;
  /*
   * The identity collapse, **again**, and this is the call that matters on a packaged desktop.
   *
   * `loadSettings` already ran it, and on the browser path that is enough. On the desktop it is not:
   * `resolveCredentials` reads `~/.kax` and `options.servers` overrides the settings copy
   * wholesale, so the list the app actually runs on never went through that upgrade -- and the
   * machine store keys accounts on `(relayUrl, userId)` too, so it holds the duplicate pair and
   * would re-materialise it on every launch. Collapsing only in `loadSettings` would have fixed the
   * one path where the bug is least likely to be seen.
   *
   * Running it twice costs nothing: it is idempotent, and the second pass returns the same arrays
   * untouched whenever the first left nothing to do. Both are kept rather than one moved here,
   * because `loadSettings`' copy is also the *migration source* -- `main.tsx` hands
   * `resolvedSettings.settings.servers` to `resolveCredentials`, which upserts anything the machine
   * has no record of, so an uncollapsed blob would seed the duplicate into `~/.kax` on first run.
   *
   * Nothing is deleted from the machine store. The dropped row's record stays in `~/.kax`, unread:
   * the alternative is `signOut`, which is the only primitive that would stop it being loaded again,
   * and spending a destructive write to tidy a row that is already inert is the wrong trade.
   */
  const collapsed = collapseDuplicateIdentities(
    initial.servers,
    initial.pinnedWorkspaces,
    initial.lastContextId,
  );
  if (collapsed.collapsed) {
    initial.servers = collapsed.servers;
    initial.pinnedWorkspaces = collapsed.pinnedWorkspaces;
    initial.lastContextId = collapsed.lastContextId;
  }
  const credentials = options.credentials;
  /**
   * Fire-and-forget, and deliberately so. The store's actions are synchronous - they are called from
   * React event handlers - while the machine store is a subprocess away. Awaiting would make every
   * caller async for a write whose failure they cannot act on; the in-memory state is already correct
   * and the next launch re-reads the machine store, so a failed write surfaces as an account that did
   * not persist rather than as a broken click.
   */
  let pending: Promise<unknown> = Promise.resolve();
  const writeThrough = (
    operation: string,
    account: { relayUrl: string; userId: string; displayName?: string },
    run: () => Promise<unknown>,
  ): void => {
    if (!credentials?.external) return;
    /*
     * Chained, not merely fired.
     *
     * Two writes started independently can land in either order, and the pair that matters is a
     * sign-in followed by a sign-out: if the logout finishes first, the delayed upsert lands last and
     * the machine ends up signed *in* to an account this client has already dropped. Serialising makes
     * the last write the last intent. Raised by an independent review.
     */
    const label = accountLabel(account.relayUrl, account.userId, account.displayName);
    const what = credentialWriteFailed(operation, label);
    pending = pending
      .then(run)
      .then(
        () => {
          clearWorkbenchProblem(what);
          // Signing back in makes "may still be signed in" the intended state, not a warning.
          if (operation === "an account") clearWorkbenchProblem(credentialWriteFailed("a sign-out", label));
        },
        // Said, not only logged (#750). A failed sign-out is the one that matters most: the machine
        // can stay signed in to an account this app has already dropped, and nothing else says so.
        (error: unknown) => { reportWorkbenchProblem(what, error); },
      )
      // The chain must stay settled whatever a handler above does, or every later write is skipped.
      .catch((error: unknown) => { console.error("[kax] credential write bookkeeping failed", error); });
  };
  const localContext = emptyContext("local", "local");
  const contexts = new Map<ContextId, RelayContext>([["local", localContext]]);
  const active: ActiveScope = { contextId: "local" };
  const activeProjection = projectActive(contexts, active);

  return createStore<SessionState>((set, get) => {
  /**
   * Hold paged-in history under {@link HISTORY_TOTAL_MAX_BYTES} **across every context**, after a
   * page for `sessionId` in `target` landed. A context the reader switched away from keeps its
   * slices in `contexts`, so a per-context total would let each workspace hold its own 96 MiB.
   *
   * Closed sessions go first, least recently viewed, as tombstones. The open set is the active
   * context's (the controller attaches only there). When only open sessions are left to drop, the
   * session being read is capped instead. See `historyBudget.ts`.
   */
  function enforceHistoryBudget(target: ContextId, sessionId: string): void {
    const state = get();
    /*
      Keyed by an opaque index into `pairs` rather than by an encoded "context + session" string: a
      session id is any non-empty string, so no delimiter is safe to split on.
    */
    const pairs: (readonly [ContextId, string])[] = [];
    const all = new Map<string, SessionHistorySlice>();
    let keep = "";
    const open = new Set<string>();
    for (const [contextId, ctx] of state.contexts) {
      for (const [id, slice] of ctx.history) {
        const key = String(pairs.length);
        pairs.push([contextId, id]);
        all.set(key, slice);
        if (contextId === target && id === sessionId) keep = key;
        if (contextId === state.active.contextId && state.historyOpen.has(id)) open.add(key);
      }
    }
    const { evict, overBudget } = historyEvictions(all, keep, HISTORY_TOTAL_MAX_BYTES, open);
    const byContext = new Map<ContextId, string[]>();
    for (const key of evict) {
      const [contextId, id] = pairs[Number(key)]!;
      byContext.set(contextId, [...(byContext.get(contextId) ?? []), id]);
    }
    for (const [contextId, ids] of byContext) {
      state.patchContext(contextId, (ctx) => {
        for (const id of ids) {
          const slice = ctx.history.get(id);
          if (slice !== undefined) ctx.history.set(id, evictedHistorySlice(slice));
        }
      });
    }
    if (overBudget) {
      state.patchContext(target, (ctx) => {
        const slice = ctx.history.get(sessionId);
        if (slice === undefined || !slice.hasMore || slice.capped === true) return UNCHANGED;
        ctx.history.set(sessionId, { ...slice, capped: true });
        return undefined;
      });
    }
  }

  return ({
    roundHistoryViews: new Map(),
    historyReading: new Set<string>(),
    historyOpen: new Set<string>(),
    quickSetup: initial.quickSetup ?? parseQuickSetup(undefined),
    quickSetupActive: false,
    setQuickSetupActive: (active) => set({ quickSetupActive: active }),
    setQuickSetup: (progress) => {
      set({ quickSetup: parseQuickSetup(progress) });
      saveSettings(currentSettings(get));
    },
    daemonUrl: initial.daemonUrl,
    registryUrl: initial.registryUrl,
    pluginCatalogCheckedAt: initial.pluginCatalogCheckedAt,
    pluginUpdateCount: 0,
    userId: initial.userId,
    name: initial.name,
    lastContextId: initial.lastContextId,
    servers: initial.servers,
    pinnedWorkspaces: initial.pinnedWorkspaces,
    contexts,
    active,
    themeId: initial.themeId,
    themeMode: initial.themeMode,
    locale: initial.locale,
    longContext: initial.longContext,
    logLevel: initial.logLevel,
    autoInstallUpdates: initial.autoInstallUpdates,
    lastSeenVersion: initial.lastSeenVersion,
    replyLanguage: initial.replyLanguage ?? DEFAULT_REPLY_LANGUAGE,
    autoRegisterFolders: initial.autoRegisterFolders,
    autoRegisteredFolders: initial.autoRegisteredFolders ?? [],
    autoRegisterChosen: initial.autoRegisterChosen ?? false,
    turnLockExperiment: initial.turnLockExperiment,
    remoteFeaturesExperiment: initial.remoteFeaturesExperiment,
    showAutomatedSessions: initial.showAutomatedSessions,
    sessionSidebarWidth: initial.sessionSidebarWidth,
    sessionSidebarHidden: initial.sessionSidebarHidden,
    workspaceRailAutoHide: initial.workspaceRailAutoHide,
    notificationMode: initial.notificationMode,
    stallMinutes: initial.stallMinutes,
    notifyBackgroundTasks: initial.notifyBackgroundTasks,
    hiddenModelSources: initial.hiddenModelSources,
    hiddenModels: initial.hiddenModels,
    effortByVendor: initial.effortByVendor,
    sessionEfforts: {},
    summaryCard: initial.summaryCard,
    summaryCardSections: initial.summaryCardSections,
    summarySubagents: initial.summarySubagents,
    layoutMode: initial.layoutMode,
    buddyReferences: new Map<string, BuddyReferenceMemory>(),
    fonts: initial.fonts,
    dockLayout: initial.dockLayout,
    keybindings: initial.keybindings,
    recentSearches: initial.recentSearches,
    lastServerId: initial.lastServerId,
    selectionMemory: initial.selectionMemory,
    collapsedMachines: initial.collapsedMachines,
    collapsedProjects: initial.collapsedProjects,
    installedPlugins: initial.installedPlugins,
    disabledAppPlugins: initial.disabledAppPlugins,
    pluginWidgets: initial.pluginWidgets,
    pluginConfirmationsOff: initial.pluginConfirmationsOff ?? false,
    roundMemory: initial.roundMemory,
    machineNames: initial.machineNames,
    machineSessionViews: initial.machineSessionViews,
    pinnedSessions: initial.pinnedSessions,
    pinnedProjects: initial.pinnedProjects,
    pinnedPlugins: initial.pinnedPlugins,
    lastChatLocations: initial.lastChatLocations,
    localKeptFolders: initial.localKeptFolders,
    localKeptBefore: initial.localKeptBefore,
    localProjectNames: initial.localProjectNames ?? {},
    localKeptVolatile: initial.settingsUnreadable === true,
    drafts: initial.drafts,
    forkDrafts: initial.forkDrafts,
    // Projected, not stored. The store is always constructed on the local context - `boot.ts`
    // switches to the restored one afterwards, which restores that scope's own entry - so this is
    // the local scope's project and nothing else's.
    activeProjectKey: recallProject(initial.selectionMemory, active),
    activeMachineId: recallMachine(initial.selectionMemory, active),
    ...activeProjection,
    userThemes: [],
    activeSessionId: undefined,
    sessionEditorActive: undefined,
    sendFailures: new Map<string, SendFailure>(),
    takeoverStops: new Map<string, TakeoverStop>(),
    subagentsToOpen: [],
    composerSeeds: new Map<string, string>(),
    machineDialFailures: new Map<string, MachineDialFailure>(),
    awaitingSessionList: new Set<string>(),
    machineKeyRefusals: new Map<string, string>(),
    ptyIdle: new Map<string, boolean>(),
    queues: new Map<string, readonly QueueEntry[]>(),
    commands: new Map<string, readonly SlashCommand[]>(),
    steerable: new Set<string>(),
    ptySize: new Map<string, { cols: number; rows: number }>(),

    setConnection: (state, error, contextId) => {
      get().patchContext(contextId ?? get().active.contextId, (ctx) => {
        ctx.connection = state;
        ctx.connectionError = error;
      });
    },
    setRelayReachability: (reachability, contextId) => {
      get().patchContext(contextId ?? get().active.contextId, (ctx) => {
        // Relay contexts only. The local context has no relay to be unreachable, and writing this
        // there would let `selectRelayOffline`'s guard be the only thing standing between a relay
        // outage and a disabled local app.
        if (ctx.kind !== "relay") return UNCHANGED;
        if (ctx.relayReachability === reachability) return UNCHANGED;
        ctx.relayReachability = reachability;
        if (reachability === "offline") {
          // Stamped once per outage. The registry socket reports a failure per backoff attempt, and
          // re-stamping would walk "last synced" forward through an outage in which nothing synced.
          ctx.relayOfflineSince ??= Date.now();
          /*
            **Going offline is what makes the held roster a report**, and this is the only place that
            decides it.

            It used to be the *engine's* disconnect that marked the rows stale, and that was a defect
            with a much larger blast radius than the feature: the transport dropping and the relay
            being unreachable are independent axes, so an ordinary reconnect - a relay restart, or
            just the one pooled machine's daemon restarting - marked every row seeded while the relay
            was perfectly reachable. The reconciler then declined to dial any of them, and only a
            roster *snapshot* clears the set, which the socket's reconnect does not fetch. End state:
            a green relay, a full sidebar, nothing dialled, and no bar on screen to explain it.
            Raised by an independent review.

            Reachability is the honest trigger, and it is also the one the bar reads.
          */
          if (ctx.machines.size > 0) {
            ctx.seededMachines = new Set(ctx.machines.keys());
            /*
              **Dated only if what is being marked was live.**

              `snapshotTakenAt` is set by the cache and cleared by `setMachines`, so its absence is
              exactly "everything held came from the relay" — and only then is "as of now" true. A
              flapping relay flips online and away again without any roster landing in between, and
              stamping on each of those would walk the date forward through an outage in which
              nothing synced, reporting a week-old roster as seconds old.
            */
            ctx.snapshotTakenAt ??= Date.now();
          }
        } else {
          ctx.relayOfflineSince = undefined;
          /*
            And the relay answering is what makes them live again.

            Cleared here as well as in `setMachines`, because the two happen in that order and the
            gap between them is not empty: the reconciler runs on this very update, and leaving the
            set standing until the roster arrived is exactly the window in which nothing would be
            dialled. `snapshotTakenAt` stays until `setMachines`, so the snapshot writer can still
            tell that what is held came from the cache - see `scheduleSnapshotWrite`.
          */
          if (ctx.seededMachines.size > 0) ctx.seededMachines = new Set<string>();
        }
      });
    },
    setDaemonBindings: (bindings) => {
      /*
        Value-compared, and that is not an optimisation.

        The probe repolls every 10 s and hands back a fresh array each time, while the fan-out
        reconciler runs on *every* store update - so publishing an identical roster of bindings would
        put a reconcile pass on a 10 s timer for the life of the window.
      */
      const held = get().daemonBindings;
      if (held === bindings) return;
      if (
        held !== undefined && bindings !== undefined
        && held.length === bindings.length
        && held.every((b, i) => b.relayUrl === bindings[i]?.relayUrl && b.machineId === bindings[i]?.machineId
          && b.workspaceId === bindings[i]?.workspaceId
          && b.trustMode === bindings[i]?.trustMode)
      ) return;
      set({ daemonBindings: bindings });
    },
    seedRelaySnapshot: (contextId, snapshot) => {
      get().patchContext(contextId, (ctx) => {
        if (ctx.kind !== "relay") return UNCHANGED;
        /*
          **Only into an empty context.**

          The seed and the dial race by design - the snapshot is read off disk while the relay is
          being called - and a live answer has to win whichever order they land in.

          **The test is "has the relay answered", not "is the roster empty".** Two reasons, both
          found the hard way:

          - An empty roster is a real answer. `GET /machines` returns only the machines of workspaces
            you are a member of, so somebody who has left theirs legitimately sees none — and seeding
            over that would put back a full roster of machines the relay says they cannot see, with
            no bar on screen to explain the cached marks.
          - The roster is *not* empty during an outage either. `reviveLoopbackRow` writes a live row
            for the machine this client reached over loopback, and that dial routinely beats the disk
            read — so an emptiness test threw the whole cached roster away in exactly the case it
            exists for.

          Reachability is sound as the discriminator because the registry publishes `online` in the
          same synchronous breath as the roster it just fetched, so no async read can land between
          them. Both raised by an independent review.
        */
        if (ctx.relayReachability === "online") return UNCHANGED;
        /*
          Merged, not replaced, for the second reason above: a row already here describes a machine
          this client is *talking to*, and the snapshot's copy of it is a week-old report of the same
          box. The live one wins, and it stays out of the seeded set so it keeps its `+`.
        */
        const machines = new Map<string, MachineRow>(ctx.machines);
        const seeded = new Set(ctx.seededMachines);
        let added = 0;
        for (const machine of snapshot.machines) {
          if (machines.has(machine.machineId)) continue;
          machines.set(machine.machineId, machine);
          seeded.add(machine.machineId);
          added += 1;
        }
        if (added > 0) {
          ctx.machines = machines;
          ctx.seededMachines = seeded;
        }
        /*
          **The conversations come across whether or not a machine row did**, and that distinction
          cost a whole feature for a whole class of user.

          An earlier version returned early when no *machine* was added, which is precisely the
          single-machine case: `markMachineReached` has already written the one row, so the snapshot
          contributes no new machine — and the early return then threw away its sessions, its
          projects, its org tree and the bar's date. The reader saw a live row, no conversations, and
          no explanation. Raised by a second review, of the fix that introduced it.

          `set` only where absent, for the rule that governs the whole module: a live answer wins.
          While offline the live entries are the loopback machine's, and overwriting one of those
          with a week-old summary would misreport a session that is running right now.
        */
        let seededRecords = added;
        for (const list of Object.values(snapshot.sessions)) {
          for (const session of list) {
            if (ctx.sessions.has(session.sessionId)) continue;
            ctx.sessions.set(session.sessionId, session);
            seededRecords += 1;
          }
        }
        for (const list of Object.values(snapshot.projects)) {
          for (const project of list) {
            if (ctx.projects.has(project.projectId)) continue;
            ctx.projects.set(project.projectId, project);
            seededRecords += 1;
          }
        }
        /*
          The org tree, and it counts as a record only if it is actually going to be applied.

          Only when there is nothing better: `GET /org` is fired beside the dial and is not gated on
          it, so a slow-but-working relay may already have answered. Testing `snapshot.org !==
          undefined` alone re-dated the context for a tree it then refused to apply — publishing,
          and moving the bar's "as of", for a seed that contributed nothing. Raised by a second
          review.
        */
        if (snapshot.org !== undefined && ctx.org === undefined) {
          ctx.org = snapshot.org;
          seededRecords += 1;
        }
        // Nothing at all came from the cache, so there is nothing to date and nothing to publish.
        if (seededRecords === 0) return UNCHANGED;
        ctx.snapshotTakenAt = snapshot.takenAt;
      });
    },
    markMachineReached: (contextId, machineId, name) => {
      get().patchContext(contextId, (ctx) => {
        if (ctx.kind !== "relay") return UNCHANGED;
        const held = ctx.machines.get(machineId);
        const seeded = ctx.seededMachines.has(machineId);
        // Idempotent and quiet: the caller is the fan-out reconciler, which runs on every store
        // update, so a publish for a fact already recorded would be a re-render per transcript line.
        if (held !== undefined && held.online && !seeded) return UNCHANGED;
        ctx.machines = new Map(ctx.machines).set(machineId, held === undefined
          // The name comes from the caller's own cache (`machineNames`), falling back to the id,
          // which is where every unnamed row already lands. `online: true` is a claim this client
          // can back: there is a socket to the daemon behind it.
          // `online: true` is a claim the *caller* must be able to back — see the caller's note on
          // `machineReady`, which is what makes it true rather than hopeful.
          ? { machineId, name: name ?? machineId, online: true, lastSeenAt: "", capabilities: [] }
          // A row the relay described keeps everything it said - capabilities, owner, plugins - and
          // gains only the liveness this connection proves.
          : { ...held, online: true });
        if (seeded) {
          const next = new Set(ctx.seededMachines);
          next.delete(machineId);
          ctx.seededMachines = next;
        }
      });
    },
    seedTranscript: (contextId, sessionId, events) => {
      get().patchContext(contextId, (ctx) => {
        // Never over a live transcript. The caller checks too, but it checks *before* an await, and
        // this is the write that would lose the end of a conversation if an attach landed in between.
        if ((ctx.transcripts.get(sessionId)?.length ?? 0) > 0) return UNCHANGED;
        if (events.length === 0) return UNCHANGED;
        ctx.transcripts.set(sessionId, [...events]);
      });
    },
    setTransportMode: (transportMode, contextId) => {
      const target = contextId ?? get().active.contextId;
      // Written after **every** inbound event (`controller.ts`, `engine.onEvent`), and all three
      // transports answer `transportInfo()` with a fresh object literal - so without this every
      // streamed token published a new `transportMode` identity and re-rendered every reader of it.
      // Comparing the value rather than the reference is what makes the write idempotent.
      if (sameTransportInfo(get().contexts.get(target)?.transportMode, transportMode)) return;
      get().patchContext(target, (ctx) => {
        ctx.transportMode = transportMode;
      });
    },
    /**
     * Selecting a session, and recording it against the project it belongs to.
     *
     * `undefined` is a *deselection*, and it deletes the slot rather than leaving the old id in it -
     * otherwise `useRememberedSession` would put back the session the user just closed, which is the
     * one way that hook could fight its user (see the spec, §5).
     */
    setSessionEditorActive: (active) => {
      // Not persisted, so no `saveSettings`: this is a fact about the live window.
      if (get().sessionEditorActive === active) return;
      set({ sessionEditorActive: active });
    },
    setDerivedProjectKey: (key) => {
      const s = get();
      if (s.activeProjectKey === key) return;
      /*
        A cleared scope is not a forgotten one. Focusing a plugin tab means "no project right now",
        which is a fact about the window; which project this workspace was last in is a fact about
        the reader, and it has to survive them opening Settings.
      */
      if (key === undefined) {
        set({ activeProjectKey: key });
        return;
      }
      set({ activeProjectKey: key, selectionMemory: rememberProject(s.selectionMemory, s.active, key) });
      saveSettings(currentSettings(get));
    },
    hydrateRelaySelectionMemory: (serverId, remote, options) => {
      const s = get();
      const nextMemory = mergeRelaySelectionMemory(s.selectionMemory, serverId, remote);
      const onThisServer = s.active.contextId === serverId && s.active.workspaceId !== undefined;
      const recalledProject = onThisServer ? recallProject(nextMemory, s.active) : undefined;
      const recalledMachine = onThisServer ? recallMachine(nextMemory, s.active) : undefined;
      const force = options?.forceActive === true;
      const nextProject =
        onThisServer && (force || s.activeProjectKey === undefined)
          ? recalledProject
          : s.activeProjectKey;
      const nextMachine =
        onThisServer && (force || s.activeMachineId === undefined)
          ? recalledMachine
          : s.activeMachineId;
      if (
        nextMemory === s.selectionMemory
        && nextProject === s.activeProjectKey
        && nextMachine === s.activeMachineId
      ) {
        return;
      }
      set({
        selectionMemory: nextMemory,
        activeProjectKey: nextProject,
        activeMachineId: nextMachine,
      });
      saveSettings(currentSettings(get));
    },
    setActiveSession: (sessionId) => {
      const s = get();
      /*
        Idempotent, and this is what keeps a `localStorage` write off a path that can be re-entered:
        the editor-to-session mirror calls `openSession` whenever the active tab changes, which
        includes landing back on the tab that was already active. Both halves are compared, because
        they can disagree - the same session can be active while the *slot* for the current project
        holds something else, and that write must still happen.
      */
      if (
        s.activeSessionId === sessionId
        && recallSession(s.selectionMemory, s.active, s.activeProjectKey) === sessionId
      ) return;
      const selectionMemory = rememberSession(s.selectionMemory, s.active, s.activeProjectKey, sessionId);
      set({
        activeSessionId: sessionId,
        selectionMemory,
      });
      saveSettings(currentSettings(get));
    },
    deselectSession: (sessionId) => {
      const s = get();
      const deselect = s.activeSessionId === sessionId;
      let selectionMemory = forgetSession(s.selectionMemory, sessionId);
      if (deselect) {
        /*
          And the slots the start page is recalled through. Closing the chat clears the derived
          project, so `useRememberedSession` next reads this scope's *no project* slot - which may
          still hold an older chat chosen before any project was derived, and would reopen it over
          the page the reader just asked for. The current project's slot goes for the same reason.
          Other projects keep theirs: choosing one later should still land on its last chat.
        */
        selectionMemory = rememberSession(selectionMemory, s.active, undefined, undefined);
        selectionMemory = rememberSession(selectionMemory, s.active, s.activeProjectKey, undefined);
      }
      if (!deselect && selectionMemory === s.selectionMemory) return;
      set({ ...(deselect ? { activeSessionId: undefined } : {}), selectionMemory });
      saveSettings(currentSettings(get));
    },
    setSendFailure: (sessionId, failure) => set((s) => {
      if (failure === undefined && !s.sendFailures.has(sessionId)) return s; // no needless notification
      const sendFailures = new Map(s.sendFailures);
      if (failure === undefined) sendFailures.delete(sessionId);
      else sendFailures.set(sessionId, failure);
      return { sendFailures };
    }),
    clearSendFailures: () => set((s) => (s.sendFailures.size === 0 ? s : { sendFailures: new Map() })),
    setTakeoverStop: (sessionId, stop) => set((s) => {
      if (stop === undefined && !s.takeoverStops.has(sessionId)) return s;
      const takeoverStops = new Map(s.takeoverStops);
      if (stop === undefined || (stop.pending === undefined && stop.forceable === undefined)) {
        takeoverStops.delete(sessionId);
      } else {
        takeoverStops.set(sessionId, stop);
      }
      return { takeoverStops };
    }),
    // A no-op when nothing changes, like every other setter here: the banner subscribes to this
    // field, and publishing an identical value would re-render it on every dismiss of nothing.
    setSpawnFailure: (failure) => set((s) => (s.spawnFailure === failure ? s : { spawnFailure: failure })),
    queueSubagentToOpen: (sessionId) => set((s) =>
      s.subagentsToOpen.includes(sessionId) ? s : { subagentsToOpen: [...s.subagentsToOpen, sessionId] },
    ),
    takeSubagentsToOpen: (sessionIds) => set((s) => {
      const next = s.subagentsToOpen.filter((id) => !sessionIds.includes(id));
      return next.length === s.subagentsToOpen.length ? s : { subagentsToOpen: next };
    }),
    seedComposer: (sessionId, text) => set((s) => {
      if (s.composerSeeds.get(sessionId) === text) return s;
      const composerSeeds = new Map(s.composerSeeds);
      composerSeeds.set(sessionId, text);
      return { composerSeeds };
    }),
    // Compared, so a newer seed that landed while the older one was being written is not lost.
    takeComposerSeed: (sessionId, text) => set((s) => {
      if (s.composerSeeds.get(sessionId) !== text) return s;
      const composerSeeds = new Map(s.composerSeeds);
      composerSeeds.delete(sessionId);
      return { composerSeeds };
    }),
    setPtyIdle: (sessionId, idle) => set((s) => {
      // Idempotent: the daemon debounces, but a re-attach or a second daemon reporting the same edge
      // must not publish a new Map identity - every consumer of `ptyIdle` would re-render for nothing.
      if (s.ptyIdle.get(sessionId) === idle) return s;
      const ptyIdle = new Map(s.ptyIdle);
      ptyIdle.set(sessionId, idle);
      return { ptyIdle };
    }),
    setQueue: (sessionId, entries) => set((s) => {
      const held = s.queues.get(sessionId);
      // An empty list for a session that never had one is the common case on a daemon nobody has
      // queued into, and writing it would publish a new Map identity per turn boundary.
      if (held === undefined && entries.length === 0) return s;
      // Value equality by id, so a re-broadcast of the same queue does not re-render the strip.
      // The attribution is compared as well as the text, and **not** comparing it was a real
      // defect: a queue that was re-broadcast with the same ids and the same words but a different
      // origin would have been treated as unchanged, so a plugin's stamp added by a daemon that had
      // not published it before would never reach the strip (#1110).
      if (
        held !== undefined &&
        held.length === entries.length &&
        held.every((entry, i) => entry.id === entries[i]?.id && entry.text === entries[i]?.text
          && samePluginOrigin(entry.pluginOrigin, entries[i]?.pluginOrigin))
      ) {
        return s;
      }
      const queues = new Map(s.queues);
      if (entries.length === 0) queues.delete(sessionId);
      else queues.set(sessionId, entries);
      return { queues };
    }),
    clearQueues: () => set((s) => (s.queues.size === 0 ? s : { queues: new Map() })),
    setCommands: (sessionId, list) => set((s) => {
      const held = s.commands.get(sessionId);
      // The common case on a daemon that advertises nothing, and writing it would publish a new Map
      // identity per attach. Same guard `setQueue` opens with.
      if (held === undefined && list.length === 0) return s;
      /*
        Value equality across every field, not just the name.

        An attach replays the advertisement, and a rebind re-emits it — so the *same* list arrives
        repeatedly in the ordinary course of things. Comparing names alone would have been enough
        for that, and wrong for the case the re-emit exists to carry: a rebind that lifts
        `/model`'s refusal changes nothing but `refusal`, and a menu that kept showing the command
        as unavailable would be the one thing this event was added to correct.
      */
      if (
        held !== undefined &&
        held.length === list.length &&
        held.every((entry, i) => {
          const next = list[i];
          return next !== undefined
            && entry.name === next.name
            && entry.source === next.source
            && entry.description === next.description
            && entry.argumentHint === next.argumentHint
            && entry.refusal === next.refusal;
        })
      ) {
        return s;
      }
      const commands = new Map(s.commands);
      if (list.length === 0) commands.delete(sessionId);
      else commands.set(sessionId, list);
      return { commands };
    }),
    clearCommands: () => set((s) => (s.commands.size === 0 && s.steerable.size === 0 ? s : { commands: new Map(), steerable: new Set() })),
    setSteerable: (sessionId, canSteer) => set((s) => {
      if (s.steerable.has(sessionId) === canSteer) return s;
      const steerable = new Set(s.steerable);
      if (canSteer) steerable.add(sessionId);
      else steerable.delete(sessionId);
      return { steerable };
    }),
    setPtySize: (sessionId, size) => set((s) => {
      const held = s.ptySize.get(sessionId);
      // Value equality, not identity: every snapshot carries a size, and the ordinary case is the same
      // one again - a fresh object per snapshot would re-render every reader of the size on re-attach.
      if (held?.cols === size.cols && held?.rows === size.rows) return s;
      const ptySize = new Map(s.ptySize);
      ptySize.set(sessionId, size);
      return { ptySize };
    }),
    forgetPtySession: (sessionId) => set((s) => {
      if (!s.ptyIdle.has(sessionId) && !s.ptySize.has(sessionId)) return s;
      const ptyIdle = new Map(s.ptyIdle);
      const ptySize = new Map(s.ptySize);
      ptyIdle.delete(sessionId);
      ptySize.delete(sessionId);
      return { ptyIdle, ptySize };
    }),
    clearPtyState: () => set((s) => (
      s.ptyIdle.size === 0 && s.ptySize.size === 0 ? s : { ptyIdle: new Map(), ptySize: new Map() }
    )),
    setMachineDialFailure: (machineId, failure) => set((s) => {
      // No needless notification: this is written from a transport callback that can repeat, and
      // `store.subscribe` drives the fan-out reconciler - a no-op write would re-enter it.
      const held = s.machineDialFailures.get(machineId);
      if (failure === undefined ? held === undefined : held === failure) return s;
      const machineDialFailures = new Map(s.machineDialFailures);
      if (failure === undefined) machineDialFailures.delete(machineId);
      else machineDialFailures.set(machineId, failure);
      return { machineDialFailures };
    }),
    clearMachineDialFailures: () => set((s) => (s.machineDialFailures.size === 0 ? s : { machineDialFailures: new Map() })),
    awaitSessionList: (machineId) => set((s) => {
      // The same no-needless-notification rule as `setMachineDialFailure` above, and for the same
      // reason: these are written from the dial and from a transport callback, both of which repeat,
      // and a fresh Set would invalidate every selector over it and rebuild the chat list for a fact
      // we already held.
      if (s.awaitingSessionList.has(machineId)) return s;
      return { awaitingSessionList: new Set(s.awaitingSessionList).add(machineId) };
    }),
    settleSessionList: (machineId) => set((s) => {
      if (!s.awaitingSessionList.has(machineId)) return s;
      const awaitingSessionList = new Set(s.awaitingSessionList);
      awaitingSessionList.delete(machineId);
      return { awaitingSessionList };
    }),
    clearAwaitedSessionLists: () => set((s) => (
      s.awaitingSessionList.size === 0 ? s : { awaitingSessionList: new Set() }
    )),
    setMachineKeyRefusal: (machineId, reason) => set((s) => {
      if ((s.machineKeyRefusals.get(machineId) ?? undefined) === reason) return s;
      const machineKeyRefusals = new Map(s.machineKeyRefusals);
      if (reason === undefined) machineKeyRefusals.delete(machineId);
      else machineKeyRefusals.set(machineId, reason);
      return { machineKeyRefusals };
    }),
    setDaemonUrl: (url) => { set({ daemonUrl: url }); saveSettings(currentSettings(get)); },
    setRegistryUrl: (url) => {
      const parsed = parseRegistryUrl(url);
      if (!parsed.ok) return;
      if (get().registryUrl === parsed.url) return;
      /*
        The catalog and the badge go with it, rather than being left to be noticed as stale. They
        describe *another* registry's packages: a *Get* pressed against a row that outlived the
        setting would install from a base the user has moved away from, and an update badge would
        count versions the configured registry does not publish. `shouldCheckCatalog` would have
        refetched anyway on the URL change, but only when the Store is next opened -- and the nav
        badge is drawn without opening it.
      */
      set({ registryUrl: parsed.url, pluginCatalog: undefined, pluginUpdateCount: 0 });
      saveSettings(currentSettings(get));
    },
    setPluginCatalog: (snapshot, at = new Date()) => {
      /*
        A snapshot describes the registry it was read from, and by the time it lands that may not be
        the configured one any more: a read takes up to ten seconds and the Registry URL is a
        setting. Dropping the late answer is what keeps `setRegistryUrl`'s clearing meaningful —
        without this, registry A's reply arriving after the switch to B replaces B's catalog *and*
        stamps `pluginCatalogCheckedAt`, so B is then not re-read for a day and the badge counts A's
        versions. Raised by an independent review pass.
      */
      if (snapshot.registryUrl !== get().registryUrl) return;
      if (!snapshot.ok) {
        // No timestamp: the in-memory snapshot is what stops a refusal being re-asked this run, and
        // a relaunch should retry rather than wait out a day it never got an answer in.
        set({ pluginCatalog: snapshot });
        return;
      }
      set({ pluginCatalog: snapshot, pluginCatalogCheckedAt: at.toISOString() });
      saveSettings(currentSettings(get));
    },
    setPluginUpdateCount: (count) => {
      if (get().pluginUpdateCount === count) return;
      set({ pluginUpdateCount: count });
    },
    setUserId: (userId) => { set({ userId }); saveSettings(currentSettings(get)); },
    clearMentions: () => {
      get().patchContext(get().active.contextId, (ctx) => {
        if (ctx.mentions.size === 0) return UNCHANGED;
        ctx.mentions.clear();
      });
    },
    rememberUsers: (users, contextId) => {
      if (users.length === 0) return;
      get().patchContext(contextId ?? get().active.contextId, (ctx) => {
        for (const user of users) ctx.knownUsers.set(user.userId, user);
      });
    },
    setName: (name) => {
      const trimmed = name.trim();
      if (trimmed === "" || trimmed === get().name) return;
      set({ name: trimmed });
      get().patchContext(LOCAL_CONTEXT_ID, (ctx) => {
        ctx.knownUsers.set(get().userId, { userId: get().userId, name: trimmed });
      });
      saveSettings(currentSettings(get));
    },
    addServer: (server) => {
      set((s) => {
        /*
         * Replaced by *who it is*, not by the id it arrives with.
         *
         * A membership is a user on a server, so joining again as the same person on the same
         * relay is an update - fresh tokens, a new device id - and must not leave two rows for
         * one identity. It keeps the **stored** `serverId` when it does: that id is what the
         * pins and `lastContextId` point at, so honouring an incoming one would silently orphan
         * every workspace that server had pinned. A genuinely new identity on the same relay has
         * a different `userId` and lands beside it.
         *
         * The identity match is tried **first**, and the id only as a fallback, because the two can
         * disagree: an id that names one stored row while the relay/user pair names another. They
         * cannot disagree while every id is `deriveServerId`'s (the pair *is* the id), but they
         * will the moment the relay issues ids - and resolving such a case by id would overwrite one
         * person's row, and their pins, with somebody else's identity.
         */
        const same = s.servers.find((existing) => (
          existing.relayUrl === server.relayUrl && existing.userId === server.userId
        ))
          /*
           * Then the **same account at a different address**, which is the second defect of the
           * multi-machine identity design (§1.2). `deriveServerId` keys on `relayUrl + userId`, so
           * one relay account reached at two URLs -- a vite dev port and the gateway in front of the
           * same services, in the case this was found on -- became two local rows, two contexts and
           * two transcript pools, the second of them holding no root.
           *
           * Third rather than first, so an *exact* pair always wins: two genuinely different
           * accounts cannot reach this clause (`sameAccount` needs a matching recovery key), but an
           * exact match is the stronger statement and should not be overridden by a weaker one.
           */
          ?? s.servers.find((existing) => sameAccount(existing, server))
          ?? s.servers.find((existing) => existing.serverId === server.serverId);
        /*
         * The incoming row wins, **except** that it may not blank a root the stored row has.
         *
         * The cross-URL clause above opened this: a sign-in at a second address can legitimately
         * reach the recovery-code prompt and be dismissed, arriving here with no `usk` at all, and
         * `{...server}` would then replace a working root with nothing. Not a token to re-fetch or a
         * name to re-read -- the account root, whose only copy on this machine was that field.
         *
         * Guarded on the recovery keys **agreeing**, which is what makes it safe rather than merely
         * conservative. When they differ, the incoming answer is about a different generation of the
         * account root and the stored one is stale: `dropAStaleInheritedRoot` discarded it upstream
         * for exactly that reason, and preserving it here would put it straight back.
         */
        const keepsRoot = same !== undefined
          && !(server.usk || server.recoverySecretKey)
          && Boolean(same.usk || same.recoverySecretKey)
          && same.recoveryPublicKey !== undefined
          && same.recoveryPublicKey === server.recoveryPublicKey;
        /*
         * The refresh token too, on the weaker rule that an *absent* incoming one never overwrites a
         * stored one. Raised in review beside the root. Unlike the root it is replaceable — a
         * sign-in mints one — but the route that just ran may not have supplied one at all, and
         * blanking it then costs a re-authentication prompt at some later moment for nothing gained.
         * Unguarded by the recovery keys, because a token is scoped to the relay rather than to a
         * generation of the account root.
         */
        const keepsRefresh = same !== undefined
          && server.refreshToken === undefined
          && same.refreshToken !== undefined;
        const merged = same
          ? {
              ...server,
              serverId: same.serverId,
              ...(keepsRoot ? { usk: same.usk, recoverySecretKey: same.recoverySecretKey } : {}),
              ...(keepsRefresh ? { refreshToken: same.refreshToken } : {}),
            }
          : server;
        return {
          servers: [
            ...s.servers.filter((existing) => existing !== same),
            merged,
          ],
        };
      });
      saveSettings(currentSettings(get));
      /*
       * The merged row, not the incoming one: it carries the stored `serverId` that pins point at.
       *
       * The lookup mirrors the match above, cross-URL clause included. Without that, a sign-in that
       * merged across addresses would find nothing here -- the stored row still carries the *other*
       * URL -- and the credential write-through would be skipped in silence, leaving the keychain
       * holding the pre-merge material.
       */
      const stored = get().servers.find((existing) => (
        existing.relayUrl === server.relayUrl && existing.userId === server.userId
      )) ?? get().servers.find((existing) => sameAccount(existing, server));
      if (stored) {
        get().patchContext(stored.serverId, (ctx) => {
          ctx.relayUrl = stored.relayUrl;
          ctx.identity = {
            userId: stored.userId,
            publicKey: stored.publicKey,
            secretKey: stored.secretKey,
            displayName: stored.displayName,
            deviceId: stored.deviceId,
            usk: stored.usk,
            recoverySecretKey: stored.recoverySecretKey,
            recoveryPublicKey: stored.recoveryPublicKey,
            refreshToken: stored.refreshToken,
            relayOnly: stored.relayOnly,
          };
        });
        writeThrough("an account", stored, () => credentials!.upsert(stored));
      }
    },
    setRelayOnly: (serverId, relayOnly) => {
      const current = get();
      if (!current.servers.some((server) => server.serverId === serverId)) return;
      set({
        servers: current.servers.map((server) => (
          server.serverId === serverId ? { ...server, relayOnly } : server
        )),
      });
      saveSettings(currentSettings(get));
      const updated = get().servers.find((server) => server.serverId === serverId);
      if (updated) writeThrough("a relay-only preference", updated, () => credentials!.upsert(updated));
      get().patchContext(serverId, (ctx) => {
        if (ctx.identity) ctx.identity = { ...ctx.identity, relayOnly };
      });
    },
    removeServer: (serverId) => {
      /*
       * Signing out, not deleting - issue #203 SF decision 5.
       *
       * The row leaves *this client's* list and its pins go with it, because the user asked to stop
       * seeing that server. On the machine the record stays and is flagged: the device key and the
       * `usk` are decryption keys that archive grants are sealed to (#180), so discarding them would
       * forfeit that account's archives with no error until somebody opened a transcript. The relay
       * side of it - revoking the refresh token - is what the CLI does on the way through.
       */
      const leaving = get().servers.find((server) => server.serverId === serverId);
      set((s) => ({
        servers: s.servers.filter((server) => server.serverId !== serverId),
        pinnedWorkspaces: s.pinnedWorkspaces.filter((pin) => pin.serverId !== serverId),
        // Its workspaces' selection memory goes with its pins, for the same reason: the user asked
        // to stop seeing that server, and this is the only action that ever removes one from this
        // client. `lastServerId` cannot outlive it either, or `selectRailServer` would keep naming a
        // membership that no longer exists instead of falling through to one that does.
        selectionMemory: forgetContext(s.selectionMemory, serverId),
        lastServerId: s.lastServerId === serverId ? undefined : s.lastServerId,
      }));
      saveSettings(currentSettings(get));
      if (leaving) {
        writeThrough("a sign-out", leaving, () => credentials!.signOut(leaving.relayUrl, leaving.userId));
      }
    },
    ensureContextForServer: (server) => {
      const current = get();
      if (current.contexts.has(server.serverId)) return;
      const context = emptyContext("relay", server.serverId);
      // Kept on the context so leaving the server cannot leave it unable to say which relay it was for.
      context.relayUrl = server.relayUrl;
      context.identity = {
        userId: server.userId,
        publicKey: server.publicKey,
        secretKey: server.secretKey,
        displayName: server.displayName,
        deviceId: server.deviceId,
        usk: server.usk,
        recoverySecretKey: server.recoverySecretKey,
        recoveryPublicKey: server.recoveryPublicKey,
        relayOnly: server.relayOnly,
      };
      const contexts = new Map(current.contexts);
      contexts.set(server.serverId, context);
      reproject(set, contexts, current.active);
    },
    /*
      An upsert, not an insert-if-absent. The old spelling returned early on a pin it already held,
      which was harmless while a pin was two ids and became a bug the moment it carried a name: a
      workspace pinned before this version, or renamed since, would keep whatever name it was first
      written with - and the pins that actually exist on disk today have no name at all, so an
      insert-only reducer would never repair them.
    */
    pinWorkspace: (pin) => {
      const samePin = (existing: PinnedWorkspace) =>
        existing.serverId === pin.serverId && existing.workspaceId === pin.workspaceId;
      const held = get().pinnedWorkspaces.find(samePin);
      /*
        A caller with no name gets the roster's, when the roster is already here.

        Without this the name is only captured when the caller remembers to pass one, which makes a
        legible rail depend on call order: `registry.tsx` pins *after* `setOrgTree`, so the pin took
        no name and the repair pass had already run. One nameless pin plus a disconnect is the cuid
        rail all over again. The caller still wins where it has one - `WorkspaceDialog` pins a
        workspace it created a microsecond ago, which the roster has not heard of yet.
      */
      const known = pin.name
        ?? get().contexts.get(pin.serverId)?.org?.workspaces
          .find((workspace) => workspace.workspaceId === pin.workspaceId)?.name;
      const resolved: PinnedWorkspace = known === undefined ? pin : { ...pin, name: known };
      // Re-pinning what is already pinned, unchanged, is not an event. The old spelling published
      // nothing in that case because it could not - a pin was two ids and there was nothing to
      // merge - and an upsert that always rebuilt the array would have notified every subscriber
      // and rewritten settings.json for a no-op.
      if (held && held.name === (resolved.name ?? held.name)) return;
      set((s) => ({
        pinnedWorkspaces: held
          ? s.pinnedWorkspaces.map((existing) => (samePin(existing) ? { ...existing, ...resolved } : existing))
          : [...s.pinnedWorkspaces, resolved],
      }));
      saveSettings(currentSettings(get));
    },
    unpinWorkspace: (pin) => {
      set((s) => ({
        pinnedWorkspaces: s.pinnedWorkspaces.filter((existing) => !(existing.serverId === pin.serverId && existing.workspaceId === pin.workspaceId)),
      }));
      saveSettings(currentSettings(get));
    },
    upsertContext: (ctx) => {
      const contexts = new Map(get().contexts);
      contexts.set(ctx.contextId, ctx);
      reproject(set, contexts, get().active);
    },
    /**
     * Copy the context, but copy a Map only when the mutation actually reaches for it.
     *
     * Replacing all nine identities per patch is cheap in itself and expensive downstream: the
     * projection publishes every one of them, and consumers list them as memo dependencies.
     * `use-chat-list.ts` depends on `transcripts`, so a transcript line in **any** session used to
     * rebuild the chat list - which is child reconciliation, not the model build.
     *
     * `mutate` is handed a proxy that copies a Map the first time it is reached for and writes
     * through to the draft; the draft itself is a plain object that is never proxied or redefined,
     * which is what gets published. So a `session.event` replaces `transcripts` and leaves the
     * other eight identities alone, and no consumer ever sees anything but an ordinary context.
     */
    patchContext: (contextId, mutate) => {
      const current = get();
      const existing = current.contexts.get(contextId);
      if (!existing) return;
      const draft = { ...existing } as Record<string, unknown>;
      const pending = new Set<string>(CONTEXT_MAPS);
      /** Give up the shared Map and put this draft's own copy in its place. */
      const detach = (target: Record<string, unknown>, key: string | symbol): void => {
        if (typeof key !== "string" || !pending.delete(key)) return;
        target[key] = new Map(target[key] as Map<unknown, unknown>);
      };
      const view = new Proxy(draft, {
        get(target, key) {
          detach(target, key);
          return target[key as string];
        },
        set(target, key, value) {
          if (typeof key === "string") pending.delete(key);
          target[key as string] = value;
          return true;
        },
        // The two traps that would otherwise hand out the *shared* Map without `get` ever running:
        // a descriptor read (`{...ctx}` goes through `get`, but `Object.getOwnPropertyDescriptors`
        // does not) and a delete, which must retire the pending copy rather than leave one queued
        // to reappear as an empty Map on the next read.
        getOwnPropertyDescriptor(target, key) {
          detach(target, key);
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        deleteProperty(target, key) {
          if (typeof key === "string") pending.delete(key);
          return Reflect.deleteProperty(target, key);
        },
      });
      // `UNCHANGED` means the callback found nothing to do, so the draft is dropped rather than
      // published. A publish is never free - it notifies every subscriber synchronously - and the
      // events that reach here most often are the ones with nothing to say: every resume re-asks
      // for the last event it already holds, on purpose.
      if (mutate(view as unknown as RelayContext) === UNCHANGED) return;
      const contexts = new Map(current.contexts);
      contexts.set(contextId, draft as unknown as RelayContext);
      reproject(set, contexts, current.active);
    },
    removeContext: (contextId) => {
      const contexts = new Map(get().contexts);
      contexts.delete(contextId);
      const active = get().active.contextId === contextId ? { contextId: "local" } : get().active;
      if (active !== get().active) set({ active, lastContextId: active.contextId });
      reproject(set, contexts, active);
      saveSettings(currentSettings(get));
    },
    /**
     * Move the window to a scope, and hand it that scope's own selection.
     *
     * Two guards, both load-bearing:
     *
     * **A switch to the scope we are already on changes no selection.** `bootConnect` and the server
     * corner both re-assert the current scope, and a switch that reset the project would make
     * re-selecting where you already are cost the user their place.
     *
     * **`lastServerId` is written from the *membership* list, not from the context's kind.**
     * `controller.switchContext` calls this before `ensureContextForServer`, so at this moment the
     * target context may not exist yet and `contexts.get(...)?.kind === "relay"` would be false for
     * every first switch onto a server.
     *
     * The session is *cleared* rather than restored: a switch tears the connection down and redials,
     * so the target's roster is empty here and any id restored now would name nothing. See §4-5 of
     * the spec - `useRememberedSession` puts it back once the roster lands.
     */
    setActiveScope: (active) => {
      const current = get();
      const lastServerId = current.servers.some((server) => server.serverId === active.contextId)
        ? active.contextId
        : current.lastServerId;
      const projection = projectActive(current.contexts, active);
      if (scopeKey(current.active) === scopeKey(active)) {
        set({ active, lastContextId: active.contextId, lastServerId, ...projection });
        saveSettings(currentSettings(get));
        return;
      }
      const activeProjectKey = recallProject(current.selectionMemory, active);
      const activeMachineId = recallMachine(current.selectionMemory, active);
      set({
        active,
        lastContextId: active.contextId,
        lastServerId,
        activeProjectKey,
        activeMachineId,
        activeSessionId: undefined,
        activeDraftMachineId: undefined,
        /*
          The plugin-update badge is about *a machine's roster*, and a scope change is a change of
          which machines exist. Left standing it would count another workspace's outdated packages
          on a rail beside this one's chats -- and the Store, which is the only thing that recomputes
          it, may not be open. Zero is the honest value until it is. The catalog itself is not
          cleared: it is the registry's answer, which does not depend on scope. Raised by an
          independent review.
        */
        pluginUpdateCount: 0,
        /*
          Rewritten on the way *in*, which is what makes the cap's eviction least-recently-**used**
          rather than least-recently-changed. Without this, a scope you visit every day but whose
          project you never change stops refreshing its entry the moment you settle on a project,
          and a user with more than `MAX_REMEMBERED_PROJECTS` workspaces can have their most-used
          scope evicted by ones they opened once. Raised by an independent review.

          A no-op when the recall came back empty: `rememberProject(..., undefined)` deletes, and
          there was nothing there to delete.
        */
        selectionMemory: rememberMachine(
          rememberProject(current.selectionMemory, active, activeProjectKey),
          active,
          activeMachineId,
        ),
        ...projection,
      });
      saveSettings(currentSettings(get));
    },
    setMachines: (machines, contextId) => {
      const target = contextId ?? get().active.contextId;
      get().patchContext(target, (ctx) => {
        ctx.machines = new Map<string, MachineRow>(machines.map((machine): [string, MachineRow] => [machine.machineId, machine]));
        /*
          A live roster supersedes every seeded fact, in one answer.

          Emptied wholesale rather than pruned row by row, because that is the only shape that can
          say "this machine is gone": a machine removed from the relay is exactly a machine absent
          from the new answer and present in the old one, so a merge would keep it forever. The
          snapshot's whole contract is that a live answer wins - see `seedRelaySnapshot`.
        */
        if (ctx.seededMachines.size > 0) ctx.seededMachines = new Set<string>();
        /*
          And the date goes with them: everything held is now the relay's own answer.

          This is what lets `scheduleSnapshotWrite` tell live data from cached without a second flag.
          Without it, the window between the relay answering and this roster landing would let the
          writer save the *cache's* rows back with a fresh `takenAt` - re-dating a week-old roster as
          seconds old, which is the confident wrong answer `markContextStale` already guards against
          on the marking path. Raised by an independent review.
        */
        if (ctx.snapshotTakenAt !== undefined) ctx.snapshotTakenAt = undefined;
      });
      /*
        **Never from the local context**, whose row is not a roster row.

        It is `LOCAL_MACHINE`, and its `name` is a hardcoded label for a *context* — "This machine" —
        rather than anything the box is called. Recording it here filed a UI placeholder as a
        machine's name in a global, persisted cache, twice over: under the seed id `"local"`, where no
        roster ever overwrites it, and under the cuid the row adopts on `daemon.info.result`, where it
        *raced* the relay roster's push of the real hostname for the same box. Last writer won, which
        is what made a machine intermittently render as "This machine".
      */
      if (target === LOCAL_CONTEXT_ID) return;
      /*
        Remember what each one is called, so a row for a machine that later drops off the roster
        still reads as a machine rather than as a cuid. See {@link SettingsState.machineNames}.

        **Only names that say something.** A roster row whose `name` is empty, or is already the id,
        carries nothing this cache does not already fall back to — storing it would grow the document
        to record the absence of an answer. A name is never *removed* here either: a machine going
        offline is precisely when the remembered one earns its keep.

        Written only when something actually changed, because `setMachines` runs on every roster push
        and `saveSettings` rewrites the whole document.
      */
      const known = get().machineNames;
      let next: Record<string, string> | undefined;
      for (const machine of machines) {
        const name = machine.name.trim();
        if (!name || name === machine.machineId || known[machine.machineId] === name) continue;
        next ??= { ...known };
        next[machine.machineId] = name;
      }
      if (next === undefined) return;
      set({ machineNames: next });
      saveSettings(currentSettings(get));
    },
    setMachineModels: (machineId, models) => {
      for (const [contextId, context] of get().contexts) {
        const machine = context.machines.get(machineId);
        if (machine === undefined) continue;
        get().patchContext(contextId, (ctx) => {
          const row = ctx.machines.get(machineId);
          // Re-read inside the patch rather than closing over `machine`: `patchContext` copies the
          // Maps, so the row above belongs to the snapshot this loop started on.
          if (row === undefined) return UNCHANGED;
          ctx.machines = new Map(ctx.machines).set(machineId, { ...row, models });
        });
        // One machine, one row. A second context holding the same id would be two rows for one box,
        // which is the duplication the workspace scoping exists to prevent.
        return;
      }
    },
    setMachinePluginsError: (machineId, error) => {
      const contextId = get().active.contextId;
      get().patchContext(contextId, (ctx) => {
        const row = ctx.machines.get(machineId);
        if (!row) return UNCHANGED;
        ctx.machines = new Map(ctx.machines).set(machineId, { ...row, pluginsError: error });
      });
    },
    setMachinePlugins: (machineId, plugins, capability, contextId) => {
      const { supportsProjectContext, supportedLevels, broken, unreadable, installing } = typeof capability === "object" ? capability : { supportsProjectContext: capability, supportedLevels: undefined, broken: undefined, unreadable: undefined, installing: undefined };
      get().patchContext(contextId ?? get().active.contextId, (ctx) => {
        const row = ctx.machines.get(machineId);
        if (row === undefined) return UNCHANGED;
        ctx.machines = new Map(ctx.machines).set(machineId, { ...row, plugins, supportsProjectContext, supportedLevels, pluginsBroken: broken, pluginsUnreadable: unreadable, pluginsInstalling: installing, pluginsError: undefined });
      });
    },
    clearMachinePlugins: (machineId) => {
      for (const [contextId, context] of get().contexts) {
        if (!context.machines.has(machineId)) continue;
        get().patchContext(contextId, (ctx) => {
          const row = ctx.machines.get(machineId);
          if (!row || (row.plugins === undefined && row.pluginsError === undefined && row.supportsProjectContext === undefined && row.pluginsBroken === undefined && row.pluginsUnreadable === undefined && row.pluginsInstalling === undefined)) return UNCHANGED;
          const { plugins: _plugins, supportsProjectContext: _support, pluginsBroken: _broken, pluginsUnreadable: _unreadable, pluginsInstalling: _installing, pluginsError: _error, ...withoutPlugins } = row;
          ctx.machines = new Map(ctx.machines).set(machineId, withoutPlugins);
        });
      }
    },
    clearAllMachinePlugins: () => {
      // The Node resolution goes with the roster: both were learned from the connection that is gone.
      for (const [contextId, context] of get().contexts) {
        if (![...context.machines.values()].some((machine) => machine.plugins !== undefined || machine.nodeRuntime !== undefined || machine.pluginsError !== undefined || machine.supportsProjectContext !== undefined || machine.pluginsBroken !== undefined || machine.pluginsUnreadable !== undefined || machine.pluginsInstalling !== undefined)) continue;
        get().patchContext(contextId, (ctx) => {
          const machines = new Map(ctx.machines);
          for (const [machineId, row] of machines) {
            if (row.plugins === undefined && row.nodeRuntime === undefined && row.pluginsError === undefined && row.supportsProjectContext === undefined && row.pluginsBroken === undefined && row.pluginsUnreadable === undefined && row.pluginsInstalling === undefined) continue;
            const { plugins: _plugins, nodeRuntime: _nodeRuntime, supportsProjectContext: _support, pluginsBroken: _broken, pluginsUnreadable: _unreadable, pluginsInstalling: _installing, pluginsError: _error, ...withoutPlugins } = row;
            machines.set(machineId, withoutPlugins);
          }
          ctx.machines = machines;
        });
      }
    },
    setMachinePromptEnhancement: (machineId, promptEnhancement) => {
      for (const [contextId, context] of get().contexts) {
        if (context.machines.get(machineId) === undefined) continue;
        get().patchContext(contextId, (ctx) => {
          const row = ctx.machines.get(machineId);
          if (row === undefined) return UNCHANGED;
          ctx.machines = new Map(ctx.machines).set(machineId, { ...row, promptEnhancement });
        });
        return;
      }
    },
    setMachineComputerUse: (machineId, computerUse) => {
      for (const [contextId, context] of get().contexts) {
        if (context.machines.get(machineId) === undefined) continue;
        get().patchContext(contextId, (ctx) => {
          const row = ctx.machines.get(machineId);
          if (row === undefined) return UNCHANGED;
          ctx.machines = new Map(ctx.machines).set(machineId, { ...row, computerUse });
        });
        return;
      }
    },
    setMachineNodeRuntime: (machineId, nodeRuntime) => {
      for (const [contextId, context] of get().contexts) {
        if (context.machines.get(machineId) === undefined) continue;
        get().patchContext(contextId, (ctx) => {
          const row = ctx.machines.get(machineId);
          if (row === undefined) return UNCHANGED;
          ctx.machines = new Map(ctx.machines).set(machineId, { ...row, nodeRuntime });
        });
        return;
      }
    },
    applyRegistryEvent: (event, contextId) => {
      const target = contextId ?? get().active.contextId;
      get().patchContext(target, (ctx) => {
        switch (event.type) {
          case "registry.machine.online": {
            ctx.machines.set(event.machine.machineId, event.machine);
            break;
          }
          /*
            A row changed without its liveness changing -- today, a rename.

            Handled the same way as `.online` because the payload is the same `MachineInfo`, and
            **separately** from it because that event asserts the machine is up as part of its
            meaning. Folding the two would resurrect an offline machine in the roster every time
            somebody renamed it; the relay sends the real `online` here, so replacing the row is
            enough.
          */
          case "registry.machine.updated": {
            ctx.machines.set(event.machine.machineId, event.machine);
            break;
          }
          case "registry.machine.offline": {
            const current = ctx.machines.get(event.machineId);
            if (!current) break;
            ctx.machines.set(event.machineId, { ...current, online: false });
            break;
          }
          case "registry.session.upsert":
          case "registry.session.removed":
            break;
          default:
            break;
        }
      });
      /*
        Keep the sticky name cache in step with a rename, under exactly the guards `setMachines`
        applies: never the local context, and never a name that says nothing.

        Only for `.updated`, deliberately. A rename is the one event that makes the remembered name
        *wrong* rather than merely old, and the remembered name is what a machine renders as once it
        has dropped off the roster -- so without this, renaming a machine and then losing it would
        put its old name back on screen. `.online` needs nothing here: it is followed by the roster
        push that `setMachines` already records.
      */
      if (event.type !== "registry.machine.updated" || target === LOCAL_CONTEXT_ID) return;
      const name = event.machine.name.trim();
      if (!name || name === event.machine.machineId) return;
      const known = get().machineNames;
      if (known[event.machine.machineId] === name) return;
      set({ machineNames: { ...known, [event.machine.machineId]: name } });
      saveSettings(currentSettings(get));
    },
    removeMachineSessions: (machineId, contextId) =>
      get().patchContext(contextId ?? get().active.contextId, (ctx) => {
        const droppedSessionIds = [...ctx.sessions.values()]
          .filter((session) => session.machineId === machineId)
          .map((session) => session.sessionId);
        if (droppedSessionIds.length === 0) return;
        for (const sessionId of droppedSessionIds) {
          ctx.sessions.delete(sessionId);
          ctx.transcripts.delete(sessionId);
          /*
            The paged-in history goes with the live stream, and forgetting it is not tidiness.
            `SessionHistorySlice` carries two things that outlive their session badly: `hasMore`,
            which `SessionPanel` reads to draw the "earlier history is above this line" bar *and*
            which `Controller.loadOlderHistory` short-circuits on -- so a machine that leaves and
            comes back with the same `sessionId` (the ordinary case: the id is the transcript's, not
            the connection's) would mark a seam on a transcript no page had been fetched for, or
            resolve scroll-up without ever asking; and the events themselves, which `joinHistory`
            concatenates in front of the live ones.

            **The in-flight reply is closed by `applyHistoryPage`'s roster guard**, not here: a
            `session.history` answer already on the wire when the machine goes still arrives, and a
            deletion cannot reach into the future. `controller.ts`'s `failPendingForMachine` is the
            general form of the same fix, giving up on the request itself - and on the four other
            pending maps that were waiting on the same machine, which this loop cannot reach.
          */
          ctx.history.delete(sessionId);
          ctx.liveEventAt.delete(sessionId);
          ctx.presence.delete(sessionId);
          ctx.turns.delete(sessionId);
        }
      }),
    /**
     * The projects analogue of `removeMachineSessions`: a machine leaving the pool takes its
     * projects with it, since nothing will refresh them and a stale row offers actions that cannot
     * reach anything. Worktrees are keyed by `projectId`, so they go too.
     */
    removeMachineProjects: (machineId, contextId) =>
      get().patchContext(contextId ?? get().active.contextId, (ctx) => {
        const dropped = [...ctx.projects.values()]
          .filter((project) => project.machineId === machineId)
          .map((project) => project.projectId);
        if (dropped.length === 0) return;
        for (const projectId of dropped) {
          ctx.projects.delete(projectId);
          ctx.worktrees.delete(projectId);
        }
      }),
    setThemeId: (id) => { set({ themeId: id }); saveSettings(currentSettings(get)); },
    setThemeMode: (mode) => { set({ themeMode: mode }); saveSettings(currentSettings(get)); },
    setLocale: (locale) => { set({ locale }); saveSettings(currentSettings(get)); },
    setLongContext: (on) => { set({ longContext: on }); saveSettings(currentSettings(get)); },
    setLogLevel: (level) => { set({ logLevel: level }); saveSettings(currentSettings(get)); },
    setAutoInstallUpdates: (on) => { set({ autoInstallUpdates: on }); saveSettings(currentSettings(get)); },
    setLastSeenVersion: (version) => { set({ lastSeenVersion: version }); saveSettings(currentSettings(get)); },
    setReplyLanguage: (setting) => { set({ replyLanguage: setting }); saveSettings(currentSettings(get)); },
    setAutoRegisterFolders: (on) => { set({ autoRegisterFolders: on, autoRegisterChosen: true }); saveSettings(currentSettings(get)); },
    markAutoRegistered: (keys) => {
      const next = [...new Set([...get().autoRegisteredFolders, ...keys])];
      if (next.length === get().autoRegisteredFolders.length) return;
      set({ autoRegisteredFolders: next });
      saveSettings(currentSettings(get));
    },
    setTurnLockExperiment: (on) => { set({ turnLockExperiment: on }); saveSettings(currentSettings(get)); },
    setRemoteFeaturesExperiment: (on) => { set({ remoteFeaturesExperiment: on }); saveSettings(currentSettings(get)); },
    setShowAutomatedSessions: (on) => { set({ showAutomatedSessions: on }); saveSettings(currentSettings(get)); },
    setSessionSidebarWidth: (width) => {
      const next = clampSessionSidebarWidth(width);
      // A click on the edge that moved nothing is not worth a write of the whole document.
      if (next === get().sessionSidebarWidth) return;
      set({ sessionSidebarWidth: next });
      saveSettings(currentSettings(get));
    },
    setSessionSidebarHidden: (hidden) => { set({ sessionSidebarHidden: hidden }); saveSettings(currentSettings(get)); },
    setWorkspaceRailAutoHide: (autoHide) => { set({ workspaceRailAutoHide: autoHide }); saveSettings(currentSettings(get)); },
    setNotificationMode: (mode) => { set({ notificationMode: mode }); saveSettings(currentSettings(get)); },
    setStallMinutes: (minutes) => {
      if (!isStallMinutes(minutes)) return;
      set({ stallMinutes: minutes });
      saveSettings(currentSettings(get));
    },
    setNotifyBackgroundTasks: (on) => { set({ notifyBackgroundTasks: on }); saveSettings(currentSettings(get)); },
    setHiddenModelSources: (vendor, hidden) => {
      const next: HiddenModelSources = { ...get().hiddenModelSources };
      if (hidden.length === 0) delete next[vendor];
      else next[vendor] = [...hidden];
      set({ hiddenModelSources: next });
      saveSettings(currentSettings(get));
    },
    setHiddenModels: (machineId, vendor, ids) => {
      set({ hiddenModels: withHiddenModels(get().hiddenModels, machineId, vendor, ids) });
      saveSettings(currentSettings(get));
    },
    setEffort: (vendor, sessionId, effort) => {
      const effortByVendor: EffortByVendor = { ...get().effortByVendor };
      // `default` is no preference: a new chat then starts wherever the vendor puts it.
      if (effort === DEFAULT_EFFORT) delete effortByVendor[vendor];
      else effortByVendor[vendor] = effort;
      set({
        effortByVendor,
        ...(sessionId === undefined ? {} : { sessionEfforts: { ...get().sessionEfforts, [sessionId]: effort } }),
      });
      saveSettings(currentSettings(get));
    },
    pinSessionEffort: (sessionId, effort) => {
      set({ sessionEfforts: { ...get().sessionEfforts, [sessionId]: effort } });
    },
    setSummaryCardDefault: (mode, open) => {
      if (get().summaryCard[mode] === open) return;
      set((s) => ({ summaryCard: { ...s.summaryCard, [mode]: open } }));
      saveSettings(currentSettings(get));
    },
    setSummarySectionFolded: (id, folded) => {
      const current = get().summaryCardSections;
      /*
        Through `rememberSectionFold`, which applies the cap and returns the map **by identity** when
        nothing would change. Both halves matter. The identity is the no-op guard: a section renders
        on every streamed token, and a write per render would rewrite the whole settings document per
        token. The cap has to run *here* and not only in the loader, or the live map grows past it
        for a whole session and the next launch silently drops the folds it trimmed on the way in -
        which is how an earlier revision behaved, and an outside review caught it.
      */
      const next = rememberSectionFold(current, id, folded);
      if (next === current) return;
      set({ summaryCardSections: next });
      saveSettings(currentSettings(get));
    },
    setSummarySubagentsView: (sessionId, view) => {
      const current = get().summarySubagents;
      /*
        The write lives in `summaryModel.ts` rather than here, and it returns the map **by
        identity** when nothing would change. That is both guards in one place: a repeated call
        must not rewrite a document that is rewritten whole, and `default` must withdraw the entry
        rather than store it - the same rule `roundMemory` and `setMachineCollapsed` follow, in the
        same document.
      */
      const next = rememberSubagentsView(current, sessionId, view);
      if (next === current) return;
      set({ summarySubagents: next });
      saveSettings(currentSettings(get));
    },
    setLayoutMode: (mode) => { set({ layoutMode: mode }); saveSettings(currentSettings(get)); },
    rememberBuddyReferences: (sessionId, memory) => set((s) => {
      const buddyReferences = new Map(s.buddyReferences);
      buddyReferences.set(sessionId, memory);
      return { buddyReferences };
    }),
    setFonts: (fonts) => { set({ fonts }); saveSettings(currentSettings(get)); },
    setUserThemes: (themes) => set({ userThemes: themes }),
    setDockLayout: (layout) => { set({ dockLayout: layout }); saveSettings(currentSettings(get)); },

    setKeybindings: (bindings) => { set({ keybindings: bindings }); saveSettings(currentSettings(get)); },
    /*
     * Newest first, de-duplicated by moving rather than by refusing: re-running a query is the
     * commonest way of using this list, and a repeat that stayed where it was would sink out of
     * sight exactly as it proved itself useful.
     */
    rememberSearch: (query) => {
      const text = query.trim();
      if (text.length === 0) return;
      const current = get().recentSearches;
      if (current[0] === text) return;
      const next = [text, ...current.filter((entry) => entry !== text)].slice(0, RECENT_SEARCH_LIMIT);
      set({ recentSearches: next });
      saveSettings(currentSettings(get));
    },
    clearRecentSearches: () => {
      if (get().recentSearches.length === 0) return;
      set({ recentSearches: [] });
      saveSettings(currentSettings(get));
    },
    /**
     * Fold or unfold one machine's session list.
     *
     * An unfolded machine is *deleted* rather than stored as `false`, so "never folded" and "unfolded
     * again" are one state. The alternative accumulates an entry per machine the user has ever
     * clicked, in a document that is rewritten whole on every write.
     */
    setAppPluginEnabled: (pluginId, enabled) => {
      const current = get().disabledAppPlugins ?? [];
      if (current.includes(pluginId) === !enabled) return;
      set({ disabledAppPlugins: enabled ? current.filter((id) => id !== pluginId) : [...current, pluginId] });
      saveSettings(currentSettings(get));
    },
    setPluginInstalled: (pluginId, installed) => {
      const current = get().installedPlugins ?? [];
      if (current.includes(pluginId) === installed) return;
      set({ installedPlugins: installed ? [...current, pluginId] : current.filter((id) => id !== pluginId), disabledAppPlugins: get().disabledAppPlugins?.filter((id) => id !== pluginId) });
      saveSettings(currentSettings(get));
    },
    seedInstalledPlugins: (pluginIds) => {
      if (get().installedPlugins !== undefined) return;
      set({ installedPlugins: [...new Set([...DEFAULT_INSTALLED_PLUGINS, ...pluginIds])] });
      saveSettings(currentSettings(get));
    },
    setPluginWidgets: (prefs) => {
      set({ pluginWidgets: prefs });
      saveSettings(currentSettings(get));
    },
    setPluginConfirmationsOff: (off) => {
      if (get().pluginConfirmationsOff === off) return;
      set({ pluginConfirmationsOff: off });
      saveSettings(currentSettings(get));
    },
    setMachineCollapsed: (machineId, collapsed) => {
      const current = get().collapsedMachines;
      if ((current[machineId] === true) === collapsed) return;
      const next = { ...current };
      if (collapsed) next[machineId] = true;
      else delete next[machineId];
      set({ collapsedMachines: next });
      saveSettings(currentSettings(get));
    },
    setProjectCollapsed: (groupKey, collapsed) => {
      const current = get().collapsedProjects;
      if ((current[groupKey] === true) === collapsed) return;
      const next = { ...current };
      if (collapsed) next[groupKey] = true;
      else delete next[groupKey];
      set({ collapsedProjects: next });
      saveSettings(currentSettings(get));
    },
    /**
     * Record — or withdraw — the reader's disagreement with a round's default expansion.
     *
     * `undefined` withdraws, and it is the interesting caller rather than an afterthought: it is how
     * a round that ends **clears** a choice the reader made while it was running, which is the rule
     * the design calls auto-collapse. Storing the default instead would leave the round pinned open
     * for ever by a click that meant "let me watch this work happen".
     *
     * No no-op guard, unlike {@link setMachineCollapsed}: `rememberRound` re-writes an existing slot
     * to refresh its position in the cap's recency order, so a write that changes no *value* still
     * changes the record and skipping it would let an actively-used entry be evicted. It compares
     * the two objects instead, which also covers the case the guard was for.
     */
    setRoundExpanded: (slot, choice) => {
      const current = get().roundMemory;
      const next = rememberRound(current, slot, choice);
      if (next === current) return;
      set({ roundMemory: next });
      saveSettings(currentSettings(get));
    },
    /**
     * Point one machine's session list at an order and a horizon.
     *
     * A view equal to the default is *deleted* rather than stored, on the same rule as
     * {@link setMachineCollapsed}: "never chose" and "chose the default back" are one state, and a
     * document rewritten whole on every write should not accumulate an entry per machine somebody
     * once opened a menu on.
     */
    setSessionPinned: (machineId, sessionId, pinned) => {
      const key = sessionPinKey(machineId, sessionId);
      const next = { ...get().pinnedSessions };
      if (pinned) next[key] = true;
      else delete next[key];
      set({ pinnedSessions: next });
      saveSettings(currentSettings(get));
    },
    /*
      The two below are the same shape as the one above, deliberately: an unpin *deletes* rather
      than storing `false`, so "never pinned" and "pinned then unpinned" are one state and the
      document does not grow an entry per thing anybody ever right-clicked.
    */
    setProjectPinned: (entryKey, pinned) => {
      const key = projectPinKey(entryKey);
      const next = { ...get().pinnedProjects };
      if (pinned) next[key] = true;
      else delete next[key];
      set({ pinnedProjects: next });
      saveSettings(currentSettings(get));
    },
    keepLocalFolders: (entryKeys) => {
      const next = [...new Set([...get().localKeptFolders, ...entryKeys])];
      if (next.length === get().localKeptFolders.length) return;
      set({ localKeptFolders: next });
      if (!get().localKeptVolatile) saveSettings(currentSettings(get));
    },
    /**
     * Rename a local project, which is a write to this map and nothing else: a local project has no
     * relay row, and the machine's registry has no name field -- it calls a project after its root
     * folder's last segment (`ProjectRegistry::add`), which nothing here changes.
     *
     * The key is the project's **root folder** (`machineId:daemonProjectId`), which is what the chat
     * list names a project by and therefore what the caller passes back.
     *
     * **Written even when the launch is volatile**, unlike `keepLocalFolders` above: that guard exists
     * because a *promotion* is not something the user did and must not be the write that replaces a
     * settings document boot could not parse. A rename is the user's own action, and every other
     * user-changed setting (`setProjectPinned`, `setSessionPinned`) writes regardless -- so a rename
     * that silently did not would be the one control that appears to work and loses the name.
     */
    renameLocalProject: (key, name) => {
      set({ localProjectNames: renameLocalProject(get().localProjectNames, key, name) });
      saveSettings(currentSettings(get));
    },
    forgetLocalProjectName: (key) => {
      const next = forgetLocalProjectName(get().localProjectNames, key);
      if (next === get().localProjectNames) return;
      set({ localProjectNames: next });
      saveSettings(currentSettings(get));
    },
    adoptPromotedProjectName: (promoted, contextId) => {
      /*
        A workspace project is named by the relay's row and has no entry in this map, so there is
        nothing to carry -- and asking would be wrong rather than merely idle: the map is keyed
        `machineId:daemonProjectId`, which a relay project id would collide with on nothing.
      */
      const ctx = get().contexts.get(contextId);
      if (ctx?.kind !== "local") return;
      const next = carryPromotedName(get().localProjectNames, [...ctx.projects.values()], promoted);
      if (next === get().localProjectNames) return;
      set({ localProjectNames: next });
      /*
        Persisted unless this launch's document is one boot could not parse, exactly as
        `keepLocalFolders` does above and for the same reason: the carry is a *consequence* of
        something the user did (removing the root folder, or moving it into another project) rather
        than a thing they asked for, so it must not be the write that replaces a document left on
        disk for hand recovery.

        It does have to be written in the ordinary case, because it cannot be recomputed: it is read
        off the roster as it stood *before* the promoted folder lost its parent, and that state is
        gone by the next launch. Carrying it in memory alone would show the right name until the app
        was closed and then lose it.
      */
      if (!get().localKeptVolatile) saveSettings(currentSettings(get));
    },
    setPluginPinned: (machineId, contributionRef, pinned) => {
      const key = pluginPinKey(machineId, contributionRef);
      const next = { ...get().pinnedPlugins };
      if (pinned) next[key] = true;
      else delete next[key];
      set({ pinnedPlugins: next });
      saveSettings(currentSettings(get));
    },
    /**
     * Scope the sidebar to a machine, and remember it for this workspace.
     *
     * No session restore rides along, unlike `setActiveProjectKey`: the active project is derived
     * from the focused tab now, so re-pointing the sidebar at another machine is not a statement
     * about which conversation the editor should show. The open tab stays open, and a reader who
     * switches machines to look at something and switches back finds their work where they left it.
     */
    setActiveMachineId: (machineId) => {
      const s = get();
      if (s.activeMachineId === machineId) return;
      set({
        activeMachineId: machineId,
        selectionMemory: rememberMachine(s.selectionMemory, s.active, machineId),
      });
      saveSettings(currentSettings(get));
    },
    setMachineSessionView: (machineId, view) => {
      const current = get().machineSessionViews;
      const held = current[machineId] ?? DEFAULT_MACHINE_SESSION_VIEW;
      /*
        Compared by `machineSessionViewsEqual`, which walks the view's own keys rather than naming
        them here.

        This guard keeps an idempotent write off the settings document, and it has swallowed a real
        change twice: it was written when a view was `sort` and `window`, and both fields added since
        -- `groupBy`, then `pageSize` -- were forgotten in it. The symptom is silent and identical
        each time: a change to only the new field compares equal, the write is skipped, and the
        control does nothing on a machine still at its defaults, which is every machine the first
        time anybody reaches for it. Naming fields here is what kept being wrong, so it stopped.
      */
      if (machineSessionViewsEqual(held, view)) return;
      const next = { ...current };
      if (isDefaultMachineSessionView(view)) delete next[machineId];
      else next[machineId] = view;
      set({ machineSessionViews: next });
      saveSettings(currentSettings(get));
    },
    clearMachineSessionViews: () => {
      if (Object.keys(get().machineSessionViews).length === 0) return;
      set({ machineSessionViews: {} });
      saveSettings(currentSettings(get));
    },
    setForkDraft: (id, draft) => {
      const forkDrafts = { ...get().forkDrafts };
      if (draft === undefined) delete forkDrafts[id];
      else forkDrafts[id] = draft;
      set({ forkDrafts });
      saveSettings(currentSettings(get));
    },
    setDraft: (machineId, patch) => {
      set({ drafts: putDraft(get().drafts, machineId, patch) });
      saveSettings(currentSettings(get));
    },
    rememberChatLocation: (key, location) => {
      set({ lastChatLocations: rememberDraftLocation(get().lastChatLocations, key, location) });
      saveSettings(currentSettings(get));
    },
    discardDraft: (machineId) => {
      const next = clearDraft(get().drafts, machineId);
      if (next === get().drafts) return;
      set({ drafts: next });
      // The highlight follows the draft: a discarded one has no row left to light up, and leaving
      // the marker set would keep the sidebar claiming a selection that is not on screen any more.
      if (get().activeDraftMachineId === machineId) set({ activeDraftMachineId: undefined });
      saveSettings(currentSettings(get));
    },
    /**
     * The tab closed, so the draft is gone. Closing **is** the discard.
     *
     * It used to depend on whether a folder had been chosen: a draft with one was a pending chat that
     * happened to have no tab open and kept its sidebar row, a draft without one was the pane and
     * nothing else. That distinction went with the composer's discard button. The button was the only
     * way to be rid of a draft that had a folder, so keeping the rule without it would have left a row
     * nothing could remove -- reachable only by sending the message it was standing in for.
     *
     * So there is one rule now, and it is the one a reader already assumes from the tab: an unsent
     * chat lasts as long as the pane showing it. Nothing is owed a confirmation, because nothing here
     * has been sent anywhere; the folder and the model are a question half-answered, not work.
     */
    closeDraft: (machineId) => {
      if (get().activeDraftMachineId === machineId) set({ activeDraftMachineId: undefined });
      // A pending fork must keep its request/session identity even if its pane is closed.
      const fork = get().forkDrafts[machineId];
      if (fork !== undefined) {
        if (fork.requestId === undefined && fork.sessionId === undefined) get().setForkDraft(machineId, undefined);
        return;
      }
      const doomed = get().drafts[machineId];
      const next = clearDraft(get().drafts, machineId);
      if (next === get().drafts) return;
      set({ drafts: next });
      /*
        Saved only when the draft being dropped was one the settings document actually holds.

        `durableDrafts` filters the folderless out of every write, so discarding one of those changes
        nothing on disk and a save would rewrite the whole document to say what it already says. A
        draft *with* a folder is the opposite case and the reason this call exists at all: it was
        written down, so without the save it would come back on the next launch and the close would
        read as having silently failed.
      */
      if (draftIsDurable(doomed)) saveSettings(currentSettings(get));
    },
    setActiveDraft: (machineId) => {
      if (get().activeDraftMachineId === machineId) return;
      set({ activeDraftMachineId: machineId });
    },
    /**
     * Choose a project, and follow it to the session that project was last left on.
     *
     * The restore is gated on the roster **already holding** that session, because this one is not
     * deferred: the project changed inside a live context, so if the session existed it is here now.
     * An absent id is left in the memory rather than dropped - the machine that held it can come
     * back, and `useRememberedSession` retries on every roster.
     */
    setActiveProjectKey: (key) => {
      const s = get();
      if (s.activeProjectKey === key) return;
      const selectionMemory = rememberProject(s.selectionMemory, s.active, key);
      const remembered = recallSession(selectionMemory, s.active, key);
      set({
        activeProjectKey: key,
        selectionMemory,
        activeSessionId: remembered !== undefined && s.sessions.has(remembered) ? remembered : undefined,
        // Cleared alongside the session it competes with: this line restores a *session* selection,
        // and a stale draft marker would win the highlight over the row just restored.
        activeDraftMachineId: undefined,
      });
      saveSettings(currentSettings(get));
    },
    setOrgTree: (org, contextId) => {
      const target = contextId ?? get().active.contextId;
      get().patchContext(target, (ctx) => {
        ctx.org = org;
      });
      /*
        Teach the pins the names, because a roster is the only place they exist.

        A pin is the rail's offline fallback, and until this line it fell back to an id: three
        workspaces on one relay all rendered as "CM", every cuid's first two letters. Writing the
        name down whenever a roster arrives is what makes the *next* disconnected boot legible, and
        it is also the only repair path for the nameless pins already on disk - nothing else in the
        client ever revisits a pin it has.

        Names only, never membership: a workspace missing from the roster keeps its pin and its last
        name. Leaving the relay is `forgetServer`'s job and a transient empty tree is not that, so a
        tree that arrives short must not quietly unpin anything.
      */
      if (org === undefined) return;
      const named = new Map(org.workspaces.map((workspace) => [workspace.workspaceId, workspace.name]));
      let changed = false;
      const pinnedWorkspaces = get().pinnedWorkspaces.map((pin) => {
        if (pin.serverId !== target) return pin;
        const name = named.get(pin.workspaceId);
        if (name === undefined || name === pin.name) return pin;
        changed = true;
        return { ...pin, name };
      });
      // Guarded because this runs on every org refresh, and an unconditional `set` would publish
      // the whole store - and rewrite settings.json - once per poll for no change at all.
      if (!changed) return;
      set({ pinnedWorkspaces });
      saveSettings(currentSettings(get));
    },
    setMachineAccess: (rows, contextId) => {
      get().patchContext(contextId ?? get().active.contextId, (ctx) => {
        ctx.machineAccess = new Map(rows.map((row) => [row.machineId, row.permission]));
        // Only the rows that carry the member, which is only the caller's own machines: the relay
        // omits it for everybody else, and writing `false` for an absent one would put a toggle on
        // a machine the reader cannot switch. See `RelayContext.machineSharing`.
        ctx.machineSharing = new Map(
          rows.flatMap((row) => (row.shared === undefined ? [] : [[row.machineId, row.shared] as const])),
        );
        /*
          Derived here rather than handed in beside the rows, and that is the whole reason this
          setter takes the response: three projections of one answer cannot come apart if one call
          makes all three. `?? false` is the compatibility read -- a relay too old to send the field
          has no `PATCH /machines/{id}` either, so treating its silence as "may not" is what that
          relay would actually do.
        */
        ctx.machineManage = new Set(
          rows.flatMap((row) => ((row.manage ?? false) ? [row.machineId] : [])),
        );
        // The answer *is* the status. Set here rather than by a second call from the controller, so
        // there is no ordering in which a map has landed and the readers still think it has not.
        ctx.machineAccessStatus = "loaded";
      });
    },
    setMachineAccessPending: (contextId) => {
      get().patchContext(contextId ?? get().active.contextId, (ctx) => {
        if (ctx.machineAccessStatus !== "unasked") return;
        ctx.machineAccessStatus = "pending";
      });
    },
    setMachineAccessFailed: (contextId) => {
      get().patchContext(contextId ?? get().active.contextId, (ctx) => {
        if (ctx.machineAccessStatus === "loaded") return;
        ctx.machineAccessStatus = "failed";
      });
    },
    applyOrgEvent: (event, contextId) => {
      get().patchContext(contextId ?? get().active.contextId, (ctx) => {
        if (!ctx.org) return;
        switch (event.change) {
          case "workspace.removed":
            ctx.org = { workspaces: ctx.org.workspaces.filter((workspace) => workspace.workspaceId !== event.workspaceId) };
            break;
          case "workspace.created":
          case "project.created":
          case "project.removed":
          case "checkout.created":
          case "checkout.removed":
          case "member.changed":
            ctx.orgStale = true;
            break;
          default:
            break;
        }
      });
    },

    applySessionEvents: (events, contextId) => {
      if (events.length === 0) return;
      const target = contextId ?? get().active.contextId;
      // Read off the un-proxied context, for the reason the single-event path gives: touching the
      // roster through the draft's proxy would copy `sessions` and publish a new identity for it.
      const held = get().contexts.get(target);

      // A batch can span sessions: one relay connection carries every session on the machine, so a
      // busy tick interleaves them. Grouping keeps each transcript to a single array build.
      const runs = new Map<string, SessionEventMsg[]>();
      for (const event of events) {
        const run = runs.get(event.sessionId);
        if (run === undefined) runs.set(event.sessionId, [event]);
        else run.push(event);
      }

      get().patchContext(target, (ctx) => {
        let changed = false;
        for (const [sessionId, run] of runs) {
          const current = ctx.transcripts.get(sessionId) ?? [];
          const summary = held?.sessions.get(sessionId);
          const watermark = held?.liveEventAt.get(sessionId);
          let newest = watermark;
          // Like the single-event path, only consider events that actually enter the transcript.
          const next = insertManyBySeq(current, run, (event) => {
            if (isWitness(summary, event) && epoch(event.ts) > epoch(newest)) newest = event.ts;
          });
          // Every event in the run was already held - a reconnect re-attaches from the last seq
          // held, inclusive - so there is nothing to write for this session.
          if (next === current) continue;
          ctx.transcripts.set(sessionId, next);
          if (newest !== undefined && newest !== watermark) ctx.liveEventAt.set(sessionId, newest);
          changed = true;
        }
        return changed ? undefined : UNCHANGED;
      });
    },
    applyHistoryPage: (sessionId, page, contextId) => {
      const target = contextId ?? get().active.contextId;
      /*
        **A page for a session that is not on the roster is dropped, before any draft is taken.**

        `Controller.loadOlderHistory` records its pending request under a `requestId` and nothing
        else, so a reply already on the wire when `removeMachineSessions` runs still arrives and
        still resolves. Without this it wrote the slice back into the map that had just been emptied
        -- and a machine that comes back brings its sessions under the *same* ids (the id is the
        transcript's, not the connection's), so the returning session adopted its predecessor's
        scrollback, its cursor, and a seam bar over transcript nothing had fetched.

        Safe because a page cannot legitimately arrive *before* its roster entry: `loadOlderHistory`
        rejects outright when `sessions.get(sessionId)` has no `machineId`, so the entry exists at
        send time. A machine leaving the pool or a complete session list can remove it afterwards.

        Read off the live context rather than inside the mutator so a dropped page costs nothing:
        `patchContext`'s proxy copies each Map it is asked for, and a page that publishes nothing
        should not pay for one.
      */
      if (get().contexts.get(target)?.sessions.has(sessionId) !== true) return;
      /*
        **A page asked for from a cursor must still continue the slice it was asked for.** A page
        is "the stretch below `before`", so it only belongs in front of a slice whose oldest point
        is still `before`. While it was in flight the slice may have been evicted (a tombstone has
        no cursor) or started over from the newest window; prepending it then would leave a gap
        between the newest events and this old page that nothing ever fills, and a `hasMore: false`
        would report a history read to its start that was not.
      */
      const current = get().contexts.get(target)?.history.get(sessionId);
      if (page.before !== undefined && (current === undefined || current.evicted === true || current.cursor !== page.before)) return;
      get().patchContext(target, (ctx) => {
        // A tombstone holds nothing, so a page landing on one starts the slice over (it is the
        // newest window again: the reader that asked for it had no cursor to send).
        const previous = ctx.history.get(sessionId);
        const held = previous?.evicted === true ? undefined : previous;
        const known = new Set((held?.events ?? []).map((event) => event.seq));
        const fresh = page.events.filter((event) => !known.has(event.seq));
        let bytes = historySliceBytes(held);
        for (const event of fresh) bytes += historyEventBytes(event);
        const next: SessionHistorySlice = {
          events: fresh.length === 0 ? (held?.events ?? []) : [...fresh, ...(held?.events ?? [])],
          cursor: page.cursor,
          hasMore: page.hasMore,
          bytes,
          // The per-session budget: once reached, nothing reads further back. See `historyBudget.ts`.
          ...(page.hasMore && bytes >= HISTORY_SESSION_MAX_BYTES ? { capped: true } : {}),
          viewedAt: previous?.viewedAt ?? Date.now(),
        };
        // An empty page whose flags say nothing new is a publish with nothing to publish, and a
        // publish notifies every mounted selector synchronously. That is the shape of the last page
        // when the reader keeps scrolling past the start of the conversation.
        if (
          held !== undefined
          && fresh.length === 0
          && held.cursor === next.cursor
          && held.hasMore === next.hasMore
          && held.capped === next.capped
        ) {
          return UNCHANGED;
        }
        ctx.history.set(sessionId, next);
        return undefined;
      });
      enforceHistoryBudget(target, sessionId);
    },
    touchHistory: (sessionId, contextId) => {
      const target = contextId ?? get().active.contextId;
      if (get().contexts.get(target)?.history.has(sessionId) !== true) return;
      get().patchContext(target, (ctx) => {
        const held = ctx.history.get(sessionId)!;
        // Opening an evicted session is asking for its history back: drop the tombstone so the
        // reader starts again from the newest window.
        if (held.evicted === true) ctx.history.delete(sessionId);
        else ctx.history.set(sessionId, { ...held, viewedAt: Date.now() });
      });
    },
    setHistoryReading: (sessionId, reading) => {
      const current = get().historyReading;
      if (current.has(sessionId) === reading) return;
      const next = new Set(current);
      if (reading) next.add(sessionId);
      else next.delete(sessionId);
      set({ historyReading: next });
    },
    releaseTranscript: (sessionId, contextId) => {
      get().patchContext(contextId, (ctx) => {
        const transcript = ctx.transcripts.delete(sessionId);
        const history = ctx.history.delete(sessionId);
        return transcript || history ? undefined : UNCHANGED;
      });
      const key = JSON.stringify([contextId, sessionId]);
      if (get().roundHistoryViews.has(key)) {
        const views = new Map(get().roundHistoryViews);
        views.delete(key);
        set({ roundHistoryViews: views });
      }
    },
    setHistoryOpen: (sessionId, open) => {
      const current = get().historyOpen;
      if (current.has(sessionId) === open) return;
      const next = new Set(current);
      if (open) next.add(sessionId);
      else next.delete(sessionId);
      set({ historyOpen: next });
    },
    applyEvent: (event, contextId, completeSessionList) => {
      /**
       * An upgraded install keeps the folders of the conversations it already had (#944), as the
       * daemon reports them: the first list and the background hydration after it alike. See
       * `SessionState.localKeptBefore`. Local only, because only a local workspace ever listed them.
       */
      const keepUpgradedFolders = (target: string, sessions: readonly SessionSummary[]): void => {
        const { localKeptBefore, localKeptFolders, contexts } = get();
        if (localKeptBefore === undefined || contexts.get(target)?.kind !== "local") return;
        // Switched off by hand: the workspace keeps nothing it was not given. See `keepsUpgradedFolders`.
        if (!keepsUpgradedFolders(get())) return;
        const added = keptFolderAdditions(sessions, localKeptBefore, localKeptFolders);
        if (added !== undefined) get().keepLocalFolders(added);
      };
      switch (event.type) {
        case "session.list.result": {
          const target = contextId ?? get().active.contextId;
          const held = get().contexts.get(target);
          const retract = retractable(held, event.sessions);
          const reported = completeSessionList && new Set(event.sessions.map((session) => session.sessionId));
          get().patchContext(target, (ctx) => {
            if (reported && held) {
              for (const id of held.sessions.keys()) {
                if (reported.has(id)) continue;
                ctx.sessions.delete(id);
                ctx.transcripts.delete(id);
                ctx.history.delete(id);
                ctx.liveEventAt.delete(id);
                ctx.presence.delete(id);
                ctx.turns.delete(id);
              }
            }
            for (const s of event.sessions) ctx.sessions.set(s.sessionId, s);
            for (const sessionId of retract) ctx.liveEventAt.delete(sessionId);
          });
          const dropped = forgetPtyStateForNonPty(get(), event.sessions);
          if (dropped) set(dropped);
          keepUpgradedFolders(target, event.sessions);
          break;
        }
        case "session.lifecycle": {
          const target = contextId ?? get().active.contextId;
          const retract = retractable(get().contexts.get(target), [event.summary]);
          get().patchContext(target, (ctx) => {
            /*
              Nothing to do when the summary is the one already held and there is nothing to retract.

              Unlike `history` this case always published, and a publish is not cheap at roster size:
              it clones the whole `sessions` map and invalidates every `useShallow` selector over it,
              which rebuilds the chat list. The protocol *invites* redundant frames -- `events.ts`
              says a client "must treat a `session.lifecycle` that changes nothing but this as a real
              update rather than a duplicate" -- and a re-list on reconnect re-sends the roster
              wholesale, so the duplicates are ordinary rather than exceptional. Comparing is O(fields)
              against an O(sessions) clone.
            */
            if (retract.length === 0 && sameSummary(ctx.sessions.get(event.sessionId), event.summary)) {
              return UNCHANGED;
            }
            ctx.sessions.set(event.sessionId, event.summary);
            for (const sessionId of retract) ctx.liveEventAt.delete(sessionId);
          });
          const dropped = forgetPtyStateForNonPty(get(), [event.summary]);
          if (dropped) set(dropped);
          keepUpgradedFolders(target, [event.summary]);
          break;
        }
        case "project.list.result": {
          const local = (contextId ?? get().active.contextId) === LOCAL_CONTEXT_ID;
          if (local && event.importableFolders) set({ localImportableFolders: event.importableFolders });
          get().patchContext(contextId ?? get().active.contextId, (ctx) => {
            // Merge per machine rather than replacing. `project.list` is broadcast to every pooled
            // client, so under fan-out each machine answers with only its own projects and a
            // wholesale replace left just the last responder's. The incoming batch names the
            // machines it speaks for, so drop only those and insert.
            const machineIds = new Set(event.projects.map((p) => p.machineId));
            if (local && event.importableFolders) {
              for (const folder of event.importableFolders) machineIds.add(folder.machineId);
              if (ctx.machines.size === 1) for (const id of ctx.machines.keys()) machineIds.add(id);
            }
            for (const [projectId, project] of ctx.projects) {
              if (machineIds.has(project.machineId)) ctx.projects.delete(projectId);
            }
            for (const p of event.projects) ctx.projects.set(p.projectId, p);
          });
          break;
        }
        case "project.lifecycle": {
          const target = contextId ?? get().active.contextId;
          /*
            Before the upsert below, and that ordering is what makes this work: the promotion is
            read from the roster's *previous* state, where the promoted folder is still recorded as
            filed under the project whose root has just changed. Applied after, the child would
            already have lost its parent and there would be nothing to recognise (`localProjects.ts`
            `carryPromotedName`).
          */
          if (event.change === "added") get().adoptPromotedProjectName(event.project, target);
          get().patchContext(target, (ctx) => {
            if (event.change === "removed") {
              ctx.projects.delete(event.project.projectId);
              ctx.worktrees.delete(event.project.projectId);
              return;
            }
            if (event.change === "health") {
              const current = ctx.projects.get(event.project.projectId);
              ctx.projects.set(event.project.projectId, current ? { ...current, health: event.project.health } : event.project);
              return;
            }
            ctx.projects.set(event.project.projectId, event.project);
          });
          break;
        }
        case "worktree.list.result": {
          get().patchContext(contextId ?? get().active.contextId, (ctx) => {
            // A plain listing does not measure (#1385), so a size an earlier `sizes` listing found is
            // kept on a row that is still idle rather than blanked by the next routine refresh.
            const before = new Map((ctx.worktrees.get(event.projectId) ?? []).map((w) => [w.worktreeId, w.diskBytes]));
            ctx.worktrees.set(event.projectId, event.worktrees.map((w) => {
              const known = before.get(w.worktreeId);
              return w.idle === true && w.diskBytes === undefined && known !== undefined ? { ...w, diskBytes: known } : w;
            }));
          });
          break;
        }
        case "worktree.lifecycle": {
          get().patchContext(contextId ?? get().active.contextId, (ctx) => {
            const list = [...(ctx.worktrees.get(event.worktree.projectId) ?? [])];
            const idx = list.findIndex((w) => w.worktreeId === event.worktree.worktreeId);
            if (event.change === "removed") {
              if (idx >= 0) list.splice(idx, 1);
            } else if (idx >= 0) {
              list[idx] = event.worktree;
            } else {
              list.push(event.worktree);
            }
            ctx.worktrees.set(event.worktree.projectId, list);
          });
          break;
        }
        case "worktree.status": {
          get().patchContext(contextId ?? get().active.contextId, (ctx) => {
            ctx.worktreeStatuses.set(event.worktreeId, event.status);
            /*
              A checkout that changed is no longer known to be idle (#1385), and stays so until the
              daemon judges it again in a listing: an edit followed by a commit reads clean, but the new
              commit was never checked against the base or the remotes.
            */
            if (event.status.state !== "clean" || event.status.changedFiles !== 0) {
              for (const [projectId, rows] of ctx.worktrees) {
                if (!rows.some((w) => w.worktreeId === event.worktreeId && w.idle === true)) continue;
                ctx.worktrees.set(projectId, rows.map((w) => {
                  if (w.worktreeId !== event.worktreeId) return w;
                  const { idle: _idle, diskBytes: _bytes, ...rest } = w;
                  return rest;
                }));
              }
            }
            if (event.files) {
              ctx.worktreeFiles.set(event.worktreeId, event.files);
            }
          });
          break;
        }
        case "session.event": {
          const target = contextId ?? get().active.contextId;
          /**
           * The event's provenance, decided *here* - at arrival - and never re-decided.
           *
           * Read off the un-proxied context on purpose: `patchContext`'s draft copies a Map the
           * moment it is touched, so reading the roster through it would publish a new `sessions`
           * identity for every streamed token.
           */
          const held = get().contexts.get(target);
          const summary = held?.sessions.get(event.sessionId);
          const watermark = held?.liveEventAt.get(event.sessionId);
          const witness = isWitness(summary, event);
          get().patchContext(target, (ctx) => {
            const current = ctx.transcripts.get(event.sessionId) ?? [];
            const next = insertBySeq(current, event);
            // Already held, so this is a re-delivered replay - a reconnect re-attaches from the last
            // seq held, inclusive - and its provenance was settled the first time it arrived.
            // `UNCHANGED`, not a bare `return`: nothing was written, so there is nothing to publish,
            // and publishing anyway is what made a replay cost a notification cascade per frame.
            if (next === current) return UNCHANGED;
            ctx.transcripts.set(event.sessionId, next);
            if (witness && epoch(event.ts) > epoch(watermark)) ctx.liveEventAt.set(event.sessionId, event.ts);
          });
          break;
        }
        case "presence": {
          get().patchContext(contextId ?? get().active.contextId, (ctx) => {
            ctx.presence.set(event.sessionId, event.viewers);
            /*
              Every roster is also a free directory update, and this is the cheapest place to take
              it: a viewer's name came from a live connection, so it is fresher than any snapshot,
              and remembering it here means a mention stays nameable after they detach.
            */
            for (const viewer of event.viewers) {
              ctx.knownUsers.set(viewer.userId, { userId: viewer.userId, name: viewer.name });
            }
          });
          break;
        }
        case "mention.state": {
          get().patchContext(contextId ?? get().active.contextId, (ctx) => {
            /*
              Last write wins, and an **empty map is stored rather than deleted**.

              The daemon emits this on every change including the change to empty, because an
              emptied map is how a badge is told to clear -- so suppressing it here as "nothing to
              say" is exactly the bug the protocol's docstring warns about. Storing `{}` and
              deleting the key happen to read the same through `pendingFor`, and storing is the one
              that stays correct if anything ever iterates these keys.
            */
            ctx.mentions.set(event.sessionId, event.pending);
          });
          break;
        }
        case "turn": {
          get().patchContext(contextId ?? get().active.contextId, (ctx) => {
            /**
             * `takenFrom` is kept on the turn, not consumed and dropped.
             *
             * It arrives on exactly one event - the forced hand-over - and it is the only moment the
             * person who lost the keyboard can be told they lost it. A holder name changing quietly
             * in a status line is not being told; it is the multi-human shape of a focus steal.
             */
            ctx.turns.set(event.sessionId, {
              holder: event.holder,
              expiresAt: event.expiresAt,
              ...(event.takenFrom === undefined ? {} : { takenFrom: event.takenFrom }),
            });
          });
          break;
        }
        default:
          break;
      }
    },
  });
  });
}
