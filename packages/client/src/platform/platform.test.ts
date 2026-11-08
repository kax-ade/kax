import { afterEach, describe, expect, it, vi } from "vitest";
import { tauriPlatform } from "./platform.tauri.js";
import { webPlatform } from "./platform.web.js";
import { createTauriLocalDaemon } from "./localDaemon.js";

/**
 * `@tauri-apps/api/core` is imported dynamically inside `openExternal`, so the mock has to be a
 * module mock rather than a stubbed global. `invoke` is the whole point of the assertions below:
 * the browser hop must leave the webview, because inside a packaged window it is `window.open` that
 * does nothing (#47).
 */
const invoke = vi.hoisted(() => vi.fn(async () => undefined as unknown));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

afterEach(() => {
  vi.restoreAllMocks();
  invoke.mockReset();
  invoke.mockResolvedValue(undefined);
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
});

describe("sandbox removal", () => {
  it("forwards only the uninstall verb through the native bridge", async () => {
    invoke.mockResolvedValueOnce({ code: 0, stdout: "removed", stderr: "", timedOut: false });
    await createTauriLocalDaemon().uninstallSandbox!();
    expect(invoke).toHaveBeenCalledWith("cadre_exec", { args: ["sandbox", "uninstall"], timeoutMs: 180_000 });
  });

  it.each([
    [{ code: 2, stdout: "", stderr: "UAC cancelled", timedOut: false }, "UAC cancelled"],
    [{ code: null, stdout: "", stderr: "", timedOut: true }, "sandbox uninstall timed out"],
  ])("reports a refused or timed out uninstall", async (result, message) => {
    invoke.mockResolvedValueOnce(result);
    await expect(createTauriLocalDaemon().uninstallSandbox!()).rejects.toThrow(message);
  });
});

describe("webPlatform", () => {
  it("exposes browser-safe defaults", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue({} as Window);

    expect(webPlatform.kind).toBe("web");
    expect(webPlatform.hasLocalDaemon).toBe(false);
    await expect(webPlatform.getAppVersion()).resolves.toBeTruthy();
    expect(webPlatform.themeReader()).toBeNull();
    expect(typeof webPlatform.openExternal).toBe("function");

    await webPlatform.openExternal("https://relay.test");
    expect(open).toHaveBeenCalledWith("https://relay.test", "_blank");
  });

  it("severs the opened page's handle back to this tab", async () => {
    // Reverse tabnabbing: a page opened with a live `opener` can navigate CADRE's own tab.
    const opened = { opener: window } as unknown as Window;
    vi.spyOn(window, "open").mockReturnValue(opened);
    await webPlatform.openExternal("https://relay.test");
    expect(opened.opener).toBeNull();
  });

  it("rejects when the tab is blocked instead of reporting success", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    await expect(webPlatform.openExternal("https://relay.test")).rejects.toThrow(/blocked/);
  });
});

describe("tauriPlatform.openExternal", () => {
  /**
   * The fix for #47. A packaged window drops `window.open(url, "_blank")` on the floor - `null`
   * back, no request, no error - so the hop has to go through the host process.
   */
  it("asks the host to open the URL when the Tauri bridge is there", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke: () => {} };

    await tauriPlatform.openExternal("https://relay.test/device?user_code=ABCD");

    expect(invoke).toHaveBeenCalledWith("open_external_url", {
      url: "https://relay.test/device?user_code=ABCD",
    });
    expect(open, "the webview's own window.open is what does not work").not.toHaveBeenCalled();
  });

  it("propagates the host's refusal rather than swallowing it", async () => {
    (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke: () => {} };
    invoke.mockRejectedValueOnce(new Error("refusing to open a file URL"));

    await expect(tauriPlatform.openExternal("file:///C:/evil.exe")).rejects.toThrow(/file URL/);
  });

  /**
   * The same bundle runs in `pnpm dev`, the scenario harness and jsdom, where there is no bridge to
   * invoke through and a popup genuinely works. That branch is not a fallback for a packaged
   * window - it is the one a browser tab takes.
   */
  it("falls back to window.open only when there is no Tauri bridge at all", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue({} as Window);

    await tauriPlatform.openExternal("https://relay.test");

    expect(open).toHaveBeenCalledWith("https://relay.test", "_blank");
    expect(invoke).not.toHaveBeenCalled();
  });
});
