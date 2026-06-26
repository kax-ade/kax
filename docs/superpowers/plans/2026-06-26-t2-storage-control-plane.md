# T2 — Storage + Relay Control Plane Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stand up the **server-side data plane for archived transcripts** — a MinIO bucket holding `secretbox(K_s)` chunks, a Prisma schema for `SessionArchive` / `ArchiveChunk` / `ArchiveKeyWrap`, a workspace `archiveEnabled` opt-in, REST endpoints to **register an archive, mint short-TTL pre-signed `PUT`/`GET` URLs, confirm/list chunks, post archive key-wraps, and GC unconfirmed chunks**. The relay never sees plaintext, never proxies bytes, and refuses to enable archival until the object store validates at startup.

**Architecture:** Add MinIO to `deploy/docker-compose.yml`. Wire `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` into the relay (only) — daemons/clients never import them; they `fetch()` the pre-signed URLs. The relay is the **control plane** (auth + ACL + manifest); MinIO is the **data plane** (ciphertext only). The chunk manifest is **epoch-ready** from day one (`ArchiveChunk.keyId`, `ArchiveKeyWrap.keyId`) so T7 key-rotation lands without a schema migration.

**Tech Stack:** TypeScript, `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` (relay only), Fastify + zod (REST), Prisma + dual `InMemoryRelayStore`/`PrismaRelayStore` (two-store rule, User System §11.1), MinIO 2025 latest stable (docker image).

**Spec:** `docs/superpowers/specs/2026-06-26-transcript-archival-design.md` §4 (Data model), §5 (Object layout), §6 (Archive flow — server side), §9.2 (Retention/GC), §10 (Revocation — policy layer), §12 (T2), §13 (DESIGN.md carve-out), §15.

---

## What T2 builds (and what it does NOT)

| In scope | Out of scope |
|---|---|
| MinIO container + bucket validation; relay env (`S3_*`, `ARCHIVE_URL_TTL`) | Daemon chunker (T3) |
| Prisma: `Workspace.{archiveEnabled,archiveRetentionDays,recoveryMode,orgRecoveryPublicKey}`; `SessionArchive`, `ArchiveChunk`, `ArchiveKeyWrap` | `RecoveryShare`, `OrgRecoveryShare` (T6) |
| `RelayStore` methods (both impls + dual-store tests) | Read endpoint (T4); fork endpoint (T5) |
| REST: `POST /archives`, `POST /archives/:id/chunks` (mint `PUT`), `PUT /archives/:id/chunks/:index` (confirm), `PATCH /archives/:id` (status), `POST /archives/:id/keywraps`, `PUT /workspaces/:id { archiveEnabled, archiveRetentionDays, recoveryMode }` | `POST /archives/:id/fork` (T5) |
| Pre-signed URL service (`@aws-sdk/s3-request-presigner`); 300 s default TTL | Key rotation (T7) |
| GC sweep: unconfirmed-chunk reaper + retention reaper | Org recovery quorum endpoints (T6) |
| DESIGN.md §13 carve-out | Workspace settings UI (T6 lays the recovery side; T2 just exposes the endpoint) |

T2 only persists `recipient ∈ {"owner","org"}` `ArchiveKeyWrap` rows — `OPK` is set when `recoveryMode = "org-key"` (T6 enforces provisioning + Shamir splits; T2 just stores `orgRecoveryPublicKey` on `Workspace`).

---

## File Structure

**`packages/relay/`** — schema, store, REST, S3 service.
- Modify: `packages/relay/package.json` (add `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`).
- Modify: `packages/relay/prisma/schema.prisma` (Workspace fields + three new models).
- Modify: `packages/relay/src/store.ts` (row types + interface + `InMemoryRelayStore`).
- Modify: `packages/relay/src/store-prisma.ts` (`PrismaRelayStore` methods).
- Modify: `packages/relay/src/store.test.ts` (dual-store cases).
- Create: `packages/relay/src/archive/s3.ts` (S3 client + pre-signed URL helpers + validation).
- Create: `packages/relay/src/archive/s3.test.ts` (mock-S3 unit tests for URL minting + TTL).
- Create: `packages/relay/src/archive/routes.ts` (the archive routes — keep `app.ts` lean).
- Create: `packages/relay/src/archive/routes.test.ts` (REST endpoint tests via `buildApp`).
- Create: `packages/relay/src/archive/gc.ts` (sweep helpers; called by a server cron in T3+).
- Create: `packages/relay/src/archive/gc.test.ts`.
- Modify: `packages/relay/src/app.ts` (wire the archive routes; add `AppDeps.archive`).
- Modify: `packages/relay/src/server.ts` (env → `AppDeps.archive`; validate bucket at startup).

**`packages/protocol/src/relay.ts`** — archive schemas.

**`deploy/`** — MinIO container.
- Modify: `deploy/docker-compose.yml` (add `minio` service + bucket-init job).
- Modify: `deploy/.env.example` (S3 envs).

**`DESIGN.md`** — §13 carve-out paragraph (per spec §13 & §15.2).

---

## Conventions (read before coding)

- **Two-store rule:** every new `RelayStore` method goes in the interface in `store.ts` **and both** `InMemoryRelayStore` (same file) and `PrismaRelayStore` (`store-prisma.ts`); add cases to `runStoreSuite` in `store.test.ts` — they run against both automatically.
- **Relay route pattern:** `const principal = await readUserPrincipal(request, deps.auth); if (principal === null) return sendUnauthorized(reply);` then `const parsed = X.safeParse(request.body); if (!parsed.success) return reply.code(400).send(BAD_REQUEST);`.
- **ACL via `effectiveRole`:** all archive-touching endpoints check `effectiveRole(store, userId, { workspaceId, sessionId?, machineId? }) ≥ member` (write) or `≥ viewer` (read) — never bypass.
- **S3 client lives only on the relay.** No daemon/client may import `@aws-sdk/*`. Daemons/clients `fetch()` the pre-signed URL.
- **MinIO endpoint is path-style** (S3 client `forcePathStyle: true`) — required by MinIO defaults.
- **No `Buffer` in `@cadre/crypto`/`@cadre/protocol`**; relay code can use Node APIs freely.
- **Commits:** Conventional Commits; scopes `relay`/`protocol`/`build`/`docs`/`security`. No AI co-author trailers.
- **Codex dispatch (per CLAUDE.md):** each task below is dispatched to `mcp__codex__codex` (`model: gpt-5.5`, `sandbox: danger-full-access`, `approval-policy: never`, `cwd` = repo root), then gets the two-stage Claude review before commit.
- **Run commands from repo root** (pnpm workspace).
- **Halt on:** Codex MCP unreachable; missing `DATABASE_URL` (Postgres migration); missing `S3_*` for the live S3 round-trip test — report to user; do not fabricate.

---

## Task 1: MinIO in docker-compose + env

**Files:**
- Modify: `deploy/docker-compose.yml`
- Modify: `deploy/.env.example` (create if missing)

- [ ] **Step 1: Add MinIO service + bucket-init job**

Append to `deploy/docker-compose.yml` (under `services:` before `volumes:`):

```yaml
  minio:
    image: minio/minio:RELEASE.2025-06-01T00-00-00Z
    command: ["server", "/data", "--console-address", ":9001"]
    environment:
      MINIO_ROOT_USER: ${S3_ACCESS_KEY_ID}
      MINIO_ROOT_PASSWORD: ${S3_SECRET_ACCESS_KEY}
    ports:
      - "127.0.0.1:9000:9000"   # S3 API
      - "127.0.0.1:9001:9001"   # console (dev only)
    volumes:
      - "miniodata:/data"
    restart: unless-stopped
    healthcheck:
      test: ["CMD", "curl", "-fsS", "http://localhost:9000/minio/health/ready"]
      interval: 10s
      retries: 12

  minio-bucket-init:
    image: minio/mc:RELEASE.2025-06-01T00-00-00Z
    depends_on:
      minio: { condition: service_healthy }
    entrypoint: >
      sh -c "
      mc alias set local http://minio:9000 ${S3_ACCESS_KEY_ID} ${S3_SECRET_ACCESS_KEY} &&
      mc mb --ignore-existing local/${S3_BUCKET:-cadre-archives} &&
      mc anonymous set none local/${S3_BUCKET:-cadre-archives}
      "
    restart: "no"
```

