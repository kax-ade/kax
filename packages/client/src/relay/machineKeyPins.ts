/**
 * Trust-on-first-use pins for the machines this app talks to over a relay (issue #876).
 *
 * `KeyGrant.senderPublicKey` is asserted by the relay and by nothing else, so a client that believes
 * it on every grant lets a relay that wanted to read what it forwards substitute its own keypair:
 * the app would unbox a key the relay chose and seal everything to it. The transport enforces a pin
 * when it has one; this is where the pins live between launches, keyed by relay URL, so that a key
 * seen once is the key expected from then on.
 *
 * `localStorage`, which the webview keeps across launches and a browser tab keeps per origin.
 * Losing it -- a cleared profile -- costs the pins and nothing else: the next connect trusts on
 * first use again, which is exactly where a fresh install starts. Every read and write tolerates a
 * storage that throws or is absent, for the same reason: pinning is a defence, not a precondition
 * for connecting.
 */
import type { MachineKeyPinStore } from "@cadre/transport/client";

const STORAGE_KEY = "cadre.machineKeyPins.v1";

type Pins = Record<string, Record<string, string>>;

function read(storage: Storage): Pins {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(STORAGE_KEY) ?? "{}");
    return parsed !== null && typeof parsed === "object" ? (parsed as Pins) : {};
  } catch {
    return {};
  }
}

/** A pin store over `storage` (default: `localStorage`) for machines behind `relayUrl`. */
export function localMachineKeyPins(relayUrl: string, storage?: Storage): MachineKeyPinStore {
  const backing = storage ?? (typeof localStorage === "undefined" ? undefined : localStorage);
  const memory = new Map<string, string>();
  return {
    get(machineId) {
      const stored = backing === undefined ? undefined : read(backing)[relayUrl]?.[machineId];
      return typeof stored === "string" ? stored : memory.get(machineId);
    },
    set(machineId, publicKey) {
      memory.set(machineId, publicKey);
      if (backing === undefined) return;
      try {
        const pins = read(backing);
        const forRelay = pins[relayUrl] ?? {};
        // First use only: an existing pin is never overwritten from here.
        if (typeof forRelay[machineId] === "string") return;
        pins[relayUrl] = { ...forRelay, [machineId]: publicKey };
        backing.setItem(STORAGE_KEY, JSON.stringify(pins));
      } catch { /* a full or unavailable storage keeps the in-memory pin for this session */ }
    },
  };
}

/** Shorten a base64 key for a sentence a person reads. */
export function keyFingerprint(publicKey: string): string {
  return publicKey.length <= 12 ? publicKey : `${publicKey.slice(0, 12)}…`;
}
