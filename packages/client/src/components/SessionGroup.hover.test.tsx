import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import { AppProvider } from "../react/context.js";
import { SessionGroup } from "./SessionGroup.js";
import type { HostGroup } from "./session-list.js";
import type { SidebarGroup } from "./sidebar-tree.js";
import { projectPinKey } from "../store/pins.js";

/**
 * **The project card opens on hover, like the session card, and stays usable.**
 *
 * It used to open on click only, below the heading. It now follows `SessionRow`: open after 700ms
 * resting on the heading or after keyboard focus arrives, close on leave/blur/Escape, to the right of
 * the heading. Unlike the session card it has buttons, so moving the pointer into it keeps it open,
 * and a click on the heading still opens it at once with focus inside (the keyboard route to them).
 *
 * Fake timers, because the delay *is* the behaviour: a card that opened on the first pixel of hover
 * would chase the pointer down the list.
 */

const group: SidebarGroup = {
  key: "cadre",
  entryKey: "p-1",
  kind: "project",
  name: "cadre",
  folders: [{ path: "/work/cadre", name: "cadre" }],
  sessions: [],
  sessionCount: 5,
  pinned: false,
  entry: { key: "p-1", name: "cadre", path: "/work/cadre", kind: "registered", sessionCount: 5, checkouts: [], health: "ok" },
};

function mount() {
  const store = createSessionStore();
  store.getState().setMachines([{ machineId: "m1", name: "Mac", online: true, capabilities: [], lastSeenAt: "" }]);
  render(
    <AppProvider value={{ store, controller: {} as Controller }}>
      <SessionGroup
        group={group}
        machine={{ machineId: "m1", name: "Mac", online: true, paths: [], sessions: [], known: true, seeded: false } satisfies HostGroup}
        pageSize={10}
        renderRow={() => null}
      />
      <button type="button">elsewhere</button>
    </AppProvider>,
  );
  return store;
}

