import { describe, expect, it } from "vitest";
import { keyFingerprint, localMachineKeyPins } from "./machineKeyPins.js";

/** A `Storage` over a map, which is all the store needs. */
function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => { values.set(key, value); },
  };
}

// Issue #876: the pins that make a machine's key trust-on-first-use across launches.
describe("localMachineKeyPins", () => {
  it("keeps the first key it is given, across stores over the same storage", () => {
    const storage = memoryStorage();
    expect(localMachineKeyPins("https://relay.a", storage).trust("m-1", "key-first")).toBe("key-first");
    const later = localMachineKeyPins("https://relay.a", storage);
    expect(later.get("m-1")).toBe("key-first");
    // First use only: a later `trust` never replaces a pin, and answers the one that holds.
    expect(later.trust("m-1", "key-second")).toBe("key-first");
    expect(localMachineKeyPins("https://relay.a", storage).get("m-1")).toBe("key-first");
  });

  it("keeps each relay's pins apart", () => {
    const storage = memoryStorage();
    localMachineKeyPins("https://relay.a", storage).trust("m-1", "key-a");
    expect(localMachineKeyPins("https://relay.b", storage).get("m-1")).toBeUndefined();
  });

  it("survives a storage that throws, keeping the pin for the session", () => {
    const broken = { ...memoryStorage(), getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("full"); } } as Storage;
    const pins = localMachineKeyPins("https://relay.a", broken);
    expect(pins.trust("m-1", "key-first")).toBe("key-first");
    expect(pins.get("m-1")).toBe("key-first");
  });

  it("answers the pin another tab wrote between this one's read and its write", () => {
    const storage = memoryStorage();
    const mine = localMachineKeyPins("https://relay.a", storage);
    expect(mine.get("m-1")).toBeUndefined();
    localMachineKeyPins("https://relay.a", storage).trust("m-1", "key-other-tab");
    expect(mine.trust("m-1", "key-mine")).toBe("key-other-tab");
  });

  it("hands every client of one relay the same store, so a memory-only pin still binds", () => {
    expect(localMachineKeyPins("https://relay.shared")).toBe(localMachineKeyPins("https://relay.shared"));
    expect(localMachineKeyPins("https://relay.shared")).not.toBe(localMachineKeyPins("https://relay.other"));
  });

  it("shortens a key for a sentence", () => {
    expect(keyFingerprint("ABCDEFGHIJKLMNOPQRSTUVWXYZ")).toBe("ABCDEFGHIJKL…");
  });
});
