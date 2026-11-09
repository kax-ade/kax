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

/**
 * **Single models a person hid, per machine and per engine** (#1373), by the model's identity —
 * the key a machine's Models list files a row under (`modelIdentityOf`), so one hide covers every
 * spelling the row folds together.
 *
 * Beside {@link HiddenModelSources} rather than inside it, and per machine where that is per
 * vendor: a source chip is a view of *every* machine's list, while the ids an endpoint serves are
 * one machine's — two machines on two proxies share none of them. Kept in this device's settings,
 * like the chips, rather than on the machine: it changes what this person is offered, never what
 * the machine can run, so it must not edit the menu of someone else sharing the machine, and it
 * needs no write role on it. Keyed by id rather than by a snapshot of the list, so a refresh that
 * re-lists a hidden model leaves it hidden.
 */
export type HiddenModels = Readonly<Record<string, Partial<Record<Vendor, readonly string[]>>>>;

/** A model id is at most this long on the wire (`MAX_MODEL_STRING_BYTES` on the daemon). */
const MAX_HIDDEN_ID_LENGTH = 512;
/**
 * Generous against the daemon's 64-per-vendor cap, so the list cannot grow without end. Enforced on
 * write and on load alike; see {@link withHiddenModels}.
 */
export const MAX_HIDDEN_PER_VENDOR = 256;

/** Read off the settings document: anything that is not a machine → vendor → id list is dropped. */
export function loadHiddenModels(raw: unknown): HiddenModels {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const out: Record<string, Partial<Record<Vendor, readonly string[]>>> = {};
  for (const [machineId, perVendor] of Object.entries(raw as Record<string, unknown>)) {
    if (machineId === "" || typeof perVendor !== "object" || perVendor === null || Array.isArray(perVendor)) continue;
    const entry: Partial<Record<Vendor, readonly string[]>> = {};
    for (const vendor of ["claude", "codex", "gemini"] as const) {
      const ids = (perVendor as Record<string, unknown>)[vendor];
      if (!Array.isArray(ids)) continue;
      const kept = [...new Set(ids.filter((id): id is string =>
        typeof id === "string" && id !== "" && id !== "default" && id.length <= MAX_HIDDEN_ID_LENGTH))]
        .slice(0, MAX_HIDDEN_PER_VENDOR);
      if (kept.length > 0) entry[vendor] = kept;
    }
    if (Object.keys(entry).length > 0) out[machineId] = entry;
  }
  return out;
}

/** `hidden` with one machine's list for one vendor replaced; an empty list removes the entry. */
export function withHiddenModels(hidden: HiddenModels, machineId: string, vendor: Vendor, ids: readonly string[]): HiddenModels {
  const perVendor: Partial<Record<Vendor, readonly string[]>> = { ...hidden[machineId] };
  // Held to the cap the loader reads back, keeping the newest, so what a restart restores is
  // exactly what was saved rather than a silently shorter list.
  if (ids.length === 0) delete perVendor[vendor];
  else perVendor[vendor] = [...new Set(ids)].slice(-MAX_HIDDEN_PER_VENDOR);
  const next: Record<string, Partial<Record<Vendor, readonly string[]>>> = { ...hidden };
  if (Object.keys(perVendor).length === 0) delete next[machineId];
  else next[machineId] = perVendor;
  return next;
}
