import { useMemo } from "react";
import type { Vendor } from "@kax/protocol";
import { useSessionState } from "../react/context.js";
export { shownModelOptions, withoutHiddenModels } from "./modelOptions.js";
import { DEFAULT_MODEL_OPTION, modelOptionsFor, type ModelOption } from "./modelOptions.js";
export { DEFAULT_MODEL_OPTION, modelOptionsFor, modelOptionFor, modelName, type ModelOption } from "./modelOptions.js";

/**
 * Frozen and module-level so the identity is stable: this is a `useMemo` result that several
 * components will put in dependency arrays.
 */
const ONLY_DEFAULT: readonly ModelOption[] = Object.freeze([DEFAULT_MODEL_OPTION]);
const NONE: readonly ModelOption[] = Object.freeze([]);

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
