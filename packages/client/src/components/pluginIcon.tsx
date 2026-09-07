import { AppWindow, Cog, Grid2X2, LayoutPanelLeft, Paintbrush, Puzzle, createLucideIcon, type LucideIcon } from "lucide-react";
import type { MachinePluginStateMsg } from "@cadre/protocol";
import { cn } from "../lib/utils.js";

// One 24px grid, rounded strokes and generous negative space across all bundled plugins.
const icons: Readonly<Record<string, LucideIcon>> = {
  "asset-studio": createLucideIcon("StudioCanvas", [
    ["rect", { x: "4", y: "3", width: "15", height: "15", rx: "2", key: "canvas" }],
    ["path", { d: "M2 8v12a2 2 0 0 0 2 2h12M7 14l3-4 3 3 2-2 4 5", key: "layers" }],
    ["circle", { cx: "14.5", cy: "7.5", r: "1", fill: "currentColor", stroke: "none", key: "sun" }],
  ]),
  "3d-previewer": createLucideIcon("StudioVolume", [
    ["path", { d: "m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z", key: "volume" }],
    ["path", { d: "m4 7.5 8 4.5 8-4.5M12 12v9M8 5.25l8 4.5v4.5", key: "edges" }],
  ]),
  "ui-studio": createLucideIcon("StudioInterface", [
    ["rect", { x: "3", y: "4", width: "18", height: "16", rx: "2", key: "window" }],
    ["path", { d: "M3 9h18M9 9v11M13 13h4M13 16h2", key: "layout" }],
    ["path", { d: "M6 6.5h.01M9 6.5h.01", key: "controls" }],
  ]),
  "godot-play": createLucideIcon("StudioPlay", [
    ["path", { d: "M8 6h8a4 4 0 0 1 3.9 3.1l1.5 7a2.5 2.5 0 0 1-4.2 2.3L14.5 16h-5l-2.7 2.4a2.5 2.5 0 0 1-4.2-2.3l1.5-7A4 4 0 0 1 8 6Z", key: "controller" }],
    ["path", { d: "M8 9v4M6 11h4m5-2 3 2-3 2V9Z", key: "play" }],
  ]),
  "desktop-pet": createLucideIcon("StudioCompanion", [
    ["path", { d: "M5 9 4 3l6 3a13 13 0 0 1 4 0l6-3-1 6a7 7 0 0 1-7 12 7 7 0 0 1-7-12Z", key: "cat" }],
    ["path", { d: "M8 12h.01M16 12h.01m-5 3 1 1 1-1", key: "face" }],
  ]),
  "zero-theme": createLucideIcon("StudioTheme", [
    ["circle", { cx: "12", cy: "12", r: "7", key: "dial" }],
    ["path", { d: "M12 5a7 7 0 0 1 0 14Z", fill: "currentColor", stroke: "none", key: "ink" }],
    ["path", { d: "M12 1v1M12 22v1M1 12h1M22 12h1", key: "rays" }],
  ]),
  aseprite: Grid2X2,
};
const kinds = { editor: LayoutPanelLeft, widget: AppWindow, theme: Paintbrush, service: Cog };
export function pluginIcon(plugin: MachinePluginStateMsg): LucideIcon {
  const kind = plugin.manifest.contributions[0]?.kind;
  return icons[plugin.manifest.id] ?? (kind ? kinds[kind] : Puzzle);
}

const tones: Readonly<Record<string, string>> = {
  "asset-studio": "from-violet-500 to-indigo-600",
  "3d-previewer": "from-emerald-500 to-teal-700",
  "ui-studio": "from-sky-500 to-blue-700",
  "godot-play": "from-rose-400 to-rose-600",
  "desktop-pet": "from-amber-400 to-orange-600",
  "zero-theme": "from-slate-500 to-slate-700",
};

/** Shared artwork for sidebar shortcuts, installed tiles, catalogue cards and details. */
export function PluginIcon({ plugin, className }: { plugin: MachinePluginStateMsg; className?: string }) {
  const Icon = pluginIcon(plugin);
  return <span aria-hidden className={cn(
    "flex shrink-0 items-center justify-center rounded-xl bg-gradient-to-br text-white shadow-sm ring-1 ring-inset ring-black/10 dark:ring-white/20",
    tones[plugin.manifest.id] ?? "from-slate-500 to-slate-700", className,
  )}>
    <Icon className="h-[60%] w-[60%]" strokeWidth={1.65} />
  </span>;
}
