# Per-User Project Layouts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bind the editor-area layout to the active project per user — switching projects swaps the layout, a never-seen project starts clean, and the same user's layout roams across devices through the relay as per-user ciphertext.

**Architecture:** A versioned CADRE-owned snapshot layer sits **above** the frozen VS Code workspace storage identity (which must not change — see spec §2). Capture/restore run through `IEditorGroupsService` inside the existing `initSessionPanes()` body; a serialized switch queue orchestrates capture → close → restore; local buckets live in `localStorage["cadre.layouts"]`; roaming rides two new relay REST endpoints storing per-user secretbox ciphertext with lineage-based LWW (`baseUpdatedAt` + 409).

**Tech Stack:** TypeScript, React, `@codingame/monaco-vscode-api` v36 (views mode), zustand store, zod (`@cadre/protocol`), tweetnacl via `@cadre/crypto`, Fastify + Prisma (relay), vitest, Playwright e2e.

**Spec:** `docs/superpowers/specs/2026-08-13-per-user-project-layouts-design.md` — read it first, especially §3 (snapshot model), §4 (lineage), §6 (switch flow + upload gate), §7 (latent tabs).

**Verified API facts (do not re-derive):**
- `GroupOrientation.HORIZONTAL = 0`, `VERTICAL = 1`; `GroupsOrder.GRID_APPEARANCE = 2` (numeric enums; the codebase already hardcodes such constants with a comment — see `SIDE_GROUP = -2` at `packages/client/src/workbench/markdownPane.tsx:94`).
- `IEditorGroupsService.getLayout(): EditorGroupLayout` returns **pixel** sizes; `applyLayout(layout)` accepts `GroupLayoutArgument.size` values whose **sum must be 1 per row/column** (its own doc comment) — so normalized fractions are the native apply format.
- `IEditorGroupsService` also has: `getGroups(order)`, `activeGroup`, `activateGroup(group)`, `mainPart.hasMaximizedGroup()`, `toggleMaximizeGroup(group?)`, and per-group `closeAllEditors()`, `openEditor`, `editors`, `activeEditor`, `isPinned(editor)`.
- `IEditorService.saveAll(options?): Promise<ISaveEditorsResult>` exists (`editorService.service.d.ts:204`).
- File tabs: inputs whose `resource.scheme === CADRE_SCHEME` (`"cadre"`, `fsProvider.ts:97`); `machineId = resource.authority`, `path = resource.path`; rebuild with `toCadreUri(machineId, path)` (`fsProvider.ts:132`).
- Session tabs: `SessionEditorInput` with `.sessionId`, `.kind`; `SessionViewKind = "chat" | "terminal" | "diff"` (`sessionEditorInput.ts:18`).
- `usk` (`ContextIdentity.usk`, `context.ts:24`) is a base64 ed25519 secret key present on relay accounts with recovery provisioned; **optional** — roaming requires it, buckets do not.
- Relay route pattern: `readUserPrincipal(request, deps.auth)` → `effectiveRole(deps.store, principal.id, { workspaceId })` → store call (`app.ts:687-705`). Store interface `RelayStore` + in-memory impl live in `packages/relay/src/store.ts`; Prisma impl in `store-prisma.ts`; schema in `packages/relay/prisma/schema.prisma`.

---

## Task 1: Snapshot model — types, geometry normalization, validation

**Files:**
- Create: `packages/client/src/workbench/layoutSnapshot.ts`
- Test: `packages/client/src/workbench/layoutSnapshot.test.ts`

Pure module: no VS Code imports, jsdom-safe (same reason `sessionEditorInput.ts` is split out of `panes.tsx`).

- [ ] **Step 1: Write the failing tests**

```ts
// packages/client/src/workbench/layoutSnapshot.test.ts
import { describe, expect, it } from "vitest";
import {
  LAYOUT_SNAPSHOT_VERSION,
  normalizeGeometry,
  toGroupLayout,
  countLeaves,
  validateSnapshot,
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/client && corepack pnpm vitest run src/workbench/layoutSnapshot.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

```ts
// packages/client/src/workbench/layoutSnapshot.ts
/**
 * The CADRE-owned layout snapshot (spec §3). Pure and jsdom-safe: no VS Code
 * imports, for the same reason `sessionEditorInput.ts` is split out of `panes.tsx`.
 *
 * The VS Code memento is never shipped anywhere; this format is the wire and
 * storage contract, so it is versioned and validated on every read.
 */

export const LAYOUT_SNAPSHOT_VERSION = 1;

/** Sum-to-1 tolerance: fractions come from pixel division and float on capture. */
const SUM_TOLERANCE = 0.01;

export interface GeometryNode {
  fraction: number;
  /** Present on branch nodes only; children split orthogonally to the parent. */
  orientation?: "horizontal" | "vertical";
  nodes?: GeometryNode[];
}

export interface FileTabRecord {
  kind: "file";
  machineId: string;
  path: string;
  pinned: boolean;
}

export interface SessionTabRecord {
  kind: "session";
  sessionId: string;
  /** `SessionViewKind` value; kept as string so a newer build's kind survives opaquely. */
  view: string;
}

/** A record this build cannot parse. Preserved byte-for-byte, never interpreted (spec §7). */
export type OpaqueTabRecord = { kind: string } & Record<string, unknown>;

export type TabRecord = FileTabRecord | SessionTabRecord | OpaqueTabRecord;

export interface SnapshotGroup {
  tabs: TabRecord[];
  active: number;
}

export interface LayoutSnapshot {
  v: number;
  savedAt: string;
  viewport: { w: number; h: number };
  geometry: { orientation: "horizontal" | "vertical"; nodes: GeometryNode[] };
  maximizedGroup: number | null;
  groups: SnapshotGroup[];
  activeGroup: number;
  latent: TabRecord[];
}

/** The shape `IEditorGroupsService.getLayout()` returns: numeric orientation, pixel sizes. */
export interface RawLayoutNode {
  size?: number;
  groups?: RawLayoutNode[];
}
export interface RawLayout {
  orientation: number; // GroupOrientation: HORIZONTAL = 0, VERTICAL = 1
  groups: RawLayoutNode[];
}

const flip = (o: "horizontal" | "vertical"): "horizontal" | "vertical" =>
  o === "horizontal" ? "vertical" : "horizontal";

/**
 * Pixels -> fractions, normalized among **siblings of one parent** (spec §3 —
 * nodes under different parents share no denominator). Missing sizes split the
 * remainder evenly; a zero-total sibling set has no expressible proportions.
 */
export function normalizeGeometry(raw: RawLayout): LayoutSnapshot["geometry"] | null {
  const orientation = raw.orientation === 0 ? "horizontal" : "vertical";
  const nodes = normalizeSiblings(raw.groups, orientation);
  return nodes === null ? null : { orientation, nodes };
}

function normalizeSiblings(
  siblings: RawLayoutNode[],
  parentOrientation: "horizontal" | "vertical",
): GeometryNode[] | null {
  if (siblings.length === 0) return null;
  const sized = siblings.filter((s) => typeof s.size === "number");
  const total = sized.reduce((sum, s) => sum + (s.size as number), 0);
  if (sized.length === siblings.length && total <= 0) return null;

  const out: GeometryNode[] = [];
  for (const sibling of siblings) {
    const fraction =
      typeof sibling.size === "number" && total > 0
        ? sibling.size / total
        : 1 / siblings.length; // all-unsized: even split
    const node: GeometryNode = { fraction };
    if (sibling.groups && sibling.groups.length > 0) {
      const childOrientation = flip(parentOrientation);
      const children = normalizeSiblings(sibling.groups, childOrientation);
      if (children === null) return null;
      node.orientation = childOrientation;
      node.nodes = children;
    }
    out.push(node);
  }
  return out;
}

/** Fractions are `applyLayout`'s native format — its doc requires sizes to sum to 1. */
export function toGroupLayout(geometry: LayoutSnapshot["geometry"]): RawLayout {
  const toArgs = (nodes: GeometryNode[]): RawLayoutNode[] =>
    nodes.map((n) => (n.nodes ? { size: n.fraction, groups: toArgs(n.nodes) } : { size: n.fraction }));
  return { orientation: geometry.orientation === "horizontal" ? 0 : 1, groups: toArgs(geometry.nodes) };
}

export function countLeaves(nodes: GeometryNode[]): number {
  let count = 0;
  for (const node of nodes) count += node.nodes ? countLeaves(node.nodes) : 1;
  return count;
}

export type ValidationResult =
  | { kind: "ok"; snapshot: LayoutSnapshot }
  | { kind: "foreign" }
  | { kind: "invalid" };

function validFractions(nodes: GeometryNode[]): boolean {
  if (!Array.isArray(nodes) || nodes.length === 0) return false;
  let sum = 0;
  for (const node of nodes) {
    if (typeof node.fraction !== "number" || !Number.isFinite(node.fraction) || node.fraction <= 0) {
      return false;
    }
    sum += node.fraction;
    if (node.nodes !== undefined && !validFractions(node.nodes)) return false;
  }
  return Math.abs(sum - 1) <= SUM_TOLERANCE;
}

/**
 * Every read path funnels through here (spec §3/§7): local buckets, decrypted
 * roaming blobs, anything. `foreign` (a newer `v`) is distinct from `invalid`
 * because a foreign snapshot must clean-restore **and close the upload gate**,
 * while an invalid one is simply absent.
 */
export function validateSnapshot(value: unknown): ValidationResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { kind: "invalid" };
  const s = value as Partial<LayoutSnapshot>;
  if (typeof s.v !== "number") return { kind: "invalid" };
  if (s.v > LAYOUT_SNAPSHOT_VERSION) return { kind: "foreign" };
  if (s.v !== LAYOUT_SNAPSHOT_VERSION) return { kind: "invalid" };

  if (typeof s.savedAt !== "string") return { kind: "invalid" };
  if (typeof s.viewport !== "object" || s.viewport === null) return { kind: "invalid" };
  const geometry = s.geometry;
  if (
    typeof geometry !== "object" || geometry === null ||
    (geometry.orientation !== "horizontal" && geometry.orientation !== "vertical") ||
    !validFractions(geometry.nodes as GeometryNode[])
  ) return { kind: "invalid" };

  if (!Array.isArray(s.groups) || s.groups.length === 0) return { kind: "invalid" };
  if (countLeaves(geometry.nodes as GeometryNode[]) !== s.groups.length) return { kind: "invalid" };
  for (const group of s.groups) {
    if (typeof group !== "object" || group === null || !Array.isArray(group.tabs)) return { kind: "invalid" };
    if (typeof group.active !== "number") return { kind: "invalid" };
    for (const tab of group.tabs) {
      if (typeof tab !== "object" || tab === null || typeof (tab as TabRecord).kind !== "string") {
        return { kind: "invalid" };
      }
    }
  }
  if (typeof s.activeGroup !== "number" || s.activeGroup < 0 || s.activeGroup >= s.groups.length) {
    return { kind: "invalid" };
  }
  if (s.maximizedGroup !== null) {
    if (typeof s.maximizedGroup !== "number" || s.maximizedGroup < 0 || s.maximizedGroup >= s.groups.length) {
      return { kind: "invalid" };
    }
  }
  if (!Array.isArray(s.latent)) return { kind: "invalid" };
  return { kind: "ok", snapshot: s as LayoutSnapshot };
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/client && corepack pnpm vitest run src/workbench/layoutSnapshot.test.ts`
Expected: PASS (all).

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/workbench/layoutSnapshot.ts packages/client/src/workbench/layoutSnapshot.test.ts
git commit -m "feat(desktop): add the versioned layout snapshot model

Pure capture format for per-project editor layouts (spec 2026-08-13
§3): sibling-normalized fractions instead of pixels, depth-first
leaf/group mapping, and a foreign-version answer distinct from
invalid so newer snapshots are never overwritten."
```

