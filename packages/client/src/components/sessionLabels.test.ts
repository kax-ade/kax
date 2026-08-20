/**
 * The guard that keeps tab titles off the hot path.
 *
 * `store.subscribe` fires for every transcript line and for every unrelated write,
 * and a label refresh is not cheap: it composes a title per open tab and, before
 * the value guard in `panes.tsx`, fired a workbench label-change event for each
 * one. These pin down *when* a refresh is allowed to happen.
 */

import { describe, expect, it, vi } from "vitest";
import type { DaemonEventMsg, SessionSummary } from "@cadre/protocol";

import { createSessionStore } from "../store/store.js";
import { watchSessionLabels } from "./sessionLabels.js";

const summary: SessionSummary = {
  sessionId: "s-1",
  machineId: "m-1",
  vendor: "claude",
  cwd: "/x",
  // Unnamed, so the title comes from the transcript - the case that makes a refresh
  // cost a transcript walk per tab rather than a field read.
  name: "",
  status: "running",
  startedAt: "2026-06-08T10:00:00Z",
  lastSeq: -1,
  state: "alive" as const,
};

const userMessage = (seq: number, text: string): DaemonEventMsg => ({
  type: "session.event",
  sessionId: "s-1",
  seq,
  ts: "2026-06-08T10:00:00Z",
  event: { kind: "user_message", data: { text } },
});

function harness() {
  const store = createSessionStore();
  const refresh = vi.fn();
  let source: ((sessionId: string) => string | undefined) | undefined;
  const stop = watchSessionLabels(store, (s) => { source = s; }, refresh);
  return { store, refresh, stop, label: (id: string) => source?.(id) };
}

describe("session label watch", () => {
  /**
   * The source is installed **once**, so it must not close over a state snapshot.
   * It used to, which is why it was re-pushed on every notification.
   */
  it("resolves titles against the current store, not the state at install time", () => {
    const { store, label } = harness();
    expect(label("s-1")).toBeUndefined();

    store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary });
    store.getState().applyEvent(userMessage(0, "fix the parser"));

    expect(label("s-1")).toBe("fix the parser");
  });

  /**
   * **Switching sessions must not refresh a single label.** The active session id
   * is not an input to any title, and this is the write a session switch makes.
   */
  it("does not refresh when a write touches neither sessions nor transcripts", () => {
    const { store, refresh } = harness();
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary });
    refresh.mockClear();

    store.getState().setActiveSession("s-1");
    store.getState().setActiveSession(undefined);
    store.getState().setUserId("tester");

    expect(refresh).not.toHaveBeenCalled();
  });

  it("refreshes once when a transcript event arrives", () => {
    const { store, refresh } = harness();
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary });
    refresh.mockClear();

    store.getState().applyEvent(userMessage(0, "fix the parser"));

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  /**
   * A re-delivered replay - what every resume produces, since `buffered(fromSeq)`
   * is inclusive - must not reach the labels at all. The store drops the publish
   * (see `patchContext`), so this also fences that fix from the consumer's side.
   */
  it("does not refresh for a transcript event already held", () => {
    const { store, refresh } = harness();
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary });
    store.getState().applyEvent(userMessage(0, "fix the parser"));
    refresh.mockClear();

    store.getState().applyEvent(userMessage(0, "fix the parser"));

    expect(refresh).not.toHaveBeenCalled();
  });

  it("stops refreshing once unsubscribed", () => {
    const { store, refresh, stop } = harness();
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary });
    stop();
    refresh.mockClear();

    store.getState().applyEvent(userMessage(0, "fix the parser"));

    expect(refresh).not.toHaveBeenCalled();
  });

  /**
   * A draft tab, which is not a session and has no transcript to derive a title from.
   *
   * Named after the machine, because one draft per machine is the whole model -- so that is the only
   * thing that tells two draft tabs apart. Falls back to the raw id for a machine the roster does not
   * name, which is the same rule `panes.tsx` applies to a session it cannot title: the id is still an
   * answer, and a row of identical "New chat" tabs is not.
   */
  it("names a draft tab after its machine, falling back to the machine id", () => {
    const { store, label } = harness();
    store.getState().setMachines([{
      machineId: "m-1", name: "Studio", online: true, capabilities: [],
      lastSeenAt: "2026-06-08T10:00:00Z",
    }]);

    expect(label("draft:m-1")).toBe("New chat · Studio");
    expect(label("draft:m-unknown")).toBe("New chat · m-unknown");
    // And a real session is untouched by the branch.
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created", summary });
    expect(label("s-1")).not.toMatch(/New chat/);
  });
});
