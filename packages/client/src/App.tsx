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

  const pending = events.find((e) => e.event.kind === "permission_request");
  const pendingData = (pending?.event.data ?? {}) as { requestId?: string; tool?: string };

  return (
    <div className="app">
      <ConnectionBar />
      <div className="body">
        <SessionSidebar />
        <main>
          <TranscriptView events={events} />
          {active && pending?.event.kind === "permission_request" ? (
            status === "running" ? (
              <PermissionPrompt
                requestId={String(pendingData.requestId ?? "")}
                tool={String(pendingData.tool ?? "tool")}
                onDecide={(rid, decision) => controller.decide(active, rid, decision)}
              />
            ) : (
              <div className="permission-prompt permission-ended">Session ended — decision no longer applicable.</div>
            )
          ) : null}
          <MessageInput
            disabled={!active || status !== "running"}
            onSend={(text) => active && controller.sendInput(active, text)}
          />
        </main>
      </div>
    </div>
  );
}
