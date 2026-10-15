/**
 * A plugin's artwork, wherever a roster entry is drawn: sidebar shortcuts, installed tiles,
 * catalogue cards, the details dialog.
 *
 * # Three sources, in this order
 *
 * Ahead of all three, a built-in agent provider (`cadre.claude`, …) is drawn as that agent's own
 * logo, the art the rest of the app already uses for it (`builtinProviderVendor`).
 *
 * 1. **The manifest's `icon`** -- a `glyph` and a `tone`, two *names* into sets this build ships
 *    (`PluginIcon` in `@cadre/protocol`). Nothing is fetched: the bundled plugins name a glyph, and
 *    a glyph is drawn from art the client already has, so their artwork does not depend on a daemon
 *    being in reach at all. A manifest cannot bring its own bytes, for the same reason `entry` is
 *    never read as a URL: data must not pick which bytes the host loads.
 * 2. **The package's icon file** -- `MachinePluginState.iconFile`, which is what the *daemon* saw at
 *    the package root (`icon.svg` or `icon.png`), never what the manifest claimed. A third-party
 *    package that names no glyph this build knows still gets its own artwork this way, streamed by
 *    the machine that holds it (`readPluginAsset`, spec 2026-09-08 §3.5).
 * 3. **The contribution kind** -- a Lucide glyph for whatever the plugin's first contribution is,
 *    and `Puzzle` for a plugin that contributes nothing recognisable.
 *
 * Why an `<img>` is safe on path 2. Its `src` is a `blob:` URL minted here, from bytes the machine
 * already answered with, typed by the file name the *daemon* reported; `img-src 'self' data: blob:`
 * is the shipped policy, and nothing on this page forms a URL from manifest data -- the daemon
 * reports one of two fixed file names and refuses any other path. A URL is revoked when the entry it
 * drew unmounts or changes, and a read that resolves after that mints nothing.
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { AppWindow, Blocks, Bot, Cog, Columns3, HandHelping, Plug, LayoutPanelLeft, LibraryBig, Paintbrush, PanelsTopLeft, Puzzle, RefreshCw, createLucideIcon, type LucideIcon } from "lucide-react";
import { BUILTIN_PROVIDER_IDS, type MachinePluginStateMsg, type PluginContributionMsg, type PluginIconGlyphMsg, type PluginIconToneMsg, type PluginManifestMsg, type Vendor } from "@cadre/protocol";
import { pluginAssetRouteVersion, readPluginAsset, subscribePluginAssetRoutes } from "../workbench/pluginAssets.js";
import { cn } from "../lib/utils.js";
import { ProviderIcon } from "./ProviderIcon.js";

/**
 * The glyph set a manifest's `icon.glyph` names. One 24px grid, rounded strokes and generous negative
 * space across all bundled plugins. Keyed by name, not by plugin: the manifest says which glyph is
 * its own, and a manifest cannot bring its own artwork through this path.
 */
const glyphs: Readonly<Record<PluginIconGlyphMsg, LucideIcon>> = {
  library: LibraryBig,
  sync: RefreshCw,
  help: HandHelping,
  canvas: createLucideIcon("StudioCanvas", [
    ["rect", { x: "4", y: "3", width: "15", height: "15", rx: "2", key: "canvas" }],
    ["path", { d: "M2 8v12a2 2 0 0 0 2 2h12M7 14l3-4 3 3 2-2 4 5", key: "layers" }],
    ["circle", { cx: "14.5", cy: "7.5", r: "1", fill: "currentColor", stroke: "none", key: "sun" }],
  ]),
  volume: createLucideIcon("StudioVolume", [
    ["path", { d: "m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z", key: "volume" }],
    ["path", { d: "m4 7.5 8 4.5 8-4.5M12 12v9M8 5.25l8 4.5v4.5", key: "edges" }],
  ]),
  interface: createLucideIcon("StudioInterface", [
    ["rect", { x: "3", y: "4", width: "18", height: "16", rx: "2", key: "window" }],
    ["path", { d: "M3 9h18M9 9v11M13 13h4M13 16h2", key: "layout" }],
    ["path", { d: "M6 6.5h.01M9 6.5h.01", key: "controls" }],
  ]),
  play: createLucideIcon("StudioPlay", [
    ["path", { d: "M8 6h8a4 4 0 0 1 3.9 3.1l1.5 7a2.5 2.5 0 0 1-4.2 2.3L14.5 16h-5l-2.7 2.4a2.5 2.5 0 0 1-4.2-2.3l1.5-7A4 4 0 0 1 8 6Z", key: "controller" }],
    ["path", { d: "M8 9v4M6 11h4m5-2 3 2-3 2V9Z", key: "play" }],
  ]),
  companion: createLucideIcon("StudioCompanion", [
    ["path", { d: "M5 9 4 3l6 3a13 13 0 0 1 4 0l6-3-1 6a7 7 0 0 1-7 12 7 7 0 0 1-7-12Z", key: "cat" }],
    ["path", { d: "M8 12h.01M16 12h.01m-5 3 1 1 1-1", key: "face" }],
  ]),
  theme: createLucideIcon("StudioTheme", [
    ["circle", { cx: "12", cy: "12", r: "7", key: "dial" }],
    ["path", { d: "M12 5a7 7 0 0 1 0 14Z", fill: "currentColor", stroke: "none", key: "ink" }],
    ["path", { d: "M12 1v1M12 22v1M1 12h1M22 12h1", key: "rays" }],
  ]),
};

