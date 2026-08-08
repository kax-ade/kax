import { describe, expect, it } from "vitest";
import {
  DEFAULT_SESSION_VIEW_KIND,
  deserializeSessionEditor,
  sessionEditorLabel,
  sessionEditorMatches,
  serializeSessionEditor,
} from "./sessionEditorInput.js";

describe("session editor identity", () => {
  it("treats the same session and kind as the same editor", () => {
    expect(sessionEditorMatches({ sessionId: "a", kind: "chat" }, { sessionId: "a", kind: "chat" })).toBe(true);
  });

  it("treats different kinds of one session as different editors", () => {
    // The whole point: without this, opening the diff view focuses the chat tab.
    expect(sessionEditorMatches({ sessionId: "a", kind: "chat" }, { sessionId: "a", kind: "diff" })).toBe(false);
  });

  it("treats the same kind of different sessions as different editors", () => {
    expect(sessionEditorMatches({ sessionId: "a", kind: "chat" }, { sessionId: "b", kind: "chat" })).toBe(false);
  });
});

describe("session editor labels", () => {
  it("leaves the chat tab undecorated", () => {
    expect(sessionEditorLabel("build the thing", "chat")).toBe("build the thing");
  });

  it("distinguishes a second tab of the same session", () => {
    // Two identically-labelled tabs for one session are indistinguishable to the user.
    expect(sessionEditorLabel("build the thing", "diff")).toBe("build the thing (diff)");
  });
});

describe("session editor serialization", () => {
  it("round-trips a kind", () => {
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

  it("rejects an unknown kind rather than rendering an empty pane", () => {
    expect(deserializeSessionEditor(JSON.stringify({ v: 2, sessionId: "s-1", kind: "terminal" }))).toBeUndefined();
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
});
