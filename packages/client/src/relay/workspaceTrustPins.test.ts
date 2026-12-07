import { describe, expect, it } from "vitest";
import { localWorkspaceTrustPins } from "./workspaceTrustPins.js";

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(key) { return map.get(key) ?? null; },
    key(i) { return [...map.keys()][i] ?? null; },
    removeItem(key) { map.delete(key); },
    setItem(key, value) { map.set(key, value); },
  };
}

describe("localWorkspaceTrustPins (#981)", () => {
  it("pins private workspaces permanently and flags relay-reported downgrades", () => {
    const storage = memoryStorage();
    const pins = localWorkspaceTrustPins("https://relay.example/", storage);

    expect(pins.resolve("ws-trusted", "trusted")).toEqual({ mode: "trusted", downgraded: false });
    expect(pins.isPinnedPrivate("ws-trusted")).toBe(false);

    expect(pins.resolve("ws-priv", "private")).toEqual({ mode: "private", downgraded: false });
    expect(pins.isPinnedPrivate("ws-priv")).toBe(true);

    // Reloading from a fresh store instance preserves the pin across launches and rejects downgrade.
    const reloaded = localWorkspaceTrustPins("https://relay.example", storage);
    expect(reloaded.resolve("ws-priv", "trusted")).toEqual({ mode: "private", downgraded: true });
    expect(reloaded.resolve("ws-priv", undefined)).toEqual({ mode: "private", downgraded: true });
    expect(reloaded.resolve("ws-priv", "private")).toEqual({ mode: "private", downgraded: false });
  });
});
