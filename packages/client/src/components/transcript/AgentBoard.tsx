import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Terminal } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import type { SessionEventMsg } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import { useSessionState } from "../../react/context.js";
import { subagentsOf } from "../../store/subagents.js";
import { openShell, openSubagent } from "../openSubagent.js";
import {
  agentBoard,
  attachSubagentSessions,
  planProgress,
  PLAN_MARK,
  stripOwnsShellRow,
  stripOwnsSubagentRow,
  type ShellRow,
  type SubagentRow,
} from "./board.js";
import { FOCUS_RING_ROW } from "../ui/focus.js";
import { cn } from "../../lib/utils.js";
import { truncateForTooltip } from "../../lib/tooltip.js";

/**
 * The plan, the sub-agents and the background shells, in one collapsible strip above the activity
 * line.
 *
 * Collapsed to a single line by default — `▸ Plan 3/7 · 2 agents running · 1 shell running` —
 * because the common session has no plan at all and the ones that do are usually being watched, not
 * studied. Expanding shows the checklist, then one row per delegation, then one per shell.
 *
 * Renders `null` with no plan, no sub-agents **and** no shells, so an ordinary session gains no
 * chrome, and it stays up once the session goes idle: a finished checklist is the summary of what
 * just happened, which is the most useful thing the strip can hold when nothing is moving.
 *
 * A delegation whose child discovery has adopted as a session of its own is a **button**: it opens
 * the child's transcript beside this chat (`docs/superpowers/specs/2026-09-03-native-subagents-
 * design.md` §2.5). The join is `attachSubagentSessions`, keyed on the child's agent id; a row for a
 * child the roster does not hold - the mirror case before discovery has caught up - stays a line.
 * A **shell** row is always a button: its output is a file the daemon can read by `(sessionId,
 * taskId)`, so there is nothing to wait for (`2026-09-07-claude-shells-design.md` §2.6).
 *
 * Collapse state is component state keyed by nothing but this instance's lifetime. Not persisted:
 * a board that reopens collapsed after a reload is a much smaller surprise than a settings
 * migration, and `sessionId` is in the key of the pane above it, so switching sessions already
 * gives each one its own.
 */
