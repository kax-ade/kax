import { useMemo } from "react";
import { CircleCheckBig, Pause, Play, Repeat, Square } from "lucide-react";
import type { SessionEventMsg } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import { automationOf, cadenceKey, isControllable, isTerminal, type LoopRow } from "./automation.js";
import { FOCUS_RING } from "../ui/focus.js";

/**
 * Standing automation, one line per concern, directly above the composer.
 *
 * Sits above {@link AgentBoard} rather than inside it, which was a decision: the plan is the *agent's*
 * checklist and this is a *standing instruction to the session*, and a reader who cannot tell them
 * apart will read a revised todo list as the goal changing. Two rows costs one line of chrome and
 * keeps the two sources honest.
 *
 * Renders `null` with no automation, so an ordinary session gains nothing.
 */
export function AutomationStrip({
  events,
  onPause,
  onResume,
  onStop,
}: {
  events: readonly SessionEventMsg[];
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
}) {
  // Same memo bargain as `AgentBoard`: `insertBySeq` returns the same array when nothing changed.
  const automation = useMemo(() => automationOf(events), [events]);
  if (automation.loop === undefined) return null;
  return (
    <div data-testid="automation-strip" className="mx-2 mb-1 text-xs">
      <LoopLine row={automation.loop} onPause={onPause} onResume={onResume} onStop={onStop} />
    </div>
  );
}

function LoopLine({
  row,
  onPause,
  onResume,
  onStop,
}: {
  row: LoopRow;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
}) {
  const t = useT();
  const terminal = isTerminal(row);
  const controllable = isControllable(row) && !terminal;
  const paused = row.status === "paused";

  // The period as a *cadence*, which is not the same shape as an elapsed span -- see `cadenceKey`.
  // Switched rather than spread, because `t` is typed on its key *literal* and each key takes its
  // own variables — passing a widened `string` here would give up exactly the checking that catches
  // a key renamed in one catalog and not the other.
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

  return (
    <div
      role="note"
      aria-label={t("session.automation.loopAria")}
      // Wraps: cadence, attribution and controls all refuse to shrink, so on a narrow pane a single
      // row pushed the controls out of the strip.
      className="flex flex-wrap items-center gap-x-1.5 gap-y-1 rounded-md border border-border px-2 py-1"
    >
      <Icon aria-hidden className={`size-3.5 shrink-0 ${paused ? "text-muted-foreground" : ""}`} />
      <span className="shrink-0 font-medium">{t("session.automation.loop")}</span>
      <span className="shrink-0 text-muted-foreground">{facts}</span>
      {/* Model or user text. Rendered as text, and truncated by the derivation, never as markup. */}
      <span className="min-w-0 flex-1 truncate text-muted-foreground">— {row.prompt}</span>
      {row.setBy === undefined ? null : (
        <span className="min-w-0 max-w-full text-muted-foreground [overflow-wrap:anywhere]">
          {t("session.automation.setBy", { who: row.setBy })}
        </span>
      )}
      {controllable ? (
        <span className="ml-auto flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={paused ? onResume : onPause}
            aria-label={paused ? t("session.automation.resume") : t("session.automation.pause")}
            className={`flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground ${FOCUS_RING}`}
          >
            {paused ? (
              <Play aria-hidden className="size-3.5" />
            ) : (
              <Pause aria-hidden className="size-3.5" />
            )}
          </button>
          <button
            type="button"
            onClick={onStop}
            aria-label={t("session.automation.stop")}
            className={`flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground ${FOCUS_RING}`}
          >
            <Square aria-hidden className="size-3.5" />
          </button>
        </span>
      ) : null}
    </div>
  );
}
