import { act, render, screen, waitFor } from "@testing-library/react";
import type { SessionRoundsResultMsg } from "@cadre/protocol";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { SessionPanel } from "./SessionPanel.js";

/**
 * A first open paints what it already holds, without waiting for the round index.
 *
 * The indexed view has nothing to draw until `session.rounds` answers, and it used to stand in for
 * the whole pane until then: "Loading this conversation..." over a transcript the attach replay had
 * already delivered. On a first open the index is the slowest of the three replies, so it set the
 * open time - measured on sixteen conversations, the pane became readable 20-70 ms after the index
 * landed, every time, while the first events had been held for hundreds of milliseconds.
 */

/** A controller whose round index never answers, and whose every other method is a quiet spy. */
function controllerWithPendingIndex(): Controller {
  const spies = new Map<string, (...args: unknown[]) => Promise<undefined>>();
  return new Proxy({}, {
    get(_target, key: string) {
      if (key === "readSessionRounds") return () => new Promise(() => {});
      const held = spies.get(key);
      if (held !== undefined) return held;
      const spy = vi.fn(async () => undefined);
      spies.set(key, spy);
      return spy;
    },
  }) as unknown as Controller;
}

function mount(withEvents: boolean) {
  const store = createSessionStore();
  store.getState().applyEvent({
    type: "session.lifecycle", sessionId: "s-1", change: "created",
    summary: {
      sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/repo",
      name: "a conversation", status: "running", startedAt: "2026-09-10T10:00:00Z",
      lastSeq: withEvents ? 0 : -1, state: "alive",
    },
  });
  if (withEvents) {
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-09-10T10:00:00Z",
      event: { kind: "assistant_text", data: { text: "what the agent last said" } },
    });
  }
  render(<AppProvider value={{ store, controller: controllerWithPendingIndex() }}><SessionPanel sessionId="s-1" /></AppProvider>);
}

describe("SessionPanel's first paint", () => {
  it("shows the transcript it holds while the round index is still on its way", () => {
    mount(true);
    expect(screen.getByText(/what the agent last said/)).toBeTruthy();
    expect(screen.queryByText(/Loading this conversation/)).toBeNull();
  });

  /**
   * The switch is the risky part: the plain view is replaced by the indexed one when the index
   * lands, and the messages it already showed must be there exactly once afterwards - neither
   * dropped by the swap nor drawn twice, once from the replay and once from the round's preview.
   */
  it("shows each held message exactly once after the index arrives", async () => {
    let answer!: (page: SessionRoundsResultMsg) => void;
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "s-1", change: "created",
      summary: {
        sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/repo",
        name: "a conversation", status: "running", startedAt: "2026-09-10T10:00:00Z", lastSeq: 1, state: "alive",
      },
    });
    const ts = "2026-09-10T10:00:00.000Z";
    const prompt = { seq: 0, ts, event: { kind: "user_message" as const, data: { text: "the question asked" } } };
    const reply = { seq: 1, ts, event: { kind: "assistant_text" as const, data: { text: "the answer given" } } };
    // Held, and not in the index: the start of a turn the index has not seen yet. It must survive the swap.
    const newer = { seq: 2, ts: "2026-09-10T10:00:05.000Z", event: { kind: "user_message" as const, data: { text: "a follow-up only the replay has" } } };
    for (const held of [prompt, reply, newer]) store.getState().applyEvent({ type: "session.event", sessionId: "s-1", ...held });
    const controller = controllerWithPendingIndex();
    const reading = new Proxy(controller as object, {
      get(target, key: string) {
        if (key === "readSessionRounds") return () => new Promise<SessionRoundsResultMsg>((resolve) => { answer = resolve; });
        return (target as Record<string, unknown>)[key];
      },
    }) as unknown as Controller;
    render(<AppProvider value={{ store, controller: reading }}><SessionPanel sessionId="s-1" /></AppProvider>);
    // Before the index: the plain view, already readable.
    expect(screen.getAllByText(/the answer given/)).toHaveLength(1);
    await act(async () => {
      answer({
        type: "session.rounds.result", requestId: "r", machineId: "local", sessionId: "s-1", count: 1, hasMore: false, events: [],
        rounds: [{ id: "round-0", head: prompt, tail: reply, prompt, response: reply, startedAt: ts, endedAt: ts,
          toolCalls: 0, complete: true, outcome: "done", truncated: false }],
      });
    });
    // After it: the indexed view, and still exactly one of each.
    await waitFor(() => expect(document.querySelector("[data-round]")).not.toBeNull());
    expect(screen.getAllByText(/the question asked/)).toHaveLength(1);
    expect(screen.getAllByText(/the answer given/)).toHaveLength(1);
    expect(screen.getAllByText(/a follow-up only the replay has/)).toHaveLength(1);
  });

  it("still says it is loading when nothing has arrived yet", () => {
    mount(false);
    expect(screen.getByText(/Loading this conversation/)).toBeTruthy();
  });
});
