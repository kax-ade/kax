import type { MachineModel, Vendor } from "@cadre/protocol";

/**
 * Where CADRE learned about a model. A row carries every tag that applies, because one id can be
 * reported by the CLI, listed by the endpoint and added by hand. CADRE keeps no table of its own,
 * so there is no fourth source.
 *
 * Here rather than in `ProvidersSection` because the composers filter by it too: the Models list's
 * "Show" chips are a per-vendor preference, and the menus a chat is started from honour it.
 */
export type ModelSourceTag = "cli" | "upstream" | "custom";

/** The order tags are drawn and filtered in: the CLI's own word first. */
export const MODEL_SOURCE_TAGS: readonly ModelSourceTag[] = ["cli", "upstream", "custom"];

export function isModelSourceTag(value: unknown): value is ModelSourceTag {
  return typeof value === "string" && (MODEL_SOURCE_TAGS as readonly string[]).includes(value);
}

/** The source tags switched off, per vendor. Absent or empty: every source is shown. */
export type HiddenModelSources = Partial<Record<Vendor, readonly ModelSourceTag[]>>;

/** Read off the settings document, which is a file a person can edit: anything unknown is dropped. */
export function loadHiddenModelSources(raw: unknown): HiddenModelSources {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const out: HiddenModelSources = {};
  for (const vendor of ["claude", "codex", "gemini"] as const) {
    const tags = (raw as Record<string, unknown>)[vendor];
    if (!Array.isArray(tags)) continue;
    const known = MODEL_SOURCE_TAGS.filter((tag) => tags.includes(tag));
    if (known.length > 0) out[vendor] = known;
  }
  return out;
}

/**
 * The one tag a single advertised model wears in a menu, from what the daemon said about it.
 *
 * The Models page folds several advertised strings into one row and so can carry several tags; a
 * menu entry is one string, so it has one. Mirrors `modelRows`' rule: a daemon's stamped `origin`
 * decides, and an older daemon's list is the command line's. A row with no source to name — the
 * `default` row CADRE adds, or an origin this build does not know — has no tag, and is never hidden.
 */
export function modelSourceTagOf(model: MachineModel, stamped: boolean): ModelSourceTag | undefined {
  if (model.source === "custom") return "custom";
  if (model.origin === "endpoint") return "upstream";
  if (model.origin === "cli") return "cli";
  // `default` names no source when nothing says one listed it: it is the row CADRE adds for every
  // vendor, and a vendor with nothing else (gemini) must not read as one whose CLI answered.
  if (model.origin !== undefined || stamped || model.id === "default") return undefined;
  // A daemon that stamps nothing: its list was only ever the command line's.
  return "cli";
}

/** Whether a daemon stamps origins on this vendor's list at all. See {@link modelSourceTagOf}. */
export function stampsOrigins(models: readonly MachineModel[], vendor: Vendor): boolean {
  return models.some((model) => model.vendor === vendor && model.source !== "custom" && model.origin !== undefined);
}
