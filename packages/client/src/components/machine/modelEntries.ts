import type { MachineModel, MachineModelHarvest, MachineProvider, Vendor } from "@kax/protocol";
import { DEFAULT_MODEL_ID, modelIdentity, modelIdentityOf, splitModifier } from "../modelIdentity.js";
import { MODEL_SOURCE_TAGS, type ModelSourceTag } from "../modelSources.js";

export interface EndpointModels {
  /**
   * The ids the endpoint named, or `undefined` when nothing here can be checked.
   *
   * Never the empty array. A profile's `models` starts empty and only fills when somebody presses
   * "Ask the endpoint", so `[]` is indistinguishable from *never asked* — the field's own schema doc
   * calls it "model ids this profile is **known** to serve" — and reading it as an answer would
   * accuse a freshly added profile's whole menu of being unserved.
   */
  served?: readonly string[];
  /** The endpoint that answered, already redacted by the daemon, for the sentence beside a row. */
  endpoint?: string;
}

export const UNKNOWN_ENDPOINT: EndpointModels = Object.freeze({});

export function activeEndpointModels(providers: readonly MachineProvider[] | undefined, vendor: Vendor): EndpointModels {
  const provider = providers?.find((entry) => entry.vendor === vendor);
  if (provider?.mode !== "profile") return UNKNOWN_ENDPOINT;
  const profile = provider.profiles?.find((entry) => entry.id === provider.activeProfileId);
  if (!profile?.models?.length) return UNKNOWN_ENDPOINT;
  return {
    served: profile.models,
    ...(profile.baseUrl?.trim() ? { endpoint: profile.baseUrl.trim() } : {}),
  };
}

/**
 * One model, as a person reads it: a complete id, every advertised string that folds into it, and
 * where KAX learned about it.
 */
export interface ModelRow {
  /** The complete id, which is what the row is *called*. See `modelIdentity.ts` on why. */
  id: string;
  label: string;
  description?: string;
  /**
   * Every string the machine advertised that names this model — `["sonnet", "sonnet[1m]",
   * "claude-sonnet-5"]` on a live claude. **This is what a spawn would send**, and the reason the
   * complete id above is a display name rather than a rewrite.
   */
  advertisedIds: string[];
  /** The vendor's own command line named it — or a daemon too old to say which side did. */
  harvested: boolean;
  /**
   * The provider endpoint listed it when the machine refreshed (`origin: "endpoint"`). Drawn as
   * Upstream, beside the ids the profile's "Ask the endpoint" listed: it is the same endpoint.
   */
  probed: boolean;
  /** The user added it to `~/.kax/config.json`. Mutually exclusive with the two above. */
  custom: boolean;
  /** The vendor offered a `[1m]` sibling of this model, so a 1M-context variant exists. */
  longContext: boolean;
}

/**
 * One vendor's advertised strings, folded into the models they actually name.
 *
 * # What this fixes
 *
 * **Measured, not assumed.** A real claude harvest returns `default`, `opus[1m]`, `sonnet`,
 * `sonnet[1m]`, `haiku`, and the endpoint lists complete ids beside them. One row per string would
 * be several rows per model, folded two different ways:
 *
 * - `opus[1m]` and the endpoint's `claude-opus-5-5` are one model under two spellings — an alias
 *   and what it runs. Only the CLI knows that, and says so (`MachineModel.resolvedModel`); KAX
 *   keeps no table of its own (`modelIdentityOf`).
 * - `sonnet` and `sonnet[1m]` are one model under two *context windows*. `[1m]` is a **modifier**,
 *   so it belongs on a switch beside the composer rather than as a second row here.
 *
 * # Which side listed it
 *
 * A current daemon stamps `origin` on what the vendor reported — `cli` for the command line's own
 * list, `endpoint` for what the provider endpoint listed in a refresh — and that answer decides. A
 * row with no origin on such a daemon is the `default` row KAX adds, which names no source, and
 * one whose origin this build does not know gets no source tag rather than a borrowed one. A daemon
 * that stamps nothing is an older one, whose list was only ever the command line's.
 */
