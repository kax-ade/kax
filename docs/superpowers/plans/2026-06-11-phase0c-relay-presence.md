# Phase 0c — Relay-Wide Presence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upgrade Phase 3a presence (daemon-local, self-declared) to relay-authenticated presence across machines, with the relay as the merge authority and Redis as the backing store, per `docs/superpowers/specs/2026-06-10-phase0c-relay-presence-design.md`. Depends on Phase 0b (rooms are the presence source).

**Architecture:** A `PresenceTracker` interface in the relay (in-memory impl for unit tests, Redis impl for production/multi-node) tracks per-session viewer counts (relay-authenticated, `verified: true`), per-session daemon-local viewer snapshots (`verified: false`), and online users. `session.join`/`session.leave`/disconnect update it; on any change the relay emits a merged `presence` event to the `session:<id>` room **and** the owning machine's `uplink:<id>` room (plaintext — presence is routing metadata, like session status). The daemon uplinks its local 3a viewers as `uplink.presence` deltas (loop guard: never uplink viewers learned from the relay, detected via the `verified` field) and rebroadcasts inbound relay presence to local clients. The socket.io Redis adapter lands behind `REDIS_URL`, making rooms + presence work across relay nodes.

**Tech Stack:** Node 22, TypeScript, zod, socket.io / socket.io-client, ioredis + @socket.io/redis-adapter, vitest. Same conventions as the 0b plan (zod-first schemas, zero-trust drops, injected relay deps, Conventional Commits to `main`, no AI co-author trailers).

**Pinned naming:** protocol literals `uplink.presence`, `registry.user.online`, `registry.user.offline` (the `registry.` prefix matches the existing registry event family — spec says "user.online/user.offline registry events", prefix pinned here). Relay socket event to clients & uplinks: `"presence"` carrying the existing `Presence` schema (viewers now have `verified`). Files: `packages/relay/src/presence.ts` (`PresenceTracker` interface, `InMemoryPresenceTracker`), `packages/relay/src/presence-redis.ts` (`RedisPresenceTracker`). Manager additions: `emitExternalPresence(msg)`, `listLocalPresence()`.

**Scope guard (from spec §8):** no turn-lock/approval-routing changes (they ride the encrypted 0b frames untouched), no avatars/cursors, no presence persistence, no Phase 4.