Add `miniodata:` under the `volumes:` block.

Add the new envs to the existing `relay` service:
```yaml
      S3_ENDPOINT: http://minio:9000
      S3_REGION: us-east-1
      S3_ACCESS_KEY_ID: ${S3_ACCESS_KEY_ID}
      S3_SECRET_ACCESS_KEY: ${S3_SECRET_ACCESS_KEY}
      S3_BUCKET: ${S3_BUCKET:-cadre-archives}
      ARCHIVE_URL_TTL: ${ARCHIVE_URL_TTL:-300}
```

Add `minio` to `relay.depends_on`.

- [ ] **Step 2: `.env.example`**

Create or update `deploy/.env.example` with (alongside the existing keys):
```
S3_ACCESS_KEY_ID=cadre-dev-access
S3_SECRET_ACCESS_KEY=cadre-dev-secret-please-change
S3_BUCKET=cadre-archives
ARCHIVE_URL_TTL=300
```
(Do not commit a real `.env`. `deploy/.env` is gitignored.)

- [ ] **Step 3: Boot the new container locally to verify**

Run (Windows bash):
```
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d minio minio-bucket-init
docker compose -f deploy/docker-compose.yml logs minio-bucket-init
```
Expected: bucket-init exits 0; `mc ls local/cadre-archives` works.
**Halt** on Docker unavailable — report and continue with the rest of the plan; only Task 8's live test depends on this.

- [ ] **Step 4: Commit**
```
git add deploy/docker-compose.yml deploy/.env.example
git commit -m "build(deploy): add minio object store + bucket-init for archive plane"
```

---

## Task 2: Prisma schema — workspace fields + archive models

**Files:**
- Modify: `packages/relay/prisma/schema.prisma`

- [ ] **Step 1: Add fields on `Workspace`**

Inside `model Workspace { ... }` append (keep existing fields):
```prisma
  archiveEnabled       Boolean  @default(false)
  archiveRetentionDays Int      @default(0)
  recoveryMode         String   @default("none")    // "none" | "guardians" | "org-key"
  orgRecoveryPublicKey String?
  archives             SessionArchive[]
```

- [ ] **Step 2: Add the three archive models**

Append to the schema:
```prisma
model SessionArchive {
  id              String   @id @default(cuid())
  sessionId       String   @unique
  workspaceId     String
  workspace       Workspace @relation(fields: [workspaceId], references: [id])
  ownerUserId     String
  vendor          String                          // "claude" | "codex"
  status          String                          // "active" | "complete" | "failed"
  chunkCount      Int      @default(0)
  totalBytes      BigInt   @default(0)
  parentSessionId String?
  createdAt       DateTime @default(now())
  updatedAt       DateTime @updatedAt

  chunks   ArchiveChunk[]
  keyWraps ArchiveKeyWrap[]

  @@index([workspaceId])
  @@index([ownerUserId])
}

model ArchiveChunk {
  archiveId String
  index     Int
  keyId     Int      @default(0)
  objectKey String
  nonce     String   @default("")
  size      Int      @default(0)
  confirmed Boolean  @default(false)
  createdAt DateTime @default(now())
  confirmedAt DateTime?
  archive   SessionArchive @relation(fields: [archiveId], references: [id], onDelete: Cascade)

  @@id([archiveId, index])
  @@index([archiveId, confirmed])
}

model ArchiveKeyWrap {
  archiveId       String
  keyId           Int    @default(0)
  recipient       String                          // "owner" | "org"
  boxed           String
  nonce           String
  senderPublicKey String
  createdAt       DateTime @default(now())
  archive         SessionArchive @relation(fields: [archiveId], references: [id], onDelete: Cascade)

  @@id([archiveId, keyId, recipient])
}
```

- [ ] **Step 3: Generate client + migration**

Run from repo root:
```
pnpm --filter cadre-relay prisma:generate
pnpm --filter cadre-relay exec prisma migrate dev --name t2-archive-control-plane
```
Expected: migration under `packages/relay/prisma/migrations/`. Confirm with `psql` (or `prisma studio` in dev). **Halt** if no `DATABASE_URL`.

- [ ] **Step 4: Commit**
```
git add packages/relay/prisma/schema.prisma packages/relay/prisma/migrations
git commit -m "feat(relay): schema for session archives, chunks, key wraps + workspace archive settings"
```

---

## Task 3: Store row types + interface methods

**Files:**
- Modify: `packages/relay/src/store.ts`

- [ ] **Step 1: Row types**

After `UserRecoveryWrapRow`, add:
```ts
export type SessionArchiveStatus = "active" | "complete" | "failed";
export type ArchiveVendor = "claude" | "codex";
export type ArchiveKeyWrapRecipient = "owner" | "org";

export type SessionArchiveRow = {
  id: string;
  sessionId: string;
  workspaceId: string;
  ownerUserId: string;
  vendor: ArchiveVendor;
  status: SessionArchiveStatus;
  chunkCount: number;
  totalBytes: number;
  parentSessionId?: string;
  createdAt: number;
  updatedAt: number;
};

export type ArchiveChunkRow = {
  archiveId: string;
  index: number;
  keyId: number;
  objectKey: string;
  nonce: string;
  size: number;
  confirmed: boolean;
  createdAt: number;
  confirmedAt?: number;
};

export type ArchiveKeyWrapRow = {
  archiveId: string;
  keyId: number;
  recipient: ArchiveKeyWrapRecipient;
  boxed: string;
  nonce: string;
  senderPublicKey: string;
  createdAt: number;
};
```

Also extend `WorkspaceRow`:
```ts
  archiveEnabled?: boolean;
  archiveRetentionDays?: number;
  recoveryMode?: "none" | "guardians" | "org-key";
  orgRecoveryPublicKey?: string;
```

- [ ] **Step 2: Interface methods**

In `interface RelayStore`, after the recovery-key methods, add:
```ts
  // ---- T2 archive ----
  updateWorkspaceArchiveSettings(input: {
    workspaceId: string;
    archiveEnabled?: boolean;
    archiveRetentionDays?: number;
    recoveryMode?: "none" | "guardians" | "org-key";
    orgRecoveryPublicKey?: string | null;
  }): Promise<WorkspaceRow | null>;

  createSessionArchive(input: {
    sessionId: string;
    workspaceId: string;
    ownerUserId: string;
    vendor: ArchiveVendor;
    parentSessionId?: string;
  }): Promise<SessionArchiveRow>;
  findSessionArchive(sessionId: string): Promise<SessionArchiveRow | null>;
  findSessionArchiveById(archiveId: string): Promise<SessionArchiveRow | null>;
  updateSessionArchiveStatus(archiveId: string, status: SessionArchiveStatus): Promise<SessionArchiveRow | null>;
  listSessionArchivesByWorkspace(workspaceId: string): Promise<SessionArchiveRow[]>;
  deleteSessionArchive(archiveId: string): Promise<boolean>;

  registerArchiveChunk(input: {
    archiveId: string;
    index: number;
    keyId: number;
    objectKey: string;
  }): Promise<ArchiveChunkRow>;
  confirmArchiveChunk(input: {
    archiveId: string;
    index: number;
    nonce: string;
    size: number;
  }): Promise<ArchiveChunkRow | null>;
  listArchiveChunks(archiveId: string): Promise<ArchiveChunkRow[]>;
  listUnconfirmedChunksOlderThan(cutoffMs: number): Promise<ArchiveChunkRow[]>;
  deleteArchiveChunk(archiveId: string, index: number): Promise<boolean>;

  upsertArchiveKeyWrap(input: {
    archiveId: string;
    keyId: number;
    recipient: ArchiveKeyWrapRecipient;
    boxed: string;
    nonce: string;
    senderPublicKey: string;
  }): Promise<ArchiveKeyWrapRow>;
  listArchiveKeyWraps(archiveId: string): Promise<ArchiveKeyWrapRow[]>;
  findArchiveKeyWrap(archiveId: string, recipient: ArchiveKeyWrapRecipient, keyId: number): Promise<ArchiveKeyWrapRow | null>;
```

