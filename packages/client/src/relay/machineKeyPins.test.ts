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
    localMachineKeyPins("https://relay.a", storage).set("m-1", "key-first");
    const later = localMachineKeyPins("https://relay.a", storage);
    expect(later.get("m-1")).toBe("key-first");
    // First use only: a second `set` never replaces a pin, which is what a substitution would try.
    later.set("m-1", "key-second");
    expect(localMachineKeyPins("https://relay.a", storage).get("m-1")).toBe("key-first");
  });

  it("keeps each relay's pins apart", () => {
    const storage = memoryStorage();
    localMachineKeyPins("https://relay.a", storage).set("m-1", "key-a");
    expect(localMachineKeyPins("https://relay.b", storage).get("m-1")).toBeUndefined();
  });

  it("survives a storage that throws, keeping the pin for the session", () => {
    const broken = { ...memoryStorage(), getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("full"); } } as Storage;
    const pins = localMachineKeyPins("https://relay.a", broken);
    pins.set("m-1", "key-first");
    expect(pins.get("m-1")).toBe("key-first");
  });

  it("shortens a key for a sentence", () => {
    expect(keyFingerprint("ABCDEFGHIJKLMNOPQRSTUVWXYZ")).toBe("ABCDEFGHIJKL…");
  });
});
