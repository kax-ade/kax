/** User-chosen age thresholds offered by the bulk Done gesture (#998 §3 / #372). */
export const BULK_DONE_THRESHOLDS = [7, 30] as const;
export type BulkDoneThresholdDays = (typeof BULK_DONE_THRESHOLDS)[number];

const DAY_MS = 86_400_000;

interface Row {
  sessionId:string;
  name?:string;
  title?:string;
  cwd:string;
  userNamed?:boolean;
  state?:string;
  parentSessionId?:string;
  occupant?:unknown;
  done?:boolean;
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
function hasUserSetName(session: Row): boolean {
  if (session.userNamed === true) return true;
  if (session.userNamed === false) return false;
  const trimmed = (session.name ?? "").trim();
  if (trimmed === "") return false;
  if (session.title !== undefined && trimmed === session.title.trim()) return false;
  if (trimmed === folderBasename(session.cwd)) return false;
  return true;
}

export function bulkDoneRows<T extends Row>(
  sessions: readonly T[], open: ReadonlySet<string>, days: BulkDoneThresholdDays, now: number,
  activity: (session: T) => number,
) {
  const cutoff = now - days * DAY_MS;
  const rows = [];
  for (const session of sessions) {
    if (session.done || session.parentSessionId !== undefined || session.state !== "dead" ||
        session.occupant !== undefined || hasUserSetName(session) || open.has(session.sessionId)) continue;
    const lastActivityMs = activity(session);
    if (Number.isFinite(lastActivityMs) && lastActivityMs < cutoff) rows.push({session, lastActivityMs});
  }
  return rows.sort((a,b) => a.lastActivityMs - b.lastActivityMs || a.session.sessionId.localeCompare(b.session.sessionId));
}
