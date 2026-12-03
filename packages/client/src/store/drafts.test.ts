import { describe, expect, it } from "vitest";
import {
  MAX_DRAFTS,
  MAX_DRAFT_TEXT,
  clearDraft,
  draftIsDurable,
  draftIsSpawnable,
  draftTextOverflows,
  durableDrafts,
  emptyDrafts,
  loadDrafts,
  persistableDrafts,
  putDraft,
} from "./drafts.js";

describe("putDraft", () => {
  it("creates a draft and merges later patches into it", () => {
    let drafts = putDraft(emptyDrafts(), "m-1", { path: "C:/work/cadre" });
    drafts = putDraft(drafts, "m-1", { vendor: "claude" });
    expect(drafts["m-1"]).toEqual({ machineId: "m-1", path: "C:/work/cadre", vendor: "claude" });
  });

  /**
   * **The live value is never cut** (#438).
   *
   * The composer is a controlled textarea reading this very string, so a slice here was a slice of
   * what the person was looking at: a 20 KB paste snapped back to 8 KiB with nothing on screen
   * saying so, and `send` then delivered the short version. The cap it enforced is a *persistence*
   * cap and now lives at the persistence boundary -- see {@link persistableDrafts}.
   */
  it("keeps text longer than the persist cap whole", () => {
    const typed = "x".repeat(MAX_DRAFT_TEXT + 500);
    const drafts = putDraft(emptyDrafts(), "m-1", { text: typed });
    expect(drafts["m-1"].text).toBe(typed);
  });

  it("evicts the least recently written machine, not the first seen", () => {
    let drafts = emptyDrafts();
    for (let i = 0; i < MAX_DRAFTS; i += 1) drafts = putDraft(drafts, `m-${i}`, { path: `/p/${i}` });
    // Touch the oldest so it is now the *most* recently written.
    drafts = putDraft(drafts, "m-0", { vendor: "codex" });
    drafts = putDraft(drafts, "overflow", { path: "/p/new" });

    expect(Object.keys(drafts)).toHaveLength(MAX_DRAFTS);
    expect(drafts["m-0"]).toBeDefined();
    // `m-1` was the least recently written once `m-0` was touched.
    expect(drafts["m-1"]).toBeUndefined();
  });

  it("does not mutate the map it is given", () => {
    const before = putDraft(emptyDrafts(), "m-1", { path: "/a" });
    const after = putDraft(before, "m-2", { path: "/b" });
    expect(Object.keys(before)).toEqual(["m-1"]);
    expect(Object.keys(after)).toEqual(["m-1", "m-2"]);
  });
});

describe("clearDraft", () => {
  it("removes one machine's draft", () => {
    const drafts = putDraft(putDraft(emptyDrafts(), "m-1", {}), "m-2", {});
    expect(Object.keys(clearDraft(drafts, "m-1"))).toEqual(["m-2"]);
  });

  it("returns the same map when there is nothing to clear", () => {
    const drafts = putDraft(emptyDrafts(), "m-1", {});
    // Identity, so the store setter can skip a write and a `saveSettings` round trip.
    expect(clearDraft(drafts, "absent")).toBe(drafts);
  });
});

describe("draftIsSpawnable", () => {
  it("requires path, vendor and model but not text", () => {
    expect(draftIsSpawnable(undefined)).toBe(false);
    expect(draftIsSpawnable({ machineId: "m-1", path: "/a", vendor: "claude" })).toBe(false);
    expect(draftIsSpawnable({ machineId: "m-1", path: "/a", vendor: "claude", model: "default" })).toBe(true);
  });
});

describe("loadDrafts", () => {
  it("returns an empty map for anything that is not an object", () => {
    for (const value of [null, undefined, "x", 7, []]) expect(loadDrafts(value)).toEqual({});
  });

  it("keeps the good entries and drops the bad ones", () => {
    const loaded = loadDrafts({
      "m-1": { path: "/a", vendor: "claude", model: "default", runIn: "worktree.new", text: "hi" },
      "m-2": "not an object",
      "m-3": { path: 42 },
    });
    expect(loaded["m-1"]).toEqual({
      machineId: "m-1",
      path: "/a",
      vendor: "claude",
      model: "default",
      runIn: "worktree.new",
      text: "hi",
    });
    expect(loaded["m-2"]).toBeUndefined();
    // A bad field costs the field, not the entry: the machine id is still a draft we know about.
    expect(loaded["m-3"]).toEqual({ machineId: "m-3" });
  });

  it("keeps a vendor it cannot name", () => {
    // Written by a newer build. Switching the user silently to claude would be worse than showing a
    // selection we do not recognise.
    const loaded = loadDrafts({ "m-1": { vendor: "some-future-vendor" } });
    expect(loaded["m-1"].vendor).toBe("some-future-vendor");
  });

  it("restores an older draft without a permission mode", () => {
    expect(loadDrafts({ "m-1": { path: "/a", text: "keep me" } })["m-1"]).toStrictEqual({
      machineId: "m-1",
      path: "/a",
      text: "keep me",
    });
  });

  it.each(["", 42, null, { mode: "bypass" }])("ignores a malformed permission mode: %j", (permissionMode) => {
    expect(loadDrafts({ "m-1": { path: "/a", text: "keep me", permissionMode } })["m-1"]).toStrictEqual({
      machineId: "m-1",
      path: "/a",
      text: "keep me",
    });
  });

  it("keeps a permission mode added by a newer build", () => {
    const loaded = loadDrafts({ "m-1": { path: "/a", permissionMode: "future-mode" } });
    expect(loaded["m-1"].permissionMode).toBe("future-mode");
  });

  it("caps the entry count on the way in", () => {
    const stored: Record<string, unknown> = {};
    for (let i = 0; i < MAX_DRAFTS + 5; i += 1) stored[`m-${i}`] = { path: `/p/${i}` };
    const loaded = loadDrafts(stored);
    expect(Object.keys(loaded)).toHaveLength(MAX_DRAFTS);
    expect(loaded["m-0"]).toBeUndefined();
  });

  /**
   * **Rehydration does not cut** (#438), which is what makes the cap safe to change in either
   * direction.
   *
   * A draft written by a build whose cap was larger -- or smaller, and then grown -- comes back
   * exactly as it was stored. Slicing here would have made *this* build the one that lost the tail,
   * one launch after the build that saved it kept it, and the loss would look like a crash rather
   * than a rule. Nothing downstream cares how long the string is, so there is nothing to protect.
   */
  it("keeps a stored text longer than the cap, so a newer build's draft is not eaten", () => {
    const written = "y".repeat(MAX_DRAFT_TEXT * 2);
    const loaded = loadDrafts({ "m-1": { path: "/a", text: written } });
    expect(loaded["m-1"].text).toBe(written);
  });
});

