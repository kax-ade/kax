import {
  ArchiveCreateRequest,
  ArchiveForkRequest,
  ArchiveKeyWrapPostRequest,
  ArchiveRotateKeyRequest,
  ArchiveStatusPatch,
  ChunkConfirmRequest,
  ChunkRegisterRequest,
  WorkspaceArchiveSettingsRequest,
  type ArchiveChunkEntry,
  type ArchiveForkResponse,
  type ArchiveInfo,
  type SessionForkEvent,
  type SessionRotateKeyEvent,
  type ArchiveUnwrapMaterial,
  type KeyGrant,
} from "@cadre/protocol";
import type { EventEmitter } from "node:events";
import type { FastifyInstance } from "fastify";
import { readUserPrincipal, sendUnauthorized } from "../app-helpers.js";
import type { RelayAuth } from "../auth.js";
import { canManage, canRead, canWrite, effectiveRole } from "../effective-role.js";
import { isDuplicateIdentity, verifyPresentedLease } from "../fence.js";
import type { RelayStore, SessionArchiveRow, WorkspaceRole } from "../store.js";
import type { ArchiveStorage } from "./s3.js";

const BAD_REQUEST = { error: "bad request" } as const;
const FORBIDDEN = { error: "forbidden" } as const;
const NOT_FOUND = { error: "not found" } as const;
const ARCHIVE_DISABLED = { error: "archive disabled for workspace" } as const;
const KEY_EPOCH_CHANGED = { error: "key epoch changed", code: "key_epoch_changed" } as const;
const IDENTITY_FENCED = { error: "identity fenced", code: "identity_fenced" } as const;
const LEASE_NOT_ESTABLISHED = { error: "writer lease not established", code: "lease_not_established" } as const;
const CHUNK_ALREADY_CONFIRMED = { error: "chunk already confirmed", code: "chunk_already_confirmed" } as const;
const OWNER_NO_RECOVERY = { error: "session owner has no recovery key" } as const;
const STORAGE_UNCONFIGURED = { error: "archive storage not configured" } as const;
const ORG_KEY_REQUIRES_OPK = { error: "org-key mode requires orgRecoveryPublicKey" } as const;
const TARGET_MACHINE_NOT_IN_ARCHIVE_WORKSPACE = { error: "target machine not in archive workspace" } as const;
const NEW_SESSION_ID_ALREADY_IN_USE = { error: "newSessionId already in use" } as const;

interface Deps {
  store: RelayStore;
  auth: RelayAuth;
  archive?: ArchiveStorage;
  shareEvents?: EventEmitter;
  /** F1: operator-visible warning sink for refused writes. */
  log?: (line: string) => void;
  now?: () => number;
}

/**
 * F1: which machine identity owns this archive's write path. `machineId` is persisted on
 * new archives; the live `Session` row is the fallback for archives written before T4.
 */
async function archiveMachineId(store: RelayStore, row: SessionArchiveRow): Promise<string | undefined> {
  if (row.machineId !== undefined) return row.machineId;
  return (await store.findSession(row.sessionId))?.machineId;
}

/**
 * The lease verdict, plus the holder's epoch when one resolved.
 *
 * The epoch is returned rather than re-fetched by the caller on purpose: a second
 * `getMachineFence` could observe a *different* epoch than the one the verdict was decided
 * against, and stamping that torn value into an object key would put the holder's own
 * ciphertext at an address its row does not name. `fenceEpoch` is absent exactly on the two
 * fail-open paths below, where there is no fence to stamp.
 */
type LeaseCheck = { verdict: "allow" | "fenced" | "unestablished"; fenceEpoch?: number };

