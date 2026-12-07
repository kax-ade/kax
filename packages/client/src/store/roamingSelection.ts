import type { SelectionMemoryGetResponse, SelectionMemoryPutRequest, SelectionMemoryState } from "@cadre/protocol";
import type { RelayCredentials } from "@cadre/transport/client";
import {
  SelectionMemoryUnsupportedError,
  fetchSelectionMemory,
  putSelectionMemory,
  type PutSelectionMemoryOutcome,
} from "../relay/selectionMemory.js";
import type { ContextId, JoinedServer } from "./context.js";
import {
  canonicalSelectionMemoryState,
  extractRelaySelectionMemory,
  hasRoamedSelectionEntries,
  type SelectionMemory,
} from "./selectionMemory.js";

const DEFAULT_DEBOUNCE_MS = 1_500;
const ROAMING_VERSION = 1;

interface ServerSyncState {
  status: "idle" | "hydrating" | "ready" | "disabled";
  baseUpdatedAt: string | null;
  lastSyncedJson: string | null;
  inFlight: boolean;
  dirty: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  generation: number;
}

export interface RoamingSelectionSyncDeps {
  getMemory: () => SelectionMemory;
  applyRemote: (serverId: ContextId, remote: SelectionMemoryState, options: { forceActive: boolean }) => void;
  credentialsFor?: (server: JoinedServer) => RelayCredentials | undefined;
  fetchImpl?: typeof fetch;
  fetchRemote?: (
    server: JoinedServer,
    fetchImpl: typeof fetch,
    credentials?: RelayCredentials,
  ) => Promise<SelectionMemoryGetResponse | null>;
  putRemote?: (
    server: JoinedServer,
    body: SelectionMemoryPutRequest,
    fetchImpl: typeof fetch,
    credentials?: RelayCredentials,
  ) => Promise<PutSelectionMemoryOutcome>;
  debounceMs?: number;
}

export interface RoamingSelectionSync {
  /**
   * Perform the initial authoritative `GET` for `server` if not yet hydrated.
   *
   * **Upload gate (#2064):** no `PUT` is ever issued before this `GET` succeeds (200 or 404).
   */
  hydrate(server: JoinedServer): Promise<void>;
  /** Notify that local `selectionMemory` changed while connected to `server`. */
  onSelectionChanged(server: JoinedServer): void;
  /** Flush any pending debounced upload immediately (primarily for tests). */
  flushNow(server: JoinedServer): Promise<void>;
  /** Drop sync state and cancel pending timers for a signed-out server. */
  forget(serverId: ContextId): void;
  /** Cancel all pending timers and ignore any in-flight responses. */
  dispose(): void;
}

/**
 * Coordinates cross-device roaming of scope selection memory for relay servers (#2064).
 *
 * Enforces four invariants:
 * 1. **Upload gate:** no `PUT` ever fires before the first authoritative `GET` (200 or 404).
 * 2. **Lineage concurrency:** every `PUT` carries `baseUpdatedAt`; on 409 the authoritative remote
 *    revision wins and replaces the local server slice.
 * 3. **Local scopes never roam:** only `${serverId}\n<workspaceId>` entries are extracted.
 * 4. **Graceful degradation:** unsupported relays (405/501, or 404 on PUT) disable roaming quietly;
 *    transient errors never upload blind.
 */
