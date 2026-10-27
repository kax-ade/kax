import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { RAIL_HIDE_DELAY_MS, RailHost, useRailHold } from "./RailHost.js";

const controller = {} as Controller;

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => {
  vi.useRealTimers();
});

function HeldMenu() {
  const [open, setOpen] = useState(false);
  useRailHold(open);
  return <button type="button" onClick={() => setOpen((o) => !o)}>menu</button>;
}

function mount(autoHide: boolean) {
  const store = createSessionStore();
  store.getState().setWorkspaceRailAutoHide(autoHide);
  const view = render(
    <AppProvider value={{ store, controller }}>
      <RailHost top={46}>
        <nav aria-label="rail"><HeldMenu /></nav>
      </RailHost>
    </AppProvider>,
  );
  const overlay = () => view.container.querySelector<HTMLElement>("[data-rail-host='overlay']")!;
  const zone = () => view.container.querySelector<HTMLElement>("[data-rail-hot-zone]")!;
  const isOpen = () => overlay().hasAttribute("data-open");
  return { store, view, overlay, zone, isOpen };
}

function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

describe("RailHost", () => {
  it("leaves a pinned rail in its column", () => {
    const { view } = mount(false);
    expect(view.container.querySelector("[data-rail-host='pinned']")).not.toBeNull();
    expect(view.container.querySelector("[data-rail-hot-zone]")).toBeNull();
  });

  it("is hidden and inert until the pointer reaches the hot zone", () => {
    const { overlay, zone, isOpen } = mount(true);
    expect(isOpen()).toBe(false);
    expect(overlay().hasAttribute("inert")).toBe(true);
    expect(zone().style.top).toBe("46px");
    expect(overlay().style.top).toBe("46px");
    fireEvent.pointerEnter(zone());
    expect(isOpen()).toBe(true);
    expect(overlay().hasAttribute("inert")).toBe(false);
  });

  it("hides 300ms after the pointer leaves, not before", () => {
    const { overlay, zone, isOpen } = mount(true);
    fireEvent.pointerEnter(zone());
    fireEvent.pointerLeave(overlay());
    advance(RAIL_HIDE_DELAY_MS - 1);
    expect(isOpen()).toBe(true);
    advance(1);
    expect(isOpen()).toBe(false);
  });

  it("hides when the pointer leaves the zone without entering the rail", () => {
    const { zone, isOpen } = mount(true);
    fireEvent.pointerEnter(zone());
    fireEvent.pointerLeave(zone());
    advance(RAIL_HIDE_DELAY_MS);
    expect(isOpen()).toBe(false);
  });

  it("coming back before the delay keeps it open", () => {
    const { overlay, zone, isOpen } = mount(true);
    fireEvent.pointerEnter(zone());
    fireEvent.pointerLeave(overlay());
    advance(RAIL_HIDE_DELAY_MS / 2);
    fireEvent.pointerEnter(overlay());
    advance(RAIL_HIDE_DELAY_MS * 2);
    expect(isOpen()).toBe(true);
  });

  it("stays open while a menu opened from it is held", () => {
    const { overlay, zone, isOpen } = mount(true);
    fireEvent.pointerEnter(zone());
    fireEvent.click(screen.getByRole("button", { name: "menu" }));
    fireEvent.pointerLeave(overlay());
    advance(RAIL_HIDE_DELAY_MS * 3);
    expect(isOpen()).toBe(true);
    // Closing the menu with the pointer elsewhere lets it go after the usual grace.
    fireEvent.click(screen.getByRole("button", { name: "menu" }));
    advance(RAIL_HIDE_DELAY_MS);
    expect(isOpen()).toBe(false);
  });

  it("stays open while focus is inside it", () => {
    const { overlay, zone, isOpen } = mount(true);
    fireEvent.pointerEnter(zone());
    screen.getByRole("button", { name: "menu" }).focus();
    fireEvent.pointerLeave(overlay());
    advance(RAIL_HIDE_DELAY_MS * 2);
    expect(isOpen()).toBe(true);
  });

  it("Escape hides it", () => {
    const { overlay, zone, isOpen } = mount(true);
    fireEvent.pointerEnter(zone());
    fireEvent.keyDown(overlay(), { key: "Escape" });
    expect(isOpen()).toBe(false);
  });

  it("the window losing focus hides it", () => {
    const { zone, isOpen } = mount(true);
    fireEvent.pointerEnter(zone());
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(isOpen()).toBe(false);
  });
});
