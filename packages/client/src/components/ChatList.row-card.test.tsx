import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { SessionRow } from "./ChatList.js";

/**
 * **A session row's card is for the row, not for its buttons** (`hoverCard.ts`).
 *
 * The row carries Pin, Archive and `...`, each with its own tooltip. The card used to open after
 * resting anywhere on the row -- including on one of those -- and cover the label saying what the
 * button does. It now opens only over the rest of the row, and closes when the pointer reaches a
 * button. Its own file because the card's delay *is* the behaviour, so these run on fake timers.
 */

const session: SessionSummary = {
  sessionId: "s-1",
  machineId: "m-1",
  vendor: "claude",
  cwd: "C:/work/cadre",
  name: "Fix the transport race",
  status: "running",
  startedAt: "2026-06-15T09:00:00.000Z",
  lastSeq: -1,
  state: "alive" as const,
};

function mount() {
  const store = createSessionStore();
  render(
    <AppProvider value={{ store, controller: { setSessionDone: vi.fn() } as unknown as Controller }}>
      <ul>
        <SessionRow session={session} title="Fix the transport race" when="2m ago" active={false} mentions={0} onOpenSession={vi.fn()} />
      </ul>
    </AppProvider>,
  );
}

const card = () => screen.queryByLabelText("details for Fix the transport race");
const row = () => screen.getByRole("button", { name: /^open session Fix the transport race/ });
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("the session row's card", () => {
  it("opens after the pointer rests on the row", () => {
    mount();
    fireEvent.pointerOver(row());
    advance(750);
    expect(card()).not.toBeNull();
  });

  it.each([
    ["pin session Fix the transport race"],
    ["archive session Fix the transport race"],
    ["more actions for Fix the transport race"],
  ])("does not open while the pointer rests on %s", (name) => {
    mount();
    fireEvent.pointerOver(screen.getByRole("button", { name }));
    advance(1000);
    expect(card()).toBeNull();
  });

  it("closes when the pointer moves from the row onto a button, and cancels a pending open", () => {
    mount();
    fireEvent.pointerOver(row());
    advance(750);
    expect(card()).not.toBeNull();
    fireEvent.pointerOver(screen.getByRole("button", { name: "pin session Fix the transport race" }));
    expect(card()).toBeNull();

    fireEvent.pointerOver(row());
    advance(400);
    fireEvent.pointerOver(screen.getByRole("button", { name: "more actions for Fix the transport race" }));
    advance(1000);
    expect(card()).toBeNull();
  });

  it("does not restart its countdown as the pointer moves between the row's own children", () => {
    mount();
    fireEvent.pointerOver(row());
    advance(500);
    fireEvent.pointerOver(row().querySelector("span")!);
    advance(250);
    expect(card()).not.toBeNull();
  });
});
