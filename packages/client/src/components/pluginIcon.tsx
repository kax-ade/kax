/**
 * A plugin's artwork, wherever a roster entry is drawn: sidebar shortcuts, installed tiles,
 * catalogue cards, the details dialog.
 *
 * The picture comes from the package. A manifest may name `icon.svg` or `icon.png` at its root
 * (`PluginIcon` in `@cadre/protocol` -- two names, nothing else), and the daemon that holds the
 * package streams those bytes on request (`readPluginAsset`, spec 2026-09-08 §3.5). So there is no
 * per-id glyph table here any more: a built-in ships its glyph as `icon.svg` beside its manifest,
 * exactly as a package from the registry does, and a package that names no icon -- gear-zero-sync,
 * a stranger's service -- gets a Lucide glyph for its first contribution's kind.
 *
 * Why an `<img>` is safe. Its `src` is a `blob:` URL minted here, from bytes the machine already
 * answered with, typed by the extension the manifest named; `img-src 'self' data: blob:` is the
 * shipped policy, and nothing on this page forms a URL from manifest data -- the manifest chooses
 * between two fixed file names and the daemon refuses any other path. A URL is revoked when the
 * entry it drew unmounts or changes, and a read that resolves after that mints nothing.
 */
import { useEffect, useState } from "react";
import { AppWindow, Cog, LayoutPanelLeft, Paintbrush, Puzzle, type LucideIcon } from "lucide-react";
import type { MachinePluginStateMsg } from "@cadre/protocol";
import { readPluginAsset } from "../workbench/pluginAssets.js";
import { cn } from "../lib/utils.js";

const kinds: Readonly<Record<string, LucideIcon>> = { editor: LayoutPanelLeft, widget: AppWindow, theme: Paintbrush, service: Cog };

/** The glyph for a package with no icon: its first contribution's kind, `Puzzle` for none. */
export function pluginIcon(plugin: MachinePluginStateMsg): LucideIcon {
  const kind = plugin.manifest.contributions[0]?.kind;
  return (kind && kinds[kind]) || Puzzle;
}

const TONES: readonly string[] = [
  "from-violet-500 to-indigo-600",
  "from-emerald-500 to-teal-700",
  "from-sky-500 to-blue-700",
  "from-rose-400 to-rose-600",
  "from-amber-400 to-orange-600",
  "from-slate-500 to-slate-700",
];

/** The gradient behind a plugin's artwork: a stable hash of its id, so any two packages are told apart. */
export function pluginTone(pluginId: string): string {
  let hash = 0;
  for (const char of pluginId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return TONES[hash % TONES.length]!;
}

/**
 * A `blob:` URL for the package's icon, or `undefined` while it is being read, when the manifest
 * names none, or when the read failed -- the caller draws the glyph in every one of those.
 */
function usePluginIconUrl(machineId: string, plugin: MachinePluginStateMsg): string | undefined {
  const { id, version, icon } = plugin.manifest;
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (icon === undefined) return;
    let live = true;
    let minted: string | undefined;
    readPluginAsset(machineId, id, version, icon).then((bytes) => {
      if (!live) return;
      minted = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: icon.endsWith(".svg") ? "image/svg+xml" : "image/png" }));
      setUrl(minted);
    }, () => { /* the glyph stays; the cache has evicted the failure, so the next mount retries */ });
    return () => {
      live = false;
      if (minted !== undefined) URL.revokeObjectURL(minted);
      setUrl(undefined);
    };
  }, [machineId, id, version, icon]);
  return url;
}

/** Shared artwork for sidebar shortcuts, installed tiles, catalogue cards and details. */
export function PluginIcon({ machineId, plugin, className }: { machineId: string; plugin: MachinePluginStateMsg; className?: string }) {
  const url = usePluginIconUrl(machineId, plugin);
  const [broken, setBroken] = useState<string>();
  const Icon = pluginIcon(plugin);
  return <span aria-hidden className={cn(
    "flex shrink-0 items-center justify-center overflow-hidden rounded-xl bg-gradient-to-br text-white shadow-sm ring-1 ring-inset ring-black/10 dark:ring-white/20",
    pluginTone(plugin.manifest.id), className,
  )}>
    {url !== undefined && broken !== url
      // Bytes that were not an image after all fall back to the glyph rather than a broken-image mark.
      ? <img src={url} alt="" draggable={false} data-testid="plugin-icon-image" className="h-[60%] w-[60%] object-contain" onError={() => setBroken(url)} />
      : <Icon className="h-[60%] w-[60%]" strokeWidth={1.65} data-testid="plugin-icon-fallback" />}
  </span>;
}
