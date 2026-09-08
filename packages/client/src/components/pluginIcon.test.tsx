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
/**
 * One roster entry. `iconFile` is the *daemon's* report of what it found at the package root, so it
 * sits beside the manifest rather than inside it; `extra` lays over the manifest.
 */
function entry(extra: Partial<PluginManifestMsg> = {}, iconFile?: "icon.svg" | "icon.png"): MachinePluginStateMsg {
  return { manifest: manifestWith(extra), enabled: true, installed: bundled("1.0.0"), iconFile };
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

  /*
    The three sources, in precedence order. A manifest glyph is art this build already has, so it
    wins and reaches no machine at all; the package's icon file is next, for a stranger's package
    this build ships no glyph for; the contribution kind is last.
  */
  it("draws the manifest's own glyph and tone without asking the machine for anything", () => {
    const read = vi.fn(async () => new TextEncoder().encode(SVG));
    setPluginAssetSource({ read });
    const plugin = entry({ icon: { glyph: "canvas", tone: "violet" } }, "icon.svg");
    const { container } = render(<PluginIcon machineId="m" plugin={plugin} />);
    expect(screen.getByTestId("plugin-icon-fallback").classList.contains("lucide-studio-canvas")).toBe(true);
    expect(container.querySelector(".from-violet-500")).toBeTruthy();
    // The declared glyph is the whole answer: the package's own icon file is never read.
    expect(read).not.toHaveBeenCalled();
    expect(screen.queryByTestId("plugin-icon-image")).toBeNull();
  });

  it("renders the package's icon.svg from the asset source when the manifest declares no glyph", async () => {
    const read = vi.fn(async () => new TextEncoder().encode(SVG));
    setPluginAssetSource({ read });
    render(<PluginIcon machineId="m" plugin={entry({}, "icon.svg")} />);
    await waitFor(() => expect(screen.getByTestId("plugin-icon-image").getAttribute("src")).toMatch(/^blob:/));
    expect(read).toHaveBeenCalledWith("m", "some-plugin", "icon.svg");
    // The bytes the machine streamed became the blob, typed for the file the daemon reported.
    const blob = created.mock.calls[0]![0] as Blob;
    expect(blob.type).toBe("image/svg+xml");
    expect(new TextDecoder().decode(new Uint8Array(await blob.arrayBuffer()))).toBe(SVG);
    expect(screen.queryByTestId("plugin-icon-fallback")).toBeNull();

    // No glyph and no file on the roster: the kind, and still nothing read.
    render(<PluginIcon machineId="m" plugin={entry({})} />);
    expect(screen.getAllByTestId("plugin-icon-fallback").length).toBe(1);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("reads no icon file when there is no machine to read it from", () => {
    const read = vi.fn(async () => new TextEncoder().encode(SVG));
    setPluginAssetSource({ read });
    render(<PluginIcon plugin={entry({}, "icon.svg")} />);
    expect(read).not.toHaveBeenCalled();
    expect(screen.getByTestId("plugin-icon-fallback")).toBeTruthy();
  });

  it("types a png icon as image/png", async () => {
    setPluginAssetSource({ read: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]) });
    render(<PluginIcon machineId="m" plugin={entry({}, "icon.png")} />);
    await waitFor(() => expect(screen.getByTestId("plugin-icon-image")).toBeTruthy());
    expect((created.mock.calls[0]![0] as Blob).type).toBe("image/png");
  });

  it("shows the glyph while the read is pending and keeps it when the read fails", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    let fail!: (error: Error) => void;
    setPluginAssetSource({ read: () => new Promise<Uint8Array>((_, reject) => { fail = reject; }) });
    const { container } = render(<PluginIcon machineId="m" plugin={entry({}, "icon.svg")} />);
    expect(screen.getByTestId("plugin-icon-fallback")).toBeTruthy();
    expect(container.querySelector("[data-cadre-icon]")?.getAttribute("data-cadre-icon")).toBe("pending");
    fail(new Error("asset.read refused"));
    // Awaited on the settled state rather than a bare timeout: a failed read has to become
    // observably finished, or a capture waiting for artwork to stop changing waits for ever.
    await waitFor(() => expect(container.querySelector("[data-cadre-icon]")?.getAttribute("data-cadre-icon")).toBe("failed"));
    expect(screen.getByTestId("plugin-icon-fallback")).toBeTruthy();
    expect(screen.queryByTestId("plugin-icon-image")).toBeNull();
    expect(created).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    expect(warnings).not.toHaveBeenCalled();
  });

  it("falls back to the glyph when the bytes the machine sent do not decode as an image", async () => {
    setPluginAssetSource({ read: async () => new TextEncoder().encode("not an image") });
    render(<PluginIcon machineId="m" plugin={entry({}, "icon.png")} />);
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
    const { unmount } = render(<PluginIcon machineId="m" plugin={entry({}, "icon.svg")} />);
    await waitFor(() => expect(screen.getByTestId("plugin-icon-image")).toBeTruthy());
    expect(revoked).not.toHaveBeenCalled();
    unmount();
    expect(revoked).toHaveBeenCalledWith("blob:1");

    let release!: (bytes: Uint8Array) => void;
    setPluginAssetSource({ read: () => new Promise<Uint8Array>((resolve) => { release = resolve; }) });
    const late = render(<PluginIcon machineId="m" plugin={entry({ id: "late" }, "icon.svg")} />);
    late.unmount();
    release(new TextEncoder().encode(SVG));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Nothing was minted for a component that had already gone, so nothing leaks.
    expect(created).toHaveBeenCalledTimes(1);
  });

  it("reads once for two renders of the same machine, plugin and version", async () => {
    const read = vi.fn(async () => new TextEncoder().encode(SVG));
    setPluginAssetSource({ read });
    render(<><PluginIcon machineId="m" plugin={entry({}, "icon.svg")} /><PluginIcon machineId="m" plugin={entry({}, "icon.svg")} /></>);
    await waitFor(() => expect(screen.getAllByTestId("plugin-icon-image").length).toBe(2));
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("takes its gradient from the manifest's tone, and slate for a manifest with none", () => {
    expect(pluginTone(manifestWith({ icon: { glyph: "theme", tone: "emerald" } }))).toBe("from-emerald-500 to-teal-700");
    expect(pluginTone(manifestWith({}))).toBe("from-slate-500 to-slate-700");
    // Every tone a manifest may name draws a distinct gradient.
    const named = (["violet", "emerald", "sky", "rose", "amber", "slate"] as const)
      .map((tone) => pluginTone(manifestWith({ icon: { glyph: "canvas", tone } })));
    expect(new Set(named).size).toBe(6);
  });
});
