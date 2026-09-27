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

/**
 * One store per relay for the app's lifetime, so every client of that relay shares one in-memory
 * copy of its pins: when the storage cannot be written, a pin established by one connection still
 * binds the next rather than living only in the store that happened to make it.
 */
const shared = new Map<string, MachineKeyPinStore>();

/** A pin store over `storage` (default: `localStorage`) for machines behind `relayUrl`. */
export function localMachineKeyPins(relayUrl: string, storage?: Storage): MachineKeyPinStore {
  if (storage !== undefined) return createPinStore(relayUrl, storage);
  let store = shared.get(relayUrl);
  if (store === undefined) {
    store = createPinStore(relayUrl, typeof localStorage === "undefined" ? undefined : localStorage);
    shared.set(relayUrl, store);
  }
  return store;
}

function createPinStore(relayUrl: string, backing: Storage | undefined): MachineKeyPinStore {
  const memory = new Map<string, string>();
  const store: MachineKeyPinStore = {
    get(machineId) {
      const stored = backing === undefined ? undefined : read(backing)[relayUrl]?.[machineId];
      return typeof stored === "string" ? stored : memory.get(machineId);
    },
    trust(machineId, publicKey) {
      const existing = store.get(machineId);
      if (existing !== undefined) return existing;
      memory.set(machineId, publicKey);
      if (backing === undefined) return publicKey;
      try {
        // Read again right before the write: another tab may have pinned since `get` above. The
        // webview's storage is synchronous and single-threaded per origin, so nothing lands between
        // this read and the write below.
        const pins = read(backing);
        const forRelay = pins[relayUrl] ?? {};
        const raced = forRelay[machineId];
        if (typeof raced === "string") {
          memory.set(machineId, raced);
          return raced;
        }
        pins[relayUrl] = { ...forRelay, [machineId]: publicKey };
        backing.setItem(STORAGE_KEY, JSON.stringify(pins));
      } catch { /* a full or unavailable storage keeps the in-memory pin for this session */ }
      return publicKey;
    },
  };
  return store;
}

/** Shorten a base64 key for a sentence a person reads. */
export function keyFingerprint(publicKey: string): string {
  return publicKey.length <= 12 ? publicKey : `${publicKey.slice(0, 12)}…`;
}