*(No commit yet — interface + both impls land together in Task 5.)*

---

## Task 4: `InMemoryRelayStore` implementation

**Files:**
- Modify: `packages/relay/src/store.ts`

- [ ] **Step 1: State**

Inside `InMemoryRelayStore`, near other private maps add:
```ts
  private readonly archives = new Map<string, SessionArchiveRow>();             // archiveId -> row
  private readonly archivesBySession = new Map<string, string>();              // sessionId -> archiveId
  private readonly archiveChunks = new Map<string, ArchiveChunkRow>();         // archiveId\0index -> row
  private readonly archiveKeyWraps = new Map<string, ArchiveKeyWrapRow>();     // archiveId\0keyId\0recipient -> row
```
Add key helpers as `static` (mirror `recoveryWrapKey`):
```ts
  private static chunkKey(archiveId: string, index: number) { return `${archiveId}\0${index}`; }
  private static keyWrapKey(archiveId: string, keyId: number, recipient: string) { return `${archiveId}\0${keyId}\0${recipient}`; }
```

- [ ] **Step 2: Workspace settings**

```ts
  async updateWorkspaceArchiveSettings(input): Promise<WorkspaceRow | null> {
    const ws = this.workspaces.get(input.workspaceId);
    if (!ws) return null;
    if (input.archiveEnabled !== undefined) ws.archiveEnabled = input.archiveEnabled;
    if (input.archiveRetentionDays !== undefined) ws.archiveRetentionDays = input.archiveRetentionDays;
    if (input.recoveryMode !== undefined) ws.recoveryMode = input.recoveryMode;
    if (input.orgRecoveryPublicKey !== undefined) {
      if (input.orgRecoveryPublicKey === null) delete ws.orgRecoveryPublicKey;
      else ws.orgRecoveryPublicKey = input.orgRecoveryPublicKey;
    }
    return { ...ws };
  }
```

- [ ] **Step 3: Archive CRUD**

```ts
  async createSessionArchive(input): Promise<SessionArchiveRow> {
    if (this.archivesBySession.has(input.sessionId)) {
      // idempotent: return existing
      return { ...this.archives.get(this.archivesBySession.get(input.sessionId)!)! };
    }
    const now = Date.now();
    const row: SessionArchiveRow = {
      id: randomUUID(),
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      ownerUserId: input.ownerUserId,
      vendor: input.vendor,
      status: "active",
      chunkCount: 0,
      totalBytes: 0,
      parentSessionId: input.parentSessionId,
      createdAt: now,
      updatedAt: now,
    };
    this.archives.set(row.id, row);
    this.archivesBySession.set(row.sessionId, row.id);
    return { ...row };
  }

  async findSessionArchive(sessionId: string) {
    const id = this.archivesBySession.get(sessionId);
    return id ? { ...this.archives.get(id)! } : null;
  }
  async findSessionArchiveById(archiveId: string) {
    const row = this.archives.get(archiveId); return row ? { ...row } : null;
  }
  async updateSessionArchiveStatus(archiveId, status) {
    const row = this.archives.get(archiveId); if (!row) return null;
    row.status = status; row.updatedAt = Date.now(); return { ...row };
  }
  async listSessionArchivesByWorkspace(workspaceId) {
    return [...this.archives.values()].filter(a => a.workspaceId === workspaceId).map(a => ({ ...a }));
  }
  async deleteSessionArchive(archiveId) {
    const row = this.archives.get(archiveId); if (!row) return false;
    this.archives.delete(archiveId);
    this.archivesBySession.delete(row.sessionId);
    for (const k of [...this.archiveChunks.keys()]) if (k.startsWith(archiveId + "\0")) this.archiveChunks.delete(k);
    for (const k of [...this.archiveKeyWraps.keys()]) if (k.startsWith(archiveId + "\0")) this.archiveKeyWraps.delete(k);
    return true;
  }
```

- [ ] **Step 4: Chunks**

```ts
  async registerArchiveChunk(input): Promise<ArchiveChunkRow> {
    const key = InMemoryRelayStore.chunkKey(input.archiveId, input.index);
    const existing = this.archiveChunks.get(key);
    if (existing) return { ...existing };           // idempotent — same archiveId+index
    const row: ArchiveChunkRow = {
      archiveId: input.archiveId, index: input.index, keyId: input.keyId,
      objectKey: input.objectKey, nonce: "", size: 0, confirmed: false,
      createdAt: Date.now(),
    };
    this.archiveChunks.set(key, row);
    return { ...row };
  }

  async confirmArchiveChunk({ archiveId, index, nonce, size }) {
    const key = InMemoryRelayStore.chunkKey(archiveId, index);
    const row = this.archiveChunks.get(key); if (!row) return null;
    if (row.confirmed) return { ...row };           // already confirmed — idempotent
    row.nonce = nonce; row.size = size; row.confirmed = true; row.confirmedAt = Date.now();
    const arch = this.archives.get(archiveId);
    if (arch) { arch.chunkCount += 1; arch.totalBytes += size; arch.updatedAt = Date.now(); }
    return { ...row };
  }

  async listArchiveChunks(archiveId) {
    return [...this.archiveChunks.values()].filter(c => c.archiveId === archiveId).sort((a,b) => a.index - b.index).map(c => ({ ...c }));
  }

  async listUnconfirmedChunksOlderThan(cutoffMs) {
    return [...this.archiveChunks.values()].filter(c => !c.confirmed && c.createdAt < cutoffMs).map(c => ({ ...c }));
  }

  async deleteArchiveChunk(archiveId, index) {
    const key = InMemoryRelayStore.chunkKey(archiveId, index);
    return this.archiveChunks.delete(key);
  }
```

- [ ] **Step 5: Key wraps**

```ts
  async upsertArchiveKeyWrap(input): Promise<ArchiveKeyWrapRow> {
    const key = InMemoryRelayStore.keyWrapKey(input.archiveId, input.keyId, input.recipient);
    const existing = this.archiveKeyWraps.get(key);
    const row: ArchiveKeyWrapRow = existing
      ? { ...existing, boxed: input.boxed, nonce: input.nonce, senderPublicKey: input.senderPublicKey }
      : { ...input, createdAt: Date.now() };
    this.archiveKeyWraps.set(key, row);
    return { ...row };
  }
  async listArchiveKeyWraps(archiveId) {
    return [...this.archiveKeyWraps.values()].filter(w => w.archiveId === archiveId).map(w => ({ ...w }));
  }
  async findArchiveKeyWrap(archiveId, recipient, keyId) {
    const row = this.archiveKeyWraps.get(InMemoryRelayStore.keyWrapKey(archiveId, keyId, recipient));
    return row ? { ...row } : null;
  }
```

*(No commit — finished in Task 5.)*

---

## Task 5: `PrismaRelayStore` + dual-store tests

**Files:**
- Modify: `packages/relay/src/store-prisma.ts`
- Modify: `packages/relay/src/store.test.ts`

- [ ] **Step 1: Dual-store tests first**

In `runStoreSuite` (file `store.test.ts`), in a new `describe("archive control plane", () => {})` block, add:

