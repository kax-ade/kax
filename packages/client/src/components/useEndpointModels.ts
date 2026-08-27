import { useEffect, useState } from "react";
import type { Vendor } from "@cadre/protocol";
import { useController } from "../react/context.js";
import type { MachineProvidersSnapshot } from "../store/controller.js";

/**
 * What one machine's **active endpoint** last said it serves, for one vendor.
 *
 * `served === undefined` is the whole reason this is a shape rather than an array: it means *nobody
 * has asked*, which is a different fact from an endpoint that answered. A picker that read them the
 * same way would flag every row on every unconfigured machine as "not listed".
 */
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

/** Nothing known, as a frozen singleton: this is a hook result that lands in dependency arrays. */
const UNKNOWN: EndpointModels = Object.freeze({});

/**
 * One `machine.providers.read` per machine, shared by every row of every picker that asks.
 *
 * A module-level promise cache for the reason {@link use-machine-ownership}'s `answers` is one: a
 * menu is six rows, a split editor is two panes, and each of them asks the same question about the
 * same machine in the same render. A **failed** read is deleted rather than remembered, so a daemon
 * that was briefly unreachable does not pin every row to "unknown" for the rest of the session.
 *
 * It is not invalidated on a write, and that is a deliberate bound rather than an oversight: the
 * Providers page does its own read and holds its own state, so the staleness is confined to a
 * *second line under a menu row* until the window is reloaded. Anything stronger would mean a
 * subscription to a file this surface only reads.
 */
const answers = new Map<string, Promise<MachineProvidersSnapshot | undefined>>();

/** Test seam: forget every read, so a case can count the requests its own render makes. */
export function resetEndpointModelsCache(): void {
  answers.clear();
}

/**
 * **What the endpoint a session will really talk to says it serves** (#453 wired to the pickers).
 *
 * # Why this is asked at all
 *
 * `ProviderProfile.models` is the only source in CADRE that knows what will actually run. The
 * vendor's advertised list is what *the CLI* offers, `MODEL_ALIASES` is a guess about Anthropic's
 * pointers, and the vendor's own `description` was measured wrong on a proxy — it called `opus[1m]`
 * "Opus 4.8 with 1M context" against an endpoint serving no 4.8 at all. Until now the discovered
 * list was display-only on the Providers page and no picker could see it.
 *
 * # The one condition, and it is a refusal to over-claim
 *
 * The list is only reported when the machine's mode for this vendor is **`profile`** and the
 * discovered ids belong to the *active* profile. `cadred::providers::session_env` injects nothing
 * under `cli` or `settings-file`, so a session there talks to whatever the vendor resolves for
 * itself — and attributing one profile's answer to a session that will not use it is exactly the
 * confidently-wrong naming this change exists to remove.
 *
 * That also means a machine driven by an ambient `ANTHROPIC_BASE_URL` reports nothing here, and the
 * rows fall back to naming themselves by the string a spawn sends. Less is the point.
 *
 * `enabled` is the caller's way of saying the answer is load-bearing right now, exactly as
 * {@link useMachineOwnership}'s is: the read is one round trip to a machine, and a picker that is
 * disabled has nothing to describe.
 */
export function useEndpointModels(machineId: string, vendor: Vendor | undefined, enabled: boolean): EndpointModels {
  const controller = useController();
  /**
   * The answer **and the machine it is about**, because the question moves under a mounted component:
   * one draft pane is re-pointed at another machine without remounting. Holding the bare list let a
   * previous machine's endpoint describe the new machine's rows, which is a wrong claim rather than a
   * stale one.
   */
  const [read, setRead] = useState<{ key: string; snapshot: MachineProvidersSnapshot | undefined } | undefined>();

  useEffect(() => {
    if (!enabled || machineId === "" || vendor === undefined) return;
    let answer = answers.get(machineId);
    if (answer === undefined) {
      answer = controller.readMachineProviders(machineId).catch(() => {
        // Not an answer, so it must not be remembered as one — see `answers`.
        answers.delete(machineId);
        return undefined;
      });
      answers.set(machineId, answer);
    }
    let live = true;
    void answer.then((snapshot) => {
      if (live) setRead({ key: machineId, snapshot });
    });
    return () => {
      live = false;
    };
  }, [controller, enabled, machineId, vendor]);

  if (vendor === undefined || read === undefined || read.key !== machineId) return UNKNOWN;
  return endpointModelsOf(read.snapshot, vendor);
}

/**
 * The one place the snapshot is narrowed to an endpoint's answer — exported so it can be tested
 * without a store, and so the hook and any future caller cannot disagree about the condition.
 *
 * A `undefined` snapshot is what the test-double controllers in this repo resolve to, and what a
 * daemon too old for the command would leave behind. Both are "nothing known".
 */
export function endpointModelsOf(
  snapshot: MachineProvidersSnapshot | undefined,
  vendor: Vendor,
): EndpointModels {
  const provider = snapshot?.providers.find((entry) => entry.vendor === vendor);
  if (provider === undefined || provider.mode !== "profile") return UNKNOWN;
  const profile = provider.profiles.find((entry) => entry.id === provider.activeProfileId);
  if (profile === undefined || profile.models.length === 0) return UNKNOWN;
  return {
    served: profile.models,
    ...(profile.baseUrl === undefined ? {} : { endpoint: profile.baseUrl }),
  };
}
