/**
 * The line at the top of a subagent's tab: "Subagent of <parent> · <type> · <description>", its
 * status and running time, and a refresh.
 *
 * What it says about the delegation is read off the **parent's** transcript: the call that started
 * the child names its type and brief, and its result or notification says how it ended
 * (`useSessionSubagents`). The child's own summary knows none of that. With the parent's transcript
 * not loaded, the header still names the parent and links to it, and leaves the rest out rather
 * than guessing.
 *
 * The transcript below updates on its own while the child is attached (the daemon tails the mirrored
 * file). Refresh re-sends the attach, for a reader who suspects the tail has stalled.
 */

import { RefreshCw, Square, SquareArrowDown } from "lucide-react";
import { useController, useSessionState } from "../react/context.js";
import { selectViewerUserId } from "../store/context.js";
import { useT } from "../i18n/index.js";
import { useSessionSubagents } from "../hooks/useSessionSubagents.js";
import { useClock } from "../hooks/useClock.js";
import { truncateForTooltip } from "../lib/tooltip.js";
import { cn } from "../lib/utils.js";
import { FOCUS_RING } from "./ui/focus.js";
import { HIT_TARGET_24 } from "./ui/hit-target.js";
import { formatElapsed } from "./transcript/elapsed.js";
import { subagentDurationMs } from "./transcript/subagents.js";

export function SubagentHeader({
  sessionId,
  parentSessionId,
  parentTitle,
  onOpenParent,
  onRefresh,
}: {
  sessionId: string;
  parentSessionId: string;
  parentTitle: string;
  onOpenParent: () => void;
  onRefresh: () => void;
}) {
  const t = useT();
  const run = useSessionSubagents(parentSessionId).find((candidate) => candidate.sessionId === sessionId);
  const controller = useController();
  // The commands address the *parent* session, so it is the reader's role there that decides; an
  // observer is refused by the daemon and is not offered the controls.
  // `selectViewerUserId`, as `SessionPanel` reads it: over the relay the roster names the reader by
  // the server's identity, not this install's.
  const viewerId = useSessionState(selectViewerUserId);
  const observer = useSessionState((s) =>
    (s.presence.get(parentSessionId) ?? []).some((viewer) => viewer.userId === viewerId && viewer.role === "observer"),
  );
  // The daemon refuses both commands unless the parent is alive, so a stale `running` report left
  // by a parent that exited offers nothing.
  const parentAlive = useSessionState((s) => s.sessions.get(parentSessionId)?.state === "alive");
  const controls = subagentControls(run, observer || !parentAlive);
  const status =
    run === undefined
      ? undefined
      : run.status === "running"
        ? t("session.subagents.statusRunning")
        : run.status === "completed"
          ? t("session.subagents.statusCompleted")
          : run.status === "failed"
            ? t("session.subagents.statusError")
            : t("session.subagents.statusCancelled");
  return (
    <div
      data-testid="subagent-header"
      role="group"
      aria-label={t("session.subagents.headerAria")}
      className="flex min-w-0 flex-col gap-0.5 px-3 py-1.5 text-xs text-muted-foreground"
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="shrink-0">{t("session.subagents.headerOf")}</span>
        <button
          type="button"
          data-testid="subagent-header-parent"
          onClick={onOpenParent}
          className={`max-w-[45%] shrink-0 truncate rounded-sm font-medium text-foreground underline-offset-2 hover:underline ${FOCUS_RING}`}
          title={truncateForTooltip(parentTitle)}
        >
          {parentTitle}
        </button>
        {run?.agentType !== undefined || run?.nickname !== undefined ? (
          <>
            <span aria-hidden>·</span>
            <span className="shrink-0 text-foreground">{run.name}</span>
          </>
        ) : null}
        {run !== undefined ? (
          <>
            <span aria-hidden>·</span>
            {/* Model output: text. The whole brief on hover. */}
            <span className="min-w-0 truncate" title={truncateForTooltip(run.prompt ?? run.description)}>
              {run.description}
            </span>
          </>
        ) : null}
      </div>
      <div className="flex min-w-0 items-center gap-3">
      {status !== undefined ? (
        <span data-testid="subagent-header-status" className={cn("min-w-0 flex-1 truncate", run?.status === "failed" && "text-destructive")}>
          {status}
          {run === undefined ? null : run.endedAt !== undefined ? <Elapsed run={run} /> : run.status === "running" ? <LiveElapsed startedAt={run.startedAt} /> : null}
        </span>
      ) : null}
      {controls.stop ? (
        <button
          type="button"
          data-testid="subagent-stop"
          aria-label={t("session.subagents.stopAria")}
          title={t("session.subagents.stopAria")}
          onClick={() => controller.stopSubagent(parentSessionId, run!.subagentId!)}
          className={`flex shrink-0 items-center gap-1 rounded-sm text-destructive hover:underline ${FOCUS_RING}`}
        >
          <Square aria-hidden className="size-3" />
          {t("session.subagents.stop")}
        </button>
      ) : null}
      {controls.background ? (
        <button
          type="button"
          data-testid="subagent-background"
          aria-label={t("session.subagents.backgroundAria")}
          title={t("session.subagents.backgroundAria")}
          onClick={() => controller.backgroundSubagent(parentSessionId, run!.toolCallId)}
          className={`flex shrink-0 items-center gap-1 rounded-sm hover:text-foreground ${FOCUS_RING}`}
        >
          <SquareArrowDown aria-hidden className="size-3.5" />
          {t("session.subagents.background")}
        </button>
      ) : null}
      <button
        type="button"
        data-testid="subagent-refresh"
        aria-label={t("session.subagents.refreshAria")}
        title={t("session.subagents.refreshAria")}
        onClick={onRefresh}
        className={`shrink-0 rounded-sm hover:text-foreground ${HIT_TARGET_24} ${FOCUS_RING}`}
      >
        <RefreshCw aria-hidden className="size-3.5" />
      </button>
      </div>
    </div>
  );
}

/** A finished run's time is fixed; only a running one needs a ticking clock. */
function Elapsed({ run, now }: { run: { startedAt: string; endedAt?: string }; now?: number }) {
  const t = useT();
  const ms = subagentDurationMs(run, now);
  return ms === undefined ? null : <>{` · ${formatElapsed(ms, t)}`}</>;
}

function LiveElapsed({ startedAt }: { startedAt: string }) {
  const now = useClock(1_000);
  return <Elapsed run={{ startedAt }} now={now} />;
}

/**
 * Which per-agent controls a header offers: only what the adapter's live report says is possible now
 * (`canStop`, `canBackground`), only while the agent runs, and never to an observer.
 */
export function subagentControls(
  run: { status: string; subagentId?: string; canStop?: boolean; canBackground?: boolean } | undefined,
  observer: boolean,
): { stop: boolean; background: boolean } {
  if (run === undefined || observer || run.status !== "running") return { stop: false, background: false };
  return { stop: run.canStop === true && run.subagentId !== undefined, background: run.canBackground === true };
}
