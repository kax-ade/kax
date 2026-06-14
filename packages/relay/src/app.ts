import rateLimit from "@fastify/rate-limit";
import type { EventEmitter } from "node:events";
import {
  AuthChallengeRequest,
  AuthVerifyRequest,
  EnrollMachineRequest,
  EnrollUserRequest,
  InviteCreateRequest,
  ShareCreateRequest,
  type IceServer,
  type IceServersResponse,
  type MachineShareInfo,
} from "@cadre/protocol";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { Principal, RelayAuth } from "./auth.js";
import type { RelayStore } from "./store.js";
import type { PresenceTracker } from "./presence.js";
import { turnCredential } from "./turn.js";

export interface AppDeps {
  presence: PresenceTracker;
  store: RelayStore;
  /** 3R: app emits "share" (MachineShareInfo) here; the live layer forwards to the machine uplink. */
  shareEvents?: EventEmitter;
  auth: RelayAuth;
  /** machineIds currently connected via the live layer (Task 5 maintains it). */
  online: Set<string>;
  /** machineId -> online-advertised agent vendors, maintained by the live layer. */
  capabilities: Map<string, import("@cadre/protocol").Vendor[]>;
  bootstrapAdminPublicKey?: string;
  inviteTtlMs: number;
  /** 4a: ICE/TURN config for GET /ice-servers. Absent or partial -> STUN-only / empty. */
  iceConfig?: {
    stunUrl?: string;
    turnUrl?: string;
    turnTlsUrl?: string;
    turnSecret?: string;
    turnTtlSeconds?: number;
  };
}

const BAD_REQUEST = { error: "bad request" } as const;
const FORBIDDEN = { error: "forbidden" } as const;
const INVALID_INVITE = { error: "invalid invite" } as const;
const KEY_ALREADY_ENROLLED = { error: "key already enrolled" } as const;
const UNAUTHORIZED = { error: "unauthorized" } as const;

function sendUnauthorized(reply: FastifyReply) {
  return reply.code(401).send(UNAUTHORIZED);
}

