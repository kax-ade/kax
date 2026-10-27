/**
 * The session's standing automation, as the Summary card's `Loop` section (#1063).
 *
 * # Where it is drawn, and why that moved
 *
 * It sits in the **Summary card** now — the owner's words were "remove the frame of subagents and
 * goals and put everything in the right-top small panel", and the bordered strip above the composer
 * was the last frame outside it. `SessionPanel` used to render `AutomationStrip` in its dock; it
 * renders nothing there now, and this module is what the card draws instead.
 *
 * It sat above the composer because of a decision worth keeping even now that the position is gone:
 * the plan is the *agent's* checklist and this is a *standing instruction to the session*, and a
 * reader who cannot tell them apart reads a revised todo list as the goal changing. That is why the
 * card's section order puts `loop` directly under `plan` rather than separating them — the two that
 * must not be confused are adjacent, which is the correction the two separate rows used to make.
 *
 * # Three parts, because the card's chrome owns the row
 *
 * The card's `Section` supplies the title and the fold, and puts whatever it is given in `aside` on
 * the **title row** — which is where Goals keeps its `2/5`. So the controls are their own export
 * ({@link LoopControls}) rather than living inside the facts row: put them in the body instead and
 * they wrap to a second line under a 288px card, which is what the first cut of this did.
 */

import { CircleCheckBig, Pause, Play, Repeat, Square } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { cadenceKey, isControllable, isTerminal, type LoopRow } from "./automation.js";
import { FOCUS_RING } from "../ui/focus.js";
import { Tooltip } from "../ui/tooltip.js";

/** The three ways a reader may change a loop. `cadre` owns it or these do nothing. */
export interface LoopHandlers {
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
}

/**
 * The loop's facts: its state icon, cadence, fire count, prompt and who set it.
 *
 * **It does not print the word "Loop"**, because the card's section title already does — the first
 * cut repeated it, so the section read `Loop` / `Loop every 5m · fired 4×`. The icon carries the
 * state instead (`↻` running, `⏸` paused, `✓` cleared) and the text is only what the title does not
 * say. The composer's strip needed the word because it had no title; nothing does now.
 */
export function LoopFacts({ row }: { row: LoopRow }) {
  const t = useT();
  const terminal = isTerminal(row);
  const paused = row.status === "paused";

  /*
    The period as a *cadence*, which is not the same shape as an elapsed span — see `cadenceKey`.
    Switched rather than spread, because `t` is typed on its key *literal* and each key takes its own
    variables — passing a widened `string` here would give up exactly the checking that catches a key
    renamed in one catalog and not the other.
  */
  const period = (seconds: number): string => {
    const readout = cadenceKey(seconds);
    switch (readout.key) {
      case "session.automation.durationHoursOnly":
        return t(readout.key, readout.vars);
      case "session.round.durationHours":
        return t(readout.key, readout.vars);
      case "session.automation.durationMinutesOnly":
        return t(readout.key, readout.vars);
      case "session.round.durationMinutes":
        return t(readout.key, readout.vars);
      case "session.round.durationSeconds":
        return t(readout.key, readout.vars);
    }
  };
  const cadence =
    row.mode === "interval"
      ? row.everySeconds === undefined
        ? undefined
        : t("session.automation.every", { duration: period(row.everySeconds) })
      : row.delaySeconds === undefined
        ? t("session.automation.selfPaced")
        : t("session.automation.selfPacedEvery", { duration: period(row.delaySeconds) });

  const fired =
    row.maxFires === undefined
      ? t("session.automation.fired", { count: row.fires })
      : t("session.automation.firedOf", { count: row.fires, max: row.maxFires });

  const facts = [cadence, fired].filter((part) => part !== undefined).join(" · ");
  const Icon = terminal ? CircleCheckBig : paused ? Pause : Repeat;
  /*
    The setter is folded into the same `·`-joined line rather than getting a row of its own: it is an
    attribution, and the card is 288px wide. In the strip it was a trailing span because the strip
    had the whole pane; here every character is taken from the facts it sits beside.
  */
  const line = [facts, row.setBy === undefined ? undefined : t("session.automation.setBy", { who: row.setBy })]
    .filter((part) => part !== undefined)
    .join(" · ");

  return (
    <>
      <Icon aria-hidden className={`size-3.5 shrink-0 ${paused ? "text-muted-foreground" : ""}`} />
      {/*
        **Not `shrink-0`, and that is the difference between wrapping and overflowing.** The cadence,
        the count and the attribution are one string, and a long setter name - or any of the
        translations, which run longer than the English - can exceed the card's 288px on its own.
        `shrink-0` forbids the flex item from going below its content width, so the parent's
        `flex-wrap` would move it to its own line and it would *still* run off the right edge,
        because wrapping moves a box rather than narrowing it. `min-w-0` lets flex shrink the item and
        `overflow-wrap` lets the text break inside it, which is how the strip handled the setter.
        Raised by an independent review.
      */}
      <span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">{line}</span>
      {/* Model or user text. Rendered as text, and truncated by the derivation, never as markup. */}
      <span className="min-w-0 flex-1 truncate">— {row.prompt}</span>
    </>
  );
}

/**
 * The pause/resume and stop buttons, for the **section's title row**.
 *
 * Renders nothing for a loop this client may not control: `isControllable` gates on `source` being
 * `cadre`, and a terminal loop is a summary rather than a control surface — a mirrored session's
 * vendor loop gets no buttons, because offering one that cannot work is worse than offering none.
 */
export function LoopControls({ row, onPause, onResume, onStop }: { row: LoopRow } & LoopHandlers) {
  const t = useT();
  if (!isControllable(row) || isTerminal(row)) return null;
  const paused = row.status === "paused";
  const button =
    `flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground ${FOCUS_RING}`;
  return (
    <span className="ml-auto flex shrink-0 items-center gap-0.5 [&_svg]:size-3">
      <Tooltip label={paused ? t("session.automation.resume") : t("session.automation.pause")}><button
        type="button"
        data-testid="loop-pause"
        onClick={paused ? onResume : onPause}
        aria-label={paused ? t("session.automation.resume") : t("session.automation.pause")}
        className={button}
      >
        {paused ? <Play aria-hidden /> : <Pause aria-hidden />}
      </button></Tooltip>
      <Tooltip label={t("session.automation.stop")}><button
        type="button"
        data-testid="loop-stop"
        onClick={onStop}
        aria-label={t("session.automation.stop")}
        className={button}
      >
        <Square aria-hidden />
      </button></Tooltip>
    </span>
  );
}
