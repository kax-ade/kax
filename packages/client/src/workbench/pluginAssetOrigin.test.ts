import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  pluginAssetOriginState,
  resetPluginAssetOriginForTest,
  resolvePluginAssetOrigin,
  setPluginAssetOriginForTest,
  whenPluginAssetOriginResolved,
} from "./pluginAssetOrigin.js";

declare global {
  interface Window {
    __TAURI_INTERNALS__?: { invoke(command: string, args?: unknown): Promise<unknown> };
  }
}

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

beforeEach(() => {
  resetPluginAssetOriginForTest();
});

afterEach(() => {
  delete window.__TAURI_INTERNALS__;
  resetPluginAssetOriginForTest();
  vi.restoreAllMocks();
});

describe("pluginAssetOriginState", () => {
  it("starts pending before resolution runs", () => {
    expect(pluginAssetOriginState()).toEqual({ kind: "pending" });
  });

  it("resolves to same-origin with no Tauri bridge at all -- a browser tab, scenarios, jsdom", async () => {
    await resolvePluginAssetOrigin();
    expect(pluginAssetOriginState()).toEqual({ kind: "same-origin" });
  });

  it("refuses a legacy same-origin answer from any Tauri build", async () => {
    window.__TAURI_INTERNALS__ = { invoke: vi.fn() };
    const { invoke } = await import("@tauri-apps/api/core");
    vi.mocked(invoke).mockResolvedValue({ kind: "sameOrigin" });
    await resolvePluginAssetOrigin();
    expect(pluginAssetOriginState()).toEqual({ kind: "blocked" });
  });

  it("resolves to the isolated loopback URL a packaged build reports", async () => {
    window.__TAURI_INTERNALS__ = { invoke: vi.fn() };
    const { invoke } = await import("@tauri-apps/api/core");
    vi.mocked(invoke).mockResolvedValue({
      kind: "isolated",
      url: "http://127.0.0.1:54321/deadbeef/asset-studio.html",
    });
    await resolvePluginAssetOrigin();
    expect(pluginAssetOriginState()).toEqual({
      kind: "isolated",
      url: "http://127.0.0.1:54321/deadbeef/asset-studio.html",
    });
  });

  it("never falls back to same-origin when the command rejects under a real Tauri bridge", async () => {
    window.__TAURI_INTERNALS__ = { invoke: vi.fn() };
    const { invoke } = await import("@tauri-apps/api/core");
    vi.mocked(invoke).mockRejectedValue(new Error("the isolated plugin asset server failed to start"));
    await resolvePluginAssetOrigin();
    // "blocked", never "same-origin": a packaged build must not silently regain the vulnerable
    // tauri://localhost path just because the loopback server failed to start.
    expect(pluginAssetOriginState()).toEqual({ kind: "blocked" });
  });

  it("is idempotent -- a second call while resolved does not re-invoke", async () => {
    window.__TAURI_INTERNALS__ = { invoke: vi.fn() };
    const { invoke } = await import("@tauri-apps/api/core");
    vi.mocked(invoke).mockResolvedValue({
      kind: "isolated",
      url: "http://127.0.0.1:3000/asset-studio.html",
    });
    await resolvePluginAssetOrigin();
    await resolvePluginAssetOrigin();
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});

describe("whenPluginAssetOriginResolved", () => {
  it("resolves immediately once the state is already settled", async () => {
    setPluginAssetOriginForTest({ kind: "same-origin" });
    await expect(whenPluginAssetOriginResolved()).resolves.toBeUndefined();
  });

  it("waits for a pending resolution and wakes every waiter once it settles", async () => {
    let waiterOneDone = false;
    let waiterTwoDone = false;
    const waiterOne = whenPluginAssetOriginResolved().then(() => {
      waiterOneDone = true;
    });
    const waiterTwo = whenPluginAssetOriginResolved().then(() => {
      waiterTwoDone = true;
    });
    expect(waiterOneDone).toBe(false);
    expect(waiterTwoDone).toBe(false);
    setPluginAssetOriginForTest({ kind: "isolated", url: "http://127.0.0.1:1/nonce/asset-studio.html" });
    await Promise.all([waiterOne, waiterTwo]);
    expect(waiterOneDone).toBe(true);
    expect(waiterTwoDone).toBe(true);
  });
});
