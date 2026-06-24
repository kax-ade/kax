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
    const btn = screen.getByLabelText("rebind Navigate back");
    fireEvent.click(btn);
    // modifier-only is ignored, then a real key binds
    fireEvent.keyDown(btn, { key: "Control", ctrlKey: true });
    fireEvent.keyDown(btn, { key: "k", ctrlKey: true });
    expect(store.getState().keybindings.navBack).toBe("Ctrl+k");
  });

  it("resets to defaults", () => {
    const store = createSessionStore();
    store.getState().setKeybindings({ navBack: "Ctrl+1", navForward: "Ctrl+2" });
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <KeybindingsSettings />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /reset to defaults/i }));
    expect(store.getState().keybindings).toEqual(DEFAULT_KEYBINDINGS);
  });
});
