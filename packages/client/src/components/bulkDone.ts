import type { SessionEventMsg, SessionSummary } from "@kax/protocol";
import { lastActivityAt } from "./session-list.js";

import { bulkDoneRows, type BulkDoneThresholdDays } from "./bulkDoneRules.js";
export { BULK_DONE_THRESHOLDS, type BulkDoneThresholdDays } from "./bulkDoneRules.js";

export interface BulkDoneCandidate {
  session: SessionSummary;
  lastActivityIso: string;
  lastActivityMs: number;
}

/**
 * Select sessions eligible for the bulk "Mark everything finished older than N days" gesture
 * (#998 §3 / #372).
 *
 * Candidate rule:
 * - top-level session (not a subagent) and not already done;
 * - `state === "dead"` and no `occupant`;
 * - no name the user explicitly set (`!hasUserSetName(session)`);
 * - not open in a workbench tab (`!openSessionIds.has(sessionId)`);
 * - `lastActivityAt` strictly older than `nowMs - thresholdDays * 86_400_000`.
 */
export function selectBulkDoneCandidates({
  sessions,
  transcripts,
  liveEventAt,
  openSessionIds,
  thresholdDays,
  nowMs,
}: {
  sessions: readonly SessionSummary[];
  transcripts: Map<string, SessionEventMsg[]>;
  liveEventAt?: Map<string, string>;
  openSessionIds: ReadonlySet<string>;
  thresholdDays: BulkDoneThresholdDays;
  nowMs: number;
}): BulkDoneCandidate[] {
  const activity = (s: SessionSummary) => lastActivityAt(s, transcripts, liveEventAt);
  return bulkDoneRows(sessions, openSessionIds, thresholdDays, nowMs, s => Date.parse(activity(s)))
    .map(row => ({...row, lastActivityIso: activity(row.session)}));
}
