import { z } from "./zod.js";

export const PLUGIN_PANEL_RENDER = "cadre-plugin-bridge.panel.render";
export const PLUGIN_PANEL_RESIZE = "cadre-plugin-bridge.panel.resize";
export const PLUGIN_PANEL_ACTION = "cadre-plugin-bridge.panel.action";

/** Bounded height report from an HTML `panelSection` frame to its host container (#1103). */
export const PluginPanelResize = z.object({
  height: z.number().min(0).max(10_000),
}).strict();

export type PluginPanelResizeMsg = z.infer<typeof PluginPanelResize>;

const literal = z.string().max(8192);
const text = z.union([literal, z.object({ message: z.string().max(256), values: z.record(z.string(), z.union([literal, z.number(), z.boolean()])).optional() }).strict()]);
const id = z.string().min(1).max(256);
/**
 * A section, group or disclosure ID: it becomes part of a persisted fold key, joined with `.`, so it
 * is a plain slug. A dot or an arbitrary code point would let two distinct paths share one key, or
 * make the host's key derivation throw.
 */
const blockId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
/**
 * The glyphs a row may carry. The three plain circles are the built-in Subagents and Goals sections'
 * own status marks -- pending, done, failed -- so a plugin listing work draws it the way the host does.
 */
const icon = z.enum(["git-branch", "git-commit", "file-diff", "external-link", "circle-dot", "hash", "circle", "circle-check", "circle-x"]);
const action = z.union([
  z.object({ id }).strict(),
  z.object({ url: z.string().url().max(4096).regex(/^https?:\/\//i) }).strict(),
]);
const suffix = z.object({ text, tone: z.enum(["muted", "positive", "negative"]).optional(), mono: z.boolean().optional() }).strict();
const row = z.object({
  id, text, icon: icon.optional(), iconTone: z.enum(["muted", "positive", "negative"]).optional(), tooltip: text.optional(), detail: text.optional(),
  mono: z.boolean().optional(), suffix: z.array(suffix).max(8).optional(), action: action.optional(),
  /**
   * How the row stands among its siblings, as the built-in sections draw it: `highlight` is the one
   * being worked on now (accented, and announced as the current step), `struck` a finished goal
   * (muted and struck through), `muted` a finished subagent (muted only).
   */
  emphasis: z.enum(["highlight", "struck", "muted"]).optional(),
  /** The row's state in words, announced to a screen reader and never drawn: the icon says it visually. */
  status: text.optional(),
}).strict();
const rows = z.array(row).max(256);
const refresh = z.object({ id, label: text }).strict();
const section = z.object({
  kind: z.literal("section"), id: blockId, title: text,
  /** A short figure beside the title, as the built-in Goals section shows `2/5`. */
  badge: text.optional(),
  /** Short explanatory copy shown by the host beside a visible section title. */
  help: text.optional(),
  heading: z.enum(["visible", "hidden"]).optional(),
  lines: z.array(z.object({ text, icon: icon.optional(), mono: z.boolean().optional(), meta: z.array(text).max(8).optional() }).strict()).max(16).optional(),
  rows: rows.optional(), empty: text.optional(), tone: z.enum(["muted", "negative"]).optional(), notes: z.array(text).max(16).optional(),
  refresh: refresh.optional(),
  disclosure: z.object({ id: blockId, title: text, rows }).strict().optional(),
}).strict();

/**
 * A bounded, presentational document. No HTML, CSS, executable code, or host identities.
 *
 * `version` is what a document needs from its host. `2` adds the row `emphasis` and `status`, the
 * section `badge`, the `circle`/`circle-check`/`circle-x` icons and the `summary.core.*` strings.
 * `3` adds section title help.
 * A document that relies on any of them says `2`. A host older than them accepts only `1`, so it
 * refuses that document outright, and the plugin falls back to its own frame, rather than accepting
 * a document whose keys it would show untranslated.
 */
export const PluginPanelDocument = z.object({
  version: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  blocks: z.array(z.discriminatedUnion("kind", [
    section,
    z.object({ kind: z.literal("group"), id: blockId, title: text, layout: z.enum(["nested", "flat"]).optional(), refresh: refresh.optional(), sections: z.array(section).max(16) }).strict(),
  ])).max(16),
}).strict().superRefine((document, context) => {
  const unique = (items: readonly { id: string }[], path: (string | number)[]) => {
    const seen = new Set<string>();
    items.forEach((item, index) => {
      if (seen.has(item.id)) context.addIssue({ code: z.ZodIssueCode.custom, path: [...path, index, "id"], message: "Panel IDs must be unique among siblings" });
      seen.add(item.id);
    });
  };
  const checkSection = (block: z.infer<typeof section>, path: (string | number)[]) => {
    if (block.help !== undefined && (document.version < 3 || block.heading === "hidden")) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: [...path, "help"], message: "Section help requires version 3 and a visible heading" });
    }
    if (block.rows !== undefined) unique(block.rows, [...path, "rows"]);
    if (block.disclosure !== undefined) unique(block.disclosure.rows, [...path, "disclosure", "rows"]);
  };
  unique(document.blocks, ["blocks"]);
  document.blocks.forEach((block, index) => {
    if (block.kind === "section") checkSection(block, ["blocks", index]);
    else {
      unique(block.sections, ["blocks", index, "sections"]);
      block.sections.forEach((child, childIndex) => checkSection(child, ["blocks", index, "sections", childIndex]));
    }
  });
});

export type PluginPanelDocumentMsg = z.infer<typeof PluginPanelDocument>;
export type PluginPanelSection = z.infer<typeof section>;
export type PluginPanelRow = z.infer<typeof row>;
