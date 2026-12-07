/**
 * A session's subagents as one list, for any surface that draws them: the per-turn "Subagents (N)"
 * section, the Open action on a delegation's tool row, a subagent tab's header, and the Summary card.
 *
 * Read off what the client already holds: the parent's transcript (every spawn call and how it
 * ended, `sessionSubagents`) joined to the roster's child sessions (`subagentsOf`), plus - for a
 * child whose own transcript is loaded - what it is doing now. Mirrored sidechain transcripts are the
 * source today; live subagent events from the adapter will be a further input to the same shape.
 *
 * # Works without a store
 *
 * An archive decrypted in the page renders transcripts with no session store above them, so this
 * reads through `useOptionalSessionState` and answers `[]` there. The selectors return *references*
 * the store keeps stable (a transcript array is replaced only when it changes, `sessions` only when
 * the roster does), which is what lets `Object.is` hold between unrelated renders.
 */

import { useCallback, useMemo } from "react";
import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { useOptionalSessionState } from "../react/context.js";
import { liveActivity, liveSubagents, subagentsOf, type LiveSubagents } from "../store/subagents.js";
import { openSubagent } from "../components/openSubagent.js";
import { toolHeadline } from "../components/transcript/tool-line.js";
import {
  sessionSubagents,
  subagentName,
  withSubagentSessions,
  type SubagentRun,
} from "../components/transcript/subagents.js";

/** One subagent, as every surface draws it. Untrusted model output in every string - render as text. */
export interface SessionSubagent extends SubagentRun {
  /** What a row leads with: Codex's nickname, else the agent type, else the tool name. */
  name: string;
  /** The child's vendor, once the roster holds it. */
  vendor?: string;
  /**
   * What the child is doing now - its latest tool call (`Read src/app.ts`) or, failing that, the
   * first line of its latest reply. Only known while the child's own transcript is loaded.
   */
  activity?: string;
  /**
   * Tokens the child has used, when the data says. No transcript the daemon mirrors carries a
   * per-subagent count yet, so this is absent today; the field is here so the live events can fill it
   * without a change to any reader.
   */
  tokens?: number;
  /**
   * `activity` came from the adapter's live report (`subagent` events), which is current. Otherwise
   * it was read off the child's transcript, which can lag.
   */
  reported?: boolean;
  /** The adapter's id for this agent (`subagent.subagentId`): what a Stop addresses. */
  subagentId?: string;
  /** The live report says it can be stopped, sent to the background, or messaged directly right now. */
  canStop?: boolean;
  canBackground?: boolean;
  canInput?: boolean;
}

const EMPTY_EVENTS: readonly SessionEventMsg[] = [];
const EMPTY_SESSIONS: ReadonlyMap<string, SessionSummary> = new Map();
const EMPTY_TRANSCRIPTS: ReadonlyMap<string, readonly SessionEventMsg[]> = new Map();

/** The latest thing a child's transcript shows it doing. */
export function subagentActivity(events: readonly SessionEventMsg[] | undefined): string | undefined {
  if (events === undefined) return undefined;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    const data = event.event.data as Record<string, unknown> | null | undefined;
    if (typeof data !== "object" || data === null) continue;
    if (event.event.kind === "tool_call" && typeof data.name === "string") {
      const headline = toolHeadline(data.name, data.input);
      return headline === undefined ? data.name : `${data.name} ${headline}`;
    }
    if (event.event.kind === "assistant_text" && typeof data.text === "string") {
      const line = data.text.split("\n").find((part) => part.trim() !== "")?.trim();
      if (line !== undefined) return line;
    }
  }
  return undefined;
}

/** The pure half of {@link useSessionSubagents}, for tests and for callers holding the data already. */
export function joinSessionSubagents(
  parentSessionId: string,
  events: readonly SessionEventMsg[],
  sessions: Iterable<SessionSummary>,
  transcripts: ReadonlyMap<string, readonly SessionEventMsg[]>,
): SessionSubagent[] {
  return joinRuns(parentSessionId, sessionSubagents(events), sessions, transcripts, liveSubagents(events));
}

