import { Loader2 } from "lucide-react";
import { useT } from "../i18n/index.js";
import { buttonVariants } from "./ui/button.js";

/** Actions for a session whose writer is outside CADRE. Retry is read-only; takeover and fork open their confirmations. */
export function OccupiedComposerNotice({ line, isObserver, pending, pendingLine, forceLine, takeoverLabel, force, onRetry, onTakeover, onFork }: {
  line: string; isObserver: boolean; pending: boolean; pendingLine: string;
  forceLine?: string | undefined; takeoverLabel: string; force: boolean;
  onRetry: () => void; onTakeover: () => void; onFork: () => void;
}) {
  const t = useT();
  return (
    <div data-occupied-composer-notice className="relative z-30 col-start-1 row-start-1 flex min-h-20 flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs">
      <div role={isObserver ? "note" : "status"} aria-label={isObserver ? t("session.sessionPanel.takeoverUnavailableAria") : undefined} className="min-w-0 flex-1 basis-80 text-muted-foreground [overflow-wrap:anywhere]">
        <p>{line}</p>
        <p className="mt-1">{t("session.sessionPanel.occupiedContinue")}</p>
        {isObserver ? <p className="mt-1">{t("session.sessionPanel.observerNoTakeover")}</p> : pending ? (
          <span data-takeover-stopping className="mt-1 inline-flex items-center gap-2">
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden />{pendingLine}
          </span>
        ) : forceLine !== undefined ? <p className="mt-1">{forceLine}</p> : null}
      </div>
      {!isObserver ? <div className="ml-auto flex shrink-0 items-center gap-2">
        <button type="button" className={buttonVariants({ variant: "outline", size: "sm" })}
          disabled={pending} onClick={() => onRetry()}>{t("session.sessionPanel.occupiedRetry")}</button>
        <button type="button" data-occupied-takeover data-force-stop={force ? "" : undefined}
          className={buttonVariants({ variant: "outline", size: "sm" })} aria-busy={pending}
          onClick={() => onTakeover()}>{takeoverLabel}</button>
        <button type="button" className={buttonVariants({ variant: "outline", size: "sm" })}
          disabled={pending} onClick={() => onFork()}>{t("session.sessionPanel.occupiedFork")}</button>
      </div> : null}
    </div>
  );
}
