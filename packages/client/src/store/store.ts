import { createStore, type StoreApi } from "zustand/vanilla";
import type { DaemonEventMsg, SessionEventMsg, SessionSummary } from "@cadre/protocol";

export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting" | "error";

export interface SessionState {
  daemonUrl: string;
  userId: string;
  connection: ConnectionState;
  connectionError?: string;
  sessions: Map<string, SessionSummary>;
  transcripts: Map<string, SessionEventMsg[]>;
  activeSessionId?: string;

  setConnection(state: ConnectionState, error?: string): void;
  setActiveSession(sessionId: string | undefined): void;
  setDaemonUrl(url: string): void;
  setUserId(userId: string): void;
  applyEvent(event: DaemonEventMsg): void;
}

function insertBySeq(list: SessionEventMsg[], event: SessionEventMsg): SessionEventMsg[] {
  if (list.some((e) => e.seq === event.seq)) return list;
  const next = [...list, event];
  next.sort((a, b) => a.seq - b.seq);
  return next;
}

export function createSessionStore(): StoreApi<SessionState> {
  return createStore<SessionState>((set) => ({
    daemonUrl: "ws://127.0.0.1:7878",
    userId: `gui-${Math.random().toString(36).slice(2, 8)}`,
    connection: "disconnected",
    sessions: new Map(),
    transcripts: new Map(),
    activeSessionId: undefined,

    setConnection: (state, error) => set({ connection: state, connectionError: error }),
    setActiveSession: (sessionId) => set({ activeSessionId: sessionId }),
    setDaemonUrl: (url) => set({ daemonUrl: url }),
    setUserId: (userId) => set({ userId }),

    applyEvent: (event) =>
      set((prev) => {
        switch (event.type) {
          case "session.list.result": {
            const sessions = new Map<string, SessionSummary>();
            for (const s of event.sessions) sessions.set(s.sessionId, s);
            return { sessions };
          }
          case "session.lifecycle": {
            const sessions = new Map(prev.sessions);
            sessions.set(event.sessionId, event.summary);
            return { sessions };
          }
          case "session.event": {
            const transcripts = new Map(prev.transcripts);
            const current = transcripts.get(event.sessionId) ?? [];
            transcripts.set(event.sessionId, insertBySeq(current, event));
            return { transcripts };
          }
          default:
            return {};
        }
      }),
  }));
}
