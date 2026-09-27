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
 * # It has to be replaceable, and that is not tidiness
 *
 * The first version was never invalidated, on the reasoning that the staleness was confined to a
 * second line under a menu row. An independent review was right that this is a different kind of
 * wrong from stale: switch the active profile, or press "Ask the endpoint" again, and a cached
 * answer would go on **confirming a complete id** from a gateway the next session will not talk to —
 * which is the confidently-wrong naming this whole change exists to remove, sourced one step further
 * away.
 *
 * So the Providers page hands its own reading over through {@link rememberEndpointModels} rather than
 * this being invalidated and re-fetched: that page has just read the file, so the newest answer is
 * already in the window and a second round trip would only be a slower way to learn the same thing.
 */
const answers = new Map<string, Promise<MachineProvidersSnapshot | undefined>>();

/**
 * The mounted pickers, so a replaced answer reaches the ones already on screen.
 *
 * Without this the fix would be half of one: the machine-settings modal covers the app rather than
 * replacing it, so the composer behind it is still mounted when the profile changes and would keep
 * its own `useState` copy of the superseded reading until something else remounted it.
 */
const listeners = new Set<() => void>();

/**
 * **What the Providers page has just read, given to every picker** — the newest answer, for free.
 *
 * Called with each snapshot that page settles on, which covers the initial read and every accepted
 * write: a profile added, the active one changed, a discovery stored. It is deliberately *push*
 * rather than an invalidation, so nothing has to re-ask a machine for a fact this window already
 * holds.
 */
export function rememberEndpointModels(machineId: string, snapshot: MachineProvidersSnapshot): void {
  answers.set(machineId, Promise.resolve(snapshot));
  // A copy, because a listener that unsubscribes while being notified would otherwise mutate the set
  // mid-iteration.
  for (const notify of [...listeners]) notify();
}

/**
 * What this window has already asked a probe for, per machine.
 *
 * # Why a latch is needed on top of the daemon's own cache
 *
 * The daemon refuses to spend a turn for inputs it already has a verdict for, so a repeated ask is
 * usually free — but free is not the same as *instant*. An unforced ask still crosses the wire, and
 * it still waits behind any turn already running, so a hook that re-asked on every render would
 * queue requests behind a cold `claude` for as long as a menu was open.
 *
 * It also closes the loop this design would otherwise have: a vendor the machine **cannot launch**
 * is never probed and therefore stays `unprobed` for ever, so "ask while anything is unprobed"
 * without a latch would ask again on every answer, for ever.
 *
 * # Why the value is a signature and not a boolean
 *
 * Because a boolean latch never re-arms, and an independent review was right that this was the
 * serious defect in the first version: `probed` was a `Set<string>` of machine ids that nothing
 * cleared, and the comment claiming "the next mount re-arms it" was simply false — the set is
 * module-level and outlives every mount. So the moment a credential changed and its verdict went
 * back to `unprobed`, this hook would never ask again, and {@link vendorSelectable} would leave that
 * vendor **permanently unselectable** — the exact lock-out the whole gate is arranged to avoid,
 * reached by the one path nobody was watching.
 *
 * The value is the set of vendors currently reporting `unprobed`, and the entry is **removed
 * whenever nothing is outstanding**. Those two rules together are what terminate and what re-arm:
 * an unchanged set with nothing settled since is the terminating case (a vendor that cannot be
 * launched, so no verdict is ever coming), while a settled snapshot in between says the next
 * `unprobed` is a new fact rather than the same one. A signature alone gives only the first, which
 * the test walking the whole path is what caught.
 */
const probed = new Map<string, string>();

/** Test seam: forget every read, so a case can count the requests its own render makes. */
export function resetEndpointModelsCache(): void {
  answers.clear();
  probed.clear();
}

/**
 * Which vendors are waiting for a verdict, as a stable string.
 *
 * Sorted, so the same set never produces two signatures and re-asks on a re-ordered frame. Empty
 * when nothing is outstanding, which the caller reads as "nothing to ask for".
 */
function unprobedSignature(snapshot: MachineProvidersSnapshot): string {
  return snapshot.providers
    .filter((provider) => provider.probe?.state === "unprobed")
    .map((provider) => provider.vendor)
    .sort()
    .join(",");
}

