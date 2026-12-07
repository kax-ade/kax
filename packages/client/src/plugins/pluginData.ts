/**
 * The curated selector layer: what a plugin may read of the client's own state.
 *
 * # Why this exists
 *
 * There was no selector layer to read before this file. Every surface — a hook, a component, a
 * workbench pane — reaches into `SessionState` directly through `useSessionState`, which is fine for
 * host code and impossible for a plugin: a plugin gets a sandboxed frame with an opaque origin, a
 * `postMessage` port, and no store, no hook and no module instance in the host page. What a plugin
 * could reach was whatever a host-registered bridge method had been hand-written for it, per plugin.
 * This module is what that pattern was standing in for.
 *
 * It is deliberately **not** a generic "read the store" escape hatch. Each function answers one named
 * question with one named shape, and a field a function does not name is a field a plugin cannot see.
 * The precedent is `desktopPetBridge.ts`'s `DesktopPetStateSource` — four fields chosen by hand —
 * generalised from one plugin's needs to the ones a session-scoped pane actually has.
 *
 * # The three rules every function here keeps
 *
 * 1. **Never a store object.** No `Map`, no store, no live reference crosses this boundary; a plugin
 *    holds a plain value or nothing. `ReadonlyMap` on {@link PluginDataSource} is what the *host*
 *    passes in, and every function projects out of it rather than handing it on.
 * 2. **Identity, never the payload.** Every function takes {@link PluginDataAnchors} and filters by
 *    it. Nothing here treats a session id, machine id or path out of a frame's `params` as
 *    authority — see {@link checkPluginDataParams}, which is the refusal half of that rule.
 * 3. **Stable references.** `useSyncExternalStore` compares with `Object.is`, so a selector used
 *    directly as a snapshot must not build a fresh object per call. The **list** functions here
 *    (`pluginSessions`, `pluginSubagents`, `pluginRounds`, `pluginProjectWorktrees`) are memoised on
 *    their inputs' identity and give back the same array until the state moves — `store/subagents.ts`
 *    and `store/enabledAppPlugins.ts` are the templates.
 *
 *    The **single-value** functions (`pluginSession`, `pluginPresence`, `pluginSessionVcs`,
 *    `pluginMachine`) allocate per call and do **not** give a stable reference. That is deliberate and
 *    it is stated here so no caller assumes otherwise: they answer over a different map each time
 *    (a session row, a presence roster, a machine row), so a memo would have to be keyed on those
 *    maps or on a per-call string, and either way the host's own render path is the better place to
 *    put the memo — `useMemo` over the array from the list function, or a `useSyncExternalStore`
 *    `getSnapshot` that reads one field rather than the whole object. A plugin never calls these from
 *    a React render at all: it calls them through the bridge, once per `postMessage`.
 */

import { pluginLevelOf, type PluginAnchors, type PluginScopeLevel } from "@cadre/protocol/plugin-anchors";
import { normalize } from "../fs/sandbox.js";
import { liveActivity, liveSubagents, subagentsOf } from "../store/subagents.js";
import { automationOf } from "../components/transcript/automation.js";
import { joinHistory } from "../components/transcript/joinHistory.js";
import type { SessionState } from "../store/store.js";
import type { SessionHistorySlice } from "../store/context.js";
import type {
  FileStatusEntry,
  PresenceViewer,
  SessionEventMsg,
  SessionSummary,
  SubagentData,
  Viewer,
  WorktreeInfo,
  WorktreeStatus,
} from "@cadre/protocol";

const EMPTY_EVENTS: readonly SessionEventMsg[] = [];
const EMPTY_SESSIONS: readonly PluginSessionSummary[] = [];
const EMPTY_SUBAGENTS: readonly PluginSubagent[] = [];
const EMPTY_ROUNDS: readonly PluginRound[] = [];
const EMPTY_WORKTREES: readonly PluginWorktree[] = [];
const EMPTY_WORKTREE_LIST: readonly WorktreeInfo[] = [];
const EMPTY_FILE_LIST: readonly FileStatusEntry[] = [];

/**
 * The anchors a data read is scoped by: exactly the chain `plugin-anchors.ts` defines.
 *
 * Named for what it is *for* here rather than declaring a second shape. A data call always targets a
 * machine, so {@link pluginDataScope} refuses an `app`-level instance — the same answer
 * `workbench/pluginRestore.ts` already gives a tab in that position.
 */
export type PluginDataAnchors = PluginAnchors & { contextId?: string };

/**
 * The store slices this layer reads, and the whole of them.
 *
 * A structural interface rather than `Pick<SessionState, …>`, following `DesktopPetStateSource`: the
 * fields are narrowed to what a plugin may read (`machines` is a `ReadonlyMap` of a few fields, not
 * of `MachineRow`), so the surface is the type rather than a convention, and a test can pass a
 * hand-built literal with no store at all. `pluginDataSourceOf` relies on `SessionState` satisfying
 * this structurally.
 *
 * These maps are the *projection of the active context*, not the whole store — `store.ts` publishes
 * `projectActive(contexts, active)`. That is the right scope for a plugin bound to a machine there,
 * and it is also why a read naming a different `contextId` is refused rather than answered: a second
 * context's rows are not in these maps, so the read would come back "not found" and be read as an
 * empty machine instead of as a refusal.
 */