```ts
it("updates workspace archive settings (partial)", async () => {
  const store = await makeStore();
  const owner = await store.createUserWithPassword({ email: "o@e.co", passwordHash: "h", displayName: "O" });
  const ws = await store.createWorkspace({ name: "W", ownerUserId: owner.id });
  const r1 = await store.updateWorkspaceArchiveSettings({ workspaceId: ws.id, archiveEnabled: true });
  expect(r1?.archiveEnabled).toBe(true);
  const r2 = await store.updateWorkspaceArchiveSettings({ workspaceId: ws.id, recoveryMode: "org-key", orgRecoveryPublicKey: "OPK" });
  expect(r2?.recoveryMode).toBe("org-key");
  expect(r2?.orgRecoveryPublicKey).toBe("OPK");
  const r3 = await store.updateWorkspaceArchiveSettings({ workspaceId: ws.id, orgRecoveryPublicKey: null });
  expect(r3?.orgRecoveryPublicKey).toBeUndefined();
  expect(await store.updateWorkspaceArchiveSettings({ workspaceId: "missing", archiveEnabled: true })).toBeNull();
});

it("creates a session archive idempotently and updates status", async () => {
  const store = await makeStore();
  const owner = await store.createUserWithPassword({ email: "u@e.co", passwordHash: "h", displayName: "U" });
  const ws = await store.createWorkspace({ name: "W", ownerUserId: owner.id });
  const a = await store.createSessionArchive({ sessionId: "S1", workspaceId: ws.id, ownerUserId: owner.id, vendor: "claude" });
  expect(a.status).toBe("active");
  const again = await store.createSessionArchive({ sessionId: "S1", workspaceId: ws.id, ownerUserId: owner.id, vendor: "claude" });
  expect(again.id).toBe(a.id);                    // idempotent
  expect(await store.findSessionArchive("S1")).toMatchObject({ id: a.id });
  expect(await store.updateSessionArchiveStatus(a.id, "complete")).toMatchObject({ status: "complete" });
  expect(await store.listSessionArchivesByWorkspace(ws.id)).toHaveLength(1);
});

it("registers + confirms chunks (idempotent register, idempotent confirm, accumulates counters)", async () => {
  const store = await makeStore();
  const owner = await store.createUserWithPassword({ email: "x@e.co", passwordHash: "h", displayName: "X" });
  const ws = await store.createWorkspace({ name: "W", ownerUserId: owner.id });
  const a = await store.createSessionArchive({ sessionId: "S2", workspaceId: ws.id, ownerUserId: owner.id, vendor: "codex" });

  const c1 = await store.registerArchiveChunk({ archiveId: a.id, index: 0, keyId: 0, objectKey: "ws/W/sess/S2/0-0.bin" });
  const c1b = await store.registerArchiveChunk({ archiveId: a.id, index: 0, keyId: 0, objectKey: "x" });
  expect(c1.objectKey).toBe(c1b.objectKey);       // first register wins
  expect(c1.confirmed).toBe(false);

  expect(await store.confirmArchiveChunk({ archiveId: a.id, index: 0, nonce: "n0", size: 100 })).toMatchObject({ confirmed: true, size: 100 });
  expect(await store.confirmArchiveChunk({ archiveId: a.id, index: 0, nonce: "n0", size: 100 })).toMatchObject({ confirmed: true });  // idempotent

  const fresh = await store.findSessionArchiveById(a.id);
  expect(fresh?.chunkCount).toBe(1);
  expect(fresh?.totalBytes).toBe(100);

  expect(await store.confirmArchiveChunk({ archiveId: a.id, index: 99, nonce: "x", size: 1 })).toBeNull();
});

it("lists unconfirmed chunks older than a cutoff", async () => {
  const store = await makeStore();
  const owner = await store.createUserWithPassword({ email: "g@e.co", passwordHash: "h", displayName: "G" });
  const ws = await store.createWorkspace({ name: "W", ownerUserId: owner.id });
  const a = await store.createSessionArchive({ sessionId: "S3", workspaceId: ws.id, ownerUserId: owner.id, vendor: "claude" });
  await store.registerArchiveChunk({ archiveId: a.id, index: 0, keyId: 0, objectKey: "k0" });
  await store.registerArchiveChunk({ archiveId: a.id, index: 1, keyId: 0, objectKey: "k1" });
  await store.confirmArchiveChunk({ archiveId: a.id, index: 1, nonce: "n", size: 10 });
  const future = Date.now() + 60_000;
  const stale = await store.listUnconfirmedChunksOlderThan(future);
  expect(stale.map(c => c.index)).toEqual([0]);
});

it("upserts and lists archive key wraps (owner + org)", async () => {
  const store = await makeStore();
  const owner = await store.createUserWithPassword({ email: "k@e.co", passwordHash: "h", displayName: "K" });
  const ws = await store.createWorkspace({ name: "W", ownerUserId: owner.id });
  const a = await store.createSessionArchive({ sessionId: "S4", workspaceId: ws.id, ownerUserId: owner.id, vendor: "claude" });
  await store.upsertArchiveKeyWrap({ archiveId: a.id, keyId: 0, recipient: "owner", boxed: "bO", nonce: "nO", senderPublicKey: "spk" });
  await store.upsertArchiveKeyWrap({ archiveId: a.id, keyId: 0, recipient: "org", boxed: "bX", nonce: "nX", senderPublicKey: "spk" });
  expect(await store.findArchiveKeyWrap(a.id, "owner", 0)).toMatchObject({ boxed: "bO" });
  expect((await store.listArchiveKeyWraps(a.id)).length).toBe(2);
  await store.upsertArchiveKeyWrap({ archiveId: a.id, keyId: 0, recipient: "owner", boxed: "bO2", nonce: "nO2", senderPublicKey: "spk2" });
  expect(await store.findArchiveKeyWrap(a.id, "owner", 0)).toMatchObject({ boxed: "bO2" });
});

it("delete cascades chunks + wraps", async () => {
  const store = await makeStore();
  const owner = await store.createUserWithPassword({ email: "d@e.co", passwordHash: "h", displayName: "D" });
  const ws = await store.createWorkspace({ name: "W", ownerUserId: owner.id });
  const a = await store.createSessionArchive({ sessionId: "S5", workspaceId: ws.id, ownerUserId: owner.id, vendor: "claude" });
  await store.registerArchiveChunk({ archiveId: a.id, index: 0, keyId: 0, objectKey: "k" });
  await store.upsertArchiveKeyWrap({ archiveId: a.id, keyId: 0, recipient: "owner", boxed: "b", nonce: "n", senderPublicKey: "s" });
  expect(await store.deleteSessionArchive(a.id)).toBe(true);
  expect(await store.findSessionArchiveById(a.id)).toBeNull();
  expect(await store.listArchiveChunks(a.id)).toEqual([]);
  expect(await store.listArchiveKeyWraps(a.id)).toEqual([]);
});
```

- [ ] **Step 2: Run to verify failure**
```
pnpm --filter cadre-relay test -- store.test
```
Expected: FAIL (methods missing on Prisma store; possibly also in-memory if Task 4 lags).

- [ ] **Step 3: Prisma converters + methods**

In `store-prisma.ts` add converters (next to `toUser`):

```ts
type PrismaSessionArchiveRow = { id: string; sessionId: string; workspaceId: string; ownerUserId: string; vendor: string; status: string; chunkCount: number; totalBytes: bigint; parentSessionId: string | null; createdAt: Date; updatedAt: Date };
function toSessionArchive(row: PrismaSessionArchiveRow): SessionArchiveRow {
  const out: SessionArchiveRow = {
    id: row.id, sessionId: row.sessionId, workspaceId: row.workspaceId,
    ownerUserId: row.ownerUserId, vendor: row.vendor as ArchiveVendor,
    status: row.status as SessionArchiveStatus, chunkCount: row.chunkCount,
    totalBytes: Number(row.totalBytes), createdAt: row.createdAt.getTime(),
    updatedAt: row.updatedAt.getTime(),
  };
  if (row.parentSessionId !== null) out.parentSessionId = row.parentSessionId;
  return out;
}

type PrismaArchiveChunkRow = { archiveId: string; index: number; keyId: number; objectKey: string; nonce: string; size: number; confirmed: boolean; createdAt: Date; confirmedAt: Date | null };
function toArchiveChunk(row: PrismaArchiveChunkRow): ArchiveChunkRow {
  const out: ArchiveChunkRow = {
    archiveId: row.archiveId, index: row.index, keyId: row.keyId,
    objectKey: row.objectKey, nonce: row.nonce, size: row.size,
    confirmed: row.confirmed, createdAt: row.createdAt.getTime(),
  };
  if (row.confirmedAt !== null) out.confirmedAt = row.confirmedAt.getTime();
  return out;
}

type PrismaArchiveKeyWrapRow = { archiveId: string; keyId: number; recipient: string; boxed: string; nonce: string; senderPublicKey: string; createdAt: Date };
function toArchiveKeyWrap(row: PrismaArchiveKeyWrapRow): ArchiveKeyWrapRow {
  return { archiveId: row.archiveId, keyId: row.keyId, recipient: row.recipient as ArchiveKeyWrapRecipient,
    boxed: row.boxed, nonce: row.nonce, senderPublicKey: row.senderPublicKey, createdAt: row.createdAt.getTime() };
}
```

