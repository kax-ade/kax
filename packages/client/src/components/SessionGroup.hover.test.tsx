import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import { AppProvider } from "../react/context.js";
import { SessionGroup } from "./SessionGroup.js";
import { CARD_CLICK_PAUSE_MS } from "./hoverCard.js";
import type { HostGroup } from "./session-list.js";
import type { SidebarGroup } from "./sidebar-tree.js";
import type { SessionSummary } from "@cadre/protocol";
import { projectPinKey } from "../store/pins.js";

/**
 * **The project card opens on hover, like the session card, and stays usable.**
 *
 * It used to open on click only, below the heading. It now follows `SessionRow`: open as soon as the
 * pointer reaches the heading or keyboard focus arrives, close on leave/blur/Escape, to the right of
 * the heading. Unlike the session card it has buttons, so moving the pointer into it keeps it open.
 *
 * A click on the heading **folds the project** rather than opening the card (see "folding" below), so
 * every case here opens the card the way a reader now does - by resting on the heading - and moves
 * the keyboard into it by hand where a case is about focus inside it.
 *
 * Fake timers, because the close grace and the click pause *are* the behaviour.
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

function mount(other?: SidebarGroup) {
  const store = createSessionStore();
  store.getState().setMachines([{ machineId: "m1", name: "Mac", online: true, capabilities: [], lastSeenAt: "" }]);
  const machine = { machineId: "m1", name: "Mac", online: true, paths: [], sessions: [], known: true, seeded: false } satisfies HostGroup;
  render(
    <AppProvider value={{ store, controller: {} as Controller }}>
      <SessionGroup group={group} machine={machine} pageSize={10} renderRow={() => null} />
      {other ? <SessionGroup group={other} machine={machine} pageSize={10} renderRow={() => null} /> : null}
      <button type="button">elsewhere</button>
    </AppProvider>,
  );
  return store;
}

/*
  By name *prefix*: while the project is folded its count is part of the accessible name ("cadre 3"),
  which is deliberate - a folded heading should say how much it is holding.
*/
const heading = () => screen.getByRole("button", { name: /^cadre/ });
const card = () => screen.queryByRole("dialog", { name: "cadre project details" });
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

/** Open the card the way a reader does now: put the pointer on the heading. */
const openByHover = () => {
  fireEvent.pointerEnter(heading().closest("h3")!);
  expect(card()).not.toBeNull();
};
/** And put the keyboard on its first control, which a hover opening deliberately does not do. */
const focusIntoCard = () => act(() => card()!.querySelector<HTMLElement>("button:not([disabled])")!.focus());

