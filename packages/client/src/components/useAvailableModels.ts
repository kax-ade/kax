import { useMemo } from "react";
import type { MachineModel, Vendor } from "@cadre/protocol";
import { useSessionState } from "../react/context.js";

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
 */
export function modelOptionsFor(models: readonly MachineModel[], vendor: Vendor): ModelOption[] {
  return models
    .filter((model) => model.vendor === vendor)
    .map((model) => ({
      id: model.id,
      label: model.label,
      source:
        model.id === DEFAULT_MODEL_OPTION.id
          ? ("default" as const)
          : model.source === "custom"
            ? ("custom" as const)
            : ("advertised" as const),
      ...(model.description === undefined ? {} : { description: model.description }),
    }));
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
