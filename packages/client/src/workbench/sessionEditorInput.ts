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
 * live binding is in `pty` mode, but it is a kind unconditionally - a tab that was
 * open when the binding changed still has to restore and explain itself rather
 * than be dropped.
 */
export type SessionViewKind = "chat" | "terminal" | "diff";

const KINDS: readonly SessionViewKind[] = ["chat", "terminal", "diff"];

export const DEFAULT_SESSION_VIEW_KIND: SessionViewKind = "chat";

export interface SessionEditorRef {
  sessionId: string;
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
 * Editor identity. The editor part de-duplicates tabs with this, so including
 * `kind` is what allows a transcript and a diff of one session to coexist.
 */
export function sessionEditorMatches(a: SessionEditorRef, b: SessionEditorRef): boolean {
  return a.sessionId === b.sessionId && a.kind === b.kind;
}

/**
 * Tab title. The chat tab is undecorated so the common case reads normally;
 * any other kind is suffixed, because two tabs of one session that render
 * identical labels cannot be told apart.
 */
export function sessionEditorLabel(base: string, kind: SessionViewKind): string {
  return kind === DEFAULT_SESSION_VIEW_KIND ? base : `${base} (${kind})`;
}

/**
 * The serializer's write half.
 *
 * `undefined` for an input with no session - the editor part reads that as "this
 * editor cannot be persisted" and leaves it out, which is the honest answer for
 * a tab that could not be restored into anything.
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
