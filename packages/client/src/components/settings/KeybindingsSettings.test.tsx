import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { KeybindingsSettings } from "./KeybindingsSettings.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore, DEFAULT_KEYBINDINGS } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";

const noop = () => ({}) as unknown as Controller;

describe("KeybindingsSettings", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("captures a new combo for navigate back", () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <KeybindingsSettings />
      </AppProvider>,
    );
    const btn = screen.getByLabelText(/rebind Navigate back/);
    fireEvent.click(btn);
    // modifier-only is ignored, then a real key binds
    fireEvent.keyDown(btn, { key: "Control", ctrlKey: true });
    fireEvent.keyDown(btn, { key: "k", ctrlKey: true });
    expect(store.getState().keybindings.navBack).toBe("Ctrl+k");
  });

  /**
   * The accessible name has to carry the combo. It used to be a flat `rebind ${label}`, and an
   * `aria-label` **replaces** the element's children - so the shortcut on the face of the button,
   * which is the only thing this control is for, did not exist for a screen reader.
   */
  it("reads out the combo currently bound", () => {
    const store = createSessionStore();
    store.getState().setKeybindings({ navBack: "Ctrl+9", navForward: "Ctrl+0", openSearch: "Ctrl+Shift+F", closeSession: "Ctrl+w", toggleSidebar: "Ctrl+b", toggleRailAutoHide: "Ctrl+Alt+b", enhancePrompt: "Ctrl+Shift+E" });
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <KeybindingsSettings />
      </AppProvider>,
    );
    expect(screen.getByRole("button", { name: /rebind Navigate back, currently Ctrl\+9/ })).toBeDefined();
  });

  /**
   * A bare key cannot be bound. These shortcuts are dispatched from a `window` listener, so binding
   * `a` hands that key to the shortcut app-wide and the composer becomes untypeable with nothing on
   * screen to say why.
   */
  it("refuses a bare key, says why, and keeps listening", () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <KeybindingsSettings />
      </AppProvider>,
    );
    const btn = screen.getByLabelText(/rebind Navigate back/);
    fireEvent.click(btn);

    for (const key of ["a", " ", "Tab", "ArrowLeft"]) {
      fireEvent.keyDown(btn, { key });
      expect(store.getState().keybindings.navBack).toBe(DEFAULT_KEYBINDINGS.navBack);
    }
    // Shift alone is not a modifier for this purpose: Shift+A is how a capital A is typed.
    fireEvent.keyDown(btn, { key: "A", shiftKey: true });
    expect(store.getState().keybindings.navBack).toBe(DEFAULT_KEYBINDINGS.navBack);
    expect(screen.getByRole("alert").textContent).toMatch(/Ctrl, Alt or Meta/);

    // Still listening, so the next keystroke can be a valid one.
    fireEvent.keyDown(btn, { key: "j", ctrlKey: true });
    expect(store.getState().keybindings.navBack).toBe("Ctrl+j");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  /** A function key types nothing, so it is a shortcut on its own. */
  it("accepts a bare function key", () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <KeybindingsSettings />
      </AppProvider>,
    );
    const btn = screen.getByLabelText(/rebind Navigate back/);
    fireEvent.click(btn);
    fireEvent.keyDown(btn, { key: "F7" });
    expect(store.getState().keybindings.navBack).toBe("F7");
  });

  /** #998: the composer's Enhance prompt is a row like the others, and keeps its default until moved. */
  it("rebinds the Enhance prompt shortcut", () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <KeybindingsSettings />
      </AppProvider>,
    );
    const btn = screen.getByLabelText(/rebind Enhance the prompt, currently/);
    expect(btn.textContent).toBe(DEFAULT_KEYBINDINGS.enhancePrompt);
    fireEvent.click(btn);
    fireEvent.keyDown(btn, { key: "R", altKey: true, shiftKey: true });
    expect(store.getState().keybindings.enhancePrompt).toBe("Alt+Shift+R");
  });

  it("resets to defaults", () => {
    const store = createSessionStore();
    store.getState().setKeybindings({ navBack: "Ctrl+1", navForward: "Ctrl+2", openSearch: "Ctrl+Shift+F", closeSession: "Ctrl+w", toggleSidebar: "Ctrl+b", toggleRailAutoHide: "Ctrl+Alt+b", enhancePrompt: "Ctrl+Shift+E" });
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <KeybindingsSettings />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /reset to defaults/i }));
    expect(store.getState().keybindings).toEqual(DEFAULT_KEYBINDINGS);
  });
});
