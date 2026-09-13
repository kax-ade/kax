import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PluginManifest } from "@cadre/protocol";
import { PLUGIN_BUNDLE_URLS, bundledPluginManifest, bundledPluginManifests, pluginBundleUrl, pluginFrameSandbox } from "./pluginBundles.js";

const PLUGINS_DIR = resolve(fileURLToPath(import.meta.url), "../../../../../plugins");
const FRAMES = JSON.parse(readFileSync(resolve(fileURLToPath(import.meta.url), "../../../plugin-frames.json"), "utf8")) as Record<string, unknown>;

/**
 * The three registries a plugin lives in -- the daemon's `bundled_manifests()` (the manifest files),
 * this build's frame table, and the frame build's own inventory -- must agree, and nothing at build
 * time enforced it: a mismatch degraded silently to a tab with no frame. This is the fence.
 */
describe("bundled plugin registries agree", () => {
  const manifestDirs = readdirSync(PLUGINS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && readdirSync(resolve(PLUGINS_DIR, entry.name)).includes("manifest.json"))
    .map((entry) => entry.name);

  it("every manifest on disk is bundled by the client, byte for byte, and parses", () => {
    expect(manifestDirs.length).toBeGreaterThan(0);
    for (const dir of manifestDirs) {
      const onDisk = JSON.parse(readFileSync(resolve(PLUGINS_DIR, dir, "manifest.json"), "utf8"));
      expect(PluginManifest.safeParse(onDisk).success, dir).toBe(true);
      expect(bundledPluginManifest(onDisk.id), `${dir}: bundled by the client`).toEqual(onDisk);
    }
    expect(bundledPluginManifests().map((manifest) => manifest.id).sort()).toEqual(
      manifestDirs.map((dir) => JSON.parse(readFileSync(resolve(PLUGINS_DIR, dir, "manifest.json"), "utf8")).id as string).sort(),
    );
  });

  it("every editor and widget contribution has a frame document, and every frame document has a contribution", () => {
    const declared = new Set<string>();
    for (const manifest of bundledPluginManifests()) {
      for (const contribution of manifest.contributions) {
        if (contribution.kind !== "editor" && contribution.kind !== "widget") continue;
        const url = pluginBundleUrl(manifest.id, contribution.id);
        expect(url, `${manifest.id} ${contribution.id}: a frame document`).toBeDefined();
        expect(PLUGIN_BUNDLE_URLS, `${url}: fetched at boot`).toContain(url);
        expect(FRAMES, `${url}: built by build-plugin-frames.mjs`).toHaveProperty(url!.replace("/plugin-frames/", "").replace(".html", ""));
        declared.add(url!);
      }
    }
    // The reverse: a frame nothing declares is a document this build ships for no one.
    expect([...PLUGIN_BUNDLE_URLS].sort()).toEqual([...declared].sort());
    expect(Object.keys(FRAMES).map((name) => `/plugin-frames/${name}.html`).sort()).toEqual([...declared].sort());
  });

  it("every declared icon names a glyph and a tone the client draws", () => {
    for (const manifest of bundledPluginManifests()) {
      if (!manifest.icon) continue;
      expect(["canvas", "volume", "interface", "play", "companion", "theme", "sync", "help", "library"], `${manifest.id}: glyph`).toContain(manifest.icon.glyph);
      expect(["violet", "emerald", "sky", "rose", "amber", "slate"], `${manifest.id}: tone`).toContain(manifest.icon.tone);
    }
  });

  it("computes the sandbox from permissions alone", () => {
    expect(pluginFrameSandbox(["network", "storage"])).toBe("allow-scripts");
    expect(pluginFrameSandbox(["downloads"])).toBe("allow-scripts allow-downloads");
  });
});
