import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { SessionRoundsResultMsg } from "@cadre/protocol";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { SessionPanel } from "./SessionPanel.js";

/**
 * A cold open waits for the indexed presentation instead of flashing an intermediate replay.
 */

/** A controller whose round index never answers, and whose every other method is a quiet spy. */
function controllerWithPendingIndex(readRounds = vi.fn(() => new Promise<SessionRoundsResultMsg>(() => {}))): Controller {
  const spies = new Map<string, (...args: unknown[]) => Promise<undefined>>();
  return new Proxy({}, {
    get(_target, key: string) {
      if (key === "readSessionRounds") return readRounds;
      if (key === "readOpeningRounds" || key === "peekSessionRounds") return undefined;
      const held = spies.get(key);
      if (held !== undefined) return held;
      const spy = vi.fn(async () => undefined);
      spies.set(key, spy);
      return spy;
    },
  }) as unknown as Controller;
}

function mount(withEvents: boolean, controller = controllerWithPendingIndex()) {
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
  render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
}

describe("SessionPanel's first paint", () => {
  it("keeps held replay contents hidden while the round index is still on its way", async () => {
    mount(true);
    expect(screen.queryByText(/what the agent last said/)).toBeNull();
    await waitFor(() => expect(document.querySelector('[data-transcript-first-paint="loading"]')).not.toBeNull());
    expect(screen.queryByText(/what the agent last said/)).toBeNull();
  });

  it("shows replay within a short opening budget even when the index never settles", async () => {
    mount(true);
    expect(screen.queryByText(/what the agent last said/)).toBeNull();
    await waitFor(() => expect(screen.getByText(/what the agent last said/)
      .closest('[data-transcript-first-paint="visible"]')).not.toBeNull(), { timeout: 3_000 });
  });

  it("replaces an unanswered opening with an actionable retry", async () => {
    const read = vi.fn(() => new Promise<SessionRoundsResultMsg>(() => {}));
    mount(false, controllerWithPendingIndex(read));
    const retry = await screen.findByRole("button", { name: "Retry" }, { timeout: 3_000 });
    expect(screen.queryByText("Loading this conversation...")?.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    fireEvent.click(retry);
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("retains retry when a stalled index finally answers with no rounds", async () => {
    let answer!: (page: SessionRoundsResultMsg) => void;
    const read = vi.fn(() => new Promise<SessionRoundsResultMsg>((resolve) => { answer = resolve; }));
    mount(false, controllerWithPendingIndex(read));
    await screen.findByRole("button", { name: "Retry" }, { timeout: 3_000 });
    await act(async () => {
      answer({ type: "session.rounds.result", requestId: "r", sessionId: "s-1",
        machineId: "local", count: 0, rounds: [], events: [], hasMore: false });
    });
    expect(screen.getByRole("button", { name: "Retry" })).not.toBeNull();
  });

  /**
   * Reconcile replay and index before revealing: messages must appear exactly once, including a
   * newer turn that only the replay has seen.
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
    expect(screen.queryByText(/the answer given/)).toBeNull();
    await act(async () => {
      answer({
        type: "session.rounds.result", requestId: "r", machineId: "local", sessionId: "s-1", count: 1, hasMore: false, events: [],
        rounds: [{ id: "round-0", head: prompt, tail: reply, prompt, response: reply, startedAt: ts, endedAt: ts,
          toolCalls: 0, complete: true, outcome: "done", truncated: false }],
      });
    });
    await waitFor(() => expect(document.querySelector('[data-transcript-first-paint="visible"]')).not.toBeNull());
    expect(screen.getAllByText(/the question asked/)).toHaveLength(1);
    expect(screen.getAllByText(/the answer given/)).toHaveLength(1);
    expect(screen.getAllByText(/a follow-up only the replay has/)).toHaveLength(1);
  });

  it("still says it is loading when nothing has arrived yet", () => {
    mount(false);
    expect(screen.getByText(/Loading this conversation/)).toBeTruthy();
  });
});