const RUN_STATUSES: ReadonlySet<string> = new Set(["running", "completed", "failed", "cancelled"]);

/** A live status this build can draw; an unknown one (the enum is open) leaves the parsed status. */
function isRunStatus(status: string): status is SubagentRun["status"] {
  return RUN_STATUSES.has(status);
}

function joinRuns(
  parentSessionId: string,
  runs: readonly SubagentRun[],
  sessions: Iterable<SessionSummary>,
  transcripts: ReadonlyMap<string, readonly SessionEventMsg[]>,
  live: LiveSubagents,
): SessionSubagent[] {
  if (runs.length === 0) return [];
  const children = subagentsOf(sessions, parentSessionId);
  const vendorOf = new Map(children.map((child) => [child.sessionId, child.vendor]));
  return withSubagentSessions(runs, children).map((run) => {
    // The adapter's live report first (#1034): it is current where a child transcript lags, and it
    // is the only source of a token count. The child's own transcript fills in when there is none.
    const report = live.byCall.get(run.toolCallId);
    const reportedActivity = report === undefined ? undefined : liveActivity(report);
    const activity =
      reportedActivity ?? (run.sessionId === undefined ? undefined : subagentActivity(transcripts.get(run.sessionId)));
    const vendor = run.sessionId === undefined ? undefined : vendorOf.get(run.sessionId);
    const tokens = report?.totalTokens;
    const { endedAt, ...rest } = run;
    return {
      ...rest,
      // Still running by the live report: the spawn call's result was a background launch, not an end.
      ...(endedAt === undefined || report?.status === "running" ? {} : { endedAt }),
      ...(report !== undefined && isRunStatus(report.status) ? { status: report.status } : {}),
      ...(report !== undefined && run.agentId === undefined ? { agentId: report.subagentId } : {}),
      name: subagentName(run),
      ...(vendor === undefined ? {} : { vendor }),
      ...(activity === undefined ? {} : { activity }),
      ...(tokens === undefined ? {} : { tokens }),
      ...(report === undefined ? {} : { subagentId: report.subagentId }),
      ...(reportedActivity === undefined ? {} : { reported: true }),
      ...(report?.canStop === undefined ? {} : { canStop: report.canStop }),
      ...(report?.canBackground === undefined ? {} : { canBackground: report.canBackground }),
      ...(report?.canInput === undefined ? {} : { canInput: report.canInput }),
    };
  });
}

/*
  **Shared per parent, not per caller.** A long chat mounts one per-turn list per delegating round and
  one Open per delegation row, and each used to re-parse the whole parent transcript for itself. The
  parse depends on the transcript array alone - which the store replaces only when that transcript
  changes - so it is cached on the array; the join is cached per parent on its three inputs. Every
  surface reading the same parent then gets the same array back.
*/
const runsCache = new WeakMap<readonly SessionEventMsg[], SubagentRun[]>();

/** The events each cached run list was parsed from, so the join can fold the live reports too. */
const eventsOfRuns = new WeakMap<readonly SubagentRun[], readonly SessionEventMsg[]>();

function runsOf(events: readonly SessionEventMsg[]): SubagentRun[] {
  let runs = runsCache.get(events);
  if (runs === undefined) {
    runs = sessionSubagents(events);
    runsCache.set(events, runs);
    eventsOfRuns.set(runs, events);
  }
  return runs;
}

function liveOf(runs: readonly SubagentRun[]): LiveSubagents {
  return liveSubagents(eventsOfRuns.get(runs) ?? []);
}

// A strong per-parent cache pinned whole old transcript maps after panes closed. Weak keys let
// replaced maps (and the run lists whose reverse lookup holds their events) be collected together.
type RunJoins = WeakMap<readonly SubagentRun[], Map<string, SessionSubagent[]>>;
const joinCache = new WeakMap<
  ReadonlyMap<string, readonly SessionEventMsg[]>,
  WeakMap<ReadonlyMap<string, SessionSummary>, RunJoins>
>();