---

## Task 2: Latent-tab identity and merge

**Files:**
- Modify: `packages/client/src/workbench/layoutSnapshot.ts` (append)
- Test: `packages/client/src/workbench/layoutSnapshot.test.ts` (append)

The rule (spec §7): a tab that cannot be shown is **latent, not deleted**; every capture merges the previous latent list back in, minus tabs that materialized.

- [ ] **Step 1: Write the failing tests** (append to `layoutSnapshot.test.ts`)

```ts
import { tabIdentity, mergeLatent } from "./layoutSnapshot.js";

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
```

- [ ] **Step 2: Run tests to verify the new ones fail**

Run: `cd packages/client && corepack pnpm vitest run src/workbench/layoutSnapshot.test.ts`
Expected: FAIL — `tabIdentity` not exported.

- [ ] **Step 3: Implement** (append to `layoutSnapshot.ts`)

```ts
/** Stable identity for latent bookkeeping. `pinned` is presentation, not identity. */
export function tabIdentity(tab: TabRecord): string {
  if (tab.kind === "file" && "machineId" in tab && "path" in tab) {
    return `file\u0000${(tab as FileTabRecord).machineId}\u0000${(tab as FileTabRecord).path}`;
  }
  if (tab.kind === "session" && "sessionId" in tab && "view" in tab) {
    return `session\u0000${(tab as SessionTabRecord).sessionId}\u0000${(tab as SessionTabRecord).view}`;
  }
  // Opaque: canonical JSON (sorted keys) so key order never splits one identity in two.
  const entries = Object.entries(tab).sort(([a], [b]) => (a < b ? -1 : 1));
  return `opaque\u0000${JSON.stringify(entries)}`;
}

/**
 * Capture-side half of spec §7: previous latent entries survive every capture
 * unless the capture itself materialized them. Losing a tab requires it to have
 * restored successfully somewhere — transient unavailability never deletes.
 */
export function mergeLatent(captured: LayoutSnapshot, previousLatent: TabRecord[]): LayoutSnapshot {
  const materialized = new Set<string>();
  for (const group of captured.groups) for (const tab of group.tabs) materialized.add(tabIdentity(tab));
  const latent: TabRecord[] = [];
  const seen = new Set<string>();
  for (const tab of [...captured.latent, ...previousLatent]) {
    const id = tabIdentity(tab);
    if (materialized.has(id) || seen.has(id)) continue;
    seen.add(id);
    latent.push(tab);
  }
  return { ...captured, latent };
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/client && corepack pnpm vitest run src/workbench/layoutSnapshot.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/workbench/layoutSnapshot.ts packages/client/src/workbench/layoutSnapshot.test.ts
git commit -m "feat(desktop): latent-tab identity and capture-time merge

Display-time degradation must never become data loss (spec §7, Codex
F8): tabs that could not be shown ride the latent list through every
capture until they restore successfully somewhere."
```

---

## Task 3: Local buckets and lineage resolution

**Files:**
- Create: `packages/client/src/store/layoutBuckets.ts`
- Test: `packages/client/src/store/layoutBuckets.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
// packages/client/src/store/layoutBuckets.test.ts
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

  it("foreign remote: clean restore, noUpload (spec §7, Codex F7)", () => {
    expect(resolveLayout(undefined, { snapshot: "foreign", updatedAt: T1 })).toEqual({
      source: "foreign",
      baseUpdatedAt: T1,
    });
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd packages/client && corepack pnpm vitest run src/store/layoutBuckets.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

```ts
// packages/client/src/store/layoutBuckets.ts
/**
 * Local tier of per-project layouts (spec §4). One localStorage key, buckets
 * keyed (contextId, projectKey). Every read re-validates: storage outlives
 * builds, so a bucket is untrusted input.
 */
import {
  validateSnapshot,
  type LayoutSnapshot,
} from "../workbench/layoutSnapshot.js";

export const LAYOUTS_STORAGE_KEY = "cadre.layouts";

export interface LayoutBucket {
  snapshot: LayoutSnapshot;
  /**
   * Relay `updatedAt` this snapshot descends from; `null` = never synced.
   * Lineage, not time: device clocks are never compared (spec §4).
   */
  baseUpdatedAt: string | null;
  /** Foreign-version guard: captures keep landing locally, uploads are refused (spec §7). */
  noUpload?: boolean;
}

/** A decrypted roaming entry. `"foreign"` = a newer build's snapshot we must not touch. */
export interface RemoteLayoutEntry {
  snapshot: LayoutSnapshot | "foreign";
  updatedAt: string;
}

interface PersistedLayouts {
  v: 1;
  contexts: Record<string, Record<string, LayoutBucket>>;
}

function read(): PersistedLayouts {
  try {
    const parsed = JSON.parse(localStorage.getItem(LAYOUTS_STORAGE_KEY) ?? "") as PersistedLayouts;
    if (parsed && parsed.v === 1 && typeof parsed.contexts === "object" && parsed.contexts !== null) {
      return parsed;
    }
  } catch {
    // fall through — corrupt storage reads as empty and heals on next save
  }
  return { v: 1, contexts: {} };
}

export function loadLayoutBucket(contextId: string, projectKey: string): LayoutBucket | undefined {
  const bucket = read().contexts[contextId]?.[projectKey];
  if (!bucket || typeof bucket !== "object") return undefined;
  if (bucket.baseUpdatedAt !== null && typeof bucket.baseUpdatedAt !== "string") return undefined;
  if (validateSnapshot(bucket.snapshot).kind !== "ok") return undefined;
  return bucket;
}

export function saveLayoutBucket(contextId: string, projectKey: string, bucket: LayoutBucket): void {
  const all = read();
  (all.contexts[contextId] ??= {})[projectKey] = bucket;
  localStorage.setItem(LAYOUTS_STORAGE_KEY, JSON.stringify(all));
}

export interface ResolvedLayout {
  source: "local" | "remote" | "clean" | "foreign";
  snapshot?: LayoutSnapshot;
  /** What the winning state descends from — becomes the bucket's new base. */
  baseUpdatedAt: string | null;
}

/**
 * The lineage rule (spec §4): remote wins exactly when the bucket does not
 * descend from the newest relay revision. Equality of relay-stamped strings is
 * the whole comparison — `savedAt` and device clocks never participate.
 */
