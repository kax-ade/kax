import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { lastActivityAt } from "./session-list.js";

/** User-chosen age thresholds offered by the bulk Done gesture (#998 §3 / #372). */
export const BULK_DONE_THRESHOLDS = [7, 30] as const;
export type BulkDoneThresholdDays = (typeof BULK_DONE_THRESHOLDS)[number];

const DAY_MS = 86_400_000;

export interface BulkDoneCandidate {
  session: SessionSummary;
  lastActivityIso: string;
  lastActivityMs: number;
}

function folderBasename(cwd: string): string {
  const parts = cwd.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

/**
 * Conservative check for whether a session carries a user-chosen name.
 * New daemons send `userNamed: true | false`; for older daemons that omit it (`undefined`), treat
 * any non-empty `name` that differs from both the derived `title` and the folder basename as
 * user-named so a renamed conversation is never swept accidentally.
 */
function hasUserSetName(session: SessionSummary): boolean {
  if (session.userNamed === true) return true;
  if (session.userNamed === false) return false;
  const trimmed = session.name.trim();
  if (trimmed === "") return false;
  if (session.title !== undefined && trimmed === session.title.trim()) return false;
  if (trimmed === folderBasename(session.cwd)) return false;
  return true;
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
  const cutoffMs = nowMs - thresholdDays * DAY_MS;
  const out: BulkDoneCandidate[] = [];
  for (const session of sessions) {
    if (session.done) continue;
    if (session.parentSessionId !== undefined) continue;
    if (session.state !== "dead") continue;
    if (session.occupant !== undefined) continue;
    if (hasUserSetName(session)) continue;
    if (openSessionIds.has(session.sessionId)) continue;
    const lastActivityIso = lastActivityAt(session, transcripts, liveEventAt);
    const lastActivityMs = Date.parse(lastActivityIso);
    if (!Number.isFinite(lastActivityMs) || lastActivityMs >= cutoffMs) continue;
    out.push({ session, lastActivityIso, lastActivityMs });
  }
  out.sort((a, b) => a.lastActivityMs - b.lastActivityMs || a.session.sessionId.localeCompare(b.session.sessionId));
  return out;
}
