# T5 — Fork-Resume Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restore an archived session **X** onto a **different daemon D** as a new app-managed session, branched from X's history (`parentSessionId = X`). The daemon never receives `USK`/`OSK` — the user's device opens `K_s` (via its own grant or the owner wrap), re-seals it to D's **machine key** as a new per-session `KeyGrant`, posts that, then asks the relay to ask D to fork. D pulls X's chunks via pre-signed `GET`, decrypts with `K_s`, writes the JSONL into its local vendor directory under a **new** session id (reconstructing the Claude `~/.claude/projects/<projectHash>/<newSessionId>.jsonl` path or a Codex rollout filename), then starts the agent with `--resume` / `resumeThreadId`. The new session has its own fresh `K_s'` and a new archive.

**Architecture:**
- **Client** opens `K_s` (T4 already has the unwrap path), generates a new `sessionId` (`newSessionId`), re-seals `K_s → D.machinePublicKey` as a `KeyGrant(scope="session", sessionId=newSessionId, machineId=D)`, posts it via the existing `POST /machines/:machineId/key-grants` (already in place from T2/sharing), then `POST /archives/:sessionId/fork { targetMachineId, newSessionId, parentSessionId=sessionId, cwd? }`.
- **Relay** validates ACL (caller has `≥ member` on D's workspace; archive in same workspace), then **emits a `session.fork` event over the existing socket.io machine uplink** (the same channel T2/T3 use for share + key-grant pushes). The relay does NOT pull chunks itself.
- **Daemon D** receives `session.fork { archiveSessionId, newSessionId, parentSessionId, vendor, cwd }`. It calls `GET /archives/:sessionId/contents` (with its own machine token; the existing `effectiveRole` resolver already lets a machine see its own workspace's archives), uses its already-stored `KeyGrant` (just posted by the client) to open `K_s`, downloads each chunk via the pre-signed URL, decrypts, concatenates, writes JSONL to the reconstructed vendor path, and starts the agent via the existing manager `startManaged(newSessionId, …, { resume / resumeThreadId, forkSession: true /* claude */ })`.
- **Vendor path reconstruction:**
  - Claude: `~/.claude/projects/<projectHash>/<newSessionId>.jsonl` where `projectHash` is the existing Claude-cwd hashing (locate it in `packages/cli/src/host.ts` — `claudeProjectHashFor(cwd)` or equivalent; if not yet exported, expose it).
  - Codex: `~/.codex/sessions/<datedir>/rollout-<ts>-<newSessionId>.jsonl` (the rollout filename embeds the session id; reconstruct via the same shape `locateCodex` parses but in reverse).

**Tech Stack:** TypeScript, `@cadre/crypto`, `@cadre/protocol`, `@cadre/adapter`, socket.io existing live channel, Fastify + zod, React.

**Spec:** `docs/superpowers/specs/2026-06-26-transcript-archival-design.md` §4 (`SessionArchive.parentSessionId`), §8 (Fork-resume flow), §15.

---

## What T5 builds (and what it does NOT)

| In scope | Out of scope |
|---|---|
| Protocol: `ArchiveForkRequest` / `ArchiveForkResponse` | New transport (socket.io reused) |
| Relay `POST /archives/:sessionId/fork` — ACL + emit `session.fork` | Anything that lets the daemon see `USK`/`OSK` |
| Daemon receiver for `session.fork` — download + decrypt + path reconstruct + `startManaged` | Codex multi-rollout migration (T7 follow-up) |
| Vendor path reconstruction helpers (`reconstructClaudePath`, `reconstructCodexPath`) | Compression of restored JSONL |
| Client "fork to machine" UX: select target machine, generate `newSessionId`, post KeyGrant, POST fork | Forking across workspaces (locked: same workspace only) |
| `parentSessionId` lineage: daemon's new archive carries it; relay validates | UI for browsing the lineage tree (single-hop only) |
| Tests: unit (path reconstruct, fork emit, daemon handler), e2e (fork through fake transport) | Restore onto offline daemons (queueing for later — fork requires D to be online) |
| Workspace gates green | Forking the SAME session twice onto the SAME D — relay rejects |

`MirrorDiscovery.claimedPaths` already prevents double-adoption of the newly-restored transcript by the mirror discovery sweep (the daemon registers the path as app-managed-claimed at `startManaged` time).

---

## File Structure

**`packages/protocol/src/relay.ts`**
- Add: `ArchiveForkRequest`, `ArchiveForkResponse`, `SessionForkEvent` (the live-channel event from relay → machine).

**`packages/relay/src/archive/routes.ts`** — `POST /archives/:sessionId/fork`.
**`packages/relay/src/archive/routes.test.ts`** — cases.

**`packages/relay/src/live.ts`** (or wherever the per-machine emitter is — locate in repo): emit `session.fork` on the machine's room.

**`packages/daemon/src/archive/fork.ts`** — `ForkHandler` (download + decrypt + reconstruct + spawn).
**`packages/daemon/src/archive/fork.test.ts`**.

**`packages/daemon/src/archive/paths.ts`** — `reconstructClaudePath`, `reconstructCodexPath`.
**`packages/daemon/src/archive/paths.test.ts`**.

**`packages/daemon/src/manager.ts`** — handle `session.fork` (subscribe via the existing live channel).

**`packages/client/src/components/ForkSessionDialog.tsx`** — UX.
**`packages/client/src/components/ForkSessionDialog.test.tsx`**.
**`packages/client/src/scenarios/registry.tsx`** — `fork-session` scenario.

**`packages/cli/src/host.ts`** — expose `claudeProjectHashFor(cwd)` if not already public; verify Codex rollout-filename convention.

---

## Conventions (read before coding)

- **Daemon never holds USK/OSK.** The fork handler uses only the existing per-session `KeyGrant` (`box(K_s → D.machinePublicKey)`) that the client posts.
- **Same-workspace only.** Reject cross-workspace fork at the relay.
- **Caller must have `≥ member` on D's workspace AND `≥ viewer` on the source archive.** Both checks at the relay route.
- **`newSessionId` MUST be unique.** Relay rejects if a session row already exists with that id; daemon ignores duplicates idempotently.
- **Best-effort decrypt:** if a chunk decrypt fails, the fork is **aborted** (don't write a partial JSONL); daemon emits `session.error` with a clean reason. (Better to fail loudly than restore garbage.)
- **`parentSessionId` lineage:** the new archive's `parentSessionId` is the *archived* session's id (X), not the live registry session.
- **Commits:** Conventional Commits; scopes `relay`/`protocol`/`daemon`/`desktop`. No AI co-author trailer.
- **Codex dispatch:** as previous tasks.

---

## Task 1: Protocol — fork request/response + event

**Files:** `packages/protocol/src/relay.ts`

- [ ] **Step 1: Append schemas**

```ts
// ---- archive fork (T5) ----
export const ArchiveForkRequest = z.object({
  targetMachineId: z.string().min(1),
  newSessionId: z.string().min(1),
  cwd: z.string().min(1).optional(),
});
export type ArchiveForkRequest = z.infer<typeof ArchiveForkRequest>;

export const ArchiveForkResponse = z.object({
  newSessionId: z.string(),
  archiveId: z.string(),
});
export type ArchiveForkResponse = z.infer<typeof ArchiveForkResponse>;

export const SessionForkEvent = z.object({
  type: z.literal("session.fork"),
  archiveSessionId: z.string(),
  newSessionId: z.string(),
  parentSessionId: z.string(),
  vendor: ArchiveVendorSchema,
  cwd: z.string().optional(),
  workspaceId: z.string(),
});
export type SessionForkEvent = z.infer<typeof SessionForkEvent>;
```

- [ ] **Step 2: typecheck + commit**
```
pnpm --filter @cadre/protocol typecheck
git add packages/protocol/src/relay.ts
git commit -m "feat(protocol): archive fork request/response + session.fork event"
```

---

## Task 2: Relay — `POST /archives/:sessionId/fork`

**Files:**
- Modify: `packages/relay/src/archive/routes.ts`
- Modify: `packages/relay/src/archive/routes.test.ts`
- Modify: `packages/relay/src/live.ts` (or wherever the machine-emit lives — locate before coding)

- [ ] **Step 1: Implement**

```ts
// (in routes.ts)
app.post("/archives/:sessionId/fork", async (request, reply) => {
  const principal = await readUserPrincipal(request, deps.auth);
  if (principal === null) return sendUnauthorized(reply);
  const { sessionId } = request.params as { sessionId: string };
  const parsed = ArchiveForkRequest.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send(BAD_REQUEST);

  const archive = await deps.store.findSessionArchive(sessionId);
  if (archive === null) return reply.code(404).send(NOT_FOUND);

  const targetMachine = await deps.store.findMachine(parsed.data.targetMachineId);
  if (targetMachine === null || targetMachine.workspaceId !== archive.workspaceId) {
    return reply.code(400).send({ error: "target machine not in archive workspace" });
  }
  const sourceRole = await effectiveRole(deps.store, principal.id, { workspaceId: archive.workspaceId, sessionId });
  if (!canRead(sourceRole)) return reply.code(403).send(FORBIDDEN);
  const targetRole = await effectiveRole(deps.store, principal.id, { workspaceId: archive.workspaceId, machineId: targetMachine.id });
  if (!canWrite(targetRole)) return reply.code(403).send(FORBIDDEN);

  // Refuse if the new sessionId is already taken (live session row OR existing archive)
  const collidingSession = await deps.store.findSession(parsed.data.newSessionId);
  const collidingArchive = await deps.store.findSessionArchive(parsed.data.newSessionId);
  if (collidingSession !== null || collidingArchive !== null) return reply.code(409).send({ error: "newSessionId already in use" });

  // Emit on the machine's live room
  deps.shareEvents?.emit("session.fork", {
    machineId: targetMachine.id,
    event: {
      type: "session.fork",
      archiveSessionId: sessionId,
      newSessionId: parsed.data.newSessionId,
      parentSessionId: sessionId,
      vendor: archive.vendor,
      cwd: parsed.data.cwd,
      workspaceId: archive.workspaceId,
    } satisfies SessionForkEvent,
  });

  return { newSessionId: parsed.data.newSessionId, archiveId: archive.id };
});
```
**Note:** the actual emitter signature depends on the existing `shareEvents` shape — read `packages/relay/src/live.ts` to see how `MachineShareInfo` is emitted today and match the pattern. The route just publishes; `live.ts` is responsible for routing to the machine's socket room.

- [ ] **Step 2: Live channel — forward `session.fork` to the target machine**

Find the socket.io handler that bridges `shareEvents` to the machine's room. Add a `session.fork` event in the same shape. The daemon's `Forwarder` will subscribe in Task 3.

- [ ] **Step 3: Tests**

In `routes.test.ts`:
- Happy path: caller is workspace member, source archive exists, target machine in same workspace → 200; assert the emitter was called with the right `machineId` + event.
- Non-member → 403.
- Target machine in a DIFFERENT workspace → 400.
- Source archive not found → 404.
- `newSessionId` collision → 409.

Run: `pnpm --filter cadre-relay test -- archive/routes.test` → PASS.

- [ ] **Step 4: Commit**
```
git add packages/relay/src/archive/routes.ts packages/relay/src/archive/routes.test.ts packages/relay/src/live.ts
git commit -m "feat(relay): archive fork endpoint + live emit of session.fork"
```

---

## Task 3: Daemon receives `session.fork`

**Files:**
- Modify: `packages/daemon/src/forwarder.ts` — subscribe to `session.fork` event from socket.io and dispatch to manager.
- Modify: `packages/daemon/src/manager.ts` — `handleSessionFork(event)` method.
- Create: `packages/daemon/src/archive/fork.ts` — pure fork logic (download + decrypt + write + spawn).
- Create: `packages/daemon/src/archive/fork.test.ts`.

- [ ] **Step 1: Path reconstruction helpers**

```ts
// packages/daemon/src/archive/paths.ts
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { claudeProjectsRoot, codexSessionsRoot, claudeProjectHashFor } from "../../../cli/src/host.js"; // or wherever exported

export async function reconstructClaudePath(newSessionId: string, cwd: string): Promise<string> {
  // ~/.claude/projects/<projectHash(cwd)>/<newSessionId>.jsonl
  const projectHash = claudeProjectHashFor(cwd);
  const dir = join(claudeProjectsRoot(), projectHash);
  await mkdir(dir, { recursive: true });
  return join(dir, `${newSessionId}.jsonl`);
}

export async function reconstructCodexPath(newSessionId: string, now: Date): Promise<string> {
  // ~/.codex/sessions/<YYYY/MM/DD>/rollout-<ISO-ish>-<newSessionId>.jsonl
  // Match the existing locateCodex regex: `rollout-.*-<UUID>.jsonl`
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  const dir = join(codexSessionsRoot(), `${y}`, m, d);
  await mkdir(dir, { recursive: true });
  // ts in filename is informational; the UUID at the end is what locateCodex parses.
  const ts = now.toISOString().replace(/[:.]/g, "-");
  return join(dir, `rollout-${ts}-${newSessionId}.jsonl`);
}
```

If `claudeProjectHashFor` doesn't exist in `host.ts`, search the codebase for how Claude maps `cwd → projectHash` (likely in a `mirror-discovery` helper or `claude-tail/locate.ts` neighbor). Match the existing convention; do not invent a new hash.

Tests: `paths.test.ts` covers the path shapes (mock `claudeProjectsRoot`/`codexSessionsRoot` if needed) and asserts directories are created.

- [ ] **Step 2: ForkHandler**

```ts
// packages/daemon/src/archive/fork.ts
import { writeFile } from "node:fs/promises";
import type { ArchiveClient } from "./client.js";
import { readArchive } from "../../../client/src/crypto/archive-reader.js"; // NO — daemon must not depend on @cadre/client; FACTOR the decrypt logic into @cadre/adapter or a new @cadre/archive-reader package
// ALTERNATIVE: inline the bytes-only decrypt path in the daemon (no adapter normalize, since the daemon writes raw bytes back to disk).
```
**Decision:** the daemon's fork handler needs `secretboxOpen` + concat — it does NOT need `normalizeClaude`/`normalizeCodexRollout` (it writes raw JSONL back to the file system). So we **do not** reuse `@cadre/client/src/crypto/archive-reader.ts`. Instead, write a minimal "bytes-only" decryptor inline in the daemon:

```ts
// in packages/daemon/src/archive/fork.ts
import { secretboxOpen, boxOpen, convertPublicKey, convertSecretKey, b64, b64decode } from "@cadre/crypto";
import type { ArchiveContentsResponse } from "@cadre/protocol";

export async function downloadAndDecrypt(contents: ArchiveContentsResponse, machineSecretKeyB64: string, fetchImpl: typeof fetch = fetch): Promise<Uint8Array> {
  if (contents.unwrap === null || contents.unwrap.kind !== "grant") {
    throw new Error("daemon fork requires a grant unwrap");
  }
  const senderPub = convertPublicKey(contents.unwrap.senderPublicKey);
  if (senderPub === null) throw new Error("invalid sender public key");
  const recipientSec = convertSecretKey(machineSecretKeyB64);
  const sessionKey = boxOpen({ ciphertext: contents.unwrap.boxed, nonce: contents.unwrap.nonce }, senderPub, recipientSec);
  if (sessionKey === null) throw new Error("grant unwrap failed");
  const sorted = [...contents.chunks].sort((a,b) => a.keyId - b.keyId || a.index - b.index);
  const parts: Uint8Array[] = [];
  for (const c of sorted) {
    const r = await fetchImpl(c.getUrl);
    if (!r.ok) throw new Error(`chunk ${c.keyId}:${c.index} returned ${r.status}`);
    const cipherBytes = new Uint8Array(await r.arrayBuffer());
    const plaintextB64 = secretboxOpen({ nonce: c.nonce, ciphertext: b64(cipherBytes) }, sessionKey);
    if (plaintextB64 === null) throw new Error(`chunk ${c.keyId}:${c.index} decryption failed`);
    parts.push(b64decode(plaintextB64));
  }
  const total = parts.reduce((a,p) => a + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0; for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
}
```

Then `forkHandler.handle(event)`:
1. `client.getArchiveContents(archiveSessionId)` — uses the machine's bearer.
2. `downloadAndDecrypt(contents, machineSecretKey)` → `Uint8Array` of JSONL bytes.
3. `path = reconstructClaudePath(newSessionId, cwd)` or `reconstructCodexPath(newSessionId, new Date())` based on `vendor`.
4. `writeFile(path, bytes)`.
5. Hand off to `manager.startManaged(newSessionId, adapter, { vendor, cwd, args: { resume: newSessionId, forkSession: true /* claude */ } | { resumeThreadId: newSessionId } /* codex */, parentSessionId: archiveSessionId, ownerUserId: callerUserId, … })` — extending `startManaged` to carry `parentSessionId` so the daemon archiver (T3) seeds the new archive with the lineage field. The daemon archiver then `createArchive({ … , parentSessionId })`.

For Codex: the rollout filename embeds `newSessionId` so `locateCodex` will parse it back; the agent's `resume`/`resumeThreadId` semantics treat the new session as a continuation.

- [ ] **Step 3: Subscribe in forwarder/manager**

In `forwarder.ts` (where signed events from the machine room are dispatched), add a `session.fork` case that forwards the parsed event into `manager.handleSessionFork(event)`. In `manager.ts`, implement `handleSessionFork` as the entry that gathers the dependencies (vendor, cwd, machine secret, fork handler) and calls into `forkHandler.handle`.

- [ ] **Step 4: Tests**

Unit:
- `fork.test.ts` covers `downloadAndDecrypt` with a known cipher round-trip; happy path; chunk-fetch failure → throws cleanly; missing `unwrap` → throws.
- `paths.test.ts` covers reconstruction.
- A new `manager.fork.test.ts` covers the end-to-end manager path with mocked client + filesystem + spawn.

Run: `pnpm --filter cadred test -- archive/fork.test paths.test manager.fork.test` → PASS.

- [ ] **Step 5: Commit**
```
git add packages/daemon/src/archive/fork.ts packages/daemon/src/archive/fork.test.ts packages/daemon/src/archive/paths.ts packages/daemon/src/archive/paths.test.ts packages/daemon/src/manager.ts packages/daemon/src/forwarder.ts packages/daemon/src/manager.fork.test.ts
git commit -m "feat(daemon): fork-resume handler — download/decrypt/restore + spawn"
```

---

## Task 4: Daemon archiver wires `parentSessionId`

**Files:**
- Modify: `packages/daemon/src/archive/archiver.ts` — accept `parentSessionId` on `ArchiverInit`, pass to `createArchive`.

This is already a one-line change since T3 added the field on `ArchiverInit` and `createArchive`. Verify Task 5 of T3 plan: `manager.ts` passes `parentSessionId` through to the archiver factory; if not, thread it.

- [ ] **Step 1: Confirm + adjust** — read `archiver.ts` `start()` and confirm `parentSessionId` flows into `createArchive`. If yes, no change. If no, fix.
- [ ] **Step 2: Test** — add an assertion to an existing archiver test that `createArchive` is called with `parentSessionId` when set.
- [ ] **Step 3: Commit** (only if changes were made)
```
git commit -am "fix(daemon): thread parentSessionId from fork-resume into the new archive"
```

---

## Task 5: Client UX — `ForkSessionDialog`

**Files:**
- Create: `packages/client/src/components/ForkSessionDialog.tsx`
- Create: `packages/client/src/components/ForkSessionDialog.test.tsx`
- Modify: `packages/client/src/relay/archive.ts` — add `forkArchive(base, token, sessionId, body): Promise<ArchiveForkResponse>`.
- Modify: `packages/client/src/scenarios/registry.tsx` — `fork-session` scenario.

- [ ] **Step 1: REST function**

```ts
export async function forkArchive(base: string, token: string, sessionId: string, body: ArchiveForkRequest): Promise<ArchiveForkResponse> {
  const r = await fetch(`${base}/archives/${encodeURIComponent(sessionId)}/fork`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`fork failed: ${r.status} ${await r.text()}`);
  return await r.json() as ArchiveForkResponse;
}
```

- [ ] **Step 2: Dialog component**

Flow:
1. User opens the dialog from a context menu on the archived session.
2. Dialog lists target machines in the same workspace (read from the workspace's machine list — existing client store).
3. On submit:
   - Fetch source `getArchiveContents(sessionId)` to obtain `K_s` via the user's USK (owner) or device grant.
   - Generate `newSessionId = crypto.randomUUID()` (or the existing newId helper).
   - Re-seal `K_s → targetMachine.publicKey` (curve25519 — convert the machine pub if needed; check existing share-acceptance code in the client/forwarder for the convention).
   - POST the new `KeyGrant` via the existing share/grant client endpoint (e.g. `POST /machines/:machineId/key-grants` — verify exact route in `app.ts`).
   - POST `/archives/:sessionId/fork { targetMachineId, newSessionId, cwd }`.
   - Show success / surface error.

- [ ] **Step 3: Scenario + e2e**

Add a `fork-session` scenario showing the dialog with two fake target machines and an "Fork" button. Run `pnpm --filter @cadre/client screenshots` and confirm visually. Run `pnpm --filter @cadre/client test:e2e` green.

- [ ] **Step 4: Tests + typecheck**

Run: `pnpm --filter @cadre/client test && pnpm --filter @cadre/client typecheck` → green.

- [ ] **Step 5: Commit**
```
git add packages/client/src/components/ForkSessionDialog.tsx packages/client/src/components/ForkSessionDialog.test.tsx packages/client/src/relay/archive.ts packages/client/src/scenarios/registry.tsx
git commit -m "feat(desktop): fork-to-machine dialog + REST wrapper + scenario"
```

---

## Task 6: Phase gate

- [ ] **Step 1: Build + typecheck**
```
pnpm -r build && pnpm -r typecheck
```

- [ ] **Step 2: Per-package tests**
```
export DATABASE_URL=$(grep ^DATABASE_URL packages/relay/.env | cut -d= -f2-)
pnpm --filter @cadre/protocol test
pnpm --filter cadre-relay test
pnpm --filter @cadre/client test
pnpm --filter cadred test
```
Expected: all PASS.

- [ ] **Step 3: GUI e2e**
```
pnpm --filter @cadre/client test:e2e
```
Expected: green.

- [ ] **Step 4: Mark T5 complete.** T6 (org recovery B+C) unblocked.

---

## Self-Review

**Spec coverage (§8 fork-resume):**
- User device re-seals `K_s` → target machine (no `USK`/`OSK` on daemon) → Task 5.
- `POST /archives/:sessionId/fork { targetMachineId, newSessionId }` → Task 2.
- Daemon download + decrypt + restore + agent resume → Task 3.
- `parentSessionId` lineage → Task 4 (mostly a verify, since T3 reserved the field).
- New session has fresh `K_s'` and own archive → falls out of `startManaged` (Task 3) calling the archiver normally (T3 wiring).

**Placeholder scan:** `claudeProjectHashFor` may need to be exported — the implementer must locate it; do not invent. The Codex rollout filename format is preserved by the regex in `locateCodex`; verify the timestamp prefix is acceptable to Codex's own resume logic (it should be — Codex matches on UUID, not the prefix).

**Type consistency:** `ArchiveForkRequest`, `SessionForkEvent` names used identically across protocol/relay/daemon/client. `newSessionId` collision check covers both live `Session` rows and existing `SessionArchive` rows.

**Halt conditions:** missing `DATABASE_URL` for the relay test; daemon test harness can't construct the forwarder without the live channel (read existing tests for the pattern); no easy way to mock the machine secret in the daemon-side decrypt test (use the daemon's existing key construction pattern).

**Known limitation:** Codex multi-rollout (M3 from T3) — once T5 lands, a fork creates a SINGLE rollout file with all restored bytes. Subsequent in-session continuations could span multiple files (Codex's normal behavior); the archiver's path tracking is single-file. Acceptable for T5; T7 may extend the archiver to follow multi-file sessions.