export function resolveLayout(
  local: LayoutBucket | undefined,
  remote: RemoteLayoutEntry | undefined,
): ResolvedLayout {
  if (remote === undefined) {
    return local
      ? { source: "local", snapshot: local.snapshot, baseUpdatedAt: local.baseUpdatedAt }
      : { source: "clean", baseUpdatedAt: null };
  }
  if (remote.snapshot === "foreign") {
    return { source: "foreign", baseUpdatedAt: remote.updatedAt };
  }
  if (local && local.baseUpdatedAt === remote.updatedAt) {
    return { source: "local", snapshot: local.snapshot, baseUpdatedAt: local.baseUpdatedAt };
  }
  return { source: "remote", snapshot: remote.snapshot, baseUpdatedAt: remote.updatedAt };
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/client && corepack pnpm vitest run src/store/layoutBuckets.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/store/layoutBuckets.ts packages/client/src/store/layoutBuckets.test.ts
git commit -m "feat(desktop): local layout buckets with lineage resolution

Freshness is lineage (does the bucket descend from the newest relay
revision), never a clock comparison — spec §4 / Codex F5. Foreign
snapshots resolve to a clean restore that closes the upload gate."
```

---

## Task 4: `deriveSubkey` in @cadre/crypto

**Files:**
- Modify: `packages/crypto/src/index.ts` (append)
- Test: `packages/crypto/src/index.test.ts` — check the actual test filename first: `ls packages/crypto/src/*.test.ts` and append to the existing suite file.

- [ ] **Step 1: Write the failing test** (append to the crypto test file)

```ts
import { deriveSubkey, generateSigningKeyPair, secretboxSeal, secretboxOpen } from "./index.js";

describe("deriveSubkey", () => {
  it("derives a deterministic 32-byte secretbox key from a secret and a context tag", () => {
    const { secretKey } = generateSigningKeyPair();
    const a = deriveSubkey(secretKey, "cadre.layout.v1");
    expect(a).toBe(deriveSubkey(secretKey, "cadre.layout.v1"));
    // usable as a secretbox key
    const sealed = secretboxSeal("payload", a);
    expect(secretboxOpen(sealed, a)).toBe("payload");
  });

  it("separates contexts and users", () => {
    const { secretKey } = generateSigningKeyPair();
    const other = generateSigningKeyPair().secretKey;
    expect(deriveSubkey(secretKey, "cadre.layout.v1")).not.toBe(deriveSubkey(secretKey, "cadre.other.v1"));
    expect(deriveSubkey(secretKey, "cadre.layout.v1")).not.toBe(deriveSubkey(other, "cadre.layout.v1"));
    // cross-user: a key derived from another user's secret cannot open the box
    const sealed = secretboxSeal("payload", deriveSubkey(secretKey, "cadre.layout.v1"));
    expect(secretboxOpen(sealed, deriveSubkey(other, "cadre.layout.v1"))).toBeNull();
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `cd packages/crypto && corepack pnpm test`
Expected: FAIL — `deriveSubkey` not exported.

- [ ] **Step 3: Implement** (append to `packages/crypto/src/index.ts`)

```ts
/**
 * Deterministic subkey: sha512(context || 0x00 || secret), truncated to the
 * secretbox key length. The context tag domain-separates uses of one secret
 * (the layout roaming key must not be the recovery signing key, spec §5); the
 * 0x00 separator prevents a context/secret boundary ambiguity.
 */
export function deriveSubkey(secretB64: string, context: string): string {
  const contextBytes = utf8ToBytes(context);
  const secretBytes = b64decode(secretB64);
  const material = new Uint8Array(contextBytes.length + 1 + secretBytes.length);
  material.set(contextBytes, 0);
  material[contextBytes.length] = 0;
  material.set(secretBytes, contextBytes.length + 1);
  return b64(nacl.hash(material).slice(0, nacl.secretbox.keyLength));
}
```

- [ ] **Step 4: Run tests, then build the package** (downstream packages consume `dist`)

Run: `cd packages/crypto && corepack pnpm test && corepack pnpm build`
Expected: PASS + build success.

- [ ] **Step 5: Commit**

```bash
git add packages/crypto/src/
git commit -m "feat(security): context-tagged subkey derivation in @cadre/crypto

Layout roaming (spec 2026-08-13 §5) seals per-user blobs with a key
derived from the account usk; domain separation keeps that key
distinct from every other use of the same secret."
```

---

## Task 5: Layout seal/open in the client

**Files:**
- Create: `packages/client/src/crypto/layoutSeal.ts`
- Test: `packages/client/src/crypto/layoutSeal.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
// packages/client/src/crypto/layoutSeal.test.ts
import { describe, expect, it } from "vitest";
import { generateSigningKeyPair } from "@cadre/crypto";
import { sealLayout, openLayout } from "./layoutSeal.js";
import { LAYOUT_SNAPSHOT_VERSION, type LayoutSnapshot } from "../workbench/layoutSnapshot.js";

const snap: LayoutSnapshot = {
  v: LAYOUT_SNAPSHOT_VERSION,
  savedAt: "2026-08-13T00:00:00.000Z",
  viewport: { w: 800, h: 600 },
  geometry: { orientation: "horizontal", nodes: [{ fraction: 1 }] },
  maximizedGroup: null,
  groups: [{ tabs: [{ kind: "file", machineId: "m-1", path: "/secret/path.ts", pinned: false }], active: 0 }],
  activeGroup: 0,
  latent: [],
};

describe("layout sealing", () => {
  const usk = generateSigningKeyPair().secretKey;

  it("round-trips", () => {
    expect(openLayout(sealLayout(snap, usk), usk)).toEqual(snap);
  });

  it("is opaque: ciphertext contains no path or session fragments", () => {
    const blob = sealLayout(snap, usk);
    expect(blob).not.toContain("secret");
    expect(blob).not.toContain("path.ts");
    expect(blob).not.toContain("m-1");
  });

  it("fails closed for another user's key and for garbage", () => {
    const blob = sealLayout(snap, usk);
    expect(openLayout(blob, generateSigningKeyPair().secretKey)).toBeNull();
    expect(openLayout("not json", usk)).toBeNull();
    expect(openLayout("{}", usk)).toBeNull();
  });

  it("reports a decrypted-but-newer snapshot as foreign", () => {
    const future = { ...snap, v: LAYOUT_SNAPSHOT_VERSION + 1 };
    // seal bypasses validation on purpose: a future build wrote this legitimately
    expect(openLayout(sealLayout(future as LayoutSnapshot, usk), usk)).toBe("foreign");
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `cd packages/client && corepack pnpm vitest run src/crypto/layoutSeal.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

```ts
// packages/client/src/crypto/layoutSeal.ts
/**
 * Per-user encryption for roaming layout blobs (spec §5). The relay stores the
 * string this produces and can open none of it; every device holding the same
 * account `usk` derives the same key.
 */
import { deriveSubkey, secretboxSeal, secretboxOpen, type Sealed } from "@cadre/crypto";
import { validateSnapshot, type LayoutSnapshot } from "../workbench/layoutSnapshot.js";

const LAYOUT_KEY_CONTEXT = "cadre.layout.v1";

export function sealLayout(snapshot: LayoutSnapshot, uskB64: string): string {
  const key = deriveSubkey(uskB64, LAYOUT_KEY_CONTEXT);
  return JSON.stringify(secretboxSeal(JSON.stringify(snapshot), key));
}

/**
 * `null` = unreadable (wrong key, corrupt, malformed). `"foreign"` = decrypted
 * fine but written by a newer build — the caller must clean-restore and close
 * the upload gate rather than treat it as absent (spec §7).
 */
export function openLayout(blob: string, uskB64: string): LayoutSnapshot | "foreign" | null {
  let sealed: Sealed;
  try {
    sealed = JSON.parse(blob) as Sealed;
  } catch {
    return null;
  }
  if (typeof sealed?.nonce !== "string" || typeof sealed?.ciphertext !== "string") return null;
  const key = deriveSubkey(uskB64, LAYOUT_KEY_CONTEXT);
  const plaintext = secretboxOpen(sealed, key);
  if (plaintext === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    return null;
  }
  const result = validateSnapshot(parsed);
  if (result.kind === "ok") return result.snapshot;
  return result.kind === "foreign" ? "foreign" : null;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/client && corepack pnpm vitest run src/crypto/layoutSeal.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/crypto/layoutSeal.ts packages/client/src/crypto/layoutSeal.test.ts
git commit -m "feat(desktop): seal and open roaming layout blobs per user"
```

---

## Task 6: Capture/restore against the live workbench

**Files:**
- Modify: `packages/client/src/workbench/panes.tsx` — extend `SessionPaneApi` (interface near `initSessionPanes`, `panes.tsx:311`) and the returned object (`panes.tsx:701-737`); add exported wrappers next to `openSessionEditor` (`panes.tsx:749`).

No new unit test here — this code needs the real VS Code service graph, which jsdom cannot load (the reason `layoutSnapshot.ts` is pure). It is pinned by the Task 13 e2e. Keep the diff minimal and mechanical: all logic that *can* be pure already lives in Tasks 1–2.

- [ ] **Step 1: Add the numeric constants and imports** (top of `panes.tsx`, beside existing imports)

```ts
import {
  countLeaves,
  normalizeGeometry,
  toGroupLayout,
  LAYOUT_SNAPSHOT_VERSION,
  type LayoutSnapshot,
  type SnapshotGroup,
  type TabRecord,
} from "./layoutSnapshot.js";
import { CADRE_SCHEME, toCadreUri } from "./fsProvider.js";

/** `GroupsOrder.GRID_APPEARANCE` — grid order == DFS order of the layout tree (spec §3). */
const GRID_APPEARANCE = 2;
```

- [ ] **Step 2: Extend the `SessionPaneApi` interface** with:

```ts
  /** Serialize the current editor area. `undefined` when the part has no groups yet. */
  captureLayout(): Promise<LayoutSnapshot | undefined>;
  /**
   * Rebuild the editor area from a snapshot. `guards` are answered by the store —
   * this layer has no roster. Returns what went latent and whether geometry fell
   * back flat (spec §6.5/§7).
   */
  restoreLayout(
    snapshot: LayoutSnapshot,
    guards: { canShowSession(sessionId: string): boolean; canShowFile(machineId: string): boolean },
  ): Promise<{ latent: TabRecord[]; degradedFlat: boolean }>;
  closeAllEditors(): Promise<void>;
  hasDirtyEditors(): boolean;
  /** True when everything saved. */
  saveAllEditors(): Promise<boolean>;
```

- [ ] **Step 3: Implement inside the `initSessionPanes` returned object** (after `isSessionDirty`, before `dispose`)

```ts
      async captureLayout() {
        const part = groupsService.mainPart;
        // Maximize is state, not geometry — but reading sizes requires the grid
        // un-maximized, and capture runs right before the area is torn down
        // anyway (spec §6 step 2), so a momentary toggle is invisible.
        let maximizedGroup: number | null = null;
        const ordered = () => groupsService.getGroups(GRID_APPEARANCE);
        if (part.hasMaximizedGroup()) {
          maximizedGroup = ordered().indexOf(groupsService.activeGroup);
          part.toggleMaximizeGroup();
        }
        const geometry = normalizeGeometry(groupsService.getLayout());
        const groups = ordered();
        if (geometry === null || groups.length === 0) return undefined;
        if (countLeaves(geometry.nodes) !== groups.length) return undefined;

        const snapshotGroups: SnapshotGroup[] = groups.map((group) => {
          const tabs: TabRecord[] = [];
          for (const editor of group.editors) {
            if (editor instanceof SessionEditorInput) {
              tabs.push({ kind: "session", sessionId: editor.sessionId, view: editor.kind });
            } else if (editor.resource?.scheme === CADRE_SCHEME && editor.resource.authority) {
              tabs.push({
                kind: "file",
                machineId: editor.resource.authority,
                path: editor.resource.path,
                pinned: group.isPinned(editor),
              });
            }
            // Anything else (untitled, one-off previews) is deliberately not captured.
          }
          const activeIndex = group.activeEditor ? group.getIndexOfEditor(group.activeEditor) : 0;
          return { tabs, active: Math.max(0, activeIndex) };
        });

        const container = part.contentDimension;
        return {
          v: LAYOUT_SNAPSHOT_VERSION,
          savedAt: new Date().toISOString(),
          viewport: { w: container?.width ?? 0, h: container?.height ?? 0 },
          geometry,
          maximizedGroup,
          groups: snapshotGroups,
          activeGroup: Math.max(0, ordered().indexOf(groupsService.activeGroup)),
          latent: [],
        };
      },

      async restoreLayout(snapshot, guards) {
        await whenEditorPartVisible();
        const latent: TabRecord[] = [];
        let degradedFlat = false;
        try {
          groupsService.applyLayout(toGroupLayout(snapshot.geometry));
        } catch {
          degradedFlat = true; // spec §6 step 5: flat fallback, never a failed switch
        }
        const groups = groupsService.getGroups(GRID_APPEARANCE);

        const openTab = async (tab: TabRecord, groupIndex: number, makeActive: boolean) => {
          const target = degradedFlat ? groupsService.activeGroup : (groups[groupIndex] ?? groupsService.activeGroup);
          const options = { pinned: true, inactive: !makeActive, preserveFocus: true };
          if (tab.kind === "session" && "sessionId" in tab) {
            if (!guards.canShowSession(tab.sessionId as string)) return latent.push(tab), undefined;
            const kind = isSessionViewKind((tab as { view?: unknown }).view) ? (tab as { view: SessionViewKind }).view : DEFAULT_SESSION_VIEW_KIND;
            const existing = findInput(tab.sessionId as string, kind);
            await target.openEditor(existing ?? track(new SessionEditorInput(tab.sessionId as string, kind)), options);
            return undefined;
          }
          if (tab.kind === "file" && "machineId" in tab && "path" in tab) {
            if (!guards.canShowFile(tab.machineId as string)) return latent.push(tab), undefined;
            await editorService.openEditor(
              { resource: toCadreUri(tab.machineId as string, tab.path as string), options },
              target.id,
            );
            return undefined;
          }
          latent.push(tab); // opaque / unknown kind: preserved, never parsed (spec §7)
          return undefined;
        };

        for (let g = 0; g < snapshot.groups.length; g += 1) {
          const group = snapshot.groups[g]!;
          for (let t = 0; t < group.tabs.length; t += 1) {
            const makeActive = g === snapshot.activeGroup && t === group.active;
            await openTab(group.tabs[t]!, g, makeActive);
          }
        }
        const activeTarget = groups[snapshot.activeGroup];
        if (!degradedFlat && activeTarget) groupsService.activateGroup(activeTarget);
        if (!degradedFlat && snapshot.maximizedGroup !== null) {
          const toMaximize = groups[snapshot.maximizedGroup];
          if (toMaximize && !groupsService.mainPart.hasMaximizedGroup()) {
            groupsService.toggleMaximizeGroup(toMaximize);
          }
        }
        return { latent, degradedFlat };
      },

      async closeAllEditors() {
        for (const group of [...groupsService.groups]) {
          await group.closeAllEditors();
        }
      },

      hasDirtyEditors() {
        return groupsService.groups.some((group) => group.editors.some((editor) => editor.isDirty()));
      },

      async saveAllEditors() {
        const result = await editorService.saveAll({ includeUntitled: false });
        return result.success === true;
      },
```

Note: `part.contentDimension` — verify the property exists on `mainPart` while implementing (`grep -n "contentDimension" node_modules/.pnpm/@codingame+monaco-vscode-api@36.0.0/node_modules/@codingame/monaco-vscode-api/vscode/src/vs/workbench/services/editor/common/editorGroupsService.d.ts`); if absent, use `{ w: 0, h: 0 }` — the field is diagnostics-only (spec §3).

- [ ] **Step 4: Add exported wrappers** (after `closeSessionEditor`, `panes.tsx:767`)

```ts
/** Serialize the current editor area (spec §3). */
export async function captureWorkbenchLayout(): Promise<LayoutSnapshot | undefined> {
  return (await initSessionPanes()).captureLayout();
}

/** Rebuild the editor area from a snapshot; returns latent tabs + degradation (spec §7). */
export async function restoreWorkbenchLayout(
  snapshot: LayoutSnapshot,
  guards: { canShowSession(sessionId: string): boolean; canShowFile(machineId: string): boolean },
): Promise<{ latent: TabRecord[]; degradedFlat: boolean }> {
  return (await initSessionPanes()).restoreLayout(snapshot, guards);
}

export async function closeAllWorkbenchEditors(): Promise<void> {
  return (await initSessionPanes()).closeAllEditors();
}

export async function workbenchHasDirtyEditors(): Promise<boolean> {
  return (await initSessionPanes()).hasDirtyEditors();
}

export async function saveAllWorkbenchEditors(): Promise<boolean> {
  return (await initSessionPanes()).saveAllEditors();
}
```

- [ ] **Step 5: Typecheck** (the compile is the test at this layer)

Run: `cd packages/client && corepack pnpm typecheck`
Expected: clean. Fix type drift against the v36 dts (e.g. `saveAll` result field name) here, not later.

- [ ] **Step 6: Commit**

```bash
git add packages/client/src/workbench/panes.tsx
git commit -m "feat(desktop): capture and restore the editor area as a snapshot

The impure half of the layout layer: getLayout()/applyLayout() with
sibling-normalized fractions, tabs reopened in grid-appearance order,
guards answered by the store, maximize re-applied last, and a flat
single-group fallback when applyLayout refuses (spec §6.5)."
```

---

## Task 7: The switch orchestrator

**Files:**
- Create: `packages/client/src/store/layoutSwitch.ts`
- Test: `packages/client/src/store/layoutSwitch.test.ts`

All dependencies injected, so the queue/gate/lineage logic is unit-testable without VS Code.

- [ ] **Step 1: Write the failing tests**

```ts
// packages/client/src/store/layoutSwitch.test.ts
import { beforeEach, describe, expect, it, vi } from "vitest";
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
    closeAll: vi.fn(async () => { events.push("close"); }),
    hasDirty: vi.fn(() => false),
    saveAll: vi.fn(async () => true),
    confirmDirty: vi.fn(async () => "save" as const),
    loadBucket: (key: string) => buckets.get(key),
    saveBucket: (key: string, bucket: LayoutBucket) => { buckets.set(key, bucket); },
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
      hasDirty: vi.fn(() => true),
      confirmDirty: vi.fn(async () => "cancel" as const),
    });
    await createLayoutSwitcher(deps).switchTo("B", "A");
    expect(events).toEqual([]);
    expect(deps.applyActiveKey).not.toHaveBeenCalled();
  });

  it("dirty editors: save proceeds", async () => {
    const { deps } = harness({ hasDirty: vi.fn(() => true) });
    await createLayoutSwitcher(deps).switchTo("B", "A");
    expect(deps.saveAll).toHaveBeenCalled();
    expect(deps.applyActiveKey).toHaveBeenCalledWith("B");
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
```

- [ ] **Step 2: Run to verify failure**

Run: `cd packages/client && corepack pnpm vitest run src/store/layoutSwitch.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

```ts
// packages/client/src/store/layoutSwitch.ts
/**
 * The serialized project-switch flow (spec §6): capture -> close -> restore,
 * one at a time, with capture suppressed while a restore is in flight. All
 * effects are injected; this file owns only ordering, lineage and the gate
 * hand-offs, which is what makes Codex F1's race untestable claims testable.
 */
import { mergeLatent, type LayoutSnapshot, type TabRecord } from "../workbench/layoutSnapshot.js";
import { resolveLayout, type LayoutBucket, type RemoteLayoutEntry } from "./layoutBuckets.js";

export interface RoamingDeps {
  /** Cached remote entry; `undefined` = none known (absent or not yet fetched). */
  resolveRemote(projectKey: string): RemoteLayoutEntry | undefined;
  /** Resolves when the first fetch for this key settles, or after `timeoutMs`. */
  awaitFirstFetch(projectKey: string, timeoutMs: number): Promise<void>;
  /** Encrypt + PUT; internally refuses while the upload gate is closed (spec §6.1). */
  push(projectKey: string, bucket: LayoutBucket): void;
}

export interface SwitchDeps {
  capture(): Promise<LayoutSnapshot | undefined>;
  restore(
    snapshot: LayoutSnapshot,
  ): Promise<{ latent: TabRecord[]; degradedFlat: boolean }>;
  closeAll(): Promise<void>;
  hasDirty(): boolean;
  saveAll(): Promise<boolean>;
  confirmDirty(): Promise<"save" | "cancel">;
  loadBucket(projectKey: string): LayoutBucket | undefined;
  saveBucket(projectKey: string, bucket: LayoutBucket): void;
  roaming: RoamingDeps | undefined;
  notifyRestoreLoss(latentCount: number, degradedFlat: boolean): void;
  /** The dumb store setter (`setActiveProjectKey`) — called only after capture succeeded. */
  applyActiveKey(projectKey: string): void;
}

const FIRST_FETCH_WAIT_MS = 2_000;

export function createLayoutSwitcher(deps: SwitchDeps): {
  switchTo(nextKey: string, currentKey: string): Promise<void>;
} {
  let running: Promise<void> = Promise.resolve();
  let queued: { nextKey: string; currentKey: string } | undefined;

  async function run(nextKey: string, currentKey: string): Promise<void> {
    if (nextKey === currentKey) return;

    // 1. Dirty gate — before any mutation, so cancel is a true no-op (spec §6.1).
    if (deps.hasDirty()) {
      const choice = await deps.confirmDirty();
      if (choice === "cancel") return;
      await deps.saveAll();
    }

    // 2. Capture the outgoing project.
    const captured = await deps.capture();
    if (captured) {
      const existing = deps.loadBucket(currentKey);
      const bucket: LayoutBucket = {
        snapshot: mergeLatent(captured, existing?.snapshot.latent ?? []),
        baseUpdatedAt: existing?.baseUpdatedAt ?? null,
        ...(existing?.noUpload ? { noUpload: true } : {}),
      };
      deps.saveBucket(currentKey, bucket);
      if (!bucket.noUpload) deps.roaming?.push(currentKey, bucket);
    }

    // 3. Only now does the key move — a crash before this leaves the old
    //    project active with its bucket intact (spec §6).
    deps.applyActiveKey(nextKey);

    await deps.closeAll();

    // 4. Resolve the incoming project by lineage.
    if (deps.roaming) await deps.roaming.awaitFirstFetch(nextKey, FIRST_FETCH_WAIT_MS);
    const resolved = resolveLayout(deps.loadBucket(nextKey), deps.roaming?.resolveRemote(nextKey));

    if (resolved.source === "foreign") {
      const existing = deps.loadBucket(nextKey);
      if (existing) deps.saveBucket(nextKey, { ...existing, noUpload: true });
      else {
        // A placeholder bucket carries the flag; it is replaced by the next capture.
        // No snapshot to restore — the workspace stays clean.
      }
      // Record the refusal so the eventual capture cannot upload over the foreign blob.
      deps.saveBucket(nextKey, {
        snapshot: deps.loadBucket(nextKey)?.snapshot ?? emptySnapshot(),
        baseUpdatedAt: resolved.baseUpdatedAt,
        noUpload: true,
      });
      return;
    }

    if (resolved.snapshot === undefined) return; // clean workspace — first time anywhere

    // Write the winner through before restoring, so a crash mid-restore
    // leaves a coherent bucket (spec §7, "failure mid-restore").
    deps.saveBucket(nextKey, { snapshot: resolved.snapshot, baseUpdatedAt: resolved.baseUpdatedAt });

    // 5. Restore.
    const report = await deps.restore(resolved.snapshot);
    if (report.latent.length > 0 || report.degradedFlat) {
      const withLatent = mergeLatent(
        { ...resolved.snapshot, latent: [] },
        [...resolved.snapshot.latent, ...report.latent],
      );
      deps.saveBucket(nextKey, { snapshot: withLatent, baseUpdatedAt: resolved.baseUpdatedAt });
      deps.notifyRestoreLoss(report.latent.length, report.degradedFlat);
    }
  }

  function emptySnapshot(): LayoutSnapshot {
    return {
      v: 1,
      savedAt: new Date().toISOString(),
      viewport: { w: 0, h: 0 },
      geometry: { orientation: "horizontal", nodes: [{ fraction: 1 }] },
      maximizedGroup: null,
      groups: [{ tabs: [], active: 0 }],
      activeGroup: 0,
      latent: [],
    };
  }

  return {
    switchTo(nextKey, currentKey) {
      // One switch at a time; a queued-but-unstarted switch is superseded (spec §6).
      if (queued) {
        queued = { nextKey, currentKey: queued.currentKey };
        return running;
      }
      queued = { nextKey, currentKey };
      running = running.then(async () => {
        while (queued) {
          const job = queued;
          queued = undefined;
          await run(job.nextKey, job.currentKey);
        }
      });
      return running;
    },
  };
}
```

Wait — the supersede loop above has a subtle bug the tests catch: `queued` is consumed at loop top, but a switch requested **while `run` executes** must start after it. Re-read the test "serializes rapid A->B->C": the implementation as written handles it (second `switchTo` sees `queued === undefined` because the loop consumed it, so it re-queues and chains onto `running` which is still the same in-flight promise — the `while` picks it up). Trace it against the tests; if the supersede test fails, fix the queue (`queued` re-set inside the loop is picked up by the `while`) rather than the tests.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/client && corepack pnpm vitest run src/store/layoutSwitch.test.ts`
Expected: PASS. The queue tests are the point — do not weaken them to pass.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/store/layoutSwitch.ts packages/client/src/store/layoutSwitch.test.ts
git commit -m "feat(desktop): serialized project-switch flow over layout buckets

capture -> apply key -> close -> resolve by lineage -> restore, one
switch at a time with supersede (Codex F1); foreign snapshots restore
clean and close the upload gate (Codex F7); latent tabs re-enter the
bucket and are reported once (Codex F8)."
```

---

## Task 8: Roaming client — prefetch, gate, push

**Files:**
- Create: `packages/client/src/store/layoutRoaming.ts`
- Test: `packages/client/src/store/layoutRoaming.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
// packages/client/src/store/layoutRoaming.test.ts
import { describe, expect, it, vi } from "vitest";
import { generateSigningKeyPair } from "@cadre/crypto";
import { createLayoutRoaming } from "./layoutRoaming.js";
import { sealLayout } from "../crypto/layoutSeal.js";
import { LAYOUT_SNAPSHOT_VERSION, type LayoutSnapshot } from "../workbench/layoutSnapshot.js";

const usk = generateSigningKeyPair().secretKey;
const snap: LayoutSnapshot = {
  v: LAYOUT_SNAPSHOT_VERSION,
  savedAt: "2026-08-13T00:00:00.000Z",
  viewport: { w: 800, h: 600 },
  geometry: { orientation: "horizontal", nodes: [{ fraction: 1 }] },
  maximizedGroup: null,
  groups: [{ tabs: [{ kind: "file", machineId: "m", path: "/r.ts", pinned: false }], active: 0 }],
  activeGroup: 0,
  latent: [],
};

function roamingHarness(routes: Record<string, { status: number; body?: unknown }>) {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: init?.body ? JSON.parse(init.body as string) : undefined });
    const route = routes[`${method} ${url}`] ?? { status: 404 };
    return {
      ok: route.status < 400,
      status: route.status,
      json: async () => route.body ?? {},
    } as Response;
  });
  const roaming = createLayoutRoaming({
    relayUrl: "https://relay",
    token: "jwt",
    workspaceId: "ws-1",
    usk,
    fetchFn: fetchFn as unknown as typeof fetch,
  });
  return { roaming, calls };
}

describe("layout roaming", () => {
  it("prefetch fills the cache and opens the gate; resolveRemote decrypts", async () => {
    const { roaming } = roamingHarness({
      "GET https://relay/workspaces/ws-1/projects/p1/layout": {
        status: 200,
        body: { ciphertext: sealLayout(snap, usk), updatedAt: "T1" },
      },
    });
    await roaming.prefetch(["org:p1"]);
    expect(roaming.resolveRemote("org:p1")).toMatchObject({ updatedAt: "T1" });
    expect((roaming.resolveRemote("org:p1")?.snapshot as LayoutSnapshot).groups[0]?.tabs[0])
      .toMatchObject({ path: "/r.ts" });
  });

  it("a 404 is authoritative: cache empty, gate open (spec §6.1)", async () => {
    const { roaming, calls } = roamingHarness({});
    await roaming.prefetch(["org:p1"]);
    expect(roaming.resolveRemote("org:p1")).toBeUndefined();
    roaming.push("org:p1", { snapshot: snap, baseUpdatedAt: null });
    await vi.waitFor(() => {
      expect(calls.some((c) => c.method === "PUT")).toBe(true);
    });
  });

  it("push is refused while the gate is closed — no blind writes (Codex F2)", async () => {
    const { roaming, calls } = roamingHarness({});
    roaming.push("org:p1", { snapshot: snap, baseUpdatedAt: null }); // never fetched
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
  });

  it("push sends baseUpdatedAt and adopts the acked updatedAt into the cache", async () => {
    const { roaming, calls } = roamingHarness({
      "GET https://relay/workspaces/ws-1/projects/p1/layout": { status: 404 },
      "PUT https://relay/workspaces/ws-1/projects/p1/layout": { status: 200, body: { updatedAt: "T2" } },
    });
    await roaming.prefetch(["org:p1"]);
    roaming.push("org:p1", { snapshot: snap, baseUpdatedAt: null });
    await vi.waitFor(() => {
      const put = calls.find((c) => c.method === "PUT");
      expect(put?.body).toMatchObject({ baseUpdatedAt: null });
    });
    await vi.waitFor(() => {
      expect(roaming.resolveRemote("org:p1")?.updatedAt).toBe("T2");
    });
  });

  it("a 409 refetches and the remote wins in the cache (spec §4)", async () => {
    const { roaming } = roamingHarness({
      "GET https://relay/workspaces/ws-1/projects/p1/layout": {
        status: 200,
        body: { ciphertext: sealLayout(snap, usk), updatedAt: "T3" },
      },
      "PUT https://relay/workspaces/ws-1/projects/p1/layout": { status: 409, body: { updatedAt: "T3" } },
    });
    await roaming.prefetch(["org:p1"]);
    roaming.push("org:p1", { snapshot: snap, baseUpdatedAt: "T1" });
    await vi.waitFor(() => {
      expect(roaming.resolveRemote("org:p1")?.updatedAt).toBe("T3");
    });
  });

  it("an undecryptable blob resolves as foreign (fail closed, never clean-overwrite)", async () => {
    const stranger = generateSigningKeyPair().secretKey;
    const { roaming } = roamingHarness({
      "GET https://relay/workspaces/ws-1/projects/p1/layout": {
        status: 200,
        body: { ciphertext: sealLayout(snap, stranger), updatedAt: "T1" },
      },
    });
    await roaming.prefetch(["org:p1"]);
    expect(roaming.resolveRemote("org:p1")?.snapshot).toBe("foreign");
  });

  it("awaitFirstFetch resolves immediately once fetched and times out when never fetched", async () => {
    const { roaming } = roamingHarness({});
    await roaming.prefetch(["org:p1"]);
    await roaming.awaitFirstFetch("org:p1", 5); // resolved, no wait
    const start = Date.now();
    await roaming.awaitFirstFetch("org:never", 30);
    expect(Date.now() - start).toBeGreaterThanOrEqual(25);
  });

  it("non-org keys are ignored (cwd: projects do not roam, spec §4)", async () => {
    const { roaming, calls } = roamingHarness({});
    await roaming.prefetch(["cwd:/repo"]);
    roaming.push("cwd:/repo", { snapshot: snap, baseUpdatedAt: null });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toHaveLength(0);
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `cd packages/client && corepack pnpm vitest run src/store/layoutRoaming.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

```ts
// packages/client/src/store/layoutRoaming.ts
/**
 * Relay tier of per-project layouts (spec §4/§6.1): prefetch-and-cache, the
 * upload gate (no PUT before this session's first authoritative GET), and
 * optimistic-concurrency pushes. The switch path never blocks on this module
 * beyond `awaitFirstFetch`'s bound.
 */
import { openLayout, sealLayout } from "../crypto/layoutSeal.js";
import type { LayoutBucket, RemoteLayoutEntry } from "./layoutBuckets.js";

const ORG_PREFIX = "org:";

export interface LayoutRoamingConfig {
  relayUrl: string;
  token: string;
  workspaceId: string;
  usk: string;
  fetchFn?: typeof fetch;
}

export interface LayoutRoaming {
  prefetch(projectKeys: string[]): Promise<void>;
  resolveRemote(projectKey: string): RemoteLayoutEntry | undefined;
  awaitFirstFetch(projectKey: string, timeoutMs: number): Promise<void>;
  push(projectKey: string, bucket: LayoutBucket): void;
}

export function createLayoutRoaming(config: LayoutRoamingConfig): LayoutRoaming {
  const fetchFn = config.fetchFn ?? fetch;
  const cache = new Map<string, RemoteLayoutEntry>();          // projectId -> entry
  const fetched = new Map<string, Promise<void>>();            // projectId -> first fetch settled (the gate)
  const headers = { authorization: `Bearer ${config.token}`, "content-type": "application/json" };

  const projectIdOf = (key: string): string | undefined =>
    key.startsWith(ORG_PREFIX) ? key.slice(ORG_PREFIX.length) : undefined;

  const layoutUrl = (projectId: string): string =>
    `${config.relayUrl}/workspaces/${config.workspaceId}/projects/${projectId}/layout`;

  async function fetchOne(projectId: string): Promise<void> {
    try {
      const response = await fetchFn(layoutUrl(projectId), { headers });
      if (response.status === 404) {
        cache.delete(projectId); // authoritative absence — the gate still opens
        return;
      }
      if (!response.ok) throw new Error(`layout GET ${response.status}`);
      const body = (await response.json()) as { ciphertext: string; updatedAt: string };
      const opened = openLayout(body.ciphertext, config.usk);
      // Unreadable (`null`) is indistinguishable from foreign for safety purposes:
      // something is there that this client must not overwrite. Fail closed.
      cache.set(projectId, { snapshot: opened === null ? "foreign" : opened, updatedAt: body.updatedAt });
    } catch (error) {
      fetched.delete(projectId); // a failed fetch is not authoritative — the gate stays closed
      throw error;
    }
  }

  return {
    async prefetch(projectKeys) {
      await Promise.all(
        projectKeys
          .map(projectIdOf)
          .filter((id): id is string => id !== undefined)
          .map((id) => {
            const attempt = fetchOne(id).catch(() => {});
            fetched.set(id, attempt);
            return attempt;
          }),
      );
    },

    resolveRemote(projectKey) {
      const id = projectIdOf(projectKey);
      return id === undefined ? undefined : cache.get(id);
    },

    async awaitFirstFetch(projectKey, timeoutMs) {
      const id = projectIdOf(projectKey);
      if (id === undefined) return;
      const pending = fetched.get(id);
      if (pending === undefined) {
        await new Promise((resolve) => setTimeout(resolve, timeoutMs));
        return;
      }
      await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
    },

    push(projectKey, bucket) {
      const id = projectIdOf(projectKey);
      if (id === undefined) return;
      if (!fetched.has(id)) return; // the upload gate (spec §6.1): no blind writes
      void (async () => {
        try {
          const response = await fetchFn(layoutUrl(id), {
            method: "PUT",
            headers,
            body: JSON.stringify({
              ciphertext: sealLayout(bucket.snapshot, config.usk),
              baseUpdatedAt: bucket.baseUpdatedAt,
            }),
          });
          if (response.status === 409) {
            await fetchOne(id); // remote wins; the next resolve picks it up (spec §4)
            return;
          }
          if (!response.ok) return; // fire-and-forget: a failed push never blocks a switch
          const body = (await response.json()) as { updatedAt: string };
          cache.set(id, { snapshot: bucket.snapshot, updatedAt: body.updatedAt });
        } catch {
          // Offline push: dropped. The bucket keeps the state; the gate design
          // means the next successful session pushes it through lineage rules.
        }
      })();
    },
  };
}
```

Note the push-ack cache update also has to update the **bucket's** `baseUpdatedAt` — that wiring happens in Task 11 (the caller passes a callback), or simpler: the switcher reloads the bucket on next switch and the cache carries the newer `updatedAt`, so `resolveLayout` sees remote-wins with identical content. Trace `resolveLayout(local(base=null), remote(T2, same content))` → remote wins, bucket rewritten with `baseUpdatedAt: T2`. Correct without extra wiring — same content, lineage repaired. Leave as designed.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd packages/client && corepack pnpm vitest run src/store/layoutRoaming.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src/store/layoutRoaming.ts packages/client/src/store/layoutRoaming.test.ts
git commit -m "feat(desktop): layout roaming client with an upload gate

Prefetch-and-cache per workspace, PUT with baseUpdatedAt and 409
refetch, and the no-blind-writes gate: nothing uploads before this
session's first authoritative GET for that project (Codex F2). An
unreadable blob fails closed as foreign."
```

---

## Task 9: Protocol types + relay store + Prisma model

**Files:**
- Modify: `packages/protocol/src/relay.ts` (append near the org-tree types, `relay.ts:760`)
- Modify: `packages/relay/src/store.ts` (row type + `RelayStore` interface + in-memory impl)
- Modify: `packages/relay/src/store-prisma.ts` (Prisma impl)
- Modify: `packages/relay/prisma/schema.prisma` (new model)
- Test: `packages/relay/src/store.test.ts` (append)

- [ ] **Step 1: Protocol types** (append to `packages/protocol/src/relay.ts`; follow the file's existing zod style)

```ts
/** Per-user encrypted layout blob (spec 2026-08-13 §4). The relay stores ciphertext only. */
export const LayoutBlobInfo = z.object({
  ciphertext: z.string(),
  updatedAt: z.string(),
});
export type LayoutBlobInfo = z.infer<typeof LayoutBlobInfo>;

export const LayoutBlobPutRequest = z.object({
  /** 64 KB backstop (spec §4); a snapshot is a few KB. */
  ciphertext: z.string().min(1).max(64 * 1024),
  /** Lineage base for optimistic concurrency; null = creating. */
  baseUpdatedAt: z.string().nullable(),
});
export type LayoutBlobPutRequest = z.infer<typeof LayoutBlobPutRequest>;

export const LayoutBlobPutResult = z.object({ updatedAt: z.string() });
export type LayoutBlobPutResult = z.infer<typeof LayoutBlobPutResult>;
```

Then: `cd packages/protocol && corepack pnpm build && corepack pnpm test` — expected clean.

- [ ] **Step 2: Write the failing store tests** (append to `packages/relay/src/store.test.ts`, following its existing per-method style — read a neighbouring `describe` first and match it)

```ts
describe("layout blobs", () => {
  it("put creates, get round-trips, per (user, workspace, project)", async () => {
    const row = await store.putLayoutBlob({
      userId: "u1", workspaceId: "w1", projectId: "p1", ciphertext: "blob-a", baseUpdatedAt: null,
    });
    expect(row).not.toBe("conflict");
    const found = await store.findLayoutBlob("u1", "w1", "p1");
    expect(found?.ciphertext).toBe("blob-a");
    expect(await store.findLayoutBlob("u2", "w1", "p1")).toBeNull(); // another user: absent
  });

  it("update requires the current updatedAt as base; a stale base conflicts", async () => {
    const first = await store.putLayoutBlob({
      userId: "u1", workspaceId: "w1", projectId: "p1", ciphertext: "v1", baseUpdatedAt: null,
    });
    if (first === "conflict") throw new Error("unexpected");
    const second = await store.putLayoutBlob({
      userId: "u1", workspaceId: "w1", projectId: "p1", ciphertext: "v2",
      baseUpdatedAt: first.updatedAt.toISOString(),
    });
    expect(second).not.toBe("conflict");
    // stale base (the first revision) now conflicts
    expect(await store.putLayoutBlob({
      userId: "u1", workspaceId: "w1", projectId: "p1", ciphertext: "v3",
      baseUpdatedAt: first.updatedAt.toISOString(),
    })).toBe("conflict");
    // creating over an existing row conflicts too
    expect(await store.putLayoutBlob({
      userId: "u1", workspaceId: "w1", projectId: "p1", ciphertext: "v3", baseUpdatedAt: null,
    })).toBe("conflict");
  });

  it("sums a user's layout bytes per workspace for the quota", async () => {
    await store.putLayoutBlob({ userId: "u1", workspaceId: "w1", projectId: "p1", ciphertext: "aaaa", baseUpdatedAt: null });
    await store.putLayoutBlob({ userId: "u1", workspaceId: "w1", projectId: "p2", ciphertext: "bb", baseUpdatedAt: null });
    await store.putLayoutBlob({ userId: "u2", workspaceId: "w1", projectId: "p1", ciphertext: "cccccc", baseUpdatedAt: null });
    expect(await store.sumLayoutBytes("u1", "w1")).toBe(6);
  });
});
```

Run: `cd packages/relay && corepack pnpm test -- store.test` → FAIL (methods missing).

- [ ] **Step 3: Store types + interface + in-memory implementation** (`packages/relay/src/store.ts`)

Row type beside the other row types (~`store.ts:204`):

```ts
export type LayoutBlobRow = {
  userId: string;
  workspaceId: string;
  projectId: string;
  ciphertext: string;
  updatedAt: Date;
};
```

Interface methods beside the workspace-project methods (~`store.ts:434`):

```ts
  findLayoutBlob(userId: string, workspaceId: string, projectId: string): Promise<LayoutBlobRow | null>;
  /** Lineage-checked upsert: "conflict" when baseUpdatedAt does not match the stored revision. */
  putLayoutBlob(input: {
    userId: string; workspaceId: string; projectId: string;
    ciphertext: string; baseUpdatedAt: string | null;
  }): Promise<LayoutBlobRow | "conflict">;
  sumLayoutBytes(userId: string, workspaceId: string): Promise<number>;
```

In-memory implementation (inside the memory store class, beside its workspace methods; the class keeps rows in Maps — follow its container style):

```ts
  private layoutBlobs = new Map<string, LayoutBlobRow>(); // `${userId}\u0000${workspaceId}\u0000${projectId}`

  async findLayoutBlob(userId: string, workspaceId: string, projectId: string): Promise<LayoutBlobRow | null> {
    return this.layoutBlobs.get(`${userId}\u0000${workspaceId}\u0000${projectId}`) ?? null;
  }

  async putLayoutBlob(input: {
    userId: string; workspaceId: string; projectId: string;
    ciphertext: string; baseUpdatedAt: string | null;
  }): Promise<LayoutBlobRow | "conflict"> {
    const key = `${input.userId}\u0000${input.workspaceId}\u0000${input.projectId}`;
    const existing = this.layoutBlobs.get(key);
    if (existing && input.baseUpdatedAt !== existing.updatedAt.toISOString()) return "conflict";
    if (!existing && input.baseUpdatedAt !== null) return "conflict";
    // Strictly-later stamp even within one millisecond, so lineage strings never repeat.
    const now = new Date(Math.max(Date.now(), (existing?.updatedAt.getTime() ?? 0) + 1));
    const row: LayoutBlobRow = {
      userId: input.userId, workspaceId: input.workspaceId, projectId: input.projectId,
      ciphertext: input.ciphertext, updatedAt: now,
    };
    this.layoutBlobs.set(key, row);
    return row;
  }

  async sumLayoutBytes(userId: string, workspaceId: string): Promise<number> {
    let total = 0;
    for (const row of this.layoutBlobs.values()) {
      if (row.userId === userId && row.workspaceId === workspaceId) total += row.ciphertext.length;
    }
    return total;
  }
```

- [ ] **Step 4: Prisma schema + prisma impl**

`packages/relay/prisma/schema.prisma` (beside `Share`):

```prisma
model LayoutBlob {
  userId      String
  workspaceId String
  projectId   String
  ciphertext  String
  updatedAt   DateTime @updatedAt

  @@id([userId, workspaceId, projectId])
  @@index([workspaceId])
}
```

`packages/relay/src/store-prisma.ts` (beside the workspace methods; match the class's `this.prisma` style):

```ts
  async findLayoutBlob(userId: string, workspaceId: string, projectId: string): Promise<LayoutBlobRow | null> {
    return this.prisma.layoutBlob.findUnique({
      where: { userId_workspaceId_projectId: { userId, workspaceId, projectId } },
    });
  }

  async putLayoutBlob(input: {
    userId: string; workspaceId: string; projectId: string;
    ciphertext: string; baseUpdatedAt: string | null;
  }): Promise<LayoutBlobRow | "conflict"> {
    const where = {
      userId_workspaceId_projectId: {
        userId: input.userId, workspaceId: input.workspaceId, projectId: input.projectId,
      },
    };
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.layoutBlob.findUnique({ where });
      if (existing && input.baseUpdatedAt !== existing.updatedAt.toISOString()) return "conflict" as const;
      if (!existing && input.baseUpdatedAt !== null) return "conflict" as const;
      return tx.layoutBlob.upsert({
        where,
        create: {
          userId: input.userId, workspaceId: input.workspaceId, projectId: input.projectId,
          ciphertext: input.ciphertext,
        },
        update: { ciphertext: input.ciphertext },
      });
    });
  }

  async sumLayoutBytes(userId: string, workspaceId: string): Promise<number> {
    const rows = await this.prisma.layoutBlob.findMany({
      where: { userId, workspaceId },
      select: { ciphertext: true },
    });
    return rows.reduce((total, row) => total + row.ciphertext.length, 0);
  }
```

Then regenerate the client and create the migration file:

```bash
cd packages/relay && corepack pnpm prisma:generate
corepack pnpm exec prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma  # only if the repo tracks migrations; check `ls prisma/migrations` first — if absent, generation alone is the repo's convention
```

Check `ls packages/relay/prisma/` — **follow whatever the repo already does for schema changes** (the Phase 0a work shipped `prisma migrate deploy` support, so if `prisma/migrations/` exists, add a migration with `prisma migrate dev --name layout-blobs --create-only`).

- [ ] **Step 5: Run the store tests**

Run: `cd packages/relay && corepack pnpm test -- store.test`
Expected: PASS (memory impl; the Prisma twin is exercised by the `CADRE_LIVE_RELAY=1` suite, unchanged here).

- [ ] **Step 6: Commit**

```bash
git add packages/protocol/src/relay.ts packages/relay/src/store.ts packages/relay/src/store-prisma.ts packages/relay/prisma/
git commit -m "feat(relay): layout blob storage with lineage-checked writes

Per-(user, workspace, project) ciphertext rows; putLayoutBlob refuses
a write whose baseUpdatedAt is not the stored revision, which is the
whole cross-device conflict story (spec 2026-08-13 §4)."
```

---

## Task 10: Relay routes

**Files:**
- Modify: `packages/relay/src/app.ts` (beside the workspace-project routes, ~`app.ts:904`)
- Test: `packages/relay/src/layouts.routes.test.ts` (new; copy the harness style from `org.routes.test.ts` — in-process app + memory store + seeded users/workspaces)

- [ ] **Step 1: Write the failing route tests**

Read `packages/relay/src/org.routes.test.ts` first for the harness (app bootstrap, auth token minting, seeded workspace membership). Then:

```ts
// packages/relay/src/layouts.routes.test.ts — harness imports copied from org.routes.test.ts
import { describe, expect, it } from "vitest";
// ... same buildTestApp/seed helpers as org.routes.test.ts ...

describe("layout blob routes", () => {
  it("PUT then GET round-trips for a member; userId comes from the JWT", async () => {
    // seed: workspace w1 with member alice (any role), project p1 in w1
    const put = await request(app, alice, "PUT", "/workspaces/w1/projects/p1/layout", {
      ciphertext: "blob", baseUpdatedAt: null,
    });
    expect(put.statusCode).toBe(200);
    const { updatedAt } = put.json();
    const get = await request(app, alice, "GET", "/workspaces/w1/projects/p1/layout");
    expect(get.json()).toEqual({ ciphertext: "blob", updatedAt });
  });

  it("another member GETs 404 for alice's blob (per-user isolation)", async () => {
    await request(app, alice, "PUT", "/workspaces/w1/projects/p1/layout", { ciphertext: "blob", baseUpdatedAt: null });
    expect((await request(app, bob, "GET", "/workspaces/w1/projects/p1/layout")).statusCode).toBe(404);
  });

  it("non-members are refused; a project outside the workspace is refused (pid ∈ wid, Codex F6)", async () => {
    expect((await request(app, stranger, "GET", "/workspaces/w1/projects/p1/layout")).statusCode).toBe(401);
    // p2 belongs to w2, requested under w1:
    expect((await request(app, alice, "PUT", "/workspaces/w1/projects/p2-of-w2/layout", {
      ciphertext: "x", baseUpdatedAt: null,
    })).statusCode).toBe(404);
  });

  it("stale base -> 409 with the current updatedAt", async () => {
    const first = (await request(app, alice, "PUT", "/workspaces/w1/projects/p1/layout", {
      ciphertext: "v1", baseUpdatedAt: null,
    })).json();
    await request(app, alice, "PUT", "/workspaces/w1/projects/p1/layout", {
      ciphertext: "v2", baseUpdatedAt: first.updatedAt,
    });
    const conflict = await request(app, alice, "PUT", "/workspaces/w1/projects/p1/layout", {
      ciphertext: "v3", baseUpdatedAt: first.updatedAt,
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().updatedAt).toBeDefined();
  });

  it("oversize and over-quota are 413", async () => {
    expect((await request(app, alice, "PUT", "/workspaces/w1/projects/p1/layout", {
      ciphertext: "x".repeat(64 * 1024 + 1), baseUpdatedAt: null,
    })).statusCode).toBe(413);
  });
});
```

Run: `cd packages/relay && corepack pnpm vitest run src/layouts.routes.test.ts` → FAIL (404 route not found).

- [ ] **Step 2: Implement the routes** (in `app.ts`, after the workspace-project routes; import `LayoutBlobPutRequest` from `@cadre/protocol`)

```ts
  /** Per-user encrypted layout blobs (spec 2026-08-13 §4). Any member role may read/write its own. */
  const LAYOUT_QUOTA_BYTES = 1024 * 1024; // per user per workspace — a backstop, ~16 full blobs

  async function layoutRouteContext(request: FastifyRequest, reply: FastifyReply) {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply), null;
    const { wid, pid } = request.params as { wid: string; pid: string };
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: wid });
    if (role === null) return sendUnauthorized(reply), null;
    const project = await deps.store.findWorkspaceProject(pid);
    if (project === null || project.workspaceId !== wid) {
      return reply.code(404).send({ error: { kind: "not-found" } }), null;
    }
    return { principal, wid, pid };
  }

  app.get("/workspaces/:wid/projects/:pid/layout", async (request, reply) => {
    const ctx = await layoutRouteContext(request, reply);
    if (ctx === null) return;
    const blob = await deps.store.findLayoutBlob(ctx.principal.id, ctx.wid, ctx.pid);
    if (blob === null) return reply.code(404).send({ error: { kind: "not-found" } });
    return { ciphertext: blob.ciphertext, updatedAt: blob.updatedAt.toISOString() };
  });

  app.put("/workspaces/:wid/projects/:pid/layout", async (request, reply) => {
    const ctx = await layoutRouteContext(request, reply);
    if (ctx === null) return;
    const parsed = LayoutBlobPutRequest.safeParse(request.body);
    if (!parsed.success) {
      const oversize = typeof (request.body as { ciphertext?: unknown })?.ciphertext === "string"
        && ((request.body as { ciphertext: string }).ciphertext.length > 64 * 1024);
      return reply.code(oversize ? 413 : 400).send(oversize ? { error: { kind: "too-large" } } : BAD_REQUEST);
    }
    const existing = await deps.store.findLayoutBlob(ctx.principal.id, ctx.wid, ctx.pid);
    const already = await deps.store.sumLayoutBytes(ctx.principal.id, ctx.wid);
    const delta = parsed.data.ciphertext.length - (existing?.ciphertext.length ?? 0);
    if (already + delta > LAYOUT_QUOTA_BYTES) {
      return reply.code(413).send({ error: { kind: "quota-exceeded" } });
    }
    const row = await deps.store.putLayoutBlob({
      userId: ctx.principal.id, workspaceId: ctx.wid, projectId: ctx.pid,
      ciphertext: parsed.data.ciphertext, baseUpdatedAt: parsed.data.baseUpdatedAt,
    });
    if (row === "conflict") {
      const current = await deps.store.findLayoutBlob(ctx.principal.id, ctx.wid, ctx.pid);
      return reply.code(409).send({ updatedAt: current?.updatedAt.toISOString() ?? null });
    }
    return { updatedAt: row.updatedAt.toISOString() };
  });
