import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AppearanceSettings } from "./AppearanceSettings.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";

const noop = () => ({}) as unknown as Controller;

describe("AppearanceSettings", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("switches theme, mode, and font through the store", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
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
    // The chosen mode is announced, not only painted.
    expect(screen.getByRole("button", { name: "dark" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "light" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("group", { name: "Mode" })).toBeDefined();

    await user.click(screen.getByLabelText("display font"));
    await user.click(await screen.findByText("Instrument Serif"));
    expect(store.getState().fonts.display).toBe("Instrument Serif");

    expect(screen.getByRole("button", { name: /export theme/i })).toBeDefined();
  });

  /**
   * The transcript detail control, which is how a reader reaches the machinery rows.
   *
   * The level **ids** are not translated and are asserted as such: `LogPart` prints the same word in
   * the transcript's own `[warn]` marker, so translating them here would make the setting and the
   * rows it governs disagree. The sentence beside each id is what a reader chooses on, since neither
   * `info` nor `debug` implies the other on its own.
   */
  it("sets the transcript log level through the store", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <AppearanceSettings />
      </AppProvider>,
    );

    expect(store.getState().logLevel).toBe("info");
    await user.click(screen.getByLabelText("transcript detail level"));
    await user.click(await screen.findByText("debug — and vendor machinery"));
    expect(store.getState().logLevel).toBe("debug");
  });

  /**
   * The hint under the control, and it is load-bearing rather than decoration: a row below the level
   * is *absent* from the transcript, with nothing in its place, so a reader who does not know the
   * setting exists has no way to find out. That is the one real cost of dropping the rows rather
   * than collapsing them into a count, and this is where it is paid.
   */
  it("says that quieter levels withhold rows without deleting them", () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <AppearanceSettings />
      </AppProvider>,
    );
    expect(screen.getByText(/hide machinery rows/i)).toBeDefined();
    expect(screen.getByText(/Nothing is deleted/i)).toBeDefined();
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
