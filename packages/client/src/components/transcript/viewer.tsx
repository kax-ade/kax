import { createContext, useContext, useMemo, type ReactNode } from "react";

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
 * **Fallback when `userId` is `undefined`:** every *attributed* human turn is drawn as somebody
 * else's - left, and labelled with its author's name. Right-alignment is a claim of authorship,
 * and wrongly claiming another person's message is a worse error than failing to claim your own;
 * the name label means the transcript still reads correctly either way.
 */
export interface ViewerIdentity {
  userId?: string | undefined;
  /**
   * Does an **unattributed** human turn belong to the reader?
   *
   * A mirrored transcript records no identity for the person who typed - the vendor files simply
   * do not carry one - so those turns arrive with no author at all. That absence is not a reason
   * to draw them as a stranger's: a session CADRE is not executing **on the machine this GUI runs on**
   * was typed at that machine, by the person now reading it. The same session mirrored from
   * another machine was not, and stays on the left.
   *
   * Deliberately *not* gated on `userId`. The id guard above exists so that an unknown reader
   * never claims an author who might be somebody else; here there is no author to claim, and what
   * establishes ownership is the session's class and machine rather than any id. Callers with no
   * session behind them (the archive reader, bare unit mounts) leave it false, which is the same
   * conservative answer as before.
   */
  ownsUnattributed?: boolean;
}

const ViewerContext = createContext<ViewerIdentity>({});

export function ViewerProvider({
  userId,
  ownsUnattributed = false,
  children,
}: ViewerIdentity & { children: ReactNode }) {
  // Memoized on the two primitives: a fresh object per render would re-render every consumer of
  // the context on every store tick, which for a transcript is every streamed line.
  const value = useMemo(() => ({ userId, ownsUnattributed }), [userId, ownsUnattributed]);
  return <ViewerContext.Provider value={value}>{children}</ViewerContext.Provider>;
}

export function useViewer(): ViewerIdentity {
  return useContext(ViewerContext);
}

export function useViewerUserId(): string | undefined {
  return useContext(ViewerContext).userId;
}
