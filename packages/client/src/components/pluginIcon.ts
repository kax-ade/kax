import { AppWindow, Box, Cat, Cog, Grid2X2, LayoutPanelLeft, Paintbrush, Palette, Puzzle, Sparkles, type LucideIcon } from "lucide-react";
import type { MachinePluginStateMsg } from "@cadre/protocol";
const icons: Readonly<Record<string, LucideIcon>> = {
  "asset-studio": Palette, "ui-studio": LayoutPanelLeft, aseprite: Grid2X2,
  "desktop-pet": Cat, "zero-theme": Sparkles, "3d-previewer": Box,
};
const kinds = { editor: LayoutPanelLeft, widget: AppWindow, theme: Paintbrush, service: Cog };
export function pluginIcon(plugin: MachinePluginStateMsg): LucideIcon {
  const kind = plugin.manifest.contributions[0]?.kind;
  return icons[plugin.manifest.id] ?? (kind ? kinds[kind] : Puzzle);
}
