import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { createLayoutSwitcher, type SwitchDeps } from "./layoutSwitch.js";
import { LAYOUT_SNAPSHOT_VERSION, type LayoutSnapshot } from "../workbench/layoutSnapshot.js";
import type { LayoutBucket, RemoteLayoutEntry } from "./layoutBuckets.js";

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

let warnSpy: MockInstance<Parameters<typeof console.warn>, void>;
beforeEach(() => {
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  warnSpy.mockRestore();
});

function harness(overrides: Partial<SwitchDeps> = {}) {
  const buckets = new Map<string, LayoutBucket>();
  const events: string[] = [];
  let liveMarker = "a"; // what capture() currently sees
  const deps: SwitchDeps = {
    capture: vi.fn(async () => { events.push(`capture:${liveMarker}`); return snap(liveMarker); }),
    restore: vi.fn(async (s: LayoutSnapshot) => {
      const marker = (s.groups[0]?.tabs[0] as { path?: string })?.path ?? "clean";
      liveMarker = marker.replace(/[/.]|ts$/g, "");
      events.push(`restore:${marker}`);
      return { latent: [], degradedFlat: false };
    }),
    closeAll: vi.fn(async () => { events.push("close"); return true; }),
    hasDirty: vi.fn(async () => false),
    saveAll: vi.fn(async () => true),
    confirmDirty: vi.fn(async () => "save" as const),
    loadBucket: (key: string) => buckets.get(key),
    saveBucket: vi.fn((key: string, bucket: LayoutBucket) => { buckets.set(key, bucket); }),
    roaming: undefined,
    notifyRestoreLoss: vi.fn(),
    applyActiveKey: vi.fn((key: string) => { events.push(`key:${key}`); }),
    ...overrides,
  };
  return { deps, buckets, events, setLive: (m: string) => { liveMarker = m; } };
}