/**
 * The glyph a manifest's `icon.glyph` names, or `undefined` for a name this build does not bundle.
 *
 * Exported so a *contribution* can draw one without a second name-set: a section's title row is the
 * first consumer, and the alternative was a table of its own that could disagree with this one.
 */
export function pluginGlyph(name: string | undefined): LucideIcon | undefined {
  return name !== undefined && name in glyphs ? glyphs[name as PluginIconGlyphMsg] : undefined;
}
/**
 * A glyph for what a plugin contributes, when the manifest names none. Typed as a `Record` over
 * every `kind` rather than an inferred object literal: the literal left `kinds[kind]` implicitly
 * `any` for a kind it did not have, so a new arm drew the generic `Puzzle` in silence instead of
 * failing the build. A new contribution kind now has to say what its fallback glyph is.
 */
const kinds: Readonly<Record<PluginContributionMsg["kind"], LucideIcon>> = {
  editor: LayoutPanelLeft,
  widget: AppWindow,
  theme: Paintbrush,
  service: Cog,
  panelSection: PanelsTopLeft,
  panelView: Columns3,
  extensionPoint: Blocks,
  extension: Plug,
  agentProvider: Bot,
};

/** The manifest's own glyph, else a glyph for what the plugin contributes, else the generic piece. */
export function pluginIcon(plugin: Pick<MachinePluginStateMsg, "manifest">): LucideIcon {
  const named = plugin.manifest.icon?.glyph;
  if (named && named in glyphs) return glyphs[named];
  const kind = plugin.manifest.contributions[0]?.kind;
  return kind ? kinds[kind] : Puzzle;
}

const tones: Readonly<Record<PluginIconToneMsg, string>> = {
  violet: "from-violet-500 to-indigo-600",
  emerald: "from-emerald-500 to-teal-700",
  sky: "from-sky-500 to-blue-700",
  rose: "from-rose-400 to-rose-600",
  amber: "from-amber-400 to-orange-600",
  slate: "from-slate-500 to-slate-700",
};

/** The gradient a manifest's `icon.tone` names, else slate. */
export function pluginTone(manifest: PluginManifestMsg): string {
  const named = manifest.icon?.tone;
  return named && named in tones ? tones[named] : tones.slate;
}

/**
 * Which of the three sources this entry draws from.
 *
 * A manifest that names a glyph this build knows never reaches the machine at all -- the artwork is
 * already here, and a package's icon file cannot override art the manifest chose. `"file"` needs a
 * machine to read from, so a roster entry with no `machineId` in hand falls back to the kind.
 */
function iconSource(
  plugin: Pick<MachinePluginStateMsg, "manifest" | "iconFile">,
  machineId: string | undefined,
  src: string | undefined,
): "glyph" | "file" | "url" | "kind" {
  const named = plugin.manifest.icon?.glyph;
  if (named && named in glyphs) return "glyph";
  if (src !== undefined) return "url";
  return plugin.iconFile !== undefined && machineId !== undefined ? "file" : "kind";
}

/**
 * A `blob:` URL for the package's icon file, and whether the read has finished either way.
 *
 * `url` is `undefined` while the bytes are in flight, when this entry does not draw from a file, and
 * when the read failed -- the caller draws a glyph in every one of those. `settled` is what tells
 * those apart: a glyph is drawn for a pending read *and* for a failed one, so without it the two are
 * indistinguishable from outside, and anything waiting for artwork to stop changing (a screenshot
 * capture) would wait out its deadline on a package whose icon will never arrive.
 *
 * `iconFile` is `undefined` unless {@link iconSource} said `"file"`, so a manifest with its own glyph
 * asks the machine for nothing.
 */
