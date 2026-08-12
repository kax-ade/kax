import { describe, expect, it } from "vitest";
import {
  DEFAULT_SESSION_VIEW_KIND,
  SERIALIZED_VERSION,
  deserializeSessionEditor,
  sessionEditorMatches,
  serializeSessionEditor,
} from "./sessionEditorInput.js";

describe("session editor identity", () => {
  it("treats one session as one editor, whichever view it is being looked at as", () => {
    // **The change this file exists to pin.** Identity used to be `(sessionId, kind)`, so asking a
    // session for its terminal opened a *second* tab for a conversation the reader already had
    // open - two tabs with the same name and no way to tell which was which. Chat, terminal and
    // diff are three ways of looking at one conversation, so they are one editor.
    expect(sessionEditorMatches({ sessionId: "a" }, { sessionId: "a" })).toBe(true);
  });

  it("still treats different sessions as different editors", () => {
    // The half that must not go with it: collapsing the *views* of one session must not collapse
    // anything else. Two sessions are two tabs, as every file is its own tab.
    expect(sessionEditorMatches({ sessionId: "a" }, { sessionId: "b" })).toBe(false);
  });
});

describe("session editor serialization", () => {
  it("round-trips the view a tab was left on", () => {
    const raw = serializeSessionEditor({ sessionId: "s-1", kind: "diff" });
    expect(raw).toBeDefined();
    expect(deserializeSessionEditor(raw!)).toEqual({ sessionId: "s-1", kind: "diff" });
  });

  it("migrates a v1 payload to chat rather than dropping the tab", () => {
    // v1 layouts are already persisted in users' editor parts. Rejecting them
    // would silently delete every restored session tab on upgrade.
    const v1 = JSON.stringify({ v: 1, sessionId: "s-old" });
    expect(deserializeSessionEditor(v1)).toEqual({ sessionId: "s-old", kind: DEFAULT_SESSION_VIEW_KIND });
  });

  it("rejects a payload from a future version rather than guessing", () => {
    expect(deserializeSessionEditor(JSON.stringify({ v: 99, sessionId: "s-1", kind: "chat" }))).toBeUndefined();
  });

  it("round-trips a terminal view, so a reader who left a session in one finds it there", () => {
    const raw = serializeSessionEditor({ sessionId: "s-1", kind: "terminal" });
    expect(raw).toBeDefined();
    expect(deserializeSessionEditor(raw!)).toEqual({ sessionId: "s-1", kind: "terminal" });
  });

  /**
   * The downgrade case, which is now reachable at the *current* version: a build that predates a kind
   * is handed a payload naming it. Declined for the same reason an unknown version is - one tab is
   * dropped and the rest restore, rather than a pane opening onto a meaning this build does not have.
   */
  it("rejects an unknown kind rather than rendering an empty pane", () => {
    expect(deserializeSessionEditor(JSON.stringify({ v: 2, sessionId: "s-1", kind: "notebook" }))).toBeUndefined();
  });

  it("rejects a missing session id", () => {
    expect(deserializeSessionEditor(JSON.stringify({ v: 2, kind: "chat" }))).toBeUndefined();
  });

  it("rejects malformed json", () => {
    expect(deserializeSessionEditor("{not json")).toBeUndefined();
  });

  /**
   * `JSON.parse` succeeds for these, so they reach the property access rather
   * than the catch. Throwing here would abort the editor part's whole layout
   * restore, not just drop the one damaged tab.
   */
  it.each([["null", "null"], ["a bare string", '"nope"'], ["a number", "7"], ["an array", "[]"]])(
    "rejects %s without throwing",
    (_label, raw) => {
      expect(() => deserializeSessionEditor(raw)).not.toThrow();
      expect(deserializeSessionEditor(raw)).toBeUndefined();
    },
  );

  it("refuses to serialize an editor with no session", () => {
    // `undefined` tells the editor part this editor cannot be persisted; a
    // payload with an empty id would restore as a tab addressing nothing.
    expect(serializeSessionEditor({ sessionId: "", kind: "chat" })).toBeUndefined();
  });
});

/**
 * The migration this file exists to pin, stated as the two shapes that are
 * actually on disk rather than as "v1 and v2".
 *
 * Two builds shipped before this one and each wrote its own payload. A user
 * upgrading from either has their layout in the editor part's IndexedDB memento,
 * which no code change reverts - so both shapes have to come back as the tab the
 * user left open, and a shape from neither has to be dropped rather than guessed
 * at. Written as literals on purpose: reconstructing a predecessor's payload with
 * this build's serializer would test nothing, because it would change with it.
 */
describe("payloads written by predecessors of this build", () => {
  /** Pre-view-kinds: `{ v: 1, sessionId }`. Every such tab was a transcript. */
  it("restores a pre-view-kinds tab as the transcript", () => {
    expect(deserializeSessionEditor('{"v":1,"sessionId":"s-old"}')).toEqual({
      sessionId: "s-old",
      kind: DEFAULT_SESSION_VIEW_KIND,
    });
  });

  /** With view kinds: `{ v: 2, sessionId, kind }`, both kinds round-tripping. */
  it("restores a tab written with a view kind as that kind", () => {
    expect(deserializeSessionEditor('{"v":2,"sessionId":"s-new","kind":"chat"}')).toEqual({
      sessionId: "s-new",
      kind: "chat",
    });
    expect(deserializeSessionEditor('{"v":2,"sessionId":"s-new","kind":"diff"}')).toEqual({
      sessionId: "s-new",
      kind: "diff",
    });
  });

  /**
   * And a genuinely unknown version is still dropped, which is the half the
   * migration could quietly cost. `v` is not a number line to walk forward along
   * - anything outside the set this build understands is declined, in both
   * directions, so a downgrade drops one tab instead of restoring a lie.
   */
  it("drops a payload from a version it does not know, in either direction", () => {
    for (const raw of [
      JSON.stringify({ v: SERIALIZED_VERSION + 1, sessionId: "s-1", kind: "chat" }),
      JSON.stringify({ v: 99, sessionId: "s-1", kind: "chat" }),
      JSON.stringify({ v: 0, sessionId: "s-1" }),
      JSON.stringify({ sessionId: "s-1" }),
      JSON.stringify({ v: "1", sessionId: "s-1" }),
      JSON.stringify({ v: "2", sessionId: "s-1", kind: "chat" }),
    ]) {
      expect(() => deserializeSessionEditor(raw)).not.toThrow();
      expect(deserializeSessionEditor(raw), raw).toBeUndefined();
    }
  });

  /**
   * The v1 migration must not become a hole in the id check: a v1 payload with
   * no usable session id is as unrestorable as any other, and reading it as a
   * chat tab would produce a pane addressing nothing.
   */
  it("does not let the v1 path smuggle in a payload with no session", () => {
    for (const raw of [
      JSON.stringify({ v: 1 }),
      JSON.stringify({ v: 1, sessionId: "" }),
      JSON.stringify({ v: 1, sessionId: 7 }),
    ]) {
      expect(deserializeSessionEditor(raw), raw).toBeUndefined();
    }
  });
});