/**
 * F1 — cross-host writer lease (bundled-daemon design §15).
 *
 * `allow`        — this caller may mutate the archive.
 * `fenced`       — a superseded writer: terminal, the daemon must stop rather than retry.
 * `unestablished`— the caller has not (yet) proven it is the writer: retryable, because the
 *                  usual cause is a daemon whose uplink claim has not landed yet.
 *
 * Two hosts restored from one state dir share a `machineId`, so `04a659f`'s epoch
 * compare-and-set makes them contend rather than corrupt — each rejection sends the loser
 * back to re-seal, and both derive the same `nextIndex`. The lease breaks that: only the
 * current holder writes, and the loser is refused rather than asked to retry.
 *
 * `strict` is for the routes that write archive data and that only a daemon ever calls
 * (chunk register/confirm). There, being the writer must be *proven*: the presented epoch
 * has to equal the mark and the writer id has to be the one that claimed it. Since the
 * mark only ever moves on a machine-authenticated uplink claim, and the writer id is a
 * 128-bit random the relay only ever learns from that claim, a caller holding nothing but
 * the owning user's token cannot write - which is what makes this sound despite the
 * archive routes authenticating as the user.
 *
 * `lenient` is for routes a user device legitimately calls with no lease at all
 * (revocation-driven rotation, re-wraps, marking an archive complete). A presented lease
 * is still enforced there, and a stock daemon always presents one, so a superseded host is
 * fenced on those routes too; a lease whose claim has not landed is treated the same as
 * no lease, because refusing it would abort a resuming archiver outright.
 *
 * This never *raises* the high-water mark: an HTTP caller cannot take the lease by
 * asserting a larger number.
 */
async function checkWriterLease(
  deps: Deps,
  row: SessionArchiveRow,
  presented: { fenceEpoch?: number; writerId?: string },
  mode: "strict" | "lenient",
): Promise<LeaseCheck> {
  const machineId = await archiveMachineId(deps.store, row);
  // Fail open when no machine identity resolves: archives written before T4 persisted no
  // machineId and their session may be long gone. Those keep the pre-F1 behaviour (contend
  // without corrupting) rather than becoming unwritable.
  if (machineId === undefined) return { verdict: "allow" };
  const fence = await deps.store.getMachineFence(machineId);
  if (fence === null) return { verdict: "allow" };
  const now = deps.now?.() ?? Date.now();
  const warn = deps.log ?? ((line: string) => console.warn(line));
  const fenceOut = async (why: string): Promise<LeaseCheck> => {
    const updated = await deps.store.recordMachineFenceConflict(machineId, now);
    warn(
      `[relay] identity-fenced: refused archive write for session=${row.sessionId} machine=${machineId} ` +
      `(${why}; presented epoch=${presented.fenceEpoch ?? "none"}, holder epoch=${fence.fenceEpoch}, ` +
      `conflicts=${updated?.conflictCount ?? "?"}). Only the writer holding this machine's ` +
      `lease may write - check whether its state dir was copied to another host.`,
    );
    return { verdict: "fenced", fenceEpoch: fence.fenceEpoch };
  };
  const notEstablished = (why: string): LeaseCheck => {
    warn(
      `[relay] writer lease not established for session=${row.sessionId} machine=${machineId} ` +
      `(${why}; presented epoch=${presented.fenceEpoch ?? "none"}, holder epoch=${fence.fenceEpoch}). ` +
      `The caller may retry once its uplink has claimed the lease.`,
    );
    return { verdict: "unestablished", fenceEpoch: fence.fenceEpoch };
  };
  const allow = (): LeaseCheck => ({ verdict: "allow", fenceEpoch: fence.fenceEpoch });

  if (presented.fenceEpoch === undefined) {
    if (mode === "lenient" || fence.fenceEpoch === 0) return allow();
    // A daemon that has never reached the relay, or one predating F1. Not evidence of a
    // duplicate identity, so no conflict is recorded.
    return notEstablished("no lease presented");
  }

  const lease = { fenceEpoch: presented.fenceEpoch, ...(presented.writerId !== undefined ? { writerId: presented.writerId } : {}) };
  switch (verifyPresentedLease(fence, lease)) {
    case "stale":
      return await fenceOut("superseded lease");
    case "not-holder":
      return await fenceOut("another process holds this epoch");
    case "ahead":
      // The claim has not reached the relay. Allowing it on the data routes would let a
      // host whose uplink is partitioned write alongside the holder for as long as the
      // partition lasts, which is exactly the contention this feature exists to remove.
      //
      // Unless nothing has ever claimed this identity: then there is no holder to contend
      // with, and refusing would break a daemon whose uplink cannot connect at all (a proxy
      // that blocks websockets, say) even though its archive HTTP works - which used to
      // archive fine. The first successful claim moves the mark off 0 and enforcement
      // starts, at which point such a writer is fenced or refused on its next write.
      if (mode === "strict" && fence.fenceEpoch > 0) return notEstablished("lease not claimed over the uplink yet");
      if (isDuplicateIdentity(fence, lease)) {
        const updated = await deps.store.recordMachineFenceConflict(machineId, now);
        warn(
          `[relay] identity-fenced: machine=${machineId} accepted a control-plane write from a second writer ` +
          `(holder epoch ${fence.fenceEpoch}, presented ${lease.fenceEpoch}, conflicts=${updated?.conflictCount ?? "?"})`,
        );
      }
      return allow();
    case "holder":
      return allow();
  }
}

