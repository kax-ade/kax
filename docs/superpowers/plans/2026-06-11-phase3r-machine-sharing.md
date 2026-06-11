# Phase 3R — Machine Sharing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Repo override (CLAUDE.md):** coding tasks dispatch to Codex via the `codex` MCP server; Codex edits files only (its sandbox cannot run commands here) — the orchestrator runs all tests/builds/commits and the two-stage reviews.

**Goal:** A machine owner shares their machine with another enrolled relay user at a role (`collaborator`/`observer`); the sharee gets full 3a–3e semantics over the relay — decrypt sessions, attributed input, verified presence, approval audit, observer read-only — per `docs/superpowers/specs/2026-06-11-phase3r-machine-sharing-design.md`.

**Architecture:** The relay stamps each client→machine `relay.frame` with the socket's authenticated `senderUserId` (overwriting anything client-set); the daemon demuxes per user and addresses replies with `targetUserId`, which the relay routes to the `user:<id>` room. A `Share` table drives owner-or-sharee authorization (rooms + keys REST) and multi-grantee key publication. The manager gains a machine-level default-role map feeding the existing 3d `effectiveRole` enforcement.

**Tech Stack:** Node 22, TypeScript, zod, socket.io, Fastify, Prisma/Postgres, vitest. Same conventions as the 0b/0c plans (zod-first, zero-trust drops, Conventional Commits to `main`, no AI co-author trailers).

**Trust posture (spec §7):** daemon trusts the relay's `senderUserId` stamp and relay-asserted sharee public keys — same boundary as 0b's `senderPublicKey`. Shares are irrevocable this phase; role adjustable via re-share upsert.

---

## File structure

| File | Action | Responsibility |
| --- | --- | --- |
| `packages/protocol/src/relay.ts` (+ test) | Modify | `RelayFrame.senderUserId/targetUserId`, `ShareRole`, `ShareCreateRequest`, `MachineShareInfo`. |
| `packages/relay/prisma/schema.prisma` | Modify | `Share` model. |
| `packages/relay/src/store.ts`, `store-prisma.ts` (+ test) | Modify | `ShareRow`, `upsertShare`/`findShare`/`listShares`. |
| `packages/relay/src/app.ts` (+ test) | Modify | `POST`/`GET /machines/:id/shares`; widen `/machines/:id/keys` to sharees; `shareEvents` emit. |
| `packages/relay/src/live.ts` | Modify | Owner-or-sharee room auth; `senderUserId` stamp; `targetUserId` routing; `share` push to uplink. |
| `packages/relay/src/sharing.test.ts` | Create | In-process socket.io tests for stamp/route/auth/push. |
| `packages/relay/src/server.ts` | Modify | Shared `EventEmitter` wiring (`shareEvents`). |
| `packages/daemon/src/manager.ts` (+ test) | Modify | `setDefaultRole`; `effectiveRole` fallback. |
| `packages/daemon/src/forwarder.ts` (+ test) | Modify | Grantee map + `syncShares`; per-user demux; `targetUserId` replies; `share` event. |
| `packages/cli/src/daemon.ts` | Modify | Wire `setDefaultRole`. |
| `packages/cli/src/cli.ts` (+ test), `relay-rest.ts` | Modify/Create | `cadre users`, `cadre share`. |
| `packages/cli/src/share-e2e.test.ts` | Create | Two-user in-process e2e. |
| `DESIGN.md`, `README.md`, `CLAUDE.md`, `docs/superpowers/deferred-followups.md` | Modify | Phase 3R progress + deferrals. |

---

## Task 1: Protocol — frame sender/target fields + share schemas

**Files:**
- Modify: `packages/protocol/src/relay.ts`, `packages/protocol/src/relay.test.ts`

- [ ] **Step 1: Write failing tests**

Append inside the existing top-level `describe` in `packages/protocol/src/relay.test.ts` (extend the existing `from "./relay.js"` import with `ShareRole, ShareCreateRequest, MachineShareInfo`):

```typescript
  it("accepts relay frames with sender/target user ids (3R)", () => {
    const base = {
      type: "relay.frame", scope: "session", machineId: "m-1", sessionId: "s-1",
      nonce: "n", ciphertext: "c",
    };
    expect(RelayFrame.parse(base)).toEqual(base);
    const stamped = { ...base, senderUserId: "u-1" };
    expect(RelayFrame.parse(stamped)).toEqual(stamped);
    const targeted = { ...base, targetUserId: "u-2" };
    expect(RelayFrame.parse(targeted)).toEqual(targeted);
  });

  it("accepts share schemas (3R)", () => {
    expect(ShareRole.parse("collaborator")).toBe("collaborator");
    expect(ShareRole.safeParse("owner").success).toBe(false); // owner is not shareable
    const req = { userId: "u-2", role: "observer" };
    expect(ShareCreateRequest.parse(req)).toEqual(req);
    const info = {
      machineId: "m-1", userId: "u-2", role: "collaborator",
      publicKey: "pk", displayName: "Bob",
    };
    expect(MachineShareInfo.parse(info)).toEqual(info);
  });
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @cadre/protocol test`
Expected: FAIL (names not exported).

- [ ] **Step 3: Implement**

In `packages/protocol/src/relay.ts`, edit the `RelayFrame` base object (it is a `z.object({...}).refine(...)` — add the two fields inside the object, before the `.refine`):

```typescript
    nonce: z.string().min(1),
    ciphertext: z.string().min(1), // secretbox(encoded ClientCommandMsg | DaemonEventMsg, scope key)
    /** 3R: relay-stamped verified sender on client->machine frames (relay always overwrites). */
    senderUserId: UserId.optional(),
    /** 3R: daemon-set reply target; relay routes to user:<id> instead of the scope room. */
    targetUserId: UserId.optional(),
```

Add a sharing section (after the rooms section, before `UplinkMessage`):

```typescript
// ---- machine sharing (3R) ----
export const ShareRole = z.enum(["collaborator", "observer"]);
export type ShareRole = z.infer<typeof ShareRole>;

export const ShareCreateRequest = z.object({ userId: UserId, role: ShareRole });
export type ShareCreateRequest = z.infer<typeof ShareCreateRequest>;

/** Shares listing entry / `share` uplink event payload. publicKey is relay-asserted (spec §7). */
export const MachineShareInfo = z.object({
  machineId: MachineId,
  userId: UserId,
  role: ShareRole,
  publicKey: z.string().min(1),
  displayName: z.string(),
});
export type MachineShareInfo = z.infer<typeof MachineShareInfo>;
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @cadre/protocol test && pnpm --filter @cadre/protocol build`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/protocol/src
git commit -m "feat(protocol): relay frame sender/target ids + machine share schemas"
```

---

## Task 2: Relay store — `Share` rows

**Files:**
- Modify: `packages/relay/src/store.ts`, `packages/relay/src/store.test.ts`, `packages/relay/src/store-prisma.ts`, `packages/relay/prisma/schema.prisma`

- [ ] **Step 1: Write failing tests**

Append inside the existing top-level `describe` in `packages/relay/src/store.test.ts`:

```typescript
  it("upserts, finds, and lists machine shares", async () => {
    const store = new InMemoryRelayStore();
    const created = await store.upsertShare("m-1", "u-2", "collaborator");
    expect(created).toMatchObject({ machineId: "m-1", userId: "u-2", role: "collaborator" });
    const updated = await store.upsertShare("m-1", "u-2", "observer"); // re-share updates role
    expect(updated.role).toBe("observer");
    expect(await store.listShares("m-1")).toHaveLength(1);
    expect(await store.findShare("m-1", "u-2")).toMatchObject({ role: "observer" });
    expect(await store.findShare("m-1", "u-9")).toBeNull();
    expect(await store.listShares("m-9")).toEqual([]);
  });
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter cadre-relay test`
Expected: FAIL.

- [ ] **Step 3: Implement**

`packages/relay/src/store.ts` — add after `InviteRow`:

```typescript
export type ShareRole = "collaborator" | "observer";

