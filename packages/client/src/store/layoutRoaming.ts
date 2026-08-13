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
  /** Resolved per request — a static token would die at the JWT TTL. */
  getToken: () => Promise<string>;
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
  const cache = new Map<string, RemoteLayoutEntry>(); // projectId -> entry
  /**
   * projectId -> the first fetch attempt. Dual role: the entry's PRESENCE is
   * the upload gate — armed at attempt registration, so a push racing the
   * in-flight fetch is allowed and the relay's base check backstops it — and
   * the promise itself is what `awaitFirstFetch` races against its timeout.
   */
  const fetched = new Map<string, Promise<void>>();

  const headersFor = async (): Promise<Record<string, string>> => ({
    authorization: `Bearer ${await config.getToken()}`,
    "content-type": "application/json",
  });

  const projectIdOf = (key: string): string | undefined =>
    key.startsWith(ORG_PREFIX) ? key.slice(ORG_PREFIX.length) : undefined;

  const layoutUrl = (projectId: string): string =>
    `${config.relayUrl}/workspaces/${encodeURIComponent(config.workspaceId)}/projects/${encodeURIComponent(projectId)}/layout`;

  async function fetchOne(projectId: string): Promise<void> {
    const response = await fetchFn(layoutUrl(projectId), { headers: await headersFor() });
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
  }

  return {
    async prefetch(projectKeys) {
      await Promise.all(
        projectKeys
          .map(projectIdOf)
          .filter((id): id is string => id !== undefined)
          .map((id) => {
            // A failed fetch is not authoritative, so it disarms the gate —
            // but only if this attempt still owns the entry: a stale, slow
            // failure must not wipe a gate a newer prefetch has re-armed.
            // Safe by promise spec: the .catch callback runs in a microtask,
            // strictly after `attempt` is assigned.
            const attempt: Promise<void> = fetchOne(id).catch(() => {
              if (fetched.get(id) === attempt) fetched.delete(id);
            });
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
        // No attempt registered: the full-timeout sleep is a grace window for
        // a concurrent re-prefetch to land; a never-prefetched org key pays
        // it on every switch — the wiring must prefetch (plan Task 11).
        await new Promise((resolve) => setTimeout(resolve, timeoutMs));
        return;
      }
      await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
    },

    push(projectKey, bucket) {
      // Spec §7 foreign guard, enforced here and not just at call sites: a
      // noUpload bucket must never reach the relay no matter who calls push.
      if (bucket.noUpload) return;
      const id = projectIdOf(projectKey);
      if (id === undefined) return;
      if (!fetched.has(id)) return; // the upload gate (spec §6.1): no blind writes
      void (async () => {
        try {
          const response = await fetchFn(layoutUrl(id), {
            method: "PUT",
            headers: await headersFor(),
            body: JSON.stringify({
              ciphertext: sealLayout(bucket.snapshot, config.usk),
              baseUpdatedAt: bucket.baseUpdatedAt,
            }),
          });
          if (response.status === 409) {
            // Remote wins; refetch so the next resolve picks it up (spec §4).
            // On refetch failure the gate stays as-is and the cache stays
            // stale: the server-side base check is the real protection, and a
            // later push just re-triggers this refetch — a stale cache costs
            // at most another 409 round.
            void fetchOne(id).catch(() => {});
            return;
          }
          if (!response.ok) {
            // Fire-and-forget: a failed push never blocks a switch.
            console.warn("[cadre] layout push failed", response.status);
            return;
          }
          const body = (await response.json()) as { updatedAt: string };
          // The ack lands only in the cache, never back into the bucket — no
          // extra wiring needed. On the next switch, resolveLayout sees
          // local(base=null) vs remote(acked updatedAt, identical content):
          // remote wins, and the bucket is rewritten with the acked base.
          // Lineage self-repairs; same content, correct without a callback.
          cache.set(id, { snapshot: bucket.snapshot, updatedAt: body.updatedAt });
        } catch (error) {
          // Offline push: dropped. The bucket keeps the state; the gate design
          // means the next successful session pushes it through lineage rules.
          console.warn("[cadre] layout push failed", error);
        }
      })();
    },
  };
}
