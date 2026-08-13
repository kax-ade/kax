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
