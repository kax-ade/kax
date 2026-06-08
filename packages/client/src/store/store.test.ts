import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { DaemonEventMsg, SessionSummary } from "@cadre/protocol";
import { createSessionStore } from "./store.js";
import { BUILTIN_THEMES } from "../theme/builtins/index.js";
import { DEFAULT_FONTS } from "../theme/fonts.js";

const summary: SessionSummary = {
  sessionId: "s-1",
  machineId: "m-1",
  vendor: "claude",
  cwd: "/x",
  status: "running",
  startedAt: "2026-06-08T10:00:00Z",
  lastSeq: -1,
  class: "app-managed",
};

function ev(seq: number, text: string): DaemonEventMsg {
  return { type: "session.event", sessionId: "s-1", seq, ts: "2026-06-08T10:00:00Z", event: { kind: "assistant_text", data: { text } } };
}

describe("session store", () => {
  it("adds and removes sessions from lifecycle events", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary });
    expect(store.getState().sessions.get("s-1")?.status).toBe("running");

    store.getState().applyEvent({
      type: "session.lifecycle",
      sessionId: "s-1",
      change: "ended",
      summary: { ...summary, status: "ended" },
    });
    expect(store.getState().sessions.get("s-1")?.status).toBe("ended");
  });

  it("populates sessions from session.list.result", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.list.result", sessions: [summary] });
    expect(store.getState().sessions.size).toBe(1);
  });

  it("appends transcript events ordered and deduped by seq", () => {
    const store = createSessionStore();
    store.getState().applyEvent(ev(0, "a"));
    store.getState().applyEvent(ev(1, "b"));
    store.getState().applyEvent(ev(1, "b-dup")); // duplicate seq ignored
    const transcript = store.getState().transcripts.get("s-1") ?? [];
    expect(transcript.map((e) => e.seq)).toEqual([0, 1]);
  });

  it("orders out-of-order replay by seq", () => {
    const store = createSessionStore();
    store.getState().applyEvent(ev(2, "c"));
    store.getState().applyEvent(ev(0, "a"));
    store.getState().applyEvent(ev(1, "b"));
    const transcript = store.getState().transcripts.get("s-1") ?? [];
    expect(transcript.map((e) => e.seq)).toEqual([0, 1, 2]);
  });

  it("auto-selects a newly-created app-managed session when a takeover is pending", () => {
    const store = createSessionStore();
    store.getState().setPendingTakeover(true);

    const forked: SessionSummary = { ...summary, sessionId: "s-forked" };
    store.getState().applyEvent({
      type: "session.lifecycle",
      sessionId: "s-forked",
      change: "created",
      summary: forked,
    });

    expect(store.getState().activeSessionId).toBe("s-forked");
    expect(store.getState().pendingTakeover).toBe(false);
  });

  it("does not auto-select a created session when no takeover is pending", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle",
      sessionId: "s-1",
      change: "created",
      summary,
    });
    expect(store.getState().activeSessionId).toBeUndefined();
  });
});

describe("settings persistence", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("persists daemonUrl and restores it in a new store", () => {
    createSessionStore().getState().setDaemonUrl("ws://example:9999");
    expect(createSessionStore().getState().daemonUrl).toBe("ws://example:9999");
  });

  it("persists userId and restores it in a new store", () => {
    createSessionStore().getState().setUserId("alice");
    expect(createSessionStore().getState().userId).toBe("alice");
  });

  it("falls back to defaults when storage is empty", () => {
    const state = createSessionStore().getState();
    expect(state.daemonUrl).toBe("ws://127.0.0.1:7878");
    expect(state.userId).toMatch(/^gui-/);
  });

  it("falls back to defaults on corrupt stored JSON", () => {
    localStorage.setItem("cadre.settings", "{not valid json");
    expect(createSessionStore().getState().daemonUrl).toBe("ws://127.0.0.1:7878");
  });
});

describe("theme slice", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("defaults to quiet-editorial / system and exposes setters", () => {
    const store = createSessionStore();
    expect(store.getState().themeId).toBe("quiet-editorial");
    expect(store.getState().themeMode).toBe("system");
    expect(store.getState().availableThemes).toEqual([]);

    store.getState().setAvailableThemes(BUILTIN_THEMES);
    store.getState().setThemeId("warm-refined");
    store.getState().setThemeMode("dark");

    expect(store.getState().availableThemes).toHaveLength(3);
    expect(store.getState().themeId).toBe("warm-refined");
    expect(store.getState().themeMode).toBe("dark");
  });

  it("persists themeId + themeMode across store instances", () => {
    createSessionStore().getState().setThemeId("technical-precision");
    expect(createSessionStore().getState().themeId).toBe("technical-precision");
  });

  it("defaults fonts to DEFAULT_FONTS, sets and persists them", () => {
    const store = createSessionStore();
    expect(store.getState().fonts).toEqual(DEFAULT_FONTS);

    store.getState().setFonts({ display: "Instrument Serif", body: "Figtree", mono: "JetBrains Mono" });
    expect(store.getState().fonts.display).toBe("Instrument Serif");
    expect(createSessionStore().getState().fonts.body).toBe("Figtree");
  });
});
