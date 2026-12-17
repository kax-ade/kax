import type { SessionSpawnSource, SessionSummary } from "@kax/protocol";
import type { MessageKey } from "../i18n/messageKey.js";

/** The catalog label for each source a daemon can name (#977). `kax` and `other` are worded apart. */
const SOURCE_KEYS: Readonly<Record<Exclude<SessionSpawnSource, "kax" | "other">, MessageKey>> = {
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

type Translate = (key: MessageKey, params?: { title?: string; name?: string; source?: string; detail?: string }) => string;

/**
 * "Started from: Codex CLI (exec)" / "Started in KAX by Ann", or `undefined` when the daemon said
 * nothing — a row with no answer says nothing rather than a guess.
 *
 * A source this build does not know (the enum is open) is shown as "another program", with the
 * vendor's own word when the daemon sent one: still an answer worth reading.
 */
export function spawnSourceLine(
  t: Translate,
  session: Pick<SessionSummary, "spawnSource" | "spawnSourceDetail"> & Partial<Pick<SessionSummary, "branchedFrom">>,
): string | undefined {
  // A branch (#1027) was started in KAX too, and *where from* is the more useful half of that.
  const origin = session.branchedFrom;
  if (origin !== undefined) {
    return t("session.chatList.cardBranchedInKax", {
      title: origin.title ?? t("session.branch.branchedFromUnknown"),
    });
  }
  const source = session.spawnSource;
  if (source === undefined) return undefined;
  const detail = session.spawnSourceDetail;
  if (source === "kax") {
    return detail === undefined
      ? t("session.chatList.cardStartedInKax")
      : t("session.chatList.cardStartedInKaxBy", { name: detail });
  }
  // Open enum values can also name inherited properties, e.g. "constructor".
  const key = Object.hasOwn(SOURCE_KEYS, source) ? SOURCE_KEYS[source] : undefined;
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
