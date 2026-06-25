import { describe, expect, it, vi } from "vitest";
import { webPlatform } from "./platform.web.js";

describe("webPlatform", () => {
  it("exposes browser-safe defaults", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);

    expect(webPlatform.kind).toBe("web");
    expect(webPlatform.hasLocalDaemon).toBe(false);
    await expect(webPlatform.getAppVersion()).resolves.toBeTruthy();
    expect(webPlatform.themeReader()).toBeNull();
    await expect(webPlatform.createLocalFileSystem("/tmp")).resolves.toBeNull();
    expect(typeof webPlatform.openExternal).toBe("function");

    webPlatform.openExternal("https://relay.test");
    expect(open).toHaveBeenCalledWith("https://relay.test", "_blank");
    open.mockRestore();
  });
});
