import { describe, expect, it } from "vitest";
import { SessionKeyStore } from "./key-store.js";

describe("SessionKeyStore", () => {
  it("creates a key on first ensure and returns the same one on repeat", () => {
    const s = new SessionKeyStore();
    const k1 = s.ensure("S1");
    expect(s.ensure("S1")).toBe(k1);
    expect(s.get("S1")).toBe(k1);
  });

  it("returns undefined for an unknown session", () => {
    const s = new SessionKeyStore();
    expect(s.get("missing")).toBeUndefined();
  });

  it("accepts set when key is unknown and is idempotent on equal value", () => {
    const s = new SessionKeyStore();
    s.set("S1", "K");
    expect(s.get("S1")).toBe("K");
    s.set("S1", "K");
    expect(() => s.set("S1", "OTHER")).toThrow();
  });

  it("replaces an existing key only through rotate", () => {
    const s = new SessionKeyStore();
    s.set("S1", "K1");

    s.rotate("S1", "K2");

    expect(s.get("S1")).toBe("K2");
    expect(() => s.set("S1", "K3")).toThrow();
  });

  it("drops a key on end and entries snapshot reflects state", () => {
    const s = new SessionKeyStore();
    s.ensure("A");
    s.ensure("B");
    expect(s.entries().map(([id]) => id).sort()).toEqual(["A", "B"]);
    s.drop("A");
    expect(s.entries().map(([id]) => id)).toEqual(["B"]);
  });
});