/*
  The fold persists through the settings document in `localStorage`, which outlives a case within a
  file - so a heading folded in one case would start folded in the next without this.
*/
beforeEach(() => { localStorage.clear(); vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("the project card", () => {
  it("opens as soon as the pointer reaches the heading", () => {
    mount();
    fireEvent.pointerEnter(heading().closest("h3")!);
    expect(card()).not.toBeNull();
  });

  it("closes the card of the heading the pointer came from when the next one opens", () => {
    mount({ ...group, key: "web", entryKey: "p-2", name: "web", entry: { ...group.entry!, key: "p-2", name: "web" } });
    const h3 = heading().closest("h3")!;
    fireEvent.pointerOver(h3);
    expect(card()).not.toBeNull();
    fireEvent.pointerLeave(h3);
    fireEvent.pointerOver(screen.getByRole("button", { name: /^web/ }));
    expect(card()).toBeNull();
    expect(screen.queryByRole("dialog", { name: "web project details" })).not.toBeNull();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });

  it.each([
    { direction: "straight down", x: 100, y: 50, defer: false },
    { direction: "diagonally toward the card", x: 200, y: 80, defer: true },
  ])("keeps the correct card when the pointer moves $direction from the heading", ({ x, y, defer }) => {
    mount({ ...group, key: "web", entryKey: "p-2", name: "web", entry: { ...group.entry!, key: "p-2", name: "web" } });
    const entry = { clientX: 50, clientY: 20 };
    const from = { clientX: 100, clientY: 20 };
    const to = { clientX: x, clientY: y };
    const h3 = heading().closest("h3")!;
    const next = screen.getByRole("button", { name: /^web/ });
    fireEvent.pointerOver(heading(), entry);
    fireEvent.pointerMove(heading(), from);
    vi.spyOn(card()!, "getBoundingClientRect").mockReturnValue(new DOMRect(300, 0, 250, 200));

    fireEvent.pointerLeave(h3, { ...to, relatedTarget: next });
    fireEvent.pointerOver(next, to);

    const openCards = () => screen.getAllByRole("dialog").map((dialog) => dialog.getAttribute("aria-label"));
    if (defer) {
      expect(openCards()).toEqual(["cadre project details"]);
      advance(300);
    }
    expect(openCards()).toEqual(["web project details"]);
  });

  /*
    **Hovering the heading's action buttons still opens and preserves the project card**
    (commit 924b739ad, mirrored by `e2e/project-card-hover.spec.ts`). The buttons omit tooltips so
    they do not compete with the card; opening the `...` menu closes the card so it never sits
    behind the menu.
  */
  it("opens while the pointer rests on the heading's + or ... buttons", () => {
    mount();
    fireEvent.pointerOver(screen.getByRole("button", { name: "New chat in cadre" }));
    advance(1000);
    expect(card()).not.toBeNull();
    fireEvent.pointerOver(screen.getByRole("button", { name: "actions for cadre" }));
    advance(1000);
    expect(card()).not.toBeNull();
  });

  it("stays open when the pointer moves onto a button, and closes when the actions menu opens", () => {
    mount();
    fireEvent.pointerOver(heading());
    expect(card()).not.toBeNull();
    fireEvent.pointerOver(screen.getByRole("button", { name: "New chat in cadre" }));
    expect(card()).not.toBeNull();
    fireEvent.pointerOver(screen.getByRole("button", { name: "actions for cadre" }));
    expect(card()).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "actions for cadre" }));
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

  it("stays open when the pointer comes back to the heading before the close fires", () => {
    mount();
    const h3 = heading().closest("h3")!;
    fireEvent.pointerOver(h3);
    advance(750);
    fireEvent.pointerLeave(h3);
    advance(100);
    fireEvent.pointerOver(h3);
    advance(500);
    expect(card()).not.toBeNull();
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

  it("keeps every action it had", () => {
    const store = mount();
    openByHover();
    fireEvent.click(screen.getByRole("button", { name: "Pin project" }));
    expect(store.getState().pinnedProjects[projectPinKey("p-1")]).toBe(true);
    expect(screen.getByRole("button", { name: "Edit project" })).toBeDefined();
  });

  it("closes on Escape", () => {
    mount();
    openByHover();
    focusIntoCard();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    advance(0);
    expect(card()).toBeNull();
  });

  it("closes on Escape and does not reopen when focus returns to the heading", () => {
    mount();
    openByHover();
    focusIntoCard();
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

  it("stays open when focus is inside, even if the pointer leaves", () => {
    mount();
    openByHover();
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
    fireEvent.click(trigger);
    advance(20);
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
    openByHover();
    focusIntoCard();
    expect(card()!.contains(document.activeElement)).toBe(true);
    act(() => heading().focus());
    advance(0);
    expect(card()).not.toBeNull();
  });

  it("leaving the card for another control keeps focus on that control", () => {
    mount();
    openByHover();
    focusIntoCard();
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

/**
 * **A click on the project's name folds it.**
 *
 * The heading's name was the card's click trigger; it is the fold now, the way a machine heading
 * folds its list. What is pinned: the rows go and come back, the state is said (`aria-expanded`, the
 * count while folded), it is remembered (`collapsedProjects`, which persists), and it is per heading.
 */
describe("folding", () => {
  const sessions = ["s-1", "s-2", "s-3"].map((sessionId) => ({ sessionId, name: sessionId }) as unknown as SessionSummary);
  const withRows: SidebarGroup = { ...group, sessions, sessionCount: sessions.length };

  function mountRows(store = createSessionStore()) {
    render(
      <AppProvider value={{ store, controller: {} as Controller }}>
        <SessionGroup
          group={withRows}
          machine={{ machineId: "m1", name: "Mac", online: true, paths: [], sessions: [], known: true, seeded: false } satisfies HostGroup}
          pageSize={10}
          renderRow={(session) => <li key={session.sessionId}>{session.name}</li>}
        />
      </AppProvider>,
    );
    return store;
  }
  const rows = () => screen.queryAllByRole("listitem").map((row) => row.textContent);

  it("hides the chats under it on a click, and shows them again on the next", () => {
    mountRows();
    expect(rows()).toEqual(["s-1", "s-2", "s-3"]);
    expect(heading().getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(heading());
    expect(rows()).toEqual([]);
    expect(heading().getAttribute("aria-expanded")).toBe("false");
    // How much is folded away, said on the heading while the rows are gone.
    expect(heading().textContent).toContain("3");

    fireEvent.click(heading());
    expect(rows()).toEqual(["s-1", "s-2", "s-3"]);
    expect(heading().getAttribute("aria-expanded")).toBe("true");
  });

  it("does not open the card on a click any more", () => {
    mountRows();
    fireEvent.click(heading());
    advance(0);
    expect(card()).toBeNull();
  });

  /*
    A *real* click focuses the button before it clicks, and focus arriving schedules the card. So a
    fold must cancel that, or the card turns up 700ms after a click that asked for something else.
    Focus and click are dispatched separately here because `fireEvent.click` alone does not focus -
    which is how the case above passed while this was broken.
  */
  it("cancels the card a click's focus would have opened", () => {
    mountRows();
    act(() => heading().focus());
    fireEvent.click(heading());
    advance(CARD_CLICK_PAUSE_MS + 300);
    expect(card()).toBeNull();
    expect(heading().getAttribute("aria-expanded")).toBe("false");
  });

  it("closes a card that was already open when the name is clicked", () => {
    mountRows();
    fireEvent.pointerEnter(heading().closest("h3")!);
    expect(card()).not.toBeNull();
    fireEvent.click(heading());
    advance(0);
    expect(card()).toBeNull();
  });

  /*
    A pointer click: the press is what pauses the card, and the press also focuses the name, which
    would otherwise open it straight back.
  */
  it("brings the card back a second after a click if the pointer is still on the name", () => {
    mountRows();
    fireEvent.pointerOver(heading());
    expect(card()).not.toBeNull();
    fireEvent.pointerDown(heading(), { button: 0 });
    act(() => heading().focus());
    fireEvent.click(heading());
    expect(card()).toBeNull();
    // Moving about the name during the pause does not bring it back early.
    fireEvent.pointerOver(heading().querySelector("span")!);
    expect(card()).toBeNull();
    advance(CARD_CLICK_PAUSE_MS - 1);
    expect(card()).toBeNull();
    advance(1);
    expect(card()).not.toBeNull();
  });

  it("does not bring it back if the pointer left during the pause", () => {
    mountRows();
    const h3 = heading().closest("h3")!;
    fireEvent.pointerOver(heading());
    fireEvent.pointerDown(heading(), { button: 0 });
    fireEvent.click(heading());
    fireEvent.pointerLeave(h3);
    advance(CARD_CLICK_PAUSE_MS + 500);
    expect(card()).toBeNull();
  });

  it("opens at once when the pointer leaves and comes back during the pause", () => {
    mountRows();
    const h3 = heading().closest("h3")!;
    fireEvent.pointerOver(heading());
    fireEvent.pointerDown(heading(), { button: 0 });
    fireEvent.click(heading());
    advance(200);
    fireEvent.pointerLeave(h3);
    fireEvent.pointerOver(heading());
    expect(card()).not.toBeNull();
  });

  it("names the list it controls while open, and none while folded", () => {
    mountRows();
    const list = screen.getByRole("list");
    expect(heading().getAttribute("aria-controls")).toBe(list.id);
    fireEvent.click(heading());
    expect(heading().hasAttribute("aria-controls")).toBe(false);
  });

  it("remembers the fold in the store, keyed by heading, so it persists like a machine's", () => {
    const store = mountRows();
    fireEvent.click(heading());
    expect(store.getState().collapsedProjects).toEqual({ [withRows.key]: true });
    fireEvent.click(heading());
    // Unfolding withdraws the entry rather than storing `false`: expanded is the default.
    expect(store.getState().collapsedProjects).toEqual({});
  });

  /*
    Across a restart, which is the claim the user guide makes. A fresh store reads the settings
    document the previous one saved, so this fails if either half - the save or the load - is lost.
  */
  it("is still folded in a fresh store, and still unfolded once unfolded", () => {
    mountRows();
    fireEvent.click(heading());
    cleanup();
    expect(createSessionStore().getState().collapsedProjects).toEqual({ [withRows.key]: true });

    mountRows(createSessionStore());
    expect(rows()).toEqual([]);
    fireEvent.click(heading());
    cleanup();
    expect(createSessionStore().getState().collapsedProjects).toEqual({});
  });

  it("starts folded when the store says so", () => {
    const store = createSessionStore();
    store.getState().setProjectCollapsed(withRows.key, true);
    mountRows(store);
    expect(rows()).toEqual([]);
    expect(heading().getAttribute("aria-expanded")).toBe("false");
  });
});
