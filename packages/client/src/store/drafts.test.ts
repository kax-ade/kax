import { describe, expect, it } from "vitest";
import {
  MAX_DRAFTS,
  MAX_DRAFT_TEXT,
  clearDraft,
  draftIsDurable,
  draftIsSpawnable,
  durableDrafts,
  emptyDrafts,
  loadDrafts,
  putDraft,
} from "./drafts.js";

describe("putDraft", () => {
  it("creates a draft and merges later patches into it", () => {
    let drafts = putDraft(emptyDrafts(), "m-1", { path: "C:/work/cadre" });
    drafts = putDraft(drafts, "m-1", { vendor: "claude" });
    expect(drafts["m-1"]).toEqual({ machineId: "m-1", path: "C:/work/cadre", vendor: "claude" });
  });

  it("caps stored text", () => {
    const drafts = putDraft(emptyDrafts(), "m-1", { text: "x".repeat(MAX_DRAFT_TEXT + 500) });
    expect(drafts["m-1"].text).toHaveLength(MAX_DRAFT_TEXT);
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

  it("caps text and entry count on the way in", () => {
    const stored: Record<string, unknown> = {};
    for (let i = 0; i < MAX_DRAFTS + 5; i += 1) stored[`m-${i}`] = { path: `/p/${i}` };
    stored["m-0"] = { text: "y".repeat(MAX_DRAFT_TEXT + 10) };
    const loaded = loadDrafts(stored);
    expect(Object.keys(loaded)).toHaveLength(MAX_DRAFTS);
    expect(loaded["m-0"]).toBeUndefined();
  });
});

/**
 * The folder is what makes a new chat a thing rather than a pane. Everything here is that one rule,
 * seen from the two sides that enforce it: what survives being written down, and what survives its
 * tab being closed.
 */
describe("draftIsDurable", () => {
  it("is the folder, and only the folder", () => {
    expect(draftIsDurable({ machineId: "m-1", path: "C:/work/cadre" })).toBe(true);
    expect(draftIsDurable({ machineId: "m-1" })).toBe(false);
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

