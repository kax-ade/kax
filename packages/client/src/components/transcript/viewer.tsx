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
  /**
   * Who typed an **unattributed** turn, when that can be established from outside the transcript.
   *
   * The machine's owner, in practice, and the inference is the machine's rather than the message's:
   * a mirrored session's turns were typed at that host's keyboard, and CADRE sharing is relay-level
   * -- a grantee is given `fs.*` and session access, never a shell -- so the only person who can
   * have typed them is the person who owns the host. `MachineInfo.ownerUserId`/`ownerName` is where
   * that comes from; `SessionPanel` is the only caller that can answer it.
   *
   * # Why this is not simply folded into `ownsUnattributed`
   *
   * They answer different questions and one of them has a third state. `ownsUnattributed` is a
   * boolean the *layout* consumes -- which fill, which claim of authorship -- and its false branch
   * has always meant "not established as yours" rather than "somebody else's". This is the name to
   * print, and it is absent in three unrelated situations: a viewer with no session (the archive
   * reader), a relay too old to send the field, and an owner row the relay could not read. All
   * three fall back to the label that says only what is known.
   *
   * **Left undefined when the owner is the reader.** Not an oversight: the reader's own turns are
   * already `ownsUnattributed`, and letting the name through would print their display name where
   * the transcript says `You`. The precedence rule that a real name beats `you` (see
   * `humanSpeaker`) is about *attributed* turns in a shared session, where a column mixing "You"
   * with everyone else's names disagrees with every other participant's copy. A mirrored session
   * has exactly one human in it and no such column.
   */
  unattributedAuthor?: { userId?: string | undefined; name?: string | undefined } | undefined;
  /**
   * Does a turn a **local CADRE install** wrote belong to the reader?
   *
   * A local install's id (`gui-…`, `local-…`) is minted per install and is re-minted whenever its
   * settings are lost, so the reader's own earlier turns can carry an id that is no longer
   * `userId`. Such a turn on **the machine this GUI runs on** was typed through a loopback client,
   * which only this machine's user can open — so it is the reader's, whichever install wrote it.
   * False for a session on another machine, where a local id is that machine's user, not this one.
   */
  ownsLocalInstallTurns?: boolean;
  /**
   * **Every human turn is the reader's**, attributed or not.
   *
   * True in a local context: with no relay there is nobody else - no server to share through, no
   * other account - so every turn a person typed, in a chat CADRE runs or one it mirrors, was typed
   * by whoever is sitting at this machine. Without it a chat CADRE had taken over labelled its own
   * earlier, unattributed turns with the role noun, because `ownsUnattributed` deliberately excludes
   * tracked sessions for the relay's sake.
   */
  onlyHumanIsReader?: boolean;
}

/** An id a local CADRE install mints for itself: `gui-` + 6 (older installs) or `local-` + 8. */
export function isLocalInstallId(id: string): boolean {
  return /^(gui-[a-z0-9]{6}|local-[a-z0-9]{8})$/.test(id);
}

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
