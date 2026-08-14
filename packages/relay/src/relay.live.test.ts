// Live integration: requires a real Postgres (DATABASE_URL) — e.g.
//   docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d postgres
//   CADRE_LIVE_RELAY=1 DATABASE_URL=postgresql://cadre:<pw>@localhost:5432/cadre pnpm --filter cadre-relay test:live
import { PrismaClient } from "@prisma/client";
import { Server } from "socket.io";
import { io as ioc } from "socket.io-client";
import nacl from "tweetnacl";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MachineAdvertisements } from "./advertisements.js";
import { buildApp } from "./app.js";
import { InMemoryPresenceTracker } from "./presence.js";
import { RelayAuth } from "./auth.js";
import { b64, b64decode } from "./crypto.js";
import { attachLive } from "./live.js";
import { PrismaRelayStore } from "./store-prisma.js";
import { resolveTestDatabase } from "./test-database.js";

// The explicit CADRE_LIVE_RELAY opt-in is not enough on its own: it says "I want the live
// suite", not "this database is disposable". resolveTestDatabase supplies the second half.
const LIVE_DB = resolveTestDatabase();
const RUN = process.env.CADRE_LIVE_RELAY === "1" && LIVE_DB.url !== undefined;

describe.skipIf(!RUN)("relay live (Postgres)", () => {
  const SECRET = new TextEncoder().encode("live-test-secret-32-plus-chars-long!!");
  const adminKp = nacl.sign.keyPair();
  const machineKp = nacl.sign.keyPair();
  let prisma: PrismaClient;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let port: number;

  beforeAll(async () => {
    prisma = new PrismaClient();
    // isolated run: wipe relay tables (the compose Postgres is dedicated to this stack)
    await prisma.$executeRawUnsafe(`TRUNCATE TABLE "AuthKey", "WorkspaceInvite", "WorkspaceProjectMember", "WorkspaceProject", "WorkspaceMember", "Workspace", "Session", "Invite", "Machine", "RefreshToken", "EmailVerification", "Device", "User" RESTART IDENTITY CASCADE;`);
    const store = new PrismaRelayStore(prisma);
    const auth = new RelayAuth(SECRET);
    const online = new Set<string>();
    const advertisements: MachineAdvertisements = new Map();
  app = await buildApp({
    presence: new InMemoryPresenceTracker(),
      store, auth, online, advertisements,
      bootstrapAdminPublicKey: b64(adminKp.publicKey), inviteTtlMs: 900_000,
    });
    await app.ready();
    const io = new Server(app.server);
    attachLive(io, { store, auth, online, advertisements, presence: new InMemoryPresenceTracker() });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    port = address.port;
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
  });

  async function authToken(kp: nacl.SignKeyPair): Promise<string> {
    const ch = (await fetch(`http://127.0.0.1:${port}/auth/challenge`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicKey: b64(kp.publicKey) }),
    }).then((r) => r.json())) as { challengeId: string; nonce: string };
    const signature = b64(nacl.sign.detached(b64decode(ch.nonce), kp.secretKey));
    const v = await fetch(`http://127.0.0.1:${port}/auth/verify`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ challengeId: ch.challengeId, signature }),
    });
    expect(v.status).toBe(200);
    return ((await v.json()) as { token: string }).token;
  }

  it("runs the full loop: bootstrap → invite → pair → uplink → registry visible", async () => {
    const adminToken = await authToken(adminKp);
    const workspace = await fetch(`http://127.0.0.1:${port}/workspaces`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ name: "Core" }),
    });
    expect(workspace.status).toBe(200);
    const { workspaceId } = (await workspace.json()) as { workspaceId: string };
    const key = await fetch(`http://127.0.0.1:${port}/workspaces/${workspaceId}/auth-keys`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ name: "Live box", role: "member", maxUses: 1 }),
    });
    expect(key.status).toBe(200);
    const { authKey } = (await key.json()) as { authKey: string };
    const enroll = await fetch(`http://127.0.0.1:${port}/enroll/machine`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ authKey, publicKey: b64(machineKp.publicKey), name: "live-box" }),
    });
    expect(enroll.status).toBe(200);
    const { machineId } = (await enroll.json()) as { machineId: string };

    const machineToken = await authToken(machineKp);
    const client = ioc(`http://127.0.0.1:${port}`, { auth: { token: adminToken }, transports: ["websocket"] });
    await new Promise<void>((resolve) => client.once("connect", () => resolve()));
    const sawUpsert = new Promise<{ type: string }>((resolve) => {
      client.on("registry", (ev: { type: string }) => {
        if (ev.type === "registry.session.upsert") resolve(ev);
      });
    });
    const machine = ioc(`http://127.0.0.1:${port}`, { auth: { token: machineToken }, transports: ["websocket"] });
    await new Promise<void>((resolve) => machine.once("connect", () => resolve()));
    machine.emit("uplink", {
      type: "uplink.hello",
      sessions: [{
        sessionId: "live-s-1", machineId, state: "alive" as const, status: "running",
        encryptedMeta: "blob", updatedAt: new Date().toISOString(),
      }],
    });
    expect((await sawUpsert).type).toBe("registry.session.upsert");

    const sessions = (await fetch(`http://127.0.0.1:${port}/machines/${machineId}/sessions`, {
      headers: { authorization: `Bearer ${adminToken}` },
    }).then((r) => r.json())) as { sessionId: string }[];
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.sessionId).toBe("live-s-1");

    client.disconnect();
    machine.disconnect();
  }, 30_000);
});
