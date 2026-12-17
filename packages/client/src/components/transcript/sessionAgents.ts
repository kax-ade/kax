import type { SessionEventMsg, SessionSummary } from "@kax/protocol";
import { liveActivity, liveSubagents, subagentsOf, type LiveSubagents } from "../../store/subagents.js";
import { toolHeadline } from "./tool-line.js";
import { sessionSubagents, subagentName, withSubagentSessions, type SessionSubagent, type SubagentRun } from "./subagents.js";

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

/** The pure half of the session subagents hook, for tests and for callers holding the data already. */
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

export function joinRuns(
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