```

Adjust helper-return idioms (`sendUnauthorized`, `BAD_REQUEST`, `FastifyRequest` imports) to match the file's existing routes exactly — copy from `app.ts:687-730`.

- [ ] **Step 3: Run the route tests**

Run: `cd packages/relay && corepack pnpm vitest run src/layouts.routes.test.ts`
Expected: PASS.

- [ ] **Step 4: Run the full relay suite** (route additions can break the app-boot tests)

Run: `cd packages/relay && corepack pnpm test`
Expected: PASS (modulo the known-flaky `live.test.ts` timing test — re-run once if it alone fails; see memory `cadre-macos-test-failures`).

- [ ] **Step 5: Commit**

```bash
git add packages/relay/src/app.ts packages/relay/src/layouts.routes.test.ts
git commit -m "feat(relay): layout blob endpoints with pid-in-workspace and quota checks

GET/PUT keyed by the JWT principal — a client can neither name another
user nor mint rows for foreign projects (Codex F6); stale-base writes
answer 409 with the current revision."
```

---

## Task 11: Wire the switcher into the client

**Files:**
- Modify: `packages/client/src/components/ProjectSwitcher.tsx:127` (route the select through the switcher)
- Modify: `packages/client/src/store/store.ts` (hold the switcher + confirm-dialog state)
- Modify: `packages/client/src/components/AppShell.tsx` (render the dirty-confirm dialog)
- Modify: `packages/client/src/store/controller.ts` (create roaming on relay-context connect; prefetch after the org tree loads)
- Test: `packages/client/src/components/ProjectSwitcher.test.tsx` (extend)

This is deliberate glue — each piece is one seam:

- [ ] **Step 1: Store state.** Add to the store (beside `setActiveProjectKey`, `store.ts:861`):

```ts
  /** Set while a switch waits on the dirty prompt; AppShell renders the dialog. */
  dirtyConfirm?: { resolve: (choice: "save" | "cancel") => void };
