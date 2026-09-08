import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isSelfContainedPluginDocument,
  pluginFrameLoaderState,
  PLUGIN_FRAME_LOADER_URL,
  resetPluginFrameLoaderForTest,
  resolvePluginFrameLoader,
  setPluginFrameLoaderForTest,
  whenPluginFrameLoaderResolved,
} from "./pluginFrameLoader.js";

const SELF_CONTAINED = `<!DOCTYPE html><html><head><style>body{margin:0}</style>
<script type="module">const studio = 1;</script></head><body><div id="root"></div></body></html>`;
const CHUNKED = `<!DOCTYPE html><html><head><script type="module" crossorigin src="/assets/entry-AAA.js"></script></head></html>`;

function fetchAnswering(status: number, body: string): typeof fetch {
  return vi.fn(async () => ({ ok: status === 200, text: async () => body })) as unknown as typeof fetch;
}

afterEach(() => {
  resetPluginFrameLoaderForTest();
});

describe("isSelfContainedPluginDocument", () => {
  it("accepts an inline module script and refuses a document that still fetches one", () => {
    expect(isSelfContainedPluginDocument(SELF_CONTAINED)).toBe(true);
    expect(isSelfContainedPluginDocument(CHUNKED)).toBe(false);
    expect(isSelfContainedPluginDocument("<!DOCTYPE html><p>nothing</p>")).toBe(false);
  });
});

describe("resolvePluginFrameLoader", () => {
  it("names the loader document at the URL the vite plugin serves and the build emits", () => {
    expect(PLUGIN_FRAME_LOADER_URL).toBe("/plugin-frames/plugin-frame-loader.html");
  });

  it("starts pending, then settles once to the fetched loader as srcdoc", async () => {
    expect(pluginFrameLoaderState()).toEqual({ kind: "pending" });
    const fetchImpl = fetchAnswering(200, SELF_CONTAINED);
    const woke = whenPluginFrameLoaderResolved();
    await resolvePluginFrameLoader(fetchImpl);
    await woke;
    expect(pluginFrameLoaderState()).toEqual({ kind: "ready", srcdoc: SELF_CONTAINED });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(PLUGIN_FRAME_LOADER_URL);
    // The loader is the only document fetched, and only once: a second call is a no-op.
    await resolvePluginFrameLoader(fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("blocks on a 404, on a chunked document, and on a fetch that throws -- never a frame at this origin", async () => {
    await resolvePluginFrameLoader(fetchAnswering(404, ""));
    expect(pluginFrameLoaderState()).toEqual({ kind: "blocked" });
    resetPluginFrameLoaderForTest();
    await resolvePluginFrameLoader(fetchAnswering(200, CHUNKED));
    expect(pluginFrameLoaderState()).toEqual({ kind: "blocked" });
    resetPluginFrameLoaderForTest();
    await resolvePluginFrameLoader((async () => { throw new Error("offline"); }) as unknown as typeof fetch);
    expect(pluginFrameLoaderState()).toEqual({ kind: "blocked" });
  });

  it("wakes every waiter exactly when it settles, and answers a late waiter at once", async () => {
    const order: string[] = [];
    const first = whenPluginFrameLoaderResolved().then(() => order.push("first"));
    const second = whenPluginFrameLoaderResolved().then(() => order.push("second"));
    expect(order).toEqual([]);
    setPluginFrameLoaderForTest({ kind: "blocked" });
    await Promise.all([first, second]);
    expect(order).toEqual(["first", "second"]);
    await whenPluginFrameLoaderResolved(); // already settled: resolves without a wake
  });

  it("lets a test force the state, and a forced state is not fetched over", async () => {
    setPluginFrameLoaderForTest({ kind: "ready", srcdoc: "<p>x</p>" });
    expect(pluginFrameLoaderState()).toEqual({ kind: "ready", srcdoc: "<p>x</p>" });
    const fetchImpl = fetchAnswering(200, SELF_CONTAINED);
    await resolvePluginFrameLoader(fetchImpl);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(pluginFrameLoaderState()).toEqual({ kind: "ready", srcdoc: "<p>x</p>" });
  });
});
