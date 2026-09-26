import { useEffect, useMemo, useState } from "react";
import type { SessionEventMsg } from "@cadre/protocol";
import type { TFunction } from "i18next";
import { useT, type MessageKey } from "../../i18n/index.js";
import { useController } from "../../react/context.js";
import { FOCUS_RING } from "../ui/focus.js";
import { sessionActivity, type ActivityVerb, type SessionActivity } from "./activity.js";

/**
 * The one line at the foot of the transcript that says what the agent is doing.
 *
 * Between "you pressed send" and "the answer appeared" a CADRE pane looked *identical* to an idle
 * one — the transcript is append-only, so nothing moved until a whole block landed, and there was
 * no way at all to stop a turn that had gone wrong. This is the line Claude Code and Codex both
 * show: verb, target, elapsed, and a way out.
 *
 * **It is the transcript's last row, not a strip above the composer** - `TranscriptThread`'s
 * `activity` slot renders it inside the scroll box, after the last message. It was pinned to the
 * bottom of the pane for one release, and pinned is the wrong place: a reply belongs under the
 * message that asked for it. In the thread it appears directly beneath the user's own bubble, which
 * is where the eye already is after pressing send, and it scrolls with the conversation instead of
 * sitting in a band the reader has to look away to check. The cost is that the interrupt can be
 * scrolled out of view; Esc is unaffected, and the viewport auto-scrolls to the end when a turn
 * begins, so the control is on screen exactly when a reader is watching the turn they might want
 * to stop.
 *
 * Three decisions worth stating, because each had a tempting alternative:
 *
 * - **One CSS-animated glyph, not braille frames.** The chosen mock spun `⠋⠙⠹…`, which needs an
 *   80 ms timer and a re-render per frame for the whole time an agent is working. A `✻` that pulses
 *   via `animate-pulse` says the same thing, costs nothing, and gets `motion-reduce:animate-none`
 *   for free. Flagging the substitution rather than making it quietly.
 * - **The seconds are outside the live region.** They tick once a second, and a live region that
 *   contains them makes a screen reader announce a number every second — which is not a status
 *   update, it is a denial of service on the reader. The region carries the verb and the target.
 * - **The Esc binding *is* the button.** Something clickable has to carry the interrupt - a
 *   keyboard-only one is an affordance no pointer user can discover and no screen reader announces -
 *   but for one release that meant a filled `Stop` pill *and* a grey `esc to interrupt` beside it,
 *   which is one action written twice. So the hint became the control: a plain-text button reading
 *   `esc to interrupt`, no fill, in the row's own grey. Claude Code says it once and so does this.
 *
 * **No fill, and the model's own words on it.** This was a `bg-accent` pill reading `Thinking…`,
 * which is a widget where Claude Code puts a quiet grey line, and which said nothing the spinner
 * beside it had not already said. So: no background, and `activity.thought` - the newest line of the
 * reasoning, already collapsed and clipped by `activity.ts` - shown *in place of* the translated verb
 * whenever there is one. That is model output on a line of chrome, hence `truncate` beside `min-w-0`:
 * without the second the first does nothing, and a long thought pushes the interrupt off the right
 * edge instead of ending in an ellipsis.
 *
 * **The thought is shown, not announced**, which is the second decision above applied to a faster
 * signal than the clock. A streamed thought changes on every chunk, so a live region carrying it
 * would read half-words aloud several times a second and drown out everything else the reader was
 * doing. So the region keeps announcing the *verb* - `Thinking…`, said once - and the visible line
 * is a separate `aria-hidden` span. Nothing is lost to a reader who wants the words: the same run
 * lands in the transcript above as a `Thinking` block they can read at their own pace.
 *
 * Renders `null` when the session is idle, so a pane with nothing happening is byte-identical to
 * what it was before this existed.
 */