export interface PluginDataSource {
  /**
   * The context these slices were projected from, so a read can tell "the same connection" from
   * "another one".
   *
   * Carried on the source rather than passed per call, because the answer is a property of the
   * snapshot and not of the question: a caller holding these maps is holding exactly one context's
   * rows, and a per-call argument is one a caller can forget — which is what the first version of
   * this file did, and it refused every context-bound read as a result.
   */
  activeContextId?: string;
  sessions: ReadonlyMap<string, SessionSummary>;
  projects: ReadonlyMap<string, { projectId: string; machineId: string; name: string; path: string }>;
  /** Keyed by `projectId`; the value is the project's worktree *list*. */
  worktrees: ReadonlyMap<string, readonly WorktreeInfo[]>;
  /** Keyed by `worktreeId`. */
  worktreeStatuses: ReadonlyMap<string, WorktreeStatus>;
  /** Keyed by `worktreeId`. */
  worktreeFiles: ReadonlyMap<string, readonly FileStatusEntry[]>;
  machines: ReadonlyMap<string, PluginMachineRow>;
  presence: ReadonlyMap<string, readonly PresenceViewer[]>;
  turns: ReadonlyMap<string, { holder: Viewer | null; expiresAt: string | null }>;
  transcripts: ReadonlyMap<string, readonly SessionEventMsg[]>;
  /**
   * Paged-in history, and which sessions the background reader is still reading. Optional so a
   * hand-built source in a test that never asks for a plan need not carry them; absent reads as
   * "nothing paged in, nothing being read".
   */
  history?: ReadonlyMap<string, Pick<SessionHistorySlice, "events" | "hasMore" | "capped" | "evicted">>;
  historyReading?: ReadonlySet<string>;
}

/** What a plugin may know about a machine: reachability, and what it can run. */
export interface PluginMachineRow {
  name?: string;
  online?: boolean;
  /** The vendors this machine advertises. Absent means *unknown*, never *none*. */
  capabilities?: readonly string[];
  /** How this machine can run each vendor. */
  adapters?: readonly { vendor: string; mode: string }[];
  models?: readonly { vendor: string; id: string; label: string }[];
  pathStyle?: string;
}

/** Narrow the real store to {@link PluginDataSource}. Passes the maps through by reference. */
export function pluginDataSourceOf(
  state: Pick<SessionState, "sessions" | "projects" | "worktrees" | "worktreeStatuses" | "worktreeFiles" | "machines" | "presence" | "turns" | "transcripts" | "active">
    & Partial<Pick<SessionState, "history" | "historyReading">>,
): PluginDataSource {
  return { ...state, activeContextId: state.active.contextId };
}

/**
 * Which of the four levels this read stands at, or `undefined` for a chain the model calls broken.
 *
 * `undefined` is a refusal everywhere it is read, exactly as `pluginLevelOf` documents. The check
 * this adds is `contextId`: a read aimed at another connection's rows is refused rather than
 * answered from these maps, because these maps only ever hold the active one.
 */
export function pluginDataScope(anchors: PluginDataAnchors, activeContextId?: string): PluginScopeLevel | undefined {
  if (anchors.contextId !== undefined && anchors.contextId !== activeContextId) return undefined;
  return pluginLevelOf(anchors);
}

/**
 * **The `params` rule, in one place.**
 *
 * A frame may put anything it likes in `params`, and the bridge's identity guard covers the
 * *envelope* only — it says nothing about a `machineId` a plugin writes into `params` itself, because
 * no existing check reads one. So a data method does not ignore a recognised anchor key in `params`;
 * it **refuses** a mismatch.
 *
 * That difference matters more than it looks. An ignored field is how the next method forgets to
 * check: an author copies a handler that forwards `params.machineId` downstream "because it is
 * already right", and the day the two disagree nothing says so. A refusal is loud at exactly the
 * moment they disagree, and it is what makes the routing rule testable rather than merely intended.
 *
 * The rule is one comparison, with no special cases: **a recognized anchor key that is present at all
 * must equal the identity's own value.** Only `undefined` counts as absent — `null` is refused like
 * any other wrong value, because a `null` that meant "absent" and a `null` that meant "unset this"
 * are indistinguishable here, and the safe reading of an ambiguous anchor is a refusal.
 *
 * An **array** is inspected like any other object, which is not pedantry: an array is an object and
 * can carry named properties (`Object.assign([], {machineId: "m-2"})`), so an `Array.isArray` early
 * return would be a hole in the one rule this function exists to state. A plugin sending an array of
 * paths gets it checked for anchors and then refused by the method's own shape validation, which is
 * the right order — the anchor check is the one that must not be skippable.
 *
 * Returns a refusal reason, or `undefined` when `params` carries no anchor key at all — the normal
 * case, because a well-formed plugin sends a path, a cursor or a commit sha and nothing else. The
 * caller rebuilds its upstream command's anchors from the identity, never from `params`.
 */
