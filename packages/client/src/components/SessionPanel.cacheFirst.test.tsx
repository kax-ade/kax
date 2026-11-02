import { act, render, screen, waitFor } from "@testing-library/react";
import type { SessionEventMsg } from "@cadre/protocol";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { SessionPanel } from "./SessionPanel.js";

/**
 * A first open paints the copy this window kept last time, while the daemon's own is on its way.
 *
 * Measured on a production build: a first open after a restart was readable 549 ms (median) after
 * the press, a re-open with the events already held 153 ms. The gap is the wait for the daemon, and
 * the cached copy is what fills it - drawn only, and cut away wherever the daemon has spoken.
 */

/** A controller whose round index never answers and whose cache answers `cached`. */
function controllerWith(cached: readonly SessionEventMsg[] | undefined) {
  const readCachedTranscript = vi.fn(async () => cached);
  const spies = new Map<string, (...args: unknown[]) => Promise<undefined>>();
  const controller = new Proxy({}, {
    get(_target, key: string) {
      if (key === "readSessionRounds") return () => new Promise(() => {});
      if (key === "readCachedTranscript") return readCachedTranscript;
      if (key === "readCachedTranscriptView") return undefined;
      const held = spies.get(key);
      if (held !== undefined) return held;
      const spy = vi.fn(async () => undefined);
      spies.set(key, spy);
      return spy;
    },
  }) as unknown as Controller;
  return { controller, readCachedTranscript };
}

function event(seq: number, ts: string, kind: "user_message" | "assistant_text", text: string): SessionEventMsg {
  return { type: "session.event", sessionId: "s-1", seq, ts, event: { kind, data: { text } } } as SessionEventMsg;
}

function storeWith(held: readonly SessionEventMsg[]) {
  const store = createSessionStore();
  store.getState().applyEvent({
    type: "session.lifecycle", sessionId: "s-1", change: "created",
    summary: {
      sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/repo",
      name: "a conversation", status: "ended", startedAt: "2026-09-10T10:00:00Z",
      lastSeq: 40, state: "dead",
    },
  });
  for (const e of held) store.getState().applyEvent(e);
  return store;
}

// Kept from a previous run: the daemon numbered these 0 and 1 then, and numbers its ring from 0 again now.
const cachedOpening = event(0, "2026-09-10T10:00:00.000Z", "user_message", "the question asked last week");
const cachedReply = event(1, "2026-09-10T10:00:01.000Z", "assistant_text", "the answer given last week");

describe("SessionPanel's cache-first paint", () => {
  it("draws the kept copy instead of a loading line while the daemon has sent nothing", async () => {
    const store = storeWith([]);
    const { controller } = controllerWith([cachedOpening, cachedReply]);
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
    await waitFor(() => expect(screen.getByText(/the answer given last week/)).toBeTruthy());
    expect(screen.queryByText(/Loading this conversation/)).toBeNull();
  });

  /**
   * The seam is the risky part. The daemon's replay restarts its numbering, so the only key shared
   * with the copy is the vendor's clock: what the daemon has sent replaces the copy from its oldest
   * stamp on, and only what precedes that is drawn from the copy - once each, never twice.
   */
  it("gives way to the daemon from its oldest event on, drawing each message once", async () => {
    const store = storeWith([]);
    const { controller } = controllerWith([cachedOpening, cachedReply]);
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
    await waitFor(() => expect(screen.getByText(/the answer given last week/)).toBeTruthy());
    act(() => {
      // The same reply under a *different* seq, plus what was said since.
      store.getState().applyEvent(event(0, "2026-09-10T10:00:01.000Z", "assistant_text", "the answer given last week"));
      store.getState().applyEvent(event(1, "2026-09-11T09:00:00.000Z", "user_message", "a follow-up the copy never saw"));
    });
    await waitFor(() => expect(screen.getByText(/a follow-up the copy never saw/)).toBeTruthy());
    expect(screen.getAllByText(/the answer given last week/)).toHaveLength(1);
    expect(screen.getAllByText(/the question asked last week/)).toHaveLength(1);
  });

  /**
   * An empty history page is an answer too - "nothing before the ring" - and the copy must not
   * outlive it. Retiring on the first *non-empty* page would leave last week's opening drawn above
   * a ring the daemon has just said is the whole conversation.
   */
  it("retires the copy on the first history answer, even an empty one", async () => {
    const store = storeWith([]);
    const { controller } = controllerWith([cachedOpening, cachedReply]);
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
    await waitFor(() => expect(screen.getByText(/the question asked last week/)).toBeTruthy());
    act(() => {
      store.getState().applyEvent(event(0, "2026-09-11T09:00:00.000Z", "user_message", "all the daemon has"));
    });
    // Still drawn: the ring starts after it, and no history page has answered yet.
    await waitFor(() => expect(screen.getByText(/all the daemon has/)).toBeTruthy());
    expect(screen.getByText(/the question asked last week/)).toBeTruthy();
    act(() => {
      store.getState().applyHistoryPage("s-1", { events: [], hasMore: false });
    });
    await waitFor(() => expect(screen.queryByText(/the question asked last week/)).toBeNull());
    expect(screen.getByText(/all the daemon has/)).toBeTruthy();
    // The history budget can evict the slice to a tombstone; that is still an answer, not its absence.
    act(() => {
      store.getState().patchContext("local", (ctx) => {
        ctx.history.set("s-1", { events: [], hasMore: true, evicted: true });
      });
    });
    expect(store.getState().history.get("s-1")?.evicted).toBe(true);
    // A negative claim, so give the transcript the time a re-render would take before making it.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(screen.queryByText(/the question asked last week/)).toBeNull();
  });

  it("does not consult the copy for a pane that already holds the conversation", async () => {
    const store = storeWith([event(0, "2026-09-10T10:00:00.000Z", "assistant_text", "what the daemon sent")]);
    const { controller, readCachedTranscript } = controllerWith([cachedOpening, cachedReply]);
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.getByText(/what the daemon sent/)).toBeTruthy();
    expect(readCachedTranscript).not.toHaveBeenCalled();
    expect(screen.queryByText(/last week/)).toBeNull();
  });

  it("still says it is loading when there is no copy to draw", async () => {
    const store = storeWith([]);
    const { controller, readCachedTranscript } = controllerWith(undefined);
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
    await waitFor(() => expect(readCachedTranscript).toHaveBeenCalledWith("s-1", "local"));
    expect(screen.getByText(/Loading this conversation/)).toBeTruthy();
  });
});
