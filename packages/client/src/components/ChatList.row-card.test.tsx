import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { SessionRow } from "./ChatList.js";
import { CARD_CLICK_PAUSE_MS } from "./hoverCard.js";

/**
 * **A session row's card is for the row, not for its buttons** (`hoverCard.ts`).
 *
 * The row carries Pin, Archive and `...`, each with its own tooltip. The card used to open after
 * resting anywhere on the row -- including on one of those -- and cover the label saying what the
 * button does. It now opens only over the rest of the row, and closes when the pointer reaches a
 * button after a short crossing grace period. Its own file because the timings are the behaviour:
 * it opens at once, gives way to any other card, and steps aside for a second on a click.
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

function mount(summary: SessionSummary = session, other?: SessionSummary) {
  const store = createSessionStore();
  render(
    <AppProvider value={{ store, controller: { setSessionDone: vi.fn() } as unknown as Controller }}>
      <ul>
        <SessionRow session={summary} title="Fix the transport race" when="2m ago" active={false} mentions={0} onOpenSession={vi.fn()} />
        {other ? <SessionRow session={other} title={other.name} when="5m ago" active={false} mentions={0} onOpenSession={vi.fn()} /> : null}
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
  it.each(["claude", "codex", "gemini"] as const)("places the %s provider in the status slot, separate from the timestamp", (vendor) => {
    mount({ ...session, vendor });
    const provider = row().querySelector("[data-session-provider]")!;
    expect(provider.querySelector("[data-provider-icon]")?.getAttribute("data-provider-icon")).toBe(vendor);
    expect(provider.querySelector("[data-session-status-dot]")).not.toBeNull();
    expect(provider.textContent).not.toContain("2m ago");
    expect(row().querySelector("[data-session-time]")?.textContent).toBe("2m ago");
  });
  it.each([ ["claude", "Claude"], ["codex", "Codex"], ["gemini", "Antigravity"] ] as const)("names the %s provider and recorded model", (vendor, label) => {
    mount({ ...session, vendor, model: "custom-model" });
    fireEvent.pointerOver(row());
    advance(750);
    expect(within(card()!).getByText(label)).toBeDefined();
    expect(within(card()!).getByText("custom-model")).toBeDefined();
  });

  it("shows the recorded endpoint without URL credentials", () => {
    mount({ ...session, endpoint: "https://alice:secret@gateway.example/v1?api_key=secret#secret" });
    fireEvent.pointerOver(row());
    advance(750);
    expect(card()!.textContent).toContain("https://gateway.example/v1");
    expect(card()!.textContent).not.toContain("secret");
  });

  it("closes immediately when the pointer leaves the row away from the card", () => {
    mount();
    fireEvent.pointerOver(row());
    expect(card()).not.toBeNull();
    fireEvent.pointerLeave(row().closest("li")!);
    expect(card()).toBeNull();
  });

  it("closes immediately when the pointer leaves the card", () => {
    mount();
    fireEvent.pointerOver(row());
    fireEvent.pointerEnter(card()!);
    fireEvent.pointerLeave(card()!);
    expect(card()).toBeNull();
  });

  it("opens as soon as the pointer reaches the row", () => {
    mount();
    fireEvent.pointerOver(row());
    expect(card()).not.toBeNull();
  });

  /*
    Immediate opening plus the grace on leave would otherwise leave the last row's card up beside
    the new one while the pointer runs down the list.
  */
  it("closes the card of the row the pointer came from when the next one opens", () => {
    mount(session, { ...session, sessionId: "s-2", name: "Ship the sidebar" });
    fireEvent.pointerOver(row());
    expect(card()).not.toBeNull();
    fireEvent.pointerLeave(row().closest("li")!);
    fireEvent.pointerOver(screen.getByRole("button", { name: /^open session Ship the sidebar/ }));
    expect(card()).toBeNull();
    expect(screen.queryByLabelText("details for Ship the sidebar")).not.toBeNull();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });

  /*
    The aim rule. The card opens beside the sidebar, level with its row, so the way to a button low in
    it runs across the rows below -- which must not take the slot from the card being reached for.
    jsdom lays nothing out, so the card is given the box it would have.
  */
  describe("on the way to an open card", () => {
    const other = { ...session, sessionId: "s-2", name: "Ship the sidebar" };
    const otherRow = () => screen.getByRole("button", { name: /^open session Ship the sidebar/ });
    const otherCard = () => screen.queryByLabelText("details for Ship the sidebar");
    /** Row A's card open at x 300..556, y 0..200, and the pointer gone from row A at (100, 20). */
    const leaveTowardCard = (point = { clientX: 100, clientY: 20 }) => {
      mount(session, other);
      fireEvent.pointerOver(row());
      vi.spyOn(card()!, "getBoundingClientRect").mockReturnValue(
        { left: 300, right: 556, top: 0, bottom: 200, width: 256, height: 200, x: 300, y: 0, toJSON: () => ({}) },
      );
      vi.spyOn(row().closest("li")!, "getBoundingClientRect").mockReturnValue(
        { left: 0, right: 100, top: 0, bottom: 30, width: 100, height: 30, x: 0, y: 0, toJSON: () => ({}) },
      );
      fireEvent.pointerMove(row(), { clientX: 50, clientY: 20 });
      fireEvent.pointerLeave(row().closest("li")!, point);
    };

    it("closes immediately when the pointer turns away while crossing to the card", () => {
      leaveTowardCard();
      expect(card()).not.toBeNull();
      fireEvent.pointerMove(document.body, { clientX: 40, clientY: 40 });
      expect(card()).toBeNull();
    });

    it("keeps the card when a diagonal crossing leaves through the bottom of the row", () => {
      leaveTowardCard({ clientX: 80, clientY: 31 });
      expect(card()).not.toBeNull();
      fireEvent.pointerMove(document.body, { clientX: 200, clientY: 80 });
      fireEvent.pointerEnter(card()!);
      advance(300);
      expect(card()).not.toBeNull();
    });

    it("does not let a row crossed on the way take the slot", () => {
      leaveTowardCard();
      fireEvent.pointerOver(otherRow(), { clientX: 200, clientY: 40 });
      expect(card()).not.toBeNull();
      expect(otherCard()).toBeNull();
      // ...and once the pointer reaches the card, the row it crossed is forgotten.
      fireEvent.pointerLeave(otherRow().closest("li")!, { clientX: 290, clientY: 40 });
      fireEvent.pointerEnter(card()!);
      advance(1000);
      expect(card()).not.toBeNull();
      expect(otherCard()).toBeNull();
    });

    /*
      Arrived is arrived: a pointer coming back *from* the card crosses the same triangle the other
      way, and is not on its way to anything.
    */
    it("opens a row at once on the way back from the card", () => {
      leaveTowardCard();
      fireEvent.pointerEnter(card()!);
      fireEvent.pointerLeave(card()!);
      fireEvent.pointerOver(otherRow(), { clientX: 200, clientY: 40 });
      expect(card()).toBeNull();
      expect(otherCard()).not.toBeNull();
    });

    it("drops a deferred open when the pointer moves onto one of the row's buttons", () => {
      leaveTowardCard();
      fireEvent.pointerOver(otherRow(), { clientX: 200, clientY: 40 });
      fireEvent.pointerOver(screen.getByRole("button", { name: "pin session Ship the sidebar" }));
      advance(1000);
      expect(otherCard()).toBeNull();
    });

    /*
      The card being aimed at may not close by itself -- the keyboard can hold it -- so the wait is
      bounded, and moving about the waiting title does not restart it.
    */
    it("stops deferring after a short wait even if the card it deferred to stays", () => {
      leaveTowardCard();
      act(() => card()!.focus());
      fireEvent.pointerOver(otherRow(), { clientX: 200, clientY: 40 });
      advance(200);
      fireEvent.pointerOver(otherRow().querySelector("span")!, { clientX: 205, clientY: 42 });
      expect(otherCard()).toBeNull();
      advance(100);
      expect(otherCard()).not.toBeNull();
      expect(card()).toBeNull();
    });

    it("opens the crossed row's card if the pointer stops there and the first card closes", () => {
      leaveTowardCard();
      fireEvent.pointerOver(otherRow(), { clientX: 200, clientY: 40 });
      advance(200);
      expect(card()).toBeNull();
      expect(otherCard()).not.toBeNull();
    });

    it("opens the next row at once for a pointer moving down the list rather than across", () => {
      leaveTowardCard();
      fireEvent.pointerOver(otherRow(), { clientX: 100, clientY: 40 });
      expect(card()).toBeNull();
      expect(otherCard()).not.toBeNull();
    });
  });

  it("closes on a click, and comes back a second later if the pointer is still there", () => {
    mount();
    fireEvent.pointerOver(row());
    expect(card()).not.toBeNull();
    fireEvent.pointerDown(row(), { button: 0 });
    act(() => row().focus());
    fireEvent.click(row());
    expect(card()).toBeNull();
    // Moving about the row during the pause does not bring it back early.
    fireEvent.pointerOver(row().querySelector("span")!);
    advance(CARD_CLICK_PAUSE_MS - 1);
    expect(card()).toBeNull();
    advance(1);
    expect(card()).not.toBeNull();
  });

  /** A real primary click: the press, the focus it moves, then the click. */
  const click = () => {
    fireEvent.pointerDown(row(), { button: 0 });
    act(() => row().focus());
    fireEvent.click(row());
  };

  it("stays closed after a click if the pointer has left by the time the pause ends", () => {
    mount();
    fireEvent.pointerOver(row());
    click();
    fireEvent.pointerLeave(row().closest("li")!);
    advance(CARD_CLICK_PAUSE_MS + 500);
    expect(card()).toBeNull();
  });

  it("reopens at once when the pointer leaves and comes back during the pause", () => {
    mount();
    fireEvent.pointerOver(row());
    click();
    expect(card()).toBeNull();
    advance(200);
    fireEvent.pointerLeave(row().closest("li")!);
    fireEvent.pointerOver(row());
    expect(card()).not.toBeNull();
  });

  it("does not pause for a right-button press", () => {
    mount();
    fireEvent.pointerOver(row());
    fireEvent.pointerDown(row(), { button: 2 });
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

  it("closes after resting on a row action, and reopens back on the row", () => {
    mount();
    fireEvent.pointerOver(row());
    expect(card()).not.toBeNull();
    fireEvent.pointerOver(screen.getByRole("button", { name: "pin session Fix the transport race" }));
    advance(250);
    expect(card()).toBeNull();

    fireEvent.pointerOver(row());
    expect(card()).not.toBeNull();
  });

  it("stays open across the actions and gap into the card, then closes after leaving it", () => {
    mount();
    fireEvent.pointerOver(row());
    advance(750);
    fireEvent.pointerOver(screen.getByRole("button", { name: "pin session Fix the transport race" }));
    fireEvent.pointerLeave(row().closest("li")!, { relatedTarget: card() });
    advance(100);
    fireEvent.pointerEnter(card()!);
    advance(300);
    expect(card()).not.toBeNull();
    fireEvent.pointerLeave(card()!);
    advance(250);
    expect(card()).toBeNull();
  });

  it("keeps the card while focus moves between the row and card and closes on focus outside", () => {
    mount();
    act(() => row().focus());
    advance(750);
    fireEvent.keyDown(row(), { key: "ArrowRight" });
    expect(document.activeElement).toBe(card());
    fireEvent.pointerLeave(row().closest("li")!);
    advance(300);
    expect(card()).not.toBeNull();
    act(() => row().focus());
    expect(card()).not.toBeNull();
    fireEvent.blur(row(), { relatedTarget: document.body });
    expect(card()).toBeNull();
  });

  it("returns card focus to the row on Escape without reopening", () => {
    mount();
    act(() => row().focus());
    advance(750);
    fireEvent.keyDown(row(), { key: "ArrowRight" });
    expect(document.activeElement).toBe(card());
    fireEvent.keyDown(card()!, { key: "Escape" });
    advance(0);
    expect(card()).toBeNull();
    expect(document.activeElement).toBe(row());
    advance(1000);
    expect(card()).toBeNull();
  });

  it("keeps the card when focus returns to the row and the pointer leaves", () => {
    mount();
    act(() => row().focus());
    advance(750);
    fireEvent.keyDown(row(), { key: "ArrowRight" });
    act(() => row().focus());
    fireEvent.pointerLeave(row().closest("li")!);
    advance(300);
    expect(document.activeElement).toBe(row());
    expect(card()).not.toBeNull();
  });
});

/**
 * #998 §4: a mirrored conversation a live process holds reads **running**, and ended only once
 * nothing holds it. Both vendors, because the rule is about occupancy, not about whose file it is.
 */
describe("a mirrored row's status", () => {
  const statusOf = () => row().querySelector("[data-session-status-dot] [data-tooltip-label]")?.getAttribute("data-tooltip-label");

  it.each(["claude", "codex"] as const)("shows a %s mirror a live process holds as running, even when it reads ended", (vendor) => {
    mount({ ...session, vendor, status: "ended", state: "occupied", tracked: false });
    expect(statusOf()).toContain("running");
    expect(row().getAttribute("aria-label")).toContain("running");
  });

  it.each(["claude", "codex"] as const)("shows a %s mirror nothing holds as ended", (vendor) => {
    mount({ ...session, vendor, status: "ended", state: "dead", tracked: false });
    expect(statusOf()).toContain("ended");
    expect(row().getAttribute("aria-label")).toContain("ended");
  });

  it("leaves an occupied session's error alone", () => {
    mount({ ...session, status: "error", state: "occupied", tracked: false });
    expect(statusOf()).toContain("error");
  });
});
