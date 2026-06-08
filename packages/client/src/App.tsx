import { ConnectionBar } from "./components/ConnectionBar.js";
import { SessionSidebar } from "./components/SessionSidebar.js";
import { TranscriptView } from "./components/TranscriptView.js";
import { PermissionPrompt } from "./components/PermissionPrompt.js";
import { MessageInput } from "./components/MessageInput.js";
import { useController, useSessionState } from "./react/context.js";

export function App() {
  const controller = useController();
  const active = useSessionState((s) => s.activeSessionId);
  const events = useSessionState((s) => (s.activeSessionId ? s.transcripts.get(s.activeSessionId) : undefined)) ?? [];
  const status = useSessionState((s) =>
    s.activeSessionId ? s.sessions.get(s.activeSessionId)?.status : undefined,
  );
  const readOnly = useSessionState((s) =>
    s.activeSessionId ? s.sessions.get(s.activeSessionId)?.class === "human-started" : false,
  );

  const pending = events.find((e) => e.event.kind === "permission_request");
  const pendingData = (pending?.event.data ?? {}) as { requestId?: string; tool?: string };

  return (
    <div className="flex h-screen flex-col bg-background text-foreground">
      <ConnectionBar />
      <div className="flex min-h-0 flex-1">
        <SessionSidebar />
        <main className="flex min-w-0 flex-1 flex-col">
          <TranscriptView events={events} />
          {active && pending?.event.kind === "permission_request" ? (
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
                onDecide={(rid, decision) => controller.decide(active, rid, decision)}
              />
            )
          ) : null}
          <MessageInput
            disabled={!active || status !== "running"}
            readOnly={readOnly && status === "running"}
            onSend={(text) => active && controller.sendInput(active, text)}
          />
        </main>
      </div>
    </div>
  );
}