Extend `PrismaWorkspaceRow` + `toWorkspace` to include the new fields (`archiveEnabled`, `archiveRetentionDays`, `recoveryMode`, `orgRecoveryPublicKey: string | null`), populating them on `WorkspaceRow` (use the optional-property pattern from `toUser`).

Add the methods. **`createSessionArchive` idempotency**: wrap in a `try`/`catch` on the unique-`sessionId` constraint and on collision re-read by `sessionId` — return the existing row. **`confirmArchiveChunk`** uses a Prisma `$transaction`: update the chunk only if `confirmed=false`; if it changes, increment `SessionArchive.chunkCount` / `totalBytes`; otherwise return the existing row unchanged (idempotent).

`updateWorkspaceArchiveSettings`:
```ts
async updateWorkspaceArchiveSettings(input) {
  const data: Prisma.WorkspaceUpdateInput = {};
  if (input.archiveEnabled !== undefined) data.archiveEnabled = input.archiveEnabled;
  if (input.archiveRetentionDays !== undefined) data.archiveRetentionDays = input.archiveRetentionDays;
  if (input.recoveryMode !== undefined) data.recoveryMode = input.recoveryMode;
  if (input.orgRecoveryPublicKey !== undefined) data.orgRecoveryPublicKey = input.orgRecoveryPublicKey; // null clears
  const r = await this.prisma.workspace.updateMany({ where: { id: input.workspaceId }, data });
  if (r.count === 0) return null;
  return await this.findWorkspace(input.workspaceId);
}
```

`deleteSessionArchive` relies on Prisma's `onDelete: Cascade` (declared in T2 Task 2) — just delete the archive row; child rows go automatically. Mirror that in `InMemoryRelayStore`.

- [ ] **Step 4: Run tests + typecheck (both stores)**
```
export DATABASE_URL=$(grep ^DATABASE_URL packages/relay/.env | cut -d= -f2-)
pnpm --filter cadre-relay test -- store.test
pnpm --filter cadre-relay typecheck
```
Expected: PASS on both stores; typecheck clean. Per memory: run `pnpm -r build` before workspace typecheck.

- [ ] **Step 5: Commit**
```
git add packages/relay/src/store.ts packages/relay/src/store-prisma.ts packages/relay/src/store.test.ts
git commit -m "feat(relay): store methods for session archives, chunks, key wraps + workspace archive settings"
```

---

## Task 6: Protocol schemas (`@cadre/protocol`)

**Files:**
- Modify: `packages/protocol/src/relay.ts`

- [ ] **Step 1: Add schemas**

Append a new section:
```ts
// ---- archive (T2) ----
export const ArchiveVendorSchema = z.enum(["claude", "codex"]);
export type ArchiveVendor = z.infer<typeof ArchiveVendorSchema>;

export const ArchiveStatusSchema = z.enum(["active", "complete", "failed"]);
export type ArchiveStatus = z.infer<typeof ArchiveStatusSchema>;

export const ArchiveCreateRequest = z.object({
  sessionId: z.string().min(1),
  workspaceId: z.string().min(1),
  ownerUserId: z.string().min(1),
  vendor: ArchiveVendorSchema,
  parentSessionId: z.string().optional(),
});
export type ArchiveCreateRequest = z.infer<typeof ArchiveCreateRequest>;

export const ArchiveInfo = z.object({
  id: z.string(),
  sessionId: z.string(),
  workspaceId: z.string(),
  ownerUserId: z.string(),
  vendor: ArchiveVendorSchema,
  status: ArchiveStatusSchema,
  chunkCount: z.number(),
  totalBytes: z.number(),
  parentSessionId: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  ownerRecoveryPublicKey: z.string().nullable(),
  orgRecoveryPublicKey: z.string().nullable(),
});
export type ArchiveInfo = z.infer<typeof ArchiveInfo>;

export const ArchiveStatusPatch = z.object({
  status: ArchiveStatusSchema,
});
export type ArchiveStatusPatch = z.infer<typeof ArchiveStatusPatch>;

export const ChunkRegisterRequest = z.object({
  index: z.number().int().nonnegative(),
  keyId: z.number().int().nonnegative().default(0),
});
export type ChunkRegisterRequest = z.infer<typeof ChunkRegisterRequest>;

export const ChunkRegisterResponse = z.object({
  index: z.number(),
  objectKey: z.string(),
  putUrl: z.string().url(),
  ttlSeconds: z.number(),
});
export type ChunkRegisterResponse = z.infer<typeof ChunkRegisterResponse>;

export const ChunkConfirmRequest = z.object({
  nonce: z.string().min(1),
  size: z.number().int().positive(),
});
export type ChunkConfirmRequest = z.infer<typeof ChunkConfirmRequest>;

export const ChunkInfo = z.object({
  index: z.number(),
  keyId: z.number(),
  nonce: z.string(),
  size: z.number(),
  confirmed: z.boolean(),
});
export type ChunkInfo = z.infer<typeof ChunkInfo>;

export const ArchiveKeyWrapRecipientSchema = z.enum(["owner", "org"]);
export type ArchiveKeyWrapRecipient = z.infer<typeof ArchiveKeyWrapRecipientSchema>;

export const ArchiveKeyWrapPostRequest = z.object({
  keyId: z.number().int().nonnegative().default(0),
  recipient: ArchiveKeyWrapRecipientSchema,
  boxed: z.string().min(1),
  nonce: z.string().min(1),
  senderPublicKey: z.string().min(1),
});
export type ArchiveKeyWrapPostRequest = z.infer<typeof ArchiveKeyWrapPostRequest>;

export const WorkspaceArchiveSettingsRequest = z.object({
  archiveEnabled: z.boolean().optional(),
  archiveRetentionDays: z.number().int().nonnegative().optional(),
  recoveryMode: z.enum(["none", "guardians", "org-key"]).optional(),
  orgRecoveryPublicKey: z.string().min(1).nullable().optional(),
});
export type WorkspaceArchiveSettingsRequest = z.infer<typeof WorkspaceArchiveSettingsRequest>;
```

- [ ] **Step 2: typecheck + commit**
```
pnpm --filter @cadre/protocol typecheck
git add packages/protocol/src/relay.ts
git commit -m "feat(protocol): archive create/status/chunk/keywrap + workspace archive settings schemas"
```

---

## Task 7: S3 pre-signed URL service

**Files:**
- Modify: `packages/relay/package.json` (add `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner` to `dependencies`)
- Create: `packages/relay/src/archive/s3.ts`
- Create: `packages/relay/src/archive/s3.test.ts`

- [ ] **Step 1: Install**

Add to `packages/relay/package.json` dependencies (latest stable; if unsure pin `^3.700.0`):
```
"@aws-sdk/client-s3": "^3.700.0",
"@aws-sdk/s3-request-presigner": "^3.700.0",
```
Run `pnpm install`.

- [ ] **Step 2: Implement the service**

