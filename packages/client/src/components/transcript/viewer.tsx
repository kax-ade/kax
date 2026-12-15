import { createContext, useContext, useMemo, type ReactNode } from "react";

import type { ViewerIdentity } from "./userTurn.js";
export { isLocalInstallId, type ViewerIdentity } from "./userTurn.js";

const ViewerContext = createContext<ViewerIdentity>({});

export function ViewerProvider({
  userId,
  ownsUnattributed = false,
  unattributedAuthor,
  ownsLocalInstallTurns = false,
  onlyHumanIsReader = false,
  children,
}: ViewerIdentity & { children: ReactNode }) {
  /*
    Memoized on **primitives**, never on `unattributedAuthor` itself: a fresh object per render
    would re-render every consumer of the context on every store tick, which for a transcript is
    every streamed line -- and a caller that builds the author inline (`{ userId, name }`) hands us
    a new object each time, so depending on it directly would defeat the memo without looking like
    it. Destructured to the two strings the value is actually built from.
  */
  const authorUserId = unattributedAuthor?.userId;
  const authorName = unattributedAuthor?.name;
  const value = useMemo(
    () => ({
      userId,
      ownsUnattributed,
      ownsLocalInstallTurns,
      onlyHumanIsReader,
      // Rebuilt rather than forwarded, so the identity of the context value tracks the strings.
      // Dropped entirely when neither half is known: `useUserTurn` then sees the same `undefined`
      // an archive reader gives it.
      ...(authorUserId !== undefined || authorName !== undefined
        ? { unattributedAuthor: { userId: authorUserId, name: authorName } }
        : {}),
    }),
    [userId, ownsUnattributed, ownsLocalInstallTurns, onlyHumanIsReader, authorUserId, authorName],
  );
  return <ViewerContext.Provider value={value}>{children}</ViewerContext.Provider>;
}

export function useViewer(): ViewerIdentity {
  return useContext(ViewerContext);
}

export function useViewerUserId(): string | undefined {
  return useContext(ViewerContext).userId;
}
