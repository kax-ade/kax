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
  /** Accepted for forward-compat but no longer emitted; nesting alternates implicitly. */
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

/**
 * Pixels -> fractions, normalized among **siblings of one parent** (spec §3 —
 * nodes under different parents share no denominator). All siblings must be either
 * sized or all unsized; mixed or negative/non-finite sizes have no expressible
 * proportions. When all are unsized, they split evenly.
 */
export function normalizeGeometry(raw: RawLayout): LayoutSnapshot["geometry"] | null {
  const orientation = raw.orientation === 0 ? "horizontal" : "vertical";
  const nodes = normalizeSiblings(raw.groups);
  return nodes === null ? null : { orientation, nodes };
}

function normalizeSiblings(siblings: RawLayoutNode[]): GeometryNode[] | null {
  if (siblings.length === 0) return null;

  // Check for invalid sizes and mixed sizing
  const sized = siblings.filter((s) => typeof s.size === "number");
  const unsized = siblings.filter((s) => typeof s.size !== "number");

  // Reject if mixed sized/unsized
  if (sized.length > 0 && unsized.length > 0) return null;

  // Validate all sizes are finite and positive
  for (const sibling of sized) {
    const size = sibling.size as number;
    if (!Number.isFinite(size) || size <= 0) return null;
  }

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
      const children = normalizeSiblings(sibling.groups);
      if (children === null) return null;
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

function validFractions(nodes: GeometryNode[], depth: number = 0): boolean {
  if (!Array.isArray(nodes) || nodes.length === 0) return false;
  if (depth > 32) return false; // Prevent stack overflow from pathologically deep trees
  let sum = 0;
  for (const node of nodes) {
    // Guard against null/undefined before accessing properties
    if (typeof node !== "object" || node === null) return false;
    if (typeof node.fraction !== "number" || !Number.isFinite(node.fraction) || node.fraction <= 0) {
      return false;
    }
    sum += node.fraction;
    if (node.nodes !== undefined && !validFractions(node.nodes, depth + 1)) return false;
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
    if (!Number.isInteger(group.active) || group.active < 0) return { kind: "invalid" };
    for (const tab of group.tabs) {
      if (typeof tab !== "object" || tab === null || typeof (tab as TabRecord).kind !== "string") {
        return { kind: "invalid" };
      }
    }
  }
  if (!Number.isInteger(s.activeGroup) || typeof s.activeGroup !== "number" || s.activeGroup < 0 || s.activeGroup >= s.groups.length) {
    return { kind: "invalid" };
  }
  // `number | null`, never absent: every writer emits the field (capture literally,
  // `emptySnapshot` as null), so a missing/undefined one marks a hand-built or
  // corrupted object — restore strictness says drop it, not guess a default.
  if (s.maximizedGroup !== null) {
    if (!Number.isInteger(s.maximizedGroup) || typeof s.maximizedGroup !== "number" || s.maximizedGroup < 0 || s.maximizedGroup >= s.groups.length) {
      return { kind: "invalid" };
    }
  }
  if (!Array.isArray(s.latent)) return { kind: "invalid" };
  for (const tab of s.latent) {
    if (typeof tab !== "object" || tab === null || typeof (tab as TabRecord).kind !== "string") {
      return { kind: "invalid" };
    }
  }
  return { kind: "ok", snapshot: s as LayoutSnapshot };
}

/**
 * The canonical "nothing open" snapshot. The switcher stores it as the
 * placeholder inside a `noUpload` bucket when a foreign remote is seen before
 * any local capture exists. It lives beside `validateSnapshot` because the two
 * must evolve together: this snapshot has to stay `ok` under the validator —
 * a drifted-invalid placeholder makes `loadLayoutBucket` drop the bucket, and
 * the `noUpload` flag with it, re-opening the foreign-overwrite path (spec §7).
 */
export function emptySnapshot(): LayoutSnapshot {
  return {
    v: LAYOUT_SNAPSHOT_VERSION,
    savedAt: new Date().toISOString(),
    viewport: { w: 0, h: 0 },
    geometry: { orientation: "horizontal", nodes: [{ fraction: 1 }] },
    maximizedGroup: null,
    groups: [{ tabs: [], active: 0 }],
    activeGroup: 0,
    latent: [],
  };
}

/** Stable identity for latent bookkeeping. `pinned` is presentation, not identity. */
export function tabIdentity(tab: TabRecord): string {
  if (tab.kind === "file" && "machineId" in tab && "path" in tab) {
    return `file\u0000${(tab as FileTabRecord).machineId}\u0000${(tab as FileTabRecord).path}`;
  }
  if (tab.kind === "session" && "sessionId" in tab && "view" in tab) {
    return `session\u0000${(tab as SessionTabRecord).sessionId}\u0000${(tab as SessionTabRecord).view}`;
  }
  // Opaque: canonical JSON (top-level keys sorted) so key order never splits one identity in two.
  const entries = Object.entries(tab).sort(([a], [b]) => (a < b ? -1 : 1));
  return `opaque\u0000${JSON.stringify(entries)}`;
}

/**
 * Restore-side half of spec §7: record what a restore could not put on screen.
 *
 * Deliberately NOT {@link mergeLatent}: that is the capture-side merge, whose
 * materialized-dedupe reads presence in `groups` as "on screen". A tab that
 * failed to restore is still in the group it was captured in, so the dedupe
 * would drop it from `latent` — and the next capture, of a live area the tab
 * is not in, would then erase it from the bucket entirely. Silent loss, from
 * exactly the transient unavailability §7 exists to survive. So the failed tab
 * stays in `groups` (its place, where a device that can show it reopens it)
 * and is flagged in `latent` besides, which every capture-side merge preserves
 * until a restore actually materializes it.
 */
export function addLatent(snapshot: LayoutSnapshot, failed: TabRecord[]): LayoutSnapshot {
  const seen = new Set(snapshot.latent.map(tabIdentity));
  const latent = [...snapshot.latent];
  for (const tab of failed) {
    const id = tabIdentity(tab);
    if (seen.has(id)) continue;
    seen.add(id);
    latent.push(tab);
  }
  return { ...snapshot, latent };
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
