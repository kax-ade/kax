import { TranscriptView } from "./TranscriptView.js";
import { PermissionPrompt } from "./PermissionPrompt.js";
import { MessageInput } from "./MessageInput.js";
import { useController, useSessionState } from "../react/context.js";

export function SessionPanel({ sessionId }: { sessionId: string }) {
  const controller = useController();
  const events = useSessionState((s) => s.transcripts.get(sessionId)) ?? [];
  const status = useSessionState((s) => s.sessions.get(sessionId)?.status);
  const readOnly = useSessionState((s) => s.sessions.get(sessionId)?.class === "human-started");

  const pending = events.find((e) => e.event.kind === "permission_request");
  const pendingData = (pending?.event.data ?? {}) as { requestId?: string; tool?: string };

  return (
    <div className="flex h-full min-w-0 flex-col bg-background">
      <TranscriptView events={events} />
      {pending?.event.kind === "permission_request" ? (
        status !== "running" ? (
          <div className="m-2 rounded-md px-3 py-2 text-sm text-muted-foreground">
            Session ended — decision no longer applicable.
          </div>
        ) : readOnly ? (
          <div className="m-2 rounded-md px-3 py-2 text-sm text-muted-foreground">
            Read-only mirror — permission decisions are made where this session was started.
          </div>
        ) : (
          <PermissionPrompt
            requestId={String(pendingData.requestId ?? "")}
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
