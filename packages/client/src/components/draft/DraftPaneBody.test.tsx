import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { DraftPaneBody } from "./DraftPaneBody.js";
import { INACTIVE, resetWindowChromeForTest } from "../../platform/windowChrome.js";
import { draftLabel } from "../sessionLabels.js";
import type { SessionState } from "../../store/store.js";

const DISCARD = "Close and discard this new chat";

// The frameless cases below switch the window chrome on; never let one leak into the next.
afterEach(() => resetWindowChromeForTest());

function mount(layout: "buddy" | "workbench", headerSlot: HTMLElement | undefined) {
  const store = createSessionStore();
  store.getState().setLayoutMode(layout);
  const onClose = vi.fn();
  render(
    <AppProvider value={{ store, controller: {} as Controller }}>
      <DraftPaneBody draftMachineId="m-1" headerSlot={headerSlot} onClose={onClose} panel={<p>the draft</p>} />
    </AppProvider>,
  );
  return onClose;
}

/**
 * Buddy mode hides a draft's tab, so the draft's title bar is its only discard: it must be on screen
 * whether or not the pane could claim the strip the tab used to fill.
 */
describe("DraftPaneBody", () => {
  it("hoists the title bar into the strip when there is one", () => {
    const slot = document.createElement("div");
    document.body.appendChild(slot);
    const onClose = mount("buddy", slot);
    const close = screen.getByRole("button", { name: DISCARD });
    expect(slot.contains(close)).toBe(true);
    expect(screen.getByText("the draft")).toBeDefined();
    fireEvent.click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
    slot.remove();
  });

  /*
    Hoisted, the bar is the window's top strip in a frameless window, so it needs what a session's
    header has there (frameless design, 2026-10-27): a name as wide as itself and somewhere to drag
    the window by between it and the discard button.
  */
  it("hoisted, keeps a drag area between a content-sized name and its discard", () => {
    resetWindowChromeForTest({ ...INACTIVE, active: true, right: ["close"], doubleClick: "maximize" });
    const slot = document.createElement("div");
    document.body.appendChild(slot);
    mount("buddy", slot);
    const bar = slot.querySelector<HTMLElement>("[data-draft-title-bar]")!;
    const spacer = bar.querySelector("[data-drag-spacer]");
    expect(spacer).not.toBeNull();
    const close = screen.getByRole("button", { name: DISCARD });
    expect(spacer!.compareDocumentPosition(close) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bar.querySelector("span")!.classList.contains("flex-1")).toBe(false);
    slot.remove();
  });

  it("drawn inline, the same gap is only a gap", () => {
    resetWindowChromeForTest({ ...INACTIVE, active: true, right: ["close"], doubleClick: "maximize" });
    mount("buddy", undefined);
    expect(document.querySelector("[data-draft-title-bar] [data-drag-spacer]")).toBeNull();
  });

  it("draws it inline in buddy mode when the strip could not be claimed", () => {
    const onClose = mount("buddy", undefined);
    fireEvent.click(screen.getByRole("button", { name: DISCARD }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByText("the draft")).toBeDefined();
  });

  it("names a provider fork after its vendor and a new chat after its machine", () => {
    const state = {
      forkDrafts: { "fork:1": { vendor: "codex" } },
      machines: new Map([["m-1", { name: "Studio" }]]),
    } as unknown as Pick<SessionState, "forkDrafts" | "machines">;
    expect(draftLabel(state, "fork:1")).toBe("codex fork draft");
    expect(draftLabel(state, "m-1")).toBe("New chat · Studio");
    expect(draftLabel(state, "m-gone")).toBe("New chat · m-gone");
  });

  it("adds nothing in workbench mode, where the tab is still the draft's name and close", () => {
    mount("workbench", undefined);
    expect(screen.queryByRole("button", { name: DISCARD })).toBeNull();
    expect(screen.getByText("the draft")).toBeDefined();
  });
});
