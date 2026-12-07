/**
 * Local downgrade-protection pins for `private` (zero-trust) workspaces (DESIGN.md §10, #981).
 *
 * Once a client creates or joins a `private` workspace on a relay, it pins `(relayUrl, workspaceId)`
 * as `private` locally in `localStorage`. If a compromised or misconfigured relay later claims
 * `trustMode: "trusted"` (or omits `trustMode`) for that workspace, this store reports
 * `{ mode: "private", downgraded: true }` so the client NEVER accepts relay-sealed keys for any
 * machine in it and surfaces a downgrade warning. Moving private -> trusted requires explicit
 * re-enrolment.
 */
import type { WorkspaceTrustMode } from "@cadre/protocol";

const STORAGE_KEY = "cadre.workspaceTrustPins.v1";

type Pins = Record<string, Record<string, "private">>;

function stripSlash(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

function read(storage: Storage): Pins {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(STORAGE_KEY) ?? "{}");
    return parsed !== null && typeof parsed === "object" ? (parsed as Pins) : {};
  } catch {
    return {};
  }
}

export interface WorkspaceTrustPinStore {
  /** Whether `workspaceId` has been locally pinned as `private`. */
  isPinnedPrivate(workspaceId: string): boolean;
  /** Permanently pin `workspaceId` as `private` on this relay. */
  pinPrivate(workspaceId: string): void;
  /**
   * Resolve the effective trust mode from the relay's report and this client's local pin.
   *
   * - If `reported === "private"`, pins `workspaceId` locally and answers `{ mode: "private", downgraded: false }`.
   * - If already pinned `private` and `reported !== "private"`, keeps `mode: "private"` and sets `downgraded: true`.
   * - Otherwise answers `{ mode: "trusted", downgraded: false }`.
   */
  resolve(workspaceId: string, reported?: WorkspaceTrustMode): {
    mode: WorkspaceTrustMode;
    downgraded: boolean;
  };
}

const shared = new Map<string, WorkspaceTrustPinStore>();

/** One pin store per relay over `storage` (default: `localStorage`). */
export function localWorkspaceTrustPins(relayUrl: string, storage?: Storage): WorkspaceTrustPinStore {
  const normalized = stripSlash(relayUrl);
  if (storage !== undefined) return createTrustPinStore(normalized, storage);
  let store = shared.get(normalized);
  if (store === undefined) {
    store = createTrustPinStore(normalized, typeof localStorage === "undefined" ? undefined : localStorage);
    shared.set(normalized, store);
  }
  return store;
}

function createTrustPinStore(relayUrl: string, backing: Storage | undefined): WorkspaceTrustPinStore {
  // Fallback memory set used only when `backing` is absent or throws (e.g. private-browsing quota).
  const fallback = new Set<string>();
  const store: WorkspaceTrustPinStore = {
    isPinnedPrivate(workspaceId) {
      if (fallback.has(workspaceId)) return true;
      if (backing === undefined) return false;
      return read(backing)[relayUrl]?.[workspaceId] === "private";
    },
    pinPrivate(workspaceId) {
      if (!workspaceId) return;
      if (backing === undefined) {
        fallback.add(workspaceId);
        return;
      }
      try {
        const pins = read(backing);
        const forRelay = pins[relayUrl] ?? {};
        if (forRelay[workspaceId] === "private") return;
        pins[relayUrl] = { ...forRelay, [workspaceId]: "private" };
        backing.setItem(STORAGE_KEY, JSON.stringify(pins));
      } catch {
        fallback.add(workspaceId);
      }
    },
    resolve(workspaceId, reported) {
      if (reported === "private") {
        store.pinPrivate(workspaceId);
        return { mode: "private", downgraded: false };
      }
      if (store.isPinnedPrivate(workspaceId)) {
        return { mode: "private", downgraded: true };
      }
      return { mode: "trusted", downgraded: false };
    },
  };
  return store;
}
