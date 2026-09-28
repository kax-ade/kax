import { createContext, useContext, type ReactNode } from "react";

/**
 * The session a transcript is drawing, for the pieces inside it that need to name it - a tool row's
 * diff, which reads the session's edits and opens its Review tab.
 *
 * A context rather than a prop threaded through the part renderers, which the transcript library
 * instantiates itself; `undefined` outside a transcript (a unit test of one row).
 */
const TranscriptSessionContext = createContext<string | undefined>(undefined);

export function TranscriptSessionProvider({ sessionId, children }: { sessionId: string; children: ReactNode }) {
  return <TranscriptSessionContext.Provider value={sessionId}>{children}</TranscriptSessionContext.Provider>;
}

export function useTranscriptSessionId(): string | undefined {
  return useContext(TranscriptSessionContext);
}
