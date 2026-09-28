/**
 * "Subagents (N)": every subagent a turn started, listed after the turn, with a way to open each one.
 *
 * A section of the per-turn summary (`TurnSummary.tsx`), and it shows every subagent, finished or
 * not: the one that failed is the one a reader most needs to open, and a running one says the turn's
 * work is not over although the parent has stopped talking. The rows come from
 * `useSessionSubagents`, the same list the Summary card and a subagent tab's header read, so the
 * three cannot disagree about a status.
 *
 * A card, like every per-turn section (`docs/design-system.md`, "Per-turn summary").
 */

import { useId, useState } from "react";
import { Bot, ChevronDown, ChevronUp } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { useClock } from "../../hooks/useClock.js";
import { useOpenSubagentInPanel, useSessionSubagents, useSubagentTurnIndex, type SessionSubagent } from "../../hooks/useSessionSubagents.js";
import { cn } from "../../lib/utils.js";
import { truncateForTooltip } from "../../lib/tooltip.js";
import { FOCUS_RING_INSET, FOCUS_RING_ROW } from "../ui/focus.js";
import { formatElapsed } from "./elapsed.js";
import { subagentDurationMs, type SubagentRunStatus } from "./subagents.js";
import type { TurnSummarySectionProps } from "./TurnSummary.js";

/**
 * The subagents this round ran: those whose spawn call is one of the round's own calls, **or** whose
 * turn began when the round's prompt was sent. The second half is what keeps a long turn's list
 * whole when its early spawn calls have scrolled out of the transcript window.
 */
export function roundSubagents(
  all: readonly SessionSubagent[],
  round: { subagentCallIds: readonly string[]; startedAt: string | undefined; promptId: string | undefined },
): SessionSubagent[] {
  if (all.length === 0) return [];
  const ids = new Set(round.subagentCallIds);
  const stamp = round.promptId === undefined ? undefined : round.startedAt;
  return all.filter((run) => ids.has(run.toolCallId) || (stamp !== undefined && run.turnStartedAt === stamp));
}

export function TurnSubagentsSection({ round, sessionId }: TurnSummarySectionProps) {
  // Nearly every round delegated nothing. Decide that from the parent's transcript alone, before
  // subscribing to the roster and every child's transcript.
  const index = useSubagentTurnIndex(sessionId);
  const stamp = round.promptId === undefined ? undefined : round.startedAt;
  const delegated = round.subagentCallIds.some((id) => index.calls.has(id)) || (stamp !== undefined && index.turns.has(stamp));
  if (!delegated) return null;
  return <TurnSubagents sessionId={sessionId} round={round} />;
}

function TurnSubagents({ sessionId, round }: { sessionId: string; round: TurnSummarySectionProps["round"] }) {
  const all = useSessionSubagents(sessionId);
  const runs = roundSubagents(all, round);
  if (runs.length === 0) return null;
  return <SubagentList parentSessionId={sessionId} runs={runs} />;
}

/**
 * The list itself, separate so a test or a scenario can hand it rows directly.
 *
 * A card like the edited-files one beside it (`components/diff/TurnEditsCard.tsx`, the rule in
 * `docs/design-system.md` "Per-turn summary"): a title row, the rows under a divider, and the
 * collapse control along the bottom. Open by default up to five rows, since a turn that fanned out
 * wider is read by its count first.
 */
export function SubagentList({ parentSessionId, runs }: { parentSessionId: string; runs: readonly SessionSubagent[] }) {
  const t = useT();
  const [open, setOpen] = useState(runs.length <= OPEN_UP_TO);
  const listId = useId();
  const open_ = useOpenSubagentInPanel(parentSessionId);
  const counts = statusCounts(runs, t);
  return (
    <section
      data-turn-summary-section="subagents"
      aria-label={t("session.subagents.turnAria")}
      className="overflow-hidden rounded-md border border-border bg-card text-sm"
    >
      <div className="flex items-center gap-3 px-3 py-2">
        <Bot aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="font-medium">{t("session.subagents.turnHeading", { count: runs.length })}</div>
          <div className="text-xs text-muted-foreground">{counts}</div>
        </div>
      </div>
      {open ? (
        <ul id={listId} role="list" className="border-t border-divider py-1 text-xs">
          {runs.map((run) => (
            <SubagentListRow key={run.toolCallId} run={run} onOpen={open_} />
          ))}
        </ul>
      ) : null}
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        data-turn-subagents-toggle=""
        onClick={() => setOpen((was) => !was)}
        className={cn(
          "flex w-full items-center gap-1 border-t border-divider px-3 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground",
          FOCUS_RING_INSET,
        )}
      >
        {open ? t("session.subagents.turnCollapse") : t("session.subagents.turnExpand", { count: runs.length })}
        {open ? <ChevronUp aria-hidden className="h-3.5 w-3.5" /> : <ChevronDown aria-hidden className="h-3.5 w-3.5" />}
      </button>
    </section>
  );
}

