import { beforeEach, describe, expect, it } from "vitest";
import { createSessionStore } from "./store.js";
import { loadSessionPins, sessionPinKey } from "./sessionPins.js";
import { applyMachineSessionView } from "../components/session-list.js";
import type { SessionSummary } from "@cadre/protocol";

describe("session pins", () => {
  beforeEach(() => localStorage.clear());
  it("persists pin and unpin across store reloads without crossing machines", () => {
    const store = createSessionStore();
    store.getState().setSessionPinned("m", "s", true);
    const restored = createSessionStore();
    expect(restored.getState().pinnedSessions[sessionPinKey("m", "s")]).toBe(true);
    expect(restored.getState().pinnedSessions[sessionPinKey("other", "s")]).toBeUndefined();
    restored.getState().setSessionPinned("m", "s", false);
    expect(createSessionStore().getState().pinnedSessions).toEqual({});
  });
  it("ignores malformed saved preferences", () => {
    expect(loadSessionPins({ nope: true, '["m","s"]': false, '["m",2]': true })).toEqual({});
  });
  it("keeps older pins above recent sessions in either sort mode and restores filtering on unpin", () => {
    const old: SessionSummary = { sessionId: "old", machineId: "m", vendor: "codex", cwd: "/work",
      name: "old", status: "ended", state: "dead", startedAt: "2020-01-01T00:00:00Z", lastSeq: 0 };
    const recent = { ...old, sessionId: "recent", startedAt: "2026-09-08T00:00:00Z" };
    for (const sort of ["activity", "created"] as const) {
      const view = { sort, window: "7d" as const };
      expect(applyMachineSessionView([recent, old], view, new Map(), undefined, Date.parse("2026-09-08"), undefined,
        { [sessionPinKey("m", "old")]: true }).map(s => s.sessionId)).toEqual(["old", "recent"]);
      expect(applyMachineSessionView([recent, old], view, new Map(), undefined, Date.parse("2026-09-08"))
        .map(s => s.sessionId)).toEqual(["recent"]);
    }
  });
});