function sharedJoin(
  parentSessionId: string,
  runs: readonly SubagentRun[],
  sessions: ReadonlyMap<string, SessionSummary>,
  transcripts: ReadonlyMap<string, readonly SessionEventMsg[]>,
): SessionSubagent[] {
  let bySessions = joinCache.get(transcripts);
  if (bySessions === undefined) joinCache.set(transcripts, bySessions = new WeakMap());
  let byRuns = bySessions.get(sessions);
  if (byRuns === undefined) bySessions.set(sessions, byRuns = new WeakMap());
  let byParent = byRuns.get(runs);
  if (byParent === undefined) byRuns.set(runs, byParent = new Map());
  const hit = byParent.get(parentSessionId);
  if (hit !== undefined) return hit;
  const value = joinRuns(parentSessionId, runs, sessions.values(), transcripts, liveOf(runs));
  byParent.set(parentSessionId, value);
  return value;
}

/**
 * Every subagent `parentSessionId` started, oldest first. `[]` with no store or no transcript.
 *
 * `events` overrides the parent's transcript as the store holds it, for a caller that already has
 * the array (the Summary card is handed its session's events) - the same derivation either way.
 */
export function useSessionSubagents(parentSessionId: string, events?: readonly SessionEventMsg[]): SessionSubagent[] {
  const stored = useOptionalSessionState((s) => s.transcripts.get(parentSessionId) ?? EMPTY_EVENTS, EMPTY_EVENTS);
  const source = events ?? stored;
  const sessions = useOptionalSessionState<ReadonlyMap<string, SessionSummary>>((s) => s.sessions, EMPTY_SESSIONS);
  const transcripts = useOptionalSessionState<ReadonlyMap<string, readonly SessionEventMsg[]>>(
    (s) => s.transcripts,
    EMPTY_TRANSCRIPTS,
  );
  return useMemo(
    () => sharedJoin(parentSessionId, runsOf(source), sessions, transcripts),
    [parentSessionId, source, sessions, transcripts],
  );
}

/**
 * The spawn calls and turn stamps of a parent's delegations, from its transcript alone - the cheap
 * gate a per-turn section checks before it subscribes to the roster and every child's transcript.
 * Re-renders only when the parent's own transcript changes.
 */
export function useSubagentTurnIndex(parentSessionId: string): { calls: ReadonlySet<string>; turns: ReadonlySet<string> } {
  const events = useOptionalSessionState((s) => s.transcripts.get(parentSessionId) ?? EMPTY_EVENTS, EMPTY_EVENTS);
  return useMemo(() => {
    const runs = runsOf(events);
    return {
      calls: new Set(runs.map((run) => run.toolCallId)),
      turns: new Set(runs.flatMap((run) => (run.turnStartedAt === undefined ? [] : [run.turnStartedAt]))),
    };
  }, [events]);
}

/**
 * Open a subagent's transcript in a tab beside the chat.
 *
 * The workbench half of the open, with its failures reported (see `openSubagent.ts`). Surfaces that
 * start from a parent should prefer {@link useOpenSubagentInPanel}, which also checks the id is one of
 * that parent's children.
 */
export function openSubagentInPanel(sessionId: string): Promise<void> {
  return openSubagent(sessionId);
}

/**
 * `openSubagentInPanel`, bound to one parent: it opens only a session the roster holds **as a child
 * of that parent**, and answers `false` for anything else.
 *
 * Reads are machine-scoped on the daemon (`cadred/src/history.rs`), so whoever can read the parent
 * can read its children and nobody else can reach either. This guard is the client's half of the same
 * rule: an id that came out of model output (a result naming an `agentId`) opens nothing unless
 * discovery adopted that very file under this parent.
 */
export function useOpenSubagentInPanel(parentSessionId: string): (sessionId: string) => boolean {
  const sessions = useOptionalSessionState<ReadonlyMap<string, SessionSummary>>((s) => s.sessions, EMPTY_SESSIONS);
  return useCallback(
    (sessionId: string) => {
      if (sessions.get(sessionId)?.parentSessionId !== parentSessionId) return false;
      void openSubagentInPanel(sessionId);
      return true;
    },
    [sessions, parentSessionId],
  );
}
