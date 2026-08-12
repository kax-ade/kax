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
   * The layout switch, and the copy that goes with it.
   *
   * The blurb is asserted because it is the one place this feature makes a promise
   * to a user, and the promise §2.2 actually supports is "the same tabs, in the same
   * order, with the same one showing" - not scroll position, not cursor, not undo,
   * which survive only as far as VS Code's own editor-state memory carries them
   * across a close. Copy that implied otherwise would be claiming something this
   * design does not implement, so the words are under test rather than under review.
   */
  it("switches the layout mode and describes only what buddy mode guarantees", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <AppearanceSettings />
      </AppProvider>,
    );

    expect(store.getState().layoutMode).toBe("buddy");
    const blurb = screen.getByText(/the same tabs, in the same order/i);
    expect(blurb.textContent).not.toMatch(/scroll|cursor|where you left off|undo/i);

    await user.click(screen.getByRole("button", { name: "Workbench" }));
    expect(store.getState().layoutMode).toBe("workbench");
    expect(screen.getByText(/nothing rearranging them/i)).toBeDefined();

    await user.click(screen.getByRole("button", { name: "Buddy" }));
    expect(store.getState().layoutMode).toBe("buddy");
  });
});
