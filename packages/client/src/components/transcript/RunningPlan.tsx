/**
 * The agent's current plan with its steps, shown inline at the foot of the transcript while a turn
 * is running — matching Antigravity CLI's live checklist view.
 *
 * Lives in `TranscriptThread`'s `activity` slot alongside `WaitingAgents`, `BackgroundTasks`, and
 * `ActivityLine`, so the reader's eye stays at the bottom of the conversation while work is in
 * flight (regardless of whether the top-right Summary card is open or in narrow mode). Once the
 * turn settles (`active === false`), this row disappears and the full checklist remains in the
 * Summary card.
 *
 * Uses the same status icons, current-step highlight, and screen-reader status words as the
 * Summary card's `PlanSection` so both surfaces speak one visual language.
 */

import { useId, useMemo, useState } from "react";
import { Circle, CircleCheck, CircleDot, ListTodo } from "lucide-react";
import type { SessionEventMsg } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { FOCUS_RING_ROW } from "../ui/focus.js";
import { DisclosureBody } from "../ui/DisclosureBody.js";
import { useAnchoredToggle } from "./useAnchoredToggle.js";
import { planProgress, runningPlan } from "./board.js";

/** `BackgroundTasks`'s measure, so the activity rows line up in the agent's column. */
const BAND_MEASURE = "w-full max-w-full px-1";

export function RunningPlan({
  events,
  active,
}: {
  events: readonly SessionEventMsg[];
  /** True while the newest turn is still open (`roundOpen` in `SessionPanel`). */
  active: boolean;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(true);
  const bodyId = useId();
  const anchor = useAnchoredToggle<HTMLButtonElement>();
  const plan = useMemo(() => (active ? runningPlan(events) : undefined), [active, events]);

  if (plan === undefined) return null;

  const { done, total } = planProgress(plan);
  // Highlight the first in-progress step so the eye has one place to land, matching `PlanSection`.
  const currentIndex = plan.findIndex((entry) => entry.status === "in_progress");
  const currentStep = currentIndex === -1 ? undefined : plan[currentIndex];
  const heading = t("session.agent.boardPlan", { done, total });

  return (
    <div
      data-testid="running-plan"
      data-plan-count={total}
      data-plan-done={done}
      className={cn(BAND_MEASURE, "mt-4 overflow-hidden text-xs leading-relaxed")}
    >
      <button
        type="button"
        ref={anchor.ref}
        data-testid="running-plan-toggle"
        aria-expanded={expanded}
        aria-controls={expanded ? bodyId : undefined}
        onClick={() => anchor.hold(() => setExpanded((was) => !was))}
        className={cn("flex w-full min-w-0 items-center gap-1.5 rounded-sm text-left", FOCUS_RING_ROW)}
      >
        <ListTodo aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="shrink-0 font-medium tabular-nums text-muted-foreground">{heading}</span>
        {/*
          When collapsed, surface the active step inline so the reader still sees what the agent is
          currently working on without reopening the full list.
        */}
        {!expanded && currentStep !== undefined ? (
          <>
            <span aria-hidden className="shrink-0 text-muted-foreground opacity-60">
              {"·"}
            </span>
            <span data-testid="running-plan-current" className="min-w-0 truncate text-foreground">
              {currentStep.content}
            </span>
          </>
        ) : null}
        {/*
          Polite live region: the transcript viewport sets `aria-live="off"` to prevent per-token
          flooding, so an explicit polite region announces plan progress changes cleanly.
        */}
        <span aria-live="polite" aria-atomic className="sr-only">
          {heading}
        </span>
        <span aria-hidden className="shrink-0 text-muted-foreground opacity-60">
          {expanded ? "▾" : "▸"}
        </span>
      </button>
      <DisclosureBody id={bodyId} open={expanded}>
        <ol
          role="list"
          data-testid="running-plan-list"
          className="ml-[6px] mt-1 space-y-0.5 border-l border-border/60 pl-2.5"
        >
          {plan.map((entry, index) => {
            const isCurrent = index === currentIndex;
            const Mark =
              entry.status === "completed"
                ? CircleCheck
                : isCurrent || entry.status === "in_progress"
                  ? CircleDot
                  : Circle;
            return (
              // Index-keyed: a plan is a replacement with no entry identity (protocol `PlanData`).
              <li
                key={index}
                data-testid="running-plan-item"
                data-status={entry.status}
                {...(isCurrent ? { "aria-current": "step" as const } : {})}
                className={cn(
                  "flex items-start gap-2 rounded-sm px-1.5 py-0.5",
                  isCurrent && "bg-accent font-medium text-foreground",
                  entry.status === "completed" && "text-muted-foreground line-through",
                )}
              >
                <Mark
                  aria-hidden
                  className={cn(
                    "mt-0.5 size-3.5 shrink-0",
                    isCurrent
                      ? "text-primary-ink motion-safe:animate-pulse"
                      : "text-muted-foreground",
                  )}
                />
                <span className="sr-only">{planStatusWord(entry.status, t)}</span>
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{entry.content}</span>
                {isCurrent ? <span className="sr-only">{t("summary.plan.current")}</span> : null}
              </li>
            );
          })}
        </ol>
      </DisclosureBody>
    </div>
  );
}

/** A plan step's state in words, matching `SummaryCard.tsx`'s `planStatusWord`. */
function planStatusWord(status: string, t: ReturnType<typeof useT>): string {
  if (status === "completed") return t("session.agent.planTaskDone");
  if (status === "in_progress") return t("session.agent.planTaskRunning");
  if (status === "pending") return t("session.agent.planTaskPending");
  return t("session.agent.planTaskUnknown");
}
