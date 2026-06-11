# Phase 4a — Signaling + TURN provisioning: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans (or
> subagent-driven-development) — implement task-by-task with TDD.
>
> **Repo override (CLAUDE.md):** coding tasks dispatch to Codex via the `codex` MCP server;
> Codex edits files only — the orchestrator runs all tests/builds/commits and the two-stage
> reviews. Commits go to `main`, Conventional Commits, no AI co-author trailers.

**Goal:** Add the relay control surface the WebRTC data path needs — a pair-scoped `signal`
forward and a `GET /ice-servers` endpoint issuing STUN + ephemeral HMAC TURN credentials —
plus the finalized coturn deployment. No `RTCPeerConnection` is created in 4a; nothing
consumes the surface for a real peer until 4b. Spec:
`docs/superpowers/specs/2026-06-12-phase4a-signaling-turn-design.md`.

**Architecture:** Signaling is a routed envelope just like `relay.frame` — the relay stamps
the verified `senderUserId` on client→machine signals and routes daemon→client signals
(carrying `targetUserId`) to `user:<id>`. TURN credentials are coturn `use-auth-secret`
time-limited creds (`username=<expiry>:<principalId>`, `credential=base64(HMAC-SHA1(secret,
username))`).

**Tech Stack:** Node 22, TypeScript, zod, socket.io, Fastify, `node:crypto` (HMAC), vitest.

---

## File structure

| File | Action | Responsibility |
| --- | --- | --- |
| `packages/protocol/src/signaling.ts` | Create | `SignalOffer/Answer/Ice`, `SignalBody`, `SignalMessage`, `IceServer`, `IceServersResponse`. |
| `packages/protocol/src/signaling.test.ts` | Create | Schema round-trips + rejections. |
| `packages/protocol/src/index.ts` | Modify | `export * from "./signaling.js"`. |
| `packages/relay/src/turn.ts` | Create | Pure `turnCredential(secret, principalId, ttlSeconds, nowMs)`. |
| `packages/relay/src/turn.test.ts` | Create | Username shape + HMAC + expiry. |
| `packages/relay/src/app.ts` (+ `app.test.ts`) | Modify | `IceConfig` on `AppDeps`; `GET /ice-servers`. |
| `packages/relay/src/live.ts` | Modify | `signal` forward in both principal branches. |
| `packages/relay/src/signaling.test.ts` | Create | In-process socket.io stamp/route/auth tests. |
| `packages/relay/src/server.ts` | Modify | Read ICE env → `iceConfig` into `buildApp`. |
| `packages/relay/src/index.ts` | Modify | Export `turnCredential` (for reuse/tests). |
| `deploy/coturn/turnserver.conf`, `docker-compose.yml`, `.env.example`, `README.md` | Modify | Finalize coturn (use-auth-secret, TLS stanza, env), un-idle. |

---

## Task 1: Protocol — signaling + ICE schemas

**Files:** Create `packages/protocol/src/signaling.ts`, `packages/protocol/src/signaling.test.ts`; modify `packages/protocol/src/index.ts`.

- [ ] **Step 1: Write failing tests** — `packages/protocol/src/signaling.test.ts`:

