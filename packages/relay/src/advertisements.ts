import type { MachineCapability, MachineInfo, Vendor } from "@cadre/protocol";

/**
 * What one machine's uplink last said it can run — the relay's in-memory copy of `uplink.hello`.
 *
 * **Why both fields, rather than only `capabilities`.** The relay is the hop between a daemon and a
 * client on another network, so anything a spawn surface needs to ask about a machine has to survive
 * it. `capabilities` answers "can that machine run claude?"; `adapters` answers "can it run claude
 * *in a terminal*?" — and those differ per machine, not merely per vendor: a daemon whose `node-pty`
 * failed to load registers no PTY adapter and is indistinguishable from a healthy one in a
 * `Vendor[]`. Holding only the vendor list here meant every relay-attached client saw `adapters`
 * absent and fell back to a client-side constant, which is exactly the guess the field exists to
 * remove.
 *
 * **`adapters` is optional and the distinction is load-bearing** (see protocol's `MachineCapability`):
 *
 * - **absent** — this uplink never advertised modes (an older daemon, or an embedder with no
 *   registry to ask). A client must fall back to what it assumed before, *not* conclude the machine
 *   can execute nothing;
 * - **present and empty** — a real statement: this daemon advertises adapters and has none.
 *
 * So the relay must never substitute `[]` for a missing advertisement. `uplink.hello` omits the key
 * when it has nothing to say, and this cache carries that silence through unchanged.
 */
export interface MachineAdvertisement {
  capabilities: Vendor[];
  adapters?: MachineCapability[];
}

/** machineId -> what its uplink advertised. Maintained by the live layer, read by `GET /machines`. */
export type MachineAdvertisements = Map<string, MachineAdvertisement>;

/**
 * The one `MachineInfo` builder, shared by the REST list and the registry broadcast.
 *
 * Both used to build the object inline, which is how they came to disagree in the first place —
 * two literals with the same five keys drift the moment a sixth is added to one of them. `online`
 * stays a parameter because it is the one field the two callers genuinely answer differently: the
 * live layer emits `registry.machine.online` from the socket that just connected, while `/machines`
 * reads the shared `online` set.
 */
export function toMachineInfo(
  machine: { id: string; name: string; lastSeenAt: number },
  advertisements: MachineAdvertisements,
  online: boolean,
): MachineInfo {
  const advertised = advertisements.get(machine.id);
  return {
    machineId: machine.id,
    name: machine.name,
    online,
    lastSeenAt: new Date(machine.lastSeenAt).toISOString(),
    capabilities: advertised?.capabilities ?? [],
    // Spread, never `adapters: advertised?.adapters`: an explicit `undefined` key is still a key, and
    // `JSON.stringify` drops it while a structured-clone transport keeps it. Omitting it outright is
    // the only spelling that means "not advertised" identically on both.
    ...(advertised?.adapters === undefined ? {} : { adapters: advertised.adapters }),
  };
}
