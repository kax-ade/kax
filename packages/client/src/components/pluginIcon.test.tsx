import type { MachinePluginStateMsg, PluginContributionMsg, PluginInstalledMsg, PluginManifestMsg } from "@cadre/protocol";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { resetPluginAssetsForTest, setPluginAssetSource } from "../workbench/pluginAssets.js";
import { PluginIcon, pluginTone } from "./pluginIcon.js";

/*
  jsdom implements neither half of the object-URL API, and both are load-bearing here: a read that
  succeeds ends in `createObjectURL`, and unmounting ends in `revokeObjectURL`. Defined as
  configurable own properties rather than with `??=` so the spies below stand on a plain function in
  every Node version (see `Avatar.test.tsx` for the CI failure that taught this).
*/
Object.defineProperty(URL, "createObjectURL", { value: () => "blob:stub", writable: true, configurable: true });
Object.defineProperty(URL, "revokeObjectURL", { value: () => {}, writable: true, configurable: true });

const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><circle/></svg>';
const EDITOR: PluginContributionMsg = {
  kind: "editor", id: "p.editor", title: "P", entry: "frame/p.editor.html", scope: { min: "project", max: "session" },
};

/** A valid manifest for one package, with `extra` laid over it (`icon`, `contributions`, `id`). */
function manifestWith(extra: Partial<PluginManifestMsg>): PluginManifestMsg {
  return {
    id: "some-plugin", name: "Some Plugin", version: "1.0.0", engines: { cadre: "*" },
    permissions: [], contributions: [EDITOR], ...extra,
  };
}
function bundled(version: string): PluginInstalledMsg {
  return { version, source: "bundled", installedAt: "2026-09-08T00:00:00Z", platform: "any" };
}
function entry(extra: Partial<PluginManifestMsg> = {}): MachinePluginStateMsg {
  return { manifest: manifestWith(extra), enabled: true, installed: bundled("1.0.0") };
}