**Spec deviations (recorded):** Redis pub/sub convergence is delivered by the socket.io Redis adapter (room emits fan out across nodes) + shared Redis presence state — no hand-rolled pub/sub channel. TTL refresh is driven by a per-socket 30s interval in the live layer (socket.io heartbeats aren't exposed as an event), constructor-tunable for tests.

---

## File structure

| File | Action | Responsibility |
| --- | --- | --- |
| `packages/protocol/src/events.ts` (+ test) | Modify | `PresenceViewer.verified?: boolean`. |
| `packages/protocol/src/relay.ts` (+ test) | Modify | `UplinkPresence` (+ into `UplinkMessage`), `RegistryUserOnline`/`RegistryUserOffline` (+ into `RegistryEvent`). |
| `packages/relay/src/presence.ts` (+ test) | Create | `PresenceTracker` interface + `InMemoryPresenceTracker` (counts, dedupe, merge, online users). |
| `packages/relay/src/store.ts`, `store-prisma.ts` (+ test) | Modify | `listUsers()`. |
| `packages/relay/src/app.ts` (+ test) | Modify | `GET /users` (auth'd) with `online` flags. |
| `packages/relay/src/live.ts` | Modify | Presence emission on join/leave/disconnect; `uplink.presence` ingestion; user online/offline registry events; TTL touch interval. |
| `packages/relay/src/presence-integration.test.ts` | Create | In-process socket.io presence tests (in-memory tracker). |
| `packages/relay/src/presence-redis.ts` | Create | `RedisPresenceTracker` (ioredis, TTL'd keys). |
| `packages/relay/src/server.ts`, `package.json`, `deploy/README.md` | Modify | Redis adapter + Redis tracker behind `REDIS_URL`; deps `ioredis`, `@socket.io/redis-adapter`. |
| `packages/relay/src/presence.live.test.ts` | Create | `CADRE_LIVE_RELAY=1` + `REDIS_URL` gated live test. |
| `packages/daemon/src/manager.ts` (+ test) | Modify | `emitExternalPresence`, `listLocalPresence`. |
| `packages/daemon/src/forwarder.ts` (+ test) | Modify | Uplink local presence deltas + snapshot; inject inbound relay presence; stop encrypting presence frames. |
| `packages/transport/src/relay-client.ts` (+ test) | Modify | Dispatch inbound plaintext `"presence"` socket events. |
| `packages/relay/src/index.ts` | Modify | Export presence trackers. |
| `DESIGN.md`, `README.md`, `CLAUDE.md`, `docs/superpowers/deferred-followups.md` | Modify | Phase 0c progress + any new deferred items. |

---

## Task 1: Protocol — `verified` viewers, `uplink.presence`, user online/offline events

**Files:**
- Modify: `packages/protocol/src/events.ts`, `packages/protocol/src/events.test.ts`
- Modify: `packages/protocol/src/relay.ts`, `packages/protocol/src/relay.test.ts`

- [ ] **Step 1: Write failing tests**

Append to `packages/protocol/src/events.test.ts`:

```typescript
import { Presence, PresenceViewer } from "./events.js";

describe("presence verified flag (0c)", () => {
  it("accepts viewers with and without verified", () => {
    const legacy = { userId: "u-1", name: "Local" };
    expect(PresenceViewer.parse(legacy)).toEqual(legacy);
    const relay = { userId: "u-2", name: "Remote", verified: true };
    expect(PresenceViewer.parse(relay)).toEqual(relay);
    const msg = { type: "presence", sessionId: "s-1", viewers: [legacy, relay] };
    expect(Presence.parse(msg)).toEqual(msg);
  });
});
```

Append to `packages/protocol/src/relay.test.ts`:

```typescript
import { RegistryEvent as RegistryEventSchema, UplinkMessage as UplinkMessageSchema, UplinkPresence } from "./relay.js";

describe("relay presence schemas (0c)", () => {
  it("accepts uplink.presence deltas", () => {
    const msg = {
      type: "uplink.presence", sessionId: "s-1",
      viewers: [{ userId: "u-1", name: "Local" }],
    };
    expect(UplinkPresence.parse(msg)).toEqual(msg);
    expect(UplinkMessageSchema.parse(msg)).toEqual(msg);
  });

  it("accepts user online/offline registry events", () => {
    const on = { type: "registry.user.online", userId: "u-1" };
    const off = { type: "registry.user.offline", userId: "u-1" };
    expect(RegistryEventSchema.parse(on)).toEqual(on);
    expect(RegistryEventSchema.parse(off)).toEqual(off);
  });
});
```

(If the existing test files already import these names under different aliases, merge with the existing import lines instead of duplicating.)

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @cadre/protocol test`
Expected: FAIL.

- [ ] **Step 3: Implement**

In `packages/protocol/src/events.ts`, change `PresenceViewer`:

```typescript
export const PresenceViewer = Viewer.extend({
  role: Role.optional(),
  /** true = relay-authenticated principal; false = daemon-local self-declared (3a); absent = legacy local. */
  verified: z.boolean().optional(),
});
```

In `packages/protocol/src/relay.ts` (import `PresenceViewer` from `./events.js` and `UserId` from primitives if not present):

```typescript
// ---- presence (0c) ----
export const UplinkPresence = z.object({
  type: z.literal("uplink.presence"),
  sessionId: SessionId,
  viewers: z.array(PresenceViewer), // daemon-local viewers only (loop guard lives daemon-side)
});
export type UplinkPresence = z.infer<typeof UplinkPresence>;

export const RegistryUserOnline = z.object({ type: z.literal("registry.user.online"), userId: UserId });
export const RegistryUserOffline = z.object({ type: z.literal("registry.user.offline"), userId: UserId });
```

Extend the unions (same delete-and-redeclare approach as the 0b plan used):

```typescript
export const RegistryEvent = z.discriminatedUnion("type", [
  RegistryMachineOnline, RegistryMachineOffline, RegistrySessionUpsert, RegistrySessionRemoved,
  RegistryUserOnline, RegistryUserOffline,
]);

export const UplinkMessage = z.discriminatedUnion("type", [
  UplinkHello, UplinkSessionUpsert, UplinkSessionRemoved, UplinkKeyGrant, UplinkPresence,
]);
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @cadre/protocol test && pnpm --filter @cadre/protocol build`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/protocol/src
git commit -m "feat(protocol): verified presence viewers, uplink.presence, user online events"
```

---

## Task 2: `PresenceTracker` — interface + in-memory implementation

**Files:**
- Create: `packages/relay/src/presence.ts`
- Create: `packages/relay/src/presence.test.ts`

Semantics pinned:
- **Relay viewers:** per-session hash `userId → { name, count }`; multi-tab/device de-dupe by count; entry removed at zero; counts floor at removal (never negative).
- **Local viewers:** per-session snapshot replaced wholesale by each `uplink.presence`.
- **Merge:** relay viewers (`verified: true`) win on userId collision; local viewers join as `verified: false`.
- **Online users:** per-user connection count; `addOnline`/`removeOnline` return `true` only on the 0↔1 transition.
- `touch()` refreshes TTLs (no-op in memory).

- [ ] **Step 1: Write failing tests**

`packages/relay/src/presence.test.ts`:

```typescript
import { describe, expect, it } from "vitest";
import { InMemoryPresenceTracker } from "./presence.js";

describe("InMemoryPresenceTracker", () => {
  it("counts relay viewers per user and dedupes multi-tab", async () => {
    const tracker = new InMemoryPresenceTracker();
    let viewers = await tracker.addRelayViewer("s-1", { userId: "u-1", name: "Yihao" });
    expect(viewers).toEqual([{ userId: "u-1", name: "Yihao", verified: true }]);
    viewers = await tracker.addRelayViewer("s-1", { userId: "u-1", name: "Yihao" }); // second tab
    expect(viewers).toHaveLength(1);
    viewers = await tracker.removeRelayViewer("s-1", "u-1"); // first tab closes
    expect(viewers).toHaveLength(1); // still one tab open
    viewers = await tracker.removeRelayViewer("s-1", "u-1");
    expect(viewers).toHaveLength(0);
    viewers = await tracker.removeRelayViewer("s-1", "u-1"); // floor at zero
    expect(viewers).toHaveLength(0);
  });

  it("merges local viewers as unverified; relay identity wins on collision", async () => {
    const tracker = new InMemoryPresenceTracker();
    await tracker.addRelayViewer("s-1", { userId: "u-1", name: "Relay Yihao" });
    let viewers = await tracker.setLocalViewers("s-1", [
      { userId: "u-1", name: "Local Yihao" }, // collides -> relay wins
      { userId: "gui-abc", name: "Local Guest" },
    ]);
    expect(viewers).toEqual([
      { userId: "u-1", name: "Relay Yihao", verified: true },
      { userId: "gui-abc", name: "Local Guest", verified: false },
    ]);
    viewers = await tracker.setLocalViewers("s-1", []); // snapshot replace
    expect(viewers).toEqual([{ userId: "u-1", name: "Relay Yihao", verified: true }]);
    expect(await tracker.listViewers("s-1")).toEqual(viewers);
    expect(await tracker.listViewers("unknown")).toEqual([]);
  });

  it("tracks online users with 0/1 transitions", async () => {
    const tracker = new InMemoryPresenceTracker();
    expect(await tracker.addOnline("u-1")).toBe(true);
    expect(await tracker.addOnline("u-1")).toBe(false); // second connection
    expect(await tracker.removeOnline("u-1")).toBe(false);
    expect(await tracker.removeOnline("u-1")).toBe(true);
    expect(await tracker.removeOnline("u-1")).toBe(false); // floor
    await tracker.addOnline("u-2");
    expect(await tracker.listOnline()).toEqual(["u-2"]);
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter cadre-relay test`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

`packages/relay/src/presence.ts`:

```typescript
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
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter cadre-relay test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/relay/src/presence.ts packages/relay/src/presence.test.ts
git commit -m "feat(relay): PresenceTracker — counted relay viewers, local merge, online users"
```

---

## Task 3: `GET /users` + `RelayStore.listUsers`

**Files:**
- Modify: `packages/relay/src/store.ts`, `packages/relay/src/store.test.ts`, `packages/relay/src/store-prisma.ts`
- Modify: `packages/relay/src/app.ts`, `packages/relay/src/app.test.ts`

- [ ] **Step 1: Write failing tests**

Append to `packages/relay/src/store.test.ts`:

```typescript
  it("lists users", async () => {
    const store = new InMemoryRelayStore();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    await store.createUser("pk-u2", "Member");
    const users = await store.listUsers();
    expect(users.map((u) => u.displayName).sort()).toEqual(["Admin", "Member"]);
    expect(users.find((u) => u.id === admin!.id)?.isAdmin).toBe(true);
  });
```

Append to `packages/relay/src/app.test.ts` (the `buildApp` deps gain a `presence` field — see Step 3; update the `beforeEach` accordingly):

```typescript
  it("lists users with online flags for authenticated callers", async () => {
    const adminToken = await authenticate(app, adminKp);
    await presence.addOnline((await store.findUserByPublicKey(b64(adminKp.publicKey)))!.id);
    const res = await app.inject({ method: "GET", url: "/users", headers: { authorization: `Bearer ${adminToken}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([
      { userId: expect.any(String), displayName: "admin", online: true },
    ]);
    expect((await app.inject({ method: "GET", url: "/users" })).statusCode).toBe(401);
  });
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter cadre-relay test`
Expected: FAIL.

- [ ] **Step 3: Implement**

`store.ts` — interface + in-memory:

```typescript
  listUsers(): Promise<UserRow[]>;
```

```typescript
  async listUsers(): Promise<UserRow[]> {
    return [...this.users.values()].map((user) => ({ ...user }));
  }
```

`store-prisma.ts`:

```typescript
  async listUsers(): Promise<UserRow[]> {
    return (await this.prisma.user.findMany({ orderBy: { createdAt: "asc" } })).map(toUser);
  }
```

`app.ts` — extend `AppDeps` with `presence: PresenceTracker` (import type from `./presence.js`) and add:

```typescript
  app.get("/users", async (req, reply) => {
    const principal = await principalFrom(req, deps);
    if (!principal) return unauthorized(reply);
    const [users, online] = await Promise.all([deps.store.listUsers(), deps.presence.listOnline()]);
    const onlineSet = new Set(online);
    return users.map((user) => ({ userId: user.id, displayName: user.displayName, online: onlineSet.has(user.id) }));
  });
```

Update every `buildApp({ ... })` call site (app.test.ts, forwarding.test.ts if it builds the app, relay.live.test.ts, server.ts, CLI relay-e2e.test.ts) to pass `presence: new InMemoryPresenceTracker()` — declare a shared `presence` variable in test `beforeEach`es where the new test needs it.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter cadre-relay test`
Expected: PASS. (The CLI e2e is revisited in Task 6's regression run.)

- [ ] **Step 5: Commit**

```bash
git add packages/relay/src
git commit -m "feat(relay): GET /users with online flags; RelayStore.listUsers"
```

---

## Task 4: Live layer — presence emission, uplink ingestion, user online/offline

**Files:**
- Modify: `packages/relay/src/live.ts`
- Create: `packages/relay/src/presence-integration.test.ts`

Behavior pinned:
- `LiveDeps` gains `presence: PresenceTracker` and optional `touchIntervalMs` (default 30_000).
- **User connect:** `addOnline(userId)`; on 0→1 broadcast `{ type: "registry.user.online", userId }` on the `"registry"` channel to the `clients` room. Resolve the display name once via `store.findUserById(principal.id)` → `socket.data.displayName` (fallback `principal.id`).
- **Successful `session.join`** (after the 0b owner check): `addRelayViewer(sessionId, { userId, name: displayName })`; track in `socket.data.joinedSessions: Set<string>`; emit the merged list as `{ type: "presence", sessionId, viewers }` on the `"presence"` socket event to BOTH `session:<id>` and `uplink:<machineId>` rooms (machineId from the join's session lookup — stash it in `socket.data.sessionMachines: Map<sessionId, machineId>`).
- **`session.leave` / user disconnect:** `removeRelayViewer` for each tracked session → emit merged presence to the same two rooms; on disconnect also `removeOnline(userId)` → 1→0 broadcasts `registry.user.offline`.
- **Machine uplink `uplink.presence`:** verify `sessionId` belongs to this machine (`store.findSession`); `setLocalViewers(sessionId, viewers)` (strip any `verified` field defensively) → emit merged presence to `session:<id>` and `uplink:<machineId>`. Track touched sessions in `socket.data.localPresenceSessions: Set<string>`; on machine disconnect (refcount 1→0) clear each via `setLocalViewers(sessionId, [])` + emit.
- **TTL touch:** per-socket `setInterval(touchIntervalMs)` calling `presence.touch([...joinedSessions], userId)` (users) / `presence.touch([...localPresenceSessions], null)` (machines); cleared on disconnect.

- [ ] **Step 1: Write failing tests**

`packages/relay/src/presence-integration.test.ts` (same in-process harness as `forwarding.test.ts` — copy its setup/teardown/`connect`/`once`/`joinRoom`/`settle` helpers verbatim, adding `presence: InMemoryPresenceTracker` to `attachLive` deps):

```typescript
import { createServer } from "node:http";
import { Server } from "socket.io";
import { io as ioc, type Socket } from "socket.io-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PresenceViewer } from "@cadre/protocol";
import { RelayAuth } from "./auth.js";
import { attachLive } from "./live.js";
import { InMemoryPresenceTracker } from "./presence.js";
import { InMemoryRelayStore } from "./store.js";

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");

describe("relay presence", () => {
  let httpServer: ReturnType<typeof createServer>;
  let io: Server;
  let store: InMemoryRelayStore;
  let auth: RelayAuth;
  let presence: InMemoryPresenceTracker;
  let port: number;
  let machineId: string;
  let ownerId: string;
  const sockets: Socket[] = [];

  const connect = (token: string): Socket => {
    const sock = ioc(`http://127.0.0.1:${port}`, { auth: { token }, transports: ["websocket"] });
    sockets.push(sock);
    return sock;
  };
  const once = <T>(sock: Socket, event: string): Promise<T> =>
    new Promise((resolve) => sock.once(event, resolve));
  const joinRoom = (sock: Socket, request: unknown): Promise<{ ok: boolean }> =>
    new Promise((resolve) => sock.emit("room", request, resolve));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

  beforeEach(async () => {
    store = new InMemoryRelayStore();
    auth = new RelayAuth(SECRET);
    presence = new InMemoryPresenceTracker();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    ownerId = admin!.id;
    machineId = (await store.createMachine("pk-m", "dev-box", ownerId)).id;
    await store.upsertSession({
      sessionId: "s-1", machineId, class: "app-managed", status: "running",
      encryptedMeta: "blob", updatedAt: new Date().toISOString(),
    });
    httpServer = createServer();
    io = new Server(httpServer);
    attachLive(io, { store, auth, online: new Set(), presence });
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    port = (httpServer.address() as { port: number }).port;
  });

  afterEach(async () => {
    for (const sock of sockets) sock.disconnect();
    sockets.length = 0;
    io.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("emits verified presence to the session room on join and leave", async () => {
    const a = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(a, "connect");
    await joinRoom(a, { type: "session.join", sessionId: "s-1" });

    const b = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(b, "connect");
    const seen = once<{ type: string; sessionId: string; viewers: PresenceViewer[] }>(a, "presence");
    await joinRoom(b, { type: "session.join", sessionId: "s-1" });
    const update = await seen;
    expect(update.sessionId).toBe("s-1");
    expect(update.viewers).toEqual([{ userId: ownerId, name: "Admin", verified: true }]); // deduped by userId

    const afterLeave = once<{ viewers: PresenceViewer[] }>(a, "presence");
    await joinRoom(b, { type: "session.leave", sessionId: "s-1" });
    expect((await afterLeave).viewers).toHaveLength(1); // a still viewing
  });

  it("clears a disconnecting socket's viewers and emits to the machine uplink too", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const uplinkPresence: { viewers: PresenceViewer[] }[] = [];
    machine.on("presence", (msg: { viewers: PresenceViewer[] }) => uplinkPresence.push(msg));

    const viewer = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(viewer, "connect");
    await joinRoom(viewer, { type: "session.join", sessionId: "s-1" });
    await settle();
    expect(uplinkPresence.at(-1)?.viewers).toHaveLength(1); // daemon learned about the remote viewer

    viewer.disconnect();
    await settle();
    expect(uplinkPresence.at(-1)?.viewers).toHaveLength(0);
    expect(await presence.listViewers("s-1")).toHaveLength(0);
  });

  it("merges daemon-local viewers from uplink.presence and clears them on machine disconnect", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const watcher = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(watcher, "connect");
    await joinRoom(watcher, { type: "session.join", sessionId: "s-1" });

    const seen = once<{ viewers: PresenceViewer[] }>(watcher, "presence");
    machine.emit("uplink", {
      type: "uplink.presence", sessionId: "s-1",
      viewers: [{ userId: "gui-abc", name: "Local Guest" }],
    });
    const update = await seen;
    expect(update.viewers).toContainEqual({ userId: "gui-abc", name: "Local Guest", verified: false });
    expect(update.viewers).toContainEqual({ userId: ownerId, name: "Admin", verified: true });

    const cleared = once<{ viewers: PresenceViewer[] }>(watcher, "presence");
    machine.disconnect();
    expect((await cleared).viewers).toEqual([{ userId: ownerId, name: "Admin", verified: true }]);
  });

  it("ignores uplink.presence for sessions of other machines", async () => {
    await store.upsertSession({
      sessionId: "s-other", machineId: "other-machine", class: "app-managed", status: "running",
      encryptedMeta: "blob", updatedAt: new Date().toISOString(),
    });
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    machine.emit("uplink", {
      type: "uplink.presence", sessionId: "s-other",
      viewers: [{ userId: "gui-abc", name: "Evil" }],
    });
    await settle();
    expect(await presence.listViewers("s-other")).toHaveLength(0);
  });

  it("broadcasts user online/offline registry events on 0/1 transitions", async () => {
    const watcher = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(watcher, "connect");

    const stranger = (await store.createUser("pk-s", "Stranger")).id;
    const onlineSeen = once<{ type: string; userId: string }>(watcher, "registry");
    const a = connect(await auth.issueToken({ kind: "user", id: stranger }));
    await once(a, "connect");
    expect(await onlineSeen).toEqual({ type: "registry.user.online", userId: stranger });

    const b = connect(await auth.issueToken({ kind: "user", id: stranger })); // second tab: no event
    await once(b, "connect");
    const events: unknown[] = [];
    watcher.on("registry", (event) => events.push(event));
    b.disconnect();
    await settle();
    expect(events).toHaveLength(0); // still one connection open
    const offlineSeen = once<{ type: string; userId: string }>(watcher, "registry");
    a.disconnect();
    expect(await offlineSeen).toEqual({ type: "registry.user.offline", userId: stranger });
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter cadre-relay test`
Expected: FAIL (also: `attachLive` deps typecheck error until `presence` is added).

- [ ] **Step 3: Implement in `live.ts`**

1. `LiveDeps` gains `presence: PresenceTracker; touchIntervalMs?: number;`.
2. Helper inside `attachLive`:

```typescript
  const emitPresence = async (sessionId: string, machineId: string): Promise<void> => {
    const viewers = await deps.presence.listViewers(sessionId);
    const msg = { type: "presence", sessionId, viewers };
    io.to(`session:${sessionId}`).to(`uplink:${machineId}`).emit("presence", msg);
  };
```

3. **User branch** additions (display name, online tracking, join/leave hooks, disconnect cleanup, touch interval):

```typescript
      const joinedSessions = new Set<string>();
      const sessionMachines = new Map<string, string>();
      void (async () => {
        const user = await deps.store.findUserById(principal.id);
        socket.data.displayName = user?.displayName ?? principal.id;
        if (await deps.presence.addOnline(principal.id)) {
          io.to(CLIENTS_ROOM).emit("registry", { type: "registry.user.online", userId: principal.id });
        }
      })();
      const touchTimer = setInterval(() => {
        void deps.presence.touch([...joinedSessions], principal.id).catch(() => undefined);
      }, deps.touchIntervalMs ?? 30_000);
```

   In the `session.join` success path (after `socket.join(...)`, before the ack):

```typescript
            if (request.type === "session.join") {
              joinedSessions.add(request.sessionId);
              sessionMachines.set(request.sessionId, machine.id);
              await deps.presence.addRelayViewer(request.sessionId, {
                userId: principal.id, name: (socket.data.displayName as string) ?? principal.id,
              });
              await emitPresence(request.sessionId, machine.id);
            }
```

   In the `session.leave` path:

```typescript
            if (joinedSessions.delete(request.sessionId)) {
              const sessionMachineId = sessionMachines.get(request.sessionId);
              await deps.presence.removeRelayViewer(request.sessionId, principal.id);
              if (sessionMachineId) await emitPresence(request.sessionId, sessionMachineId);
            }
```

   New user-socket disconnect handler:

```typescript
      socket.on("disconnect", () => {
        clearInterval(touchTimer);
        void (async () => {
          for (const sessionId of joinedSessions) {
            await deps.presence.removeRelayViewer(sessionId, principal.id);
            const sessionMachineId = sessionMachines.get(sessionId);
            if (sessionMachineId) await emitPresence(sessionId, sessionMachineId);
          }
          if (await deps.presence.removeOnline(principal.id)) {
            io.to(CLIENTS_ROOM).emit("registry", { type: "registry.user.offline", userId: principal.id });
          }
        })().catch(() => undefined);
      });
```

   (The 0b `session.leave` handling returned early before any presence bookkeeping — restructure so the leave ack still fires immediately and presence work happens before the ack, mirroring the join path. Keep the uniform-deny behavior untouched.)

4. **Machine branch** additions — track local-presence sessions, ingest `uplink.presence` (new case in the `UplinkMessage` switch):

```typescript
      const localPresenceSessions = new Set<string>();
```

```typescript
      } else if (msg.type === "uplink.presence") {
        const session = await deps.store.findSession(msg.sessionId);
        if (!session || session.machineId !== machineId) return;
        localPresenceSessions.add(msg.sessionId);
        await deps.presence.setLocalViewers(
          msg.sessionId,
          msg.viewers.map((viewer) => ({ userId: viewer.userId, name: viewer.name })),
        );
        await emitPresence(msg.sessionId, machineId);
      }
```

   And in the machine disconnect path (inside the existing refcount-to-zero branch):

```typescript
        for (const sessionId of localPresenceSessions) {
          void deps.presence.setLocalViewers(sessionId, []).then(() => emitPresence(sessionId, machineId)).catch(() => undefined);
        }
```

   Plus a machine-socket touch interval mirroring the user one (`presence.touch([...localPresenceSessions], null)`), cleared on disconnect.

5. Update all `attachLive(io, { ... })` call sites in tests (`live.test.ts`, `forwarding.test.ts`, `relay.live.test.ts`, CLI `relay-e2e.test.ts`) and `server.ts` to pass `presence` (in-memory for tests; server.ts is finished in Task 5).

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter cadre-relay test`
Expected: PASS — presence integration + all 0a/0b suites.

- [ ] **Step 5: Commit**

```bash
git add packages/relay/src/live.ts packages/relay/src/presence-integration.test.ts packages/relay/src/server.ts packages/relay/src/live.test.ts packages/relay/src/forwarding.test.ts packages/relay/src/relay.live.test.ts
git commit -m "feat(relay): relay-authenticated presence — rooms drive merged viewer events"
```

---

## Task 5: Redis — `RedisPresenceTracker` + socket.io Redis adapter

**Files:**
- Create: `packages/relay/src/presence-redis.ts`
- Modify: `packages/relay/src/server.ts`, `packages/relay/package.json`, `packages/relay/src/index.ts`, `deploy/README.md`

No unit tests (thin Redis mapping — the PrismaRelayStore precedent); verified by the Task 7 live test.

- [ ] **Step 1: Implement the tracker**

Add deps to `packages/relay/package.json`: `"ioredis": "^5.4.0"`, `"@socket.io/redis-adapter": "^8.3.0"`.

`packages/relay/src/presence-redis.ts`:

```typescript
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
```

- [ ] **Step 2: Wire `server.ts`**

In `packages/relay/src/server.ts`, after the existing store/auth/online setup:

```typescript
import { createAdapter } from "@socket.io/redis-adapter";
import { Redis } from "ioredis";
import { InMemoryPresenceTracker, type PresenceTracker } from "./presence.js";
import { RedisPresenceTracker } from "./presence-redis.js";
```

```typescript
const redisUrl = process.env.REDIS_URL;
let presence: PresenceTracker = new InMemoryPresenceTracker();
let adapterClients: [Redis, Redis] | undefined;
if (redisUrl) {
  const pub = new Redis(redisUrl);
  presence = new RedisPresenceTracker(pub);
  adapterClients = [pub, pub.duplicate()];
}
```

Pass `presence` into `buildApp({ ... })` and `attachLive(io, { ... })`; after constructing `io`:

```typescript
if (adapterClients) io.adapter(createAdapter(adapterClients[0], adapterClients[1]));
```

(Redis unavailability degrades presence only — without `REDIS_URL` the in-memory tracker keeps single-node forwarding + presence fully working, per spec §6.)

Export the trackers from `packages/relay/src/index.ts`:

```typescript
export { InMemoryPresenceTracker, type PresenceTracker, type RelayViewer } from "./presence.js";
export { RedisPresenceTracker } from "./presence-redis.js";
```

Update `deploy/README.md`: note that the relay now consumes `REDIS_URL` (already provided by the compose stack) for presence + multi-node rooms.

- [ ] **Step 3: Verify + commit**

Run: `pnpm install && pnpm --filter cadre-relay typecheck && pnpm --filter cadre-relay test`
Expected: green (Redis paths untested here; live test in Task 7).

```bash
git add packages/relay deploy/README.md pnpm-lock.yaml
git commit -m "feat(relay): Redis presence tracker + socket.io Redis adapter behind REDIS_URL"
```

---

## Task 6: Daemon + client — uplink deltas, loop guard, local rebroadcast

**Files:**
- Modify: `packages/daemon/src/manager.ts` (+ create `packages/daemon/src/manager.external-presence.test.ts`)
- Modify: `packages/daemon/src/forwarder.ts`, `packages/daemon/src/forwarder.test.ts`
- Modify: `packages/transport/src/relay-client.ts`, `packages/transport/src/relay-client.test.ts`

Behavior pinned:
- **Manager:** `emitExternalPresence(msg: PresenceMsg)` — emits the message to all `onEvent` handlers (relay-merged presence reaches local clients); `listLocalPresence(): PresenceMsg[]` — current local viewer list per attached session, built from the same source the 3a `presence` events use (find the helper that constructs `{ type: "presence", ... }` in `manager.ts` — reuse it; if it's inline, extract a private `presenceFor(sessionId)` first).
- **Forwarder loop guard:** a presence event is uplinked **only** if every viewer lacks a `verified` field (relay-merged lists always carry `verified` — they must never echo back up). Presence events are **no longer encrypted-forwarded** as session frames (the relay is the merge authority; remote clients receive plaintext `"presence"` from the relay).
- **Forwarder inbound:** socket `"presence"` event → zod-parse `Presence` → `options.emitExternalPresence?.(msg)`.
- **Forwarder snapshot:** on every socket `connect`, after the hello, uplink `listLocalPresence()` as `uplink.presence` messages (idempotent snapshot, spec §3).
- **RelayTransportClient:** socket `"presence"` event → zod-parse `Presence` → dispatch to `onEvent` handlers (plaintext, like registry events).

- [ ] **Step 1: Write failing manager test**

`packages/daemon/src/manager.external-presence.test.ts` (clone the construction pattern from `manager.presence.test.ts` — fake registry/adapter setup as that file does):

```typescript
import { describe, expect, it } from "vitest";
import { SessionManager } from "./manager.js";
import { createAdapterRegistry } from "./test-helpers.js"; // use whatever manager.presence.test.ts uses to build a manager

describe("external presence injection (0c)", () => {
  it("rebroadcasts injected relay presence to event handlers", () => {
    const manager = new SessionManager({ registry: createAdapterRegistry() });
    const events: unknown[] = [];
    manager.onEvent((event) => events.push(event));
    const msg = {
      type: "presence" as const, sessionId: "s-1",
      viewers: [{ userId: "u-remote", name: "Remote", verified: true }],
    };
    manager.emitExternalPresence(msg);
    expect(events).toContainEqual(msg);
  });

  it("lists local presence snapshots", () => {
    const manager = new SessionManager({ registry: createAdapterRegistry() });
    expect(manager.listLocalPresence()).toEqual([]); // no attachments yet
  });
});
```

(Adapt the `SessionManager` construction + an attach-then-list assertion to the helpers `manager.presence.test.ts` actually uses — drive one `attach` through `manager.handle` with a `ReplyContext` and assert `listLocalPresence()` returns that session's viewer.)

- [ ] **Step 2: Implement manager additions**

In `packages/daemon/src/manager.ts`:

```typescript
  /** 0c: relay-merged presence injected by the RelayForwarder; rebroadcast to local clients. */
  emitExternalPresence(msg: PresenceMsg): void {
    this.emit(msg);
  }

  /** 0c: current local viewer lists (the same data the 3a presence events carry). */
  listLocalPresence(): PresenceMsg[] {
    // build from the same attachment map the existing presence emission uses —
    // reuse/extract the helper that constructs { type: "presence", sessionId, viewers }
  }
```

(import `PresenceMsg` type from `@cadre/protocol`; implement `listLocalPresence` against the real attachment structure found in the file.)

Run: `pnpm --filter cadred test` → manager tests PASS.

- [ ] **Step 3: Forwarder — failing tests, then implement**

Append to `packages/daemon/src/forwarder.test.ts` (inside the existing describe, reusing `makeHarness` — extend the harness options with `emitExternalPresence` collection):

```typescript
  it("uplinks local presence deltas but never relay-derived ones (loop guard)", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    const local = { type: "presence", sessionId: "s-1", viewers: [{ userId: "gui-1", name: "Local" }] };
    h.lifecycle.emit("event", local);
    const uplinked = h.socket.sent.filter(
      (m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.presence",
    );
    expect(uplinked).toHaveLength(1);
    expect((uplinked[0]!.payload as { viewers: unknown[] }).viewers).toEqual(local.viewers);
    // presence is NOT encrypted-forwarded anymore
    expect(h.frames().filter((f) => f.scope === "session")).toHaveLength(0);

    const merged = { type: "presence", sessionId: "s-1", viewers: [{ userId: "u-1", name: "Remote", verified: true }] };
    h.lifecycle.emit("event", merged);
    expect(h.socket.sent.filter(
      (m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.presence",
    )).toHaveLength(1); // unchanged — guarded
  });

  it("injects inbound relay presence into the local broadcast", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    const msg = { type: "presence", sessionId: "s-1", viewers: [{ userId: "u-1", name: "Remote", verified: true }] };
    h.socket.emit("presence", msg);
    expect(h.injected).toEqual([msg]);
    h.socket.emit("presence", { garbage: true });
    expect(h.injected).toHaveLength(1);
  });

  it("uplinks a local presence snapshot on connect", async () => {
    const h = makeHarness(); // harness listLocalPresence returns one snapshot for s-1
    await h.forwarder.start();
    const snapshots = h.socket.sent.filter(
      (m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.presence",
    );
    expect(snapshots.length).toBeGreaterThanOrEqual(1);
  });
```

Harness extensions: add to `makeHarness` —

```typescript
  const injected: unknown[] = [];
```

and to the `RelayForwarder` options in the harness:

```typescript
    listLocalPresence: () => [{ type: "presence" as const, sessionId: "s-1", viewers: [{ userId: "gui-1", name: "Local" }] }],
    emitExternalPresence: (msg) => injected.push(msg),
```

returning `injected` from the harness. Implement in `packages/daemon/src/forwarder.ts`:

1. Options additions:

```typescript
  /** 0c: local 3a presence snapshot, uplinked on every connect (manager.listLocalPresence). */
  listLocalPresence?: () => PresenceMsg[];
  /** 0c: inject relay-merged presence into the local broadcast (manager.emitExternalPresence). */
  emitExternalPresence?: (msg: PresenceMsg) => void;
```

2. In the `onEvent` subscription, replace the unconditional `this.sendEvent(event)` with:

```typescript
      if (event.type === "presence") {
        // Loop guard: only daemon-local viewers flow up; relay-merged lists carry `verified`.
        if (event.viewers.every((viewer) => viewer.verified === undefined)) {
          socket.emit("uplink", { type: "uplink.presence", sessionId: event.sessionId, viewers: event.viewers });
        }
        return;
      }
      this.sendEvent(event);
```

3. In the `connect` handler, after the hello emit:

```typescript
      for (const presence of this.options.listLocalPresence?.() ?? []) {
        socket.emit("uplink", { type: "uplink.presence", sessionId: presence.sessionId, viewers: presence.viewers });
      }
```

4. New socket listener in `start()` (import `Presence` schema + `PresenceMsg` type from `@cadre/protocol`):

```typescript
    socket.on("presence", (raw: unknown) => {
      const parsed = Presence.safeParse(raw);
      if (parsed.success) this.options.emitExternalPresence?.(parsed.data);
    });
```

5. Wire both new options in `packages/cli/src/daemon.ts`:

```typescript
      listLocalPresence: () => relayManager.listLocalPresence(),
      emitExternalPresence: (msg) => relayManager.emitExternalPresence(msg),
```

Run: `pnpm --filter cadred test && pnpm --filter cadre test` → PASS.

- [ ] **Step 4: RelayTransportClient — failing test, then implement**

Append to `packages/transport/src/relay-client.test.ts`:

```typescript
  it("dispatches plaintext relay presence events", async () => {
    await client.connect();
    const events: unknown[] = [];
    client.onEvent((event) => events.push(event));
    const msg = { type: "presence", sessionId: "s-1", viewers: [{ userId: "u-1", name: "Y", verified: true }] };
    serverSockets[0]!.emit("presence", msg);
    serverSockets[0]!.emit("presence", { bad: true });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toEqual(msg);
  });
```

Implement in `packages/transport/src/relay-client.ts` — in `connect()`, next to the `key.grant` listener:

```typescript
    socket.on("presence", (raw: unknown) => {
      const parsed = Presence.safeParse(raw);
      if (!parsed.success) return;
      for (const handler of this.handlers) handler(parsed.data);
    });
```

(add `Presence` to the `@cadre/protocol` value imports).

Run: `pnpm --filter @cadre/transport test` → PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon packages/transport packages/cli/src/daemon.ts
git commit -m "feat(cadred): presence uplink deltas + relay merge rebroadcast with loop guard"
```

---

## Task 7: Live test (Redis) + full regression

**Files:**
- Create: `packages/relay/src/presence.live.test.ts`
- Modify: `packages/relay/package.json` (test exclude pattern already covers `*.live.test.ts`)

- [ ] **Step 1: Write the gated live test**

`packages/relay/src/presence.live.test.ts` — the spec §7 scenario against real Redis (compose stack):

```typescript
// Live: requires Redis (REDIS_URL) — e.g.
//   docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d redis
//   CADRE_LIVE_RELAY=1 REDIS_URL=redis://localhost:6379 pnpm --filter cadre-relay exec vitest run src/presence.live.test.ts
import { createServer } from "node:http";
import { Server } from "socket.io";
import { io as ioc, type Socket } from "socket.io-client";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PresenceViewer } from "@cadre/protocol";
import { RelayAuth } from "./auth.js";
import { attachLive } from "./live.js";
import { RedisPresenceTracker } from "./presence-redis.js";
import { InMemoryRelayStore } from "./store.js";

const RUN = process.env.CADRE_LIVE_RELAY === "1" && !!process.env.REDIS_URL;

describe.skipIf(!RUN)("relay presence live (Redis)", () => {
  const SECRET = new TextEncoder().encode("live-test-secret-32-plus-chars-long!!");
  let redis: Redis;
  let httpServer: ReturnType<typeof createServer>;
  let io: Server;
  let auth: RelayAuth;
  let port: number;
  let machineId: string;
  let ownerId: string;
  const sockets: Socket[] = [];

  beforeAll(async () => {
    redis = new Redis(process.env.REDIS_URL!);
    const stale = await redis.keys("presence:*");
    if (stale.length > 0) await redis.del(...stale);
    const store = new InMemoryRelayStore();
    auth = new RelayAuth(SECRET);
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    ownerId = admin!.id;
    machineId = (await store.createMachine("pk-m", "live-box", ownerId)).id;
    await store.upsertSession({
      sessionId: "live-s", machineId, class: "app-managed", status: "running",
      encryptedMeta: "blob", updatedAt: new Date().toISOString(),
    });
    httpServer = createServer();
    io = new Server(httpServer);
    attachLive(io, { store, auth, online: new Set(), presence: new RedisPresenceTracker(redis, 5) });
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    port = (httpServer.address() as { port: number }).port;
  });

  afterAll(async () => {
    for (const sock of sockets) sock.disconnect();
    io?.close();
    await new Promise<void>((resolve) => httpServer?.close(() => resolve()));
    await redis?.quit();
  });

  const connect = async (token: string): Promise<Socket> => {
    const sock = ioc(`http://127.0.0.1:${port}`, { auth: { token }, transports: ["websocket"] });
    sockets.push(sock);
    await new Promise((resolve) => sock.once("connect", resolve));
    return sock;
  };
  const join = (sock: Socket, sessionId: string) =>
    new Promise((resolve) => sock.emit("room", { type: "session.join", sessionId }, resolve));

  it("two viewers see each other verified; detach drops to one; local viewers merge unverified", async () => {
    const a = await connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await join(a, "live-s");
    const twoViewers = new Promise<{ viewers: PresenceViewer[] }>((resolve) =>
      a.on("presence", (msg: { viewers: PresenceViewer[] }) => { if (msg.viewers.length >= 1) resolve(msg); }),
    );
    const b = await connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await join(b, "live-s");
    const update = await twoViewers;
    expect(update.viewers.every((viewer) => viewer.verified === true)).toBe(true);

    const machine = await connect(await auth.issueToken({ kind: "machine", id: machineId }));
    const withLocal = new Promise<{ viewers: PresenceViewer[] }>((resolve) =>
      a.on("presence", (msg: { viewers: PresenceViewer[] }) => {
        if (msg.viewers.some((viewer) => viewer.verified === false)) resolve(msg);
      }),
    );
    machine.emit("uplink", {
      type: "uplink.presence", sessionId: "live-s",
      viewers: [{ userId: "gui-local", name: "Local Guest" }],
    });
    const merged = await withLocal;
    expect(merged.viewers).toContainEqual({ userId: "gui-local", name: "Local Guest", verified: false });
  }, 20_000);

  it("emits user online/offline registry events", async () => {
    const watcher = await connect(await auth.issueToken({ kind: "user", id: ownerId }));
    const events: { type: string }[] = [];
    watcher.on("registry", (event: { type: string }) => events.push(event));
    const ghost = await connect(await auth.issueToken({ kind: "user", id: "ghost-user" }));
    ghost.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(["registry.user.online", "registry.user.offline"]),
    );
  }, 20_000);
});
```

- [ ] **Step 2: Run it live**

```bash
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d redis
CADRE_LIVE_RELAY=1 REDIS_URL=redis://localhost:6379 pnpm --filter cadre-relay exec vitest run src/presence.live.test.ts
```

Expected: PASS. Also verify the gate: `pnpm --filter cadre-relay test` (no env) skips it. If Docker is unavailable, mark pending in the commit body — never fake.

- [ ] **Step 3: Full regression + commit**

```bash
pnpm -r build
pnpm -r test
```

```bash
git add packages/relay/src/presence.live.test.ts
git commit -m "feat(relay): Redis presence live test"
```

---

## Task 8: Docs + bookkeeping

**Files:**
- Modify: `DESIGN.md` (§11), `README.md`, `CLAUDE.md`, `docs/superpowers/deferred-followups.md`

- [ ] **Step 1: Update docs**

- `DESIGN.md` §11: Phase 0c done (relay-authenticated presence, `verified` viewers, user online/offline, Redis adapter); Phase 0 complete — next phases per plan.
- `README.md` + `CLAUDE.md`: phase status mentions (0a/0b/0c built and tested).
- `docs/superpowers/deferred-followups.md`: add a "From Phase 0b/0c" section if any new deferrals surfaced during implementation (e.g., presence TTL tuning, GUI verified-badge rendering — the store already passes `verified` through; rendering is UI polish owned by a later pass).

- [ ] **Step 2: Final regression + commit**

```bash
pnpm -r build && pnpm -r test
git add DESIGN.md README.md CLAUDE.md docs/superpowers/deferred-followups.md
git commit -m "docs: record Phase 0c completion — Phase 0 relay done"
```

---

## Notes for the implementer

- **Order:** Task 1 first; 2→3→4 are the relay chain; 5 after 4; 6 needs 1 (and 0b's forwarder/client); 7 needs 4+5+6; 8 last.
- **Known unknowns, flagged inline:** the manager's internal presence/attachment structure (Task 6 Steps 1–2 — find where `{ type: "presence" }` events are built in `manager.ts` and reuse that source); the exact shape of `manager.presence.test.ts` helpers. Confirm against code, adapt minimally, record in commit bodies.
- **Plaintext boundary:** presence and registry events are deliberately plaintext (routing metadata — same class as session status). Session *content* stays inside 0b's encrypted frames. If you find yourself encrypting presence — stop; if you find yourself putting transcript data in presence — stop harder.
- **Loop guard is the invariant to protect:** daemon → relay only ever carries viewers without `verified`; relay → anywhere always sets `verified`. Both sides are tested; don't weaken either.
- **Update every `attachLive`/`buildApp` call site** when deps grow (`presence`) — including the 0b CLI e2e test and `relay.live.test.ts`.