function usePluginIconUrl(machineId: string | undefined, plugin: Pick<MachinePluginStateMsg, "manifest">, iconFile: string | undefined): { url: string | undefined; settled: boolean } {
  const { id, version } = plugin.manifest;
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  // A new route for this machine is a new connection to it (#1007): a read that failed over the old
  // one -- the workspace's engine, which may not reach this computer -- is asked again over the new.
  const route = useSyncExternalStore(subscribePluginAssetRoutes, () => pluginAssetRouteVersion(machineId));
  useEffect(() => {
    if (iconFile === undefined || machineId === undefined) return;
    let live = true;
    let minted: string | undefined;
    readPluginAsset(machineId, id, version, iconFile).then((bytes) => {
      if (!live) return;
      minted = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: iconFile.endsWith(".svg") ? "image/svg+xml" : "image/png" }));
      setUrl(minted);
    }, () => {
      // The glyph stays; the cache has evicted the failure, so the next mount retries.
      if (live) setFailed(true);
    });
    return () => {
      live = false;
      if (minted !== undefined) URL.revokeObjectURL(minted);
      setUrl(undefined);
      setFailed(false);
    };
  }, [machineId, id, version, iconFile, route]);
  return { url, settled: url !== undefined || failed };
}

/**
 * Shared artwork for sidebar shortcuts, installed tiles, catalogue cards and details.
 *
 * `src` is the fourth caller: a **catalog row**, whose plugin is on no machine yet, so there is no
 * `iconFile` to read and no manifest glyph to know about. It is a `blob:` URL its caller minted from
 * bytes it fetched and typed (`registryClient.readCatalogIcon`) -- never a registry URL handed
 * straight to an `<img>`, which the shipped `img-src 'self' data: blob:` would block anyway. It sits
 * where the package's icon file sits in the order, and behind the manifest's own glyph for that
 * source's reason: art this build already has is never fetched.
 */
export function PluginIcon({ machineId, plugin, className, src }: { machineId?: string; plugin: Pick<MachinePluginStateMsg, "manifest" | "iconFile">; className?: string; src?: string }) {
  // A built-in agent provider is drawn as that agent, on a plain tile: its logo is art this build
  // ships for the rest of the app, and a gradient glyph would make Claude look like any other plugin.
  const vendor = builtinProviderVendor(plugin.manifest);
  if (vendor !== undefined) {
    return <span aria-hidden data-cadre-icon="provider" className={cn(
      "flex shrink-0 items-center justify-center overflow-hidden rounded-xl bg-background shadow-sm ring-1 ring-inset ring-border",
      className,
    )}>
      <ProviderIcon vendor={vendor} className="h-[55%] w-[55%]" />
    </span>;
  }
  return <ContributedPluginIcon machineId={machineId} plugin={plugin} className={className} src={src} />;
}

/** The built-in vendor a package provides, when it is one of the built-in provider plugins. */
export function builtinProviderVendor(manifest: PluginManifestMsg): Vendor | undefined {
  for (const contribution of manifest.contributions) {
    if (contribution.kind !== "agentProvider") continue;
    const id = contribution.provider.providerId;
    if ((BUILTIN_PROVIDER_IDS as readonly string[]).includes(id) && manifest.id === `cadre.${id}`) return id as Vendor;
  }
  return undefined;
}

function ContributedPluginIcon({ machineId, plugin, className, src }: { machineId?: string; plugin: Pick<MachinePluginStateMsg, "manifest" | "iconFile">; className?: string; src?: string }) {
  const source = iconSource(plugin, machineId, src);
  const fromFile = usePluginIconUrl(machineId, plugin, source === "file" ? plugin.iconFile : undefined);
  // A supplied URL is already in hand, so it is settled the moment it exists; the file path is the
  // only one with a read to wait for.
  const { url, settled } = source === "url" ? { url: src, settled: true } : fromFile;
  const [broken, setBroken] = useState<string>();
  const Icon = pluginIcon(plugin);
  // Which source actually drew, once it is known. Only `"pending"` ever changes on its own, so a
  // capture that waits for no `"pending"` to remain waits for exactly as long as it must -- rather
  // than for a `blob:` image that a glyph-drawn roster is never going to mint.
  const drawn = source === "glyph" || source === "kind"
    ? source
    : !settled ? "pending" : url !== undefined && broken !== url ? source : "failed";
  return <span aria-hidden data-cadre-icon={drawn} className={cn(
    "flex shrink-0 items-center justify-center overflow-hidden rounded-xl bg-gradient-to-br text-white shadow-sm ring-1 ring-inset ring-black/10 dark:ring-white/20",
    pluginTone(plugin.manifest), className,
  )}>
    {url !== undefined && broken !== url
      // Bytes that were not an image after all fall back to the glyph rather than a broken-image mark.
      ? <img src={url} alt="" draggable={false} data-testid="plugin-icon-image" className="h-[60%] w-[60%] object-contain" onError={() => setBroken(url)} />
      : <Icon className="h-[60%] w-[60%]" strokeWidth={1.65} data-testid="plugin-icon-fallback" />}
  </span>;
}