```typescript
import { describe, expect, it } from "vitest";
import { SignalMessage, SignalBody, IceServer, IceServersResponse } from "./signaling.js";

describe("signaling schemas (4a)", () => {
  it("round-trips offer/answer/ice bodies", () => {
    expect(SignalBody.parse({ kind: "offer", sdp: "v=0" })).toEqual({ kind: "offer", sdp: "v=0" });
    expect(SignalBody.parse({ kind: "answer", sdp: "v=0" })).toEqual({ kind: "answer", sdp: "v=0" });
    const ice = { kind: "ice", candidate: "candidate:1 1 UDP ...", sdpMid: "0", sdpMLineIndex: 0 };
    expect(SignalBody.parse(ice)).toEqual(ice);
    expect(SignalBody.parse({ kind: "ice", candidate: "" })).toEqual({ kind: "ice", candidate: "" }); // end-of-candidates
    expect(SignalBody.safeParse({ kind: "offer", sdp: "" }).success).toBe(false);
    expect(SignalBody.safeParse({ kind: "bogus" }).success).toBe(false);
  });

  it("round-trips a routed SignalMessage with stamped/target ids", () => {
    const base = { type: "relay.signal", machineId: "m-1", peerId: "p-1", body: { kind: "offer", sdp: "v=0" } };
    expect(SignalMessage.parse(base)).toEqual(base);
    const stamped = { ...base, senderUserId: "u-1", relayOnly: true };
    expect(SignalMessage.parse(stamped)).toEqual(stamped);
    const targeted = { ...base, body: { kind: "answer", sdp: "v=0" }, targetUserId: "u-2" };
    expect(SignalMessage.parse(targeted)).toEqual(targeted);
    expect(SignalMessage.safeParse({ ...base, peerId: "" }).success).toBe(false);
  });

  it("round-trips ICE server config", () => {
    expect(IceServer.parse({ urls: ["stun:h:3478"] })).toEqual({ urls: ["stun:h:3478"] });
    const turn = { urls: ["turn:h:3478", "turns:h:5349"], username: "123:u-1", credential: "abc" };
    expect(IceServer.parse(turn)).toEqual(turn);
    const resp = { iceServers: [turn], ttlSeconds: 3600 };
    expect(IceServersResponse.parse(resp)).toEqual(resp);
    expect(IceServersResponse.safeParse({ iceServers: [], ttlSeconds: 0 }).success).toBe(false);
  });
});
```

- [ ] **Step 2: Run to verify failure** — `pnpm --filter @cadre/protocol test` → FAIL (module missing).

- [ ] **Step 3: Implement** — create `packages/protocol/src/signaling.ts`:

```typescript
import { z } from "zod";
import { MachineId, UserId } from "./primitives.js";

// ---- SDP/ICE bodies ----
export const SignalOffer = z.object({ kind: z.literal("offer"), sdp: z.string().min(1) });
export const SignalAnswer = z.object({ kind: z.literal("answer"), sdp: z.string().min(1) });
export const SignalIce = z.object({
  kind: z.literal("ice"),
  candidate: z.string(), // "" allowed = end-of-candidates
  sdpMid: z.string().optional(),
  sdpMLineIndex: z.number().int().nonnegative().optional(),
});
export const SignalBody = z.discriminatedUnion("kind", [SignalOffer, SignalAnswer, SignalIce]);
export type SignalBody = z.infer<typeof SignalBody>;

/** Routed like RelayFrame: pair-scoped, relay-stamped sender, daemon-targeted reply. */
export const SignalMessage = z.object({
  type: z.literal("relay.signal"),
  machineId: MachineId,
  peerId: z.string().min(1), // per-connection id chosen by the offering client
  senderUserId: UserId.optional(), // relay-stamped on client->machine (always overwritten)
  targetUserId: UserId.optional(), // daemon-set on machine->client; relay routes to user:<id>
  relayOnly: z.boolean().optional(), // 4c privacy mode hint; honored in 4c
  body: SignalBody,
});
export type SignalMessage = z.infer<typeof SignalMessage>;

// ---- ICE servers (GET /ice-servers) ----
export const IceServer = z.object({
  urls: z.array(z.string().min(1)).min(1),
  username: z.string().optional(),
  credential: z.string().optional(),
});
export type IceServer = z.infer<typeof IceServer>;

export const IceServersResponse = z.object({
  iceServers: z.array(IceServer),
  ttlSeconds: z.number().int().positive(),
});
export type IceServersResponse = z.infer<typeof IceServersResponse>;
```

Add to `packages/protocol/src/index.ts` after the `relay.js` line: `export * from "./signaling.js";`

- [ ] **Step 4: Verify pass** — `pnpm --filter @cadre/protocol test && pnpm --filter @cadre/protocol build` → PASS.

- [ ] **Step 5: Commit** — `feat(protocol): WebRTC signaling + ICE-server schemas`

---

## Task 2: Relay — ephemeral TURN credential helper

**Files:** Create `packages/relay/src/turn.ts`, `packages/relay/src/turn.test.ts`; modify `packages/relay/src/index.ts`.

