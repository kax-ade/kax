import { useMemo, useState } from "react";
import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { FOCUS_RING } from "./ui/focus.js";
import { relativeTime, sessionTitle } from "./session-list.js";
import {
  BULK_DONE_THRESHOLDS,
  selectBulkDoneCandidates,
  type BulkDoneThresholdDays,
} from "./bulkDone.js";

/**
 * Bulk "Mark everything finished older than N days" dialog (#998 §3 / #372).
 *
 * Offered from the session list header menu (never per row). The user explicitly picks 7 or 30 days
 * (no fixed system default), reviews the exact candidate list before applying, and can undo the
 * whole batch from the session list afterwards.
 */
export function BulkDoneDialog({
  open,
  onOpenChange,
  sessions,
  transcripts,
  liveEventAt,
  openSessionIds,
  nowMs,
  onApply,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessions: readonly SessionSummary[];
  transcripts: Map<string, SessionEventMsg[]>;
  liveEventAt?: Map<string, string>;
  openSessionIds: ReadonlySet<string>;
  nowMs: number;
  onApply: (sessionIds: string[]) => void;
}) {
  const t = useT();
  const [thresholdDays, setThresholdDays] = useState<BulkDoneThresholdDays | undefined>(undefined);

  const candidates = useMemo(() => {
    if (thresholdDays === undefined) return [];
    return selectBulkDoneCandidates({
      sessions,
      transcripts,
      liveEventAt,
      openSessionIds,
      thresholdDays,
      nowMs,
    });
  }, [sessions, transcripts, liveEventAt, openSessionIds, thresholdDays, nowMs]);

  const handleOpenChange = (next: boolean) => {
    if (!next) setThresholdDays(undefined);
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-lg" data-testid="bulk-done-dialog">
        <DialogHeader>
          <DialogTitle>{t("session.bulkDone.title")}</DialogTitle>
          <DialogDescription>{t("session.bulkDone.description")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="space-y-1.5">
            <div className="text-xs font-medium text-foreground">{t("session.bulkDone.thresholdLabel")}</div>
            <div className="flex flex-wrap gap-2" role="group" aria-label={t("session.bulkDone.thresholdLabel")}>
              {BULK_DONE_THRESHOLDS.map((days) => {
                const selected = thresholdDays === days;
                return (
                  <Button
                    key={days}
                    type="button"
                    size="sm"
                    variant={selected ? "default" : "outline"}
                    aria-pressed={selected}
                    data-testid={`bulk-done-threshold-${days}`}
                    onClick={() => setThresholdDays(days)}
                  >
                    {t(days === 7 ? "session.bulkDone.days7" : "session.bulkDone.days30")}
                  </Button>
                );
              })}
            </div>
          </div>

          {thresholdDays === undefined ? (
            <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              {t("session.bulkDone.choosePrompt")}
            </p>
          ) : candidates.length === 0 ? (
            <p role="status" className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground" data-testid="bulk-done-empty">
              {t("session.bulkDone.noneMatching", { days: thresholdDays })}
            </p>
          ) : (
            <div className="space-y-1.5">
              <div className="text-xs text-muted-foreground" data-testid="bulk-done-summary">
                {candidates.length === 1
                  ? t("session.bulkDone.previewCount_one", { count: 1, days: thresholdDays })
                  : t("session.bulkDone.previewCount_other", { count: candidates.length, days: thresholdDays })}
              </div>
              <ul
                tabIndex={0}
                aria-label={t("session.bulkDone.previewListAria")}
                data-testid="bulk-done-preview"
                className={cn(
                  "max-h-60 divide-y divide-border overflow-y-auto rounded-md border border-border bg-muted/30",
                  FOCUS_RING,
                )}
              >
                {candidates.map(({ session, lastActivityIso }) => (
                  <li key={session.sessionId} className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs">
                    <span className="min-w-0 flex-1 truncate text-foreground">
                      {sessionTitle(session, transcripts)}
                    </span>
                    <span className="shrink-0 text-muted-foreground">
                      {relativeTime(lastActivityIso, nowMs)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
            {t("session.bulkDone.cancel")}
          </Button>
          <Button
            type="button"
            disabled={thresholdDays === undefined || candidates.length === 0}
            data-testid="bulk-done-confirm"
            onClick={() => {
              const ids = candidates.map((c) => c.session.sessionId);
              onApply(ids);
              handleOpenChange(false);
            }}
          >
            {candidates.length === 1
              ? t("session.bulkDone.confirm_one", { count: 1 })
              : t("session.bulkDone.confirm_other", { count: candidates.length })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
