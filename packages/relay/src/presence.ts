import type { PresenceViewer } from "@cadre/protocol";

export interface RelayViewer {
  userId: string;
  name: string;
}

/**
 * Presence merge authority (spec 0c §1, §3): relay-side viewers are counted per
 * connection (verified: true); daemon-local snapshots merge in as verified: false.
 */
export interface PresenceTracker {
  addRelayViewer(sessionId: string, viewer: RelayViewer): Promise<PresenceViewer[]>;
  removeRelayViewer(sessionId: string, userId: string): Promise<PresenceViewer[]>;
  /** Replace the daemon-local viewer snapshot for a session; returns the merged list. */
  setLocalViewers(sessionId: string, viewers: RelayViewer[]): Promise<PresenceViewer[]>;
  listViewers(sessionId: string): Promise<PresenceViewer[]>;
  /** Returns true on the 0 -> 1 transition. */
  addOnline(userId: string): Promise<boolean>;
  /** Returns true on the 1 -> 0 transition. */
  removeOnline(userId: string): Promise<boolean>;
  listOnline(): Promise<string[]>;
  /** Refresh TTLs for a connection's keys (crash guard; no-op in memory). */
  touch(sessionIds: string[], userId: string | null): Promise<void>;
}

interface CountedViewer {
  name: string;
  count: number;
}

export class InMemoryPresenceTracker implements PresenceTracker {
  private readonly relayViewers = new Map<string, Map<string, CountedViewer>>();
  private readonly localViewers = new Map<string, RelayViewer[]>();
  private readonly online = new Map<string, number>();

  private merged(sessionId: string): PresenceViewer[] {
    const relay = this.relayViewers.get(sessionId) ?? new Map<string, CountedViewer>();
    const viewers: PresenceViewer[] = [...relay.entries()].map(([userId, entry]) => ({
      userId, name: entry.name, verified: true,
    }));
    for (const local of this.localViewers.get(sessionId) ?? []) {
      if (!relay.has(local.userId)) viewers.push({ userId: local.userId, name: local.name, verified: false });
    }
    return viewers;
  }

  async addRelayViewer(sessionId: string, viewer: RelayViewer): Promise<PresenceViewer[]> {
    const session = this.relayViewers.get(sessionId) ?? new Map<string, CountedViewer>();
    this.relayViewers.set(sessionId, session);
    const entry = session.get(viewer.userId) ?? { name: viewer.name, count: 0 };
    entry.count += 1;
    entry.name = viewer.name;
    session.set(viewer.userId, entry);
    return this.merged(sessionId);
  }

  async removeRelayViewer(sessionId: string, userId: string): Promise<PresenceViewer[]> {
    const session = this.relayViewers.get(sessionId);
    const entry = session?.get(userId);
    if (session && entry) {
      entry.count -= 1;
      if (entry.count <= 0) session.delete(userId);
      if (session.size === 0) this.relayViewers.delete(sessionId);
    }
    return this.merged(sessionId);
  }

  async setLocalViewers(sessionId: string, viewers: RelayViewer[]): Promise<PresenceViewer[]> {
    if (viewers.length === 0) this.localViewers.delete(sessionId);
    else this.localViewers.set(sessionId, viewers.map((viewer) => ({ ...viewer })));
    return this.merged(sessionId);
  }

  async listViewers(sessionId: string): Promise<PresenceViewer[]> {
    return this.merged(sessionId);
  }

  async addOnline(userId: string): Promise<boolean> {
    const next = (this.online.get(userId) ?? 0) + 1;
    this.online.set(userId, next);
    return next === 1;
  }

  async removeOnline(userId: string): Promise<boolean> {
    const current = this.online.get(userId) ?? 0;
    if (current <= 1) {
      const wasOnline = current === 1;
      this.online.delete(userId);
      return wasOnline;
    }
    this.online.set(userId, current - 1);
    return false;
  }

  async listOnline(): Promise<string[]> {
    return [...this.online.keys()];
  }

  async touch(): Promise<void> {
    // memory impl: nothing expires
  }
}