```ts
// packages/relay/src/archive/s3.ts
import { S3Client, HeadBucketCommand, DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

export interface ArchiveS3Config {
  endpoint?: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  urlTtlSeconds: number;          // default 300
}

export interface ArchiveStorage {
  bucket: string;
  urlTtlSeconds: number;
  presignPut(objectKey: string): Promise<string>;
  presignGet(objectKey: string): Promise<string>;
  deleteObject(objectKey: string): Promise<void>;
  validate(): Promise<void>;
  /** Build the canonical object key for a chunk. */
  objectKeyFor(input: { workspaceId: string; sessionId: string; keyId: number; index: number }): string;
}

export class S3ArchiveStorage implements ArchiveStorage {
  readonly bucket: string;
  readonly urlTtlSeconds: number;
  private readonly client: S3Client;
  constructor(cfg: ArchiveS3Config) {
    this.bucket = cfg.bucket;
    this.urlTtlSeconds = cfg.urlTtlSeconds;
    this.client = new S3Client({
      endpoint: cfg.endpoint,
      region: cfg.region,
      forcePathStyle: true,                 // MinIO
      credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    });
  }
  async presignPut(objectKey: string) {
    return getSignedUrl(this.client, new PutObjectCommand({ Bucket: this.bucket, Key: objectKey }), { expiresIn: this.urlTtlSeconds });
  }
  async presignGet(objectKey: string) {
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: objectKey }), { expiresIn: this.urlTtlSeconds });
  }
  async deleteObject(objectKey: string) {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: objectKey }));
  }
  async validate() {
    await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
  }
  objectKeyFor(input: { workspaceId: string; sessionId: string; keyId: number; index: number }): string {
    return `ws/${input.workspaceId}/sess/${input.sessionId}/${input.keyId}-${input.index}.bin`;
  }
}

/** Stub for tests / when S3 is not configured (writes throw, reads return null). */
export class NullArchiveStorage implements ArchiveStorage {
  readonly bucket = "(none)";
  readonly urlTtlSeconds = 0;
  async presignPut(): Promise<string> { throw new Error("archive storage disabled"); }
  async presignGet(): Promise<string> { throw new Error("archive storage disabled"); }
  async deleteObject(): Promise<void> { /* no-op */ }
  async validate(): Promise<void> { throw new Error("archive storage disabled"); }
  objectKeyFor(input: { workspaceId: string; sessionId: string; keyId: number; index: number }): string {
    return `ws/${input.workspaceId}/sess/${input.sessionId}/${input.keyId}-${input.index}.bin`;
  }
}
```

- [ ] **Step 3: Test (unit, no MinIO)**

`packages/relay/src/archive/s3.test.ts`:
```ts
import { describe, it, expect } from "vitest";
import { S3ArchiveStorage, NullArchiveStorage } from "./s3.js";

describe("S3ArchiveStorage", () => {
  it("builds the canonical object key", () => {
    const s = new NullArchiveStorage();
    expect(s.objectKeyFor({ workspaceId: "W", sessionId: "S", keyId: 0, index: 7 })).toBe("ws/W/sess/S/0-7.bin");
  });

  it("mints a presigned PUT/GET URL containing the bucket key and an Expires query", async () => {
    const s = new S3ArchiveStorage({
      endpoint: "http://localhost:9000", region: "us-east-1",
      accessKeyId: "k", secretAccessKey: "s", bucket: "b", urlTtlSeconds: 60,
    });
    const put = await s.presignPut("ws/W/sess/S/0-0.bin");
    expect(put).toContain("ws/W/sess/S/0-0.bin");
    expect(put).toMatch(/X-Amz-Expires=60/);
    const get = await s.presignGet("ws/W/sess/S/0-0.bin");
    expect(get).toMatch(/X-Amz-Expires=60/);
  });
});
```

Run: `pnpm --filter cadre-relay test -- archive/s3.test` → PASS.

- [ ] **Step 4: Commit**
```
git add packages/relay/package.json pnpm-lock.yaml packages/relay/src/archive/s3.ts packages/relay/src/archive/s3.test.ts
git commit -m "feat(relay): S3/MinIO archive storage + pre-signed URL service"
```

---

## Task 8: REST routes — archives + workspace settings

**Files:**
- Create: `packages/relay/src/archive/routes.ts`
- Create: `packages/relay/src/archive/routes.test.ts`
- Modify: `packages/relay/src/app.ts` (register the routes; thread `archive` through `AppDeps`)

- [ ] **Step 1: Extend `AppDeps`**

In `app.ts`:
```ts
import type { ArchiveStorage } from "./archive/s3.js";
// ...inside AppDeps:
  archive?: ArchiveStorage;
```

- [ ] **Step 2: Endpoint shapes (all require user bearer)**

| Method + path | Body | Response | ACL |
|---|---|---|---|
| `PUT /workspaces/:workspaceId/archive-settings` | `WorkspaceArchiveSettingsRequest` | updated workspace info subset | `effectiveRole ≥ admin` |
| `POST /archives` | `ArchiveCreateRequest` | `ArchiveInfo` | `effectiveRole(workspaceId) ≥ member`; **rejects** unless workspace `archiveEnabled` and owner has `recoveryPublicKey`; **403** otherwise |
| `GET /archives/:sessionId` | – | `ArchiveInfo` | `effectiveRole ≥ viewer` for this session |
| `PATCH /archives/:sessionId` | `ArchiveStatusPatch` | `ArchiveInfo` | `effectiveRole(session) ≥ member` |
| `POST /archives/:sessionId/chunks` | `ChunkRegisterRequest` | `ChunkRegisterResponse` (mints PUT URL) | `effectiveRole ≥ member` |
| `PUT /archives/:sessionId/chunks/:index` | `ChunkConfirmRequest` | `ChunkInfo` | `effectiveRole ≥ member` |
| `POST /archives/:sessionId/keywraps` | `ArchiveKeyWrapPostRequest` | `{ ok: true }` | `effectiveRole ≥ member` |

Returns are typed with `@cadre/protocol`. `ArchiveInfo.ownerRecoveryPublicKey` is the owner's `UPK` (relay reads via `getUserRecoveryKey`); `orgRecoveryPublicKey` is the workspace's. Both may be `null`.

- [ ] **Step 3: Implementation**

