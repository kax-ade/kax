import type { SessionSummary } from "@kax/protocol";
import { Bot, Clock, History, SquareTerminal } from "lucide-react";
import { useLocale, useT } from "../i18n/index.js";
import { useSessionState } from "../react/context.js";
import { lastActivityAt } from "./session-list.js";

import { formatInstant, spawnSourceLine as sourceLine } from "./sessionProvenanceText.js";

export { formatInstant };

export function spawnSourceLine(t: ReturnType<typeof useT>, session: Parameters<typeof sourceLine>[1]) {
  return sourceLine((key, params) => t(key, params ?? {}), session);
}

/**
 * The session card's provenance: what started the conversation, when, and when it last moved.
 *
 * Its own component, appended to the card, so it adds lines without touching the card's title or
 * path. **Started** is `startedAt` — KAX's spawn instant for its own sessions, the transcript
 * file's creation time for a discovered one. **Last active** is what the row itself is dated by
 * (`lastActivityAt`), so the two can never disagree; it is omitted when nothing but the start is
 * known, because repeating the start time as "last active" would be a claim nobody observed.
 *
 * `Date.now()` is read at render. The card is opened by a hover, so it is rendered fresh each time;
 * a card left open does not tick, which is `relativeTime`'s accepted property too.
 */
export function SessionProvenance({ session }: { session: SessionSummary }) {
  const t = useT();
  const locale = useLocale();
  const transcripts = useSessionState((s) => s.transcripts);
  const liveEventAt = useSessionState((s) => s.liveEventAt);
  const now = Date.now();
  const source = spawnSourceLine(t, session);
  const started = formatInstant(session.startedAt, locale, now);
  const lastIso = lastActivityAt(session, transcripts, liveEventAt);
  const onlyTheStart = session.modifiedAt === undefined && lastIso === session.startedAt;
  const last = onlyTheStart ? undefined : formatInstant(lastIso, locale, now);
  if (source === undefined && started === undefined && last === undefined) return null;
  const SourceIcon = session.automated === true ? Bot : SquareTerminal;
  return (
    <>
      {source === undefined ? null : (
        <p className="flex min-w-0 items-center gap-2 text-muted-foreground" data-testid="session-card-source">
          <SourceIcon className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 [overflow-wrap:anywhere]">{source}</span>
        </p>
      )}
      {started === undefined ? null : (
        <p className="flex min-w-0 items-center gap-2 text-muted-foreground" data-testid="session-card-started">
          <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 tabular-nums [overflow-wrap:anywhere]">
            {t("session.chatList.cardStarted", started)}
          </span>
        </p>
      )}
      {last === undefined ? null : (
        <p className="flex min-w-0 items-center gap-2 text-muted-foreground" data-testid="session-card-last-active">
          <History className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 tabular-nums [overflow-wrap:anywhere]">
            {t("session.chatList.cardLastActive", last)}
          </span>
        </p>
      )}
    </>
  );
}
