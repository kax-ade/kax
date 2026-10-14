import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ExperimentsSettings } from "./ExperimentsSettings.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore, settingsFromDocument } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import { PlatformProvider } from "../../platform/context.js";
import { tauriPlatform, webPlatform } from "../../platform/index.js";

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
    // Three experiments now wear the chip, so the assertion names the row rather than the count.
    expect(screen.getAllByText("Experimental")).toHaveLength(3);
    expect(toggle.closest("div")?.textContent).toContain("Experimental");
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

  /**
   * The plugin-confirmation bypass (D4, owner's §11 answer 2).
   *
   * Two things this must be: **off by default**, because it is the switch that removes a gate, and
   * **honest about its limit**, because the one thing it cannot cover is stated nowhere else a user
   * reads. The second is why the hint is asserted word by word rather than for a substring.
   */
  it("offers the plugin bypass off by default, and says what it cannot cover", () => {
    const store = createSessionStore();
    render(<AppProvider value={{ store, controller: noop() }}><ExperimentsSettings /></AppProvider>);
    const toggle = screen.getByRole("switch", { name: "let plugins act without asking" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(store.getState().pluginConfirmationsOff).toBe(false);
    // The reach: every installed plugin, without asking.
    expect(document.getElementById("settings-experiment-plugin-confirmations-hint")?.textContent).toMatch(/every installed plugin/);
    // The limit: a background service was never gated, and the sentence says so rather than
    // letting "it does not cover a service" be inferred from the absence of a mention.
    expect(document.getElementById("settings-experiment-plugin-confirmations-hint")?.textContent).toMatch(/cannot cover a plugin that runs a background service/);
    expect(toggle.getAttribute("aria-describedby")).toBe("settings-experiment-plugin-confirmations-hint");
  });

  it("turns the bypass on, and the choice survives a restart", async () => {
    const store = createSessionStore();
    render(<AppProvider value={{ store, controller: noop() }}><ExperimentsSettings /></AppProvider>);
    await userEvent.setup().click(screen.getByRole("switch", { name: "let plugins act without asking" }));
    expect(store.getState().pluginConfirmationsOff).toBe(true);
    const saved = settingsFromDocument(localStorage.getItem("cadre.settings") ?? undefined);
    expect(createSessionStore({ settings: saved }).getState().pluginConfirmationsOff).toBe(true);
  });

  /**
   * Remote workspaces: the first public release is local-only, so the desktop ships with every way
   * onto a server hidden behind this switch, off.
   */
  it("offers remote workspaces off by default, labelled as an experiment", () => {
    const store = createSessionStore();
    render(
      <PlatformProvider value={tauriPlatform}>
        <AppProvider value={{ store, controller: noop() }}><ExperimentsSettings /></AppProvider>
      </PlatformProvider>,
    );
    const toggle = screen.getByRole("switch", { name: "remote workspaces experiment" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(store.getState().remoteFeaturesExperiment).toBe(false);
    expect(toggle.getAttribute("aria-describedby")).toBe("settings-experiment-remote-hint");
    expect(document.getElementById("settings-experiment-remote-hint")?.textContent).toMatch(/works with this machine only/);
  });

  it("switches remote workspaces on, and the choice survives a restart", async () => {
    const store = createSessionStore();
    render(
      <PlatformProvider value={tauriPlatform}>
        <AppProvider value={{ store, controller: noop() }}><ExperimentsSettings /></AppProvider>
      </PlatformProvider>,
    );
    await userEvent.setup().click(screen.getByRole("switch", { name: "remote workspaces experiment" }));
    expect(store.getState().remoteFeaturesExperiment).toBe(true);
    const saved = settingsFromDocument(localStorage.getItem("cadre.settings") ?? undefined);
    expect(createSessionStore({ settings: saved }).getState().remoteFeaturesExperiment).toBe(true);
  });

  it("reads anything but a literal true as off for remote workspaces", () => {
    for (const value of ["yes", 1, "true", null]) {
      const settings = settingsFromDocument(JSON.stringify({ remoteFeaturesExperiment: value }));
      expect(createSessionStore({ settings }).getState().remoteFeaturesExperiment).toBe(false);
    }
  });

  /** The web build is a relay client and nothing else, so there is no switch to offer there. */
  it("does not offer remote workspaces on the web", () => {
    const store = createSessionStore();
    render(
      <PlatformProvider value={webPlatform}>
        <AppProvider value={{ store, controller: noop() }}><ExperimentsSettings /></AppProvider>
      </PlatformProvider>,
    );
    expect(screen.queryByRole("switch", { name: "remote workspaces experiment" })).toBeNull();
  });

  it("reads anything but a literal true as off for the bypass too", () => {
    // The safe direction matters more here than anywhere else in this file: a truthy reading of a
    // hand-edited `"true"` would silently remove a gate.
    for (const value of ["yes", 1, "true", {}]) {
      const settings = settingsFromDocument(JSON.stringify({ pluginConfirmationsOff: value }));
      expect(createSessionStore({ settings }).getState().pluginConfirmationsOff).toBe(false);
    }
  });
});
