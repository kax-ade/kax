import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { DraftPaneBody } from "./DraftPaneBody.js";
import { draftLabel } from "../sessionLabels.js";
import type { SessionState } from "../../store/store.js";

const DISCARD = "Close and discard this new chat";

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
