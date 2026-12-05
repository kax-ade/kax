import type { SessionSpawnSource, SessionSummary } from "@cadre/protocol";
import { Bot, Clock, History, SquareTerminal } from "lucide-react";
import { useLocale, useT, type MessageKey } from "../i18n/index.js";
import { useSessionState } from "../react/context.js";
import { lastActivityAt } from "./session-list.js";

/** The catalog label for each source a daemon can name (#977). `cadre` and `other` are worded apart. */
const SOURCE_KEYS: Readonly<Record<Exclude<SessionSpawnSource, "cadre" | "other">, MessageKey>> = {
  "claude-cli": "session.chatList.spawnSourceClaudeCli",
  "claude-desktop": "session.chatList.spawnSourceClaudeDesktop",
  "claude-sdk": "session.chatList.spawnSourceClaudeSdk",
  "codex-cli": "session.chatList.spawnSourceCodexCli",
  "codex-desktop": "session.chatList.spawnSourceCodexDesktop",
  "codex-exec": "session.chatList.spawnSourceCodexExec",
  "gemini-cli": "session.chatList.spawnSourceGeminiCli",
  "gemini-desktop": "session.chatList.spawnSourceGeminiDesktop",
  "gemini-headless": "session.chatList.spawnSourceGeminiHeadless",
};

type Translate = ReturnType<typeof useT>;

/**
 * "Started from: Codex CLI (exec)" / "Started in CADRE by Ann", or `undefined` when the daemon said
 * nothing — a row with no answer says nothing rather than a guess.
 *
 * A source this build does not know (the enum is open) is shown as "another program", with the
 * vendor's own word when the daemon sent one: still an answer worth reading.
 */
export function spawnSourceLine(
  t: Translate,
  session: Pick<SessionSummary, "spawnSource" | "spawnSourceDetail"> & Partial<Pick<SessionSummary, "branchedFrom">>,
): string | undefined {
  // A branch (#1027) was started in CADRE too, and *where from* is the more useful half of that.
  const origin = session.branchedFrom;
  if (origin !== undefined) {
    return t("session.chatList.cardBranchedInCadre", {
      title: origin.title ?? t("session.branch.branchedFromUnknown"),
    });
  }
  const source = session.spawnSource;
  if (source === undefined) return undefined;
  const detail = session.spawnSourceDetail;
  if (source === "cadre") {
    return detail === undefined
      ? t("session.chatList.cardStartedInCadre")
      : t("session.chatList.cardStartedInCadreBy", { name: detail });
  }
  const key = (SOURCE_KEYS as Partial<Record<string, MessageKey>>)[source];
  const label = key !== undefined
    ? t(key)
    : detail === undefined
      ? t("session.chatList.spawnSourceOtherBare")
      : t("session.chatList.spawnSourceOther", { detail });
  return t("session.chatList.cardStartedFrom", { source: label });
}

const UNITS: readonly [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 24 * 3600_000],
  ["month", 30 * 24 * 3600_000],
  ["week", 7 * 24 * 3600_000],
  ["day", 24 * 3600_000],
  ["hour", 3600_000],
  ["minute", 60_000],
];

/**
 * "3 hours ago" and "26 Sep 2026, 13:10" for one instant, in the reader's locale — or `undefined`
 * for a value that is missing, unparseable or the epoch, so the caller omits the line rather than
 * printing a wrong date.
 *
 * Written out rather than `relativeTime`, which is the row's deliberately terse "3h ago": the card
 * has the width for words, and `Intl.RelativeTimeFormat` gets them right in every locale. The
 * locale is passed explicitly for `TimeDividerPart`'s reason — `undefined` would be the *host's*.
 */
export function formatInstant(
  iso: string | undefined,
  locale: string,
  now: number,
): { relative: string; absolute: string } | undefined {
  if (iso === undefined) return undefined;
  const at = Date.parse(iso);
  if (Number.isNaN(at) || at <= 0) return undefined;
  const elapsed = at - now;
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  const unit = UNITS.find(([, ms]) => Math.abs(elapsed) >= ms);
  const relative = unit === undefined
    ? rtf.format(0, "second")
    : rtf.format(Math.round(elapsed / unit[1]), unit[0]);
  const absolute = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(at));
  return { relative, absolute };
}

/**
 * The session card's provenance: what started the conversation, when, and when it last moved.
 *
 * Its own component, appended to the card, so it adds lines without touching the card's title or
 * path. **Started** is `startedAt` — CADRE's spawn instant for its own sessions, the transcript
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