/**
 * The one place a draft is still shortened, and the one the composer has a sentence for (#438).
 *
 * The settings document is rewritten whole on every write, so what goes *into* it is bounded. What
 * the person is typing is not, and `draftTextOverflows` is what the composer asks so the difference
 * is announced rather than discovered at the next launch.
 */
describe("persistableDrafts", () => {
  it("caps the text it writes down", () => {
    const drafts = putDraft(emptyDrafts(), "m-1", { path: "/a", text: "x".repeat(MAX_DRAFT_TEXT + 500) });
    expect(persistableDrafts(drafts)["m-1"].text).toHaveLength(MAX_DRAFT_TEXT);
    // And the live value it was taken from is untouched: the map is copied, never edited in place.
    expect(drafts["m-1"].text).toHaveLength(MAX_DRAFT_TEXT + 500);
  });

  it("drops the drafts that have no folder, exactly as durableDrafts does", () => {
    let drafts = putDraft(emptyDrafts(), "m-1", { path: "/a", text: "keep me" });
    drafts = putDraft(drafts, "m-2", { text: "typed, but nowhere to run" });
    expect(Object.keys(persistableDrafts(drafts))).toEqual(["m-1"]);
  });

  it("leaves a draft that fits exactly as it was", () => {
    const drafts = putDraft(emptyDrafts(), "m-1", { path: "/a", vendor: "codex", text: "short" });
    expect(persistableDrafts(drafts)["m-1"]).toBe(drafts["m-1"]);
  });
});

describe("draftTextOverflows", () => {
  it("is false at the cap and true one character past it", () => {
    expect(draftTextOverflows("x".repeat(MAX_DRAFT_TEXT))).toBe(false);
    expect(draftTextOverflows("x".repeat(MAX_DRAFT_TEXT + 1))).toBe(true);
  });
});

/**
 * The folder is what makes a new chat a thing rather than a pane. Everything here is that one rule,
 * seen from the two sides that enforce it: what survives being written down, and what survives its
 * tab being closed.
 */
describe("draftIsDurable", () => {
  it("keeps a draft once a folder is chosen", () => {
    expect(draftIsDurable({ machineId: "m-1", path: "C:/work/cadre" })).toBe(true);
    expect(draftIsDurable({ machineId: "m-1" })).toBe(false);
  });

  it("round-trips an explicitly cleared location and its draft text", () => {
    const draft = { machineId: "m-1", locationCleared: true as const, text: "keep this" };
    const persisted = JSON.parse(JSON.stringify(persistableDrafts({ "m-1": draft })));
    expect(durableDrafts(loadDrafts(persisted))).toEqual({ "m-1": draft });
  });

  /**
   * Text is deliberately not enough. It would make a stray keystroke durable and leave a row under
   * the machine that cannot say where it would run.
   */
  it("is not text, however much of it there is", () => {
    expect(draftIsDurable({ machineId: "m-1", vendor: "claude", model: "default", text: "hello" }))
      .toBe(false);
  });

  it("has nothing to say about a draft that is not there", () => {
    expect(draftIsDurable(undefined)).toBe(false);
  });
});

describe("durableDrafts", () => {
  it("keeps the ones with a folder and drops the rest", () => {
    let drafts = putDraft(emptyDrafts(), "m-1", { path: "C:/work/cadre", text: "keep me" });
    drafts = putDraft(drafts, "m-2", { text: "typed, but nowhere to run" });
    drafts = putDraft(drafts, "m-3", { path: "/home/me/api" });
    expect(Object.keys(durableDrafts(drafts))).toEqual(["m-1", "m-3"]);
  });

  it("leaves the kept entries exactly as they were", () => {
    const drafts = putDraft(emptyDrafts(), "m-1", { path: "C:/work/cadre", vendor: "codex" });
    expect(durableDrafts(drafts)["m-1"]).toEqual(drafts["m-1"]);
  });

  it("answers an empty map for an empty one", () => {
    expect(durableDrafts(emptyDrafts())).toEqual({});
  });
});

