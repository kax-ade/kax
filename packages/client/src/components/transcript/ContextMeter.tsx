/**
 * How full the session's context window is, on the composer's model line: a small ring and
 * "42% · 84K / 200K", with the exact counts in a tooltip that opens on hover or keyboard focus.
 *
 * Read off the session's newest `usage_update` (`contextUsageOf`), which both engines report after
 * every turn: Claude's last top-level model call against the model's window, Codex's
 * `thread/tokenUsage/updated`. Renders nothing until a reading arrives, and again after a switch to
 * another model or a compaction until the next turn reports -- "not reported" must not read as
 * "empty", and an old reading must not read as the context now. Amber from the share at which the
 * long-conversation hint appears, red from 90%.
 */

import type { SessionEventMsg } from "@cadre/protocol";
import { useMemo } from "react";
import { useLocale, useT } from "../../i18n/index.js";
import { Tooltip } from "../ui/tooltip.js";
import { contextUsageOf, LONG_CONVERSATION_RATIO, type ContextUsage } from "./longConversation.js";

/** The share from which the meter turns red: little room left for the next turn. */
export const CONTEXT_FULL_RATIO = 0.9;

/** `84312` -> `84K` (`8.4万` in Chinese): the app's language, not the machine's. */
export function compactTokens(count: number, locale: string): string {
  return new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(count);
}

/** Which colour the meter takes for a share of the window. */
export function contextLevel(usage: ContextUsage): "ok" | "long" | "full" {
  if (usage.ratio >= CONTEXT_FULL_RATIO) return "full";
  if (usage.ratio >= LONG_CONVERSATION_RATIO) return "long";
  return "ok";
}

const LEVEL_CLASS = {
  ok: "text-muted-foreground",
  long: "text-warn",
  full: "text-destructive",
} as const;

export function ContextMeter({ events }: { events: readonly SessionEventMsg[] }) {
  const t = useT();
  const locale = useLocale();
  const usage = useMemo(() => contextUsageOf(events), [events]);
  if (usage === undefined) return null;
  const exact = new Intl.NumberFormat(locale);
  const percent = Math.round(usage.ratio * 100);
  const level = contextLevel(usage);
  const label = t("session.contextMeter.label", {
    percent,
    used: exact.format(usage.used),
    size: exact.format(usage.size),
  });
  // A ring drawn as a stroked circle: the dash covers the used share of its circumference.
  const radius = 5;
  const circumference = 2 * Math.PI * radius;
  return (
    <Tooltip label={label} anchorClassName="inline-flex shrink-0">
      <span
        role="img"
        aria-label={label}
        // Focusable, so the exact counts are reachable without a pointer.
        tabIndex={0}
        data-testid="context-meter"
        data-level={level}
        className={`inline-flex shrink-0 items-center gap-1.5 rounded px-1 text-xs tabular-nums outline-none transition-colors hover:bg-row-hover hover:text-foreground focus-visible:bg-row-hover focus-visible:text-foreground ${LEVEL_CLASS[level]}`}
      >
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14" className="-rotate-90">
          <circle cx="7" cy="7" r={radius} fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
          <circle
            cx="7"
            cy="7"
            r={radius}
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={`${(usage.ratio * circumference).toFixed(2)} ${circumference.toFixed(2)}`}
          />
        </svg>
        <span>{`${percent}% · ${compactTokens(usage.used, locale)} / ${compactTokens(usage.size, locale)}`}</span>
      </span>
    </Tooltip>
  );
}