export type ShareRow = {
  machineId: string;
  userId: string;
  role: ShareRole;
  createdAt: number;
};
```

Add to the `RelayStore` interface (after `listKeyGrants`):

```typescript
  /** Idempotent upsert keyed by (machineId, userId); re-share updates the role. */
  upsertShare(machineId: string, userId: string, role: ShareRow["role"]): Promise<ShareRow>;
  findShare(machineId: string, userId: string): Promise<ShareRow | null>;
  listShares(machineId: string): Promise<ShareRow[]>;
```

Add to `InMemoryRelayStore` (new field beside `keyGrants`, methods beside `listKeyGrants`):

```typescript
  private readonly shares = new Map<string, ShareRow>();
```

```typescript
  async upsertShare(machineId: string, userId: string, role: ShareRow["role"]): Promise<ShareRow> {
    const key = `${machineId}\0${userId}`;
    const existing = this.shares.get(key);
    const row: ShareRow = existing ? { ...existing, role } : { machineId, userId, role, createdAt: Date.now() };
    this.shares.set(key, row);
    return { ...row };
  }

  async findShare(machineId: string, userId: string): Promise<ShareRow | null> {
    const row = this.shares.get(`${machineId}\0${userId}`);
    return row ? { ...row } : null;
  }

  async listShares(machineId: string): Promise<ShareRow[]> {
    return [...this.shares.values()]
      .filter((row) => row.machineId === machineId)
      .map((row) => ({ ...row }));
  }
```

`packages/relay/prisma/schema.prisma` — add model:

```prisma
model Share {
  machineId String
  userId    String
  role      String // "collaborator" | "observer"
  createdAt DateTime @default(now())

  @@id([machineId, userId])
  @@index([machineId])
}
```

`packages/relay/src/store-prisma.ts` — add to `PrismaRelayStore` (import `ShareRow` from `./store.js`; place near `listKeyGrants`):

```typescript
  async upsertShare(machineId: string, userId: string, role: ShareRow["role"]): Promise<ShareRow> {
    const row = await this.prisma.share.upsert({
      where: { machineId_userId: { machineId, userId } },
      create: { machineId, userId, role },
      update: { role },
    });
    return { machineId: row.machineId, userId: row.userId, role: row.role as ShareRow["role"], createdAt: row.createdAt.getTime() };
  }

  async findShare(machineId: string, userId: string): Promise<ShareRow | null> {
    const row = await this.prisma.share.findUnique({ where: { machineId_userId: { machineId, userId } } });
    return row ? { machineId: row.machineId, userId: row.userId, role: row.role as ShareRow["role"], createdAt: row.createdAt.getTime() } : null;
  }

  async listShares(machineId: string): Promise<ShareRow[]> {
    const rows = await this.prisma.share.findMany({ where: { machineId } });
    return rows.map((row) => ({ machineId: row.machineId, userId: row.userId, role: row.role as ShareRow["role"], createdAt: row.createdAt.getTime() }));
  }
