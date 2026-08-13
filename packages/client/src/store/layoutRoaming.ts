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

  /**
   * `currentAttempt` identifies the gate entry this call registered (returns
   * the promise `prefetch` stored in `fetched`). On failure only the attempt
   * that still owns the entry may delete it: a slow, stale attempt must not
   * wipe a gate that a newer prefetch has since re-armed — the authoritative
   * answer would sit in the cache while every switch stalls the full
   * awaitFirstFetch timeout and pushes stay refused. Callers with no gate
   * entry of their own (the 409 refetch) omit it and delete unconditionally.
   */
  async function fetchOne(projectId: string, currentAttempt?: () => Promise<void>): Promise<void> {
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
      // A failed fetch is not authoritative — the gate stays closed, but only
      // this attempt's own entry may be removed (see docblock).
      if (currentAttempt === undefined || fetched.get(projectId) === currentAttempt()) {
        fetched.delete(projectId);
      }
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
            // `attempt` is assigned before fetchOne's async catch can run, so
            // the closure always observes the registered gate entry.
            const attempt: Promise<void> = fetchOne(id, () => attempt).catch(() => {});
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
          // The ack lands only in the cache, never back into the bucket — no
          // extra wiring needed. On the next switch, resolveLayout sees
          // local(base=null) vs remote(acked updatedAt, identical content):
          // remote wins, and the bucket is rewritten with the acked base.
          // Lineage self-repairs; same content, correct without a callback.
          cache.set(id, { snapshot: bucket.snapshot, updatedAt: body.updatedAt });
        } catch {
          // Offline push: dropped. The bucket keeps the state; the gate design
          // means the next successful session pushes it through lineage rules.
        }
      })();
    },
  };
}
