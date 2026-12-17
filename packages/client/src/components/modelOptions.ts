import type { MachineModel, Vendor } from "@kax/protocol";
import { contextRows, modelIdentityOf } from "./modelIdentity.js";
import { modelSourceTagOf, stampsOrigins, type ModelSourceTag } from "./modelSources.js";

/** One entry in a model dropdown. */
export interface ModelOption {
  /** What travels on the wire as `SpawnArgs.model`. */
  id: string;
  label: string;
  /**
   * Where the option came from, so machine settings can label it and the composer can group it.
   *
   * `"default"` is the vendor's own default rather than an absence: claude's `initialize` reply lists
   * `value: "default"` as its first entry, so this id is the vendor's convention and not ours.
   */
  source: "default" | "advertised" | "custom";
  description?: string;
  /**
   * What a **1M-context** run of this model sends, when anything says one exists.
   *
   * Absent means no separate variant: native-1M models hide the switch, while legacy models
   * without an advertised `[1m]` sibling disable it. Computed by {@link longContextIdFor}.
   */
  longContextId?: string;
  /**
   * True when this option's own id **is** the 1M form and no plain sibling was advertised, so 1M is
   * not a thing that can be turned off here.
   *
   * `claude-opus-5[1m]` on a live machine: a custom model whose id carries the modifier, with no
   * `claude-opus-5` beside it. Stripping the suffix to build an "off" state would name an id nobody
   * has claimed exists.
   */
  longContextOnly?: true;
  /**
   * Which source listed it, for the Models list's "Show" filter. Absent for an origin this build
   * cannot name, which the filter never hides. See `modelSources.ts`.
   */
  sourceTag?: ModelSourceTag;
  /** The reasoning-effort levels the machine says this model takes. See `effort.ts`. */
  efforts?: readonly string[];
  /** The level the vendor uses for it when none is chosen, where the machine says. */
  defaultEffort?: string;
  /** The complete model this id runs today, as the vendor resolved it. See `modelIdentityOf`. */
  resolvedModel?: string;
}

export { modelName } from "./modelIdentity.js";

/**
 * The row an id belongs to: the row itself, or the row whose 1M variant it is. What a session runs
 * (`sonnet[1m]`) and what a draft stored are both looked up this way.
 */
export function modelOptionFor<T extends { id: string; longContextId?: string }>(options: readonly T[], id: string | undefined): T | undefined {
  if (id === undefined) return undefined;
  return options.find((option) => option.id === id) ?? options.find((option) => option.longContextId === id);
}

export const DEFAULT_MODEL_OPTION: ModelOption = { id: "default", label: "Default", source: "default" };

/**
 * The options a model **menu** offers, after the Models list's "Show" filter.
 *
 * An option is hidden only when it has a source and that source is switched off — and an id the
 * endpoint is known to serve also counts as Upstream, as on the Models list, so a model both sides
 * name stays while either is shown. Never hidden: the `default` row, and `keep` — the model already
 * chosen, because a menu whose trigger names a model it does not list reads as broken.
 */
export function shownModelOptions(
  options: readonly ModelOption[],
  hidden: readonly ModelSourceTag[] | undefined,
  keep: string | undefined,
  served?: readonly string[],
  vendor?: Vendor,
): readonly ModelOption[] {
  if (hidden === undefined || hidden.length === 0) return options;
  const off = new Set(hidden);
  // Compared by identity, as the Models page folds them: the endpoint serving `claude-sonnet-5`
  // corroborates the CLI's `sonnet`, and the CLI's `opus[1m]` (resolved to `claude-opus-5-5`) is the
  // endpoint's `claude-opus-5-5`.
  const identity = (option: { id: string; resolvedModel?: string }) =>
    vendor === undefined ? option.id : modelIdentityOf(vendor, option).identity;
  const servedIdentities = new Set((served ?? []).map((id) => identity({ id })));
  /*
    The Models page's rule, per model rather than per row: a model shows when **any** source that
    lists it is shown. So the endpoint's row for a model the CLI also offers stays when Upstream is
    off — it is still a CLI model — and only a model nothing visible lists is hidden.
  */
  const visibleIdentities = new Set(
    options
      .filter((option) => option.sourceTag !== undefined && !off.has(option.sourceTag))
      .map(identity),
  );
  if (!off.has("upstream")) for (const id of servedIdentities) visibleIdentities.add(id);
  const shown = options.filter((option) => {
    if (option.source === "default" || option.id === keep || option.sourceTag === undefined) return true;
    return visibleIdentities.has(identity(option));
  });
  return shown.length === options.length ? options : shown;
}

