/**
 * The glyph a plugin section's title row draws.
 *
 * The same three-level precedence `pluginIcon.tsx` applies to a plugin, narrowed to the one name-set
 * a *section* can use. A manifest's `icon` is `{ glyph, tone }` -- two names into sets this build
 * bundles, never a URL or a path -- and glyphs are a plugin-level idea today, so a contribution's
 * `icon` reuses the same set rather than introducing a second one.
 *
 * The tone is deliberately not drawn here: a section's title row is `text-muted-foreground` on the
 * card's own surface, and a tinted glyph beside muted text reads as a status rather than as a label.
 * The tone still travels in the manifest for the Store to use.
 */

import { Puzzle } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { PluginIconMsg } from "@cadre/protocol";
import { pluginGlyph } from "../pluginIcon.js";

export function PluginSectionIcon({ icon }: { icon?: unknown }): ReactNode {
  const named = (icon as PluginIconMsg | undefined)?.glyph;
  const Glyph: LucideIcon = (named !== undefined && pluginGlyph(named)) || Puzzle;
  return <Glyph aria-hidden className="h-3 w-3 shrink-0 self-center" />;
}