- [ ] **Step 1: Write failing tests** — `packages/relay/src/turn.test.ts`:

```typescript
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { turnCredential } from "./turn.js";

describe("turnCredential (4a)", () => {
  it("produces an expiry:id username and matching HMAC-SHA1 credential", () => {
    const now = 1_700_000_000_000; // fixed ms
    const cred = turnCredential("s3cr3t", "u-1", 3600, now);
    expect(cred.expiresAt).toBe(Math.floor(now / 1000) + 3600);
    expect(cred.username).toBe(`${cred.expiresAt}:u-1`);
    const expected = createHmac("sha1", "s3cr3t").update(cred.username).digest("base64");
    expect(cred.credential).toBe(expected);
  });
});
```

- [ ] **Step 2: Verify failure** — `pnpm --filter cadre-relay test` → FAIL.

- [ ] **Step 3: Implement** — `packages/relay/src/turn.ts`:

```typescript
import { createHmac } from "node:crypto";

export interface TurnCredential {
  username: string;
  credential: string;
  expiresAt: number; // unix seconds
}

/** coturn use-auth-secret time-limited credential (REST-API mechanism). */
export function turnCredential(secret: string, principalId: string, ttlSeconds: number, nowMs: number): TurnCredential {
  const expiresAt = Math.floor(nowMs / 1000) + ttlSeconds;
  const username = `${expiresAt}:${principalId}`;
  const credential = createHmac("sha1", secret).update(username).digest("base64");
  return { username, credential, expiresAt };
}
```

Export from `packages/relay/src/index.ts`: `export { turnCredential, type TurnCredential } from "./turn.js";`

- [ ] **Step 4: Verify pass** — `pnpm --filter cadre-relay test` → PASS.

- [ ] **Step 5: Commit** — `feat(relay): ephemeral coturn TURN credential helper`

---

## Task 3: Relay — `GET /ice-servers`

**Files:** Modify `packages/relay/src/app.ts`, `packages/relay/src/app.test.ts`, `packages/relay/src/server.ts`.

- [ ] **Step 1: Write failing tests** — append inside `describe("relay app", …)` in `app.test.ts`. Pass `iceConfig` to a fresh `buildApp` per assertion (the existing `beforeEach` harness builds one `app`; add focused cases that build their own app with `iceConfig`, reusing `store`/`auth`/`online`/`presence`/`shareEvents` from the harness — follow how other tests construct `buildApp`). Imports: add `import { turnCredential } from "./turn.js";`.

```typescript
  it("serves STUN-only ICE servers when TURN is unconfigured", async () => {
    const stunApp = await buildApp({
      store, auth, online, presence, shareEvents, inviteTtlMs: 900_000,
      iceConfig: { stunUrl: "stun:relay:3478" },
    });
    const token = await authenticate(stunApp, adminKp);
    const res = await stunApp.inject({ method: "GET", url: "/ice-servers", headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ iceServers: [{ urls: ["stun:relay:3478"] }], ttlSeconds: 3600 });
  });

  it("issues ephemeral TURN credentials when configured", async () => {
    const turnApp = await buildApp({
      store, auth, online, presence, shareEvents, inviteTtlMs: 900_000,
      iceConfig: { stunUrl: "stun:relay:3478", turnUrl: "turn:relay:3478", turnTlsUrl: "turns:relay:5349", turnSecret: "sek", turnTtlSeconds: 600 },
    });
    const token = await authenticate(turnApp, adminKp);
    const admin = (await store.findUserByPublicKey(b64(adminKp.publicKey)))!;
    const body = (await turnApp.inject({ method: "GET", url: "/ice-servers", headers: { authorization: `Bearer ${token}` } })).json();
    expect(body.ttlSeconds).toBe(600);
    const turn = body.iceServers.find((s: { urls: string[] }) => s.urls[0].startsWith("turn:"));
    expect(turn.urls).toEqual(["turn:relay:3478", "turns:relay:5349"]);
    const [expiry, id] = turn.username.split(":");
    expect(id).toBe(admin.id);
    // credential matches an independent computation for that username
    expect(turn.credential).toBe(turnCredential("sek", admin.id, 600, Number(expiry) * 1000 - 600 * 1000).credential);
  });

  it("rejects /ice-servers without auth", async () => {
    const res = await app.inject({ method: "GET", url: "/ice-servers" });
    expect(res.statusCode).toBe(401);
  });
```

