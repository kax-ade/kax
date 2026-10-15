import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PLUGIN_ASSET_SOURCE_MISSING,
  pluginAssetRouteVersion,
  readPluginAsset,
  readPluginAssetText,
  resetPluginAssetsForTest,
  routePluginAssetsForMachine,
  setPluginAssetSource,
  subscribePluginAssetRoutes,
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

/** #1007: a machine's files read over the connection that owns it, not the workspace's engine. */
describe("routePluginAssetsForMachine", () => {
  it("sends one machine's reads to its route and every other machine's to the installed source", async () => {
    const workspace = vi.fn(async () => new Uint8Array([1]));
    const local = vi.fn(async () => new Uint8Array([2]));
    setPluginAssetSource({ read: workspace });
    routePluginAssetsForMachine("box", { read: local });
    expect(await readPluginAsset("box", "p", "1.0.0", "icon.svg")).toEqual(new Uint8Array([2]));
    expect(await readPluginAsset("remote", "p", "1.0.0", "icon.svg")).toEqual(new Uint8Array([1]));
    expect(local).toHaveBeenCalledWith("box", "p", "icon.svg");
    expect(workspace).toHaveBeenCalledWith("remote", "p", "icon.svg");
    expect(workspace).not.toHaveBeenCalledWith("box", expect.anything(), expect.anything());
  });

  it("answers for its machine even with no source installed", async () => {
    routePluginAssetsForMachine("box", { read: async () => new Uint8Array([2]) });
    expect(await readPluginAsset("box", "p", "1.0.0", "icon.svg")).toEqual(new Uint8Array([2]));
    await expect(readPluginAsset("remote", "p", "1.0.0", "icon.svg")).rejects.toThrow(PLUGIN_ASSET_SOURCE_MISSING);
  });

  it("drops a read still pending on the old path for that machine only, and tells listeners", async () => {
    const workspace = vi.fn(() => new Promise<Uint8Array>(() => {}));
    setPluginAssetSource({ read: workspace });
    void readPluginAsset("box", "p", "1.0.0", "icon.svg");
    const remote = readPluginAsset("remote", "p", "1.0.0", "icon.svg");
    const listener = vi.fn();
    const unsubscribe = subscribePluginAssetRoutes(listener);
    expect(pluginAssetRouteVersion("box")).toBe(0);
    routePluginAssetsForMachine("box", { read: async () => new Uint8Array([2]) });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(pluginAssetRouteVersion("box")).toBe(1);
    expect(pluginAssetRouteVersion("remote")).toBe(0);
    // Not the hung read: the route is asked afresh.
    expect(await readPluginAsset("box", "p", "1.0.0", "icon.svg")).toEqual(new Uint8Array([2]));
    // The other machine's entry is untouched -- the same pending promise, not a second read.
    expect(readPluginAsset("remote", "p", "1.0.0", "icon.svg")).toBe(remote);
    expect(workspace).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("falls back to the installed source once removed, and a stale remover does nothing", async () => {
    const workspace = vi.fn(async () => new Uint8Array([1]));
    setPluginAssetSource({ read: workspace });
    const removeFirst = routePluginAssetsForMachine("box", { read: async () => new Uint8Array([2]) });
    const removeSecond = routePluginAssetsForMachine("box", { read: async () => new Uint8Array([3]) });
    removeFirst();
    expect(await readPluginAsset("box", "p", "1.0.0", "a.svg")).toEqual(new Uint8Array([3]));
    removeSecond();
    expect(await readPluginAsset("box", "p", "1.0.0", "b.svg")).toEqual(new Uint8Array([1]));
    expect(workspace).toHaveBeenCalledWith("box", "p", "b.svg");
  });

  /*
    Closing the Store removes its route and then drops the connection under it: a read still waiting
    on that connection can only fail, so removal hands it back to the installed source and tells
    readers to ask again. Bytes that already arrived stay -- they are the same bytes either way.
  */
  it("on removal, re-asks a read in flight on the route but keeps bytes it already answered", async () => {
    const workspace = vi.fn(async () => new Uint8Array([1]));
    setPluginAssetSource({ read: workspace });
    const remove = routePluginAssetsForMachine("box", {
      read: (_machine, _plugin, path) => path === "done.svg" ? Promise.resolve(new Uint8Array([2])) : new Promise<Uint8Array>(() => {}),
    });
    expect(await readPluginAsset("box", "p", "1.0.0", "done.svg")).toEqual(new Uint8Array([2]));
    void readPluginAsset("box", "p", "1.0.0", "hung.svg");
    const before = pluginAssetRouteVersion("box");
    remove();
    expect(pluginAssetRouteVersion("box")).toBe(before + 1);
    expect(await readPluginAsset("box", "p", "1.0.0", "hung.svg")).toEqual(new Uint8Array([1]));
    expect(await readPluginAsset("box", "p", "1.0.0", "done.svg")).toEqual(new Uint8Array([2]));
    expect(workspace).toHaveBeenCalledTimes(1);
  });
});
