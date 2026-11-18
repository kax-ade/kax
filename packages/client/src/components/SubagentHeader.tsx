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

import { MessageSquareShare, RefreshCw, Square, SquareArrowDown } from "lucide-react";
import { useId } from "react";
import { useController, useSessionState, useStoreApi } from "../react/context.js";
import { selectViewerUserId } from "../store/context.js";
import { useT, type MessageKey } from "../i18n/index.js";
import { useSessionSubagents } from "../hooks/useSessionSubagents.js";
import { useClock } from "../hooks/useClock.js";
import { truncateForTooltip } from "../lib/tooltip.js";
import { cn } from "../lib/utils.js";
import { FOCUS_RING } from "./ui/focus.js";
import { HIT_TARGET_24 } from "./ui/hit-target.js";
import { formatElapsed } from "./transcript/elapsed.js";
import { subagentDurationMs } from "./transcript/subagents.js";
import { Tooltip } from "./ui/tooltip.js";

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
  const parentState = useSessionState((s) => s.sessions.get(parentSessionId)?.state);
  const storeApi = useStoreApi();
  const askBlocked = askParentBlock(parentState, observer);
  const askReasonId = useId();
  const askParent = () => {
    // `aria-disabled` stops nothing on its own.
    if (askBlocked !== undefined) return;
    const child = storeApi.getState().sessions.get(sessionId);
    // Seeded, then the parent is opened: its pane puts the draft in its composer and focuses it.
    // Nothing is sent - the writer edits it and presses Send.
    storeApi.getState().seedComposer(
      parentSessionId,
      askParentDraft(t, { vendor: child?.vendor, sessionId, title: child?.name, run }),
    );
    onOpenParent();
  };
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
        data-testid="subagent-ask-parent"
        /*
          `aria-disabled` and a guarded click rather than `disabled`, so the reason stays reachable
          by keyboard - the choice `WorkspaceNav` documents.
        */
        {...(askBlocked !== undefined ? { "aria-disabled": true, "aria-describedby": askReasonId } : {})}
        title={askBlocked !== undefined ? t(askBlocked) : t("session.subagents.askParentAria")}
        aria-label={t("session.subagents.askParentAria")}
        onClick={askParent}
        className={cn(
          `flex shrink-0 items-center gap-1 rounded-sm ${FOCUS_RING}`,
          askBlocked !== undefined ? "cursor-default opacity-50" : "hover:text-foreground",
        )}
      >
        <MessageSquareShare aria-hidden className="size-3.5" />
        {t("session.subagents.askParent")}
      </button>
      {askBlocked !== undefined ? (
        <span id={askReasonId} className="sr-only">{t(askBlocked)}</span>
      ) : null}
      <Tooltip label={t("session.subagents.refreshAria")}><button
        type="button"
        data-testid="subagent-refresh"
        aria-label={t("session.subagents.refreshAria")}
        onClick={onRefresh}
        className={`shrink-0 rounded-sm hover:text-foreground ${HIT_TARGET_24} ${FOCUS_RING}`}
      >
        <RefreshCw aria-hidden className="size-3.5" />
      </button></Tooltip>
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

/**
 * Why "Ask the parent to message this subagent" is off, or `undefined` when it is on (#999).
 *
 * The action only drafts into the parent's composer, so it is offered exactly when that composer
 * could send the draft to a parent that can still reach the child: the parent must be running (an
 * ended parent's subagents ended with it, and a mirror another program holds is read-only here),
 * and the reader must be able to write to it.
 */
export function askParentBlock(
  parentState: string | undefined,
  observer: boolean,
): MessageKey | undefined {
  if (observer) return "session.subagents.askParentObserver";
  if (parentState === "occupied") return "session.subagents.askParentOccupied";
  if (parentState !== "alive") return "session.subagents.askParentEnded";
  return undefined;
}

/**
 * The drafted message: addressed to the subagent by the name and id its parent knows it by, with
 * the vendor's own tool named so the parent model reaches for it - Claude's `SendMessage`, Codex's
 * `send_input`. Ends where the writer's words go. Untrusted model output is quoted, never
 * interpreted: it is only text in a field the writer reads before sending.
 */
export function askParentDraft(
  t: (key: "session.subagents.askParentDraft" | "session.subagents.askParentDraftNoTool", options: { name: string; id: string; tool?: string }) => string,
  { vendor, sessionId, title, run }: {
    vendor: string | undefined;
    /** The child's own session id, which is always known and always *this* child. */
    sessionId: string;
    /** The child session's title, for when the parent's transcript is not loaded. */
    title?: string;
    run: { name: string; description: string; agentId?: string; subagentId?: string } | undefined;
  },
): string {
  /*
    Always addressed to **this** child. With the parent's transcript not loaded there is no `run`,
    and the session id still names it: discovery files a Claude child under its transcript's stem,
    `agent-<agentId>` (`claude_tail`), and a Codex child under its thread id, which is what
    `send_input` takes. Guessing "the latest one" instead could address a sibling.
  */
  const name = run === undefined ? (title ?? sessionId) : `${run.name} – ${run.description}`;
  const id = run?.agentId ?? run?.subagentId ?? vendorChildId(vendor, sessionId);
  const tool = vendor === "codex" ? "send_input" : vendor === "claude" ? "SendMessage" : undefined;
  const line = tool === undefined
    ? t("session.subagents.askParentDraftNoTool", { name, id })
    : t("session.subagents.askParentDraft", { name, id, tool });
  return `${line}\n\n`;
}

/** The id the vendor knows a child by, read off its CADRE session id. */
export function vendorChildId(vendor: string | undefined, sessionId: string): string {
  return vendor === "claude" && sessionId.startsWith("agent-") ? sessionId.slice("agent-".length) : sessionId;
}
