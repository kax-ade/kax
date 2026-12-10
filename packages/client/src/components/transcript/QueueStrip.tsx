/**
 * What is waiting to be sent to this session's agent, above the composer.
 *
 * **The whole reason the feature is safe to ship.** A queue that is held and not shown is the
 * defect class that dominates the Codex tracker — a message somebody typed, believed sent, and
 * never saw again (openai/codex#15842, #17095, #37974). Every entry here is therefore visible,
 * attributed, and withdrawable, and the strip disappears the moment the queue empties.
 *
 * It shows *everybody's* entries, not just yours: a colleague's pending message is part of the
 * conversation, and a viewer who could not see one would be surprised by a turn nobody appeared to
 * send. Only your own carry a remove control, which is the same rule the daemon enforces.
 */

import { useEffect, useMemo, useState, type JSX } from "react";
import type { QueueEntry } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import { FOCUS_RING } from "../ui/focus.js";
import { Button } from "../ui/button.js";
import { X } from "lucide-react";
import { Tooltip } from "../ui/tooltip.js";

/** Longer than a sentence and shorter than a paragraph. Queued text is a person's, so it needs a ceiling. */
const PREVIEW_LIMIT = 140;

/**
 * `limit` characters at most, ending in an ellipsis when something was cut.
 *
 * Counted in **code points**, matching `activity.ts`'s `clip` and for the same measured reason: a
 * `slice` at a fixed index can land between the halves of a surrogate pair and render as `�`, and
 * emoji in a typed message are routine rather than hostile.
 */
function clip(text: string, limit: number): string {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  if (collapsed.length <= limit) return collapsed;
  const points = Array.from(collapsed);
  if (points.length <= limit) return collapsed;
  return `${points.slice(0, limit - 1).join("")}…`;
}

