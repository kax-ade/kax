/**
 * "Waiting for N background agents to finish" — see `waiting-agents.ts` for the model and where the
 * row belongs.
 *
 * The markup is the tool row's (`parts.tsx`, `ToolCall.tsx`): the same muted monospace line, the same
 * status dot, the same disclosure chevron, and the same indent under the agent's column. It starts
 * closed, like a tool row: the count is the fact, and the names are one click away.
 */

import { useId, useMemo, useState } from "react";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { truncateForTooltip } from "../../lib/tooltip.js";
import { FOCUS_RING, FOCUS_RING_ROW } from "../ui/focus.js";
import { useAnchoredToggle } from "./useAnchoredToggle.js";
import { DisclosureBody } from "../ui/DisclosureBody.js";
import { Tooltip } from "../ui/tooltip.js";
import { formatElapsed } from "./elapsed.js";
import { backgroundAgents } from "./waiting-agents.js";
import type { SubagentStatus } from "./board.js";
import type { SessionEventMsg } from "@cadre/protocol";
import { useController } from "../../react/context.js";
import { useOpenSubagentInPanel } from "../../hooks/useSessionSubagents.js";
import { useSessionState } from "../../react/context.js";
import { useShallow } from "zustand/react/shallow";
import { subagentsOf } from "../../store/subagents.js";

/**
 * The tool rows' measure, borrowed so the two line up in the same column — which since #1094 is the
 * agent's prose edge: the full width, and the paragraph's own `px-1` inside it rather than an `ml-2`.
 */
const BAND_MEASURE = "w-full max-w-full px-1";

export function WaitingAgents({
  sessionId,
  events,
  canStop,
}: {
  sessionId: string;
  events: readonly SessionEventMsg[];
  /** False for an observer, and for a session the daemon would refuse to stop an agent in anyway. */
  canStop: boolean;
}) {
  const t = useT();
  const controller = useController();
  // The transcript array's identity is what the store guarantees, so this recomputes only on a change.
  const agents = useMemo(() => backgroundAgents(events), [events]);
  // The roster join, for the one thing a report does not carry: the child's own *session* id, which
  // is what a tab opens by. Discovery names a Claude child `agent-<subagentId>` and records the
  // spawning call as its `parentToolCallId`, so either half of what the report already names finds
  // it - the same two matches `attachSubagentSessions` makes for the board.
  // `useShallow`, as the Summary card does: `subagentsOf` allocates and sorts on every call, and
  // the store compares snapshots by identity, so a bare selector re-renders this on every event of
  // every other session in the window.
  const children = useSessionState(useShallow((s) => subagentsOf(s.sessions.values(), sessionId)));
  const open = useOpenSubagentInPanel(sessionId);
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const anchor = useAnchoredToggle<HTMLButtonElement>();
  if (agents.running.length === 0) return null;
  const childSessionOf = (subagentId: string, toolCallId: string | undefined): string | undefined =>
    children.find((child) => child.sessionId === `agent-${subagentId}` || (toolCallId !== undefined && child.parentToolCallId === toolCallId))
      ?.sessionId;

  const count = agents.running.length;
  return (
    <div
      data-testid="waiting-agents"
      data-waiting-count={count}
      className={cn(BAND_MEASURE, "mt-4 overflow-hidden font-mono text-xs leading-relaxed")}
    >
      <div className="flex w-full items-start gap-1.5">
        <button
          type="button"
          ref={anchor.ref}
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={() => anchor.hold(() => setExpanded((was) => !was))}
          className={cn("flex min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left", FOCUS_RING_ROW)}
        >
          {/* The CLI's own glyph, and the same pulse the activity line uses while work is running. */}
          <span aria-hidden className="shrink-0 animate-pulse text-muted-foreground motion-reduce:animate-none">
            {"✻"}
          </span>
          <span className="min-w-0 truncate text-muted-foreground">
            {t("session.subagents.waiting", { count })}
          </span>
          {/*
            Its own polite region: the transcript's viewport is `aria-live="off"`, and this row is the
            only place a reader learns that a background agent finished. `aria-atomic` because the
            sentence is a whole fact - "2" becoming "1" is not a change to read as a diff.
          */}
          <span aria-live="polite" aria-atomic className="sr-only">
            {t("session.subagents.waiting", { count })}
          </span>
          <span aria-hidden className="shrink-0 opacity-60">
            {expanded ? "▾" : "▸"}
          </span>
        </button>
      </div>
      <DisclosureBody open={expanded}>
        <div id={bodyId} className="mt-0.5">
          <ul role="list" className="text-muted-foreground">
            {agents.all.map((agent) => (
              <li
                key={agent.subagentId}
                data-waiting-agent={agent.subagentId}
                data-waiting-status={agent.status}
                className="flex items-center gap-2 py-0.5"
              >
                <span
                  aria-hidden
                  className={cn(
                    "h-1.5 w-1.5 shrink-0 rounded-full",
                    agent.status === "running"
                      ? "animate-pulse bg-muted-foreground motion-reduce:animate-none"
                      : agent.status === "failed"
                        ? "bg-destructive"
                        : agent.status === "cancelled"
                          ? "bg-warn"
                          : "bg-ok",
                  )}
                />
                {/* The word, not only the dot's colour: a reader who cannot tell amber from red still
                    has to be able to say which agent failed. */}
                <span className={cn("shrink-0", agent.status === "failed" && "text-destructive")}>{statusWord(agent.status, t)}</span>
                {/* Every string here is model output: text, never markup. */}
                <Tooltip label={truncateForTooltip(agent.name)} anchorClassName="min-w-0 flex-1">
                  <span className="min-w-0 flex-1 truncate text-foreground">
                    {agent.name}
                  </span>
                </Tooltip>
                <span className="shrink-0 tabular-nums">
                  {agent.durationMs === undefined ? null : formatElapsed(agent.durationMs, t)}
                </span>
                {agent.tokens === undefined ? null : (
                  <span className="shrink-0 tabular-nums" data-waiting-tokens="">
                    {t("summary.subagents.tokens", { count: agent.tokens })}
                  </span>
                )}
                {agent.status === "running" && canStop && agent.canStop === true ? (
                  <button
                    type="button"
                    data-testid="waiting-agent-stop"
                    onClick={() => controller.stopSubagent(sessionId, agent.subagentId)}
                    className={cn("shrink-0 rounded-sm text-destructive hover:underline", FOCUS_RING)}
                  >
                    {t("session.subagents.stop")}
                  </button>
                ) : null}
                {(() => {
                  const childId = childSessionOf(agent.subagentId, agent.toolCallId);
                  return childId === undefined ? null : (
                    <button
                      type="button"
                      data-testid="waiting-agent-open"
                      data-session-id={childId}
                      onClick={() => open(childId)}
                      className={cn("shrink-0 rounded-sm text-foreground underline-offset-2 hover:underline", FOCUS_RING)}
                    >
                      {t("session.subagents.openInPanel")}
                    </button>
                  );
                })()}
              </li>
            ))}
          </ul>
        </div>
      </DisclosureBody>
    </div>
  );
}

function statusWord(status: SubagentStatus | "cancelled", t: ReturnType<typeof useT>): string {
  switch (status) {
    case "running":
      return t("session.subagents.statusRunning");
    case "done":
      return t("session.subagents.statusCompleted");
    case "failed":
      return t("session.subagents.statusError");
    case "cancelled":
      return t("session.subagents.statusCancelled");
  }
}