```

with actions `requestDirtyConfirm(): Promise<"save" | "cancel">` (creates the pending entry) and `answerDirtyConfirm(choice)` (resolves + clears). Follow the store's existing action idioms.

- [ ] **Step 2: Build the switcher once per context** in a new small module `packages/client/src/store/layoutWiring.ts`:

```ts
// packages/client/src/store/layoutWiring.ts
/** Composition root for the layout layer: binds the pure switcher to the live workbench + store. */
import {
  captureWorkbenchLayout,
  restoreWorkbenchLayout,
  closeAllWorkbenchEditors,
  workbenchHasDirtyEditors,
  saveAllWorkbenchEditors,
} from "../workbench/panes.js";
import { createLayoutSwitcher } from "./layoutSwitch.js";
import { loadLayoutBucket, saveLayoutBucket } from "./layoutBuckets.js";
import type { LayoutRoaming } from "./layoutRoaming.js";
import type { StoreApi } from "./store.js"; // use the store's actual exported types

export function wireLayoutSwitcher(store: StoreApi, contextId: string, roaming: LayoutRoaming | undefined) {
  // Constructed once per context. `initialKey` seeds the switcher's private
  // live-key ledger from the store's activeProjectKey at construction time;
  // the switcher must never be reconstructed mid-flight — a fresh ledger
  // would forget which project's layout is actually live.
  return createLayoutSwitcher({
    capture: () => captureWorkbenchLayout(),
    restore: (snapshot) =>
      restoreWorkbenchLayout(snapshot, {
        canShowSession: (id) => store.getState().sessions.has(id),
        canShowFile: (machineId) => store.getState().isMachineReachable(machineId),
      }),
    closeAll: () => closeAllWorkbenchEditors(),
    hasDirty: () => workbenchHasDirtyEditors(),
    saveAll: () => saveAllWorkbenchEditors(),
    confirmDirty: () => store.getState().requestDirtyConfirm(),
    loadBucket: (key) => loadLayoutBucket(contextId, key),
    saveBucket: (key, bucket) => saveLayoutBucket(contextId, key, bucket),
    roaming,
    notifyRestoreLoss: (count, flat) => store.getState().pushNotice(
      flat ? `Layout restored flat; ${count} tabs could not be restored` : `${count} tabs could not be restored`,
    ),
    applyActiveKey: (key) => store.getState().setActiveProjectKey(key),
  }, store.getState().activeProjectKey);
}
```

Resolve during implementation (they are one-line lookups, not design questions): the store's real names for the session map, machine-online lookup, and notice/toast action — find them with `grep -n "sessions\b\|machines\b\|notice" packages/client/src/store/store.ts`. The "make `hasDirty` async" step originally flagged here was already done in Task 7 (`SwitchDeps.hasDirty(): Promise<boolean>`, awaited in `run()`), so the wiring above passes `workbenchHasDirtyEditors` straight through.

- [ ] **Step 3: Route the UI through it.** In `ProjectSwitcher.tsx:127`, replace `onSelect={() => setActiveProjectKey(entry.key)}` with a call to the wired switcher (exposed via the store/controller — e.g. `switchProject(entry.key)` action that internally calls `switcher.switchTo(entry.key)`). There is **no store sampling for the old key**: the switcher owns the live-key ledger, and a caller-sampled "current key" was the corruptible half (any abort before `applyActiveKey` desynchronizes it). In `AppShell.tsx`, render a minimal confirm dialog when `dirtyConfirm` is set (two buttons: Save all / Cancel), using the app's existing dialog component (`grep -rn "Dialog" packages/client/src/components/ | head` and reuse).

- [ ] **Step 4: Controller wiring.** In `controller.ts`, where a relay context finishes loading the org tree (find with `grep -n "org" packages/client/src/store/controller.ts | head -20`): create `createLayoutRoaming({ relayUrl, token, workspaceId, usk, ... })` **only when the account has a `usk`** (spec: no usk → local-only), call `roaming.prefetch(projectKeys)` with the workspace's `org:<projectId>` keys, and rebuild the wired switcher for the context. For the local context, wire with `roaming: undefined`.

- [ ] **Step 5: Extend the ProjectSwitcher test** — selecting a project calls the switch action rather than raw `setActiveProjectKey` (mock the action; assert it was called with the entry key). Follow the existing test file's render harness.

- [ ] **Step 6: Run the client suite + typecheck**

Run: `cd packages/client && corepack pnpm typecheck && corepack pnpm test`
Expected: PASS. Known pre-existing failure on this machine: `sidebar-panes.test.tsx` "runs no clock while the chat section is hidden" — pre-dates this work (see memory `cadre-macos-test-failures`); anything else red is yours.

- [ ] **Step 7: Commit**

```bash
git add packages/client/src
git commit -m "feat(desktop): project switching swaps the editor layout

