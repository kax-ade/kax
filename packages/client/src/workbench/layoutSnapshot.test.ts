import { describe, expect, it } from "vitest";
import {
  LAYOUT_SNAPSHOT_VERSION,
  normalizeGeometry,
  toGroupLayout,
  countLeaves,
  validateSnapshot,
  tabIdentity,
  mergeLatent,
  type LayoutSnapshot,
} from "./layoutSnapshot.js";

const snapshot = (overrides: Partial<LayoutSnapshot> = {}): LayoutSnapshot => ({
  v: LAYOUT_SNAPSHOT_VERSION,
  savedAt: "2026-08-13T00:00:00.000Z",
  viewport: { w: 1600, h: 900 },
  geometry: { orientation: "horizontal", nodes: [{ fraction: 1 }] },
  maximizedGroup: null,
  groups: [{ tabs: [{ kind: "file", machineId: "m-1", path: "/a.ts", pinned: false }], active: 0 }],
  activeGroup: 0,
  latent: [],
  ...overrides,
});

describe("normalizeGeometry", () => {
  it("normalizes pixel sizes among siblings of one parent, not across the depth level", () => {
    // Root: two columns 600px/400px. Second column: two rows 300px/100px.
    // Cross-parent totals differ (1000 vs 400), so per-parent normalization is observable.
    const raw = {
      orientation: 0, // HORIZONTAL
      groups: [
        { size: 600 },
        { size: 400, groups: [{ size: 300 }, { size: 100 }] },
      ],
    };
    const geometry = normalizeGeometry(raw);
    expect(geometry).toEqual({
      orientation: "horizontal",
      nodes: [
        { fraction: 0.6 },
        { fraction: 0.4, nodes: [{ fraction: 0.75 }, { fraction: 0.25 }] },
      ],
    });
  });

  it("distributes evenly when sizes are missing", () => {
    const geometry = normalizeGeometry({ orientation: 1, groups: [{}, {}] });
    expect(geometry).toEqual({
      orientation: "vertical",
      nodes: [{ fraction: 0.5 }, { fraction: 0.5 }],
    });
  });

  it("returns null for a zero-total sibling set", () => {
    expect(normalizeGeometry({ orientation: 0, groups: [{ size: 0 }, { size: 0 }] })).toBeNull();
  });
});

describe("toGroupLayout", () => {
  it("emits fractions as sizes (sum 1 — applyLayout's native format) and numeric orientation", () => {
    const layout = toGroupLayout({
      orientation: "horizontal",
      nodes: [{ fraction: 0.6 }, { fraction: 0.4, nodes: [{ fraction: 0.75 }, { fraction: 0.25 }] }],
    });
    expect(layout).toEqual({
      orientation: 0,
      groups: [{ size: 0.6 }, { size: 0.4, groups: [{ size: 0.75 }, { size: 0.25 }] }],
    });
  });

  it("round-trips: normalize(getLayout-shape) -> toGroupLayout is identity on fractions", () => {
    const raw = { orientation: 0, groups: [{ size: 512 }, { size: 512 }] };
    expect(toGroupLayout(normalizeGeometry(raw)!)).toEqual({
      orientation: 0,
      groups: [{ size: 0.5 }, { size: 0.5 }],
    });
  });
});

describe("countLeaves", () => {
  it("counts nested leaves depth-first", () => {
    expect(
      countLeaves([{ fraction: 0.6 }, { fraction: 0.4, nodes: [{ fraction: 0.75 }, { fraction: 0.25 }] }]),
    ).toBe(3);
  });
});

describe("validateSnapshot", () => {
  it("accepts a well-formed v1 snapshot", () => {
    const result = validateSnapshot(snapshot());
    expect(result.kind).toBe("ok");
  });

  it("reports a newer version as foreign, not invalid (spec §7: never overwrite what you cannot read)", () => {
    expect(validateSnapshot({ ...snapshot(), v: LAYOUT_SNAPSHOT_VERSION + 1 }).kind).toBe("foreign");
  });

  it("rejects a leaf/group count mismatch", () => {
    const bad = snapshot({
      geometry: { orientation: "horizontal", nodes: [{ fraction: 0.5 }, { fraction: 0.5 }] },
    }); // 2 leaves, 1 group
    expect(validateSnapshot(bad).kind).toBe("invalid");
  });

  it("rejects non-finite, non-positive, and non-unit-sum fractions", () => {
    for (const nodes of [
      [{ fraction: Number.NaN }],
      [{ fraction: 0 }],
      [{ fraction: -0.5 }, { fraction: 1.5 }],
      [{ fraction: 0.2 }, { fraction: 0.2 }], // sums to 0.4
    ]) {
      const bad = snapshot({ geometry: { orientation: "horizontal", nodes } });
      expect(validateSnapshot(bad).kind, JSON.stringify(nodes)).toBe("invalid");
    }
  });

  it("rejects out-of-range activeGroup and maximizedGroup", () => {
    expect(validateSnapshot(snapshot({ activeGroup: 1 })).kind).toBe("invalid");
    expect(validateSnapshot(snapshot({ maximizedGroup: 5 })).kind).toBe("invalid");
  });

  it("rejects garbage without throwing", () => {
    for (const junk of [null, 42, "x", [], { v: 1 }]) {
      expect(validateSnapshot(junk).kind).toBe("invalid");
    }
  });

  it("accepts unknown tab kinds (they are opaque latent candidates, spec §7)", () => {
    const withUnknown = snapshot({
      groups: [{ tabs: [{ kind: "hologram", payload: { x: 1 } }], active: 0 }],
    });
    expect(validateSnapshot(withUnknown).kind).toBe("ok");
  });
});

describe("tabIdentity", () => {
  it("identifies file tabs by machine+path, session tabs by session+view", () => {
    expect(tabIdentity({ kind: "file", machineId: "m", path: "/a", pinned: true }))
      .toBe(tabIdentity({ kind: "file", machineId: "m", path: "/a", pinned: false })); // pinned is not identity
    expect(tabIdentity({ kind: "session", sessionId: "s", view: "chat" }))
      .not.toBe(tabIdentity({ kind: "session", sessionId: "s", view: "diff" }));
  });

  it("identifies opaque tabs by their full canonical JSON", () => {
    expect(tabIdentity({ kind: "x", b: 2, a: 1 })).toBe(tabIdentity({ kind: "x", a: 1, b: 2 }));
    expect(tabIdentity({ kind: "x", a: 1 })).not.toBe(tabIdentity({ kind: "x", a: 2 }));
  });
});

describe("mergeLatent", () => {
  const file = (path: string) => ({ kind: "file" as const, machineId: "m", path, pinned: false });

  it("carries unmaterialized latent tabs into the captured snapshot", () => {
    const captured = snapshot({ groups: [{ tabs: [file("/shown.ts")], active: 0 }] });
    const merged = mergeLatent(captured, [file("/offline.ts")]);
    expect(merged.latent).toEqual([file("/offline.ts")]);
  });

  it("drops a latent tab once it is materialized in the capture", () => {
    const captured = snapshot({ groups: [{ tabs: [file("/back.ts")], active: 0 }] });
    expect(mergeLatent(captured, [file("/back.ts")]).latent).toEqual([]);
  });

  it("de-duplicates latent entries", () => {
    const merged = mergeLatent(snapshot(), [file("/x.ts"), file("/x.ts")]);
    expect(merged.latent).toEqual([file("/x.ts")]);
  });
});
