import type { SessionSummary } from "@cadre/protocol";

/**
 * Sessions a script or an agent started — `claude -p`, an Agent SDK job, `codex exec` — and which
 * the list hides unless asked (#977).
 *
 * **The daemon decides**, from the transcript's own metadata, and withdraws the flag from anything it
 * tracks (a CADRE spawn, a take-over). The `tracked` check here is the same rule restated on the
 * client, for a daemon's row that raced a take-over: a conversation somebody is running through
 * CADRE is never hidden, whatever the file says. Absent is **not** automated, so a session nobody
 * could classify is always shown.
 */
export function isAutomatedSession(session: Pick<SessionSummary, "automated" | "tracked">): boolean {
  return session.automated === true && session.tracked !== true;
}

/**
 * Whether a session is drawn as a row of its own: a conversation, or a subagent whose parent the
 * roster does not hold (`topLevelSessions` promotes those). What the "N hidden" count counts, so a
 * hidden orphan is not a row that vanished without being counted. (Raised by an independent review.)
 */
export function isListedRow<S extends Pick<SessionSummary, "parentSessionId">>(
  session: S,
  byId: ReadonlyMap<string, unknown>,
): boolean {
  return session.parentSessionId === undefined || !byId.has(session.parentSessionId);
}

/** What the list is asked to do with automated sessions. See {@link partitionAutomated}. */
export interface AutomatedFilter {
  /** Settings › "Show sessions started by scripts and agents". */
  show: boolean;
  /**
   * Automated sessions that stay listed anyway: the one on screen, and any somebody opened this run
   * (`SessionState.revealedSessions`). A session a reader chose must not vanish under them.
   */
  keep?: ReadonlySet<string>;
}

export interface PartitionedSessions<S> {
  visible: S[];
  /** How many **top-level** sessions were hidden: the rows the "N hidden" line stands for. */
  hidden: number;
}

/**
 * Split a roster into what the list shows and how many automated rows it left out.
 *
 * A subagent of a hidden session is hidden with it, and not counted: it is drawn under its parent,
 * and a child whose parent is missing would otherwise be promoted to a row of its own — the one
 * place an agent's run could leak back into the list. Transitive, so a grandchild follows too.
 *
 * `filter` absent means show everything, which is what every caller that predates the setting (and
 * every unit test of the list model) already assumes.
 */
export function partitionAutomated<S extends Pick<SessionSummary, "sessionId" | "automated" | "tracked" | "parentSessionId">>(
  sessions: readonly S[],
  filter: AutomatedFilter | undefined,
): PartitionedSessions<S> {
  if (filter === undefined || filter.show) return { visible: [...sessions], hidden: 0 };
  const keep = filter.keep;
  const byId = new Map(sessions.map((s) => [s.sessionId, s]));
  const hiddenIds = new Set<string>();
  let hidden = 0;
  for (const session of sessions) {
    if (!isAutomatedSession(session) || keep?.has(session.sessionId) === true) continue;
    hiddenIds.add(session.sessionId);
    if (isListedRow(session, byId)) hidden += 1;
  }
  if (hiddenIds.size === 0) return { visible: [...sessions], hidden: 0 };
  // Children follow their parents out, to a fixed point: the roster is not ordered parent-first.
  const hiddenByAncestry = (session: S): boolean => {
    const seen = new Set<string>();
    let parent = session.parentSessionId;
    while (parent !== undefined && !seen.has(parent)) {
      if (hiddenIds.has(parent)) return true;
      seen.add(parent);
      parent = byId.get(parent)?.parentSessionId;
    }
    return false;
  };
  const visible = sessions.filter((s) => !hiddenIds.has(s.sessionId) && (keep?.has(s.sessionId) === true || !hiddenByAncestry(s)));
  return { visible, hidden };
}

/** The slice of the store {@link automatedFilterOf} reads. */
export interface AutomatedFilterState {
  showAutomatedSessions: boolean;
  revealedSessions: ReadonlySet<string>;
  activeSessionId?: string;
}

/**
 * The store's answer, as a filter: the setting, plus every session the reader chose — the one on
 * screen and any opened earlier this run. One function so the sidebar, the workbench scope and the
 * import count cannot draw three different lists.
 */
export function automatedFilterOf(state: AutomatedFilterState): AutomatedFilter {
  if (state.showAutomatedSessions) return { show: true };
  const keep = new Set(state.revealedSessions);
  if (state.activeSessionId !== undefined) keep.add(state.activeSessionId);
  return { show: false, keep };
}

/**
 * The ids {@link partitionAutomated} leaves out, for a surface that lists something *about* sessions
 * rather than the sessions themselves — search hits. A hit for a session the store does not know is
 * kept: nothing classified it, so nothing may hide it.
 */
export function hiddenSessionIds<S extends Pick<SessionSummary, "sessionId" | "automated" | "tracked" | "parentSessionId">>(
  sessions: Iterable<S>,
  filter: AutomatedFilter,
): ReadonlySet<string> {
  const all = [...sessions];
  if (filter.show) return new Set();
  const visible = new Set(partitionAutomated(all, filter).visible.map((s) => s.sessionId));
  return new Set(all.filter((s) => !visible.has(s.sessionId)).map((s) => s.sessionId));
}
