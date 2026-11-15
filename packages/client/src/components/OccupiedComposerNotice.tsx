import { GitFork, Loader2, LockKeyhole, LogIn, RotateCw, Square } from "lucide-react";
import { useT } from "../i18n/index.js";
import { Tooltip } from "./ui/tooltip.js";
import { FOCUS_RING } from "./ui/focus.js";
import { buttonVariants } from "./ui/button.js";

/** Actions for a session whose writer is outside CADRE. Retry is read-only; takeover and fork open their confirmations. */
export function OccupiedComposerNotice({ line, processLabel, isObserver, pending, pendingLine, forceLine, takeoverLabel, force, onRetry, onTakeover, onFork }: {
  line: string; processLabel?: string | undefined; isObserver: boolean; pending: boolean; pendingLine: string;
  forceLine?: string | undefined; takeoverLabel: string; force: boolean;
  onRetry: () => void; onTakeover: () => void; onFork: () => void;
}) {
  const t = useT();
  return (
    <div data-occupied-composer-notice className="relative z-30 col-start-1 row-start-1 flex min-h-20 items-center gap-3 px-4 py-3 text-xs">
      <LockKeyhole aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <div role={isObserver ? "note" : "status"} aria-label={isObserver ? t("session.sessionPanel.takeoverUnavailableAria") : undefined} className="min-w-0 flex-1 text-muted-foreground [overflow-wrap:anywhere]">
        <p className="font-semibold text-foreground">
          {processLabel === undefined ? <strong>{line}</strong> : <Tooltip label={processLabel}>
            <button type="button" data-occupied-process aria-label={`${line} (${processLabel})`}
              className={`rounded-sm text-left font-semibold [overflow-wrap:anywhere] ${FOCUS_RING}`}><strong>{line}</strong></button>
          </Tooltip>}
        </p>
        <p className="mt-1">{t("session.sessionPanel.occupiedContinue")}</p>
        {isObserver ? <p className="mt-1">{t("session.sessionPanel.observerNoTakeover")}</p> : pending ? (
          <span data-takeover-stopping className="mt-1 inline-flex items-center gap-2">
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden />{pendingLine}
          </span>
        ) : forceLine !== undefined ? <p className="mt-1">{forceLine}</p> : null}
      </div>
      {!isObserver ? <div className="ml-auto flex shrink-0 items-center gap-1">
        <Tooltip label={t("session.sessionPanel.occupiedRetry")}>
          <button type="button" className={buttonVariants({ variant: "ghost", size: "icon" })}
            aria-label={t("session.sessionPanel.occupiedRetry")} disabled={pending} onClick={onRetry}><RotateCw aria-hidden className="size-4" /></button>
        </Tooltip>
        <Tooltip label={takeoverLabel}>
          <button type="button" data-occupied-takeover data-force-stop={force ? "" : undefined}
            className={buttonVariants({ variant: "ghost", size: "icon" })} aria-label={takeoverLabel} aria-busy={pending}
            onClick={onTakeover}>{force ? <Square aria-hidden className="size-4" /> : <LogIn aria-hidden className="size-4" />}</button>
        </Tooltip>
        <Tooltip label={t("session.sessionPanel.occupiedFork")}>
          <button type="button" className={buttonVariants({ variant: "ghost", size: "icon" })}
            aria-label={t("session.sessionPanel.occupiedFork")} disabled={pending} onClick={onFork}><GitFork aria-hidden className="size-4" /></button>
        </Tooltip>
      </div> : null}
    </div>
  );
}