export function checkPluginDataParams(params: unknown, anchors: PluginDataAnchors): string | undefined {
  if (params === null || typeof params !== "object") return undefined;
  const record = params as Record<string, unknown>;
  for (const key of ["machineId", "sessionId", "workspacePath", "contextId"] as const) {
    const claimed = record[key];
    if (claimed === undefined) continue;
    if (claimed !== anchors[key]) return `params.${key} does not match this plugin's own binding`;
  }
  return undefined;
}

/** The path style of a machine, for case-folding; `undefined` when the row is not here yet. */
function pathStyleOf(source: PluginDataSource, machineId: string | undefined): string | undefined {
  return machineId === undefined ? undefined : source.machines.get(machineId)?.pathStyle;
}

/**
 * Whether two paths name the same directory.
 *
 * Normalised, and case-folded on a Windows machine — `pluginAgentSessions`' rule, for its reason:
 * two spellings of one directory must not read as two directories.
 */
function samePath(a: string | undefined, b: string | undefined, pathStyle: string | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  const fold = (value: string) => {
    const normalized = normalize(value);
    return pathStyle === "windows" ? normalized.toLowerCase() : normalized;
  };
  return fold(a) === fold(b);
}

/** Whether `session` falls inside `anchors`, at the level the caller stands at. */
function sessionInScope(session: SessionSummary, anchors: PluginDataAnchors, level: PluginScopeLevel, pathStyle: string | undefined): boolean {
  if (session.machineId !== anchors.machineId) return false;
  if (level === "session") return session.sessionId === anchors.sessionId;
  if (level === "project") return samePath(session.cwd, anchors.workspacePath, pathStyle);
  return true;
}

/** A scope's cache key: the five fields that decide which sessions a read sees. */
function scopeKey(anchors: PluginDataAnchors, level: PluginScopeLevel): string {
  return `${level}\u0000${anchors.machineId ?? ""}\u0000${anchors.workspacePath ?? ""}\u0000${anchors.sessionId ?? ""}`;
}

// ---------------------------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------------------------

/** One session as a plugin sees it. A named projection, never a `SessionSummary`. */
export interface PluginSessionSummary {
  sessionId: string;
  /** The resolved display name: every tier already applied by the daemon. Render this, not the parts. */
  name: string;
  /** What the conversation is about, derived. Absent when nothing was derivable. */
  title?: string;
  machineId: string;
  vendor: string;
  cwd: string;
  repoRoot?: string;
  projectId?: string;
  worktreeId?: string;
  status: string;
  state: string;
  model?: string;
  permissionMode?: string;
  startedAt: string;
  modifiedAt?: string;
  /** `-1` means the session has emitted nothing yet. */
  lastSeq: number;
  /** Present when this session is a subagent. */
  parentSessionId?: string;
  automated?: boolean;
}

function projectSession(session: SessionSummary): PluginSessionSummary {
  return {
    sessionId: session.sessionId,
    name: session.name,
    ...(session.title === undefined ? {} : { title: session.title }),
    machineId: session.machineId,
    vendor: session.vendor,
    cwd: session.cwd,
    ...(session.repoRoot === undefined ? {} : { repoRoot: session.repoRoot }),
    ...(session.projectId === undefined ? {} : { projectId: session.projectId }),
    ...(session.worktreeId === undefined ? {} : { worktreeId: session.worktreeId }),
    status: session.status,
    state: session.state,
    ...(session.model === undefined ? {} : { model: session.model }),
    ...(session.permissionMode === undefined ? {} : { permissionMode: session.permissionMode }),
    startedAt: session.startedAt,
    ...(session.modifiedAt === undefined ? {} : { modifiedAt: session.modifiedAt }),
    lastSeq: session.lastSeq,
    ...(session.parentSessionId === undefined ? {} : { parentSessionId: session.parentSessionId }),
    ...(session.automated === undefined ? {} : { automated: session.automated }),
  };
}

/** One session, or `undefined` when it is outside the caller's scope or not here at all. */
export function pluginSession(source: PluginDataSource, anchors: PluginDataAnchors, sessionId: string): PluginSessionSummary | undefined {
  const level = pluginDataScope(anchors, source.activeContextId);
  if (level === undefined) return undefined;
  const session = source.sessions.get(sessionId);
  if (session === undefined || !sessionInScope(session, anchors, level, pathStyleOf(source, anchors.machineId))) return undefined;
  return projectSession(session);
}

const listCache = new WeakMap<PluginDataSource["sessions"], Map<string, PluginSessionSummary[]>>();

/**
 * Every **top-level** session inside the caller's scope.
 *
 * Subagents are excluded here on purpose: they are a filter over these same rows
 * (`store/subagents.ts`), and folding them in would make "the chats here" and "the agents here" one
 * question with one answer. {@link pluginSubagents} is the other half.
 *
 * Memoised on `(sessions map, scope key)`, so the array identity is stable across renders even though
 * the filter runs fresh — the contract `selectEnabledAppPlugins` gives.
 *
 * **The path style is part of the key, and it has to be.** Filtering a project-scoped read compares
 * directories, and on a Windows machine that comparison case-folds; a machine row that has not
 * arrived yet reads as `undefined` and does not. So the same query over the same roster can answer
 * differently once the row lands — and a cache keyed on the roster alone would keep serving the
 * pre-row answer with no roster change to invalidate it. Cheap to include, and the alternative is an
 * empty list that never repairs itself.
 */