describe("layout switcher", () => {
  it("captures the outgoing project, closes, and clean-restores an unseen project", async () => {
    const { deps, buckets, events } = harness();
    const switcher = createLayoutSwitcher(deps);
    await switcher.switchTo("B", "A");
    expect(events).toEqual(["capture:a", "key:B", "close"]); // no restore call for a clean target
    expect(buckets.get("A")?.snapshot.groups[0]?.tabs[0]).toMatchObject({ path: "/a.ts" });
  });

  it("restores the target's bucket when one exists, and switching back round-trips", async () => {
    const { deps, buckets } = harness();
    buckets.set("B", { snapshot: snap("b"), baseUpdatedAt: null });
    const switcher = createLayoutSwitcher(deps);
    await switcher.switchTo("B", "A");
    expect(deps.restore).toHaveBeenCalledWith(expect.objectContaining({
      groups: [expect.objectContaining({ tabs: [expect.objectContaining({ path: "/b.ts" })] })],
    }));
    await switcher.switchTo("A", "B");
    expect(deps.restore).toHaveBeenLastCalledWith(expect.objectContaining({
      groups: [expect.objectContaining({ tabs: [expect.objectContaining({ path: "/a.ts" })] })],
    }));
  });

  it("serializes rapid A->B->C and never captures a half-restored area (spec §6, Codex F1)", async () => {
    const { deps, events } = harness();
    const switcher = createLayoutSwitcher(deps);
    const b = switcher.switchTo("B", "A");
    const c = switcher.switchTo("C", "B");
    await Promise.all([b, c]);
    // capture of A happens once, before B's restore; capture for C's switch
    // happens only after B's flow fully settled — strict alternation, no overlap.
    const captureIndexes = events.map((e, i) => (e.startsWith("capture") ? i : -1)).filter((i) => i >= 0);
    const closeIndexes = events.map((e, i) => (e === "close" ? i : -1)).filter((i) => i >= 0);
    expect(captureIndexes).toHaveLength(2);
    expect(closeIndexes).toHaveLength(2);
    expect(captureIndexes[1]!).toBeGreaterThan(closeIndexes[0]!);
  });

  it("a queued switch is superseded by a newer one (A->B->C with B still pending collapses)", async () => {
    const { deps } = harness();
    const switcher = createLayoutSwitcher(deps);
    const first = switcher.switchTo("B", "A");
    switcher.switchTo("C", "B"); // queued
    const superseded = switcher.switchTo("D", "C"); // replaces C in the queue
    await Promise.all([first, superseded]);
    expect(deps.applyActiveKey).toHaveBeenCalledTimes(2);
    expect(deps.applyActiveKey).toHaveBeenNthCalledWith(1, "B");
    expect(deps.applyActiveKey).toHaveBeenNthCalledWith(2, "D");
  });

  it("dirty editors: cancel aborts before anything is captured or closed", async () => {
    const { deps, events } = harness({
      hasDirty: vi.fn(async () => true),
      confirmDirty: vi.fn(async () => "cancel" as const),
    });
    await createLayoutSwitcher(deps).switchTo("B", "A");
    expect(events).toEqual([]);
    expect(deps.applyActiveKey).not.toHaveBeenCalled();
  });

  it("dirty editors: save proceeds", async () => {
    const { deps } = harness({ hasDirty: vi.fn(async () => true) });
    await createLayoutSwitcher(deps).switchTo("B", "A");
    expect(deps.saveAll).toHaveBeenCalled();
    expect(deps.applyActiveKey).toHaveBeenCalledWith("B");
  });

  it("dirty editors: a failed save aborts like cancel — nothing captured or closed", async () => {
    const { deps, events } = harness({
      hasDirty: vi.fn(async () => true),
      saveAll: vi.fn(async () => false),
    });
    await createLayoutSwitcher(deps).switchTo("B", "A");
    expect(deps.confirmDirty).toHaveBeenCalled();
    expect(deps.saveAll).toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(deps.applyActiveKey).not.toHaveBeenCalled();
  });

  it("a vetoed close aborts the restore with a warning (the key has already moved)", async () => {
    const { deps, buckets, events } = harness({
      closeAll: vi.fn(async () => { events.push("close"); return false; }),
    });
    buckets.set("B", { snapshot: snap("b"), baseUpdatedAt: null });
    await createLayoutSwitcher(deps).switchTo("B", "A");
    expect(deps.applyActiveKey).toHaveBeenCalledWith("B"); // moved before close — accepted trade-off
    expect(deps.restore).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith("[cadre] project switch: close was vetoed, aborting restore");
  });

  it("a rejecting capture is contained: warned, key unmoved, and the queue survives", async () => {
    const { deps } = harness();
    vi.mocked(deps.capture).mockRejectedValueOnce(new Error("capture exploded"));
    const switcher = createLayoutSwitcher(deps);
    await switcher.switchTo("B", "A"); // resolves despite the rejection — errors surface via warn only
    expect(warnSpy).toHaveBeenCalledWith("[cadre] project switch failed", expect.any(Error));
    expect(deps.applyActiveKey).not.toHaveBeenCalled();
    await switcher.switchTo("C", "A"); // the queue is not poisoned
    expect(deps.applyActiveKey).toHaveBeenCalledTimes(1);
    expect(deps.applyActiveKey).toHaveBeenCalledWith("C");
  });

  it("a throwing saveBucket aborts before the key moves, and the queue survives", async () => {
    const { deps, events } = harness();
    vi.mocked(deps.saveBucket).mockImplementationOnce(() => {
      throw new Error("QuotaExceededError");
    });
    const switcher = createLayoutSwitcher(deps);
    await switcher.switchTo("B", "A");
    expect(warnSpy).toHaveBeenCalledWith("[cadre] project switch failed", expect.any(Error));
    // The bucket write sits BEFORE applyActiveKey, so a storage failure aborts
    // while the old project is still coherently active (T3 review decision).
    expect(deps.applyActiveKey).not.toHaveBeenCalled();
    expect(events).toEqual(["capture:a"]);
    await switcher.switchTo("C", "A");
    expect(deps.applyActiveKey).toHaveBeenCalledTimes(1);
    expect(deps.applyActiveKey).toHaveBeenCalledWith("C");
  });

  it("latent tabs from restore land in the target bucket and are reported once", async () => {
    const latent = [{ kind: "file" as const, machineId: "gone", path: "/x.ts", pinned: false }];
    const { deps, buckets } = harness({
      restore: vi.fn(async () => ({ latent, degradedFlat: false })),
    });
    buckets.set("B", { snapshot: snap("b"), baseUpdatedAt: null });
    await createLayoutSwitcher(deps).switchTo("B", "A");
    expect(buckets.get("B")?.snapshot.latent).toEqual(latent);
    expect(deps.notifyRestoreLoss).toHaveBeenCalledWith(1, false);
  });

  it("remote resolution: remote wins over a stale base and updates the bucket lineage", async () => {
    const remote: RemoteLayoutEntry = { snapshot: snap("r"), updatedAt: "T2" };
    const roaming = {
      resolveRemote: vi.fn(() => remote),
      awaitFirstFetch: vi.fn(async () => {}),
      push: vi.fn(),
    };
    const { deps, buckets } = harness({ roaming });
    buckets.set("B", { snapshot: snap("stale"), baseUpdatedAt: "T1" });
    await createLayoutSwitcher(deps).switchTo("B", "A");
    expect(deps.restore).toHaveBeenCalledWith(expect.objectContaining({
      groups: [expect.objectContaining({ tabs: [expect.objectContaining({ path: "/r.ts" })] })],
    }));
    expect(buckets.get("B")?.baseUpdatedAt).toBe("T2");
  });

  it("foreign remote: clean restore and the bucket is marked noUpload (spec §7)", async () => {
    const roaming = {
      resolveRemote: vi.fn(() => ({ snapshot: "foreign" as const, updatedAt: "T9" })),
      awaitFirstFetch: vi.fn(async () => {}),
      push: vi.fn(),
    };
    const { deps, buckets } = harness({ roaming });
    await createLayoutSwitcher(deps).switchTo("B", "A");
    expect(deps.restore).not.toHaveBeenCalled(); // clean
    expect(buckets.get("B")?.noUpload).toBe(true);
  });

  it("pushes the outgoing capture through roaming (gate enforcement lives in roaming)", async () => {
    const roaming = {
      resolveRemote: vi.fn(() => undefined),
      awaitFirstFetch: vi.fn(async () => {}),
      push: vi.fn(),
    };
    const { deps } = harness({ roaming });
    await createLayoutSwitcher(deps).switchTo("B", "A");
    expect(roaming.push).toHaveBeenCalledWith("A", expect.objectContaining({ baseUpdatedAt: null }));
  });
});
