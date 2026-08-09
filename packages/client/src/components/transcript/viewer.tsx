import { createContext, useContext, type ReactNode } from "react";

/**
 * Who "I" am, as far as the transcript is concerned.
 *
 * CADRE sessions are multi-human (§3R), so a `user_message` is not automatically the reader's own:
 * the bubble side is decided by comparing `metadata.custom.author.userId` against this id. It is a
 * context rather than a store read so that the transcript keeps working with no `AppProvider`
 * above it - the archive reader and the transcript's own unit tests both mount it bare - and so
 * that the one place that knows the answer (`selectViewerUserId`) stays the only place that
 * computes it.
 *
 * **Fallback when it is `undefined`:** every human turn is drawn as *somebody else's* - left, and
 * labelled with its author's name. Right-alignment is a claim of authorship, and wrongly claiming
 * another person's message is a worse error than failing to claim your own; the name label means
 * the transcript still reads correctly either way.
 */
const ViewerUserIdContext = createContext<string | undefined>(undefined);

export function ViewerProvider({ userId, children }: { userId?: string | undefined; children: ReactNode }) {
  return <ViewerUserIdContext.Provider value={userId}>{children}</ViewerUserIdContext.Provider>;
}

export function useViewerUserId(): string | undefined {
  return useContext(ViewerUserIdContext);
}