export function pluginSessions(source: PluginDataSource, anchors: PluginDataAnchors): readonly PluginSessionSummary[] {
  const level = pluginDataScope(anchors, source.activeContextId);
  if (level === undefined) return EMPTY_SESSIONS;
  let byKey = listCache.get(source.sessions);
  if (byKey === undefined) {
    byKey = new Map();
    listCache.set(source.sessions, byKey);
  }
  const pathStyle = pathStyleOf(source, anchors.machineId);
  const key = `${scopeKey(anchors, level)}\u0000${pathStyle ?? ""}`;
  const hit = byKey.get(key);
  if (hit !== undefined) return hit;
  const value: PluginSessionSummary[] = [];
  for (const session of source.sessions.values()) {
    if (session.parentSessionId !== undefined) continue;
    if (sessionInScope(session, anchors, level, pathStyle)) value.push(projectSession(session));
  }
  byKey.set(key, value);
  return value;
}

// ---------------------------------------------------------------------------------------------
// Subagents
// ---------------------------------------------------------------------------------------------

/** One subagent: its own session row, with the live fold joined in. */
export interface PluginSubagent {
  sessionId: string;
  name: string;
  state: string;
  status: string;
  agentType?: string;
  description?: string;
  /** What it is doing now: its own model-written summary, else the tool it last called. */
  activity?: string;
  toolCalls?: number;
  totalTokens?: number;
  durationMs?: number;
  depth?: number;
  error?: string;
  /**
   * Whether the vendor says this agent can be stopped right now — `SubagentData.canStop`.
   *
   * Carried because it is what a display decides *controls* from, and it cannot be derived from
   * anything else here: `status` says an agent is running, and a running agent is still not always
   * stoppable (a Codex child accepts a stop only while it is on a turn). The host's own subagent
   * header reads the same field for the same decision
   * (`components/SubagentHeader.tsx`'s `subagentControls`), so a pane that skipped it would draw a
   * Stop button the vendor would refuse.
   *
   * **Absent means "not told", never "no".** The fold only has this when a `subagent` event carried
   * it, and the honest reading of a missing field is that no snapshot said so — a pane renders no
   * control, exactly as the host does for `undefined`.
   */
  canStop?: boolean;
  /** Whether the vendor says this agent can be moved to the background now — `SubagentData.canBackground`. */
  canBackground?: boolean;
  /** Whether the vendor says this agent accepts direct user input now — `SubagentData.canInput`. */
  canInput?: boolean;
}

const subagentCache = new WeakMap<readonly SessionEventMsg[], Map<string, { sessions: PluginDataSource["sessions"]; value: PluginSubagent[] }>>();

/**
 * The subagents of one parent, with the live fold joined in.
 *
 * The join is why this is not merely `subagentsOf`: a child's *row* says it exists, and
 * `store/subagents.ts`'s fold over the parent's transcript says what it is doing. A pane wanting
 * "three agents running, one editing files" needs both, and doing the join here keeps a plugin from
 * re-deriving it — or, worse, from reaching for the transcript itself.
 *
 * `parentSessionId` must be inside the caller's scope, and the children are taken through the
 * parent's own relation rather than filtered independently, so a subagent can never be read through
 * a parent the caller cannot see.
 *
 * **Cached on both inputs, because both are inputs.** The child rows come from `sessions` and the
 * activity comes from that parent's transcript; a cache keyed on the sessions map alone serves a
 * stale fold the moment a new transcript event lands, which for a running agent is every few
 * seconds and is exactly what a reader is watching for.
 */
export function pluginSubagents(source: PluginDataSource, anchors: PluginDataAnchors, parentSessionId: string): readonly PluginSubagent[] {
  if (pluginSession(source, anchors, parentSessionId) === undefined) return EMPTY_SUBAGENTS;
  const events = source.transcripts.get(parentSessionId) ?? EMPTY_EVENTS;
  let byParent = subagentCache.get(events);
  if (byParent === undefined) {
    byParent = new Map();
    subagentCache.set(events, byParent);
  }
  const hit = byParent.get(parentSessionId);
  // The events array is the WeakMap key, so an entry can only be reached for the transcript it was
  // built from; the sessions map is compared because a roster update alone changes the child rows.
  if (hit !== undefined && hit.sessions === source.sessions) return hit.value;
  const live = liveSubagents(events);
  const value: PluginSubagent[] = subagentsOf(source.sessions.values(), parentSessionId).map((child) => {
    // The join key is `parentToolCallId`: the child's session row names the parent's spawning call,
    // and `LiveSubagents.byCall` is indexed by exactly that (`components/transcript/board.ts` does
    // the same join for the card, and it is the only field the two sides share — the live fold's
    // `subagentId` is the vendor's own id for the agent, not the session's).
    const folded = child.parentToolCallId === undefined ? undefined : live.byCall.get(child.parentToolCallId);
    return childProjection(child, folded);
  });
  byParent.set(parentSessionId, { sessions: source.sessions, value });
  return value;
}

