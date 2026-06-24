import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { AppearanceSettings } from "./AppearanceSettings.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import { BUILTIN_THEMES } from "../../theme/builtins/index.js";
import type { Controller } from "../../store/controller.js";

const noop = () => ({}) as unknown as Controller;

describe("AppearanceSettings", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("switches theme, mode, and font through the store", () => {
    const store = createSessionStore();
    store.getState().setAvailableThemes(BUILTIN_THEMES);
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <AppearanceSettings />
      </AppProvider>,
    );

    expect(screen.getByText("Quiet Editorial")).toBeDefined();
    fireEvent.change(screen.getByLabelText("theme"), { target: { value: "warm-refined" } });
    expect(store.getState().themeId).toBe("warm-refined");

    fireEvent.click(screen.getByText("dark"));
    expect(store.getState().themeMode).toBe("dark");

    fireEvent.change(screen.getByLabelText("display font"), { target: { value: "Instrument Serif" } });
    expect(store.getState().fonts.display).toBe("Instrument Serif");

    expect(screen.getByRole("button", { name: /export theme/i })).toBeDefined();
  });
});