- [ ] **Step 2: Verify failure** — `pnpm --filter cadre-relay test` → FAIL.

- [ ] **Step 3: Implement in `app.ts`:**

Imports: add `IceServersResponse, type IceServer` to the `@cadre/protocol` import (value `IceServersResponse` is unused at runtime — import only the type unless you build the response object through it; simplest: `import type { IceServer, IceServersResponse } from "@cadre/protocol";`). Add `import { turnCredential } from "./turn.js";`.

Extend `AppDeps`:

```typescript
  /** 4a: ICE/TURN config for GET /ice-servers. Absent or partial → STUN-only / empty. */
  iceConfig?: {
    stunUrl?: string;
    turnUrl?: string;
    turnTlsUrl?: string;
    turnSecret?: string;
    turnTtlSeconds?: number;
  };
```

Add the route (after `/users`, before the shares routes):

```typescript
  app.get("/ice-servers", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const cfg = deps.iceConfig ?? {};
    const ttlSeconds = cfg.turnTtlSeconds ?? 3600;
    const iceServers: IceServer[] = [];
    if (cfg.stunUrl) iceServers.push({ urls: [cfg.stunUrl] });
    if (cfg.turnSecret && cfg.turnUrl) {
      const { username, credential } = turnCredential(cfg.turnSecret, principal.id, ttlSeconds, Date.now());
      iceServers.push({ urls: [cfg.turnUrl, ...(cfg.turnTlsUrl ? [cfg.turnTlsUrl] : [])], username, credential });
    }
    return { iceServers, ttlSeconds } satisfies IceServersResponse;
  });
```

- [ ] **Step 4: Wire env in `server.ts`** — add to the `buildApp({…})` deps:

```typescript
  iceConfig: {
    stunUrl: process.env.STUN_URL,
    turnUrl: process.env.TURN_URL,
    turnTlsUrl: process.env.TURN_TLS_URL,
    turnSecret: process.env.TURN_SECRET,
    turnTtlSeconds: process.env.TURN_TTL_SECONDS ? Number(process.env.TURN_TTL_SECONDS) : undefined,
  },
```

- [ ] **Step 5: Verify pass** — `pnpm --filter cadre-relay test && pnpm --filter cadre-relay typecheck` → PASS.

- [ ] **Step 6: Commit** — `feat(relay): GET /ice-servers issues STUN + ephemeral TURN creds`

---

## Task 4: Relay — `signal` socket forward

**Files:** Modify `packages/relay/src/live.ts`; create `packages/relay/src/signaling.test.ts`.

Behavior pinned (mirrors the `frame` handler in both branches):
- **User → machine:** parse `SignalMessage`; require `socket.rooms.has("machine:"+machineId)` (drop otherwise — same auth as a machine-scoped frame); emit to `uplink:<machineId>` with `senderUserId = principal.id` (overwrite) and `targetUserId` stripped.
- **Machine → client:** parse; require `machineId === principal.id` and a present `targetUserId`; emit to `user:<targetUserId>` only.

- [ ] **Step 1: Write failing tests** — `packages/relay/src/signaling.test.ts`, reusing the `sharing.test.ts` harness shape (copy its imports, `connect`/`once`/`joinRoom`/`settle` helpers, and `beforeEach`/`afterEach` — owner `ownerId`, sharee `shareeId`, `machineId`, session `s-1`, plus `attachLive(io, { …, shareEvents })`). Import `SignalMessage` is not needed; emit raw objects.