function childProjection(child: SessionSummary, folded: SubagentData | undefined): PluginSubagent {
  const activity = folded === undefined ? undefined : liveActivity(folded);
  return {
    sessionId: child.sessionId,
    name: child.name,
    state: child.state,
    status: folded?.status ?? child.status,
    ...(folded?.agentType === undefined ? {} : { agentType: folded.agentType }),
    ...(folded?.description === undefined ? {} : { description: folded.description }),
    ...(activity === undefined ? {} : { activity }),
    ...(folded?.toolUses === undefined ? {} : { toolCalls: folded.toolUses }),
    ...(folded?.totalTokens === undefined ? {} : { totalTokens: folded.totalTokens }),
    ...(folded?.durationMs === undefined ? {} : { durationMs: folded.durationMs }),
    ...(folded?.depth === undefined ? {} : { depth: folded.depth }),
    ...(folded?.error === undefined ? {} : { error: folded.error }),
    // The two control flags, forwarded from the fold unchanged — including their absence, which is
    // "no snapshot said so" rather than "no". See {@link PluginSubagent.canStop}.
    ...(folded?.canStop === undefined ? {} : { canStop: folded.canStop }),
    ...(folded?.canBackground === undefined ? {} : { canBackground: folded.canBackground }),
    ...(folded?.canInput === undefined ? {} : { canInput: folded.canInput }),
  };
}

// ---------------------------------------------------------------------------------------------
// Rounds
// ---------------------------------------------------------------------------------------------

/**
 * One round: a human turn and everything after it, up to the next human turn.
 *
 * "Round" is not a protocol type — `packages/protocol/src/branch.ts` is the seq *space*, a different
 * thing entirely — it is the transcript's own unit, and the definition here is the one a reader
 * means by "the round": the span between one `user_message` and the next. A pane asking "what did
 * this round do" gets the events and the count.
 */
export interface PluginRound {
  /** Stable identity: the opening turn's `seq`, which is stable for the life of the session. */
  key: string;
  /** The prompt's text, whitespace-collapsed and capped, for a tooltip or a list row. */
  prompt: string;
  /** Every event index of the round, in order. Indices address the session's held events. */
  eventIndexes: readonly number[];
  /** How many tool calls the round made. */
  toolCalls: number;
  startedAt: string;
  /** The round's last event's timestamp: when it stopped, whether or not it finished. */
  endedAt?: string;
  /** Whether a later human turn closed this round, i.e. it is over. */
  closed: boolean;
}

const roundCache = new WeakMap<readonly SessionEventMsg[], readonly PluginRound[]>();

/**
 * The rounds of a session, oldest first, derived from the events it holds.
 *
 * **From the live ring only, and that is not a limitation to work around.** A session's transcript has
 * two sources — the store's ring and the paged-in file — and they are two *pages*, not one window
 * (`packages/protocol/src/history.ts`: a `seq` on the live path is a position in the replay ring
 * while the file's cursor is a byte offset, and the two "are **not** comparable as numbers and must
 * not be merged by sorting on `seq`"). Merging them here would produce a plausible list that is
 * silently wrong about ordering, which is the worst available answer; a caller wanting older rounds
 * asks for history by its own opaque cursor instead.
 *
 * Memoised on the events array, which the store replaces only when that transcript changes.
 */
export function pluginRounds(events: readonly SessionEventMsg[]): readonly PluginRound[] {
  const hit = roundCache.get(events);
  if (hit !== undefined) return hit;
  const rounds: PluginRound[] = [];
  let open: MutableRound | undefined;
  events.forEach((event, index) => {
    if (event.event.kind === "user_message") {
      if (open !== undefined) rounds.push(finishRound(open, true));
      open = { key: `${event.seq}`, prompt: collapse(textOf(event.event.data)), indexes: [], toolCalls: 0, startedAt: event.ts };
    } else if (open === undefined) {
      /*
        A mirrored transcript can open mid-conversation: the client attaches to a session already
        running, so its first events are the tail of a round whose prompt it never saw. Those events
        get a round of their own — with no prompt and no key to hang on, so the round is keyed by the
        event that opened it.

        The alternative, dropping them, is what a "split on prompts" reading does by accident, and it
        makes the rounds *not add up*: a pane summing `eventIndexes` over the list would account for
        fewer events than the session holds, and the missing ones are the earliest, which is exactly
        where a reader looks for "how did this get started".
      */
      open = { key: `${event.seq}`, prompt: "", indexes: [], toolCalls: 0, startedAt: event.ts };
    }
    open.indexes.push(index);
    if (event.event.kind === "tool_call") open.toolCalls += 1;
    open.endedAt = event.ts;
  });
  if (open !== undefined) rounds.push(finishRound(open, false));
  roundCache.set(events, rounds);
  return rounds;
}

interface MutableRound {
  key: string;
  prompt: string;
  indexes: number[];
  toolCalls: number;
  startedAt: string;
  endedAt?: string;
}

