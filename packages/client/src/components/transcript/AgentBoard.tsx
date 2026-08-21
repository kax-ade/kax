import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { SessionEventMsg } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import { agentBoard, planProgress, PLAN_MARK, type SubagentRow } from "./board.js";

/**
 * The plan and the sub-agents, in one collapsible strip above the activity line.
 *
 * Collapsed to a single line by default — `▸ Plan 3/7 · 2 agents running` — because the common
 * session has no plan at all and the ones that do are usually being watched, not studied. Expanding
 * shows the checklist and then one row per delegation.
 *
 * Renders `null` with no plan **and** no sub-agents, so an ordinary session gains no chrome, and it
 * stays up once the session goes idle: a finished checklist is the summary of what just happened,
 * which is the most useful thing the strip can hold when nothing is moving.
 *
 * Collapse state is component state keyed by nothing but this instance's lifetime. Not persisted:
 * a board that reopens collapsed after a reload is a much smaller surprise than a settings
 * migration, and `sessionId` is in the key of the pane above it, so switching sessions already
 * gives each one its own.
 */
export function AgentBoard({ events }: { events: readonly SessionEventMsg[] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  // Same memo bargain as `ActivityLine`: `insertBySeq` returns the same array when nothing changed.
  const board = useMemo(() => agentBoard(events), [events]);

  const plan = board.plan;
  const running = board.subagents.filter((row) => row.status === "running").length;
  if (plan === undefined && board.subagents.length === 0) return null;

  const progress = plan === undefined ? undefined : planProgress(plan);
  const summary = [
    progress === undefined
      ? t("session.agent.boardNoPlan")
      : progress.total === 0
        ? t("session.agent.boardPlanCleared")
        : t("session.agent.boardPlan", { done: progress.done, total: progress.total }),
    board.subagents.length === 0
      ? undefined
      : running > 0
        ? t("session.agent.boardAgentsRunning", { count: running })
        : t("session.agent.boardAgentsDone", { count: board.subagents.length }),
  ]
    .filter((part) => part !== undefined)
    .join(" · ");

  const Chevron = open ? ChevronDown : ChevronRight;

  return (
    <div
      data-testid="agent-board"
      aria-label={t("session.agent.boardAria")}
      className="mx-2 mb-1 rounded-md border border-border text-xs"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-label={open ? t("session.agent.boardCollapse") : t("session.agent.boardExpand")}
        onClick={() => setOpen((was) => !was)}
        className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-muted-foreground hover:text-foreground"
      >
        <Chevron aria-hidden className="size-3.5 shrink-0" />
        <span className="truncate">{summary}</span>
      </button>
      {open ? (
        <div className="border-t border-border px-2 py-1">
          {plan && plan.length > 0 ? (
            <ul role="list" className="font-mono">
              {plan.map((entry, index) => (
                // Index-keyed on purpose: a plan is a *replacement* on the wire (protocol
                // `PlanData`) with no stable id per entry, so position is the only identity there
                // is, and the list is re-read whole every time it changes.
                <li key={index} className="flex gap-1.5 py-0.5">
                  <span aria-hidden className="shrink-0 text-muted-foreground">
                    [{PLAN_MARK[entry.status] ?? "?"}]
                  </span>
                  <span className={entry.status === "completed" ? "text-muted-foreground line-through" : undefined}>
                    {entry.content}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          {board.subagents.length > 0 ? (
            <ul role="list" className={plan && plan.length > 0 ? "mt-1 border-t border-border pt-1" : undefined}>
              {board.subagents.map((row) => (
                <SubagentLine key={row.toolCallId} row={row} />
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function SubagentLine({ row }: { row: SubagentRow }) {
  const t = useT();
  const status =
    row.status === "running"
      ? t("session.agent.agentRunning")
      : row.status === "failed"
        ? t("session.agent.agentFailed")
        : t("session.agent.agentDone");
  return (
    <li className="flex items-center gap-2 py-0.5">
      {/* The label is `input.description` — model output. Text, never markup, never a path. */}
      <span className="truncate">{row.label}</span>
      <span
        className={`ml-auto shrink-0 ${row.status === "failed" ? "text-destructive" : "text-muted-foreground"}`}
      >
        {status}
      </span>
    </li>
  );
}
