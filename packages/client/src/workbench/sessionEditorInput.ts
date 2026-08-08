/**
 * Identity and persistence for session editor tabs.
 *
 * Split out of `panes.tsx` because everything there is defined inside an async
 * body that imports the VS Code service graph, which a jsdom unit test cannot
 * load. These functions are pure, so the rules that decide whether two tabs are
 * "the same editor" - the rules a user notices when they break - are testable.
 */

/**
 * `terminal` is intentionally absent: PTY mode does not exist yet. Adding a
 * member here is the whole cost of introducing it later.
 */
export type SessionViewKind = "chat" | "diff";

const KINDS: readonly SessionViewKind[] = ["chat", "diff"];

export const DEFAULT_SESSION_VIEW_KIND: SessionViewKind = "chat";

export interface SessionEditorRef {
  sessionId: string;
  kind: SessionViewKind;
}

/** Serializer payload version. v1 had no `kind` and is migrated, not rejected. */
const SERIALIZED_VERSION = 2;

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

export function serializeSessionEditor(ref: SessionEditorRef): string {
  return JSON.stringify({ v: SERIALIZED_VERSION, sessionId: ref.sessionId, kind: ref.kind });
}

/**
 * Returns `undefined` for anything it cannot read exactly, which makes the
 * editor part drop that one tab rather than restore a broken pane.
 */
export function deserializeSessionEditor(raw: string): SessionEditorRef | undefined {
  let payload: { v?: unknown; sessionId?: unknown; kind?: unknown };
  try {
    payload = JSON.parse(raw) as typeof payload;
  } catch {
    return undefined;
  }
  if (typeof payload.sessionId !== "string" || !payload.sessionId) return undefined;

  // v1 predates kinds; every such tab was a transcript. Rejecting it would
  // silently delete every restored session tab in an existing layout.
  if (payload.v === 1) return { sessionId: payload.sessionId, kind: DEFAULT_SESSION_VIEW_KIND };
  if (payload.v !== SERIALIZED_VERSION) return undefined;
  if (!isSessionViewKind(payload.kind)) return undefined;
  return { sessionId: payload.sessionId, kind: payload.kind };
}