function finishRound(round: MutableRound, closed: boolean): PluginRound {
  return {
    key: round.key,
    prompt: round.prompt,
    eventIndexes: round.indexes,
    toolCalls: round.toolCalls,
    startedAt: round.startedAt,
    ...(round.endedAt === undefined ? {} : { endedAt: round.endedAt }),
    closed,
  };
}

/** The prompt out of a `user_message`'s data, which is `z.unknown()` on the wire. */
function textOf(data: unknown): string {
  if (data === null || typeof data !== "object") return "";
  const text = (data as { text?: unknown }).text;
  return typeof text === "string" ? text : "";
}

/** One line, bounded — the cap the transcript's own rail uses for the same string. */
function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 200);
}

/** The rounds of a session the caller may read, or an empty list. */
export function pluginSessionRounds(source: PluginDataSource, anchors: PluginDataAnchors, sessionId: string): readonly PluginRound[] {
  if (pluginSession(source, anchors, sessionId) === undefined) return EMPTY_ROUNDS;
  return pluginRounds(source.transcripts.get(sessionId) ?? EMPTY_EVENTS);
}

// ---------------------------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------------------------

/** One entry of a session's plan, as the protocol's `PlanData` writes it. */
export interface PluginPlanEntry {
  content: string;
  status: string;
  priority?: string;
}

/**
 * How much of the session's history the client holds, which is what an absent plan means.
 *
 * - `complete` — read to the start of the conversation: no plan here means the session has none.
 * - `reading` — the background reader is still paging it in; ask again shortly.
 * - `partial` — the memory budget stopped the reading before the start (or dropped it for a
 *   session viewed more recently), so an older plan may exist that this client will not hold.
 * - `unread` — nothing is reading it: the session is not open in a panel, or its machine could not
 *   page history. A caller that needs certainty reads `plugin.data.sessions.events` itself.
 */
export type PluginHistoryCoverage = "complete" | "reading" | "partial" | "unread";

/** A session's newest plan from what the client holds, and how much it holds. */
export interface PluginSessionPlan {
  sessionId: string;
  /** The newest plan, oldest entry first. Absent when no plan is held. */
  entries?: PluginPlanEntry[];
  history: PluginHistoryCoverage;
}

/**
 * The newest `plan` event's entries in `events`, or `undefined` when it holds none.
 *
 * A `plan` is a replacement, so the newest one is the whole plan. An event whose `entries` is not an
 * array is **skipped**, never read as `[]`: an empty plan means "the plan was cleared", and a
 * malformed payload must not clear a plan the agent never cleared (the card's `agentBoard` makes the
 * same decision).
 */
function newestPlan(events: readonly SessionEventMsg[]): PluginPlanEntry[] | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.event.kind !== "plan") continue;
    const entries = (event.event.data as { entries?: unknown } | undefined)?.entries;
    if (!Array.isArray(entries)) continue;
    const out: PluginPlanEntry[] = [];
    for (const raw of entries) {
      const entry = raw as { content?: unknown; status?: unknown; priority?: unknown } | null | undefined;
      if (entry === null || entry === undefined || typeof entry !== "object" || typeof entry.content !== "string") continue;
      out.push({
        content: entry.content,
        status: typeof entry.status === "string" ? entry.status : "pending",
        ...(typeof entry.priority === "string" ? { priority: entry.priority } : {}),
      });
    }
    return out;
  }
  return undefined;
}

/**
 * The session's plan as the host's own Summary card sees it, or `undefined` when the caller may not
 * read the session.
 *
 * **The live stream first, then paged-in history.** The two are a suffix and the stretch before it
 * (`joinHistory`), so a plan in the live stream is newer than any in history, and a plan found in
 * either is the newest the session has — whatever {@link PluginSessionPlan.history} says. Only an
 * *absent* plan needs the coverage to be read.
 */
export function pluginSessionPlan(source: PluginDataSource, anchors: PluginDataAnchors, sessionId: string): PluginSessionPlan | undefined {
  if (pluginSession(source, anchors, sessionId) === undefined) return undefined;
  const slice = source.history?.get(sessionId);
  const entries = newestPlan(source.transcripts.get(sessionId) ?? EMPTY_EVENTS) ?? newestPlan(slice?.events ?? EMPTY_EVENTS);
  const history: PluginHistoryCoverage = slice !== undefined && !slice.hasMore
    ? "complete"
    : source.historyReading?.has(sessionId) === true
      ? "reading"
      : slice?.capped === true || slice?.evicted === true
        ? "partial"
        : "unread";
  return { sessionId, ...(entries === undefined ? {} : { entries }), history };
}

// ---------------------------------------------------------------------------------------------
// Loop
// ---------------------------------------------------------------------------------------------

/**
 * A session's loop, in the protocol's own `LoopData` shape.
 *
 * Rebuilt from {@link automationOf}'s coerced row rather than handed out as the raw event, so a
 * plugin gets exactly what the host's Summary card draws: a malformed `loop` event is skipped and
 * the last good one stands, and `prompt` is collapsed to one bounded line.
 */
