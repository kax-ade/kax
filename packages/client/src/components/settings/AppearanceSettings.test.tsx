import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AppearanceSettings } from "./AppearanceSettings.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import { BUILTIN_THEMES } from "../../theme/builtins/index.js";
import type { Controller } from "../../store/controller.js";

const noop = () => ({}) as unknown as Controller;

describe("AppearanceSettings", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("switches theme, mode, and font through the store", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setAvailableThemes(BUILTIN_THEMES);
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <AppearanceSettings />
      </AppProvider>,
    );

    await user.click(screen.getByLabelText("theme"));
    await user.click(await screen.findByText("Warm Refined"));
    expect(store.getState().themeId).toBe("warm-refined");

    await user.click(screen.getByRole("button", { name: "dark" }));
    expect(store.getState().themeMode).toBe("dark");

    await user.click(screen.getByLabelText("display font"));
    await user.click(await screen.findByText("Instrument Serif"));
    expect(store.getState().fonts.display).toBe("Instrument Serif");

    expect(screen.getByRole("button", { name: /export theme/i })).toBeDefined();
  });

  /**
   * The layout switch is gone, and so is the copy that came with it.
   *
   * The deleted test guarded a promise - "the same tabs, in the same order, with
   * the same one showing", and *not* scroll, cursor or undo, which survive only as
   * far as VS Code's own editor-state memory carries them across a close. That
   * promise had exactly one place to be made and this panel was it, so the guard
   * goes with the words rather than being re-homed onto copy that no longer exists.
   *
   * What is asserted instead is the absence: buddy is not a *choice* any more, so
   * offering one here would be the defect.
   */
  it("offers no layout choice", () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <AppearanceSettings />
      </AppProvider>,
    );

    expect(store.getState().layoutMode).toBe("buddy");
    expect(screen.queryByRole("button", { name: /workbench|buddy/i })).toBeNull();
    expect(screen.queryByText(/^layout$/i)).toBeNull();
  });
});
