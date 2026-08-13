import { beforeEach, describe, expect, it } from "vitest";
import {
  loadLayoutBucket,
  saveLayoutBucket,
  resolveLayout,
  LAYOUTS_STORAGE_KEY,
  type LayoutBucket,
} from "./layoutBuckets.js";
import { LAYOUT_SNAPSHOT_VERSION, type LayoutSnapshot } from "../workbench/layoutSnapshot.js";

const snap = (marker: string): LayoutSnapshot => ({
  v: LAYOUT_SNAPSHOT_VERSION,
  savedAt: "2026-08-13T00:00:00.000Z",
  viewport: { w: 800, h: 600 },
  geometry: { orientation: "horizontal", nodes: [{ fraction: 1 }] },
  maximizedGroup: null,
  groups: [{ tabs: [{ kind: "file", machineId: "m", path: `/${marker}.ts`, pinned: false }], active: 0 }],
  activeGroup: 0,
  latent: [],
});

const bucket = (marker: string, baseUpdatedAt: string | null, noUpload = false): LayoutBucket => ({
  snapshot: snap(marker),
  baseUpdatedAt,
  ...(noUpload ? { noUpload: true } : {}),
});

beforeEach(() => localStorage.clear());

describe("layout buckets", () => {
  it("round-trips a bucket per (contextId, projectKey)", () => {
    saveLayoutBucket("local", "cwd:/repo", bucket("a", null));
    saveLayoutBucket("https://relay", "org:p1", bucket("b", "2026-08-13T01:00:00.000Z"));
    expect(loadLayoutBucket("local", "cwd:/repo")?.snapshot.groups[0]?.tabs[0]).toMatchObject({ path: "/a.ts" });
    expect(loadLayoutBucket("https://relay", "org:p1")?.baseUpdatedAt).toBe("2026-08-13T01:00:00.000Z");
    expect(loadLayoutBucket("local", "org:p1")).toBeUndefined();
  });

  it("survives corrupt storage without throwing", () => {
    localStorage.setItem(LAYOUTS_STORAGE_KEY, "{not json");
    expect(loadLayoutBucket("local", "k")).toBeUndefined();
    saveLayoutBucket("local", "k", bucket("x", null)); // recovers by rewriting
    expect(loadLayoutBucket("local", "k")).toBeDefined();
  });

  it("drops a stored snapshot that no longer validates", () => {
    saveLayoutBucket("local", "k", bucket("x", null));
    const raw = JSON.parse(localStorage.getItem(LAYOUTS_STORAGE_KEY)!);
    raw.contexts.local.k.snapshot.v = 999_999; // simulate hand-editing / future build
    localStorage.setItem(LAYOUTS_STORAGE_KEY, JSON.stringify(raw));
    expect(loadLayoutBucket("local", "k")).toBeUndefined();
  });

  it("heals corrupted context values (primitive instead of object) on save", () => {
    // Seed exactly the corrupted shape: context value is a primitive string
    localStorage.setItem(LAYOUTS_STORAGE_KEY, JSON.stringify({ v: 1, contexts: { local: "garbage" } }));
    // This should NOT throw; it heals by replacing the corrupt value
    expect(() => saveLayoutBucket("local", "k", bucket("x", null))).not.toThrow();
    // Verify the bucket is now loadable
    expect(loadLayoutBucket("local", "k")).toBeDefined();
  });

  it("round-trips noUpload flag", () => {
    saveLayoutBucket("local", "k", bucket("x", null, true)); // noUpload: true
    const loaded = loadLayoutBucket("local", "k");
    expect(loaded?.noUpload).toBe(true);
  });
});

describe("resolveLayout — lineage, never clocks (spec §4, Codex F5)", () => {
  const T1 = "2026-08-13T01:00:00.000Z";
  const T2 = "2026-08-13T02:00:00.000Z";

  it("clean when neither exists", () => {
    expect(resolveLayout(undefined, undefined)).toEqual({ source: "clean", baseUpdatedAt: null });
  });

  it("local wins with no remote", () => {
    const local = bucket("l", null);
    expect(resolveLayout(local, undefined)).toMatchObject({ source: "local", snapshot: local.snapshot });
  });

  it("local wins when it descends from the newest relay revision (base === remote.updatedAt)", () => {
    const local = bucket("l", T2);
    const remote = { snapshot: snap("r"), updatedAt: T2 };
    expect(resolveLayout(local, remote)).toMatchObject({ source: "local", baseUpdatedAt: T2 });
  });

  it("remote wins when another device wrote since this bucket's base", () => {
    const local = bucket("l", T1);
    const remote = { snapshot: snap("r"), updatedAt: T2 };
    const resolved = resolveLayout(local, remote);
    expect(resolved).toMatchObject({ source: "remote", baseUpdatedAt: T2 });
    expect(resolved.snapshot?.groups[0]?.tabs[0]).toMatchObject({ path: "/r.ts" });
  });

  it("remote wins over a never-synced local (blind local must not shadow roaming state)", () => {
    expect(resolveLayout(bucket("l", null), { snapshot: snap("r"), updatedAt: T1 }).source).toBe("remote");
  });

  it("a device clock in savedAt never participates (absurd skew changes nothing)", () => {
    const local: LayoutBucket = { snapshot: { ...snap("l"), savedAt: "2099-01-01T00:00:00.000Z" }, baseUpdatedAt: T1 };
    expect(resolveLayout(local, { snapshot: snap("r"), updatedAt: T2 }).source).toBe("remote");
  });

  it("backward clock skew: a past savedAt never influences resolution", () => {
    const local: LayoutBucket = { snapshot: { ...snap("l"), savedAt: "1970-01-01T00:00:00.000Z" }, baseUpdatedAt: T1 };
    expect(resolveLayout(local, { snapshot: snap("r"), updatedAt: T2 }).source).toBe("remote");
  });

  it("foreign remote: clean restore, noUpload (spec §7, Codex F7)", () => {
    expect(resolveLayout(undefined, { snapshot: "foreign", updatedAt: T1 })).toEqual({
      source: "foreign",
      baseUpdatedAt: T1,
    });
  });
});