/**
 * The options a model menu offers after the **single models hidden** on this machine's Models list
 * (`hiddenModels`, #1373), matched by identity as that list files them.
 *
 * Never hidden, as with {@link shownModelOptions}: the `default` row, and `keep` — the model already
 * chosen, because a trigger naming a model its menu does not list reads as broken.
 */
export function withoutHiddenModels(
  options: readonly ModelOption[],
  hidden: readonly string[] | undefined,
  keep: string | undefined,
  vendor: Vendor | undefined,
): readonly ModelOption[] {
  if (hidden === undefined || hidden.length === 0 || vendor === undefined) return options;
  const off = new Set(hidden);
  const shown = options.filter((option) =>
    option.source === "default" || option.id === keep || !off.has(modelIdentityOf(vendor, option).identity));
  return shown.length === options.length ? options : shown;
}

/**
 * One machine's advertisement for one vendor, as options.
 *
 * Exported and pure, for the machine-settings surface: it shows the list per vendor with no session
 * in hand, has to label each row by where it came from, and should not need a store to be tested.
 *
 * Three rules, and each is why this is a function rather than a `.map`:
 *
 * - **The vendor's own `default` entry keeps `source: "default"`**, not `"advertised"`. Claude really
 *   does list `value: "default"` first, so the fallback below and that advertised entry are *the same
 *   option*; labelling them differently would put two rows in one menu for one id.
 * - **A custom id is never promoted to advertised.** The daemon already drops a custom id the vendor
 *   also reported (`crates/kaxd/src/models.rs`), so anything still marked `custom` here is one the
 *   vendor did not name — and a settings surface has to be able to say so, because that is the id
 *   whose spelling nothing has checked.
 * - **The vendor's order is preserved.** Claude lists its models best-first, and the daemon sorts by
 *   id only where it must de-duplicate across two executables. Re-sorting here would replace a
 *   deliberate order with an alphabetical one.
 *
 * And one rule the composers' switch added:
 *
 * - **`[1m]` is a modifier, not a model** (#408), so a sibling whose plain form is also advertised is
 *   folded away and comes back as {@link ModelOption.longContextId} on the row it modifies. A picker
 *   holding `sonnet` and `sonnet[1m]` beside a 1M switch offers the same decision twice and lets the
 *   two disagree. A `[1m]` id with **no** plain sibling is a model in its own right and stays —
 *   `claude-opus-5[1m]` is what a live CLI reports as a custom model, and there is no
 *   `claude-opus-5` to fold it into.
 */
export function modelOptionsFor(models: readonly MachineModel[], vendor: Vendor): ModelOption[] {
  const forVendor = models.filter((model) => model.vendor === vendor);
  const stamped = stampsOrigins(models, vendor);
  /*
    **One row per model; 1M is a switch on it, decided only by what the CLI listed.** No version rule
    and no table: a model whose CLI lists both `sonnet` and `sonnet[1m]` is one row with a working 1M
    switch (`longContextId`); one listed only as `opus[1m]` is one row that is always 1M
    (`longContextOnly`); one with no `[1m]` entry has no switch.
  */
  return contextRows(forVendor)
    .map((model) => {
      const sourceTag = modelSourceTagOf(model, stamped);
      const { longContextId, longContextOnly } = model;
      return {
        id: model.id,
        label: model.label,
        ...(longContextId === undefined ? {} : { longContextId }),
        ...(longContextOnly ? { longContextOnly } : {}),
        source:
          model.id === DEFAULT_MODEL_OPTION.id
            ? ("default" as const)
            : model.source === "custom"
              ? ("custom" as const)
              : ("advertised" as const),
        ...(model.description === undefined ? {} : { description: model.description }),
        ...(sourceTag === undefined ? {} : { sourceTag }),
        ...(model.efforts === undefined ? {} : { efforts: model.efforts }),
        ...(model.defaultEffort === undefined ? {} : { defaultEffort: model.defaultEffort }),
        ...(model.resolvedModel === undefined ? {} : { resolvedModel: model.resolvedModel }),
      };
    });
}
