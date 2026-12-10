/**
 * "Background tasks: 1 running · 1 done" — see `background-tasks.ts` for what is listed and what
 * each status means (#1387).
 *
 * The markup is `WaitingAgents`'s, which is the tool row's: the same muted monospace line, status
 * dot and disclosure chevron, so the activity slot reads as one language. It starts **open**, unlike
 * that row: the question it answers is "which one, and is it done?", and the answer is the rows.
 */

import { useEffect, useId, useMemo, useState } from "react";
import type { SessionEventMsg } from "@cadre/protocol";
import { useT, type MessageKey } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { truncateForTooltip } from "../../lib/tooltip.js";
import { FOCUS_RING_ROW } from "../ui/focus.js";
import { useSessionState } from "../../react/context.js";
import { useAnchoredToggle } from "./useAnchoredToggle.js";
import { DisclosureBody } from "../ui/DisclosureBody.js";
import { Tooltip } from "../ui/tooltip.js";
import { formatElapsed } from "./elapsed.js";
import { backgroundTasks, unsettled, type BackgroundTaskStatus } from "./background-tasks.js";
import { stalledMinutes } from "./stall.js";

/** `WaitingAgents`'s measure, so the two rows line up in the agent's column. */
const BAND_MEASURE = "w-full max-w-full px-1";

/** The order the header counts statuses in: what needs attention first. */
const STATUS_ORDER: readonly BackgroundTaskStatus[] = ["stuck", "failed", "running", "queued", "done", "cancelled"];

const STATUS_KEYS = {
  queued: "session.backgroundTasks.queued",
  running: "session.backgroundTasks.running",
  stuck: "session.backgroundTasks.stuck",
  failed: "session.backgroundTasks.failed",
  done: "session.backgroundTasks.done",
  cancelled: "session.backgroundTasks.cancelled",
} as const satisfies Record<BackgroundTaskStatus, MessageKey>;

/** The clock, re-read every second while something is unsettled; still otherwise. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function dotClass(status: BackgroundTaskStatus): string {
  switch (status) {
    case "queued":
      return "bg-muted-foreground/50";
    case "running":
      return "animate-pulse bg-muted-foreground motion-reduce:animate-none";
    case "stuck":
      return "bg-warn";
    case "failed":
      return "bg-destructive";
    case "cancelled":
      return "bg-warn";
    case "done":
      return "bg-ok";
  }
}

export function BackgroundTasks({ events }: { events: readonly SessionEventMsg[] }) {
  const t = useT();
  const stallMinutes = useSessionState((s) => s.stallMinutes);
  const [expanded, setExpanded] = useState(true);
  const bodyId = useId();
  const anchor = useAnchoredToggle<HTMLButtonElement>();
  // Whether anything is still going decides whether the clock ticks; "stuck" is then read against it.
  // The same threshold the list uses, since it decides what a message boundary drops; the clock
  // itself does not change which tasks there are, only whether a listed one reads as stuck.
  const active = useMemo(
    () => backgroundTasks(events, 0, stallMinutes * 60_000).some((task) => unsettled(task.status)),
    [events, stallMinutes],
  );
  const now = useNow(active);
  const tasks = useMemo(() => backgroundTasks(events, now, stallMinutes * 60_000), [events, now, stallMinutes]);
  if (tasks.length === 0) return null;

  const counts = new Map<BackgroundTaskStatus, number>();
  for (const task of tasks) counts.set(task.status, (counts.get(task.status) ?? 0) + 1);
  const summary = STATUS_ORDER.filter((status) => counts.has(status))
    .map((status) => t("session.backgroundTasks.count", { count: counts.get(status), status: t(STATUS_KEYS[status]) }))
    .join(" · ");
  const heading = t("session.backgroundTasks.heading", { summary });

  return (
    <div
      data-testid="background-tasks"
      data-task-count={tasks.length}
      className={cn(BAND_MEASURE, "mt-4 overflow-hidden font-mono text-xs leading-relaxed")}
    >
      <button
        type="button"
        ref={anchor.ref}
        aria-expanded={expanded}
        aria-controls={bodyId}
        onClick={() => anchor.hold(() => setExpanded((was) => !was))}
        className={cn("flex w-full min-w-0 items-center gap-1.5 rounded-sm text-left", FOCUS_RING_ROW)}
      >
        <span
          aria-hidden
          className={cn("shrink-0 text-muted-foreground", active && "animate-pulse motion-reduce:animate-none")}
        >
          {"⧗"}
        </span>
        <span className="min-w-0 truncate text-muted-foreground">{heading}</span>
        {/*
          Its own polite region, as `WaitingAgents` has: the transcript's viewport is `aria-live="off"`,
          and this is where a reader who cannot see the dot learns the image is done.
        */}
        <span aria-live="polite" aria-atomic className="sr-only">
          {heading}
        </span>
        <span aria-hidden className="shrink-0 opacity-60">
          {expanded ? "▾" : "▸"}
        </span>
      </button>
      <DisclosureBody open={expanded}>
        <ul id={bodyId} role="list" className="mt-0.5 text-muted-foreground">
          {tasks.map((task) => {
            const end = task.endedAt === undefined ? now : Date.parse(task.endedAt);
            const start = Date.parse(task.startedAt);
            const elapsed = Number.isNaN(start) || Number.isNaN(end) ? undefined : Math.max(0, end - start);
            return (
              <li
                key={task.key}
                data-background-task={task.key}
                data-task-status={task.status}
                className="flex items-center gap-2 py-0.5"
              >
                <span aria-hidden className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dotClass(task.status))} />
                {/* The word as well as the dot's colour, for a reader who cannot tell them apart. */}
                <span
                  className={cn(
                    "shrink-0",
                    task.status === "failed" && "text-destructive",
                    task.status === "stuck" && "text-warn",
                  )}
                >
                  {t(STATUS_KEYS[task.status])}
                </span>
                <span className="shrink-0 opacity-70">
                  {t(task.kind === "shell" ? "session.backgroundTasks.kindShell" : "session.backgroundTasks.kindJob")}
                </span>
                <Tooltip label={truncateForTooltip(task.error ?? task.label)} anchorClassName="min-w-0 flex-1">
                  <span className="min-w-0 flex-1 truncate text-foreground">
                    {task.label}
                    {task.error === undefined ? null : <span className="text-destructive">{` — ${task.error}`}</span>}
                    {task.status === "stuck" && task.heardAt !== undefined && !Number.isNaN(Date.parse(task.heardAt)) ? (
                      <span className="text-warn">
                        {` — ${t("session.backgroundTasks.quietFor", { minutes: stalledMinutes(Math.max(0, now - Date.parse(task.heardAt))) })}`}
                      </span>
                    ) : null}
                  </span>
                </Tooltip>
                <span className="shrink-0 tabular-nums">{elapsed === undefined ? null : formatElapsed(elapsed, t)}</span>
              </li>
            );
          })}
        </ul>
      </DisclosureBody>
    </div>
  );
}
