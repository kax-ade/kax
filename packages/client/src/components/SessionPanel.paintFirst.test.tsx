import { render, screen } from "@testing-library/react";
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

  it("still says it is loading when nothing has arrived yet", () => {
    mount(false);
    expect(screen.getByText(/Loading this conversation/)).toBeTruthy();
  });
});
