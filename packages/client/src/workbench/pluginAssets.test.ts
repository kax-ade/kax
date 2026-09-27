import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PLUGIN_ASSET_SOURCE_MISSING,
  readPluginAsset,
  readPluginAssetText,
  resetPluginAssetsForTest,
  setPluginAssetSource,
} from "./pluginAssets.js";

afterEach(resetPluginAssetsForTest);

describe("readPluginAsset", () => {
  it("reads through the installed source once per (machine, plugin, version, path) and caches", async () => {
    const read = vi.fn(async () => new TextEncoder().encode("<html/>"));
    setPluginAssetSource({ read });
    const a = await readPluginAsset("m", "p", "1.0.0", "frame/p.editor.html");
    const b = await readPluginAsset("m", "p", "1.0.0", "frame/p.editor.html");
    await readPluginAsset("m", "p", "1.0.1", "frame/p.editor.html");
    expect(new TextDecoder().decode(a)).toBe("<html/>");
    expect(b).toBe(a);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenNthCalledWith(1, "m", "p", "frame/p.editor.html");
  });

  it("keys the cache on every part: another machine, plugin or path is another read", async () => {
    const read = vi.fn(async () => new Uint8Array([1]));
    setPluginAssetSource({ read });
    await readPluginAsset("m", "p", "1.0.0", "icon.svg");
    await readPluginAsset("m2", "p", "1.0.0", "icon.svg");
    await readPluginAsset("m", "q", "1.0.0", "icon.svg");
    await readPluginAsset("m", "p", "1.0.0", "icon.png");
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("does not cache a failure, and refuses with no source", async () => {
    await expect(readPluginAsset("m", "p", "1.0.0", "icon.svg")).rejects.toThrow(PLUGIN_ASSET_SOURCE_MISSING);
    const read = vi.fn<[machineId: string, pluginId: string, path: string], Promise<Uint8Array>>()
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValueOnce(new Uint8Array([1]));
    setPluginAssetSource({ read });
    await expect(readPluginAsset("m", "p", "1.0.0", "icon.svg")).rejects.toThrow("down");
    expect(await readPluginAsset("m", "p", "1.0.0", "icon.svg")).toEqual(new Uint8Array([1]));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("a stale rejection after a source swap does not evict the successor's live entry", async () => {
    let rejectFirst!: (error: Error) => void;
    const first = vi.fn(() => new Promise<Uint8Array>((_, reject) => { rejectFirst = reject; }));
    const second = vi.fn(async () => new Uint8Array([2]));
    setPluginAssetSource({ read: first });
    const stale = readPluginAsset("m", "p", "1.0.0", "icon.svg");
    void stale.catch(() => {});
    setPluginAssetSource({ read: second });
    expect(await readPluginAsset("m", "p", "1.0.0", "icon.svg")).toEqual(new Uint8Array([2]));
    rejectFirst(new Error("late"));
    await expect(stale).rejects.toThrow("late");
    // Still cached: the successor's answer survived the predecessor's rejection.
    expect(await readPluginAsset("m", "p", "1.0.0", "icon.svg")).toEqual(new Uint8Array([2]));
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("decodes text through the same cache", async () => {
    const read = vi.fn(async () => new TextEncoder().encode("<svg/>"));
    setPluginAssetSource({ read });
    expect(await readPluginAssetText("m", "p", "1.0.0", "icon.svg")).toBe("<svg/>");
    expect(await readPluginAssetText("m", "p", "1.0.0", "icon.svg")).toBe("<svg/>");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("installing a source clears the cache, and the uninstaller only clears if still current", async () => {
    const first = vi.fn(async () => new Uint8Array([1]));
    const second = vi.fn(async () => new Uint8Array([2]));
    const uninstallFirst = setPluginAssetSource({ read: first });
    expect(await readPluginAsset("m", "p", "1.0.0", "icon.svg")).toEqual(new Uint8Array([1]));
    // A replacement drops what the previous source answered: the machine may be another one.
    const uninstallSecond = setPluginAssetSource({ read: second });
    expect(await readPluginAsset("m", "p", "1.0.0", "icon.svg")).toEqual(new Uint8Array([2]));
    // The stale uninstaller is a no-op: the source it installed is no longer the one in place.
    uninstallFirst();
    expect(await readPluginAsset("m", "p", "1.0.0", "icon.svg")).toEqual(new Uint8Array([2]));
    expect(second).toHaveBeenCalledTimes(1);
    uninstallSecond();
    await expect(readPluginAsset("m", "p", "1.0.0", "icon.svg")).rejects.toThrow(PLUGIN_ASSET_SOURCE_MISSING);
  });
});