export function QueueStrip({
  entries,
  userId,
  writable,
  busy,
  onRemove,
  onClear,
  onFlush,
  canSteer = false,
  onSteer,
  onDefer,
}: {
  entries: readonly QueueEntry[];
  /** Who is reading. Decides which entries offer a remove control. */
  userId: string;
  /** False for an observer and for a session that cannot be written to; hides every control. */
  writable: boolean;
  /**
   * Whether a turn is running. Decides only the *wording* of the send control — "Send now" stops
   * the turn first, where a held queue on an idle session is simply released.
   */
  busy: boolean;
  onRemove: (queuedId: string) => void;
  onClear: () => void;
  onFlush: () => void;
  /**
   * Whether this session's agent can take a message mid-turn as a steer (#1443). Off — an older
   * daemon, an agent that cannot — the strip offers only the queue, exactly as before.
   */
  canSteer?: boolean;
  /** 立即引导: hand one of your own waiting messages to the running turn now. */
  onSteer?: (queuedId: string) => void;
  /** 等这一轮结束再发: take a steering message back to wait for the turn's end. */
  onDefer?: (queuedId: string) => void;
}): JSX.Element | null {
  const t = useT();
  const mine = useMemo(() => entries.some((entry) => entry.userId === userId), [entries, userId]);
  // Keyed on both id and text so a leaving entry is pruned and a reused id with different text
  // starts collapsed.
  const [expandedByEntry, setExpandedByEntry] = useState<ReadonlyMap<string, string>>(() => new Map());
  useEffect(() => {
    setExpandedByEntry((prev) => {
      if (prev.size === 0) return prev;
      const live = new Map(entries.map((entry) => [entry.id, entry.text]));
      let changed = false;
      const next = new Map<string, string>();
      for (const [id, text] of prev) {
        if (live.get(id) === text) next.set(id, text);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [entries]);
  const toggleExpanded = (id: string, text: string) => {
    setExpandedByEntry((prev) => {
      const next = new Map(prev);
      if (next.get(id) === text) next.delete(id);
      else next.set(id, text);
      return next;
    });
  };

  // Nothing waiting is the overwhelmingly common state, and it must render nothing at all rather
  // than an empty container — a strip that reserved height would push the composer down on every
  // session in the app.
  if (entries.length === 0) return null;

  return (
    <section
      /*
        `role="status"` rather than `note`: unlike the resume and observer notes above the composer,
        this *changes* as a consequence of something the reader just did, and "your message is
        waiting" is the confirmation that replaces the composer clearing on submit. Polite, so it
        does not interrupt the agent's own output being read.
      */
      role="status"
      aria-label={t("session.queue.aria", { count: entries.length })}
      className="mb-1 rounded-md border border-border bg-accent px-3 py-2"
    >
      {/* Wraps, so a narrow pane or a longer translation drops the actions under the heading
          instead of pushing them out of the strip. */}
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-xs font-medium text-foreground">
          {t("session.queue.heading", { count: entries.length })}
        </p>
        {writable && mine ? (
          <div className="ml-auto flex max-w-full flex-wrap justify-end gap-2">
            <Button type="button" size="xs" variant="outline" onClick={onFlush}>
              {busy ? t("session.queue.sendNow") : t("session.queue.sendNowIdle")}
            </Button>
            <Button type="button" size="xs" variant="ghost" className="text-muted-foreground" onClick={onClear}>
              {t("session.queue.clear")}
            </Button>
          </div>
        ) : null}
      </div>
      {/* Bounded: a growing queue scrolls here instead of eating the transcript and composer. */}
      {/* Focusable, so an observer with no buttons in it can still scroll it from the keyboard. */}
      <ul
        tabIndex={0}
        aria-label={t("session.queue.listAria")}
        className={`mt-1 flex max-h-40 flex-col gap-0.5 overflow-y-auto rounded-sm scrollbar-monaco ${FOCUS_RING}`}
      >
        {entries.map((entry) => {
          const preview = clip(entry.text, PREVIEW_LIMIT);
          const trimmed = entry.text.trim();
          const truncated = preview !== trimmed || trimmed.includes("\n");
          const expanded = truncated && expandedByEntry.get(entry.id) === entry.text;
          return (
          <li key={entry.id} className="flex flex-col gap-1 text-xs">
            <div className="flex min-h-6 items-center gap-2">
              <Tooltip label={entry.name} anchorClassName="min-w-0 max-w-[40%] shrink-0">
                <span className="min-w-0 truncate font-medium text-muted-foreground">{entry.name}</span>
              </Tooltip>
              {/*
                **The attribution, while the message waits — #1110.**

                A queued message is the one piece of a turn that is on screen *before* it is a turn, so
                without this the strip draws a plugin's words under the person's name for as long as the
                session stays busy. For a plugin's send that is not a window but the ordinary case: the
                GUI always asks the daemon to queue, so this is what a plugin's message normally looks
                like first. The stamp is the same client claim the transcript already renders, and the
                wording is the same string, so a reader sees one attribution rather than two spellings
                of it — "reported by", because the daemon cannot verify it.
              */}
              {entry.replyCommandRunId === undefined ? null : <span className="shrink-0 text-2xs text-muted-foreground">{t("misc.replyCommand.queuedResult")}</span>}
              {entry.pluginOrigin === undefined ? null : (
                <Tooltip label={entry.pluginOrigin.pluginId} anchorClassName="min-w-0 max-w-[40%] shrink-0">
                  <span className="min-w-0 truncate text-2xs text-muted-foreground">
                    {t("session.transcript.composedByPlugin", { plugin: entry.pluginOrigin.name ?? entry.pluginOrigin.pluginId })}
                  </span>
                </Tooltip>
              )}
              {/* Untrusted: somebody typed it. Rendered as text, collapsed and clipped (expandable below). */}
              {!expanded ? (
                <span className="min-w-0 flex-1 truncate text-foreground">{preview}</span>
              ) : (
                <span className="min-w-0 flex-1" />
              )}
              {truncated ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  aria-expanded={expanded}
                  className="shrink-0 text-muted-foreground"
                  onClick={() => toggleExpanded(entry.id, entry.text)}
                >
                  {expanded ? t("session.queue.showLess") : t("session.queue.showMore")}
                </Button>
              ) : null}
              {entry.steering === true ? (
                <span className="shrink-0 rounded-sm border border-border px-1 text-2xs text-muted-foreground">
                  {t("session.queue.steering")}
                </span>
              ) : null}
              {/*
                **The two steer controls (#1443)**, on your own entries only, while a turn runs and the
                agent can steer. A waiting message offers 立即引导; one the agent holds unread offers
                等这一轮结束再发. Neither appears otherwise, so an agent that cannot steer shows the queue
                as it always did.
              */}
              {writable && entry.userId === userId && busy && canSteer && entry.steering !== true && onSteer !== undefined ? (
                <Button type="button" size="xs" variant="outline" className="shrink-0" onClick={() => onSteer(entry.id)}>
                  {t("session.queue.steerNow")}
                </Button>
              ) : null}
              {writable && entry.userId === userId && entry.steering === true && onDefer !== undefined ? (
                <Button type="button" size="xs" variant="ghost" className="shrink-0" onClick={() => onDefer(entry.id)}>
                  {t("session.queue.defer")}
                </Button>
              ) : null}
              {writable && entry.userId === userId ? (
                <Tooltip label={t("session.queue.removeAria")}><button
                  type="button"
                  aria-label={t("session.queue.removeAria")}
                  className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground ${FOCUS_RING}`}
                  onClick={() => onRemove(entry.id)}
                >
                  <X className="h-3 w-3" aria-hidden />
                </button></Tooltip>
              ) : null}
            </div>
            {expanded ? (
              <p className="whitespace-pre-wrap break-words rounded-sm bg-background/60 px-2 py-1 text-xs text-foreground">
                {entry.text}
              </p>
            ) : null}
          </li>
          );
        })}
      </ul>
      <p className="mt-1 text-xs text-muted-foreground">
        {entries.some((entry) => entry.steering === true) ? t("session.queue.explainSteer") : t("session.queue.explain")}
      </p>
    </section>
  );
}
