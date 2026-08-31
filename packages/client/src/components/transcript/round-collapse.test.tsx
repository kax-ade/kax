import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";

import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { roundSlot } from "../../store/roundMemory.js";
import { TranscriptRuntimeProvider, TranscriptThread } from "./Transcript.js";

/**
 * Requirement 5(c): the reader's expansion choice, and the moment a round ending discards it.
 *
 * Its own file, and a **unit** test rather than an e2e one, for one reason: this is about a state
 * *transition* — running to finished — and the scenario harness seeds a store once and cannot flip
 * it. Driving `TranscriptThread`'s `running` prop is exactly that flip, and nothing else can produce
 * it in a test.
 *
 * Every case below asserts the **store** as well as the DOM. That is deliberate: "the round looks
 * collapsed" is satisfied by a component that never wrote anything, and the property that keeps the
 * settings document from growing is that the entry is *deleted* rather than set to the default. A
 * DOM-only assertion here would be the kind of test that passes without exercising what it names.
 */

const SESSION = "s-1";

/** A prompt, a tool call, and an answer: one round with work worth folding. */
function events(): SessionEventMsg[] {
  return [
    {
      type: "session.event", sessionId: SESSION, seq: 0, ts: "2026-09-01T10:00:00.000Z",
      event: { kind: "user_message", data: { userId: "u", name: "You", text: "run the suite" } },
    },
    {
      type: "session.event", sessionId: SESSION, seq: 1, ts: "2026-09-01T10:00:05.000Z",
      event: { kind: "tool_call", data: { toolCallId: "t-1", name: "Bash", input: { command: "pnpm test" } } },
    },
    {
      type: "session.event", sessionId: SESSION, seq: 2, ts: "2026-09-01T10:02:00.000Z",
      event: { kind: "tool_result", data: { toolCallId: "t-1", output: "3358 passed" } },
    },
    {
      type: "session.event", sessionId: SESSION, seq: 3, ts: "2026-09-01T10:02:04.000Z",
      event: { kind: "assistant_text", data: { text: "Green." } },
    },
  ];
}

/** The round's key is its prompt's message id, which `convert.ts` mints from session, seq and index. */
const ROUND_KEY = `${SESSION}:0:0`;

function mount(running: boolean) {
  const store = createSessionStore();
  const controller = {} as Controller;
  const view = render(
    <AppProvider value={{ store, controller }}>
      <TranscriptRuntimeProvider events={events()} sessionId={SESSION}>
        <TranscriptThread running={running} />
      </TranscriptRuntimeProvider>
    </AppProvider>,
  );
  const rerender = (next: boolean) =>
    view.rerender(
      <AppProvider value={{ store, controller }}>
        <TranscriptRuntimeProvider events={events()} sessionId={SESSION}>
          <TranscriptThread running={next} />
        </TranscriptRuntimeProvider>
      </AppProvider>,
    );
  return { store, view, rerender };
}

/**
 * The round's fold control.
 *
 * Scoped to `[data-round-header]` rather than taking the round's first `button[aria-expanded]`, which
 * is what this reached for first and which is wrong: with a store behind the transcript the speaker's
 * name is a `UserCard` trigger, and that carries `aria-expanded` and comes first in the round.
 */
function header(): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-round="${ROUND_KEY}"] [data-round-header] button`);
  if (!found) throw new Error("no round header");
  return found;
}

function expanded(): boolean {
  return header().getAttribute("aria-expanded") === "true";
}

function override(store: ReturnType<typeof createSessionStore>): boolean | undefined {
  return store.getState().roundMemory[roundSlot(SESSION, ROUND_KEY)];
}

describe("a round's expansion", () => {
  it("shows a running round's work with no entry written, because that is the default", () => {
    const { store } = mount(true);
    expect(expanded()).toBe(true);
    // Nothing stored: agreeing with the default is not a choice, and storing one per round would
    // grow a document that is rewritten whole on every write.
    expect(override(store)).toBeUndefined();
  });

  it("folds a finished round's work with no entry written either", () => {
    const { store } = mount(false);
    expect(expanded()).toBe(false);
    expect(override(store)).toBeUndefined();
    // The answer is still on screen; it is the work that is gone.
    expect(screen.getByText("Green.")).toBeDefined();
  });

  it("records a disagreement, and drops it again when the reader agrees back", () => {
    const { store } = mount(false);
    fireEvent.click(header());
    expect(expanded()).toBe(true);
    expect(override(store)).toBe(true);

    fireEvent.click(header());
    expect(expanded()).toBe(false);
    // Deleted rather than stored as `false`. This is the property that makes the memory self-pruning.
    expect(override(store)).toBeUndefined();
  });

  it("collapses a round that ends, and discards the choice the reader made while it ran", () => {
    // The whole of 5(c). The reader collapsed a running round, then let it finish: the choice was
    // about watching work happen and must not outlive it in either direction.
    const { store, rerender } = mount(true);
    fireEvent.click(header());
    expect(expanded()).toBe(false);
    expect(override(store)).toBe(false);

    rerender(false);
    expect(expanded()).toBe(false);
    expect(override(store)).toBeUndefined();
  });

  it("collapses a round that ends while the reader had it open", () => {
    const { store, rerender } = mount(true);
    // Expanded by default; opening it explicitly is what leaves an entry to be discarded.
    fireEvent.click(header());
    fireEvent.click(header());
    expect(expanded()).toBe(true);

    rerender(false);
    expect(expanded()).toBe(false);
    expect(override(store)).toBeUndefined();
  });

  it("does not discard a remembered choice when a finished round merely mounts", () => {
    /*
      The guard `useAutoCollapseOnEnd` seeds its ref for, and the one most easily got wrong. Every
      round in a scrollback mounts already-finished; if that read as "just ended", opening a
      conversation would silently wipe every remembered "keep this one open" on the first commit -
      and the feature would look like it simply did not persist.
    */
    const { store } = mount(false);
    fireEvent.click(header());
    expect(override(store)).toBe(true);

    // A fresh mount over the same store, which is what reopening the pane is.
    const controller = {} as Controller;
    render(
      <AppProvider value={{ store, controller }}>
        <TranscriptRuntimeProvider events={events()} sessionId={SESSION}>
          <TranscriptThread running={false} />
        </TranscriptRuntimeProvider>
      </AppProvider>,
    );
    expect(override(store)).toBe(true);
    // Both copies read it, so every header on the page must agree the round is open.
    const headers = [...document.querySelectorAll(`[data-round="${ROUND_KEY}"] [data-round-header] button`)];
    expect(headers).toHaveLength(2);
    expect(headers.every((el) => el.getAttribute("aria-expanded") === "true")).toBe(true);
  });
});