export function createRoamingSelectionSync(deps: RoamingSelectionSyncDeps): RoamingSelectionSync {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const fetchRemote = deps.fetchRemote ?? fetchSelectionMemory;
  const putRemote = deps.putRemote ?? putSelectionMemory;
  const debounceMs = deps.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const entries = new Map<ContextId, ServerSyncState>();
  let disposed = false;

  const entryFor = (serverId: ContextId): ServerSyncState => {
    let entry = entries.get(serverId);
    if (entry === undefined) {
      entry = {
        status: "idle",
        baseUpdatedAt: null,
        lastSyncedJson: null,
        inFlight: false,
        dirty: false,
        timer: undefined,
        generation: 0,
      };
      entries.set(serverId, entry);
    }
    return entry;
  };

  const clearTimer = (entry: ServerSyncState) => {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
  };

  const scheduleFlush = (server: JoinedServer, entry: ServerSyncState) => {
    if (disposed || entry.status !== "ready") return;
    clearTimer(entry);
    const generation = entry.generation;
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (disposed || entry.generation !== generation) return;
      void runFlush(server, entry, generation);
    }, debounceMs);
  };

  const runFlush = async (server: JoinedServer, entry: ServerSyncState, generation: number): Promise<void> => {
    if (disposed || entry.generation !== generation || entry.status !== "ready") return;
    if (entry.inFlight) {
      entry.dirty = true;
      return;
    }
    const state = extractRelaySelectionMemory(deps.getMemory(), server.serverId);
    const json = canonicalSelectionMemoryState(state);
    if (json === entry.lastSyncedJson) {
      entry.dirty = false;
      return;
    }
    // Never upload an empty initial blob when the server has never stored anything.
    if (entry.baseUpdatedAt === null && !hasRoamedSelectionEntries(state)) {
      entry.dirty = false;
      return;
    }

    entry.inFlight = true;
    entry.dirty = false;
    try {
      const outcome = await putRemote(
        server,
        { version: ROAMING_VERSION, state, baseUpdatedAt: entry.baseUpdatedAt },
        fetchImpl,
        deps.credentialsFor?.(server),
      );
      if (disposed || entry.generation !== generation) return;
      if (outcome.ok) {
        entry.baseUpdatedAt = outcome.updatedAt;
        entry.lastSyncedJson = json;
      } else if (outcome.conflict.updatedAt !== null) {
        // Lineage conflict (409): remote revision wins; hydrate it and stop fighting it.
        const remote = outcome.conflict.state;
        entry.baseUpdatedAt = outcome.conflict.updatedAt;
        entry.lastSyncedJson = canonicalSelectionMemoryState(remote);
        entry.dirty = false;
        deps.applyRemote(server.serverId, remote, { forceActive: true });
      } else {
        // Row disappeared remotely: re-arm upload gate via authoritative GET.
        entry.status = "idle";
        entry.baseUpdatedAt = null;
        entry.lastSyncedJson = null;
        entry.dirty = false;
        void hydrate(server);
        return;
      }
    } catch (error) {
      if (disposed || entry.generation !== generation) return;
      if (error instanceof SelectionMemoryUnsupportedError) {
        entry.status = "disabled";
        entry.dirty = false;
        clearTimer(entry);
        return;
      }
      // Transient failure: keep `baseUpdatedAt` unchanged; next selection change will retry.
    } finally {
      entry.inFlight = false;
      if (!disposed && entry.generation === generation && entry.status === "ready" && entry.dirty) {
        scheduleFlush(server, entry);
      }
    }
  };

  const hydrate = async (server: JoinedServer): Promise<void> => {
    if (disposed || server.serverId === "local") return;
    const entry = entryFor(server.serverId);
    if (entry.status === "hydrating" || entry.status === "disabled") return;
    // Reconnect revalidation: when already ready and idle (no local write pending/in-flight),
    // re-fetch GET so changes made on another device while disconnected are picked up.
    const isRevalidate = entry.status === "ready";
    if (isRevalidate && (entry.inFlight || entry.dirty || entry.timer !== undefined)) return;
    const prevStatus = entry.status;
    const beforeJson = canonicalSelectionMemoryState(
      extractRelaySelectionMemory(deps.getMemory(), server.serverId),
    );
    entry.status = "hydrating";
    entry.dirty = false;
    const generation = entry.generation;
    try {
      const remote = await fetchRemote(server, fetchImpl, deps.credentialsFor?.(server));
      if (disposed || entry.generation !== generation) return;
      const afterState = extractRelaySelectionMemory(deps.getMemory(), server.serverId);
      const afterJson = canonicalSelectionMemoryState(afterState);
      const localEditedDuringHydrate = entry.dirty || afterJson !== beforeJson;

      if (remote !== null) {
        const remoteJson = canonicalSelectionMemoryState(remote.state);
        const unchanged = isRevalidate && entry.baseUpdatedAt === remote.updatedAt;
        entry.baseUpdatedAt = remote.updatedAt;
        entry.lastSyncedJson = remoteJson;
        entry.status = "ready";
        if (localEditedDuringHydrate) {
          // Preserve the user's intervening choice and schedule an upload on top of the fetched lineage.
          entry.dirty = false;
          if (afterJson !== remoteJson) scheduleFlush(server, entry);
        } else if (!unchanged) {
          deps.applyRemote(server.serverId, remote.state, { forceActive: isRevalidate });
        }
      } else {
        // Authoritative 404: never written yet. Upload local entries for this server if present.
        entry.baseUpdatedAt = null;
        entry.lastSyncedJson = null;
        entry.status = "ready";
        entry.dirty = false;
        if (hasRoamedSelectionEntries(afterState)) {
          scheduleFlush(server, entry);
        }
      }
    } catch (error) {
      if (disposed || entry.generation !== generation) return;
      if (error instanceof SelectionMemoryUnsupportedError) {
        entry.status = "disabled";
        return;
      }
      // Transient network/auth error: restore previous status (idle keeps upload gate closed).
      entry.status = prevStatus;
    }
  };

  return {
    hydrate,
    onSelectionChanged(server) {
      if (disposed || server.serverId === "local") return;
      const entry = entries.get(server.serverId);
      if (entry === undefined) return;
      if (entry.status === "hydrating") {
        entry.dirty = true;
        return;
      }
      if (entry.status !== "ready") return;
      const state = extractRelaySelectionMemory(deps.getMemory(), server.serverId);
      const json = canonicalSelectionMemoryState(state);
      if (json === entry.lastSyncedJson) return;
      if (entry.inFlight) {
        entry.dirty = true;
        return;
      }
      scheduleFlush(server, entry);
    },
    async flushNow(server) {
      const entry = entries.get(server.serverId);
      if (entry === undefined || entry.status !== "ready") return;
      clearTimer(entry);
      await runFlush(server, entry, entry.generation);
    },
    forget(serverId) {
      const entry = entries.get(serverId);
      if (entry === undefined) return;
      entry.generation += 1;
      clearTimer(entry);
      entries.delete(serverId);
    },
    dispose() {
      disposed = true;
      for (const entry of entries.values()) {
        entry.generation += 1;
        clearTimer(entry);
      }
      entries.clear();
    },
  };
}