export function ActivityLine({
  sessionId,
  events,
  canStop,
}: {
  sessionId: string;
  events: readonly SessionEventMsg[];
  /** False for an observer, and for a session the daemon would refuse to interrupt anyway. */
  canStop: boolean;
}) {
  const t = useT();
  const controller = useController();
  // Memoized on the array identity `insertBySeq` already guarantees: an ingest that changed nothing
  // hands back the same array, so this recomputes only when the transcript actually moved.
  const activity = useMemo(() => sessionActivity(events), [events]);
  const elapsed = useElapsed(activity.kind === "idle" ? undefined : activity.since);

  if (activity.kind === "idle") return null;
  const phrase = activity.kind === "requires_action" ? t("session.agent.waiting") : describeActivity(t, activity);
  const thought = activity.kind === "running" ? activity.thought : undefined;

  return (
    <div
      data-testid="agent-activity"
      /*
        No `mx`/`px` of its own any more: it is inside the viewport now, which already pads the
        column, and a margin here would inset the line from the messages it belongs to. `mt-4` is
        the gap `AssistantMessage` uses, so the line sits off the last turn by the same distance one
        turn sits off another.
      */
      className="mt-4 flex w-full min-w-0 items-center gap-2 text-xs text-muted-foreground"
    >
      {activity.kind === "running" ? (
        <span aria-hidden className="shrink-0 animate-pulse leading-none motion-reduce:animate-none">
          {"✻"}
        </span>
      ) : null}
      {/*
        The live region is this span and nothing else. `aria-live="polite"` rather than `assertive`:
        a verb changing from Reading to Editing is worth knowing and never worth cutting off the
        sentence a reader is in the middle of. It carries the verb even when a thought is on screen -
        see the header - and goes `sr-only` rather than away, because a region removed from the tree
        is a region that announces nothing when the verb next changes.

        The *explicit* attribute is load-bearing now that this row is inside the transcript, and was
        not before: the viewport is `role="log"` with `aria-live="off"`, deliberately (streaming
        output through a live region is a per-token flood), and `aria-live` applies to a subtree. An
        explicit value on a descendant wins for its own subtree, which is what keeps this span
        speaking - so relying on `role="status"`'s implicit politeness here would be relying on the
        thing the ancestor has just turned off.
      */}
      <span
        role="status"
        aria-live="polite"
        aria-label={t("session.agent.activityAria")}
        className={thought === undefined ? "truncate" : "sr-only"}
      >
        {phrase}
      </span>
      {thought === undefined ? null : (
        <span aria-hidden className="truncate">
          {thought}
        </span>
      )}
      {/*
        The tail of the sentence, and *where* it sits is the change: it follows the text instead of
        being pushed to the far side of the pane. `ml-auto` used to live on the elapsed span, which
        pinned both it and the button to the right edge - so on a wide window the interrupt sat an
        inch of empty grey away from the verb it interrupts, in the corner the eye is least likely
        to be in. Claude Code writes the whole row as one phrase, `✻ Working… (esc to interrupt ·
        12s)`; without `ml-auto` these shrink up against the thought and read the same way.

        The accessible name is the visible text *and then* the action - `esc to interrupt, stop the
        agent`. Naming only the action would be better prose and a WCAG 2.5.3 failure: the visible
        label has to appear in the accessible name, or a speech-input user saying the words they can
        see activates nothing. Naming only the key would leave a screen-reader user told which key to
        press and never what the control does. So both, hint first, joined in the catalog because the
        comma between them is punctuation.

        The seconds stay last. They are the one part that changes width - `9s` to `10s` to `1:05` -
        and anything after them would be a click target that slides sideways while it is aimed at.

        `py-1 -my-1` and no horizontal padding: a line of `text-xs` is a 16px-tall target, which is
        under the 24px WCAG 2.2 asks for even though inline text is excepted from that rule. The
        padding buys the height, the negative margin keeps it out of the row's own height, and
        neither touches the horizontal rhythm the `gap-2` sets for everything else on the line.
      */}
      {canStop ? (
        <>
          <button
            type="button"
            aria-label={t("session.agent.stopAria", { hint: t("session.agent.stopHint") })}
            className={
              "-my-1 shrink-0 rounded py-1 underline-offset-2 hover:text-foreground hover:underline"
              + ` focus-visible:text-foreground focus-visible:underline ${FOCUS_RING}`
            }
            onClick={() => controller.interrupt(sessionId)}
          >
            {t("session.agent.stopHint")}
          </button>
          <span aria-hidden className="shrink-0 opacity-60">
            {"·"}
          </span>
        </>
      ) : null}
      <span aria-hidden className="shrink-0 tabular-nums">
        {elapsed}
      </span>
    </div>
  );
}

/** The i18n key for each verb, in its with-target and bare forms. See the catalog for why both. */
// `as const satisfies` rather than a plain annotation: the values have to stay literal for `t` to
// accept them, and `satisfies` still catches a key that names nothing. See `i18n/index.ts`.
const VERB_KEYS = {
  reading: { with: "session.agent.reading", bare: "session.agent.readingBare" },
  editing: { with: "session.agent.editing", bare: "session.agent.editingBare" },
  writing: { with: "session.agent.writing", bare: "session.agent.writingBare" },
  running: { with: "session.agent.running", bare: "session.agent.runningBare" },
  searching: { with: "session.agent.searching", bare: "session.agent.searchingBare" },
  fetching: { with: "session.agent.fetching", bare: "session.agent.fetchingBare" },
  delegating: { with: "session.agent.delegating", bare: "session.agent.delegatingBare" },
  planning: { with: "session.agent.planning", bare: "session.agent.planning" },
  thinking: { with: "session.agent.thinking", bare: "session.agent.thinking" },
  working: { with: "session.agent.working", bare: "session.agent.working" },
} as const satisfies Record<ActivityVerb, { with: MessageKey; bare: MessageKey }>;

/** The translated verb, and only that: the thought is rendered beside it, never through here. */
export function describeActivity(t: TFunction, activity: SessionActivity): string {
  if (activity.kind !== "running") return "";
  const keys = VERB_KEYS[activity.verb];
  return activity.target === undefined ? t(keys.bare) : t(keys.with, { target: activity.target });
}

/**
 * How long the turn has been going, re-read once a second.
 *
 * One interval, mounted only while there is something to count, and cleared the moment there is
 * not — the failure this guards against is a pane left counting a session nobody is looking at.
 * `mm:ss` past a minute, because "312s" is a number a reader has to divide.
 */
function useElapsed(since: string | undefined): string {
  const start = since === undefined ? undefined : Date.parse(since);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (start === undefined || Number.isNaN(start)) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [start]);
  if (start === undefined || Number.isNaN(start)) return "";
  // Clamped at zero: a daemon whose clock is a second ahead of the viewer's would otherwise count
  // backwards from "-1s", which reads as a bug in the strip rather than as clock skew.
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
