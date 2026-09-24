import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ExperimentsSettings } from "./ExperimentsSettings.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore, settingsFromDocument } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";

const noop = () => ({}) as unknown as Controller;

/**
 * #752: turn-lock is a labelled experiment in Settings, and shared-queue is the default. It replaced
 * the `?features=turn-lock` query flag, which no user could reach.
 */
describe("ExperimentsSettings", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("offers the turn lock off by default, labelled as an experiment", () => {
    const store = createSessionStore();
    render(<AppProvider value={{ store, controller: noop() }}><ExperimentsSettings /></AppProvider>);
    const toggle = screen.getByRole("switch", { name: "turn lock experiment" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(store.getState().turnLockExperiment).toBe(false);
    expect(screen.getByText("Experimental")).toBeDefined();
    // It says what the default is, so a reader knows what they are choosing *against*.
    expect(screen.getByText(/types into one queue/)).toBeDefined();
    // And a screen reader hears it too: the switch is described by that sentence.
    expect(toggle.getAttribute("aria-describedby")).toBe("settings-experiment-turn-lock-hint");
    expect(document.getElementById("settings-experiment-turn-lock-hint")?.textContent).toMatch(/types into one queue/);
  });

  it("switches it on, and the choice survives a restart", async () => {
    const store = createSessionStore();
    render(<AppProvider value={{ store, controller: noop() }}><ExperimentsSettings /></AppProvider>);
    await userEvent.setup().click(screen.getByRole("switch", { name: "turn lock experiment" }));
    expect(store.getState().turnLockExperiment).toBe(true);

    const saved = settingsFromDocument(localStorage.getItem("cadre.settings") ?? undefined);
    expect(saved.turnLockExperiment).toBe(true);
    expect(createSessionStore({ settings: saved }).getState().turnLockExperiment).toBe(true);
  });

  /** Strict, like `autoInstallUpdates`: the settings document is a file somebody can edit. */
  it("reads anything but a literal true as off", () => {
    for (const value of ["yes", 1, null, "true"]) {
      const settings = settingsFromDocument(JSON.stringify({ turnLockExperiment: value }));
      expect(createSessionStore({ settings }).getState().turnLockExperiment).toBe(false);
    }
  });
});
