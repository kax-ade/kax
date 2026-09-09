/**
 * The ask behind the new-chat provider gate, and the one property that makes the gate safe to
 * enable at all: **it re-arms**.
 *
 * The gate refuses a vendor whose verdict is `unprobed`, so whatever asks for verdicts is load
 * bearing in a way an ordinary read is not. A latch that never cleared would leave a vendor
 * permanently unselectable the moment a credential change put it back to `unprobed` — the lock-out
 * the whole design is arranged to avoid, reached by the one path that looks like an optimisation.
 * An independent review found exactly that in the first version.
 */

import { render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineProvider, ProviderProbe, Vendor } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller, MachineProvidersSnapshot } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import {
  rememberEndpointModels,
  resetEndpointModelsCache,
  useProbedProviders,
} from "./useEndpointModels.js";

function provider(vendor: Vendor, probe?: ProviderProbe): MachineProvider {
  return { vendor, mode: "cli", profiles: [], ...(probe === undefined ? {} : { probe }) } as MachineProvider;
}

function snapshot(providers: MachineProvider[]): MachineProvidersSnapshot {
  return {
    providers,
    models: [],
    harvest: undefined,
    modelVersions: undefined,
    providerVersions: undefined,
    modelDefaults: undefined,
  };
}

function Probe({ machineId }: { machineId: string }) {
  useProbedProviders(machineId, true);
  return null;
}

function mount(controller: Partial<Controller>, machineId = "m1") {
  return render(
    <AppProvider value={{ store: createSessionStore(), controller: controller as Controller }}>
      <Probe machineId={machineId} />
    </AppProvider>,
  );
}

beforeEach(() => resetEndpointModelsCache());
afterEach(() => resetEndpointModelsCache());

describe("useProbedProviders", () => {
  it("asks once for a machine with an unprobed vendor, and not again for the same answer", async () => {
    /*
      **A fresh object per call, deliberately.** The daemon sends a new frame every time, so the
      effect's `snapshot` dependency really does change on each answer — and the answer here is fed
      straight back through `rememberEndpointModels`, which is what would drive an unlatched hook
      into an endless request loop.

      Returning one shared object instead makes this case pass with the latch *removed*, because
      React never re-runs the effect at all. That is what the first version of this test did, and
      it is why the mutation check found it proving nothing.
    */
    const outstanding = () => snapshot([provider("claude", { state: "unprobed", route: "cli" })]);
    const readMachineProviders = vi.fn(async () => outstanding());
    // Still unprobed afterwards, which is the terminating case: a vendor the machine cannot launch
    // is never probed, so an answer that changes nothing must not produce a second ask.
    const probeMachineProviders = vi.fn(async () => outstanding());
    mount({ readMachineProviders, probeMachineProviders });

    await waitFor(() => expect(probeMachineProviders).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(probeMachineProviders).toHaveBeenCalledTimes(1);
  });

  it("asks nothing of a daemon that reports no verdicts at all", async () => {
    // An absent `probe` on every row is a daemon older than the command. Sending it one would be a
    // request it drops and a client deadline for an answer that was never coming — and its vendors
    // stay selectable anyway, so there is nothing a probe could improve.
    const readMachineProviders = vi.fn(async () => snapshot([provider("claude")]));
    const probeMachineProviders = vi.fn(async () => snapshot([provider("claude")]));
    mount({ readMachineProviders, probeMachineProviders });

    await waitFor(() => expect(readMachineProviders).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(probeMachineProviders).not.toHaveBeenCalled();
  });

  /**
   * **The lock-out this file exists for.** A vendor that has been verified and then loses its
   * verdict — a credential rotated, an endpoint changed, the CLI upgraded — comes back as
   * `unprobed`, and the picker will refuse it until something asks again. A latch keyed on the
   * machine alone never would.
   */
  it("asks again when a vendor loses its verdict", async () => {
    const outstanding = snapshot([provider("claude", { state: "unprobed", route: "cli" })]);
    const verified = snapshot([provider("claude", { state: "pass", route: "cli" })]);
    const readMachineProviders = vi.fn(async () => outstanding);
    // The ask succeeds and the vendor is verified — which is what **latches** this machine. A
    // boolean latch is indistinguishable from a signature one until this point; everything after it
    // is what tells them apart.
    const probeMachineProviders = vi.fn(async () => verified);
    mount({ readMachineProviders, probeMachineProviders });
    await waitFor(() => expect(probeMachineProviders).toHaveBeenCalledTimes(1));

    // A credential rotates under it: the daemon's cache key moves, the verdict goes, and the picker
    // is now refusing this vendor. Something has to ask again — with a latch keyed on the machine
    // alone, nothing ever does, and the vendor is unselectable for the life of the window.
    rememberEndpointModels("m1", outstanding);
    await waitFor(() => expect(probeMachineProviders).toHaveBeenCalledTimes(2));
  });

  /** A rejection is not an answer, so it must not latch. */
  it("asks again after a failed request rather than giving up for the session", async () => {
    const outstanding = snapshot([provider("claude", { state: "unprobed", route: "cli" })]);
    const readMachineProviders = vi.fn(async () => outstanding);
    const probeMachineProviders = vi
      .fn<[string, unknown?], Promise<MachineProvidersSnapshot>>()
      .mockRejectedValueOnce(new Error("no connection to this machine"))
      .mockResolvedValue(outstanding);
    const view = mount({ readMachineProviders, probeMachineProviders });

    await waitFor(() => expect(probeMachineProviders).toHaveBeenCalledTimes(1));
    view.unmount();

    // A second window, or the same one reopened. Without the un-latching this would ask nothing and
    // the vendor would stay unselectable for as long as the app was open.
    mount({ readMachineProviders, probeMachineProviders });
    await waitFor(() => expect(probeMachineProviders).toHaveBeenCalledTimes(2));
  });
});
