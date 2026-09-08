import { describe, expect, it } from "vitest";
import type { MachinePluginStateMsg } from "@cadre/protocol";
import { bundledPluginManifest, pluginFrameEntry, pluginFrameSandbox } from "./pluginFrames.js";

const PALETTE = { bg: "#000000", surface: "#000000", fg: "#ffffff", muted: "#888888", border: "#444444", accent: "#00ff00", accentFg: "#000000", ok: "#00ff00", warn: "#ffff00", err: "#ff0000" };

const plugin: MachinePluginStateMsg = {
  enabled: true,
  manifest: {
    id: "studio",
    name: "Studio",
    version: "1.2.3",
    engines: { cadre: "*" },
    permissions: ["network"],
    contributions: [
      { kind: "editor", id: "studio.editor", title: "Studio", entry: "frame/studio.editor.html", scope: { min: "project", max: "session" } },
      { kind: "widget", id: "studio.widget", title: "Pet", entry: "frame/studio.widget.html", scope: { min: "app", max: "app" } },
      { kind: "service", id: "studio.service", name: "Studio service", runtime: "daemon", scope: { min: "project", max: "session" } },
      { kind: "theme", id: "studio.theme", name: "Dark", radius: "4px", density: "compact", light: PALETTE, dark: PALETTE },
    ],
  },
};

describe("pluginFrameSandbox", () => {
  it("is allow-scripts alone unless the manifest declares downloads, and never allow-same-origin", () => {
    expect(pluginFrameSandbox([])).toBe("allow-scripts");
    expect(pluginFrameSandbox(["network", "storage"])).toBe("allow-scripts");
    expect(pluginFrameSandbox(["network", "storage", "downloads"])).toBe("allow-scripts allow-downloads");
    expect(pluginFrameSandbox(["downloads"])).not.toContain("allow-same-origin");
  });
});

describe("pluginFrameEntry", () => {
  it("finds an editor's document and carries the plugin's permissions beside it", () => {
    expect(pluginFrameEntry(plugin, "studio.editor")).toEqual({ kind: "editor", entry: "frame/studio.editor.html", permissions: ["network"] });
  });

  it("finds a widget's document", () => {
    expect(pluginFrameEntry(plugin, "studio.widget")).toEqual({ kind: "widget", entry: "frame/studio.widget.html", permissions: ["network"] });
  });

  it("has no document for a service or a theme, nor for a contribution the manifest does not declare", () => {
    expect(pluginFrameEntry(plugin, "studio.service")).toBeUndefined();
    expect(pluginFrameEntry(plugin, "studio.theme")).toBeUndefined();
    expect(pluginFrameEntry(plugin, "studio.other")).toBeUndefined();
  });

  it("is undefined for a roster that has not been read", () => {
    expect(pluginFrameEntry(undefined, "studio.editor")).toBeUndefined();
  });
});

describe("bundledPluginManifest", () => {
  it("answers for the seven packages this build ships and nothing else", () => {
    for (const id of ["asset-studio", "desktop-pet", "ui-studio", "3d-previewer", "godot-play", "zero-theme", "gear-zero-sync"]) {
      expect(bundledPluginManifest(id)?.id, id).toBe(id);
    }
    expect(bundledPluginManifest("aseprite")).toBeUndefined();
    expect(bundledPluginManifest("")).toBeUndefined();
  });

  it("names a frame/ document for every editor and widget it ships", () => {
    for (const id of ["asset-studio", "desktop-pet", "ui-studio", "3d-previewer", "godot-play", "gear-zero-sync"]) {
      const manifest = bundledPluginManifest(id)!;
      const frames = manifest.contributions.filter((c) => c.kind === "editor" || c.kind === "widget");
      expect(frames.length, id).toBeGreaterThan(0);
      for (const frame of frames) {
        expect(pluginFrameEntry({ manifest, enabled: true }, frame.id)?.entry, `${id} ${frame.id}`).toMatch(/^frame\/[A-Za-z0-9._-]+\.html$/);
      }
    }
  });
});