export function modelRows(
  models: readonly MachineModel[],
  vendor: Vendor,
  // Kept for the callers: which vendors have answered no longer changes a row, now that KAX adds
  // no rows of its own beside theirs.
  _harvest?: readonly MachineModelHarvest[],
): { offered: ModelRow[]; custom: ModelRow[] } {
  const stamped = models.some((model) => model.vendor === vendor && model.source !== "custom" && model.origin !== undefined);
  const offered: ModelRow[] = [];
  const custom: ModelRow[] = [];
  const byIdentity = new Map<string, ModelRow>();
  /**
   * Which rows are still wearing a label that came off a `[1m]` id.
   *
   * The vendor labels those "Sonnet (1M context)", and the row is the *model* rather than that
   * variant, so the first unmodified contribution's label supersedes it. Without this, folding
   * `sonnet[1m]` in first would leave a row called "Sonnet (1M context)" listing `claude-sonnet-5`.
   */
  const labelledByVariant = new Set<string>();

  for (const model of models) {
    if (model.vendor !== vendor) continue;
    if (model.source === "custom") {
      // Verbatim and apart. A custom id is what somebody typed, so it is neither resolved through
      // the alias table nor folded into anything: rewriting it would take away the decision.
      custom.push({
        id: model.id,
        label: model.label,
        ...(model.description === undefined ? {} : { description: model.description }),
        advertisedIds: [model.id],
        harvested: false,
        probed: false,
        custom: true,
        longContext: false,
      });
      continue;
    }
    const { identity, longContext } = modelIdentityOf(vendor, model);
    // Which side listed it, when the daemon says (see the header); an older daemon's list is the CLI's.
    const probed = model.origin === "endpoint";
    // `default` without an origin is the row KAX adds, which no source listed — see `modelSourceTagOf`.
    const named = model.origin === "cli" || (!stamped && model.origin === undefined && model.id !== DEFAULT_MODEL_ID);
    const existing = byIdentity.get(identity);
    if (existing === undefined) {
      const row: ModelRow = {
        id: identity,
        label: model.label,
        ...(model.description === undefined ? {} : { description: model.description }),
        advertisedIds: [model.id],
        harvested: named,
        probed,
        custom: false,
        longContext,
      };
      byIdentity.set(identity, row);
      offered.push(row);
      if (longContext) labelledByVariant.add(identity);
      continue;
    }
    if (!longContext && labelledByVariant.delete(identity)) existing.label = model.label;
    existing.advertisedIds.push(model.id);
    existing.harvested ||= named;
    existing.probed ||= probed;
    // Any advertised sibling carrying the modifier makes the model a 1M one. Read off the vendor's
    // own answer rather than guessed: the CLI offered `[1m]` for opus and sonnet and **not** for
    // haiku, and `claude-haiku-4-5[1m]` would be an id nobody has ever served.
    existing.longContext ||= longContext;
    if (existing.description === undefined && model.description !== undefined) {
      existing.description = model.description;
    }
  }
  return { offered, custom };
}

/**
 * **The id to print on a row**: the CLI's alias and what it runs, when the row has an alias.
 *
 * A row is filed under the model an alias runs (`claude-opus-5-5`, the CLI's own answer), and the
 * alias (`opus[1m]`) is what a spawn sends and what a person knows the model by — so both are
 * printed, `opus[1m] → claude-opus-5-5`. A row with no alias (a complete id a source listed as is)
 * prints that id alone. Both strings are the vendor's; nothing here is guessed.
 */
export function shownModelId(_vendor: Vendor, row: ModelRow, _endpoint: EndpointModels): string {
  const alias = row.advertisedIds.find((id) => splitModifier(id).base !== row.id);
  return alias === undefined || row.id === DEFAULT_MODEL_ID ? row.id : `${alias} → ${row.id}`;
}

/** One row of the models list: a model, every source that names it, and the best name for it. */
export interface ModelEntry {
  /** The fold key, which is the complete id. See `modelIdentity.ts`. */
  key: string;
  /** The best name any source offers. See {@link bestModelLabel}. */
  label: string;
  /** The id printed beside the name. See {@link shownModelId} for a row the machine advertised. */
  shownId: string;
  description?: string;
  tags: ModelSourceTag[];
  longContext: boolean;
  /** The ids a person added that fold into this row — what Remove takes away. */
  customIds: string[];
}

interface NameCandidate {
  label: string;
  /** A name a person gave the model, which outranks every name a source reported. */
  mine?: boolean;
}

