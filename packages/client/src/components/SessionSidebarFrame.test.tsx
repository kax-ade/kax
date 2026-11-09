import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { SESSION_SIDEBAR_DEFAULT_WIDTH, SESSION_SIDEBAR_MAX_WIDTH, SESSION_SIDEBAR_MIN_WIDTH } from "../store/sessionSidebar.js";
import { SessionSidebarFrame } from "./SessionSidebarFrame.js";

function renderFrame(store = createSessionStore()) {
  render(
    <AppProvider value={{ store, controller: {} as Controller }}>
      <SessionSidebarFrame><p>sessions</p></SessionSidebarFrame>
    </AppProvider>,
  );
  const frame = document.querySelector<HTMLElement>("[data-session-sidebar-frame]")!;
  const edge = screen.getByRole("separator", { name: "resize sidebar" });
  return { store, frame, edge };
}

describe("SessionSidebarFrame", () => {
  // jsdom has no pointer capture; the frame only needs the calls to exist.
  const original = { set: Element.prototype.setPointerCapture };
  beforeEach(() => {
    localStorage.clear();
    Element.prototype.setPointerCapture = vi.fn();
  });
  afterEach(() => {
    Element.prototype.setPointerCapture = original.set;
    document.body.style.cursor = "";
  });

  it("draws the column at the stored width, around its children", () => {
    const store = createSessionStore();
    store.getState().setSessionSidebarWidth(420);
    const { frame, edge } = renderFrame(store);
    expect(frame.style.width).toBe("420px");
    expect(frame.textContent).toContain("sessions");
    expect(edge.getAttribute("aria-valuenow")).toBe("420");
  });

  /** Hidden by style, never unmounted: the VS Code part inside must stay attached. */
  it("hides the column without unmounting what is inside it", () => {
    const store = createSessionStore();
    const { frame } = renderFrame(store);
    const child = screen.getByText("sessions");
    act(() => store.getState().setSessionSidebarHidden(true));
    expect(frame.classList.contains("hidden")).toBe(true);
    expect(child.isConnected).toBe(true);
    act(() => store.getState().setSessionSidebarHidden(false));
    expect(frame.classList.contains("hidden")).toBe(false);
  });

  it("follows a drag, clamped, and stores the width once on release", () => {
    const { store, frame, edge } = renderFrame();
    const stores = vi.fn();
    store.subscribe((next, prev) => {
      if (next.sessionSidebarWidth !== prev.sessionSidebarWidth) stores(next.sessionSidebarWidth);
    });

    fireEvent.pointerDown(edge, { button: 0, pointerId: 1, clientX: 300 });
    expect(document.body.style.cursor).toBe("col-resize");
    fireEvent.pointerMove(edge, { pointerId: 1, clientX: 380 });
    expect(frame.style.width).toBe(`${SESSION_SIDEBAR_DEFAULT_WIDTH + 80}px`);
    fireEvent.pointerMove(edge, { pointerId: 1, clientX: 5000 });
    expect(frame.style.width).toBe(`${SESSION_SIDEBAR_MAX_WIDTH}px`);
    expect(stores).not.toHaveBeenCalled();

    fireEvent.pointerUp(edge, { pointerId: 1, clientX: 5000 });
    // A capture lost after the release must not store a second time.
    fireEvent.lostPointerCapture(edge, { pointerId: 1 });
    expect(stores).toHaveBeenCalledTimes(1);
    expect(store.getState().sessionSidebarWidth).toBe(SESSION_SIDEBAR_MAX_WIDTH);
    expect(document.body.style.cursor).toBe("");
  });

  it("takes focus on a press, so the arrow keys work after a click", () => {
    const { edge } = renderFrame();
    fireEvent.pointerDown(edge, { button: 0, pointerId: 1, clientX: 300 });
    expect(document.activeElement).toBe(edge);
    fireEvent.pointerUp(edge, { pointerId: 1, clientX: 300 });
  });

  it("lets a second pointer neither restart the drag nor leave its cursor behind", () => {
    const { store, frame, edge } = renderFrame();
    fireEvent.pointerDown(edge, { button: 0, pointerId: 1, clientX: 300 });
    fireEvent.pointerMove(edge, { pointerId: 1, clientX: 340 });
    fireEvent.pointerDown(edge, { button: 0, pointerId: 2, clientX: 900 });
    fireEvent.pointerMove(edge, { pointerId: 1, clientX: 360 });
    expect(frame.style.width).toBe(`${SESSION_SIDEBAR_DEFAULT_WIDTH + 60}px`);
    fireEvent.pointerUp(edge, { pointerId: 1, clientX: 360 });
    expect(document.body.style.cursor).toBe("");
    expect(store.getState().sessionSidebarWidth).toBe(SESSION_SIDEBAR_DEFAULT_WIDTH + 60);
  });

  it("answers only to the pointer that started the drag", () => {
    // The test above moves and releases only pointer 1. A second pointer's own move, up, cancel and
    // lost capture reach the edge too, and none of them may move or end the first one's drag.
    const { store, frame, edge } = renderFrame();
    fireEvent.pointerDown(edge, { button: 0, pointerId: 1, clientX: 300 });
    fireEvent.pointerMove(edge, { pointerId: 1, clientX: 340 });
    fireEvent.pointerDown(edge, { button: 0, pointerId: 2, clientX: 900 });
    fireEvent.pointerMove(edge, { pointerId: 2, clientX: 1200 });
    expect(frame.style.width, "pointer 2's move must not resize").toBe(`${SESSION_SIDEBAR_DEFAULT_WIDTH + 40}px`);
    fireEvent.pointerUp(edge, { pointerId: 2, clientX: 1200 });
    fireEvent.pointerCancel(edge, { pointerId: 2 });
    fireEvent.lostPointerCapture(edge, { pointerId: 2 });
    expect(edge.hasAttribute("data-dragging"), "pointer 2 must not end the drag").toBe(true);
    expect(store.getState().sessionSidebarWidth, "nothing stored mid-drag").toBe(SESSION_SIDEBAR_DEFAULT_WIDTH);
    fireEvent.pointerMove(edge, { pointerId: 1, clientX: 360 });
    fireEvent.pointerUp(edge, { pointerId: 1, clientX: 360 });
    expect(edge.hasAttribute("data-dragging")).toBe(false);
    expect(store.getState().sessionSidebarWidth).toBe(SESSION_SIDEBAR_DEFAULT_WIDTH + 60);
  });

  it("still ends the drag when the first pointer loses its capture while a second is down", () => {
    const { store, edge } = renderFrame();
    fireEvent.pointerDown(edge, { button: 0, pointerId: 1, clientX: 300 });
    fireEvent.pointerMove(edge, { pointerId: 1, clientX: 340 });
    fireEvent.pointerDown(edge, { button: 0, pointerId: 2, clientX: 900 });
    expect(document.body.style.cursor).toBe("col-resize");
    fireEvent.lostPointerCapture(edge, { pointerId: 1 });
    expect(edge.hasAttribute("data-dragging")).toBe(false);
    expect(document.body.style.cursor).toBe("");
    expect(store.getState().sessionSidebarWidth).toBe(SESSION_SIDEBAR_DEFAULT_WIDTH + 40);
  });

  it("puts the cursor back when it unmounts mid-drag", () => {
    const store = createSessionStore();
    const { unmount } = render(
      <AppProvider value={{ store, controller: {} as Controller }}>
        <SessionSidebarFrame><p>sessions</p></SessionSidebarFrame>
      </AppProvider>,
    );
    const edge = screen.getByRole("separator", { name: "resize sidebar" });
    fireEvent.pointerDown(edge, { button: 0, pointerId: 1, clientX: 300 });
    expect(document.body.style.cursor).toBe("col-resize");
    unmount();
    expect(document.body.style.cursor).toBe("");
  });

  it("ignores a drag started with any button but the primary one", () => {
    const { store, edge } = renderFrame();
    fireEvent.pointerDown(edge, { button: 2, pointerId: 1, clientX: 300 });
    fireEvent.pointerMove(edge, { pointerId: 1, clientX: 400 });
    fireEvent.pointerUp(edge, { pointerId: 1, clientX: 400 });
    expect(store.getState().sessionSidebarWidth).toBe(SESSION_SIDEBAR_DEFAULT_WIDTH);
  });

  it("resets to the default width on a double-click", () => {
    const store = createSessionStore();
    store.getState().setSessionSidebarWidth(500);
    const { edge } = renderFrame(store);
    fireEvent.doubleClick(edge);
    expect(store.getState().sessionSidebarWidth).toBe(SESSION_SIDEBAR_DEFAULT_WIDTH);
  });

  it("moves with the arrow keys, further with Shift, and to either bound with Home and End", () => {
    const { store, edge } = renderFrame();
    fireEvent.keyDown(edge, { key: "ArrowRight" });
    expect(store.getState().sessionSidebarWidth).toBe(SESSION_SIDEBAR_DEFAULT_WIDTH + 16);
    fireEvent.keyDown(edge, { key: "ArrowLeft", shiftKey: true });
    expect(store.getState().sessionSidebarWidth).toBe(SESSION_SIDEBAR_DEFAULT_WIDTH + 16 - 64);
    fireEvent.keyDown(edge, { key: "Home" });
    expect(store.getState().sessionSidebarWidth).toBe(SESSION_SIDEBAR_MIN_WIDTH);
    fireEvent.keyDown(edge, { key: "End" });
    expect(store.getState().sessionSidebarWidth).toBe(SESSION_SIDEBAR_MAX_WIDTH);
  });
});
