import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { SettingsModal, type SettingsSection } from "./SettingsModal.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";

const noop = () => ({}) as unknown as Controller;

function renderModal(open: boolean, onClose = vi.fn()) {
  const store = createSessionStore();
  render(
    <AppProvider value={{ store, controller: noop() }}>
      <SettingsModal open={open} onClose={onClose} />
    </AppProvider>,
  );
  return { onClose };
}

/** The section the rail is currently highlighting, or `null` while the dialog is closed. */
function shownSection(): string | null {
  if (document.querySelector("[aria-label='close settings']") === null) return null;
  return document.querySelector("[aria-label='settings sections'] [aria-current='page']")?.textContent ?? "(none)";
}


describe("SettingsModal", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("defaults to Connection, lists it first, and switches sections via the rail", () => {
    renderModal(true);
    expect(screen.getByLabelText("daemon url")).toBeDefined(); // Connection content
    expect(shownSection()).toBe("Connection");
    // Connection leads the rail: it is where a fresh install has something to do.
    const rail = [...document.querySelectorAll("[aria-label='settings sections'] button")].map((b) => b.textContent);
    expect(rail).toEqual(["Connection", "Appearance", "Keybindings", "Account", "About"]);
    fireEvent.click(screen.getByRole("button", { name: "Appearance" }));
    expect(screen.getByLabelText("theme")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "About" }));
    expect(screen.getByText("CADRE")).toBeDefined();
  });

  /**
   * The dialog is opened by the app itself on the daemon routes (`openSettings("connection")`), and
   * this component stays mounted while closed - so the section arrives as a prop change rather than
   * at mount, and is followed during render rather than in an effect. `App.test.tsx` holds the
   * frame-level guarantee that buys (the section is never committed wrong); this holds the two
   * halves of the state rule that the render-phase update has to keep working.
   *
   * Following the prop while already open is why the fix is not simply a remount on open: the rail
   * and the daemon panel both route into a dialog that may already be up. Keeping the rail's choice
   * across an unrelated re-render is the other direction, and the reason the switch is keyed to the
   * prop *changing*.
   */
  it("follows a section change while it is already open, and otherwise keeps the rail's choice", () => {
    const store = createSessionStore();
    const view = (open: boolean, section: SettingsSection) => (
      <AppProvider value={{ store, controller: noop() }}>
        <SettingsModal open={open} initialSection={section} onClose={vi.fn()} />
      </AppProvider>
    );
    const { rerender } = render(view(true, "appearance"));
    fireEvent.click(screen.getByRole("button", { name: "About" }));
    expect(shownSection()).toBe("About");
    // A re-render that changes nothing must not drag the user back to `initialSection`.
    rerender(view(true, "appearance"));
    expect(shownSection()).toBe("About");
    rerender(view(true, "connection"));
    expect(shownSection()).toBe("Connection");

    // And a reopen starts where the caller asked *even when it asks for the same section as last
    // time*: it is `open` changing that re-arms this, which is why both halves are remembered.
    fireEvent.click(screen.getByRole("button", { name: "About" }));
    rerender(view(false, "connection"));
    expect(shownSection()).toBeNull();
    rerender(view(true, "connection"));
    expect(shownSection()).toBe("Connection");
  });

  it("reaches the Account section, which is where recovery lives", () => {
    // The section's own behaviour is AccountSettings.test.tsx's; what this owns is that the nav entry
    // exists and renders it, because a section unreachable from the rail is a feature nobody can use.
    renderModal(true);
    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    expect(screen.getByText(/No servers joined/)).toBeDefined();
  });

  it("invokes onClose from the close button", () => {
    const { onClose } = renderModal(true);
    fireEvent.click(screen.getByLabelText("close settings"));
    expect(onClose).toHaveBeenCalled();
  });
});