Create `packages/relay/src/archive/routes.ts`:
```ts
import type { FastifyInstance } from "fastify";
import { ArchiveCreateRequest, ArchiveStatusPatch, ChunkConfirmRequest, ChunkRegisterRequest, ArchiveKeyWrapPostRequest, WorkspaceArchiveSettingsRequest, type ArchiveInfo } from "@cadre/protocol";
import { canManage, canRead, canWrite, effectiveRole } from "../effective-role.js";
import type { RelayStore, SessionArchiveRow } from "../store.js";
import type { RelayAuth } from "../auth.js";
import type { ArchiveStorage } from "./s3.js";

const BAD_REQUEST = { error: "bad request" } as const;
const FORBIDDEN = { error: "forbidden" } as const;
const NOT_FOUND = { error: "not found" } as const;
const UNAUTHORIZED = { error: "unauthorized" } as const;
const ARCHIVE_DISABLED = { error: "archive disabled for workspace" } as const;
const OWNER_NO_RECOVERY = { error: "session owner has no recovery key" } as const;
const STORAGE_UNCONFIGURED = { error: "archive storage not configured" } as const;

interface Deps { store: RelayStore; auth: RelayAuth; archive?: ArchiveStorage }

// readUserPrincipal/sendUnauthorized re-exported from app.ts (or duplicated tiny helper)
import { readUserPrincipal, sendUnauthorized } from "../app-helpers.js";

function toArchiveInfo(row: SessionArchiveRow, ownerUpk: string | null, orgUpk: string | null): ArchiveInfo {
  const out: ArchiveInfo = {
    id: row.id, sessionId: row.sessionId, workspaceId: row.workspaceId,
    ownerUserId: row.ownerUserId, vendor: row.vendor, status: row.status,
    chunkCount: row.chunkCount, totalBytes: row.totalBytes,
    createdAt: row.createdAt, updatedAt: row.updatedAt,
    ownerRecoveryPublicKey: ownerUpk, orgRecoveryPublicKey: orgUpk,
  };
  if (row.parentSessionId !== undefined) out.parentSessionId = row.parentSessionId;
  return out;
}

export async function registerArchiveRoutes(app: FastifyInstance, deps: Deps): Promise<void> {
  // PUT /workspaces/:workspaceId/archive-settings — admin+
  app.put("/workspaces/:workspaceId/archive-settings", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const { workspaceId } = request.params as { workspaceId: string };
    const parsed = WorkspaceArchiveSettingsRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(BAD_REQUEST);
    const role = await effectiveRole(deps.store, principal.id, { workspaceId });
    if (!canManage(role)) return reply.code(403).send(FORBIDDEN);
    // refuse archiveEnabled=true without configured storage
    if (parsed.data.archiveEnabled === true && deps.archive === undefined) {
      return reply.code(409).send(STORAGE_UNCONFIGURED);
    }
    const ws = await deps.store.updateWorkspaceArchiveSettings({ workspaceId, ...parsed.data });
    if (ws === null) return reply.code(404).send(NOT_FOUND);
    return {
      id: ws.id, name: ws.name,
      archiveEnabled: ws.archiveEnabled ?? false,
      archiveRetentionDays: ws.archiveRetentionDays ?? 0,
      recoveryMode: ws.recoveryMode ?? "none",
      orgRecoveryPublicKey: ws.orgRecoveryPublicKey ?? null,
    };
  });

  // POST /archives
  app.post("/archives", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const parsed = ArchiveCreateRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(BAD_REQUEST);
    const { sessionId, workspaceId, ownerUserId, vendor, parentSessionId } = parsed.data;
    const ws = await deps.store.findWorkspace(workspaceId);
    if (ws === null) return reply.code(404).send(NOT_FOUND);
    if (ws.archiveEnabled !== true) return reply.code(403).send(ARCHIVE_DISABLED);
    const role = await effectiveRole(deps.store, principal.id, { workspaceId });
    if (!canWrite(role)) return reply.code(403).send(FORBIDDEN);

    const ownerRec = await deps.store.getUserRecoveryKey(ownerUserId);
    if (ownerRec === null) return reply.code(412).send(OWNER_NO_RECOVERY);

    const row = await deps.store.createSessionArchive({ sessionId, workspaceId, ownerUserId, vendor, parentSessionId });
    return toArchiveInfo(row, ownerRec.recoveryPublicKey, ws.orgRecoveryPublicKey ?? null);
  });

  // GET /archives/:sessionId
  app.get("/archives/:sessionId", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const { sessionId } = request.params as { sessionId: string };
    const row = await deps.store.findSessionArchive(sessionId);
    if (row === null) return reply.code(404).send(NOT_FOUND);
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: row.workspaceId, sessionId });
    if (!canRead(role)) return reply.code(403).send(FORBIDDEN);
    const ownerRec = await deps.store.getUserRecoveryKey(row.ownerUserId);
    const ws = await deps.store.findWorkspace(row.workspaceId);
    return toArchiveInfo(row, ownerRec?.recoveryPublicKey ?? null, ws?.orgRecoveryPublicKey ?? null);
  });

  // PATCH /archives/:sessionId
  app.patch("/archives/:sessionId", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const { sessionId } = request.params as { sessionId: string };
    const parsed = ArchiveStatusPatch.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(BAD_REQUEST);
    const row = await deps.store.findSessionArchive(sessionId);
    if (row === null) return reply.code(404).send(NOT_FOUND);
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: row.workspaceId, sessionId });
    if (!canWrite(role)) return reply.code(403).send(FORBIDDEN);
    const updated = await deps.store.updateSessionArchiveStatus(row.id, parsed.data.status);
    if (updated === null) return reply.code(404).send(NOT_FOUND);
    const ownerRec = await deps.store.getUserRecoveryKey(updated.ownerUserId);
    const ws = await deps.store.findWorkspace(updated.workspaceId);
    return toArchiveInfo(updated, ownerRec?.recoveryPublicKey ?? null, ws?.orgRecoveryPublicKey ?? null);
  });

  // POST /archives/:sessionId/chunks — register + mint PUT
  app.post("/archives/:sessionId/chunks", async (request, reply) => {
    if (deps.archive === undefined) return reply.code(409).send(STORAGE_UNCONFIGURED);
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const { sessionId } = request.params as { sessionId: string };
    const parsed = ChunkRegisterRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(BAD_REQUEST);
    const row = await deps.store.findSessionArchive(sessionId);
    if (row === null) return reply.code(404).send(NOT_FOUND);
    if (row.status !== "active") return reply.code(409).send(BAD_REQUEST);
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: row.workspaceId, sessionId });
    if (!canWrite(role)) return reply.code(403).send(FORBIDDEN);
    const objectKey = deps.archive.objectKeyFor({ workspaceId: row.workspaceId, sessionId, keyId: parsed.data.keyId, index: parsed.data.index });
    const chunk = await deps.store.registerArchiveChunk({ archiveId: row.id, index: parsed.data.index, keyId: parsed.data.keyId, objectKey });
    const putUrl = await deps.archive.presignPut(chunk.objectKey);
    return { index: chunk.index, objectKey: chunk.objectKey, putUrl, ttlSeconds: deps.archive.urlTtlSeconds };
  });

  // PUT /archives/:sessionId/chunks/:index — confirm
  app.put("/archives/:sessionId/chunks/:index", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const { sessionId, index } = request.params as { sessionId: string; index: string };
    const parsed = ChunkConfirmRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(BAD_REQUEST);
    const row = await deps.store.findSessionArchive(sessionId);
    if (row === null) return reply.code(404).send(NOT_FOUND);
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: row.workspaceId, sessionId });
    if (!canWrite(role)) return reply.code(403).send(FORBIDDEN);
    const chunk = await deps.store.confirmArchiveChunk({ archiveId: row.id, index: Number(index), nonce: parsed.data.nonce, size: parsed.data.size });
    if (chunk === null) return reply.code(404).send(NOT_FOUND);
    return { index: chunk.index, keyId: chunk.keyId, nonce: chunk.nonce, size: chunk.size, confirmed: chunk.confirmed };
  });

  // POST /archives/:sessionId/keywraps
  app.post("/archives/:sessionId/keywraps", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const { sessionId } = request.params as { sessionId: string };
    const parsed = ArchiveKeyWrapPostRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(BAD_REQUEST);
    const row = await deps.store.findSessionArchive(sessionId);
    if (row === null) return reply.code(404).send(NOT_FOUND);
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: row.workspaceId, sessionId });
    if (!canWrite(role)) return reply.code(403).send(FORBIDDEN);
    await deps.store.upsertArchiveKeyWrap({ archiveId: row.id, ...parsed.data });
    return { ok: true };
  });
}
```

If `app-helpers.js` doesn't exist, **factor** `readUserPrincipal` + `sendUnauthorized` out of `app.ts` into a new `packages/relay/src/app-helpers.ts`, then re-import from `app.ts`. This keeps the route module standalone and testable.

- [ ] **Step 4: Wire into `app.ts`**

```ts
// after the recovery endpoints block:
await registerArchiveRoutes(app, { store: deps.store, auth: deps.auth, archive: deps.archive });
```

- [ ] **Step 5: Tests**

`packages/relay/src/archive/routes.test.ts` — mirror the style of `app.test.ts` (`buildApp`, `app.inject`, token helpers). Cover:
- `archiveEnabled=false` → 403 on `POST /archives`.
- owner without `recoveryPublicKey` → 412.
- happy path: enable archive → provision recovery for owner → `POST /archives` → 200 with `ownerRecoveryPublicKey` populated.
- `POST /archives/:sessionId/chunks` returns a URL containing the object key.
- confirm sets `confirmed=true`, increments archive counters.
- workspace settings PUT requires admin (403 for `member`, 200 for `admin`).
- `archiveEnabled=true` with no `archive` dep → 409.

Use the in-memory store and a stub `archive = new NullArchiveStorage()` with a small monkey-patched `presignPut` returning a fake URL. (`NullArchiveStorage` itself throws; in the test give a tiny subclass.)

Run:
```
pnpm --filter cadre-relay test -- archive/routes.test
```
Expected: PASS.

- [ ] **Step 6: Commit**
```
git add packages/relay/src/archive/routes.ts packages/relay/src/archive/routes.test.ts packages/relay/src/app.ts packages/relay/src/app-helpers.ts
git commit -m "feat(relay): archive REST control plane (create/status/chunks/keywraps + workspace settings)"
```

---

## Task 9: GC sweeper

**Files:**
- Create: `packages/relay/src/archive/gc.ts`
- Create: `packages/relay/src/archive/gc.test.ts`

