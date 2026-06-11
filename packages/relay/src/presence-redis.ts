import type { Redis } from "ioredis";
import type { PresenceViewer } from "@cadre/protocol";
import type { PresenceTracker, RelayViewer } from "./presence.js";

const sessionRelayKey = (sessionId: string) => `presence:session:${sessionId}:relay`;
const sessionLocalKey = (sessionId: string) => `presence:session:${sessionId}:local`;
const onlineKey = (userId: string) => `presence:online:${userId}`;

interface CountedViewer {
  name: string;
  count: number;
}

/** Redis-backed tracker: TTL'd keys are the crash guard — a dead relay node's viewers expire rather than ghost. */
export class RedisPresenceTracker implements PresenceTracker {
  constructor(
    private readonly redis: Redis,
    private readonly ttlSeconds = 90,
  ) {}

  private async readRelay(sessionId: string): Promise<Map<string, CountedViewer>> {
    const hash = await this.redis.hgetall(sessionRelayKey(sessionId));
    const viewers = new Map<string, CountedViewer>();
    for (const [userId, raw] of Object.entries(hash)) {
      try {
        viewers.set(userId, JSON.parse(raw) as CountedViewer);
      } catch {
        // skip corrupt entries
      }
    }
    return viewers;
  }

  private async merged(sessionId: string): Promise<PresenceViewer[]> {
    const relay = await this.readRelay(sessionId);
    const viewers: PresenceViewer[] = [...relay.entries()].map(([userId, entry]) => ({
      userId, name: entry.name, verified: true,
    }));
    const localRaw = await this.redis.get(sessionLocalKey(sessionId));
    if (localRaw) {
      try {
        for (const local of JSON.parse(localRaw) as RelayViewer[]) {
          if (!relay.has(local.userId)) viewers.push({ userId: local.userId, name: local.name, verified: false });
        }
      } catch {
        // skip corrupt snapshot
      }
    }
    return viewers;
  }

  async addRelayViewer(sessionId: string, viewer: RelayViewer): Promise<PresenceViewer[]> {
    const key = sessionRelayKey(sessionId);
    const relay = await this.readRelay(sessionId);
    const entry = relay.get(viewer.userId) ?? { name: viewer.name, count: 0 };
    entry.count += 1;
    entry.name = viewer.name;
    await this.redis.hset(key, viewer.userId, JSON.stringify(entry));
    await this.redis.expire(key, this.ttlSeconds);
    return this.merged(sessionId);
  }

  async removeRelayViewer(sessionId: string, userId: string): Promise<PresenceViewer[]> {
    const key = sessionRelayKey(sessionId);
    const relay = await this.readRelay(sessionId);
    const entry = relay.get(userId);
    if (entry) {
      entry.count -= 1;
      if (entry.count <= 0) await this.redis.hdel(key, userId);
      else await this.redis.hset(key, userId, JSON.stringify(entry));
    }
    return this.merged(sessionId);
  }

  async setLocalViewers(sessionId: string, viewers: RelayViewer[]): Promise<PresenceViewer[]> {
    const key = sessionLocalKey(sessionId);
    if (viewers.length === 0) await this.redis.del(key);
    else await this.redis.set(key, JSON.stringify(viewers), "EX", this.ttlSeconds);
    return this.merged(sessionId);
  }

  async listViewers(sessionId: string): Promise<PresenceViewer[]> {
    return this.merged(sessionId);
  }

  async addOnline(userId: string): Promise<boolean> {
    const next = await this.redis.incr(onlineKey(userId));
    await this.redis.expire(onlineKey(userId), this.ttlSeconds);
    return next === 1;
  }

  async removeOnline(userId: string): Promise<boolean> {
    const next = await this.redis.decr(onlineKey(userId));
    if (next <= 0) {
      await this.redis.del(onlineKey(userId));
      return next === 0;
    }
    return false;
  }

  async listOnline(): Promise<string[]> {
    const userIds: string[] = [];
    let cursor = "0";
    do {
      const [next, keys] = await this.redis.scan(cursor, "MATCH", "presence:online:*", "COUNT", 100);
      cursor = next;
      userIds.push(...keys.map((key) => key.slice("presence:online:".length)));
    } while (cursor !== "0");
    return userIds;
  }

  async touch(sessionIds: string[], userId: string | null): Promise<void> {
    for (const sessionId of sessionIds) {
      await this.redis.expire(sessionRelayKey(sessionId), this.ttlSeconds);
      await this.redis.expire(sessionLocalKey(sessionId), this.ttlSeconds);
    }
    if (userId) await this.redis.expire(onlineKey(userId), this.ttlSeconds);
  }
}