const heading = () => screen.getByRole("button", { name: "details for cadre" });
const card = () => screen.queryByRole("dialog", { name: "cadre project details" });
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("the project card", () => {
  it("opens after the pointer rests on the heading, not before", () => {
    mount();
    fireEvent.pointerEnter(heading().closest("h3")!);
    advance(500);
    expect(card()).toBeNull();
    advance(250);
    expect(card()).not.toBeNull();
  });

  it("does not open for a pointer that only passes over", () => {
    mount();
    const h3 = heading().closest("h3")!;
    fireEvent.pointerEnter(h3);
    advance(300);
    fireEvent.pointerLeave(h3);
    advance(1000);
    expect(card()).toBeNull();
  });

  it("opens to the right of the heading", () => {
    mount();
    fireEvent.pointerEnter(heading().closest("h3")!);
    advance(750);
    expect(card()?.getAttribute("data-side")).toBe("right");
  });

  it("stays open when the pointer moves from the heading into the card, and closes once it leaves", () => {
    mount();
    const h3 = heading().closest("h3")!;
    fireEvent.pointerEnter(h3);
    advance(750);
    fireEvent.pointerLeave(h3);
    // Crossing the gap: the card is still there...
    advance(100);
    fireEvent.pointerEnter(card()!);
    advance(1000);
    // ...and stays while the pointer is on it, so its buttons can be pressed.
    expect(card()).not.toBeNull();
    expect(screen.getByRole("button", { name: "Edit project" })).toBeDefined();

    fireEvent.pointerLeave(card()!);
    advance(300);
    expect(card()).toBeNull();
  });

  it("closes when the pointer leaves the heading for somewhere else", () => {
    mount();
    const h3 = heading().closest("h3")!;
    fireEvent.pointerEnter(h3);
    advance(750);
    fireEvent.pointerLeave(h3);
    advance(300);
    expect(card()).toBeNull();
  });

  it("opens on keyboard focus without taking the keyboard, and closes when focus leaves", () => {
    mount();
    act(() => heading().focus());
    advance(750);
    expect(card()).not.toBeNull();
    expect(document.activeElement).toBe(heading());

    act(() => screen.getByRole("button", { name: "elsewhere" }).focus());
    expect(card()).toBeNull();
  });

  it("a click opens it at once and moves focus to its controls", () => {
    mount();
    fireEvent.click(heading());
    expect(card()).not.toBeNull();
    advance(0);
    expect(card()!.contains(document.activeElement)).toBe(true);
  });

  it("keeps every action the click card had", () => {
    const store = mount();
    fireEvent.click(heading());
    advance(0);
    fireEvent.click(screen.getByRole("button", { name: "Pin project" }));
    expect(store.getState().pinnedProjects[projectPinKey("p-1")]).toBe(true);
    expect(screen.getByRole("button", { name: "Edit project" })).toBeDefined();
  });

  it("closes on Escape", () => {
    mount();
    fireEvent.click(heading());
    advance(0);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    advance(0);
    expect(card()).toBeNull();
  });

  it("closes on Escape and does not reopen when focus returns to the heading", () => {
    mount();
    fireEvent.click(heading());
    advance(0);
    // The card opened and focus moved into it (first focusable element).
    expect(card()).not.toBeNull();
    const firstButton = card()!.querySelector("button");
    expect(firstButton).not.toBeNull();
    fireEvent.keyDown(firstButton!, { key: "Escape" });
    advance(0);
    expect(card()).toBeNull();
    // Focus is back at the heading button, but the card stays closed.
    expect(document.activeElement).toBe(heading());
    advance(1000);
    expect(card()).toBeNull();
  });

  it("stays open when focus is inside after a click, even if the pointer leaves", () => {
    mount();
    fireEvent.click(heading());
    advance(0);
    const editButton = screen.getByRole("button", { name: "Edit project" });
    act(() => editButton.focus());
    expect(card()!.contains(document.activeElement)).toBe(true);
    // Pointer leaves the heading for elsewhere (not entering the card).
    fireEvent.pointerLeave(heading().closest("h3")!);
    advance(300);
    // Card stays open because focus is inside it.
    expect(card()).not.toBeNull();
  });

  // A hover close must not pull the keyboard anywhere: a mouse reader with nothing focused (<body>)
  // must not find the heading focused -- which would also start a fresh open timer.
  it("a hover close leaves focus where it was", () => {
    mount();
    expect(document.activeElement).toBe(document.body);
    const h3 = heading().closest("h3")!;
    fireEvent.pointerEnter(h3);
    advance(750);
    expect(card()).not.toBeNull();
    fireEvent.pointerLeave(h3);
    advance(300);
    expect(card()).toBeNull();
    expect(document.activeElement).toBe(document.body);
    advance(1000);
    expect(card()).toBeNull();
  });

  // The `...` menu is a portal inside the heading's React tree, so its focus events bubble through
  // the heading's handlers; moving between its items must not schedule the card behind it.
  it("navigating the heading's menu does not open the card", () => {
    mount();
    const trigger = screen.getByRole("button", { name: "actions for cadre" });
    act(() => trigger.focus());
    fireEvent.keyDown(trigger, { key: "Enter" });
    advance(0);
    const items = screen.getAllByRole("menuitem");
    expect(items.length).toBeGreaterThan(1);
    act(() => items[0]!.focus());
    act(() => items[1]!.focus());
    advance(1000);
    expect(card()).toBeNull();
  });

  // Shift+Tab from the card's first control lands on the heading: still the card's own area.
  it("focus moving from the card back to the heading keeps the card open", () => {
    mount();
    fireEvent.click(heading());
    advance(0);
    expect(card()!.contains(document.activeElement)).toBe(true);
    act(() => heading().focus());
    advance(0);
    expect(card()).not.toBeNull();
  });

  it("says the heading opens a dialog", () => {
    mount();
    expect(heading().getAttribute("aria-haspopup")).toBe("dialog");
  });

  it("leaving the card for another control keeps focus on that control", () => {
    mount();
    fireEvent.click(heading());
    advance(0);
    expect(card()!.contains(document.activeElement)).toBe(true);
    const elsewhere = screen.getByRole("button", { name: "elsewhere" });
    act(() => elsewhere.focus());
    advance(0);
    expect(card()).toBeNull();
    expect(document.activeElement).toBe(elsewhere);
  });

  it("a pending close is cancelled when the keyboard enters the card", () => {
    mount();
    const h3 = heading().closest("h3")!;
    fireEvent.pointerEnter(h3);
    advance(750);
    fireEvent.pointerLeave(h3);
    advance(50);
    act(() => screen.getByRole("button", { name: "Edit project" }).focus());
    advance(500);
    expect(card()).not.toBeNull();
  });
});