Routes the switcher through capture/close/restore with the dirty
prompt, wires roaming per relay context when the account has a usk,
and prefetches the workspace's blobs at connect (spec §6)."
```

---

## Task 12: Boot alignment + `dockLayout` removal

**Files:**
- Modify: `packages/client/src/store/store.ts` (remove `dockLayout` field, setter `setDockLayout` at `:854`, persisted-shape entry at `:334`, state decl at `:229`)
- Modify: `packages/client/src/scenarios/registry.tsx:461` (drop the reset reference)
- Modify: `packages/client/src/store/store.test.ts:499` (drop the dockLayout test)
- Test: run the store suite

- [ ] **Step 1: Remove the field and its references.** `grep -rn "dockLayout" packages/client/src/` must return zero rows afterwards. Old settings blobs containing the key are ignored by the reader (fields are picked, not spread — verify by reading `loadSettings`, `store.ts:354-370`; if it spreads, add an explicit `delete`).

- [ ] **Step 2: Run the client store tests**

Run: `cd packages/client && corepack pnpm vitest run src/store/store.test.ts`
Expected: PASS with the dockLayout case removed.

- [ ] **Step 3: Commit**

```bash
git add packages/client/src
git commit -m "chore(desktop): drop the vestigial dockLayout setting

Kept one release as views-mode rollback insurance; the release
shipped. cadre.settings never syncs across devices, so removal has
no version-skew surface (spec §8)."
```

---

## Task 13: e2e — the new switch semantics

**Files:**
- Modify: `packages/client/e2e/workbench.spec.ts:406-432` (rewrite the pinned test)
- Create: `packages/client/e2e/layout-switch.spec.ts`

Use the existing harness idioms: `gotoScenario(page, "workbench-multi-root")`, `selectProject(page, name)`, `window.__cadreWorkbench.openFile(path)`, `reloadWorkbench(page)`, tab locator `.tabs-container .tab` (all visible in `workbench.spec.ts:390-432`).

- [ ] **Step 1: Rewrite the pinned test** (replace `workbench.spec.ts:416-432`)

```ts
  /**
   * The 2026-08-13 layout spec **overturns** the old "tabs survive a project
   * switch" assertion (spec §2 records why the old behaviour was collateral
   * from a storage decision, not a product decision). The editor area now
   * belongs to the active project: switching away captures, switching back
   * restores, and a never-seen project is clean.
   */
  test("switching projects swaps the editor layout, and back restores it", async ({ page }) => {
    await gotoScenario(page, "workbench-multi-root");
    await page.evaluate((path) => window.__cadreWorkbench!.openFile(path), SAMPLE);
    await expect(page.locator(".tabs-container .tab")).toHaveCount(2);

    await selectProject(page, "sidecar");
    // Clean workspace: the never-seen project starts with no tabs.
    await expect(page.locator(".tabs-container .tab")).toHaveCount(0);

    await selectProject(page, "cadre");
    // Back: the captured layout returns, including the file tab.
    await expect
      .poll(async () => (await page.locator(".tabs-container .tab").allInnerTexts()).join(","))
      .toContain("sample.ts");
  });
