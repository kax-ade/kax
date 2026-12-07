import { useEffect, useState } from "react";
import { ShieldAlert, X } from "lucide-react";
import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import { Button } from "../ui/button.js";

/** Sessions whose durability warning was dismissed for the life of this window. */
const dismissedSessions = new Set<string>();

/** Test seam: forget dismissals across tests. */
export function resetCleanupThreatDismissalsForTests(): void {
  dismissedSessions.clear();
}

function latestErrorSeq(events: readonly SessionEventMsg[] | undefined): number {
  if (!events) return -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev && ev.event.kind === "error") return ev.seq;
  }
  return -1;
}

/**
 * Durability layer 1 prompt surfaced on the session (never in the chat list) when Claude's
 * retention sweep is within 7 days, the local transcript vault holds no copy, and the session is
 * `dead` (#998 §3 / #373).
 */
export function CleanupThreatHint({
  session,
  events,
  writable,
  onKeepCopy,
}: {
  session: SessionSummary | undefined;
  events?: readonly SessionEventMsg[];
  writable: boolean;
  onKeepCopy: () => boolean;
}) {
  const t = useT();
  const [pendingAtErrorSeq, setPendingAtErrorSeq] = useState<number | undefined>(undefined);
  const [, rerender] = useState(0);

  const errorSeq = latestErrorSeq(events);
  const sessionId = session?.sessionId;
  useEffect(() => {
    setPendingAtErrorSeq(undefined);
  }, [sessionId]);

  const pending = pendingAtErrorSeq !== undefined && errorSeq <= pendingAtErrorSeq;

  if (session === undefined) return null;
  if (session.state !== "dead") return null;
  if (session.cleanupThreat === undefined) return null;
  if (dismissedSessions.has(session.sessionId)) return null;

  const days = Math.max(0, Math.ceil(session.cleanupThreat.daysLeft));
  const title = days === 0
    ? t("session.cleanupThreat.titleToday")
    : days === 1
      ? t("session.cleanupThreat.title_one", { days: 1 })
      : t("session.cleanupThreat.title_other", { days });

  return (
    <div
      role="status"
      data-testid="cleanup-threat-hint"
      data-days-left={days}
      className="mb-1 flex items-start gap-2 rounded-md border border-border bg-accent px-3 py-2 text-xs text-muted-foreground"
    >
      <ShieldAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-foreground" />
      <div className="min-w-0 flex-1">
        <div className="font-medium text-foreground">{title}</div>
        <div className="mt-0.5">{t("session.cleanupThreat.body")}</div>
      </div>
      {writable ? (
        <Button
          size="sm"
          variant="outline"
          className="h-7 shrink-0 px-2 text-xs"
          disabled={pending}
          data-testid="cleanup-threat-keep-copy"
          onClick={() => {
            const sent = onKeepCopy();
            if (sent) setPendingAtErrorSeq(errorSeq);
          }}
        >
          {pending ? t("session.cleanupThreat.keeping") : t("session.cleanupThreat.keepCopy")}
        </Button>
      ) : null}
      <Button
        size="sm"
        variant="ghost"
        className="h-7 w-7 shrink-0 p-0"
        aria-label={t("session.cleanupThreat.dismiss")}
        data-testid="cleanup-threat-dismiss"
        onClick={() => {
          dismissedSessions.add(session.sessionId);
          rerender((n) => n + 1);
        }}
      >
        <X aria-hidden className="size-3.5" />
      </Button>
    </div>
  );
}
