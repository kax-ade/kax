import { useMemo } from "react";
import type { MachineModel, Vendor } from "@cadre/protocol";
import { useSessionState } from "../react/context.js";
import { LONG_CONTEXT_SUFFIX, modelIdentityOf, splitModifier } from "./modelIdentity.js";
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

/** A CLI's name for a model without its 1M variant's suffix: "Opus (1M context)" is "Opus". */
export function modelName(label: string): string {
  return label.replace(/\s*\(1M context\)\s*$/i, "") || label;
}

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
 * Frozen and module-level so the identity is stable: this is a `useMemo` result that several
 * components will put in dependency arrays.
 */
const ONLY_DEFAULT: readonly ModelOption[] = Object.freeze([DEFAULT_MODEL_OPTION]);
const NONE: readonly ModelOption[] = Object.freeze([]);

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
 *   also reported (`crates/cadred/src/models.rs`), so anything still marked `custom` here is one the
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
  const advertised = new Set(forVendor.map((model) => model.id));
  /*
    **One row per model; 1M is a switch on it, decided only by what the CLI listed.** No version rule
    and no table: a model whose CLI lists both `sonnet` and `sonnet[1m]` is one row with a working 1M
    switch (`longContextId`); one listed only as `opus[1m]` is one row that is always 1M
    (`longContextOnly`); one with no `[1m]` entry has no switch.
  */
  return forVendor
    .filter((model) => {
      const parts = splitModifier(model.id);
      return !parts.longContext || !advertised.has(parts.base);
    })
    .map((model) => {
      const sourceTag = modelSourceTagOf(model, stamped);
      const { base, longContext } = splitModifier(model.id);
      const sibling = `${model.id}${LONG_CONTEXT_SUFFIX}`;
      const longContextId = longContext ? model.id : advertised.has(sibling) ? sibling : undefined;
      return {
        id: model.id,
        // The model's name, not its 1M variant's: the switch says 1M. `base` keeps a custom id whole.
        label: longContext && model.label === model.id ? base : modelName(model.label),
        ...(longContextId === undefined ? {} : { longContextId }),
        ...(longContext ? { longContextOnly: true as const } : {}),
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
 * The models a machine can run a vendor with: what the daemon advertised, plus the ids the user added
 * to that machine's `~/.cadre/config.json`.
 *
 * Both arrive in **one** field. The daemon merges its vendor harvest and the config's custom ids
 * before it advertises — locally on `daemon.info.result.models`, to the relay on
 * `uplink.hello.models`, from one function so the two cannot disagree — so this hook reads one source
 * rather than reconciling two. `MachineModel.source` is what still tells them apart afterwards.
 *
 * **An absent advertisement means "unknown", and the fallback is the point.** A machine's
 * vendor-supplied list is harvested from the `initialize` response of a real session rather than
 * probed for, so a daemon that has never launched claude has nothing to say and sends no `models` at
 * all (see `MachineModelsField` in `@cadre/protocol`). Reading that silence as "no model can be run
 * here" would refuse every spawn on a freshly restarted machine. So it falls back to the vendor's own
 * `default` id — a real, spawnable value on both vendors that have a list, and the one a spawn
 * omitting `model` would have used anyway.
 *
 * **A present list is used as-is, and `default` is not appended to it.** A machine that advertised
 * models has already said whether `default` is among them: claude's list includes it, so nothing is
 * lost, and adding it to a list that omitted it would offer an id that machine did not claim.
 *
 * The one other rule: **a machine that advertises vendors, but not this one, has no models for it.**
 * Offering a model for a vendor the machine cannot launch would produce a spawn that fails at the
 * daemon. An **empty** `capabilities` is not that case — per the uplink contract
 * (`crates/cadre-forwarder/src/forwarder.rs` and `binding.rs`), an empty advertisement is the
 * *absence* of a statement rather than a statement of absence, so it is read as "unknown" and the
 * default is offered. Reading it as "runs nothing" would hide every model on every machine behind an
 * older daemon.
 */
export function useAvailableModels(machineId: string, vendor: Vendor | undefined): readonly ModelOption[] {
  const machine = useSessionState((s) => s.machines.get(machineId));
  return useMemo(() => {
    if (vendor === undefined) return NONE;
    const advertised = machine?.capabilities ?? [];
    if (advertised.length > 0 && !advertised.includes(vendor)) return NONE;
    const models = machine?.models;
    if (models === undefined) return ONLY_DEFAULT;
    const options = modelOptionsFor(models, vendor);
    // A machine that advertised models for *another* vendor and none for this one is the
    // harvest-not-yet-run case one vendor at a time: it has launched codex and not claude. Same
    // reading, same fallback — the alternative is an empty menu on a vendor the machine can run.
    return options.length > 0 ? options : ONLY_DEFAULT;
  }, [machine, vendor]);
}