- [ ] **Step 1: Implement**

```ts
// packages/relay/src/archive/gc.ts
import type { RelayStore } from "../store.js";
import type { ArchiveStorage } from "./s3.js";

export interface GcOptions {
  unconfirmedTtlMs: number; // delete unconfirmed chunk rows + objects older than this
  retentionScanLimit?: number;
}

export async function sweepUnconfirmedChunks(store: RelayStore, storage: ArchiveStorage | undefined, opts: GcOptions): Promise<number> {
  const cutoff = Date.now() - opts.unconfirmedTtlMs;
  const stale = await store.listUnconfirmedChunksOlderThan(cutoff);
  let deleted = 0;
  for (const c of stale) {
    if (storage !== undefined) {
      try { await storage.deleteObject(c.objectKey); } catch { /* tolerate already-gone */ }
    }
    if (await store.deleteArchiveChunk(c.archiveId, c.index)) deleted += 1;
  }
  return deleted;
}

export async function sweepExpiredArchives(store: RelayStore, storage: ArchiveStorage | undefined): Promise<number> {
  // For each workspace with archiveRetentionDays>0, delete archives older than the window.
  // Implementation reads listSessionArchivesByWorkspace, filters by updatedAt, deletes each.
  // (Workspace iteration via a new helper; for v1 we accept O(workspaces) scan: keep small.)
  let deleted = 0;
  // (placeholder — full enumeration helper added in T2 if/when sweep is wired to a cron in T3+)
  return deleted;
}
```

- [ ] **Step 2: Test the unconfirmed sweep**

Set up an archive with two chunks (one confirmed, one not), call `sweepUnconfirmedChunks` with a future cutoff, assert the unconfirmed row is gone and `deleteObject` was called once. Use a small in-memory fake `ArchiveStorage`.

Run: `pnpm --filter cadre-relay test -- archive/gc.test` → PASS.

- [ ] **Step 3: Commit**
```
git add packages/relay/src/archive/gc.ts packages/relay/src/archive/gc.test.ts
git commit -m "feat(relay): GC sweep for unconfirmed archive chunks"
```

---

## Task 10: Server bootstrap — env → `AppDeps.archive` + startup validation

**Files:**
- Modify: `packages/relay/src/server.ts`

- [ ] **Step 1: Build the storage from env**

After the `store = new PrismaRelayStore(...)` line:
```ts
import { S3ArchiveStorage } from "./archive/s3.js";

let archive: undefined | S3ArchiveStorage;
const s3Endpoint = process.env.S3_ENDPOINT;
const s3AccessKey = process.env.S3_ACCESS_KEY_ID;
const s3Secret = process.env.S3_SECRET_ACCESS_KEY;
const s3Bucket = process.env.S3_BUCKET;
const s3Region = process.env.S3_REGION ?? "us-east-1";
const archiveTtl = Number(process.env.ARCHIVE_URL_TTL ?? 300);
if (s3AccessKey && s3Secret && s3Bucket) {
  archive = new S3ArchiveStorage({ endpoint: s3Endpoint, region: s3Region, accessKeyId: s3AccessKey, secretAccessKey: s3Secret, bucket: s3Bucket, urlTtlSeconds: archiveTtl });
  try { await archive.validate(); console.log(`[relay] archive storage ready (bucket=${s3Bucket})`); }
  catch (err) { console.error("[relay] archive storage validation failed:", err); archive = undefined; }
}
```
Pass `archive` to `buildApp({ ..., archive })`.

- [ ] **Step 2: Manual smoke** (only if MinIO is up — otherwise skip)

```
pnpm --filter cadre-relay build && node packages/relay/dist/server.js
```
Expected log line: `[relay] archive storage ready (bucket=cadre-archives)`. Ctrl-C.

- [ ] **Step 3: Commit**
```
git add packages/relay/src/server.ts
git commit -m "feat(relay): server bootstrap wires S3/MinIO archive storage from env"
```

---

## Task 11: DESIGN.md §13 carve-out

**Files:**
- Modify: `DESIGN.md`

- [ ] **Step 1: Locate** §1 locked decisions and §5 / §10 (security). Add an inline paragraph (≤ 6 lines) recording the opt-in archive carve-out:

> **Carve-out (Phase 6 transcript archival, T2 onward):** workspaces may opt into durable, end-to-end-encrypted archival. The relay/MinIO retain `secretbox(K_s)` ciphertext + metadata (manifest, chunk index/size, vendor, parent session). They hold no key they can open: `K_s` is sealed only to authorized humans — the session owner's `UPK`, optionally `OPK` for org recovery — and to shared device key grants. This is opt-in (`archiveEnabled`), per-workspace, and bounded; the live-only "relay never retains payloads" decision holds for everything else.

Reference the spec: `docs/superpowers/specs/2026-06-26-transcript-archival-design.md` §13.

- [ ] **Step 2: Commit**
```
git add DESIGN.md
git commit -m "docs(security): record transcript-archival carve-out to relay-never-retains rule"
```

---

## Task 12: Phase gate — full typecheck + tests

- [ ] **Step 1: Build, then workspace typecheck** (per project memory: `pnpm -r build` first to avoid stale `dist` errors)
```
pnpm -r build
pnpm -r typecheck
```
Expected: clean across all packages.

- [ ] **Step 2: Affected package tests**
```
export DATABASE_URL=$(grep ^DATABASE_URL packages/relay/.env | cut -d= -f2-)
pnpm --filter @cadre/protocol test
pnpm --filter cadre-relay test
```
Expected: all PASS (including dual-store tests against Prisma).

- [ ] **Step 3: Mark T2 complete**

Update the T2 task; T3 (daemon archiver) is now unblocked.

---

## Self-Review (planner)

**Spec coverage (§12 T2 scope):**
- MinIO wiring → Task 1, Task 10.
- Pre-signed `PUT`/`GET` → Task 7 (`S3ArchiveStorage`), Task 8 (route uses it).
- `SessionArchive` / `ArchiveChunk` / `ArchiveKeyWrap` both stores → Tasks 2–5 (dual-store rule honored).
- Workspace `archiveEnabled` (+ `archiveRetentionDays`, `recoveryMode`, `orgRecoveryPublicKey`) setting → Tasks 2–5 + Task 8 (PUT route, admin-gated).
- Chunk register/confirm endpoints → Task 8.
- GC sweeps → Task 9 (unconfirmed; retention helper stubbed).
- DESIGN.md §13 carve-out → Task 11.
- Epoch-ready manifest (`keyId` on chunks + wraps) → Task 2.

**Placeholder scan:** Task 9's `sweepExpiredArchives` is a stub. **Decision:** retention-driven deletion of *expired* archives needs a workspace-enumeration helper that doesn't exist yet (`listAllWorkspaces`); since no cron is wired in T2 (T3+ wires the sweeper into a server timer), the stub is acceptable here. The unconfirmed-chunk sweep is fully implemented and tested — the v1 promise of "no orphan rows after a failed upload" is met.

**Type consistency:** `SessionArchiveRow` / `ArchiveChunkRow` / `ArchiveKeyWrapRow` types and the `ArchiveInfo` / `ChunkInfo` schemas use identical field names. The "owner" vs "org" recipient enum is unified across protocol + store. `ArchiveVendor` enum is consistent. `keyId` defaults to 0 everywhere — T7 will flip it.

**Halt conditions:** Docker unavailable (Task 1 step 3) — skip live boot, continue; the unit tests don't need MinIO. `DATABASE_URL` missing — halt at Task 2 step 3. S3 envs missing — `archive` is `undefined`; `POST /archives` returns 409 (per the route).

**Open: spec §15.2 says "edit `packages/relay/src/app.ts` (routes)" — the plan instead factors routes into `packages/relay/src/archive/routes.ts` and registers from `app.ts`. This is a cleaner mechanical decomposition; the spec doesn't require routes to live in `app.ts` (`auth-keys.routes.ts`, `device-auth.routes.ts`, `workspaces.routes.ts`, `org.routes.ts` already use the same pattern).