```

- [ ] **Step 2: New spec file** — `packages/client/e2e/layout-switch.spec.ts`, same imports/helpers as `workbench.spec.ts` (copy its header block):

```ts
test("split fractions and the active tab survive a round-trip", async ({ page }) => {
  await gotoScenario(page, "workbench-multi-root");
  await page.evaluate((path) => window.__cadreWorkbench!.openFile(path), SAMPLE);
  // Split right via the command the workbench already exposes, then measure.
  await page.keyboard.press("Control+\\"); // splits the active editor group
  await expect.poll(() => page.locator(".editor-group-container").count()).toBe(2);

  await selectProject(page, "sidecar");
  await expect.poll(() => page.locator(".editor-group-container").count()).toBe(1);

  await selectProject(page, "cadre");
  await expect.poll(() => page.locator(".editor-group-container").count()).toBe(2);
});

test("rapid double switch lands on the last target with a coherent area", async ({ page }) => {
  await gotoScenario(page, "workbench-multi-root");
  await page.evaluate((path) => window.__cadreWorkbench!.openFile(path), SAMPLE);
  // Two selects without waiting between them — the queue must serialize.
  await selectProject(page, "sidecar");
  await selectProject(page, "cadre");
  await expect
    .poll(async () => (await page.locator(".tabs-container .tab").allInnerTexts()).join(","))
    .toContain("sample.ts");
});

