import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isSelfContainedPluginDocument,
  pluginAssetOriginState,
  resetPluginAssetOriginForTest,
  resolvePluginAssetOrigin,
  setPluginAssetOriginForTest,
  whenPluginAssetOriginResolved,
} from "./pluginAssetOrigin.js";

const SELF_CONTAINED = `<!DOCTYPE html><html><head><style>body{margin:0}</style>
<script type="module">const studio = 1;</script></head><body><div id="root"></div></body></html>`;
const CHUNKED = `<!DOCTYPE html><html><head><script type="module" crossorigin src="/assets/entry-AAA.js"></script></head></html>`;

function fetchAnswering(status: number, body: string): typeof fetch {
  return vi.fn(async () => ({ ok: status === 200, text: async () => body })) as unknown as typeof fetch;
}

afterEach(() => {
  resetPluginAssetOriginForTest();
});

describe("isSelfContainedPluginDocument", () => {
  it("accepts an inline module script and refuses a document that still fetches one", () => {
    expect(isSelfContainedPluginDocument(SELF_CONTAINED)).toBe(true);
    expect(isSelfContainedPluginDocument(CHUNKED)).toBe(false);
    expect(isSelfContainedPluginDocument("<!DOCTYPE html><p>nothing</p>")).toBe(false);
  });
});

describe("resolvePluginAssetOrigin", () => {
  it("starts pending, then settles once to the fetched document as srcdoc", async () => {
    expect(pluginAssetOriginState()).toEqual({ kind: "pending" });
    const fetchImpl = fetchAnswering(200, SELF_CONTAINED);
    const woke = whenPluginAssetOriginResolved();
    await resolvePluginAssetOrigin("/plugin-frames/asset-studio.editor.html", fetchImpl);
    await woke;
    expect(pluginAssetOriginState()).toEqual({ kind: "ready", srcdoc: SELF_CONTAINED });
    expect(fetchImpl).toHaveBeenCalledWith("/plugin-frames/asset-studio.editor.html");
    await resolvePluginAssetOrigin("/plugin-frames/asset-studio.editor.html", fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("blocks on a 404, on a chunked document, and on a fetch that throws -- never a frame at this origin", async () => {
    await resolvePluginAssetOrigin("/x", fetchAnswering(404, ""));
    expect(pluginAssetOriginState("/x")).toEqual({ kind: "blocked" });
    resetPluginAssetOriginForTest();
    await resolvePluginAssetOrigin("/x", fetchAnswering(200, CHUNKED));
    expect(pluginAssetOriginState("/x")).toEqual({ kind: "blocked" });
    resetPluginAssetOriginForTest();
    await resolvePluginAssetOrigin("/x", (async () => { throw new Error("offline"); }) as unknown as typeof fetch);
    expect(pluginAssetOriginState("/x")).toEqual({ kind: "blocked" });
  });

  it("lets a test force the state", () => {
    setPluginAssetOriginForTest({ kind: "ready", srcdoc: "<p>x</p>" });
    expect(pluginAssetOriginState()).toEqual({ kind: "ready", srcdoc: "<p>x</p>" });
  });

  it("resolves each bundle on its own: one frame blocked leaves the other ready", async () => {
    const fetchImpl = vi.fn(async (url: string) => ({ ok: url.endsWith("desktop-pet.widget.html"), text: async () => SELF_CONTAINED })) as unknown as typeof fetch;
    await resolvePluginAssetOrigin(["/plugin-frames/asset-studio.editor.html", "/plugin-frames/desktop-pet.widget.html"], fetchImpl);
    expect(pluginAssetOriginState("/plugin-frames/asset-studio.editor.html")).toEqual({ kind: "blocked" });
    expect(pluginAssetOriginState("/plugin-frames/desktop-pet.widget.html")).toEqual({ kind: "ready", srcdoc: SELF_CONTAINED });
    expect(pluginAssetOriginState("/plugin-frames/other.html")).toEqual({ kind: "pending" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
