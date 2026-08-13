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
  const ctx = all.contexts[contextId];
  const target = ctx !== null && typeof ctx === "object" && !Array.isArray(ctx) ? ctx : (all.contexts[contextId] = {});
  target[projectKey] = bucket;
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