```typescript
  it("forwards client signals to the machine uplink, stamping senderUserId", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const got: { senderUserId?: string; targetUserId?: string; peerId: string }[] = [];
    machine.on("signal", (s) => got.push(s));

    const owner = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(owner, "connect");
    await joinRoom(owner, { type: "machine.join", machineId });
    owner.emit("signal", {
      type: "relay.signal", machineId, peerId: "p-1",
      senderUserId: "spoofed", targetUserId: "leak",
      body: { kind: "offer", sdp: "v=0" },
    });
    await settle();
    expect(got).toHaveLength(1);
    expect(got[0]!.senderUserId).toBe(ownerId); // relay-verified
    expect(got[0]!.targetUserId).toBeUndefined(); // stripped
    expect(got[0]!.peerId).toBe("p-1");
  });

  it("drops client signals from a sender not in the machine room", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const got: unknown[] = [];
    machine.on("signal", (s) => got.push(s));
    const stranger = connect(await auth.issueToken({ kind: "user", id: (await store.createUser("pk-z", "Z")).id }));
    await once(stranger, "connect");
    stranger.emit("signal", { type: "relay.signal", machineId, peerId: "p-x", body: { kind: "offer", sdp: "v=0" } });
    await settle();
    expect(got).toHaveLength(0);
  });

  it("routes machine answers to the targeted user only", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const owner = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(owner, "connect");
    await joinRoom(owner, { type: "machine.join", machineId });
    await store.upsertShare(machineId, shareeId, "collaborator");
    const sharee = connect(await auth.issueToken({ kind: "user", id: shareeId }));
    await once(sharee, "connect");
    await joinRoom(sharee, { type: "machine.join", machineId });

    const ownerSig: unknown[] = [];
    const shareeSig: unknown[] = [];
    owner.on("signal", (s) => ownerSig.push(s));
    sharee.on("signal", (s) => shareeSig.push(s));
    machine.emit("signal", {
      type: "relay.signal", machineId, peerId: "p-1", targetUserId: shareeId,
      body: { kind: "answer", sdp: "v=0" },
    });
    await settle();
    expect(shareeSig).toHaveLength(1);
    expect(ownerSig).toHaveLength(0);
  });

  it("drops machine signals for another machine id", async () => {
    const machine = connect(await auth.issueToken({ kind: "machine", id: machineId }));
    await once(machine, "connect");
    const owner = connect(await auth.issueToken({ kind: "user", id: ownerId }));
    await once(owner, "connect");
    await joinRoom(owner, { type: "machine.join", machineId });
    const ownerSig: unknown[] = [];
    owner.on("signal", (s) => ownerSig.push(s));
    machine.emit("signal", { type: "relay.signal", machineId: "other", peerId: "p", targetUserId: ownerId, body: { kind: "answer", sdp: "v=0" } });
    await settle();
    expect(ownerSig).toHaveLength(0);
  });
```

- [ ] **Step 2: Verify failure** — `pnpm --filter cadre-relay test` → FAIL.

- [ ] **Step 3: Implement in `live.ts`** — add `SignalMessage` to the `@cadre/protocol` import.

In the **user branch**, after the `socket.on("frame", …)` handler:

```typescript
      socket.on("signal", (raw: unknown) => {
        const parsed = SignalMessage.safeParse(raw);
        if (!parsed.success) return;
        const sig = parsed.data;
        if (!socket.rooms.has(`machine:${sig.machineId}`)) return; // same auth as a machine-scoped frame
        io.to(`uplink:${sig.machineId}`).emit("signal", { ...sig, senderUserId: principal.id, targetUserId: undefined });
      });
```

In the **machine branch**, after its `socket.on("frame", …)` handler:

```typescript
    socket.on("signal", (raw: unknown) => {
      const parsed = SignalMessage.safeParse(raw);
      if (!parsed.success || parsed.data.machineId !== machineId) return;
      const sig = parsed.data;
      if (!sig.targetUserId) return; // machine signaling always replies to a specific offerer
      io.to(`user:${sig.targetUserId}`).emit("signal", sig);
    });
```

- [ ] **Step 4: Verify pass** — `pnpm --filter cadre-relay test && pnpm --filter cadre-relay typecheck` → PASS (signaling + all existing suites).

- [ ] **Step 5: Commit** — `feat(relay): pair-scoped WebRTC signal forward (stamp + targeted route)`

---