async function readBearerPrincipal(request: FastifyRequest, auth: RelayAuth): Promise<Principal | null> {
  const header = request.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) {
    return null;
  }

  const token = header.slice("Bearer ".length).trim();
  if (token.length === 0) {
    return null;
  }

  return auth.checkToken(token);
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });

  await app.register(rateLimit, { max: 100, timeWindow: "1 minute" });

  if (deps.bootstrapAdminPublicKey) {
    await deps.store.bootstrapAdmin(deps.bootstrapAdminPublicKey, "admin");
  }

  app.post("/auth/challenge", async (request, reply) => {
    const parsed = AuthChallengeRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    return deps.auth.createChallenge(parsed.data.publicKey);
  });

  app.post("/auth/verify", async (request, reply) => {
    const parsed = AuthVerifyRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const publicKey = await deps.auth.verifyChallenge(parsed.data.challengeId, parsed.data.signature);
    if (publicKey === null) {
      return sendUnauthorized(reply);
    }

    const user = await deps.store.findUserByPublicKey(publicKey);
    if (user !== null) {
      const principal: Principal = { kind: "user", id: user.id };
      return { token: await deps.auth.issueToken(principal), principal };
    }

    const machine = await deps.store.findMachineByPublicKey(publicKey);
    if (machine !== null) {
      const principal: Principal = { kind: "machine", id: machine.id };
      return { token: await deps.auth.issueToken(principal), principal };
    }

    return sendUnauthorized(reply);
  });

  app.post("/invites", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    if (principal === null || principal.kind !== "user") {
      return sendUnauthorized(reply);
    }

    const parsed = InviteCreateRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    if (parsed.data.kind === "user" && !(await deps.store.isAdmin(principal.id))) {
      return reply.code(403).send(FORBIDDEN);
    }

    const invite = await deps.store.createInvite(parsed.data.kind, principal.id, Date.now() + deps.inviteTtlMs);
    return {
      code: invite.code,
      kind: invite.kind,
      expiresAt: new Date(invite.expiresAt).toISOString(),
    };
  });

  app.post("/enroll/user", async (request, reply) => {
    const parsed = EnrollUserRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const invite = await deps.store.consumeInvite(parsed.data.code, "user", Date.now());
    if (invite === null) {
      return reply.code(400).send(INVALID_INVITE);
    }

    const existing = await deps.store.findUserByPublicKey(parsed.data.publicKey);
    if (existing !== null) {
      return reply.code(409).send(KEY_ALREADY_ENROLLED);
    }

    const user = await deps.store.createUser(parsed.data.publicKey, parsed.data.displayName);
    return { userId: user.id };
  });

  app.post("/enroll/machine", async (request, reply) => {
    const parsed = EnrollMachineRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send(BAD_REQUEST);
    }

    const invite = await deps.store.consumeInvite(parsed.data.code, "machine", Date.now());
    if (invite === null) {
      return reply.code(400).send(INVALID_INVITE);
    }

    const existing = await deps.store.findMachineByPublicKey(parsed.data.publicKey);
    if (existing !== null) {
      return reply.code(409).send(KEY_ALREADY_ENROLLED);
    }

    const machine = await deps.store.createMachine(parsed.data.publicKey, parsed.data.name, invite.createdByUserId);
    return { machineId: machine.id, ownerUserId: machine.ownerUserId };
  });

  app.get("/machines", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const machines = await deps.store.listMachines();
    return machines.map((machine) => ({
      machineId: machine.id,
      name: machine.name,
      online: deps.online.has(machine.id),
      lastSeenAt: new Date(machine.lastSeenAt).toISOString(),
      capabilities: deps.capabilities.get(machine.id) ?? [],
    }));
  });

  app.get("/machines/:id/sessions", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }

    const { id } = request.params as { id: string };
    return deps.store.listSessions(id);
  });

  app.get("/machines/:id/keys", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    if (!principal || principal.kind !== "user") return sendUnauthorized(reply);
    const { id } = request.params as { id: string };
    const machine = await deps.store.findMachine(id);
    // uniform 401 — no machine/ownership enumeration (3R: sharees may fetch their grants)
    const allowed = machine !== null &&
      (machine.ownerUserId === principal.id || (await deps.store.findShare(machine.id, principal.id)) !== null);
    if (!machine || !allowed) return sendUnauthorized(reply);
    return await deps.store.listKeyGrants(id, principal.id);
  });

  app.get("/machines/:id/owner", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    const { id } = request.params as { id: string };
    const machine = await deps.store.findMachine(id);
    const allowed =
      machine !== null &&
      ((principal?.kind === "machine" && principal.id === id) ||
        (principal?.kind === "user" && principal.id === machine.ownerUserId));
    if (!machine || !allowed) return sendUnauthorized(reply);
    const owner = await deps.store.findUserById(machine.ownerUserId);
    if (!owner) return sendUnauthorized(reply);
    return { userId: owner.id, publicKey: owner.publicKey, displayName: owner.displayName };
  });

  app.get("/users", async (request, reply) => {
    const principal = await readBearerPrincipal(request, deps.auth);
    if (principal === null) {
      return sendUnauthorized(reply);
    }
    const [users, online] = await Promise.all([deps.store.listUsers(), deps.presence.listOnline()]);
    const onlineSet = new Set(online);
    return users.map((user) => ({ userId: user.id, displayName: user.displayName, online: onlineSet.has(user.id) }));
  });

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
    if (sharee.id === machine.ownerUserId) return reply.code(400).send(BAD_REQUEST); // self-share would downgrade the owner
    const share = await deps.store.upsertShare(machine.id, sharee.id, parsed.data.role);
    deps.shareEvents?.emit("share", {
      machineId: share.machineId, userId: share.userId, role: share.role,
      publicKey: sharee.publicKey, displayName: sharee.displayName,
    } satisfies MachineShareInfo);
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

  return app;
}
