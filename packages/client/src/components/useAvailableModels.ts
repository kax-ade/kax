import { useMemo } from "react";
import type { Vendor } from "@cadre/protocol";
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
 * The models a machine can run a vendor with.
 *
 * Today this answers with the vendor's own default and nothing else, because no model list reaches
 * the client yet. Track E of the 2026-08-21 design fills it in: the daemon will harvest claude's list
 * from the `initialize` response it already receives, ask codex for `model/list`, and carry
 * user-added ids from `~/.cadre/config.json`. The signature is the one that plumbing will need, so
 * call sites written now do not have to change when it lands.
 *
 * The one real rule it already enforces: **a machine that advertises vendors, but not this one, has
 * no models for it.** Offering a model for a vendor the machine cannot launch would produce a spawn
 * that fails at the daemon.
 *
 * An **empty** `capabilities` is not that case. Per the uplink contract
 * (`crates/cadre-forwarder/src/forwarder.rs:1240` and `binding.rs:108`), an empty advertisement is
 * the *absence* of a statement rather than a statement of absence -- an older daemon sends nothing --
 * so it is read as "unknown" and the default is offered. Reading it as "runs nothing" would hide
 * every model on every machine behind an older daemon.
 */
export function useAvailableModels(machineId: string, vendor: Vendor | undefined): readonly ModelOption[] {
  const machine = useSessionState((s) => s.machines.get(machineId));
  return useMemo(() => {
    if (vendor === undefined) return NONE;
    const advertised = machine?.capabilities ?? [];
    if (advertised.length > 0 && !advertised.includes(vendor)) return NONE;
    return ONLY_DEFAULT;
  }, [machine, vendor]);
}