export function AgentBoard({
  sessionId,
  events,
  onOpen = openSubagent,
  onOpenShell = openShell,
}: {
  sessionId: string;
  events: readonly SessionEventMsg[];
  onOpen?: (sessionId: string) => void | Promise<void>;
  onOpenShell?: (sessionId: string, taskId: string) => void | Promise<void>;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  // Same memo bargain as `ActivityLine`: `insertBySeq` returns the same array when nothing changed.
  const board = useMemo(() => agentBoard(events), [events]);
  const children = useSessionState(useShallow((s) => subagentsOf(s.sessions.values(), sessionId)));
  // What the strip below draws is **not** drawn here as well: see `stripOwnsSubagentRow`. The board
  // is the history of what was delegated, the strip is what is running now, and listing a running
  // child on both put the same row - and the same count - on screen twice.
  const rows = useMemo(
    () => attachSubagentSessions(board.subagents, children).filter((row) => !stripOwnsSubagentRow(row)),
    [board, children],
  );
  const shells = board.shells.filter((row) => !stripOwnsShellRow(row));

  const plan = board.plan;
  // The rows left after that filter, so the collapsed line does not state a count the strip is
  // about to state again. Only a delegation whose child the roster has not adopted can still be
  // running here; every shell that is left has finished, which is why there is no count for them.
  const running = rows.filter((row) => row.status === "running").length;
  if (plan === undefined && rows.length === 0 && shells.length === 0) return null;

  const progress = plan === undefined ? undefined : planProgress(plan);
  const summary = [
    progress === undefined
      ? t("session.agent.boardNoPlan")
      : progress.total === 0
        ? t("session.agent.boardPlanCleared")
        : t("session.agent.boardPlan", { done: progress.done, total: progress.total }),
    rows.length === 0
      ? undefined
      : running > 0
        ? t("session.agent.boardAgentsRunning", { count: running })
        : t("session.agent.boardAgentsDone", { count: rows.length }),
    shells.length === 0 ? undefined : t("session.shells.boardDone", { count: shells.length }),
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
        className={`flex w-full items-center gap-1.5 px-2 py-1 text-left text-muted-foreground hover:text-foreground ${FOCUS_RING_ROW}`}
      >
        <Chevron aria-hidden className="size-3.5 shrink-0" />
        <span className="truncate">{summary}</span>
      </button>
      {open ? (
        <div
          // Bounded, and focusable so it can be scrolled from the keyboard: the board sits outside the
          // transcript's scroller, and a long plan used to push the composer down the pane.
          tabIndex={0}
          className={`max-h-48 overflow-y-auto border-t border-border px-2 py-1 scrollbar-monaco ${FOCUS_RING_ROW}`}
        >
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
                  {/* The mark is drawn, the strike-through is styling: neither reaches a screen reader,
                      so each task says its state in words too. */}
                  <span className="sr-only">{planStatusWord(entry.status, t)}</span>
                  <span className={cn("min-w-0 flex-1 [overflow-wrap:anywhere]", entry.status === "completed" && "text-muted-foreground line-through")}>
                    {entry.content}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          {rows.length > 0 ? (
            <ul role="list" className={plan && plan.length > 0 ? "mt-1 border-t border-border pt-1" : undefined}>
              {rows.map((row) => (
                <SubagentLine key={row.toolCallId} row={row} onOpen={onOpen} />
              ))}
            </ul>
          ) : null}
          {shells.length > 0 ? (
            <ul role="list" className={(plan && plan.length > 0) || rows.length > 0 ? "mt-1 border-t border-border pt-1" : undefined}>
              {shells.map((row) => (
                <ShellLine key={row.toolCallId} sessionId={sessionId} row={row} onOpen={onOpenShell} />
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function SubagentLine({ row, onOpen }: { row: SubagentRow; onOpen: (sessionId: string) => void | Promise<void> }) {
  const t = useT();
  const status =
    row.status === "running"
      ? t("session.agent.agentRunning")
      : row.status === "failed"
        ? t("session.agent.agentFailed")
        : t("session.agent.agentDone");
  const body = (
    <>
      {/* The label is `input.description` — model output. Text, never markup, never a path. */}
      <span className="truncate">{row.label}</span>
      <span
        className={`ml-auto shrink-0 ${row.status === "failed" ? "text-destructive" : "text-muted-foreground"}`}
      >
        {status}
      </span>
    </>
  );
  if (row.sessionId === undefined) {
    return <li className="flex items-center gap-2 py-0.5">{body}</li>;
  }
  const sessionId = row.sessionId;
  return (
    <li>
      <button
        type="button"
        data-testid="agent-board-subagent"
        data-session-id={sessionId}
        title={truncateForTooltip(t("session.subagents.open", { title: row.label }))}
        onClick={() => void onOpen(sessionId)}
        className={`flex w-full items-center gap-2 rounded-sm py-0.5 text-left hover:text-foreground ${FOCUS_RING_ROW}`}
      >
        {body}
      </button>
    </li>
  );
}

/** The status word a shell row ends in, shared with the strip and the pane so the three agree. */
export function shellStatusLabel(t: ReturnType<typeof useT>, row: ShellRow): string {
  if (row.status === "running") return t("session.shells.statusRunning");
  const word = row.status === "failed" ? t("session.shells.statusFailed") : t("session.shells.statusDone");
  return row.exitCode === undefined ? word : `${word} · ${t("session.shells.exitCode", { code: row.exitCode })}`;
}

function ShellLine({
  sessionId,
  row,
  onOpen,
}: {
  sessionId: string;
  row: ShellRow;
  onOpen: (sessionId: string, taskId: string) => void | Promise<void>;
}) {
  const t = useT();
  return (
    <li>
      <button
        type="button"
        data-testid="agent-board-shell"
        data-task-id={row.taskId}
        title={truncateForTooltip(t("session.shells.open", { title: row.label }))}
        onClick={() => void onOpen(sessionId, row.taskId)}
        className={`flex w-full items-center gap-2 rounded-sm py-0.5 text-left hover:text-foreground ${FOCUS_RING_ROW}`}
      >
        <Terminal aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        {/* `input.description`, else the command's first line — model output, rendered as text. */}
        <span className="truncate">{row.label}</span>
        <span className={`ml-auto shrink-0 ${row.status === "failed" ? "text-destructive" : "text-muted-foreground"}`}>
          {shellStatusLabel(t, row)}
        </span>
      </button>
    </li>
  );
}

/** A plan task's state in words, for the reader who gets neither the mark nor the strike-through. */
function planStatusWord(status: string, t: ReturnType<typeof useT>): string {
  if (status === "completed") return t("session.agent.planTaskDone");
  if (status === "in_progress") return t("session.agent.planTaskRunning");
  if (status === "pending") return t("session.agent.planTaskPending");
  // An open enum on the wire: a status this build does not know is drawn `[?]`, and said as unknown
  // rather than guessed at.
  return t("session.agent.planTaskUnknown");
}