describe("PluginIcon", () => {
  let created: MockInstance<[obj: Blob | MediaSource], string>;
  let revoked: MockInstance<[url: string], void>;
  let minted = 0;
  beforeEach(() => {
    resetPluginAssetsForTest();
    minted = 0;
    created = vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:${++minted}`);
    revoked = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    resetPluginAssetsForTest();
  });

  it("renders the package's icon.svg from the asset source and falls back to the kind glyph", async () => {
    const read = vi.fn(async () => new TextEncoder().encode(SVG));
    setPluginAssetSource({ read });
    render(<PluginIcon machineId="m" plugin={entry({ icon: "icon.svg" })} />);
    await waitFor(() => expect(screen.getByTestId("plugin-icon-image").getAttribute("src")).toMatch(/^blob:/));
    expect(read).toHaveBeenCalledWith("m", "some-plugin", "icon.svg");
    // The bytes the machine streamed became the blob, typed for what the manifest named.
    const blob = created.mock.calls[0]![0] as Blob;
    expect(blob.type).toBe("image/svg+xml");
    expect(new TextDecoder().decode(new Uint8Array(await blob.arrayBuffer()))).toBe(SVG);
    expect(screen.queryByTestId("plugin-icon-fallback")).toBeNull();

    render(<PluginIcon machineId="m" plugin={entry({})} />);
    expect(screen.getAllByTestId("plugin-icon-fallback").length).toBe(1);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("types a png icon as image/png", async () => {
    setPluginAssetSource({ read: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]) });
    render(<PluginIcon machineId="m" plugin={entry({ icon: "icon.png" })} />);
    await waitFor(() => expect(screen.getByTestId("plugin-icon-image")).toBeTruthy());
    expect((created.mock.calls[0]![0] as Blob).type).toBe("image/png");
  });

  it("shows the glyph while the read is pending and keeps it when the read fails", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    let fail!: (error: Error) => void;
    setPluginAssetSource({ read: () => new Promise<Uint8Array>((_, reject) => { fail = reject; }) });
    render(<PluginIcon machineId="m" plugin={entry({ icon: "icon.svg" })} />);
    expect(screen.getByTestId("plugin-icon-fallback")).toBeTruthy();
    fail(new Error("asset.read refused"));
    // Let the rejection settle; the fallback must still be the whole rendering.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByTestId("plugin-icon-fallback")).toBeTruthy();
    expect(screen.queryByTestId("plugin-icon-image")).toBeNull();
    expect(created).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    expect(warnings).not.toHaveBeenCalled();
  });

  it("falls back to the glyph when the bytes the machine sent do not decode as an image", async () => {
    setPluginAssetSource({ read: async () => new TextEncoder().encode("not an image") });
    render(<PluginIcon machineId="m" plugin={entry({ icon: "icon.png" })} />);
    const image = await screen.findByTestId("plugin-icon-image");
    fireEvent.error(image);
    expect(screen.queryByTestId("plugin-icon-image")).toBeNull();
    expect(screen.getByTestId("plugin-icon-fallback")).toBeTruthy();
  });

  it("picks the glyph by the first contribution's kind, Puzzle for none", () => {
    const kinds: Array<[PluginContributionMsg["kind"], string]> = [
      ["editor", "lucide-layout-panel-left"], ["widget", "lucide-app-window"], ["theme", "lucide-paintbrush"], ["service", "lucide-cog"],
    ];
    for (const [kind, className] of kinds) {
      const contribution = { ...EDITOR, kind } as PluginContributionMsg;
      const { unmount } = render(<PluginIcon machineId="m" plugin={entry({ contributions: [contribution] })} />);
      expect(screen.getByTestId("plugin-icon-fallback").classList.contains(className), kind).toBe(true);
      unmount();
    }
    render(<PluginIcon machineId="m" plugin={entry({ contributions: [] })} />);
    expect(screen.getByTestId("plugin-icon-fallback").classList.contains("lucide-puzzle")).toBe(true);
  });

  it("revokes the blob URL on unmount and ignores a read that lands after it", async () => {
    setPluginAssetSource({ read: async () => new TextEncoder().encode(SVG) });
    const { unmount } = render(<PluginIcon machineId="m" plugin={entry({ icon: "icon.svg" })} />);
    await waitFor(() => expect(screen.getByTestId("plugin-icon-image")).toBeTruthy());
    expect(revoked).not.toHaveBeenCalled();
    unmount();
    expect(revoked).toHaveBeenCalledWith("blob:1");

    let release!: (bytes: Uint8Array) => void;
    setPluginAssetSource({ read: () => new Promise<Uint8Array>((resolve) => { release = resolve; }) });
    const late = render(<PluginIcon machineId="m" plugin={entry({ icon: "icon.svg", id: "late" })} />);
    late.unmount();
    release(new TextEncoder().encode(SVG));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Nothing was minted for a component that had already gone, so nothing leaks.
    expect(created).toHaveBeenCalledTimes(1);
  });

  it("reads once for two renders of the same machine, plugin and version", async () => {
    const read = vi.fn(async () => new TextEncoder().encode(SVG));
    setPluginAssetSource({ read });
    render(<><PluginIcon machineId="m" plugin={entry({ icon: "icon.svg" })} /><PluginIcon machineId="m" plugin={entry({ icon: "icon.svg" })} /></>);
    await waitFor(() => expect(screen.getAllByTestId("plugin-icon-image").length).toBe(2));
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("colours a stranger's package by a stable hash of its id", () => {
    expect(pluginTone("some-plugin")).toBe(pluginTone("some-plugin"));
    expect(pluginTone("some-plugin")).toMatch(/^from-\S+ to-\S+$/);
    const tones = new Set(["asset-studio", "3d-previewer", "ui-studio", "godot-play", "desktop-pet", "zero-theme", "gear-zero-sync"].map(pluginTone));
    expect(tones.size).toBeGreaterThan(1);
  });
});
