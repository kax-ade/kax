import { describe, expect, it } from "vitest";

import {
  MAX_REMEMBERED_ROUNDS,
  loadRoundMemory,
  recallRound,
  rememberRound,
  roundSlot,
  toolRunSlot,
} from "./roundMemory.js";

describe("roundSlot / toolRunSlot", () => {
  it("keeps two sessions' rounds apart even when the round ids collide", () => {
    // Round keys come from message ids, which are minted per session - two archives can legitimately
    // hand out the same one.
    expect(roundSlot("s-1", "u1")).not.toBe(roundSlot("s-2", "u1"));
  });

  it("cannot be made to collide by a separator inside either half", () => {
    // The reason `selectionMemory` uses a separator at all: without one, ("s", "ab") and ("sa", "b")
    // are the same slot. A NUL cannot occur in a session id or a message id.
    expect(roundSlot("s", "ab")).not.toBe(roundSlot("sa", "b"));
  });

  it("keeps a tool run's slot distinct from its round's", () => {
    expect(toolRunSlot("s-1", "u1")).not.toBe(roundSlot("s-1", "u1"));
  });
});

describe("rememberRound", () => {
  it("stores a choice and reads it back", () => {
    const memory = rememberRound({}, roundSlot("s-1", "u1"), true);
    expect(recallRound(memory, roundSlot("s-1", "u1"))).toBe(true);
  });

  it("stores false, because a collapsed running round is a real choice", () => {
    const memory = rememberRound({}, roundSlot("s-1", "u1"), false);
    expect(recallRound(memory, roundSlot("s-1", "u1"))).toBe(false);
  });

  it("deletes on undefined rather than storing a tombstone", () => {
    // "Never chose" and "chose the default back" have to be one state, or the document accumulates
    // an entry per round anybody ever clicked. This is also how the auto-collapse prunes itself.
    const chosen = rememberRound({}, roundSlot("s-1", "u1"), true);
    const cleared = rememberRound(chosen, roundSlot("s-1", "u1"), undefined);
    expect(recallRound(cleared, roundSlot("s-1", "u1"))).toBeUndefined();
    expect(Object.keys(cleared)).toEqual([]);
  });

  it("does not mutate the record it was given", () => {
    const before = rememberRound({}, roundSlot("s-1", "u1"), true);
    rememberRound(before, roundSlot("s-1", "u2"), true);
    expect(Object.keys(before)).toEqual([roundSlot("s-1", "u1")]);
  });

  it("returns the same record when withdrawing a choice that was never made", () => {
    // The store's no-op guard is `next === current`, so this identity is a contract rather than an
    // optimisation: without it, every ended round would rewrite the settings document on every render.
    const memory = { [roundSlot("s-1", "u1")]: true };
    expect(rememberRound(memory, roundSlot("s-1", "u2"), undefined)).toBe(memory);
  });

  it("returns the same record when re-writing the choice already at the front of the recency order", () => {
    const memory = rememberRound({}, roundSlot("s-1", "u1"), true);
    expect(rememberRound(memory, roundSlot("s-1", "u1"), true)).toBe(memory);
  });

  it("still allocates when the same choice needs its recency refreshed", () => {
    // Held value unchanged, position not: this write has to move the slot to the back.
    let memory = rememberRound({}, roundSlot("s-1", "old"), true);
    memory = rememberRound(memory, roundSlot("s-1", "new"), true);
    const refreshed = rememberRound(memory, roundSlot("s-1", "old"), true);
    expect(refreshed).not.toBe(memory);
    expect(Object.keys(refreshed).at(-1)).toBe(roundSlot("s-1", "old"));
  });

  it("evicts the least recently written once the cap is reached", () => {
    let memory = {};
    for (let i = 0; i < MAX_REMEMBERED_ROUNDS + 5; i += 1) {
      memory = rememberRound(memory, roundSlot("s-1", `u${i}`), true);
    }
    expect(Object.keys(memory)).toHaveLength(MAX_REMEMBERED_ROUNDS);
    expect(recallRound(memory, roundSlot("s-1", "u0"))).toBeUndefined();
    expect(recallRound(memory, roundSlot("s-1", `u${MAX_REMEMBERED_ROUNDS + 4}`))).toBe(true);
  });

  it("re-writing an existing slot refreshes its recency rather than leaving it at the front", () => {
    // Without the delete-before-set, a round the reader keeps toggling would be evicted by rounds
    // they opened once. `selectionMemory`'s `write` records the same hazard.
    let memory = rememberRound({}, roundSlot("s-1", "old"), true);
    for (let i = 0; i < MAX_REMEMBERED_ROUNDS - 1; i += 1) {
      memory = rememberRound(memory, roundSlot("s-1", `u${i}`), true);
    }
    memory = rememberRound(memory, roundSlot("s-1", "old"), false);
    memory = rememberRound(memory, roundSlot("s-1", "fresh"), true);
    expect(recallRound(memory, roundSlot("s-1", "old"))).toBe(false);
  });
});

describe("loadRoundMemory", () => {
  it("keeps only boolean entries", () => {
    expect(loadRoundMemory({ a: true, b: false, c: "yes", d: 1, e: null })).toEqual({ a: true, b: false });
  });

  it("is empty for anything that is not a plain object", () => {
    // This document is hand-editable and older launches wrote versions that knew nothing of it.
    expect(loadRoundMemory(undefined)).toEqual({});
    expect(loadRoundMemory(null)).toEqual({});
    expect(loadRoundMemory([true])).toEqual({});
    expect(loadRoundMemory("true")).toEqual({});
  });

  it("trims a document that has grown past the cap on the way in", () => {
    const oversized: Record<string, boolean> = {};
    for (let i = 0; i < MAX_REMEMBERED_ROUNDS + 10; i += 1) oversized[`k${i}`] = true;
    expect(Object.keys(loadRoundMemory(oversized))).toHaveLength(MAX_REMEMBERED_ROUNDS);
  });
});
