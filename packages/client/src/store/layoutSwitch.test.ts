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
      // Restoring makes that project's marker what the next capture sees —
      // mirrors the real workbench, where restore rebuilds the live editor area.
      const path = (s.groups[0]?.tabs[0] as { path?: string })?.path;
      liveMarker = path ? path.slice(1, -3) : "clean"; // "/b.ts" -> "b"
      events.push(`restore:${path ?? "clean"}`);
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
    const switcher = createLayoutSwitcher(deps, "A");
    await switcher.switchTo("B");
    expect(events).toEqual(["capture:a", "key:B", "close"]); // no restore call for a clean target
    expect(buckets.get("A")?.snapshot.groups[0]?.tabs[0]).toMatchObject({ path: "/a.ts" });
  });

  it("switching to the already-live key is a no-op", async () => {
    const { deps, events } = harness();
    await createLayoutSwitcher(deps, "A").switchTo("A");
    expect(events).toEqual([]);
    expect(deps.applyActiveKey).not.toHaveBeenCalled();
  });

  it("restores the target's bucket when one exists, and switching back round-trips", async () => {
    const { deps, buckets } = harness();
    buckets.set("B", { snapshot: snap("b"), baseUpdatedAt: null });
    const switcher = createLayoutSwitcher(deps, "A");
    await switcher.switchTo("B");
    expect(deps.restore).toHaveBeenCalledWith(expect.objectContaining({
      groups: [expect.objectContaining({ tabs: [expect.objectContaining({ path: "/b.ts" })] })],
    }));
    await switcher.switchTo("A");
    expect(deps.restore).toHaveBeenLastCalledWith(expect.objectContaining({
      groups: [expect.objectContaining({ tabs: [expect.objectContaining({ path: "/a.ts" })] })],
    }));
  });

  it("serializes rapid A->B->C and never captures a half-restored area (spec §6)", async () => {
    const { events, deps } = harness();
    const switcher = createLayoutSwitcher(deps, "A");
    const b = switcher.switchTo("B");
    const c = switcher.switchTo("C");
    await Promise.all([b, c]);
    // Strict alternation, no overlap: B's whole flow settles before C's
    // capture begins (both targets are clean, so no restore events appear).
    expect(events).toEqual(["capture:a", "key:B", "close", "capture:a", "key:C", "close"]);
    expect(deps.restore).not.toHaveBeenCalled();
  });

  it("a queued switch is superseded by a newer one (A->B->C with B still pending collapses)", async () => {
    const { deps } = harness();
    const switcher = createLayoutSwitcher(deps, "A");
    const first = switcher.switchTo("B");
    switcher.switchTo("C"); // queued
    const superseded = switcher.switchTo("D"); // replaces C in the queue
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
    await createLayoutSwitcher(deps, "A").switchTo("B");
    expect(events).toEqual([]);
    expect(deps.applyActiveKey).not.toHaveBeenCalled();
  });

  it("dirty editors: save proceeds", async () => {
    const { deps } = harness({ hasDirty: vi.fn(async () => true) });
    await createLayoutSwitcher(deps, "A").switchTo("B");
    expect(deps.saveAll).toHaveBeenCalled();
    expect(deps.applyActiveKey).toHaveBeenCalledWith("B");
  });

  it("dirty editors: a failed save aborts like cancel — nothing captured or closed", async () => {
    const { deps, events } = harness({
      hasDirty: vi.fn(async () => true),
      saveAll: vi.fn(async () => false),
    });
    await createLayoutSwitcher(deps, "A").switchTo("B");
    expect(deps.confirmDirty).toHaveBeenCalled();
    expect(deps.saveAll).toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(deps.applyActiveKey).not.toHaveBeenCalled();
  });

  it("a dirty-cancelled switch leaves the ledger put: the queued job captures into the still-live key", async () => {
    // The corruption this kills: A->B blocks on the dirty dialog, C queues,
    // the user cancels — the live layout is still A's. C's run must file its
    // capture under A, not under the B that never went live.
    const { deps, buckets, events } = harness({
      hasDirty: vi.fn(async () => false).mockResolvedValueOnce(true),
      confirmDirty: vi.fn(async () => "cancel" as const),
    });
    const switcher = createLayoutSwitcher(deps, "A");
    const first = switcher.switchTo("B"); // blocks on the dirty dialog, then cancels
    switcher.switchTo("C"); // queued behind it
    await first;
    expect(events).toEqual(["capture:a", "key:C", "close"]);
    expect(deps.applyActiveKey).toHaveBeenCalledTimes(1);
    expect(deps.applyActiveKey).toHaveBeenCalledWith("C");
    expect(buckets.get("A")?.snapshot.groups[0]?.tabs[0]).toMatchObject({ path: "/a.ts" });
    expect(buckets.get("B")).toBeUndefined(); // B never went live — its bucket is untouched
  });

  it("a switch queued mid-flight captures into the key that actually went live", async () => {
    const { deps, buckets } = harness();
    buckets.set("B", { snapshot: snap("b"), baseUpdatedAt: null });
    const switcher = createLayoutSwitcher(deps, "A");
    const first = switcher.switchTo("B"); // mid-flight when C is requested
    switcher.switchTo("C");
    await first;
    expect(deps.applyActiveKey).toHaveBeenNthCalledWith(1, "B");
    expect(deps.applyActiveKey).toHaveBeenNthCalledWith(2, "C");
    // C's run captured the restored-B layout into bucket B (the live key);
    // bucket A keeps only its own capture.
    expect(vi.mocked(deps.saveBucket).mock.calls.map(([key]) => key)).toEqual(["A", "B", "B"]);
    expect(buckets.get("A")?.snapshot.groups[0]?.tabs[0]).toMatchObject({ path: "/a.ts" });
    expect(buckets.get("B")?.snapshot.groups[0]?.tabs[0]).toMatchObject({ path: "/b.ts" });
  });

  it("a vetoed close aborts the restore with a warning (the key has already moved)", async () => {
    const { deps, buckets, events } = harness({
      closeAll: vi.fn(async () => { events.push("close"); return false; }),
    });
    buckets.set("B", { snapshot: snap("b"), baseUpdatedAt: null });
    await createLayoutSwitcher(deps, "A").switchTo("B");
    expect(deps.applyActiveKey).toHaveBeenCalledWith("B"); // moved before close — accepted trade-off
    expect(deps.restore).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith("[cadre] project switch: close was vetoed, aborting restore");
  });

  it("a rejecting capture is contained: warned, key unmoved, and the queue survives", async () => {
    const { deps } = harness();
    vi.mocked(deps.capture).mockRejectedValueOnce(new Error("capture exploded"));
    const switcher = createLayoutSwitcher(deps, "A");
    await switcher.switchTo("B"); // resolves despite the rejection — errors surface via warn only
    expect(warnSpy).toHaveBeenCalledWith("[cadre] project switch failed", expect.any(Error));
    expect(deps.applyActiveKey).not.toHaveBeenCalled();
    await switcher.switchTo("C"); // the queue is not poisoned
    expect(deps.applyActiveKey).toHaveBeenCalledTimes(1);
    expect(deps.applyActiveKey).toHaveBeenCalledWith("C");
  });

  it("a throwing saveBucket aborts before the key moves, and the queue survives", async () => {
    const { deps, events } = harness();
    vi.mocked(deps.saveBucket).mockImplementationOnce(() => {
      throw new Error("QuotaExceededError");
    });
    const switcher = createLayoutSwitcher(deps, "A");
    await switcher.switchTo("B");
    expect(warnSpy).toHaveBeenCalledWith("[cadre] project switch failed", expect.any(Error));
    // The bucket write sits BEFORE applyActiveKey, so a storage failure aborts
    // while the old project is still coherently active.
    expect(deps.applyActiveKey).not.toHaveBeenCalled();
    expect(events).toEqual(["capture:a"]);
    await switcher.switchTo("C");
    expect(deps.applyActiveKey).toHaveBeenCalledTimes(1);
    expect(deps.applyActiveKey).toHaveBeenCalledWith("C");
  });

  it("latent tabs from restore land in the target bucket and are reported once", async () => {
    const latent = [{ kind: "file" as const, machineId: "gone", path: "/x.ts", pinned: false }];
    const { deps, buckets } = harness({
      restore: vi.fn(async () => ({ latent, degradedFlat: false })),
    });
    buckets.set("B", { snapshot: snap("b"), baseUpdatedAt: null });
    await createLayoutSwitcher(deps, "A").switchTo("B");
    expect(buckets.get("B")?.snapshot.latent).toEqual(latent);
    expect(deps.notifyRestoreLoss).toHaveBeenCalledWith(1, false);
  });

  it("a tab the restore could not materialize survives the next capture cycle", async () => {
    // The shape the e2e found: the failed tab is still in the incoming
    // snapshot's *groups* (that is where it was captured), so a capture-style
    // materialized-dedupe would read it as "on screen", drop it from `latent`,
    // and the next capture - of a live area it is not in - would erase it from
    // the bucket. Silent loss, the one thing spec §7 forbids: a tab leaves
    // latent only by restoring successfully somewhere.
    const ghost = { kind: "session" as const, sessionId: "s-ghost", view: "chat" };
    const bSnapshot: LayoutSnapshot = {
      ...snap("b"),
      groups: [{ tabs: [...snap("b").groups[0]!.tabs, ghost], active: 0 }],
    };
    const { deps, buckets } = harness({
      restore: vi.fn(async () => ({ latent: [ghost], degradedFlat: false })),
    });
    buckets.set("B", { snapshot: bSnapshot, baseUpdatedAt: null });
    const switcher = createLayoutSwitcher(deps, "A");
    await switcher.switchTo("B");
    // The bucket still owes the ghost to a future restore: kept in its group
    // (where a device that can show it should reopen it) AND flagged latent.
    expect(buckets.get("B")!.snapshot.latent).toEqual([ghost]);
    // The capture cycle (spec §9): switching away captures a live area the
    // ghost is not in - the merge must carry it forward, not erase it.
    await switcher.switchTo("A");
    expect(buckets.get("B")!.snapshot.latent).toEqual([ghost]);
  });

  it("a latent-only tab that restores successfully leaves latent at the next capture (spec §7 lifecycle)", async () => {
    // Fix 1's other half, pinned at the switcher: `restoreLayout` retries
    // latent entries into the active group, so a harness restore that
    // "succeeds" for a latent-listed tab puts it on screen — and the next
    // capture's REAL mergeLatent must then drop it from the bucket's latent.
    // Before the retry existed, a latent-only tab was never attempted again
    // and sat in the bucket forever.
    const ghost = { kind: "session" as const, sessionId: "s-ghost", view: "chat" };
    const bWithLatent: LayoutSnapshot = { ...snap("b"), latent: [ghost] };
    let live: LayoutSnapshot = snap("a");
    const { deps, buckets } = harness({
      capture: vi.fn(async () => live),
      restore: vi.fn(async (s: LayoutSnapshot) => {
        // Mirrors the fixed panes.tsx: latent entries are attempted into the
        // active group and, when they open, are simply on screen.
        live = {
          ...s,
          groups: s.groups.map((group, index) =>
            index === s.activeGroup ? { ...group, tabs: [...group.tabs, ...s.latent] } : group,
          ),
          latent: [],
        };
        return { latent: [], degradedFlat: false };
      }),
    });
    buckets.set("B", { snapshot: bWithLatent, baseUpdatedAt: null });
    const switcher = createLayoutSwitcher(deps, "A");
    await switcher.switchTo("B");
    // Capture cycle: switching away captures the live area, ghost included.
    await switcher.switchTo("A");
    const after = buckets.get("B")!.snapshot;
    expect(after.latent).toEqual([]); // left latent by restoring successfully
    expect(after.groups[0]?.tabs).toContainEqual(ghost); // ...and it is in the layout proper
  });

  it("a session record with an unknown view stays latent, never coerced (spec §7)", async () => {
    // Fix 2, pinned at the switcher: the harness restore mirrors the fixed
    // panes.tsx contract — an unknown `view` is a newer build's record and is
    // reported latent rather than opened as chat. The switcher must keep it
    // in the bucket, opaquely, through the next capture cycle: coercion would
    // have the next capture rewrite it as view:"chat".
    const futureTab = { kind: "session" as const, sessionId: "s-1", view: "hologram" };
    const bSnapshot: LayoutSnapshot = {
      ...snap("b"),
      groups: [{ tabs: [...snap("b").groups[0]!.tabs, futureTab], active: 0 }],
    };
    const { deps, buckets } = harness({
      restore: vi.fn(async () => ({ latent: [futureTab], degradedFlat: false })),
    });
    buckets.set("B", { snapshot: bSnapshot, baseUpdatedAt: null });
    const switcher = createLayoutSwitcher(deps, "A");
    await switcher.switchTo("B");
    expect(buckets.get("B")!.snapshot.latent).toEqual([futureTab]);
    await switcher.switchTo("A"); // the capture cycle must not erase or rewrite it
    expect(buckets.get("B")!.snapshot.latent).toEqual([futureTab]);
  });

  it("an empty capture proceeds without saving a bucket", async () => {
    const { deps, buckets, events } = harness({
      capture: vi.fn(async () => "empty" as const),
    });
    await createLayoutSwitcher(deps, "A").switchTo("B");
    expect(events).toEqual(["key:B", "close"]); // no capture event, no bucket write
    expect(buckets.size).toBe(0);
    expect(deps.applyActiveKey).toHaveBeenCalledWith("B");
  });

  it("a failed capture aborts the switch before anything is torn down", async () => {
    // The arrangement was NOT saved, so it must not be destroyed: a failed
    // capture that proceeded would close every editor with no bucket to
    // restore them from — indistinguishable-from-empty was the defect.
    const { deps, buckets } = harness({
      capture: vi.fn(async () => "failed" as const),
    });
    const switcher = createLayoutSwitcher(deps, "A");
    await switcher.switchTo("B");
    expect(warnSpy).toHaveBeenCalledWith("[cadre] project switch: capture failed, aborting switch");
    expect(deps.applyActiveKey).not.toHaveBeenCalled();
    expect(deps.closeAll).not.toHaveBeenCalled();
    expect(buckets.size).toBe(0);
    // The queue is not poisoned: a later switch still runs.
    vi.mocked(deps.capture).mockResolvedValueOnce(snap("a"));
    await switcher.switchTo("C");
    expect(deps.applyActiveKey).toHaveBeenCalledWith("C");
  });

  it("waits for the first fetch before resolving the remote, with the 2s budget", async () => {
    const remote: RemoteLayoutEntry = { snapshot: snap("r"), updatedAt: "T5" };
    let fetched = false; // resolveRemote has nothing until the first fetch settles
    const roaming = {
      resolveRemote: vi.fn(() => (fetched ? remote : undefined)),
      awaitFirstFetch: vi.fn(async () => { fetched = true; }),
      push: vi.fn(),
    };
    const { deps } = harness({ roaming });
    await createLayoutSwitcher(deps, "A").switchTo("B");
    expect(roaming.awaitFirstFetch).toHaveBeenCalledWith("B", 2000);
    // The restore used the post-fetch remote value, not the pre-fetch undefined.
    expect(deps.restore).toHaveBeenCalledWith(expect.objectContaining({
      groups: [expect.objectContaining({ tabs: [expect.objectContaining({ path: "/r.ts" })] })],
    }));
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
    await createLayoutSwitcher(deps, "A").switchTo("B");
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
    await createLayoutSwitcher(deps, "A").switchTo("B");
    expect(deps.restore).not.toHaveBeenCalled(); // clean
    expect(buckets.get("B")?.noUpload).toBe(true);
  });

  it("a noUpload bucket keeps the flag through the next capture and is never pushed", async () => {
    const roaming = {
      resolveRemote: vi.fn(() => undefined),
      awaitFirstFetch: vi.fn(async () => {}),
      push: vi.fn(),
    };
    const { deps, buckets } = harness({ roaming });
    buckets.set("A", { snapshot: snap("old"), baseUpdatedAt: "T1", noUpload: true });
    await createLayoutSwitcher(deps, "A").switchTo("B");
    const after = buckets.get("A");
    expect(after?.snapshot.groups[0]?.tabs[0]).toMatchObject({ path: "/a.ts" }); // capture landed
    expect(after?.noUpload).toBe(true); // the refusal survives the rewrite
    expect(after?.baseUpdatedAt).toBe("T1");
    expect(roaming.push).not.toHaveBeenCalled();
  });

  it("pushes the outgoing capture through roaming (gate enforcement lives in roaming)", async () => {
    const roaming = {
      resolveRemote: vi.fn(() => undefined),
      awaitFirstFetch: vi.fn(async () => {}),
      push: vi.fn(),
    };
    const { deps } = harness({ roaming });
    await createLayoutSwitcher(deps, "A").switchTo("B");
    expect(roaming.push).toHaveBeenCalledWith("A", expect.objectContaining({ baseUpdatedAt: null }));
  });
});