/** Maps a lease verdict onto its reply, so every route refuses identically. */
function leaseRefusal(verdict: "allow" | "fenced" | "unestablished"): typeof IDENTITY_FENCED | typeof LEASE_NOT_ESTABLISHED | null {
  if (verdict === "fenced") return IDENTITY_FENCED;
  if (verdict === "unestablished") return LEASE_NOT_ESTABLISHED;
  return null;
}

/**
 * Who may write an archive's control plane (register/confirm chunks, patch status).
 *
 * Deliberately narrower than `canWrite`: an ordinary workspace member has no business
 * writing another user's transcript archive, and could otherwise pre-confirm the
 * owner's next chunk index or mark the archive complete, stalling or corrupting it.
 * The daemon authenticates as the owning user, so it is unaffected. Mirrors the
 * owner-or-manager rule the keywraps route already applies.
 */
function canMutateArchive(principalId: string, row: SessionArchiveRow, role: WorkspaceRole | null): boolean {
  return principalId === row.ownerUserId || canManage(role);
}

/**
 * One unwrap per epoch the archive's chunks actually span, so a reader who held the
 * session key across a rotation can open the whole transcript. Emitting a single grant
 * tagged with the current epoch left every earlier chunk undecryptable.
 */
function grantUnwrapsFor(grants: KeyGrant[], sessionId: string, keyIds: number[]): ArchiveUnwrapMaterial[] {
  const wanted = new Set(keyIds);
  return grants
    .filter((grant) => grant.scope === "session" && grant.sessionId === sessionId && wanted.has(grant.keyId ?? 0))
    .sort((a, b) => (a.keyId ?? 0) - (b.keyId ?? 0))
    .map((grant) => ({
      kind: "grant" as const,
      boxed: grant.boxedKey,
      nonce: grant.nonce,
      senderPublicKey: grant.senderPublicKey,
      keyId: grant.keyId ?? 0,
    }));
}

function toArchiveInfo(row: SessionArchiveRow, ownerUpk: string | null, orgUpk: string | null): ArchiveInfo {
  const out: ArchiveInfo = {
    id: row.id,
    sessionId: row.sessionId,
    workspaceId: row.workspaceId,
    ownerUserId: row.ownerUserId,
    vendor: row.vendor,
    status: row.status,
    currentKeyId: row.currentKeyId,
    chunkCount: row.chunkCount,
    totalBytes: row.totalBytes,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ownerRecoveryPublicKey: ownerUpk,
    orgRecoveryPublicKey: orgUpk,
  };
  if (row.machineId !== undefined) out.machineId = row.machineId;
  if (row.parentSessionId !== undefined) out.parentSessionId = row.parentSessionId;
  return out;
}

