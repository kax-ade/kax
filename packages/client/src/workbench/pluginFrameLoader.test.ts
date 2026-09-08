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
import { ASSET_STUDIO_BUNDLE_URL, PLUGIN_BUNDLE_URLS } from "./pluginBundles.js";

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
    await resolvePluginFrameLoader(PLUGIN_FRAME_LOADER_URL, fetchImpl);
    await woke;
    expect(pluginFrameLoaderState()).toEqual({ kind: "ready", srcdoc: SELF_CONTAINED });
    expect(fetchImpl).toHaveBeenCalledWith(PLUGIN_FRAME_LOADER_URL);
    await resolvePluginFrameLoader(PLUGIN_FRAME_LOADER_URL, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("fetches the loader and every bundled frame by default, on every target", async () => {
    const fetchImpl = fetchAnswering(200, SELF_CONTAINED);
    await resolvePluginFrameLoader(undefined, fetchImpl);
    const urls = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0] as string);
    expect(urls).toEqual([PLUGIN_FRAME_LOADER_URL, ...PLUGIN_BUNDLE_URLS]);
    expect(pluginFrameLoaderState()).toEqual({ kind: "ready", srcdoc: SELF_CONTAINED });
    expect(pluginFrameLoaderState(ASSET_STUDIO_BUNDLE_URL)).toEqual({ kind: "ready", srcdoc: SELF_CONTAINED });
  });

  it("blocks on a 404, on a chunked document, and on a fetch that throws -- never a frame at this origin", async () => {
    await resolvePluginFrameLoader("/x", fetchAnswering(404, ""));
    expect(pluginFrameLoaderState("/x")).toEqual({ kind: "blocked" });
    resetPluginFrameLoaderForTest();
    await resolvePluginFrameLoader("/x", fetchAnswering(200, CHUNKED));
    expect(pluginFrameLoaderState("/x")).toEqual({ kind: "blocked" });
    resetPluginFrameLoaderForTest();
    await resolvePluginFrameLoader("/x", (async () => { throw new Error("offline"); }) as unknown as typeof fetch);
    expect(pluginFrameLoaderState("/x")).toEqual({ kind: "blocked" });
  });

  it("lets a test force the state", () => {
    setPluginFrameLoaderForTest({ kind: "ready", srcdoc: "<p>x</p>" });
    expect(pluginFrameLoaderState()).toEqual({ kind: "ready", srcdoc: "<p>x</p>" });
    expect(pluginFrameLoaderState(ASSET_STUDIO_BUNDLE_URL)).toEqual({ kind: "pending" });
  });

  it("resolves each document on its own: one frame blocked leaves the other ready", async () => {
    const fetchImpl = vi.fn(async (url: string) => ({ ok: url.endsWith("desktop-pet.widget.html"), text: async () => SELF_CONTAINED })) as unknown as typeof fetch;
    await resolvePluginFrameLoader(["/plugin-frames/asset-studio.editor.html", "/plugin-frames/desktop-pet.widget.html"], fetchImpl);
    expect(pluginFrameLoaderState("/plugin-frames/asset-studio.editor.html")).toEqual({ kind: "blocked" });
    expect(pluginFrameLoaderState("/plugin-frames/desktop-pet.widget.html")).toEqual({ kind: "ready", srcdoc: SELF_CONTAINED });
    expect(pluginFrameLoaderState("/plugin-frames/other.html")).toEqual({ kind: "pending" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