export interface PluginLoop {
  status: string;
  /** `cadre` when CADRE's engine owns the loop; `vendor` (or anything else) is read-only. */
  source: string;
  schedule: { mode: string; everySeconds?: number; delaySeconds?: number };
  prompt: string;
  fires: number;
  maxFires?: number;
  nextFireAt?: string;
  lastFireAt?: string;
  setBy?: string;
}

/** A session's newest loop from what the client holds. */
export interface PluginSessionLoop {
  sessionId: string;
  /** The newest loop. Absent when the client holds none for this session. */
  loop?: PluginLoop;
  /**
   * Whether the client holds any of this session's live event stream, which is where the engine
   * emits a loop (it is never written to the vendor's transcript file). `false` means an absent
   * `loop` says nothing either way: this client has not attached to the session. `true` means the
   * answer is what the Summary card shows, and no more than that: what is held may be from an earlier
   * attach or the offline cache, and the daemon's replay ring is bounded, so a loop whose last event
   * aged out of it before this client attached (a paused loop republishes nothing) is not held
   * either. An absent `loop` with `held: true` is "none that this client holds", not proof of none.
   */
  held: boolean;
}

/**
 * The session's loop as the host's own Summary card folds it, or `undefined` when the caller may not
 * read the session.
 *
 * The fold runs over paged-in history joined to the live stream — the same `joinHistory(older,
 * live)` `SessionPanel` folds — so the answer is the card's. In practice the loop comes from the live
 * stream: `Automation::publish_loop` emits on the daemon's numbered stream only.
 */
export function pluginSessionLoop(source: PluginDataSource, anchors: PluginDataAnchors, sessionId: string): PluginSessionLoop | undefined {
  if (pluginSession(source, anchors, sessionId) === undefined) return undefined;
  const live = source.transcripts.get(sessionId);
  const row = automationOf(joinHistory(source.history?.get(sessionId)?.events ?? EMPTY_EVENTS, live ?? EMPTY_EVENTS)).loop;
  const loop: PluginLoop | undefined = row === undefined ? undefined : {
    status: row.status,
    source: row.source,
    schedule: {
      mode: row.mode,
      ...(row.everySeconds === undefined ? {} : { everySeconds: row.everySeconds }),
      ...(row.delaySeconds === undefined ? {} : { delaySeconds: row.delaySeconds }),
    },
    prompt: row.prompt,
    fires: row.fires,
    ...(row.maxFires === undefined ? {} : { maxFires: row.maxFires }),
    ...(row.nextFireAt === undefined ? {} : { nextFireAt: row.nextFireAt }),
    ...(row.lastFireAt === undefined ? {} : { lastFireAt: row.lastFireAt }),
    ...(row.setBy === undefined ? {} : { setBy: row.setBy }),
  };
  return { sessionId, ...(loop === undefined ? {} : { loop }), held: live !== undefined };
}

// ---------------------------------------------------------------------------------------------
// Presence
// ---------------------------------------------------------------------------------------------

/** Who is in this conversation, and who holds the turn. */
export interface PluginPresence {
  sessionId: string;
  viewers: readonly { userId: string; name: string; avatar?: string; role?: string; verified?: boolean }[];
  /** The viewer holding the turn, or `null` when nobody does. */
  turnHolder: { userId: string; name: string } | null;
  /** When a held turn lapses. Absent when no turn is held. */
  turnExpiresAt?: string;
}

export function pluginPresence(source: PluginDataSource, anchors: PluginDataAnchors, sessionId: string): PluginPresence | undefined {
  if (pluginSession(source, anchors, sessionId) === undefined) return undefined;
  const turn = source.turns.get(sessionId);
  const holder = turn?.holder ?? null;
  return {
    sessionId,
    viewers: (source.presence.get(sessionId) ?? []).map((viewer) => ({
      userId: viewer.userId,
      name: viewer.name,
      ...(viewer.avatar === undefined ? {} : { avatar: viewer.avatar }),
      ...(viewer.role === undefined ? {} : { role: viewer.role }),
      ...(viewer.verified === undefined ? {} : { verified: viewer.verified }),
    })),
    turnHolder: holder === null ? null : { userId: holder.userId, name: holder.name },
    ...(turn?.expiresAt == null ? {} : { turnExpiresAt: turn.expiresAt }),
  };
}

// ---------------------------------------------------------------------------------------------
// Version control
// ---------------------------------------------------------------------------------------------

/** One checkout of a project, with its state and its changed files. */
export interface PluginWorktree {
  worktreeId: string;
  projectId: string;
  /** The current ref — a branch name, in git's vocabulary. */
  ref: string;
  path: string;
  isPrimary: boolean;
  state: string;
  changedFiles: number;
  ahead?: number;
  behind?: number;
  /** When a session last worked here. Absent means none ever has. */
  lastActivityAt?: string;
  files: readonly { path: string; status: string }[];
}

/**
 * Every worktree of one project, with the store's git state on each.
 *
 * A machine-scoped read may look at any project on that machine; a project-scoped one only at the
 * project whose path it is bound to; a session-scoped one only at the project its session is in. The
 * narrowing is the scope chain doing its job rather than a second rule — but it has to be done here,
 * because the store's maps are keyed by project and worktree, not by scope.
 */
