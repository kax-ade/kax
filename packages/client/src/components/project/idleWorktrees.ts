import type { ProjectInfo, SessionSummary, WorktreeInfo, WorktreeStatus } from "@cadre/protocol";

/**
 * **Idle worktrees: what a cleanup may offer to remove** (#1385).
 *
 * The daemon is the judge. `WorktreeInfo.idle` is set on a `worktree.list` answer only for a linked,
 * present checkout that no live conversation or terminal is in, with nothing uncommitted (submodules
 * included) and no commit that is missing from both the project's default branch and every remote.
 * This module only **withdraws** that verdict when the client has heard something newer — a
 * `worktree.status` saying the checkout changed, or a conversation now running in it — and never
 * grants it. The removal itself is `worktree.remove{onlyIfIdle}`, which the daemon judges again.
 */

/** The parts of the store this reads. */
export interface IdleWorktreeSource {
  projects: ReadonlyMap<string, ProjectInfo>;
  worktrees: ReadonlyMap<string, readonly WorktreeInfo[]>;
  worktreeStatuses: ReadonlyMap<string, WorktreeStatus>;
  sessions: ReadonlyMap<string, Pick<SessionSummary, "worktreeId" | "state">>;
}

export interface IdleWorktree {
  worktree: WorktreeInfo;
  project: ProjectInfo;
}

/** Is this row still idle, given what the client has heard since the listing? */
export function stillIdle(
  worktree: WorktreeInfo,
  status: WorktreeStatus | undefined,
  sessions: IdleWorktreeSource["sessions"],
): boolean {
  if (worktree.idle !== true || worktree.isPrimary || worktree.missing === true) return false;
  const now = status ?? worktree.status;
  if (now.state !== "clean" || now.changedFiles !== 0) return false;
  for (const session of sessions.values()) {
    if (session.worktreeId === worktree.worktreeId && session.state !== "dead") return false;
  }
  return true;
}

/** Every idle worktree on `machineId` (optionally one project's), in listing order. */
export function idleWorktrees(
  source: IdleWorktreeSource,
  scope: { machineId: string; projectId?: string },
): IdleWorktree[] {
  const out: IdleWorktree[] = [];
  for (const [projectId, rows] of source.worktrees) {
    if (scope.projectId !== undefined && projectId !== scope.projectId) continue;
    const project = source.projects.get(projectId);
    if (project === undefined || project.machineId !== scope.machineId) continue;
    for (const worktree of rows) {
      if (stillIdle(worktree, source.worktreeStatuses.get(worktree.worktreeId), source.sessions)) {
        out.push({ worktree, project });
      }
    }
  }
  return out;
}

/** The sum of the sizes known, and whether every row had one. */
export function totalBytes(rows: readonly IdleWorktree[]): { bytes: number; complete: boolean } {
  let bytes = 0;
  let complete = true;
  for (const { worktree } of rows) {
    if (worktree.diskBytes === undefined) complete = false;
    else bytes += worktree.diskBytes;
  }
  return { bytes, complete };
}

/** "1.2 GB", "340 MB", "12 KB" — decimal units, one decimal place under ten. */
export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  const shown = unit === 0 || value >= 10 ? Math.round(value).toString() : value.toFixed(1);
  return `${shown} ${units[unit]}`;
}
