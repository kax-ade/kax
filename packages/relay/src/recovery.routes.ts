import type { FastifyInstance } from "fastify";
import { RecoveryShareProvisionRequest, type RecoveryShareInfo } from "@cadre/protocol";
import type { RelayAuth } from "./auth.js";
import { readUserPrincipal, sendUnauthorized } from "./app-helpers.js";
import type { RecoveryShareRow, RelayStore } from "./store.js";

type Deps = {
  auth: RelayAuth;
  store: RelayStore;
};

const BAD_REQUEST = { error: "bad request" } as const;
const FORBIDDEN = { error: "forbidden" } as const;
const NOT_FOUND = { error: "not found" } as const;

function toRecoveryShareInfo(row: RecoveryShareRow): RecoveryShareInfo {
  return {
    id: row.id,
    userId: row.userId,
    guardianDeviceId: row.guardianDeviceId,
    threshold: row.threshold,
    totalShares: row.totalShares,
    sealedShare: row.sealedShare,
    nonce: row.nonce,
    senderPublicKey: row.senderPublicKey,
  };
}

export async function registerRecoveryShareRoutes(app: FastifyInstance, deps: Deps): Promise<void> {
  app.post("/auth/recovery/shares", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);

    const parsed = RecoveryShareProvisionRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send(BAD_REQUEST);
    if (parsed.data.userId !== principal.id) return reply.code(403).send(FORBIDDEN);
    if (parsed.data.threshold > parsed.data.totalShares || parsed.data.shares.length !== parsed.data.totalShares) {
      return reply.code(400).send(BAD_REQUEST);
    }

    await deps.store.replaceRecoveryShares(
      principal.id,
      parsed.data.shares.map((share) => ({
        guardianDeviceId: share.guardianDeviceId,
        threshold: parsed.data.threshold,
        totalShares: parsed.data.totalShares,
        sealedShare: share.sealedShare,
        nonce: share.nonce,
        senderPublicKey: share.senderPublicKey,
      })),
    );
    return { ok: true };
  });

  app.get("/auth/recovery/shares", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    return (await deps.store.listRecoveryShares(principal.id)).map(toRecoveryShareInfo);
  });

  app.get("/auth/recovery/shares/:userId", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);

    const { userId } = request.params as { userId: string };
    const callerDeviceIds = new Set((await deps.store.listDevices(principal.id)).map((device) => device.id));
    const shares = (await deps.store.listRecoveryShares(userId))
      .filter((share) => callerDeviceIds.has(share.guardianDeviceId))
      .map(toRecoveryShareInfo);
    if (shares.length === 0) return reply.code(404).send(NOT_FOUND);
    return shares;
  });

  app.delete("/auth/recovery/shares", async (request, reply) => {
    const principal = await readUserPrincipal(request, deps.auth);
    if (principal === null) return sendUnauthorized(reply);
    await deps.store.replaceRecoveryShares(principal.id, []);
    return { ok: true };
  });
}