/** A label that is really a slug: lower case and no spaces, as an id or an alias is spelt. */
function idLike(label: string): boolean {
  return !/\s/u.test(label) && label === label.toLowerCase();
}

/**
 * **The best name for a model**, out of every name its sources offer.
 *
 * In order: a name a person gave it, because that is a decision; then a name that carries a version
 * (`Sonnet 5` over the CLI's `Sonnet`, which names the alias rather than the model); then any real
 * name; then the id. An endpoint lists bare ids, so without this a model the endpoint listed and the
 * CLI labelled would be called by whichever source happened to arrive first.
 *
 * `candidates` is in preference order already, so a tie keeps the earlier one.
 */
export function bestModelLabel(candidates: readonly NameCandidate[], fallback: string): string {
  const rank = ({ label, mine }: NameCandidate): number => {
    if (mine === true) return 0;
    if (idLike(label)) return 3;
    return /\d/u.test(label) ? 1 : 2;
  };
  let best = { label: fallback, rank: 3 };
  for (const candidate of candidates) {
    const next = rank(candidate);
    if (next < best.rank) best = { label: candidate.label, rank: next };
  }
  return best.label;
}

/**
 * **Every source's models, folded into one tagged list.**
 *
 * {@link modelRows} has already folded what the *machine* advertises — the CLI's harvest and the
 * built-in floor. This adds the other two sources: the active profile's endpoint list (`upstream`)
 * and the ids a person added (`custom`). Both fold through the same identity, so `claude-sonnet-5`
 * listed by an endpoint lands on the row the CLI calls `sonnet` — the same corroboration
 * {@link shownModelId} already uses to name that row.
 *
 * The built-in table's label is offered as a name only for an id that literally *is* in the table.
 * Reaching it through the alias table would put a version on a row nothing has confirmed: the alias
 * table is a hypothesis (see {@link shownModelId}).
 */
export function modelEntries(
  vendor: Vendor,
  rows: ReturnType<typeof modelRows>,
  endpoint: EndpointModels,
): ModelEntry[] {
  const entries: ModelEntry[] = [];
  const byKey = new Map<string, { entry: ModelEntry; names: NameCandidate[] }>();
  const tag = (entry: ModelEntry, next: ModelSourceTag) => {
    if (!entry.tags.includes(next)) entry.tags.push(next);
  };

  for (const row of rows.offered) {
    const entry: ModelEntry = {
      key: row.id,
      label: row.label,
      shownId: shownModelId(vendor, row, endpoint),
      ...(row.description === undefined ? {} : { description: row.description }),
      tags: [],
      longContext: row.longContext,
      customIds: [],
    };
    if (row.harvested) tag(entry, "cli");
    if (row.probed) tag(entry, "upstream");
    entries.push(entry);
    byKey.set(row.id, { entry, names: [{ label: row.label }] });
  }

  const fold = (id: string, source: ModelSourceTag, names: NameCandidate[]): ModelEntry => {
    const { identity, longContext } = modelIdentity(vendor, id);
    const key = id === DEFAULT_MODEL_ID ? id : identity;
    let found = byKey.get(key);
    if (found === undefined) {
      found = { entry: { key, label: id, shownId: id, tags: [], longContext: false, customIds: [] }, names: [] };
      entries.push(found.entry);
      byKey.set(key, found);
    }
    tag(found.entry, source);
    // A `[1m]` id from any source says the 1M variant exists, not only one the CLI reported.
    found.entry.longContext ||= longContext;
    found.names.push(...names);
    return found.entry;
  };

  for (const id of endpoint.served ?? []) fold(id, "upstream", []);
  for (const row of rows.custom) {
    // A custom row whose label is its id was given no name, and the id is not a name to prefer.
    const entry = fold(row.id, "custom", row.label === row.id ? [] : [{ label: row.label, mine: true }]);
    entry.customIds.push(row.id);
  }

  for (const { entry, names } of byKey.values()) {
    entry.label = bestModelLabel(names, entry.shownId);
    entry.tags.sort((a, b) => MODEL_SOURCE_TAGS.indexOf(a) - MODEL_SOURCE_TAGS.indexOf(b));
  }
  return entries;
}

export function canHideModel(entry: ModelEntry): boolean {
  return entry.key !== DEFAULT_MODEL_ID && entry.customIds.length === 0
    && entry.tags.includes("upstream") && !entry.tags.includes("cli");
}
