/**
 * Relay tier of per-project layouts (spec §4/§6.1): prefetch-and-cache, the
 * upload gate (no PUT before this session's first authoritative GET), and
 * optimistic-concurrency pushes — serialized per project, with one 409 retry,
 * so the newest capture wins under LWW. The switch path never blocks on this
 * module beyond `awaitFirstFetch`'s bound.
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
  /**
   * projectId -> the tail of that key's push chain. Pushes are serialized per
   * project: two same-base pushes racing (rapid A→B→A→B before the first ack)
   * can commit the OLDER one and 409 the newer, whose refetch then crowns the
   * older as remote-wins. Chained, the newer push runs after the older's ack,
   * 409s against it, and wins via the retry in `pushNow`.
   */
  const pushChains = new Map<string, Promise<void>>();

  /**
   * Monotonic cache writes. `updatedAt` stamps are minted by the one relay
   * clock as ISO strings, so lexicographic comparison IS chronological
   * comparison — which is what makes this guard sound. Without it, a delayed
   * stale GET settling after a push-ack would regress the cache to the older
   * entry and the next resolve would restore it as remote-wins.
   */
  const setCache = (projectId: string, entry: RemoteLayoutEntry): void => {
    const existing = cache.get(projectId);
    if (existing === undefined || entry.updatedAt >= existing.updatedAt) cache.set(projectId, entry);
  };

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
    // The expected scope pins the blob to the URL it was served on: a relay
    // handing project B's ciphertext to project A decrypts fine but opens as
    // "foreign" (layoutSeal.ts), so it can never clean-overwrite A's layout.
    const opened = openLayout(body.ciphertext, config.usk, { workspaceId: config.workspaceId, projectId });
    // Unreadable (`null`) is indistinguishable from foreign for safety purposes:
    // something is there that this client must not overwrite. Fail closed.
    setCache(projectId, { snapshot: opened === null ? "foreign" : opened, updatedAt: body.updatedAt });
  }

  /** One queued push: PUT, and on a 409 refetch + RE-PUT once. Never rejects. */
  async function pushNow(projectId: string, bucket: LayoutBucket): Promise<void> {
    const put = async (baseUpdatedAt: string | null): Promise<Response> =>
      fetchFn(layoutUrl(projectId), {
        method: "PUT",
        headers: await headersFor(),
        body: JSON.stringify({
          ciphertext: sealLayout(bucket.snapshot, config.usk, { workspaceId: config.workspaceId, projectId }),
          baseUpdatedAt,
        }),
      });
    try {
      let response = await put(bucket.baseUpdatedAt);
      if (response.status === 409) {
        // Under LWW this push IS the latest write, so it should win: refetch,
        // then RE-PUT once with the refreshed base (spec §4). On refetch
        // failure there is no authoritative base to retry with — give up; the
        // gate stays as-is and a later push re-runs this whole path.
        const refreshed = await fetchOne(projectId).then(() => true, () => false);
        if (!refreshed) {
          console.warn("[cadre] layout push failed", 409);
          return;
        }
        response = await put(cache.get(projectId)?.updatedAt ?? null);
        if (response.status === 409) {
          // A second 409 means another writer is outpacing our refetch: remote
          // wins; refetch so the next resolve picks it up.
          console.warn("[cadre] layout push lost to a concurrent write, remote wins");
          void fetchOne(projectId).catch(() => {});
          return;
        }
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
      setCache(projectId, { snapshot: bucket.snapshot, updatedAt: body.updatedAt });
    } catch (error) {
      // Offline push: dropped. The bucket keeps the state; the gate design
      // means the next successful session pushes it through lineage rules.
      console.warn("[cadre] layout push failed", error);
    }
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
      // Serialized per project (see `pushChains`); `pushNow` never rejects, so
      // the chain cannot poison later pushes.
      const chain = (pushChains.get(id) ?? Promise.resolve()).then(() => pushNow(id, bucket));
      pushChains.set(id, chain);
    },
  };
}
