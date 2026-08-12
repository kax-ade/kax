/**
 * Identity and persistence for session editor tabs.
 *
 * Split out of `panes.tsx` because everything there is defined inside an async
 * body that imports the VS Code service graph, which a jsdom unit test cannot
 * load. These functions are pure, so the rules that decide whether two tabs are
 * "the same editor" - the rules a user notices when they break - are testable.
 */

/**
 * The three things one session can be looked at as.
 *
 * `terminal` is the PTY byte stream (design §7.1); it is only *reachable* while the
 * live binding is in `pty` mode, but it is a kind unconditionally - a pane that was
 * showing it when the binding changed still has to explain itself rather than
 * silently become something else.
 */
export type SessionViewKind = "chat" | "terminal" | "diff";

const KINDS: readonly SessionViewKind[] = ["chat", "terminal", "diff"];

export const DEFAULT_SESSION_VIEW_KIND: SessionViewKind = "chat";

export interface SessionEditorRef {
  sessionId: string;
  /**
   * Which view the tab is showing. **Not part of its identity** - see
   * {@link sessionEditorMatches}. Carried here because it is what the serializer
   * persists, so a restored tab comes back on the view it was left on.
   */
  kind: SessionViewKind;
}

/**
 * Serializer payload version, so an old layout can be migrated or declined
 * rather than misread. v1 (`{ v: 1, sessionId }`) had no `kind` and is migrated;
 * anything this build does not recognise is declined.
 */
export const SERIALIZED_VERSION = 2;

export function isSessionViewKind(value: unknown): value is SessionViewKind {
  return typeof value === "string" && (KINDS as readonly string[]).includes(value);
}

/**
 * Editor identity: **the session, and nothing else.**
 *
 * This used to compare `(sessionId, kind)`, which made a transcript and a terminal
 * of one conversation two editors on purpose. It was defensible in the abstract -
 * two views, two tabs, side by side - and wrong in use: switching a session to its
 * terminal opened a *second* tab for a conversation the reader already had open,
 * and left them with two tabs called the same thing and no way to close the one
 * they did not ask for. Chat, terminal and diff are three ways of looking at one
 * conversation, so they are one editor, and the view is chosen inside the pane.
 *
 * **This narrows nothing else.** The workbench still holds as many tabs as it ever
 * did - every file, every other session, every markdown preview keeps its own -
 * because those are different inputs entirely. What collapsed is the duplicate tab
 * for *one* session.
 *
 * The cost, stated because it is a real capability that went: a transcript and its
 * diff can no longer sit side by side in two groups showing different views, since
 * the editor part de-duplicates by this function and the same input in two groups
 * is the same tab twice. The pane keeps its own view state (`panes.tsx`), so two
 * groups showing this session *can* differ; what is gone is the ability to reopen
 * the second one from the switch.
 */
export function sessionEditorMatches(a: { sessionId: string }, b: { sessionId: string }): boolean {
  return a.sessionId === b.sessionId;
}

/**
 * The serializer's write half.
 *
 * `undefined` for an input with no session - the editor part reads that as "this
 * editor cannot be persisted" and leaves it out, which is the honest answer for
 * a tab that could not be restored into anything.
 *
 * `kind` still travels even though it is no longer identity: it is the view the
 * tab was last showing, and a reader who left a session on its terminal should
 * find it there.
 */
export function serializeSessionEditor(ref: SessionEditorRef): string | undefined {
  if (!ref.sessionId) return undefined;
  return JSON.stringify({ v: SERIALIZED_VERSION, sessionId: ref.sessionId, kind: ref.kind });
}

/**
 * The serializer's read half. **The rollback contract lives here** (design doc
 * section 13), and it has three answers rather than two.
 *
 * The case that motivates it is a downgrade. VS Code's editor-part memento
 * outlives a `git revert` - reverting code does not revert IndexedDB - so a
 * build will be handed payloads another one wrote, in both directions:
 *
 * - a payload from a version this build **does not know** is declined. Returning
 *   `undefined` makes the editor part drop that one editor and restore the rest,
 *   which is the only failure mode here that is neither data loss nor a broken
 *   window: a *thrown* deserializer takes the whole restore with it, and a
 *   *guessed* one reopens a tab whose meaning has changed.
 * - a payload from a version this build **does** know but that predates a field
 *   is migrated, not declined. v1 tabs are already sitting in users' editor
 *   parts; every one of them was a transcript, so reading them as `chat` is
 *   knowledge, not a guess. Declining them would silently delete every restored
 *   session tab on upgrade, which looks exactly like data loss.
 *
 * A third case now exists and needs no third answer: a payload at the *current*
 * version naming a `kind` this build does not have (a `terminal` tab written by a
 * newer build, read after a downgrade). It is declined by `isSessionViewKind` for
 * the same reason an unknown version is - the meaning is unavailable, so one tab
 * is dropped and the rest restore.
 *
 * **A layout written when kinds were identity restores as one tab per session, not
 * as two.** Such a layout can hold both `{ kind: "chat" }` and `{ kind: "terminal" }`
 * for one session; each still deserializes, and the editor part then de-duplicates
 * them through {@link sessionEditorMatches}, which no longer tells them apart. The
 * second one is dropped on restore rather than opened, which is the outcome this
 * change exists to produce.
 *
 * Every rejection is silent by design. There is no user-actionable difference
 * between "this tab was written by a version I do not know" and "this tab's
 * payload is corrupt", and a notification at startup for either would be noise.
 *
 * Returns `undefined` for anything it cannot read exactly, which makes the
 * editor part drop that one tab rather than restore a broken pane.
 */
export function deserializeSessionEditor(raw: string): SessionEditorRef | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  // `null`, a bare string, a number and an array all parse successfully, so the
  // shape has to be checked before any property access. Throwing here would
  // abort the editor part's entire layout restore instead of dropping one tab.
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const payload = parsed as { v?: unknown; sessionId?: unknown; kind?: unknown };
  if (typeof payload.sessionId !== "string" || !payload.sessionId) return undefined;

  // v1 predates kinds; every such tab was a transcript. Rejecting it would
  // silently delete every restored session tab in an existing layout.
  if (payload.v === 1) return { sessionId: payload.sessionId, kind: DEFAULT_SESSION_VIEW_KIND };
  if (payload.v !== SERIALIZED_VERSION) return undefined;
  if (!isSessionViewKind(payload.kind)) return undefined;
  return { sessionId: payload.sessionId, kind: payload.kind };
}
