import type { ActiveScope } from "./context.js";

/** Where a draft actually started, independent of the selection in the current editor. */
export interface DraftLocation {
  projectKey: string;
  path: string;
}

export type DraftLocations = Record<string, DraftLocation>;
export interface DraftLocationReceipt {
  key: string;
  location: DraftLocation;
}

const LIMIT = 64;

export function draftLocationKey(scope: ActiveScope, machineId: string): string {
  return JSON.stringify([scope.contextId, scope.workspaceId ?? null, machineId]);
}

export function rememberDraftLocation(
  locations: DraftLocations, key: string, location: DraftLocation,
): DraftLocations {
  const next = { ...locations };
  delete next[key];
  next[key] = location;
  return Object.fromEntries(Object.entries(next).slice(-LIMIT));
}

export function loadDraftLocations(value: unknown): DraftLocations {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const entries = Object.entries(value).flatMap(([key, entry]) => {
    if (!entry || typeof entry !== "object") return [];
    const { projectKey, path } = entry as Partial<DraftLocation>;
    return typeof projectKey === "string" && projectKey !== "" && typeof path === "string" && path !== ""
      ? [[key, { projectKey, path }] as const] : [];
  });
  return Object.fromEntries(entries.slice(-LIMIT));
}
