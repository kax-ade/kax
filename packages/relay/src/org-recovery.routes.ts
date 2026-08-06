import type { FastifyInstance } from "fastify";
import { OrgRecoveryProvisionRequest, type OrgRecoveryShareInfo } from "@cadre/protocol";
import type { RelayAuth } from "./auth.js";
import { readUserPrincipal, sendUnauthorized } from "./app-helpers.js";
import { canManage, effectiveRole } from "./effective-role.js";
import type { OrgRecoveryShareRow, RelayStore } from "./store.js";

type Deps = {
  auth: RelayAuth;
  store: RelayStore;
};

const BAD_REQUEST = { error: "bad request" } as const;
const FORBIDDEN = { error: "forbidden" } as const;
const NOT_FOUND = { error: "not found" } as const;

function toOrgRecoveryShareInfo(row: OrgRecoveryShareRow): OrgRecoveryShareInfo {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ...(row.orgRecoveryPublicKey !== undefined ? { orgRecoveryPublicKey: row.orgRecoveryPublicKey } : {}),
    adminDeviceId: row.adminDeviceId,
    threshold: row.threshold,
    totalShares: row.totalShares,
    sealedShare: row.sealedShare,
    nonce: row.nonce,
    senderPublicKey: row.senderPublicKey,
  };
}

async function requireAdmin(deps: Deps, userId: string, workspaceId: string): Promise<boolean> {
  return canManage(await effectiveRole(deps.store, userId, { workspaceId }));
}

export async function registerOrgRecoveryRoutes(app: FastifyInstance, deps: Deps): Promise<void> {
  app.post("/workspaces/:id/org-recovery", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);

    const { id } = request.params as { id: string };
    if (!(await requireAdmin(deps, principal.id, id))) return reply.code(403).send(FORBIDDEN);

    const parsed = OrgRecoveryProvisionRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(BAD_REQUEST);
    if (parsed.data.threshold > parsed.data.totalShares || parsed.data.shares.length !== parsed.data.totalShares) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const result = await deps.store.provisionOrgRecovery({
      workspaceId: id,
      orgRecoveryPublicKey: parsed.data.orgRecoveryPublicKey,
      shares: parsed.data.shares.map((share) => ({
        adminDeviceId: share.adminDeviceId,
        threshold: parsed.data.threshold,
        totalShares: parsed.data.totalShares,
        sealedShare: share.sealedShare,
        nonce: share.nonce,
        senderPublicKey: share.senderPublicKey,
      })),
    });
    if (result === null) return reply.code(404).send(NOT_FOUND);
    return { ok: true };
  });

  app.get("/workspaces/:id/org-recovery/shares", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);

    const { id } = request.params as { id: string };
    if (!(await requireAdmin(deps, principal.id, id))) return reply.code(403).send(FORBIDDEN);
    return (await deps.store.listOrgRecoveryShares(id)).map(toOrgRecoveryShareInfo);
  });

  app.get("/workspaces/:id/org-recovery/shares/me", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);

    const { id } = request.params as { id: string };
    if (!(await requireAdmin(deps, principal.id, id))) return reply.code(403).send(FORBIDDEN);
    const callerDeviceIds = new Set((await deps.store.listDevices(principal.id)).map((device) => device.id));
    const shares = (await deps.store.listOrgRecoveryShares(id))
      .filter((share) => callerDeviceIds.has(share.adminDeviceId))
      .map(toOrgRecoveryShareInfo);
    if (shares.length === 0) return reply.code(404).send(NOT_FOUND);
    return shares;
  });

  app.delete("/workspaces/:id/org-recovery", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);

    const { id } = request.params as { id: string };
    if (!(await requireAdmin(deps, principal.id, id))) return reply.code(403).send(FORBIDDEN);
    // Existing archives' "org" key wraps are not rewritten here; T7 handles rotation/rekeying.
    const workspace = await deps.store.clearOrgRecovery(id);
    if (workspace === null) return reply.code(404).send(NOT_FOUND);
    return { ok: true };
  });
}
