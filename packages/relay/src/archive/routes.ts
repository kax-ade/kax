import {
  ArchiveCreateRequest,
  ArchiveKeyWrapPostRequest,
  ArchiveStatusPatch,
  ChunkConfirmRequest,
  ChunkRegisterRequest,
  WorkspaceArchiveSettingsRequest,
  type ArchiveInfo,
} from "@cadre/protocol";
import type { FastifyInstance } from "fastify";
import { readUserPrincipal, sendUnauthorized } from "../app-helpers.js";
import type { RelayAuth } from "../auth.js";
import { canManage, canRead, canWrite, effectiveRole } from "../effective-role.js";
import type { RelayStore, SessionArchiveRow } from "../store.js";
import type { ArchiveStorage } from "./s3.js";

const BAD_REQUEST = { error: "bad request" } as const;
const FORBIDDEN = { error: "forbidden" } as const;
const NOT_FOUND = { error: "not found" } as const;
const ARCHIVE_DISABLED = { error: "archive disabled for workspace" } as const;
const OWNER_NO_RECOVERY = { error: "session owner has no recovery key" } as const;
const STORAGE_UNCONFIGURED = { error: "archive storage not configured" } as const;
const ORG_KEY_REQUIRES_OPK = { error: "org-key mode requires orgRecoveryPublicKey" } as const;

interface Deps {
  store: RelayStore;
  auth: RelayAuth;
  archive?: ArchiveStorage;
}

function toArchiveInfo(row: SessionArchiveRow, ownerUpk: string | null, orgUpk: string | null): ArchiveInfo {
  const out: ArchiveInfo = {
    id: row.id,
    sessionId: row.sessionId,
    workspaceId: row.workspaceId,
    ownerUserId: row.ownerUserId,
    vendor: row.vendor,
    status: row.status,
    chunkCount: row.chunkCount,
    totalBytes: row.totalBytes,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ownerRecoveryPublicKey: ownerUpk,
    orgRecoveryPublicKey: orgUpk,
  };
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
    if (!canManage(role)) return reply.code(403).send(FORBIDDEN);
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
    const { sessionId, workspaceId, ownerUserId, vendor, parentSessionId } = parsed.data;
    const ws = await deps.store.findWorkspace(workspaceId);
    if (ws === null) return reply.code(404).send(NOT_FOUND);
    if (ws.archiveEnabled !== true) return reply.code(403).send(ARCHIVE_DISABLED);
    const role = await effectiveRole(deps.store, principal.id, { workspaceId });
    if (!canWrite(role)) return reply.code(403).send(FORBIDDEN);
    if (principal.id !== ownerUserId && !canManage(role)) return reply.code(403).send(FORBIDDEN);

    const ownerRec = await deps.store.getUserRecoveryKey(ownerUserId);
    if (ownerRec === null) return reply.code(412).send(OWNER_NO_RECOVERY);

    const row = await deps.store.createSessionArchive({ sessionId, workspaceId, ownerUserId, vendor, ...(parentSessionId !== undefined ? { parentSessionId } : {}) });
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
    if (!canWrite(role)) return reply.code(403).send(FORBIDDEN);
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
    if (!canWrite(role)) return reply.code(403).send(FORBIDDEN);
    const objectKey = deps.archive.objectKeyFor({ workspaceId: row.workspaceId, sessionId, keyId: parsed.data.keyId, index: parsed.data.index });
    const chunk = await deps.store.registerArchiveChunk({ archiveId: row.id, index: parsed.data.index, keyId: parsed.data.keyId, objectKey });
    const putUrl = await deps.archive.presignPut(chunk.objectKey);
    return { index: chunk.index, objectKey: chunk.objectKey, putUrl, ttlSeconds: deps.archive.urlTtlSeconds };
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
    if (!canWrite(role)) return reply.code(403).send(FORBIDDEN);
    const chunk = await deps.store.confirmArchiveChunk({ archiveId: row.id, index: chunkIndex, nonce: parsed.data.nonce, size: parsed.data.size });
    if (chunk === null) return reply.code(404).send(NOT_FOUND);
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
    await deps.store.upsertArchiveKeyWrap({ archiveId: row.id, ...parsed.data });
    return { ok: true };
  });
}
