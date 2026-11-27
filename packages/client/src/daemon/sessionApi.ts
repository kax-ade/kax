import type { ClientCommandMsg, SessionHistoryCmdMsg, SessionInputMsg } from "@cadre/protocol";

/** A single pane open can request attachment from several UI components. */
export const ATTACH_BURST_MS = 2_000;

/** The wire operations also used by the CLI, independent of panes, stores and transport mode. */
export function createDaemonSessionApi(
  send: (command: ClientCommandMsg) => boolean,
  now: () => number = () => performance.now(),
) {
  // Coalesce only a burst: sending a frame is not proof the daemon subscribed the connection.
  const attachedAt = new Map<string, number>();

  function attach(sessionId: string, fromSeq: number): boolean {
    const sent = send({ type: "session.attach", sessionId, fromSeq });
    if (sent) attachedAt.set(sessionId, now());
    return sent;
  }

  return {
    list: () => send({ type: "session.list" }),
    input: (input: Omit<SessionInputMsg, "type">) => send({ type: "session.input", ...input }),
    history: (query: Omit<SessionHistoryCmdMsg, "type">): SessionHistoryCmdMsg => ({ type: "session.history", ...query }),
    attach,
    attachOnce(sessionId: string, fromSeq: () => number): boolean {
      const at = attachedAt.get(sessionId);
      return (at !== undefined && now() - at < ATTACH_BURST_MS) || attach(sessionId, fromSeq());
    },
    detach(sessionId: string): boolean {
      attachedAt.delete(sessionId);
      return send({ type: "session.detach", sessionId });
    },
    resetAttachments(): void {
      attachedAt.clear();
    },
  };
}
