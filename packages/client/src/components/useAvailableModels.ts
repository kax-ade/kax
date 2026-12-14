import { useMemo } from "react";
import type { Vendor } from "@kax/protocol";
import { useSessionState } from "../react/context.js";
import { modelIdentityOf } from "./modelIdentity.js";
import type { ModelSourceTag } from "./modelSources.js";
import { DEFAULT_MODEL_OPTION, modelOptionsFor, type ModelOption } from "./modelOptions.js";
export { DEFAULT_MODEL_OPTION, modelOptionsFor, modelOptionFor, modelName, type ModelOption } from "./modelOptions.js";

/**
 * Frozen and module-level so the identity is stable: this is a `useMemo` result that several
 * components will put in dependency arrays.
 */
const ONLY_DEFAULT: readonly ModelOption[] = Object.freeze([DEFAULT_MODEL_OPTION]);
const NONE: readonly ModelOption[] = Object.freeze([]);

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
 * to that machine's `~/.kax/config.json`.
 *
 * Both arrive in **one** field. The daemon merges its vendor harvest and the config's custom ids
 * before it advertises — locally on `daemon.info.result.models`, to the relay on
 * `uplink.hello.models`, from one function so the two cannot disagree — so this hook reads one source
 * rather than reconciling two. `MachineModel.source` is what still tells them apart afterwards.
 *
 * **An absent advertisement means "unknown", and the fallback is the point.** A machine's
 * vendor-supplied list is harvested from the `initialize` response of a real session rather than
 * probed for, so a daemon that has never launched claude has nothing to say and sends no `models` at
 * all (see `MachineModelsField` in `@kax/protocol`). Reading that silence as "no model can be run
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
 * (`crates/kax-forwarder/src/forwarder.rs` and `binding.rs`), an empty advertisement is the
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