```

Regenerate the Prisma client: `pnpm --filter cadre-relay exec prisma generate`

Generate the migration (needs the compose Postgres; if Docker is unavailable, commit the schema change and note the pending migration in the commit body — never fake):

```bash
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d postgres
pnpm --filter cadre-relay exec prisma migrate dev --name machine_shares
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter cadre-relay test && pnpm --filter cadre-relay typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/relay/src packages/relay/prisma
git commit -m "feat(relay): Share store — per-machine role grants, upsert semantics"
```

---

## Task 3: Relay REST — shares endpoints + keys widening

**Files:**
- Modify: `packages/relay/src/app.ts`, `packages/relay/src/app.test.ts`

- [ ] **Step 1: Write failing tests**

Append inside the `describe("relay app", ...)` block in `packages/relay/src/app.test.ts`. The harness already has `app`, `store`, `authenticate`, `adminKp`, `b64`. Add `import { EventEmitter } from "node:events";` at the top, declare `let shareEvents: EventEmitter;` beside the other `let`s, set `shareEvents = new EventEmitter();` in `beforeEach` before `buildApp`, and pass `shareEvents,` into the `buildApp({...})` deps:

```typescript
  it("creates and lists machine shares (owner-only create)", async () => {
    const adminToken = await authenticate(app, adminKp);
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const machine = await store.createMachine("pk-m", "box", admin.id);
    const sharee = await store.createUser("pk-sharee", "Bob");

    const pushed: unknown[] = [];
    shareEvents.on("share", (share) => pushed.push(share));

    const created = await app.inject({
      method: "POST", url: `/machines/${machine.id}/shares`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { userId: sharee.id, role: "observer" },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toEqual({ machineId: machine.id, userId: sharee.id, role: "observer" });
    expect(pushed).toEqual([
      { machineId: machine.id, userId: sharee.id, role: "observer", publicKey: "pk-sharee", displayName: "Bob" },
    ]);

    const listed = await app.inject({
      method: "GET", url: `/machines/${machine.id}/shares`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(listed.json()).toEqual([
      { machineId: machine.id, userId: sharee.id, role: "observer", publicKey: "pk-sharee", displayName: "Bob" },
    ]);
  });

  it("rejects share creation by non-owners and for unknown users", async () => {
    const adminToken = await authenticate(app, adminKp);
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const machine = await store.createMachine("pk-m2", "box2", "someone-else");
    expect((await app.inject({
      method: "POST", url: `/machines/${machine.id}/shares`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { userId: admin.id, role: "collaborator" },
    })).statusCode).toBe(401); // uniform deny: not the owner

    const owned = await store.createMachine("pk-m3", "box3", admin.id);
    expect((await app.inject({
      method: "POST", url: `/machines/${owned.id}/shares`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { userId: "no-such-user", role: "collaborator" },
    })).statusCode).toBe(400); // sharee must exist
  });

  it("serves key grants to sharees", async () => {
    const adminToken = await authenticate(app, adminKp);
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const machine = await store.createMachine("pk-m4", "box4", "other-owner");
    await store.upsertShare(machine.id, admin.id, "collaborator");
    await store.upsertKeyGrant({
      scope: "machine", machineId: machine.id, granteeUserId: admin.id,
      boxedKey: "bk", nonce: "n", senderPublicKey: "spk",
    });
    const res = await app.inject({
      method: "GET", url: `/machines/${machine.id}/keys`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveLength(1);
  });
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter cadre-relay test`
Expected: FAIL (404s / missing deps field).

- [ ] **Step 3: Implement in `app.ts`**

Imports: add `ShareCreateRequest` to the `@cadre/protocol` import; add `import type { EventEmitter } from "node:events";`.

Extend `AppDeps`:

```typescript
  /** 3R: app emits "share" (MachineShareInfo) here; the live layer forwards to the machine uplink. */
  shareEvents?: EventEmitter;
```

Widen `GET /machines/:id/keys` — replace its ownership check:

```typescript
    // uniform 401 — no machine/ownership enumeration
    if (!machine || machine.ownerUserId !== principal.id) return sendUnauthorized(reply);
```

with:

```typescript
    // uniform 401 — no machine/ownership enumeration (3R: sharees may fetch their grants)
    const allowed = machine !== null &&
      (machine.ownerUserId === principal.id || (await deps.store.findShare(machine.id, principal.id)) !== null);
    if (!machine || !allowed) return sendUnauthorized(reply);
```

Add the shares routes (after `/machines/:id/owner`, before `return app;`):

```typescript
  app.post("/machines/:id/shares", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    if (!principal || principal.kind !== "user") return sendUnauthorized(reply);
    const { id } = request.params as { id: string };
    const machine = await deps.store.findMachine(id);
    if (!machine || machine.ownerUserId !== principal.id) return sendUnauthorized(reply); // uniform deny
    const parsed = ShareCreateRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(BAD_REQUEST);
    const sharee = await deps.store.findUserById(parsed.data.userId);
    if (!sharee) return reply.code(400).send(BAD_REQUEST);
    const share = await deps.store.upsertShare(machine.id, sharee.id, parsed.data.role);
    deps.shareEvents?.emit("share", {
      machineId: share.machineId, userId: share.userId, role: share.role,
      publicKey: sharee.publicKey, displayName: sharee.displayName,
    });
    return { machineId: share.machineId, userId: share.userId, role: share.role };
  });

  app.get("/machines/:id/shares", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    const { id } = request.params as { id: string };
    const machine = await deps.store.findMachine(id);
    const allowed = machine !== null && principal !== null &&
      ((principal.kind === "machine" && principal.id === id) ||
        (principal.kind === "user" && principal.id === machine.ownerUserId));
    if (!machine || !allowed) return sendUnauthorized(reply);
    const shares = await deps.store.listShares(id);
    const out = [];
    for (const share of shares) {
      const user = await deps.store.findUserById(share.userId);
      if (!user) continue;
      out.push({ machineId: share.machineId, userId: share.userId, role: share.role, publicKey: user.publicKey, displayName: user.displayName });
    }
    return out;
  });
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter cadre-relay test && pnpm --filter cadre-relay typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/relay/src
git commit -m "feat(relay): machine share REST — owner-only create, sharee key access"
```

---

## Task 4: Relay live — stamp, route, authorize, push

**Files:**
- Modify: `packages/relay/src/live.ts`, `packages/relay/src/server.ts`
- Create: `packages/relay/src/sharing.test.ts`

Behavior pinned:
- `LiveDeps` gains `shareEvents?: EventEmitter`. `attachLive` subscribes once: a `"share"` emission forwards the payload to `uplink:<machineId>` as a `"share"` socket event.
- **Room auth widening (user branch `room` handler):** session/machine joins succeed when the principal is the owner **or** has a share row. Same uniform deny otherwise.
- **User-branch `frame` handler:** stamp `senderUserId: principal.id` on every forwarded frame (spread-overwrite — clients can never spoof).
- **Machine-branch `frame` handler:** frames with `targetUserId` emit to `user:<targetUserId>` only; others broadcast to the scope room as today.

- [ ] **Step 1: Write failing tests**

Create `packages/relay/src/sharing.test.ts` (same in-process harness as `presence-integration.test.ts`):

```typescript
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { Server } from "socket.io";
import { io as ioc, type Socket } from "socket.io-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RelayAuth } from "./auth.js";
import { attachLive } from "./live.js";
import { InMemoryPresenceTracker } from "./presence.js";
import { InMemoryRelayStore } from "./store.js";

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");

describe("relay sharing (3R)", () => {
  let httpServer: ReturnType<typeof createServer>;
  let io: Server;
  let store: InMemoryRelayStore;
  let auth: RelayAuth;
  let shareEvents: EventEmitter;
  let port: number;
  let machineId: string;
  let ownerId: string;
  let shareeId: string;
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
    shareEvents = new EventEmitter();
    const admin = await store.bootstrapAdmin("pk-admin", "Admin");
    ownerId = admin!.id;
    shareeId = (await store.createUser("pk-sharee", "Bob")).id;
    machineId = (await store.createMachine("pk-m", "dev-box", ownerId)).id;
    await store.upsertSession({
      sessionId: "s-1", machineId, class: "app-managed", status: "running",
      encryptedMeta: "blob", updatedAt: new Date().toISOString(),
    });
    httpServer = createServer();
    io = new Server(httpServer);
    attachLive(io, { store, auth, online: new Set(), presence: new InMemoryPresenceTracker(), shareEvents });
    await new Promise<void>((resolve) => httpServer.listen(0, resolve));
    port = (httpServer.address() as { port: number }).port;
  });

  afterEach(async () => {
    for (const sock of sockets) sock.disconnect();
    sockets.length = 0;
    io.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("lets sharees join rooms; strangers stay denied", async () => {
    const sharee = connect(await auth.issueToken({ kind: "user", id: shareeId }));
    await once(sharee, "connect");
    expect((await joinRoom(sharee, { type: "session.join", sessionId: "s-1" })).ok).toBe(false); // not shared yet

    await store.upsertShare(machineId, shareeId, "collaborator");
    expect((await joinRoom(sharee, { type: "session.join", sessionId: "s-1" })).ok).toBe(true);
    expect((await joinRoom(sharee, { type: "machine.join", machineId })).ok).toBe(true);

    const stranger = connect(await auth.issueToken({ kind: "user", id: (await store.createUser("pk-x", "Eve")).id }));
    await once(stranger, "connect");
    expect((await joinRoom(stranger, { type: "session.join", sessionId: "s-1" })).ok).toBe(false);
  });

  it("stamps senderUserId on client frames, overwriting spoofed values", async () => {
    await store.upsertShare(machineId, shareeId, "collaborator");
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const received: { senderUserId?: string }[] = [];
    machine.on("frame", (frame: { senderUserId?: string }) => received.push(frame));

    const sharee = connect(await auth.issueToken({ kind: "user", id: shareeId }));
    await once(sharee, "connect");
    await joinRoom(sharee, { type: "session.join", sessionId: "s-1" });
    sharee.emit("frame", {
      type: "relay.frame", scope: "session", machineId, sessionId: "s-1",
      nonce: "n", ciphertext: "c", senderUserId: "spoofed-owner",
    });
    await settle();
    expect(received).toHaveLength(1);
    expect(received[0]!.senderUserId).toBe(shareeId); // relay-verified, not the spoof
  });

  it("routes targetUserId frames to that user only", async () => {
    await store.upsertShare(machineId, shareeId, "collaborator");
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");

    const owner = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(owner, "connect");
    await joinRoom(owner, { type: "session.join", sessionId: "s-1" });
    const sharee = connect(await auth.issueToken({ kind: "user", id: shareeId }));
    await once(sharee, "connect");
    await joinRoom(sharee, { type: "session.join", sessionId: "s-1" });

    const ownerFrames: unknown[] = [];
    const shareeFrames: unknown[] = [];
    owner.on("frame", (frame) => ownerFrames.push(frame));
    sharee.on("frame", (frame) => shareeFrames.push(frame));

    machine.emit("frame", {
      type: "relay.frame", scope: "session", machineId, sessionId: "s-1",
      nonce: "n", ciphertext: "reply", targetUserId: shareeId,
    });
    machine.emit("frame", {
      type: "relay.frame", scope: "session", machineId, sessionId: "s-1",
      nonce: "n2", ciphertext: "broadcast",
    });
    await settle();
    expect(shareeFrames).toHaveLength(2); // targeted + broadcast
    expect(ownerFrames).toHaveLength(1); // broadcast only
  });

  it("pushes share events to the machine uplink", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const seen = once<{ userId: string; role: string }>(machine, "share");
    shareEvents.emit("share", {
      machineId, userId: shareeId, role: "observer", publicKey: "pk-sharee", displayName: "Bob",
    });
    expect(await seen).toMatchObject({ userId: shareeId, role: "observer" });
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter cadre-relay test`
Expected: FAIL.

- [ ] **Step 3: Implement in `live.ts`**

Imports: `import type { EventEmitter } from "node:events";`. `LiveDeps` gains:

```typescript
  /** 3R: REST share creations arrive here; forwarded to the owning machine's uplink room. */
  shareEvents?: EventEmitter;
```

Inside `attachLive`, after the `emitPresence` helper, subscribe once:

```typescript
  deps.shareEvents?.on("share", (share: { machineId: string }) => {
    io.to(`uplink:${share.machineId}`).emit("share", share);
  });
```

In the **user branch** `room` handler, replace the owner check:

```typescript
          const machine = machineId ? await deps.store.findMachine(machineId) : null;
          if (!machine || machine.ownerUserId !== principal.id) return ack?.({ ok: false }); // uniform deny
```

with:

```typescript
          const machine = machineId ? await deps.store.findMachine(machineId) : null;
          const allowed = machine !== null &&
            (machine.ownerUserId === principal.id ||
              (await deps.store.findShare(machine.id, principal.id)) !== null);
          if (!machine || !allowed) return ack?.({ ok: false }); // uniform deny
```

In the **user branch** `frame` handler, stamp the sender (replace the emit line):

```typescript
        io.to(`uplink:${frame.machineId}`).emit("frame", { ...frame, senderUserId: principal.id });
```

In the **machine branch** `frame` handler, add targeted routing (replace the room emit):

```typescript
      if (frame.targetUserId) {
        io.to(`user:${frame.targetUserId}`).emit("frame", frame);
        return;
      }
      const room = frame.scope === "machine" ? `machine:${machineId}` : `session:${frame.sessionId}`;
      io.to(room).emit("frame", frame);
```

In `server.ts`: `import { EventEmitter } from "node:events";`, declare `const shareEvents = new EventEmitter();` beside `presence`, pass `shareEvents,` into both `buildApp({...})` and `attachLive(io, {...})`.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter cadre-relay test && pnpm --filter cadre-relay typecheck`
Expected: PASS — sharing + all 0a/0b/0c suites.

- [ ] **Step 5: Commit**

```bash
git add packages/relay/src
git commit -m "feat(relay): sender stamping, targeted replies, sharee room auth, share push"
```

---

## Task 5: Daemon — default roles, multi-grantee grants, per-user demux

**Files:**
- Modify: `packages/daemon/src/manager.ts`, `packages/daemon/src/manager.roles.test.ts`
- Modify: `packages/daemon/src/forwarder.ts`, `packages/daemon/src/forwarder.test.ts`
- Modify: `packages/cli/src/daemon.ts`

- [ ] **Step 1: Manager — failing test, then implement**

Append a new `it` inside the `describe("SessionManager roles — enforcement", ...)` block in `packages/daemon/src/manager.roles.test.ts`. The file's helpers are `ownedSession()` (Alice `u-a`/`c-a` spawns `s-1` and is owner) and `ctxWith(connectionId, identity, sink?)`; error replies land on the ctx **sink**, not the broadcast stream:

```typescript
  it("applies machine-level default roles beneath per-session grants (3R)", async () => {
    const { mgr } = await ownedSession();
    mgr.setDefaultRole("u-obs", "observer");
    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "u-obs", text: "nope", clientMsgId: "m-1" },
      ctxWith("c-obs", { userId: "u-obs", name: "Obs" }, replies),
    );
    await flush();
    expect(replies.some((e) => e.type === "session.event" && e.event.kind === "error")).toBe(true);

    // a per-session grant overrides the machine-level default
    mgr.handle({ type: "role.grant", sessionId: "s-1", userId: "u-obs", role: "collaborator" }, ctxWith("c-a", { userId: "u-a", name: "Alice" }));
    const after: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "u-obs", text: "now ok", clientMsgId: "m-2" },
      ctxWith("c-obs", { userId: "u-obs", name: "Obs" }, after),
    );
    await flush();
    expect(after.some((e) => e.type === "session.event" && e.event.kind === "error")).toBe(false);
  });
```

Implement in `packages/daemon/src/manager.ts` — new field beside `roles`, public setter, and the `effectiveRole` fallback:

```typescript
  // 3R: machine-level default roles (from relay shares). Consulted beneath per-session
  // grants; relay-verified userIds make this enforceable, not advisory. Cleared never —
  // shares are irrevocable this phase.
  private readonly defaultRoles = new Map<string, Role>();
```

```typescript
  /** 3R: set a user's machine-level default role (relay share role). */
  setDefaultRole(userId: string, role: Role): void {
    this.defaultRoles.set(userId, role);
  }
```

```typescript
  private effectiveRole(sessionId: string, userId: string): Role {
    return this.roles.get(sessionId)?.get(userId) ?? this.defaultRoles.get(userId) ?? "collaborator";
  }
```

Run: `pnpm --filter cadred test` → manager tests PASS.

- [ ] **Step 2: Forwarder — failing tests**

Append inside the `describe("RelayForwarder", ...)` block in `packages/daemon/src/forwarder.test.ts`. Extend `makeHarness` first:

1. Add a shares response to the harness `fetchImpl` (a third keypair for the sharee):

```typescript
  const shareeKp = generateSigningKeyPair();
```

and a new fetch branch (beside the `/owner` branch):

```typescript
    if (url.endsWith("/machines/m-relay/shares")) {
      return { ok: true, json: async () => harnessShares };
    }
```

with a mutable list declared above `fetchImpl`:

```typescript
  const harnessShares: { machineId: string; userId: string; role: string; publicKey: string; displayName: string }[] = [];
```

2. Add a `setDefaultRole` recorder to the forwarder options and harness return:

```typescript
  const roleCalls: { userId: string; role: string }[] = [];
```

options addition: `setDefaultRole: (userId, role) => roleCalls.push({ userId, role }),`
return addition: `..., shareeKp, harnessShares, roleCalls };`

Tests:

```typescript
  it("publishes grants to sharees listed at connect and applies their roles", async () => {
    const h = makeHarness();
    h.harnessShares.push({
      machineId: "m-relay", userId: "u-sharee", role: "observer",
      publicKey: h.shareeKp.publicKey, displayName: "Bob",
    });
    await h.forwarder.start();
    const shareeGrants = h.grants().filter((g) => g.granteeUserId === "u-sharee");
    expect(shareeGrants.map((g) => g.scope).sort()).toEqual(["machine", "session"]);
    // boxed to the sharee's key, openable by the sharee
    const opened = boxOpen(
      { ciphertext: shareeGrants[0]!.boxedKey, nonce: shareeGrants[0]!.nonce },
      convertPublicKey(shareeGrants[0]!.senderPublicKey)!, convertSecretKey(h.shareeKp.secretKey),
    );
    expect(opened).not.toBeNull();
    expect(h.roleCalls).toContainEqual({ userId: "u-sharee", role: "observer" });
  });

  it("grants keys to a sharee added live via the share event", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    expect(h.grants().some((g) => g.granteeUserId === "u-late")).toBe(false);
    h.socket.emit("share", {
      machineId: "m-relay", userId: "u-late", role: "collaborator",
      publicKey: h.shareeKp.publicKey, displayName: "Late",
    });
    await new Promise((r) => setTimeout(r, 10));
    const lateGrants = h.grants().filter((g) => g.granteeUserId === "u-late");
    expect(lateGrants.map((g) => g.scope).sort()).toEqual(["machine", "session"]);
    expect(h.roleCalls).toContainEqual({ userId: "u-late", role: "collaborator" });
    // wrong-machine share events are dropped
    h.socket.emit("share", {
      machineId: "other", userId: "u-evil", role: "collaborator",
      publicKey: h.shareeKp.publicKey, displayName: "Evil",
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(h.grants().some((g) => g.granteeUserId === "u-evil")).toBe(false);
  });

  it("demuxes senders by relay-stamped id; identities do not clobber (3R)", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    const machineKey = h.openGrant(h.grants().find((g) => g.scope === "machine")!)!;
    const helloA = secretboxSeal(JSON.stringify({ type: "client.hello", userId: "u-a", name: "Alice" }), machineKey);
    h.socket.emit("frame", { type: "relay.frame", scope: "machine", machineId: "m-relay", senderUserId: "u-a", ...helloA });
    const helloB = secretboxSeal(JSON.stringify({ type: "client.hello", userId: "ignored", name: "Bob" }), machineKey);
    h.socket.emit("frame", { type: "relay.frame", scope: "machine", machineId: "m-relay", senderUserId: "u-b", ...helloB });

    const listA = secretboxSeal(JSON.stringify({ type: "session.list" }), machineKey);
    h.socket.emit("frame", { type: "relay.frame", scope: "machine", machineId: "m-relay", senderUserId: "u-a", ...listA });
    const listB = secretboxSeal(JSON.stringify({ type: "session.list" }), machineKey);
    h.socket.emit("frame", { type: "relay.frame", scope: "machine", machineId: "m-relay", senderUserId: "u-b", ...listB });

    expect(h.handled).toHaveLength(2);
    expect(h.handled[0]!.ctx.connectionId).toBe("relay:m-relay:u-a");
    expect(h.handled[0]!.ctx.identity).toEqual({ userId: "u-a", name: "Alice" });
    expect(h.handled[1]!.ctx.connectionId).toBe("relay:m-relay:u-b");
    expect(h.handled[1]!.ctx.identity).toEqual({ userId: "u-b", name: "Bob" }); // verified id wins over hello's userId
  });

  it("addresses replies to the requesting user (targetUserId)", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    const machineKey = h.openGrant(h.grants().find((g) => g.scope === "machine")!)!;
    const list = secretboxSeal(JSON.stringify({ type: "session.list" }), machineKey);
    h.socket.emit("frame", { type: "relay.frame", scope: "machine", machineId: "m-relay", senderUserId: "u-a", ...list });
    const framesBefore = h.frames().length;
    h.handled.at(-1)!.ctx.reply({ type: "session.list.result", sessions: [] });
    const reply = h.frames()[framesBefore]!;
    expect((reply as { targetUserId?: string }).targetUserId).toBe("u-a");
  });
```

Run: `pnpm --filter cadred test` → new tests FAIL.

- [ ] **Step 3: Forwarder — implement**

In `packages/daemon/src/forwarder.ts`:

1. Imports: add `MachineShareInfo` to the `@cadre/protocol` value import (beside `RelayFrame, Presence`) and `type ShareRole` to the type import group. Add `type Role` if `ShareRole` does not satisfy the `setDefaultRole` signature (`Role` includes `owner`; `ShareRole` is a subset and assigns fine — use `ShareRole`).

2. Options addition (after `emitExternalPresence`):

```typescript
  /** 3R: machine-level default role for shared users (manager.setDefaultRole). */
  setDefaultRole?: (userId: string, role: ShareRole) => void;
```

3. State (beside `owner`):

```typescript
  /** 3R: key grantees — owner + sharees. Map userId -> ed25519 publicKey (b64). */
  private readonly grantees = new Map<string, string>();
  /** 3R: per-sender identities, keyed by relay-stamped senderUserId. */
  private readonly identities = new Map<string, CallerIdentity>();
```

4. In `start()`, after the owner fetch succeeds, seed the grantee map and sync shares:

```typescript
    this.grantees.set(this.owner.userId, this.owner.publicKey);
    await this.syncShares();
```

New private method (place near `publishGrant`):

```typescript
  /** 3R: fetch the share list and admit any new grantees (idempotent; spec §5). */
  private async syncShares(): Promise<void> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const res = await fetchImpl(`${this.options.relayUrl}/machines/${this.options.machineId}/shares`, {
      headers: { authorization: `Bearer ${this.restToken}` },
    });
    if (!res.ok) return; // older relay: sharing simply stays off
    for (const raw of (await res.json()) as unknown[]) {
      const parsed = MachineShareInfo.safeParse(raw);
      if (!parsed.success || parsed.data.machineId !== this.options.machineId) continue;
      this.admitSharee(parsed.data);
    }
  }

  /** Register a sharee, push their role to the manager, and publish all current keys to them. */
  private admitSharee(share: MachineShareInfo): void {
    this.options.setDefaultRole?.(share.userId, share.role);
    if (this.grantees.get(share.userId) === share.publicKey) return; // already granted
    this.grantees.set(share.userId, share.publicKey);
    this.publishGrantTo(share.userId, share.publicKey, "machine", undefined, this.machineKey);
    for (const [sessionId, key] of this.sessionKeys) {
      this.publishGrantTo(share.userId, share.publicKey, "session", sessionId, key);
    }
  }
```

5. Generalize grant publication — replace the body of `publishGrant` so it fans out, and add the per-grantee primitive:

```typescript
  private publishGrant(scope: "machine" | "session", sessionId: string | undefined, key: string): void {
    for (const [userId, publicKey] of this.grantees) {
      this.publishGrantTo(userId, publicKey, scope, sessionId, key);
    }
  }

  private publishGrantTo(
    granteeUserId: string, granteePublicKey: string,
    scope: "machine" | "session", sessionId: string | undefined, key: string,
  ): void {
    const granteeCurve = convertPublicKey(granteePublicKey);
    if (!granteeCurve) return;
    const sealed = boxSeal(key, granteeCurve, convertSecretKey(this.options.secretKey));
    const grant: KeyGrant = {
      scope, machineId: this.options.machineId, sessionId,
      granteeUserId,
      boxedKey: sealed.ciphertext, nonce: sealed.nonce,
      senderPublicKey: this.options.publicKey,
    };
    this.socket?.emit("uplink", { type: "uplink.key.grant", grant });
  }
```

(The old `publishGrant` body used `this.owner` directly — the owner is now just the first grantee, seeded in `start()`. The `if (!this.owner) return;` guard moves to being implicit: an empty grantee map publishes nothing.)

6. New socket listener in `start()` (beside the `presence` listener) + a connect-time re-sync (in the existing `connect` handler, after the hello emit):

```typescript
    socket.on("share", (raw: unknown) => {
      const parsed = MachineShareInfo.safeParse(raw);
      if (!parsed.success || parsed.data.machineId !== this.options.machineId) return;
      this.admitSharee(parsed.data);
    });
```

```typescript
      void this.syncShares().catch(() => undefined); // catch shares created while disconnected
```

7. Demux in `onFrame` — replace the identity/handle tail (from `if (command.type === "client.hello")` to the end of the method):

```typescript
    const sender = frame.senderUserId;
    if (command.type === "client.hello") {
      if (sender) this.identities.set(sender, { userId: sender, name: command.name }); // verified id wins
      else this.identity = { userId: command.userId, name: command.name }; // legacy relay: single slot
      return;
    }
    if (sender) {
      this.options.handle(command, {
        connectionId: `relay:${this.options.machineId}:${sender}`,
        identity: this.identities.get(sender) ?? { userId: sender, name: sender },
        reply: (event) => this.sendEvent(event, sender),
      });
      return;
    }
    this.options.handle(command, {
      connectionId: `relay:${this.options.machineId}`,
      identity: this.identity,
      reply: (event) => this.sendEvent(event),
    });
```

8. `sendEvent` gains the target parameter — change the signature to `private sendEvent(event: DaemonEventMsg, targetUserId?: string): void` and add `...(targetUserId ? { targetUserId } : {})` into **both** frame emits (machine-scope and session-scope).

- [ ] **Step 4: Wire the CLI daemon**

In `packages/cli/src/daemon.ts`, add to the `new RelayForwarder({...})` options:

```typescript
      setDefaultRole: (userId, role) => relayManager.setDefaultRole(userId, role),
```

- [ ] **Step 5: Run to verify pass**

Run: `pnpm --filter cadred test && pnpm --filter cadred typecheck && pnpm --filter cadre typecheck`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/daemon packages/cli/src/daemon.ts
git commit -m "feat(cadred): multi-grantee key grants, per-user demux, share roles"
```

---

## Task 6: CLI — `cadre users` + `cadre share`

**Files:**
- Modify: `packages/cli/src/cli.ts`, `packages/cli/src/cli.test.ts`

- [ ] **Step 1: Write failing parse tests**

Append inside the existing parse describe in `packages/cli/src/cli.test.ts` (match its existing `parseCliArgs` test style):

```typescript
  it("parses users", () => {
    expect(parseCliArgs(["users"])).toEqual({ cmd: "users" });
  });

  it("parses share with default and explicit role", () => {
    expect(parseCliArgs(["share", "m-1", "u-2"])).toEqual({ cmd: "share", machineId: "m-1", userId: "u-2", role: "collaborator" });
    expect(parseCliArgs(["share", "m-1", "u-2", "--role", "observer"])).toEqual({ cmd: "share", machineId: "m-1", userId: "u-2", role: "observer" });
    expect(parseCliArgs(["share", "m-1"])).toMatchObject({ cmd: "error" });
    expect(parseCliArgs(["share", "m-1", "u-2", "--role", "owner"])).toMatchObject({ cmd: "error" });
  });
```

Run: `pnpm --filter cadre test` → FAIL.

- [ ] **Step 2: Implement**

In `packages/cli/src/cli.ts`:

1. Extend `ParsedCommand`:

```typescript
  | { cmd: "users" }
  | { cmd: "share"; machineId: string; userId: string; role: "collaborator" | "observer" }
```

2. Add to `USAGE`:

```typescript
  "  cadre users",
  "  cadre share <machineId> <userId> [--role collaborator|observer]",
```

3. Add to `parseCliArgs` (before the unknown-command fallthrough):

```typescript
    if (sub === "users") {
      parseArgs({ args: rest, options: {}, allowPositionals: false });
      return { cmd: "users" };
    }
    if (sub === "share") {
      const { values, positionals } = parseArgs({
        args: rest, allowPositionals: true,
        options: { role: { type: "string" } },
      });
      const [machineId, userId] = positionals;
      if (!machineId || !userId) return { cmd: "error", message: "usage: cadre share <machineId> <userId> [--role collaborator|observer]" };
      const role = values.role ?? "collaborator";
      if (role !== "collaborator" && role !== "observer") {
        return { cmd: "error", message: "--role must be collaborator or observer" };
      }
      return { cmd: "share", machineId, userId, role };
    }
```

4. Add to `main` (after the `login` block, before the spawn/transport tail). Both commands authenticate with the stored user config (import `relayAuthenticate` from `@cadre/transport` — extend the existing import line):

```typescript
  if (parsed.cmd === "users" || parsed.cmd === "share") {
    const user = readUserConfig(defaultConfigDir());
    if (!user) {
      io.stderr("error: not logged in — run `cadre login <relay-url> <code>` first");
      return 1;
    }
    try {
      const token = await relayAuthenticate(user.relayUrl, user.publicKey, user.secretKey);
      if (parsed.cmd === "users") {
        const res = await fetch(`${user.relayUrl}/users`, { headers: { authorization: `Bearer ${token}` } });
        if (!res.ok) throw new Error(`relay users failed: ${res.status}`);
        const users = (await res.json()) as { userId: string; displayName: string; online: boolean }[];
        for (const u of users) io.stdout(`${u.userId}  ${u.displayName}${u.online ? "  (online)" : ""}`);
        return 0;
      }
      const res = await fetch(`${user.relayUrl}/machines/${parsed.machineId}/shares`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ userId: parsed.userId, role: parsed.role }),
      });
      if (!res.ok) throw new Error(`relay share failed: ${res.status}`);
      io.stdout(`shared ${parsed.machineId} with ${parsed.userId} as ${parsed.role}`);
      return 0;
    } catch (err) {
      io.stderr(`error: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm --filter cadre test && pnpm --filter cadre typecheck`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add packages/cli/src
git commit -m "feat(cli): cadre users + cadre share commands"
```

---

## Task 7: Two-user e2e + full regression

**Files:**
- Create: `packages/cli/src/share-e2e.test.ts`

- [ ] **Step 1: Write the e2e**

Create `packages/cli/src/share-e2e.test.ts` — the `relay-e2e.test.ts` harness shape but with a **real `SessionManager` + `FakeAdapter`** (both already CLI dependencies — `e2e.test.ts` wires them the same way), so observer enforcement, verified presence, and attribution are exercised end-to-end, per spec §8. The libraries it imports from (`cadre-relay`, `cadred`, `@cadre/transport`, `@cadre/adapter`) must be **rebuilt before running** (`pnpm -r build`) since the CLI tests consume dists:

```typescript
// Full 3R path, in-process with a REAL SessionManager: the owner shares the machine;
// the sharee decrypts, sends attributed input, gets targeted replies, appears in
// verified presence, and a role downgrade to observer is enforced by the daemon.
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "socket.io";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FakeAdapter } from "@cadre/adapter";
import { generateSigningKeyPair } from "@cadre/crypto";
import type { DaemonEventMsg } from "@cadre/protocol";
import { RelayTransportClient, relayAuthenticate } from "@cadre/transport";
import { AdapterRegistry, RelayForwarder, SessionManager } from "cadred";
import { attachLive, buildApp, InMemoryPresenceTracker, InMemoryRelayStore, RelayAuth } from "cadre-relay";
import { runLogin, runPair } from "./pair.js";

const SECRET = new TextEncoder().encode("e2e-test-secret-32-plus-chars-long!!");

describe("share e2e (3R two users, real manager)", () => {
  const adminKp = generateSigningKeyPair();
  let app: Awaited<ReturnType<typeof buildApp>>;
  let io: Server;
  let relayUrl: string;
  let manager: SessionManager;
  let forwarder: RelayForwarder;
  let ownerClient: RelayTransportClient;
  let shareeClient: RelayTransportClient;
  let machineId: string;
  let adminToken: string;
  let adminUserId: string;
  let shareeUserId: string;
  let sessionId: string;
  const ownerEvents: DaemonEventMsg[] = [];
  const shareeEvents: DaemonEventMsg[] = [];

  const share = (role: "collaborator" | "observer") =>
    fetch(`${relayUrl}/machines/${machineId}/shares`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ userId: shareeUserId, role }),
    });

  beforeAll(async () => {
    const store = new InMemoryRelayStore();
    const auth = new RelayAuth(SECRET);
    const online = new Set<string>();
    const shareEvents = new EventEmitter();
    app = await buildApp({
      store, auth, online, presence: new InMemoryPresenceTracker(), shareEvents,
      bootstrapAdminPublicKey: adminKp.publicKey, inviteTtlMs: 900_000,
    });
    await app.ready();
    io = new Server(app.server);
    attachLive(io, { store, auth, online, presence: new InMemoryPresenceTracker(), shareEvents });
    await app.listen({ host: "127.0.0.1", port: 0 });
    relayUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;

    adminToken = await relayAuthenticate(relayUrl, adminKp.publicKey, adminKp.secretKey);
    adminUserId = (await store.findUserByPublicKey(adminKp.publicKey))!.id;

    const invite = (kind: "user" | "machine") =>
      fetch(`${relayUrl}/invites`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ kind }),
      }).then((res) => res.json() as Promise<{ code: string }>);

    const shareeDir = mkdtempSync(join(tmpdir(), "cadre-3r-u-"));
    const sharee = await runLogin({ relayUrl, code: (await invite("user")).code, displayName: "Bob", configDir: shareeDir });
    shareeUserId = sharee.userId;
    const shareeConfig = JSON.parse(readFileSync(join(shareeDir, "user.json"), "utf8")) as {
      publicKey: string; secretKey: string;
    };

    const machineDir = mkdtempSync(join(tmpdir(), "cadre-3r-m-"));
    const paired = await runPair({ relayUrl, code: (await invite("machine")).code, name: "3r-box", configDir: machineDir });
    machineId = paired.machineId;
    const relayConfig = JSON.parse(readFileSync(join(machineDir, "relay.json"), "utf8")) as {
      publicKey: string; secretKey: string;
    };

    const registry = new AdapterRegistry();
    registry.register(new FakeAdapter({ scripted: [] }));
    manager = new SessionManager({ registry });

    forwarder = new RelayForwarder({
      relayUrl, machineId,
      publicKey: relayConfig.publicKey, secretKey: relayConfig.secretKey,
      listSessions: () => manager.listSessionSummaries(),
      onEvent: (cb) => manager.onEvent(cb),
      handle: (command, ctx) => manager.handle(command, ctx),
      setDefaultRole: (userId, role) => manager.setDefaultRole(userId, role),
    });
    await forwarder.start();
    await vi.waitFor(() => expect(online.has(machineId)).toBe(true));

    expect((await share("collaborator")).status).toBe(200);

    ownerClient = new RelayTransportClient({
      relayUrl, machineId,
      identity: { userId: adminUserId, publicKey: adminKp.publicKey, secretKey: adminKp.secretKey },
    });
    await ownerClient.connect();
    ownerClient.onEvent((event) => ownerEvents.push(event));
    shareeClient = new RelayTransportClient({
      relayUrl, machineId,
      identity: { userId: shareeUserId, publicKey: shareeConfig.publicKey, secretKey: shareeConfig.secretKey },
    });
    await shareeClient.connect();
    shareeClient.onEvent((event) => shareeEvents.push(event));
  }, 30_000);

  afterAll(async () => {
    await ownerClient?.close();
    await shareeClient?.close();
    forwarder?.stop();
    io?.close();
    await app?.close();
  });

  it("spawns, attaches both users, and shows both in verified presence", async () => {
    ownerClient.send({ type: "client.hello", userId: adminUserId, name: "Admin" });
    shareeClient.send({ type: "client.hello", userId: shareeUserId, name: "Bob" });
    ownerClient.send({ type: "session.spawn", machineId, vendor: "claude", cwd: "C:/3r", args: { adapterId: "fake" } });
    await vi.waitFor(() => {
      const created = ownerEvents.find((e) => e.type === "session.lifecycle" && e.change === "created");
      expect(created).toBeDefined();
      sessionId = (created as { sessionId: string }).sessionId;
    }, { timeout: 10_000 });

    ownerClient.send({ type: "session.attach", sessionId, fromSeq: 0 });
    const expected = [adminUserId, shareeUserId].sort();
    await vi.waitFor(() => {
      shareeClient.send({ type: "session.attach", sessionId, fromSeq: 0 }); // retried until the key grant lands
      const seen = shareeEvents.some((e) =>
        e.type === "presence" &&
        JSON.stringify(e.viewers.filter((v) => v.verified === true).map((v) => v.userId).sort()) === JSON.stringify(expected),
      );
      expect(seen).toBe(true);
    }, { timeout: 10_000 });
  }, 20_000);

  it("attributes the sharee's input with the relay-verified identity", async () => {
    shareeClient.send({ type: "session.input", sessionId, userId: shareeUserId, text: "hi from bob", clientMsgId: "c-1" });
    await vi.waitFor(() => {
      const um = ownerEvents.find(
        (e) => e.type === "session.event" && e.event.kind === "user_message" &&
          JSON.stringify(e.event.data).includes("hi from bob"),
      );
      expect(um).toBeDefined();
      expect((um as { event: { data: { userId: string; name: string } } }).event.data).toMatchObject({
        userId: shareeUserId, name: "Bob",
      });
    }, { timeout: 10_000 });
  }, 20_000);

  it("targets session.list replies at the requesting user only", async () => {
    const ownerBefore = ownerEvents.filter((e) => e.type === "session.list.result").length;
    shareeClient.send({ type: "session.list" });
    await vi.waitFor(() => expect(shareeEvents.some((e) => e.type === "session.list.result")).toBe(true), { timeout: 5_000 });
    expect(ownerEvents.filter((e) => e.type === "session.list.result")).toHaveLength(ownerBefore); // not broadcast
  });

  it("enforces an observer downgrade via re-share", async () => {
    expect((await share("observer")).status).toBe(200);
    await vi.waitFor(() => {
      shareeClient.send({ type: "session.input", sessionId, userId: shareeUserId, text: "should fail", clientMsgId: "c-2" });
      const err = shareeEvents.find((e) => e.type === "session.event" && e.event.kind === "error");
      expect(err).toBeDefined(); // retried: the share role update propagates async via the share event
    }, { timeout: 10_000 });
    // the rejection is a targeted reply, not a broadcast
    expect(ownerEvents.some((e) => e.type === "session.event" && e.event.kind === "error")).toBe(false);
  }, 20_000);
});
```

(Note the observer test exploits the §4 upsert semantics: re-sharing as `observer` flows relay → `share` uplink event → `admitSharee` → `setDefaultRole` — a live role downgrade, enforcement-only per spec §7.)

**Recorded spec deviation (§8):** the spec's e2e list includes "a permission decided by the sharee broadcasts with the sharee's identity". That is covered compositionally — the Task 5 demux test proves relay frames carry the verified sharee identity into `ReplyContext`, and the existing 3c suites prove `permission.decision` audit uses that identity — rather than in this e2e, because `FakeAdapter` has no mid-session permission scripting. Do not add sleep-driven permission flows here; if a future FakeAdapter gains interactive scripting, extend then.

- [ ] **Step 2: Build, run the e2e, then full regression**

```bash
pnpm -r build
pnpm --filter cadre test
pnpm -r test
```

Expected: all PASS. If the e2e flakes on grant timing, the `vi.waitFor` retry loops above are the intended mechanism — do not add sleeps.

- [ ] **Step 3: Commit**

```bash
git add packages/cli/src/share-e2e.test.ts
git commit -m "test(cli): two-user share e2e — verified attribution + targeted replies"
```

---

## Task 8: Docs + bookkeeping

**Files:**
- Modify: `DESIGN.md` (§11), `README.md`, `CLAUDE.md`, `docs/superpowers/deferred-followups.md`

- [ ] **Step 1: Update docs**

- `DESIGN.md` §11: add a "Phase 3R is done" progress paragraph (machine sharing, relay-stamped identity, multi-grantee grants, targeted replies, role enforcement over relay; trust posture per spec §7). Strike the 0b "relay reply fan-out" deferred item — it is fixed by `targetUserId`.
- `README.md`: status line + `cadre-relay` package row mention sharing; add `cadre users` / `cadre share` to any CLI command list present.
- `CLAUDE.md`: add Phase 3R to the built-and-tested list.
- `docs/superpowers/deferred-followups.md`: mark the 0b "Relay reply fan-out" item fixed (✓ with a note: resolved by 3R `targetUserId`); add a "From Phase 3R" section with: client frame signatures (trust-removal hardening), per-user scope keys + rotation (real revocation), owner-side GUI sharing, registry visibility filtering, per-session shares, and the 0c wart 3R surfaces: repeated `session.join` from one socket inflates the relay viewer count (disconnect decrements once; Redis TTL self-heals, in-memory can ghost).

- [ ] **Step 2: Final regression + commit**

```bash
pnpm -r build && pnpm -r test
git add DESIGN.md README.md CLAUDE.md docs/superpowers/deferred-followups.md
git commit -m "docs: record Phase 3R completion — multi-human over relay"
```

---

## Notes for the implementer

- **Order:** 1 → 2 → 3 → 4 (relay chain), then 5 (daemon), 6 (CLI), 7 (e2e), 8 (docs). Task 5 needs 1; Task 7 needs everything.
- **Verified against code (2026-06-11):** `manager.roles.test.ts` helpers (`ownedSession`/`ctxWith`, error-on-sink) and observer enforcement at `manager.ts` (`session.input`/`permission.decision`/turn paths all check `effectiveRole(...) === "observer"`); CLI has `cadred` + `@cadre/adapter` deps for the real-manager e2e. If reality drifted, adapt minimally and record in commit bodies.
- **The stamp is the security boundary:** the relay must overwrite `senderUserId` on *every* client→machine frame — never trust a client-set value, never forward unstamped. The daemon treats `senderUserId` as verified; the spoof test (Task 4) and demux test (Task 5) both protect this. Don't weaken either.
- **Replies vs broadcasts:** only `ctx.reply` events carry `targetUserId`. Events from the manager's `onEvent` broadcast stream (lifecycle, session events, presence, turn) must NOT be targeted — they go to the scope room as today.
- **Legacy fallback:** frames without `senderUserId` (older relay) use the 0b single-slot identity path — keep both branches working (the existing 0b forwarder tests assert the legacy path; they must stay green unchanged except where this plan edits them).
- **Update both `buildApp`/`attachLive` call-site families** when deps grow (`shareEvents`) — it is optional, so existing tests keep passing without changes; only the new tests pass it.