/** Rows shown open by default; a wider fan-out starts collapsed to its title. */
const OPEN_UP_TO = 5;

/** "2 completed · 1 failed", in status order, leaving out the statuses no run has. */
function statusCounts(runs: readonly SessionSubagent[], t: ReturnType<typeof useT>): string {
  const order: SubagentRunStatus[] = ["running", "completed", "failed", "cancelled"];
  return order
    .map((status) => [status, runs.filter((run) => run.status === status).length] as const)
    .filter(([, count]) => count > 0)
    .map(([status, count]) => `${count} ${statusWord(status, t)}`)
    .join(" · ");
}

function statusWord(status: SubagentRunStatus, t: ReturnType<typeof useT>): string {
  switch (status) {
    case "running":
      return t("session.subagents.statusRunning");
    case "completed":
      return t("session.subagents.statusCompleted");
    case "failed":
      return t("session.subagents.statusError");
    case "cancelled":
      return t("session.subagents.statusCancelled");
  }
}

function StatusDot({ status }: { status: SubagentRunStatus }) {
  return (
    <span
      aria-hidden
      className={cn(
        "h-1.5 w-1.5 shrink-0 rounded-full",
        status === "running"
          ? "animate-pulse bg-muted-foreground motion-reduce:animate-none"
          : status === "failed"
            ? "bg-destructive"
            : status === "cancelled"
              ? "bg-warn"
              : "bg-ok",
      )}
    />
  );
}

/** A running row's elapsed time ticks; a finished one's is fixed and needs no clock. */
function Duration({ run }: { run: SessionSubagent }) {
  if (run.endedAt !== undefined) return <FixedDuration run={run} />;
  // Over, with no end the data can name: no duration rather than a clock that never stops.
  return run.status === "running" ? <LiveDuration run={run} /> : null;
}

function FixedDuration({ run }: { run: SessionSubagent }) {
  const t = useT();
  const ms = subagentDurationMs(run);
  return ms === undefined ? null : <>{formatElapsed(ms, t)}</>;
}

function LiveDuration({ run }: { run: SessionSubagent }) {
  const t = useT();
  const now = useClock(1_000);
  const ms = subagentDurationMs(run, now);
  return ms === undefined ? null : <>{formatElapsed(ms, t)}</>;
}

export function SubagentListRow({ run, onOpen }: { run: SessionSubagent; onOpen: (sessionId: string) => boolean }) {
  const t = useT();
  const status = statusWord(run.status, t);
  const sessionId = run.sessionId;
  return (
    <li
      data-subagent-row={run.toolCallId}
      data-subagent-status={run.status}
      className="flex min-w-0 items-center gap-2 px-3 py-1"
    >
      <StatusDot status={run.status} />
      <span className="sr-only">{status}</span>
      {/* Model output, all of it: text, never markup. */}
      <span className="shrink-0 font-medium text-foreground">{run.name}</span>
      <span className="min-w-0 flex-1 truncate text-muted-foreground" title={truncateForTooltip(run.prompt ?? run.description)}>
        {run.description}
      </span>
      <span
        aria-hidden
        className={cn("shrink-0", run.status === "failed" ? "text-destructive" : "text-muted-foreground")}
      >
        {status}
      </span>
      <span className="shrink-0 tabular-nums text-muted-foreground">
        <Duration run={run} />
      </span>
      {sessionId === undefined ? (
        // No child session yet: discovery has not adopted the transcript (or never will, for a call
        // that failed before the child started). Nothing to open, and the row says so on hover.
        <span className="shrink-0 text-muted-foreground/60" title={t("session.subagents.notFound")}>
          {t("session.subagents.openInPanel")}
        </span>
      ) : (
        <button
          type="button"
          data-testid="turn-subagent-open"
          data-session-id={sessionId}
          aria-label={truncateForTooltip(t("session.subagents.openInPanelAria", { title: run.description }))}
          onClick={() => onOpen(sessionId)}
          className={`shrink-0 rounded-sm text-foreground underline-offset-2 hover:underline ${FOCUS_RING_ROW}`}
        >
          {t("session.subagents.openInPanel")}
        </button>
      )}
    </li>
  );
}