## Task 5: Deploy — finalize coturn, un-idle

**Files:** Modify `deploy/coturn/turnserver.conf`, `deploy/docker-compose.yml`, `deploy/.env.example`, `deploy/README.md`.

- [ ] **Step 1: `coturn/turnserver.conf`** — replace contents with:

```
listening-port=3478
fingerprint
use-auth-secret
# static-auth-secret is injected at runtime via docker-compose (--static-auth-secret=$TURN_SECRET);
# never commit the secret. The relay signs the same secret into ephemeral credentials.
realm=cadre
min-port=49160
max-port=49200
no-cli
# On cloud hosts with 1:1 NAT, set: external-ip=<PUBLIC_IP>/<PRIVATE_IP>
# TURN over TLS for UDP-blocked networks (NAT-spike residual item). Provide real certs:
# tls-listening-port=5349
# cert=/etc/coturn/turn.crt
# pkey=/etc/coturn/turn.key
```

- [ ] **Step 2: `docker-compose.yml`** — add ICE env to the `relay` service environment:

```yaml
      STUN_URL: ${STUN_URL}
      TURN_URL: ${TURN_URL}
      TURN_TLS_URL: ${TURN_TLS_URL}
      TURN_SECRET: ${TURN_SECRET}
      TURN_TTL_SECONDS: ${TURN_TTL_SECONDS}
```

Replace the coturn service block (drop the "Idle until Phase 4" comment) so the secret comes from env via a command override:

```yaml
  coturn:
    image: coturn/coturn:4
    network_mode: host  # TURN needs the real interfaces + relay port range
    volumes: ["./coturn/turnserver.conf:/etc/coturn/turnserver.conf:ro"]
    command: ["-c", "/etc/coturn/turnserver.conf", "--static-auth-secret=${TURN_SECRET}"]
    restart: unless-stopped
```

- [ ] **Step 3: `.env.example`** — append (match existing file's style):

```
# WebRTC / TURN (Phase 4). Generate the secret: openssl rand -hex 32
STUN_URL=stun:YOUR_HOST:3478
TURN_URL=turn:YOUR_HOST:3478
# TURN_TLS_URL=turns:YOUR_HOST:5349   # optional, for UDP-blocked networks (needs certs)
TURN_SECRET=CHANGE_ME_openssl_rand_hex_32
TURN_TTL_SECONDS=3600
```

- [ ] **Step 4: `README.md`** — change the four-services line so coturn is no longer "idle until Phase 4" (now: signaling + TURN are active in Phase 4); add a short "TURN/STUN" subsection pointing at the `.env` vars, the `49160–49200` relay range that must be open, and `external-ip` for cloud 1:1 NAT.

- [ ] **Step 5: Commit** — `build(deploy): activate coturn — use-auth-secret + relay ICE env`

(No build/test for deploy-only files; `pnpm -r typecheck` already green from Task 4. A YAML lint is optional — `docker compose config` if Docker is present, else skip and note it.)

---

## Notes for the implementer

- **Order:** 1 → 2 → 3 → 4 → 5. Task 3 needs Task 2; Task 4 needs Task 1.
- **No peer connections in 4a.** This is the surface only. The `relayOnly` field exists on the
  wire but nothing reads it until 4c; `peerId` is opaque routing — the relay never indexes by it.
- **Signaling is plaintext** by design (SDP/ICE are routing metadata, like presence/registry),
  unlike frame ciphertext. Do not encrypt signals.
- **The stamp is the security boundary** (same as 3R frames): the relay overwrites
  `senderUserId` on every client→machine signal and strips client-set `targetUserId`. Don't
  forward an unstamped or client-targeted signal upward.
- **`AppDeps.iceConfig` is optional** — existing `buildApp` call sites stay green without it;
  only `server.ts` and the new tests pass it.
- **Verify against code at implement time:** the `app.test.ts` harness fields (`app`, `store`,
  `auth`, `online`, `presence`, `shareEvents`, `authenticate`, `adminKp`, `b64`) and the
  `sharing.test.ts` helper shapes. If reality drifted, adapt minimally and note it in the
  commit body.
