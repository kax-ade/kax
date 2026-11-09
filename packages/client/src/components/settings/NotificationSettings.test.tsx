import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NotificationSettings } from "./NotificationSettings.js";
import { AppProvider } from "../../react/context.js";
import { PlatformProvider } from "../../platform/context.js";
import { webPlatform } from "../../platform/index.js";
import { createSessionStore, settingsFromDocument } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import type { Platform } from "../../platform/types.js";

const noop = () => ({}) as unknown as Controller;

function mount(platform: Platform = webPlatform) {
  const store = createSessionStore();
  render(
    <PlatformProvider value={platform}>
      <AppProvider value={{ store, controller: noop() }}><NotificationSettings /></AppProvider>
    </PlatformProvider>,
  );
  return store;
}

describe("NotificationSettings", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("offers the three modes, with background chosen out of the box", () => {
    const store = mount();
    expect(store.getState().notificationMode).toBe("background");
    expect((screen.getByRole("radio", { name: /When CADRE is in the background/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole("radio", { name: /Never/ })).toBeDefined();
    expect(screen.getByRole("radio", { name: /Always/ })).toBeDefined();
  });

  it("saves the choice, and asks for permission when the choice posts", async () => {
    const requestPermission = vi.fn(async () => {});
    const store = mount({ ...webPlatform, notifications: { ...webPlatform.notifications!, requestPermission } });
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: /Never/ }));
    expect(store.getState().notificationMode).toBe("off");
    expect(requestPermission).not.toHaveBeenCalled();
    await user.click(screen.getByRole("radio", { name: /Always/ }));
    expect(store.getState().notificationMode).toBe("always");
    expect(requestPermission).toHaveBeenCalledTimes(1);
    const saved = settingsFromDocument(localStorage.getItem("cadre.settings") ?? undefined);
    expect(createSessionStore({ settings: saved }).getState().notificationMode).toBe("always");
  });

  /** The settings document is a file somebody can edit: an unknown mode is the default, not trusted. */
  it("reads an unrecognised stored mode as the default", () => {
    for (const value of ["loud", 1, null, true]) {
      const settings = settingsFromDocument(JSON.stringify({ notificationMode: value }));
      expect(createSessionStore({ settings }).getState().notificationMode).toBe("background");
    }
  });

  /** #1396: when a running chat with no progress is called stuck. Ten minutes unless chosen. */
  it("offers the stalled-step threshold, ten minutes out of the box, and saves a choice", async () => {
    const store = mount();
    expect(store.getState().stallMinutes).toBe(10);
    const user = userEvent.setup();
    const trigger = screen.getByRole("combobox", { name: /Warn when a step makes no progress/ });
    expect(trigger.textContent).toContain("After 10 min");
    await user.click(trigger);
    await user.click(await screen.findByRole("option", { name: "Never" }));
    expect(store.getState().stallMinutes).toBe(0);
    const saved = settingsFromDocument(localStorage.getItem("cadre.settings") ?? undefined);
    expect(createSessionStore({ settings: saved }).getState().stallMinutes).toBe(0);
  });

  it("reads a threshold it does not offer as the default", () => {
    for (const value of [7, -1, "10", null, 1e9]) {
      const settings = settingsFromDocument(JSON.stringify({ stallMinutes: value }));
      expect(createSessionStore({ settings }).getState().stallMinutes).toBe(10);
    }
    {
      const store = createSessionStore();
      store.getState().setStallMinutes(7);
      expect(store.getState().stallMinutes).toBe(10);
    }
  });

  /** #1387: background-task notifications are on out of the box, can be switched off, and stay off. */
  it("offers a switch for background-task notifications, on by default, and saves it", async () => {
    const store = mount();
    expect(store.getState().notifyBackgroundTasks).toBe(true);
    const box = screen.getByRole("checkbox", { name: /Notify about background tasks/ }) as HTMLInputElement;
    expect(box.checked).toBe(true);
    await userEvent.setup().click(box);
    expect(store.getState().notifyBackgroundTasks).toBe(false);
    const saved = settingsFromDocument(localStorage.getItem("cadre.settings") ?? undefined);
    expect(createSessionStore({ settings: saved }).getState().notifyBackgroundTasks).toBe(false);
    // A document that predates the switch, or holds something else, leaves it on.
    for (const value of [undefined, "no", 0, null]) {
      const settings = settingsFromDocument(JSON.stringify({ notifyBackgroundTasks: value }));
      expect(createSessionStore({ settings }).getState().notifyBackgroundTasks).toBe(true);
    }
  });
});
