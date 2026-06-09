import { useEffect } from "react";
import { TranscriptView } from "./TranscriptView.js";
import { PermissionPrompt } from "./PermissionPrompt.js";
import { MessageInput } from "./MessageInput.js";
import { useController, useSessionState } from "../react/context.js";

export function SessionPanel({ sessionId }: { sessionId: string }) {
  const controller = useController();
  const events = useSessionState((s) => s.transcripts.get(sessionId)) ?? [];
  const status = useSessionState((s) => s.sessions.get(sessionId)?.status);
  const readOnly = useSessionState((s) => s.sessions.get(sessionId)?.class === "human-started");
  const viewers = useSessionState((s) => s.presence.get(sessionId)) ?? [];
  const userId = useSessionState((s) => s.userId);
  const turn = useSessionState((s) => s.turns.get(sessionId));
  const holder = turn?.holder ?? null;
  const iHoldIt = holder?.userId === userId;

  const pending = events.find((e) => e.event.kind === "permission_request");
  const pendingData = (pending?.event.data ?? {}) as { requestId?: string; tool?: string };
  const requestId = String(pendingData.requestId ?? "");
  const resolvedEvent = events.find(
    (e) => e.event.kind === "approval_resolved" && (e.event.data as { requestId?: string }).requestId === requestId,
  );
  const resolution = resolvedEvent
    ? (() => {
        const d = resolvedEvent.event.data as { name?: string; userId?: string; decision: "allow" | "deny" };
        return { name: String(d.name ?? d.userId ?? "?"), decision: d.decision };
      })()
    : undefined;

  useEffect(() => {
    controller.attach(sessionId);
    return () => controller.detach(sessionId);
  }, [controller, sessionId]);

  return (
    <div className="flex h-full min-w-0 flex-col bg-background">
      {viewers.length > 0 ? (
        <div className="flex items-center gap-1 border-b border-border px-3 py-1 text-xs text-muted-foreground">
          <span>Viewing:</span>
          {viewers.map((v) => (
            <span
              key={v.userId}
              title={v.name}
              className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-muted px-1 text-[10px] font-medium text-foreground"
            >
              {v.name.slice(0, 2).toUpperCase()}
            </span>
          ))}
        </div>
      ) : null}
      {!readOnly && status === "running" ? (
        <div className="flex items-center gap-2 border-b border-border px-3 py-1 text-xs text-muted-foreground">
          {holder ? (
            <span>🔑 {iHoldIt ? "You hold the keyboard" : `${holder.name} holds the keyboard`}</span>
          ) : (
            <span>🔑 Keyboard free</span>
          )}
          {iHoldIt ? (
            <button
              type="button"
              className="rounded bg-muted px-2 py-0.5 font-medium text-foreground hover:opacity-90"
              onClick={() => controller.releaseTurn(sessionId)}
            >
              Release
            </button>
          ) : (
            <button
              type="button"
              className="rounded bg-muted px-2 py-0.5 font-medium text-foreground hover:opacity-90"
              onClick={() => controller.acquireTurn(sessionId)}
            >
              Take the keyboard
            </button>
          )}
        </div>
      ) : null}
      <TranscriptView events={events} />
      {pending?.event.kind === "permission_request" ? (
        resolution ? (
          <PermissionPrompt
            requestId={requestId}
            tool={String(pendingData.tool ?? "tool")}
            onDecide={() => {}}
            resolution={resolution}
          />
        ) : status !== "running" ? (
          <div className="m-2 rounded-md px-3 py-2 text-sm text-muted-foreground">
            Session ended — decision no longer applicable.
          </div>
        ) : readOnly ? (
          <div className="m-2 rounded-md px-3 py-2 text-sm text-muted-foreground">
            Read-only mirror — permission decisions are made where this session was started.
          </div>
        ) : (
          <PermissionPrompt
            requestId={requestId}
            tool={String(pendingData.tool ?? "tool")}
            onDecide={(rid, decision) => controller.decide(sessionId, rid, decision)}
          />
        )
      ) : null}
      {readOnly && status === "running" ? (
        <div className="m-2 rounded-md border border-border px-3 py-2">
          <button
            type="button"
            className="h-control rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90"
            onClick={() => controller.takeover(sessionId)}
          >
            Take over (resume as writable session)
          </button>
          <p className="px-1 pt-1 text-xs text-muted-foreground">
            Only take over if the terminal session is idle or closed.
          </p>
        </div>
      ) : (
        <MessageInput
          disabled={status !== "running"}
          readOnly={readOnly && status === "running"}
          onSend={(text) => controller.sendInput(sessionId, text)}
        />
      )}
    </div>
  );
}
