import { useEffect, useMemo, useState } from "react";
import { CheckCircle2, GitBranch, Trash2, XCircle } from "lucide-react";
import { useController, useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { Button } from "../ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog.js";
import { FilePathTooltip } from "../ui/tooltip.js";
import { relativeTime } from "../session-list.js";
import { formatBytes, idleWorktrees, totalBytes, type IdleWorktree } from "./idleWorktrees.js";

type Outcome = { kind: "removed" } | { kind: "refused"; reason: string };

/**
 * **Clean up idle worktrees** (#1385): every idle checkout on one machine (or in one project), with
 * its size, picked for removal and confirmed before anything is deleted.
 *
 * Each removal is `worktree.remove{onlyIfIdle}` — the same command, role table and live-session guard
 * as the single remove — so the daemon judges each checkout **again** at that moment and refuses one
 * that gained a file, a commit or a conversation since it was listed. A refusal is shown on its row
 * and the rest carry on.
 *
 * Opening the dialog asks for a `worktree.list{sizes}` of every project in scope, which measures the
 * idle checkouts; a row shows "measuring…" until that answer lands.
 */
export function IdleWorktreesDialog({
  machineId,
  projectId,
  onClose,
}: {
  machineId: string;
  /** One project's worktrees only; absent is every project on the machine. */
  projectId?: string;
  onClose: () => void;
}) {
  const t = useT();
  const controller = useController();
  const projects = useSessionState((s) => s.projects);
  const worktrees = useSessionState((s) => s.worktrees);
  const worktreeStatuses = useSessionState((s) => s.worktreeStatuses);
  const sessions = useSessionState((s) => s.sessions);
  const live = useMemo(
    () => idleWorktrees({ projects, worktrees, worktreeStatuses, sessions }, { machineId, ...(projectId === undefined ? {} : { projectId }) }),
    [projects, worktrees, worktreeStatuses, sessions, machineId, projectId],
  );
  const [deselected, setDeselected] = useState<ReadonlySet<string>>(new Set());
  const [deleteRefs, setDeleteRefs] = useState(true);
  // The batch the reader confirmed, frozen when they asked to remove: a listing that lands during the
  // confirmation must not add a worktree they never saw ticked.
  const [confirming, setConfirming] = useState<{ ids: readonly string[]; deleteRefs: boolean }>();
  const [running, setRunning] = useState(false);
  // Rows that were acted on stay on screen with their outcome, after the store has dropped them.
  const [results, setResults] = useState<ReadonlyMap<string, { row: IdleWorktree; outcome: Outcome }>>(new Map());

  // Measure once, on open, for the projects in scope.
  useEffect(() => {
    for (const project of projects.values()) {
      if (project.machineId !== machineId) continue;
      if (projectId !== undefined && project.projectId !== projectId) continue;
      if (project.vcs.capabilities.isolation === "none") continue;
      controller.listWorktrees(project.projectId, { sizes: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per open: a re-measure on every roster change would walk the trees again
  }, [controller, machineId, projectId]);

  const rows: IdleWorktree[] = [...live];
  for (const [id, { row }] of results) if (!live.some((r) => r.worktree.worktreeId === id)) rows.push(row);
  const pending = live.filter((r) => !results.has(r.worktree.worktreeId));
  const selected = pending.filter((r) => !deselected.has(r.worktree.worktreeId));
  const chosen = confirming === undefined ? selected : pending.filter((r) => confirming.ids.includes(r.worktree.worktreeId));
  const total = totalBytes(chosen);
  const removedCount = [...results.values()].filter((r) => r.outcome.kind === "removed").length;

  async function removeChosen(): Promise<void> {
    if (confirming === undefined) return;
    const batch = chosen;
    const removeRefs = confirming.deleteRefs;
    setRunning(true);
    try {
      // One at a time: each is a `git worktree remove` against the same repository, whose lock a
      // concurrent second one would only collide with.
      for (const row of batch) {
        let outcome: Outcome;
        try {
          await controller.removeWorktree(row.worktree.worktreeId, removeRefs && row.worktree.ref !== "HEAD", false, { onlyIfIdle: true });
          outcome = { kind: "removed" };
        } catch (err) {
          outcome = { kind: "refused", reason: err instanceof Error ? err.message : String(err) };
        }
        setResults((prev) => new Map(prev).set(row.worktree.worktreeId, { row, outcome }));
      }
    } finally {
      setRunning(false);
      setConfirming(undefined);
    }
  }

  const sizeOf = (row: IdleWorktree) =>
    row.worktree.diskBytes === undefined ? t("project.worktrees.idle.measuring") : formatBytes(row.worktree.diskBytes);

  return (
    <Dialog open onOpenChange={(open) => (open || running ? undefined : onClose())}>
      <DialogContent className="max-w-lg" data-idle-worktrees-dialog="">
        <DialogHeader>
          <DialogTitle>{t("project.worktrees.idle.title")}</DialogTitle>
          <DialogDescription>{t("project.worktrees.idle.lead")}</DialogDescription>
        </DialogHeader>

        {rows.length === 0 ? (
          <p className="text-xs text-muted-foreground" data-idle-worktrees-empty="">{t("project.worktrees.idle.none")}</p>
        ) : (
          <ul className="grid max-h-80 gap-1 overflow-y-auto">
            {rows.map((row) => {
              const id = row.worktree.worktreeId;
              const result = results.get(id);
              return (
                <li key={id} className="rounded-md border border-border px-2 py-1.5" data-idle-worktree={id}>
                  <label className="flex items-start gap-2">
                    {result === undefined ? (
                      <input
                        type="checkbox"
                        className="mt-0.5 h-3.5 w-3.5"
                        aria-label={t("project.worktrees.idle.selectAria", { ref: row.worktree.ref })}
                        checked={!deselected.has(id)}
                        disabled={running || confirming !== undefined}
                        onChange={(event) => {
                          const next = new Set(deselected);
                          if (event.target.checked) next.delete(id);
                          else next.add(id);
                          setDeselected(next);
                        }}
                      />
                    ) : result.outcome.kind === "removed" ? (
                      <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ok" aria-label={t("project.worktrees.idle.removedAria")} />
                    ) : (
                      <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" aria-label={t("project.worktrees.idle.refusedAria")} />
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5 text-xs">
                        <GitBranch className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden />
                        <span className="truncate font-medium">{row.worktree.ref}</span>
                        <span className="truncate text-muted-foreground">{row.project.name}</span>
                        <span className="flex-1" />
                        <span className="shrink-0 tabular-nums text-muted-foreground" data-idle-worktree-size="">{sizeOf(row)}</span>
                      </span>
                      <FilePathTooltip label={row.worktree.path} anchorClassName="block min-w-0">
                        <span dir="rtl" className="block truncate text-left font-mono text-2xs text-muted-foreground">
                          {row.worktree.path}
                        </span>
                      </FilePathTooltip>
                      <span className="block text-2xs text-muted-foreground">
                        {row.worktree.lastActivityAt !== undefined
                          ? t("project.worktrees.lastActivity", { when: relativeTime(row.worktree.lastActivityAt) })
                          : t("project.worktrees.neverUsed")}
                      </span>
                      {result?.outcome.kind === "refused" ? (
                        <span role="alert" className="block text-2xs text-destructive">{result.outcome.reason}</span>
                      ) : null}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}

        {pending.length > 0 ? (
          <label className="flex items-start gap-2 text-xs" htmlFor="idle-worktrees-delete-refs">
            <input
              id="idle-worktrees-delete-refs"
              type="checkbox"
              className="mt-0.5 h-3.5 w-3.5"
              checked={deleteRefs}
              disabled={running || confirming !== undefined}
              onChange={(event) => setDeleteRefs(event.target.checked)}
            />
            <span className="min-w-0">
              <span className="block">{t("project.worktrees.idle.deleteRefs")}</span>
              <span className="block text-muted-foreground">{t("project.worktrees.idle.deleteRefsHint")}</span>
            </span>
          </label>
        ) : null}

        {confirming !== undefined ? (
          <p className="text-xs text-destructive" data-idle-worktrees-confirm="">
            {t("project.worktrees.idle.confirm", {
              count: chosen.length,
              size: total.complete ? formatBytes(total.bytes) : t("project.worktrees.idle.sizeUnknown"),
            })}
          </p>
        ) : null}
        {removedCount > 0 && !running ? (
          <p role="status" className="text-xs text-muted-foreground">{t("project.worktrees.idle.done", { count: removedCount })}</p>
        ) : null}

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={confirming !== undefined ? () => setConfirming(undefined) : onClose} disabled={running}>
            {confirming !== undefined ? t("project.worktrees.cancel") : t("project.worktrees.idle.close")}
          </Button>
          {chosen.length === 0 ? null : confirming !== undefined ? (
            <Button type="button" variant="destructive" disabled={running} data-idle-worktrees-submit="" onClick={() => void removeChosen()}>
              <Trash2 aria-hidden />
              {t("project.worktrees.idle.removeCta", { count: chosen.length })}
            </Button>
          ) : (
            <Button type="button" variant="destructive" disabled={running} data-idle-worktrees-review="" onClick={() => setConfirming({ ids: selected.map((r) => r.worktree.worktreeId), deleteRefs })}>
              <Trash2 aria-hidden />
              {total.complete
                ? t("project.worktrees.idle.reviewCtaSized", { count: chosen.length, size: formatBytes(total.bytes) })
                : t("project.worktrees.idle.reviewCta", { count: chosen.length })}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * This machine's idle worktrees, as the environment check on Home reports them (#1385): a count, and
 * a size only when every one has already been measured. Home does not measure — a walk of several
 * build trees on every start is not a cost a hint should impose — so the size appears once the
 * cleanup has been opened.
 */
export function useIdleWorktreeSummary(machineId: string | undefined): { count: number; size?: string } | undefined {
  const projects = useSessionState((s) => s.projects);
  const worktrees = useSessionState((s) => s.worktrees);
  const worktreeStatuses = useSessionState((s) => s.worktreeStatuses);
  const sessions = useSessionState((s) => s.sessions);
  return useMemo(() => {
    if (machineId === undefined) return undefined;
    const rows = idleWorktrees({ projects, worktrees, worktreeStatuses, sessions }, { machineId });
    const total = totalBytes(rows);
    return { count: rows.length, ...(total.complete && rows.length > 0 ? { size: formatBytes(total.bytes) } : {}) };
  }, [machineId, projects, worktrees, worktreeStatuses, sessions]);
}