test("a restore-only session tab goes latent, is reported once, and survives the cycle", async ({ page }) => {
  await gotoScenario(page, "workbench-multi-root");
  await openRestoreOnlySession(page); // helper already exists in workbench.spec.ts — lift it
  await selectProject(page, "sidecar");
  await selectProject(page, "cadre");
  // The unknown session cannot re-open, but it must still be in the bucket:
  const buckets = await page.evaluate(() => localStorage.getItem("cadre.layouts"));
  expect(buckets).toContain("session");
});
```

Adjust selectors while implementing against the real DOM (`.editor-group-container` is VS Code's own class — verify with one `page.pause()` run or the screenshot harness); the *assertions'* meaning is fixed, the selectors are not.

- [ ] **Step 3: Run the e2e suite**

Run: `cd packages/client && corepack pnpm test:e2e -- workbench.spec.ts layout-switch.spec.ts`
Expected: PASS. Known machine caveat: 4 *screenshot scenario* captures fail on macOS from the `C:/work/cadre` fixture path (memory `cadre-macos-test-failures`) — those are different tests; these must be green.

- [ ] **Step 4: Commit**

```bash
git add packages/client/e2e/
git commit -m "test(desktop): pin the layout-per-project switch semantics

Rewrites the tabs-survive-project-switch test to its successor
(capture/clean/restore, spec §2) and adds fraction round-trip, rapid
double-switch serialization and latent-tab survival."
```

---

## Task 14: Full verification + spec amendments

**Files:**
- Modify: `docs/superpowers/specs/2026-08-13-per-user-project-layouts-design.md` (two corrections found while planning)

- [ ] **Step 1: Amend the spec** — two claims the implementation corrects:

1. §3 "Capture never needs to un-maximize the live part" → replace with: capture toggles maximize off to read sizes and records `maximizedGroup`; invisible because capture runs immediately before teardown (Task 6 rationale).
2. §7 table, file-tab row: split "machine offline or path gone" — machine offline (store-answerable) → latent; a *missing path on a reachable machine* opens onto the provider's not-found surface instead (the user closes it deliberately; still never silent loss).

- [ ] **Step 2: Full monorepo verification**

```bash
cd /Users/fun/SII/Research/gear/cadre
corepack pnpm -r build && corepack pnpm -r typecheck
REALTMP=$(mktemp -d); TMPDIR=$(cd $REALTMP && pwd -P) corepack pnpm -r --no-bail test
```

Expected: build + typecheck clean; tests green except the pre-existing macOS set recorded in memory `cadre-macos-test-failures` (mirror-discovery 1ms flake, relay live flake, sidebar clock test, cli node-missing test). **Anything outside that list is this feature's regression — fix before proceeding.**

- [ ] **Step 3: Commit**

```bash
git add docs/superpowers/specs/2026-08-13-per-user-project-layouts-design.md
git commit -m "docs(desktop): record two implementation corrections in the layout spec"
```

---

## Task 15: Codex review of the diff

Per CLAUDE.md's review loop — Claude's own review passes first, then one independent Codex pass, then triage:

- [ ] **Step 1:** Run the superpowers code review flow (requesting-code-review skill) over `git diff main...HEAD` scoped to this feature's commits.
- [ ] **Step 2:** Pipe the diff to Codex:

```sh
{ cat <<'PROMPT'
Review this diff implementing per-(user, project) editor layout snapshots with relay roaming
(spec docs/superpowers/specs/2026-08-13-per-user-project-layouts-design.md). Hunt specifically:
switch-queue races, capture during restore, lineage/409 handling, upload-gate bypasses,
latent-tab loss paths, fraction math (per-parent normalization), quota/413 handling,
per-user isolation on the relay routes. Ranked defect list, one file:line anchor each.
PROMPT
git diff main...HEAD; } | codex exec -c model="gpt-5.6-sol" --sandbox read-only -
```

- [ ] **Step 3:** Triage every finding (confirm / reject with reason / user decision), fix confirmed ones with the TDD loop, re-run Task 14 Step 2, and record the triage in the final commit message or a spec addendum.

---

## Self-review record (per writing-plans)

- **Spec coverage:** §3 → Tasks 1–2, 6; §4 → Tasks 3, 8–10; §5 → Tasks 4–5, 9–10; §6 (queue/gate/boot) → Tasks 7–8, 11; §7 (latent/degradation) → Tasks 2, 6–7, 13; §8 (dockLayout) → Task 12; §9 → every task's tests + Task 13–14; §10 rollout → relay-independent by construction (roaming optional); §11 seams → header facts; §12 findings → each cited at its enforcing task.
- **Known deliberate divergences from the spec, amended in Task 14:** maximize-capture mechanics; the file-not-found degradation row.
- **Type consistency:** `hasDirty` is flagged inside Task 11 as becoming async — the executor updates Task 7's interface + tests in the same change; all other cross-task names checked (`LayoutBucket`, `RemoteLayoutEntry`, `resolveLayout`, `createLayoutSwitcher`, `createLayoutRoaming`, `captureWorkbenchLayout` et al.).
