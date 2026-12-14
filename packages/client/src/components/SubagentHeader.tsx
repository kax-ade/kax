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

import { MessageSquareShare, RefreshCw, SendHorizontal, Square, SquareArrowDown } from "lucide-react";
import { useId, useState } from "react";
import { useController, useSessionState, useStoreApi } from "../react/context.js";
import { selectViewerUserId } from "../store/context.js";
import { useT } from "../i18n/index.js";
import { askParentBlock, askParentDraft, subagentControls } from "./subagentActions.js";
export { askParentBlock, askParentDraft, subagentControls, vendorChildId } from "./subagentActions.js";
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
        <Tooltip label={truncateForTooltip(parentTitle)} anchorClassName="max-w-[45%] min-w-0 shrink-0">
          <button
            type="button"
            data-testid="subagent-header-parent"
            onClick={onOpenParent}
            className={`max-w-full truncate rounded-sm font-medium text-foreground underline-offset-2 hover:underline ${FOCUS_RING}`}
          >
            {parentTitle}
          </button>
        </Tooltip>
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
            <Tooltip label={truncateForTooltip(run.prompt ?? run.description)} anchorClassName="min-w-0">
              <span className="min-w-0 truncate">
                {run.description}
              </span>
            </Tooltip>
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
        <Tooltip label={t("session.subagents.stopAria")} anchorClassName="shrink-0">
          <button
            type="button"
            data-testid="subagent-stop"
            aria-label={t("session.subagents.stopAria")}
            onClick={() => controller.stopSubagent(parentSessionId, run!.subagentId!)}
            className={`flex shrink-0 items-center gap-1 rounded-sm text-destructive hover:underline ${FOCUS_RING}`}
          >
            <Square aria-hidden className="size-3" />
            {t("session.subagents.stop")}
          </button>
        </Tooltip>
      ) : null}
      {controls.background ? (
        <Tooltip label={t("session.subagents.backgroundAria")} anchorClassName="shrink-0">
          <button
            type="button"
            data-testid="subagent-background"
            aria-label={t("session.subagents.backgroundAria")}
            onClick={() => controller.backgroundSubagent(parentSessionId, run!.toolCallId)}
            className={`flex shrink-0 items-center gap-1 rounded-sm hover:text-foreground ${FOCUS_RING}`}
          >
            <SquareArrowDown aria-hidden className="size-3.5" />
            {t("session.subagents.background")}
          </button>
        </Tooltip>
      ) : null}
      <Tooltip label={askBlocked !== undefined ? t(askBlocked) : t("session.subagents.askParentAria")} anchorClassName="shrink-0">
        <button
          type="button"
          data-testid="subagent-ask-parent"
          /*
            `aria-disabled` and a guarded click rather than `disabled`, so the reason stays reachable
            by keyboard - the choice `WorkspaceNav` documents.
          */
          {...(askBlocked !== undefined ? { "aria-disabled": true, "aria-describedby": askReasonId } : {})}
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
      </Tooltip>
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
 * The bottom dock of a subagent's pane: a direct composer when the adapter's live report says this
 * running child accepts direct input (`canInput: true`, e.g. Codex multi-agent v1) and the reader
 * may write to an alive parent, or the standing read-only note with a link back to the parent
 * otherwise (#999).
 */
export function SubagentComposer({
  sessionId,
  parentSessionId,
  parentTitle,
  vendorName,
  onOpenParent,
}: {
  sessionId: string;
  parentSessionId: string;
  parentTitle: string;
  vendorName: string;
  onOpenParent: () => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState("");
  const run = useSessionSubagents(parentSessionId).find((candidate) => candidate.sessionId === sessionId);
  const controller = useController();
  const viewerId = useSessionState(selectViewerUserId);
  const observer = useSessionState((s) =>
    (s.presence.get(parentSessionId) ?? []).some((viewer) => viewer.userId === viewerId && viewer.role === "observer"),
  );
  const parentAlive = useSessionState((s) => s.sessions.get(parentSessionId)?.state === "alive");
  const controls = subagentControls(run, observer || !parentAlive);

  if (!controls.input) {
    return (
      <p
        role="note"
        data-testid="subagent-read-only"
        aria-label={t("session.subagents.readOnlyAria")}
        className="my-2 rounded-md bg-accent px-3 py-2 text-xs text-muted-foreground"
      >
        {t("session.subagents.readOnly", { vendor: vendorName })}{" "}
        <button
          type="button"
          className={`rounded-sm underline hover:text-foreground ${FOCUS_RING}`}
          onClick={onOpenParent}
        >
          {t("session.subagents.openParent", { title: parentTitle })}
        </button>
      </p>
    );
  }

  const trimmed = draft.trim();
  const send = () => {
    if (trimmed === "" || run?.subagentId === undefined) return;
    controller.sendSubagentInput(parentSessionId, run.subagentId, trimmed);
    setDraft("");
  };

  return (
    <form
      data-testid="subagent-input-form"
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
      className="my-2 flex items-center gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
    >
      <input
        type="text"
        data-testid="subagent-input"
        aria-label={t("session.subagents.inputAria")}
        placeholder={t("session.subagents.inputPlaceholder")}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        className="min-w-0 flex-1 bg-transparent text-foreground placeholder:text-muted-foreground focus:outline-none"
      />
      <button
        type="submit"
        data-testid="subagent-input-send"
        disabled={trimmed === ""}
        className={cn(
          `inline-flex shrink-0 items-center gap-1 rounded px-2 py-1 font-medium text-foreground ${FOCUS_RING}`,
          trimmed === "" ? "cursor-default opacity-40" : "bg-accent hover:bg-accent/80",
        )}
      >
        <SendHorizontal aria-hidden className="size-3.5" />
        {t("session.subagents.inputSend")}
      </button>
    </form>
  );
}
