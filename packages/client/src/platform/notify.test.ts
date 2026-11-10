import { afterEach, describe, expect, it, vi } from "vitest";
import { createTauriNotificationSink, createWebNotificationSink } from "./notify.js";
const { setBadgeCount } = vi.hoisted(() => ({ setBadgeCount: vi.fn(async (_count?: number) => {}) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setBadgeCount }) }));
afterEach(() => { vi.restoreAllMocks(); Reflect.deleteProperty(window, "__TAURI_INTERNALS__"); Reflect.deleteProperty(navigator, "setAppBadge"); Reflect.deleteProperty(navigator, "clearAppBadge"); });
describe("notification badge", () => {
  it("sets and clears the native app count", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
    const sink = createTauriNotificationSink();
    await sink.setBadgeCount?.(3);
    expect(setBadgeCount).toHaveBeenLastCalledWith(3);
    await sink.setBadgeCount?.(0);
    expect(setBadgeCount).toHaveBeenLastCalledWith(undefined);
  });
  it("uses the browser badge when supported and tolerates a browser without it", async () => {
    const set = vi.fn(async (_count: number) => {});
    const clear = vi.fn(async () => {});
    Object.defineProperty(navigator, "setAppBadge", { value: set, configurable: true });
    Object.defineProperty(navigator, "clearAppBadge", { value: clear, configurable: true });
    const sink = createWebNotificationSink();
    await sink.setBadgeCount?.(2);
    await sink.setBadgeCount?.(0);
    expect(set).toHaveBeenCalledWith(2);
    expect(clear).toHaveBeenCalledOnce();
    Reflect.deleteProperty(navigator, "setAppBadge");
    Reflect.deleteProperty(navigator, "clearAppBadge");
    await expect(sink.setBadgeCount?.(1)).resolves.toBeUndefined();
  });
});