/**
 * **One machine's whole provider snapshot**, from the shared cache — the read
 * {@link useEndpointModels} was already making, given a name so other readers can have it too.
 *
 * Extracted rather than duplicated because the second reader is the new-chat provider picker, which
 * needs `MachineProvider.probe` from the very frame this hook already holds. A second hook with its
 * own cache would double the round trips and give the menu and the line under its rows two different
 * readings of one machine.
 */
export function useMachineProviders(
  machineId: string,
  enabled: boolean,
): MachineProvidersSnapshot | undefined {
  const controller = useController();
  /** The answer **and the machine it is about** — see {@link useEndpointModels}'s own note. */
  const [read, setRead] = useState<{ key: string; snapshot: MachineProvidersSnapshot | undefined } | undefined>();
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    const notify = () => setGeneration((n) => n + 1);
    listeners.add(notify);
    return () => {
      listeners.delete(notify);
    };
  }, []);

  useEffect(() => {
    if (!enabled || machineId === "") return;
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
  }, [controller, enabled, machineId, generation]);

  return read === undefined || read.key !== machineId ? undefined : read.snapshot;
}

/**
 * The same snapshot, **and a probe asked for once** when the machine has vendors it has not verified.
 *
 * # Why the picker asks rather than waiting to be told
 *
 * Because the gate it feeds refuses an unverified vendor, so a menu that only ever *read* would
 * disable every vendor on a machine nobody had probed — permanently, with no control in the menu
 * able to change it. Asking is what makes `unprobed` a state that resolves in seconds instead of a
 * lock-out. The open box asks too; between them they spend at most one turn per vendor, because the
 * daemon answers a still-valid verdict from its cache.
 *
 * Unforced, always. `force` belongs to a person pressing **Test**, and a menu opening is not that.
 *
 * The result is pushed back through {@link rememberEndpointModels}, so every other mounted picker
 * gets the verdicts without a second round trip.
 */
export function useProbedProviders(
  machineId: string,
  enabled: boolean,
): MachineProvidersSnapshot | undefined {
  const controller = useController();
  const snapshot = useMachineProviders(machineId, enabled);

  useEffect(() => {
    if (!enabled || machineId === "" || snapshot === undefined) return;
    /*
      Nothing to ask for when the daemon reports no verdicts at all: an absent `probe` on every row
      is a daemon that predates the command, and sending it one would be a request it drops and a
      client timeout for an answer that was never coming. That machine's vendors stay selectable —
      the lock-out guard — so there is nothing a probe could improve.
    */
    const signature = unprobedSignature(snapshot);
    /*
      **Nothing outstanding clears the latch**, and that is the half a signature alone does not give
      you — measured, because the first version of this test passed against a latch that could never
      re-arm and only started failing once the case walked the *whole* path.

      Comparing signatures catches "the same vendors are still waiting" (the terminating case: a
      vendor the machine cannot launch stays `unprobed` for ever and must not be asked about twice).
      It does **not** catch a set that goes away and comes back — `claude` unprobed, verified, then
      unprobed again after a credential rotates — because both asks carry the identical signature.
      A settled snapshot in between is exactly what distinguishes those two histories, so that is
      what resets it.
    */
    if (signature === "") {
      probed.delete(machineId);
      return;
    }
    // Asked for this exact set, with nothing having settled since. See `probed`.
    if (probed.get(machineId) === signature) return;
    probed.set(machineId, signature);
    void controller
      .probeMachineProviders(machineId)
      .then((fresh) => rememberEndpointModels(machineId, fresh))
      .catch(() => {
        /*
          **Un-latched on failure**, so a machine that was briefly unreachable is asked again rather
          than left unverified for the life of the window — the same bargain `answers` makes for a
          failed read, and for the same reason: a rejection is not an answer.

          Deleting rather than restoring the previous signature: whatever was there described a
          question that was never put, so the next snapshot should be free to ask it.
        */
        probed.delete(machineId);
      });
  }, [controller, enabled, machineId, snapshot]);

  return snapshot;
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
  /*
    The read is {@link useMachineProviders}' now — the same cache, the same replacement listener, the
    same "which machine is this answer about" guard, which used to live here. The vendor gate stays,
    because it is this hook's question rather than the read's: a picker with no provider chosen has
    nothing to describe, and `endpointModelsOf` needs a vendor to narrow to.
  */
  const snapshot = useMachineProviders(machineId, enabled && vendor !== undefined);
  if (vendor === undefined) return UNKNOWN;
  return endpointModelsOf(snapshot, vendor);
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
