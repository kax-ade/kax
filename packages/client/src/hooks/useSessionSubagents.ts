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
import { subagentsOf } from "../store/subagents.js";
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
  return joinRuns(parentSessionId, sessionSubagents(events), sessions, transcripts);
}

function joinRuns(
  parentSessionId: string,
  runs: readonly SubagentRun[],
  sessions: Iterable<SessionSummary>,
  transcripts: ReadonlyMap<string, readonly SessionEventMsg[]>,
): SessionSubagent[] {
  if (runs.length === 0) return [];
  const children = subagentsOf(sessions, parentSessionId);
  const vendorOf = new Map(children.map((child) => [child.sessionId, child.vendor]));
  return withSubagentSessions(runs, children).map((run) => {
    const activity = run.sessionId === undefined ? undefined : subagentActivity(transcripts.get(run.sessionId));
    const vendor = run.sessionId === undefined ? undefined : vendorOf.get(run.sessionId);
    return {
      ...run,
      name: subagentName(run),
      ...(vendor === undefined ? {} : { vendor }),
      ...(activity === undefined ? {} : { activity }),
    };
  });
}

/** Every subagent `parentSessionId` started, oldest first. `[]` with no store or no transcript. */
export function useSessionSubagents(parentSessionId: string): SessionSubagent[] {
  const events = useOptionalSessionState((s) => s.transcripts.get(parentSessionId) ?? EMPTY_EVENTS, EMPTY_EVENTS);
  const sessions = useOptionalSessionState<ReadonlyMap<string, SessionSummary>>((s) => s.sessions, EMPTY_SESSIONS);
  const transcripts = useOptionalSessionState<ReadonlyMap<string, readonly SessionEventMsg[]>>(
    (s) => s.transcripts,
    EMPTY_TRANSCRIPTS,
  );
  // Two memos: the parse walks the parent's whole transcript and depends on nothing else, so it runs
  // only when that transcript changes; the join is small and re-runs when the roster or a child's
  // transcript does.
  const runs = useMemo(() => sessionSubagents(events), [events]);
  return useMemo(
    () => joinRuns(parentSessionId, runs, sessions.values(), transcripts),
    [parentSessionId, runs, sessions, transcripts],
  );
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