export function pluginProjectWorktrees(source: PluginDataSource, anchors: PluginDataAnchors, projectId: string): readonly PluginWorktree[] {
  const level = pluginDataScope(anchors, source.activeContextId);
  if (level === undefined) return EMPTY_WORKTREES;
  const project = source.projects.get(projectId);
  if (project === undefined || project.machineId !== anchors.machineId) return EMPTY_WORKTREES;
  if (level === "project" && !samePath(project.path, anchors.workspacePath, pathStyleOf(source, anchors.machineId))) return EMPTY_WORKTREES;
  if (level === "session" && source.sessions.get(anchors.sessionId ?? "")?.projectId !== projectId) return EMPTY_WORKTREES;
  return projectWorktrees(source, projectId);
}

function projectWorktrees(source: PluginDataSource, projectId: string): readonly PluginWorktree[] {
  return (source.worktrees.get(projectId) ?? EMPTY_WORKTREE_LIST).map((worktree) => {
    // The store keeps a live status per worktree and a copy on the listing; the live one wins, and
    // the listing's is the fallback for a worktree whose status event has not arrived.
    const status = source.worktreeStatuses.get(worktree.worktreeId) ?? worktree.status;
    return {
      worktreeId: worktree.worktreeId,
      projectId: worktree.projectId,
      ref: worktree.ref,
      path: worktree.path,
      isPrimary: worktree.isPrimary,
      state: status.state,
      changedFiles: status.changedFiles,
      ...(status.ahead === undefined ? {} : { ahead: status.ahead }),
      ...(status.behind === undefined ? {} : { behind: status.behind }),
      ...(worktree.lastActivityAt === undefined ? {} : { lastActivityAt: worktree.lastActivityAt }),
      files: (source.worktreeFiles.get(worktree.worktreeId) ?? EMPTY_FILE_LIST).map((file) => ({ path: file.path, status: file.status })),
    };
  });
}

/**
 * The git state of the checkout a session is in — and of no other checkout.
 *
 * **`undefined` is a real answer here, and the important one.** A session names its worktree, and if
 * the store's listing does not hold that worktree the honest reply is "not resolved", not the primary
 * checkout: substituting another one reports *its* branch, *its* status and *its* changed files as
 * this session's, which is a confident wrong answer about which files an agent touched. The two are
 * indistinguishable to a reader, and the wrong one is the one that looks like data.
 *
 * The fallback below is only for a session that names *no* worktree at all — a checkout with no
 * linked tree, where the project's own primary is what the session is running in.
 */
export function pluginSessionVcs(source: PluginDataSource, anchors: PluginDataAnchors, sessionId: string): PluginWorktree | undefined {
  const session = pluginSession(source, anchors, sessionId);
  if (session === undefined || session.projectId === undefined) return undefined;
  const worktrees = pluginProjectWorktrees(source, anchors, session.projectId);
  if (session.worktreeId !== undefined) return worktrees.find((worktree) => worktree.worktreeId === session.worktreeId);
  return worktrees.find((worktree) => worktree.isPrimary);
}

// ---------------------------------------------------------------------------------------------
// Machines
// ---------------------------------------------------------------------------------------------

/** One machine as a plugin sees it. `capabilities` absent means *unknown*, never *none*. */
export interface PluginMachine {
  machineId: string;
  name?: string;
  online?: boolean;
  capabilities?: readonly string[];
  adapters?: readonly { vendor: string; mode: string }[];
  /** The models this machine can run, when it has reported them. */
  models?: readonly { vendor: string; id: string; label: string }[];
}

/**
 * One machine — the caller's own, always.
 *
 * There is no "list every machine" here, deliberately. A plugin instance is bound to one machine,
 * and a list would be the first step to a plugin reasoning about machines it is not on, which is the
 * shape of #1007: a local package's icon read through the workspace engine instead of this
 * computer's connection. The identity's `machineId` is the only one this answers for.
 */
export function pluginMachine(source: PluginDataSource, anchors: PluginDataAnchors): PluginMachine | undefined {
  if (anchors.machineId === undefined || pluginDataScope(anchors, source.activeContextId) === undefined) return undefined;
  const row = source.machines.get(anchors.machineId);
  if (row === undefined) return undefined;
  return {
    machineId: anchors.machineId,
    ...(row.name === undefined ? {} : { name: row.name }),
    ...(row.online === undefined ? {} : { online: row.online }),
    // Copied, not handed on. The store owns these arrays and mutates them in place as a roster
    // updates, so returning the stored array would let a caller's own edit reach back into store
    // state — and a plugin's data is structured-cloned across the port either way, so a copy costs
    // nothing it was not already paying.
    ...(row.capabilities === undefined ? {} : { capabilities: [...row.capabilities] }),
    ...(row.adapters === undefined ? {} : { adapters: row.adapters.map((adapter) => ({ vendor: adapter.vendor, mode: adapter.mode })) }),
    ...(row.models === undefined ? {} : { models: row.models.map((model) => ({ vendor: model.vendor, id: model.id, label: model.label })) }),
  };
}