export async function registerArchiveRoutes(app: FastifyInstance, deps: Deps): Promise<void> {
  app.put("/workspaces/:workspaceId/archive-settings", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const { workspaceId } = request.params as { workspaceId: string };
    const parsed = WorkspaceArchiveSettingsRequest.safeParse(request.body);
    if (!parsed.success) {
      if (parsed.error.issues.some((issue) => issue.message === ORG_KEY_REQUIRES_OPK.error)) {
        return reply.code(400).send(ORG_KEY_REQUIRES_OPK);
      }
      return reply.code(400).send(BAD_REQUEST);
    }
    const role = await effectiveRole(deps.store, principal.id, { workspaceId });
    // 401, where every other handler in this file answers 403/404 (issue #104 item 3). The
    // convention that applies is the *route family*, not the file: this is a `/workspaces/:id*`
    // route, and all ten of the others answer a uniform 401 so a caller with a valid token cannot
    // learn which workspace ids exist. It lives here only because the settings it writes are the
    // archive's, and in the Go port it moves to `cadre-api` with the rest of `/workspaces/*` —
    // at which point the split stops looking like an inconsistency and starts looking like the
    // boundary it is. The archive's own routes keep 403/404; they are addressed by session or
    // chunk id, which the caller already holds.
    if (!canManage(role)) return sendUnauthorized(reply);
    if (parsed.data.archiveEnabled === true && deps.archive === undefined) {
      return reply.code(409).send(STORAGE_UNCONFIGURED);
    }
    const current = await deps.store.findWorkspace(workspaceId);
    if (current === null) return reply.code(404).send(NOT_FOUND);
    const nextRecoveryMode = parsed.data.recoveryMode ?? current.recoveryMode ?? "none";
    const nextOrgRecoveryPublicKey = parsed.data.orgRecoveryPublicKey !== undefined
      ? parsed.data.orgRecoveryPublicKey
      : current.orgRecoveryPublicKey ?? null;
    if (nextRecoveryMode === "org-key" && (typeof nextOrgRecoveryPublicKey !== "string" || nextOrgRecoveryPublicKey.trim().length === 0)) {
      return reply.code(400).send(ORG_KEY_REQUIRES_OPK);
    }
    const ws = await deps.store.updateWorkspaceArchiveSettings({ workspaceId, ...parsed.data });
    if (ws === null) return reply.code(404).send(NOT_FOUND);
    return {
      id: ws.id,
      name: ws.name,
      archiveEnabled: ws.archiveEnabled ?? false,
      archiveRetentionDays: ws.archiveRetentionDays ?? 0,
      recoveryMode: ws.recoveryMode ?? "none",
      orgRecoveryPublicKey: ws.orgRecoveryPublicKey ?? null,
    };
  });

  app.post("/archives", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const parsed = ArchiveCreateRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(BAD_REQUEST);
    const { sessionId, workspaceId, ownerUserId, machineId, vendor, parentSessionId } = parsed.data;
    const ws = await deps.store.findWorkspace(workspaceId);
    if (ws === null) return reply.code(404).send(NOT_FOUND);
    if (ws.archiveEnabled !== true) return reply.code(403).send(ARCHIVE_DISABLED);
    const role = await effectiveRole(deps.store, principal.id, { workspaceId });
    if (!canWrite(role)) return reply.code(403).send(FORBIDDEN);
    if (principal.id !== ownerUserId && !canManage(role)) return reply.code(403).send(FORBIDDEN);

    const ownerRec = await deps.store.getUserRecoveryKey(ownerUserId);
    if (ownerRec === null) return reply.code(412).send(OWNER_NO_RECOVERY);

    const row = await deps.store.createSessionArchive({
      sessionId,
      workspaceId,
      ownerUserId,
      ...(machineId !== undefined ? { machineId } : {}),
      vendor,
      ...(parentSessionId !== undefined ? { parentSessionId } : {}),
    });
    return toArchiveInfo(row, ownerRec.recoveryPublicKey, ws.orgRecoveryPublicKey ?? null);
  });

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
      return reply.code(400).send(TARGET_MACHINE_NOT_IN_ARCHIVE_WORKSPACE);
    }
    const sourceRole = await effectiveRole(deps.store, principal.id, { workspaceId: archive.workspaceId, sessionId });
    if (!canRead(sourceRole)) return reply.code(403).send(FORBIDDEN);
    const targetRole = await effectiveRole(deps.store, principal.id, { workspaceId: targetMachine.workspaceId });
    if (!canWrite(targetRole)) return reply.code(403).send(FORBIDDEN);

    const [collidingSession, collidingArchive] = await Promise.all([
      deps.store.findSession(parsed.data.newSessionId),
      deps.store.findSessionArchive(parsed.data.newSessionId),
    ]);
    if (collidingSession !== null || collidingArchive !== null) {
      return reply.code(409).send(NEW_SESSION_ID_ALREADY_IN_USE);
    }

    const event = {
      type: "session.fork",
      archiveSessionId: sessionId,
      newSessionId: parsed.data.newSessionId,
      parentSessionId: sessionId,
      vendor: archive.vendor,
      cwd: parsed.data.cwd,
      workspaceId: archive.workspaceId,
    } satisfies SessionForkEvent;
    deps.shareEvents?.emit("session.fork", { machineId: targetMachine.id, event });

    return {
      newSessionId: parsed.data.newSessionId,
      archiveId: archive.id,
    } satisfies ArchiveForkResponse;
  });

  app.post("/archives/:sessionId/rotate-key", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const { sessionId } = request.params as { sessionId: string };
    const parsed = ArchiveRotateKeyRequest.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send(BAD_REQUEST);

    const archive = await deps.store.findSessionArchive(sessionId);
    if (archive === null) return reply.code(404).send(NOT_FOUND);

    const role = await effectiveRole(deps.store, principal.id, { workspaceId: archive.workspaceId, sessionId });
    if (principal.id !== archive.ownerUserId && !canManage(role)) return reply.code(403).send(FORBIDDEN);
    // Lenient: a user device rotates on revocation and holds no lease. A daemon always
    // presents one, so a superseded host cannot burn epochs here.
    {
      const refusal = leaseRefusal((await checkWriterLease(deps, archive, parsed.data, "lenient")).verdict);
      if (refusal !== null) return reply.code(409).send(refusal);
    }

    const newKeyId = await deps.store.incrementArchiveKeyId(archive.id, parsed.data.operationId);
    if (newKeyId === null) return reply.code(404).send(NOT_FOUND);

    const event = {
      type: "session.rotate-key",
      sessionId,
      archiveId: archive.id,
      newKeyId,
    } satisfies SessionRotateKeyEvent;

    if (archive.machineId !== undefined) {
      deps.shareEvents?.emit("session.rotate-key", { machineId: archive.machineId, event });
    } else {
      const session = await deps.store.findSession(sessionId);
      if (session !== null) deps.shareEvents?.emit("session.rotate-key", { machineId: session.machineId, event });
    }

    return { newKeyId };
  });

  app.patch("/archives/:sessionId", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const { sessionId } = request.params as { sessionId: string };
    const parsed = ArchiveStatusPatch.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(BAD_REQUEST);
    const row = await deps.store.findSessionArchive(sessionId);
    if (row === null) return reply.code(404).send(NOT_FOUND);
    const ws = await deps.store.findWorkspace(row.workspaceId);
    if (ws?.archiveEnabled !== true) return reply.code(403).send(ARCHIVE_DISABLED);
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: row.workspaceId, sessionId });
    if (!canMutateArchive(principal.id, row, role)) return reply.code(403).send(FORBIDDEN);
    // Lenient: the desktop may complete or fail an archive. A fenced writer marking the
    // archive failed would stall the surviving one, so a presented lease is enforced.
    {
      const refusal = leaseRefusal((await checkWriterLease(deps, row, parsed.data, "lenient")).verdict);
      if (refusal !== null) return reply.code(409).send(refusal);
    }
    const updated = await deps.store.updateSessionArchiveStatus(row.id, parsed.data.status);
    if (updated === null) return reply.code(404).send(NOT_FOUND);
    const ownerRec = await deps.store.getUserRecoveryKey(updated.ownerUserId);
    return toArchiveInfo(updated, ownerRec?.recoveryPublicKey ?? null, ws?.orgRecoveryPublicKey ?? null);
  });

  app.post("/archives/:sessionId/chunks", async (request, reply) => {
    if (deps.archive === undefined) return reply.code(409).send(STORAGE_UNCONFIGURED);
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const { sessionId } = request.params as { sessionId: string };
    const parsed = ChunkRegisterRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(BAD_REQUEST);
    const row = await deps.store.findSessionArchive(sessionId);
    if (row === null) return reply.code(404).send(NOT_FOUND);
    const ws = await deps.store.findWorkspace(row.workspaceId);
    if (ws?.archiveEnabled !== true) return reply.code(403).send(ARCHIVE_DISABLED);
    if (row.status !== "active") return reply.code(409).send(BAD_REQUEST);
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: row.workspaceId, sessionId });
    if (!canMutateArchive(principal.id, row, role)) return reply.code(403).send(FORBIDDEN);
    // Strict: only a daemon registers chunks, so once the identity has been claimed an
    // unfenced registration is a writer that is not the lease holder.
    // The verdict is kept: its epoch is the one the object key is stamped with below.
    const lease = await checkWriterLease(deps, row, parsed.data, "strict");
    const refusal = leaseRefusal(lease.verdict);
    if (refusal !== null) return reply.code(409).send(refusal);
    const keyId = row.currentKeyId;
    // Fast rejection; the authoritative check is inside registerArchiveChunk, which
    // compares the epoch and writes in one transaction so a rotation cannot land
    // between them and stamp this chunk with an epoch that wraps a different key.
    if (parsed.data.expectedKeyId !== undefined && parsed.data.expectedKeyId !== keyId) {
      return reply.code(409).send(KEY_EPOCH_CHANGED);
    }
    // The holder's fence epoch goes into the key, from the same read the lease verdict was
    // decided against. A presigned PUT outlives the lease it was issued under, so without
    // this a superseded writer computed the current holder's key and its late upload
    // replaced the ciphertext the holder's confirmed row points at - refusing that writer's
    // `confirm` does not undo an object write, and the relay never reads ciphertext, so the
    // damage would only surface at restore. No epoch resolves only where the lease check
    // fails open, and there the pre-F1 key shape is kept.
    const objectKey = deps.archive.objectKeyFor({
      workspaceId: row.workspaceId,
      sessionId,
      keyId,
      index: parsed.data.index,
      ...(lease.fenceEpoch !== undefined ? { fenceEpoch: lease.fenceEpoch } : {}),
    });
    const chunk = await deps.store.registerArchiveChunk({
      archiveId: row.id,
      index: parsed.data.index,
      keyId,
      objectKey,
      ...(parsed.data.expectedKeyId !== undefined ? { expectedKeyId: parsed.data.expectedKeyId } : {}),
    });
    if (chunk === null) return reply.code(409).send(KEY_EPOCH_CHANGED);
    // Already-confirmed chunks are immutable, so the store hands the existing row
    // back untouched; re-registering that index would overwrite sealed ciphertext.
    if (chunk.confirmed) return reply.code(409).send(CHUNK_ALREADY_CONFIRMED);
    const putUrl = await deps.archive.presignPut(chunk.objectKey);
    return { index: chunk.index, objectKey: chunk.objectKey, keyId: chunk.keyId, putUrl, ttlSeconds: deps.archive.urlTtlSeconds };
  });

  app.put("/archives/:sessionId/chunks/:index", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const { sessionId, index } = request.params as { sessionId: string; index: string };
    const chunkIndex = Number(index);
    if (Number.isNaN(chunkIndex) || !Number.isInteger(chunkIndex) || chunkIndex < 0) return reply.code(400).send(BAD_REQUEST);
    const parsed = ChunkConfirmRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(BAD_REQUEST);
    const row = await deps.store.findSessionArchive(sessionId);
    if (row === null) return reply.code(404).send(NOT_FOUND);
    const ws = await deps.store.findWorkspace(row.workspaceId);
    if (ws?.archiveEnabled !== true) return reply.code(403).send(ARCHIVE_DISABLED);
    if (row.status !== "active") return reply.code(409).send(BAD_REQUEST);
    const role = await effectiveRole(deps.store, principal.id, { workspaceId: row.workspaceId, sessionId });
    if (!canMutateArchive(principal.id, row, role)) return reply.code(403).send(FORBIDDEN);
    {
      const refusal = leaseRefusal((await checkWriterLease(deps, row, parsed.data, "strict")).verdict);
      if (refusal !== null) return reply.code(409).send(refusal);
    }
    const chunk = await deps.store.confirmArchiveChunk({
      archiveId: row.id,
      index: chunkIndex,
      nonce: parsed.data.nonce,
      size: parsed.data.size,
      ...(parsed.data.expectedKeyId !== undefined ? { expectedKeyId: parsed.data.expectedKeyId } : {}),
    });
    if (chunk === null) return reply.code(404).send(NOT_FOUND);
    // The slot was re-stamped by a later writer, so this confirmation belongs to
    // ciphertext that is no longer referenced.
    if (parsed.data.expectedKeyId !== undefined && chunk.keyId !== parsed.data.expectedKeyId) {
      return reply.code(409).send(KEY_EPOCH_CHANGED);
    }
    return { index: chunk.index, keyId: chunk.keyId, nonce: chunk.nonce, size: chunk.size, confirmed: chunk.confirmed };
  });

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
    if (parsed.data.recipient === "owner" && principal.id !== row.ownerUserId && !canManage(role)) {
      return reply.code(403).send(FORBIDDEN);
    }
    if (parsed.data.recipient === "org" && !canManage(role)) return reply.code(403).send(FORBIDDEN);
    // Lenient: a user device re-wraps after recovery changes. A fenced daemon's wrap would
    // overwrite the surviving writer's wrap for the same epoch, so its lease is enforced.
    {
      const refusal = leaseRefusal((await checkWriterLease(deps, row, parsed.data, "lenient")).verdict);
      if (refusal !== null) return reply.code(409).send(refusal);
    }
    const { fenceEpoch: _fenceEpoch, writerId: _writerId, ...wrap } = parsed.data;
    await deps.store.upsertArchiveKeyWrap({ archiveId: row.id, ...wrap });
    return { ok: true };
  });

  app.get("/archives/:sessionId/contents", async (request, reply) => {
    if (deps.archive === undefined) return reply.code(409).send(STORAGE_UNCONFIGURED);
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    const { sessionId } = request.params as { sessionId: string };
    const row = await deps.store.findSessionArchive(sessionId);
    if (row === null) return reply.code(404).send(NOT_FOUND);
    // Scope includes the source machine so a user shared onto that machine, but not a
    // member of the workspace, still resolves a role. They hold valid session key
    // material via a KeyGrant below, so rejecting them here made that grant unusable.
    const role = await effectiveRole(deps.store, principal.id, {
      workspaceId: row.workspaceId,
      sessionId,
      ...(row.machineId !== undefined ? { machineId: row.machineId } : {}),
    });
    if (!canRead(role)) return reply.code(403).send(FORBIDDEN);
    const query = request.query as { grantMachineId?: string; grantSessionId?: string };
    const grantMachineId = typeof query.grantMachineId === "string" && query.grantMachineId.length > 0
      ? query.grantMachineId
      : undefined;
    const grantSessionId = typeof query.grantSessionId === "string" && query.grantSessionId.length > 0
      ? query.grantSessionId
      : undefined;

    const chunks = (await deps.store.listArchiveChunks(row.id)).filter((chunk) => chunk.confirmed);
    const presigned: ArchiveChunkEntry[] = [];
    for (const chunk of chunks) {
      const getUrl = await deps.archive.presignGet(chunk.objectKey);
      presigned.push({
        index: chunk.index,
        keyId: chunk.keyId,
        nonce: chunk.nonce,
        size: chunk.size,
        getUrl,
      });
    }

    const keyIds = [...new Set(chunks.map((chunk) => chunk.keyId))].sort((a, b) => a - b);
    const unwraps: ArchiveUnwrapMaterial[] = [];
    if (grantMachineId !== undefined && grantSessionId !== undefined) {
      unwraps.push(...grantUnwrapsFor(await deps.store.listKeyGrants(grantMachineId, principal.id), grantSessionId, keyIds));
    }
    if (unwraps.length === 0 && principal.id === row.ownerUserId) {
      for (const keyId of keyIds) {
        const ownerWrap = await deps.store.findArchiveKeyWrap(row.id, "owner", keyId);
        if (ownerWrap === null) continue;
        unwraps.push({
          kind: "owner",
          boxed: ownerWrap.boxed,
          nonce: ownerWrap.nonce,
          senderPublicKey: ownerWrap.senderPublicKey,
          keyId: ownerWrap.keyId,
        });
      }
    }
    if (unwraps.length === 0) {
      let machineId = row.machineId;
      if (machineId === undefined) {
        // Legacy archives may predate persisted archive.machineId; keep the fallback,
        // but new archives must not depend on live Session rows per spec §9.1.
        machineId = (await deps.store.findSession(sessionId))?.machineId;
      }
      if (machineId !== undefined) {
        unwraps.push(...grantUnwrapsFor(await deps.store.listKeyGrants(machineId, principal.id), sessionId, keyIds));
      }
    }

    const ownerRec = await deps.store.getUserRecoveryKey(row.ownerUserId);
    const ws = await deps.store.findWorkspace(row.workspaceId);

    // Mechanism C: a workspace manager holding the reconstructed org secret can read any
    // archive whose chunks carry org wraps. Without this the org wraps the daemon writes
    // were never handed back, so org recovery could be provisioned but never used.
    //
    // Deliberately not gated on unwraps being empty - an admin who owns the archive but
    // has lost their USK still needs the org material, and their owner wraps would
    // otherwise crowd it out - nor on the workspace's *current* recovery mode, since
    // archives written while org-key was active keep their wraps and break-glass has to
    // keep working after the mode changes.
    if (canManage(role)) {
      for (const keyId of keyIds) {
        const orgWrap = await deps.store.findArchiveKeyWrap(row.id, "org", keyId);
        if (orgWrap === null) continue;
        unwraps.push({
          kind: "org",
          boxed: orgWrap.boxed,
          nonce: orgWrap.nonce,
          senderPublicKey: orgWrap.senderPublicKey,
          keyId: orgWrap.keyId,
        });
      }
    }

    const archive = toArchiveInfo(row, ownerRec?.recoveryPublicKey ?? null, ws?.orgRecoveryPublicKey ?? null);
    return { archive, chunks: presigned, unwraps, urlTtlSeconds: deps.archive.urlTtlSeconds };
  });
}
