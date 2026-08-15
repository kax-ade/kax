import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "socket.io";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AsyncEventQueue, FakeAdapter } from "@cadre/adapter";
import { generateSigningKeyPair } from "@cadre/crypto";
import type { DaemonEventMsg, SessionSummary, Vendor } from "@cadre/protocol";
import { MultiMachineTransport, RelayTransportClient, relayAuthenticate } from "@cadre/transport";
import { AdapterRegistry, RelayForwarder, SessionKeyStore, SessionManager } from "cadred";
import { attachLive, attachRawWebSocketIngress, buildApp, InMemoryPresenceTracker, InMemoryRelayStore, RelayAuth } from "cadre-relay";
import type { MachineAdvertisements } from "cadre-relay";
import { resolveSessionMachine } from "./fanout.js";
import { runEnrollMachine } from "./pair.js";
import { mintMachineAuthKey } from "./e2e-helpers.js";
import { runSession } from "./session-client.js";

const SECRET = new TextEncoder().encode("e2e-test-secret-32-plus-chars-long!!");

interface MachineHarness {
  machineId: string;
  manager: SessionManager;
  forwarder: RelayForwarder;
  fake: FakeAdapter;
}

describe("multi-machine relay e2e (5b fan-out)", () => {
  const adminKp = generateSigningKeyPair();
  let app: Awaited<ReturnType<typeof buildApp>>;
  let io: Server;
  let relayUrl: string;
  let store: InMemoryRelayStore;
  let online: Set<string>;
  let adminToken: string;
  let adminUserId: string;
  let transport: MultiMachineTransport;
  const machines: MachineHarness[] = [];

  // One unlimited-use auth key enrols every machine in this suite, where the
  // retired invite flow needed a fresh single-use code per machine.
  let machineAuthKey: string | undefined;
  const authKeyForMachines = async (): Promise<string> => {
    machineAuthKey ??= await mintMachineAuthKey(relayUrl, adminToken, { workspaceName: "5b" });
    return machineAuthKey;
  };

  const fetchGrants = async (machineId: string): Promise<Array<{ scope: string; sessionId?: string }>> => {
    const res = await fetch(`${relayUrl}/machines/${machineId}/keys`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    if (!res.ok) return [];
    return (await res.json()) as Array<{ scope: string; sessionId?: string }>;
  };

  const makeMachine = async (name: string): Promise<MachineHarness> => {
    const dir = mkdtempSync(join(tmpdir(), `cadre-5b-${name}-`));
    const paired = await runEnrollMachine({ relayUrl, authKey: await authKeyForMachines(), name, configDir: dir });
    const relayConfig = JSON.parse(readFileSync(paired.configPath, "utf8")) as {
      bindingId: string;
      publicKey: string;
      secretKey: string;
    };

    // `keepOpen`: these drive real sends. A conversation whose agent has exited is `dead`, and
    // writing to a dead one awakens it rather than delivering - a different path, tested in the
    // daemon where it belongs.
    const fake = new FakeAdapter({ scripted: [], keepOpen: true });
    const registry = new AdapterRegistry();
    registry.register(fake);
    const manager = new SessionManager({ registry });
    const forwarder = new RelayForwarder({
      relayUrl,
      machineId: paired.machineId,
      bindingId: relayConfig.bindingId,
      publicKey: relayConfig.publicKey,
      secretKey: relayConfig.secretKey,
      listSessions: () => manager.listSessionSummariesFor(relayConfig.bindingId),
      onEvent: (cb) => manager.onEvent(cb),
      handle: (command, ctx) => manager.handle(command, ctx),
      setDefaultRole: (userId, role) => manager.setDefaultRole(userId, role),
      capabilities: (): Vendor[] => ["claude"],
      sessionKeyStore: new SessionKeyStore(),
      // Tests must not write to the developer's real ~/.cadre: the default claim bumps a persistent
      // counter in the state dir. A fixed lease exercises the same fencing path with no side effect.
      claimWriterLease: async () => ({ fenceEpoch: 1, writerId: 'w-cli-e2e' }),
    });
    await forwarder.start();
    await vi.waitFor(() => expect(online.has(paired.machineId)).toBe(true), { timeout: 5_000 });
    await vi.waitFor(async () => {
      expect((await fetchGrants(paired.machineId)).some((grant) => grant.scope === "machine")).toBe(true);
    }, { timeout: 5_000 });
    return { machineId: paired.machineId, manager, forwarder, fake };
  };

  beforeAll(async () => {
    store = new InMemoryRelayStore();
    const auth = new RelayAuth(SECRET);
    online = new Set();
    const advertisements: MachineAdvertisements = new Map();
    const presence = new InMemoryPresenceTracker();
    app = await buildApp({
      store,
      auth,
      online,
      advertisements,
      presence,
      bootstrapAdminPublicKey: adminKp.publicKey,
      inviteTtlMs: 900_000,
    });
    await app.ready();
    io = new Server(app.server);
    const runtime = attachLive(io, { store, auth, online, advertisements, presence });
    // The clients speak `docs/relay-ws-protocol.md`, not socket.io. The socket.io ingress stays
    // attached so this fixture still proves the two share one authorization core.
    attachRawWebSocketIngress(runtime, { server: app.server });
    await app.listen({ host: "127.0.0.1", port: 0 });
    relayUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;

    adminToken = await relayAuthenticate(relayUrl, adminKp.publicKey, adminKp.secretKey);
    adminUserId = (await store.findUserByPublicKey(adminKp.publicKey))!.id;
    machines.push(await makeMachine("alpha"));
    machines.push(await makeMachine("beta"));

    transport = new MultiMachineTransport({
      relayUrl,
      identity: { userId: adminUserId, publicKey: adminKp.publicKey, secretKey: adminKp.secretKey },
      clientHello: { userId: adminUserId, name: "Admin" },
    });
  }, 30_000);

  afterAll(async () => {
    await transport?.close();
    for (const machine of machines) {
      machine.forwarder.stop();
      await machine.manager.stopAll();
    }
    io?.close();
    await app?.close();
  });

  it("merges rosters, routes commands to the owning machine, and prunes removed machines", async () => {
    const [machineA, machineB] = machines;
    const events: DaemonEventMsg[] = [];
    const unsubscribe = transport.onEvent((event) => events.push(event));
    try {
      await transport.addMachine(machineA!.machineId);
      await transport.addMachine(machineB!.machineId);
      expect(new Set(transport.connectedMachines())).toEqual(new Set([machineA!.machineId, machineB!.machineId]));

      transport.send({ type: "session.spawn", machineId: machineA!.machineId, vendor: "claude", cwd: "C:/alpha", args: { adapterId: "fake" } });
      transport.send({ type: "session.spawn", machineId: machineB!.machineId, vendor: "claude", cwd: "C:/beta", args: { adapterId: "fake" } });
      await vi.waitFor(() => expect(machineA!.manager.listSessionSummaries()).toHaveLength(1), { timeout: 10_000 });
      await vi.waitFor(() => expect(machineB!.manager.listSessionSummaries()).toHaveLength(1), { timeout: 10_000 });

      const sessionA = machineA!.manager.listSessionSummaries()[0]!;
      const sessionB = machineB!.manager.listSessionSummaries()[0]!;
      await vi.waitFor(async () => {
        expect((await fetchGrants(machineA!.machineId)).some((grant) => grant.scope === "session" && grant.sessionId === sessionA.sessionId)).toBe(true);
        expect((await fetchGrants(machineB!.machineId)).some((grant) => grant.scope === "session" && grant.sessionId === sessionB.sessionId)).toBe(true);
      }, { timeout: 10_000 });

      const psTransport = new MultiMachineTransport({
        relayUrl,
        identity: { userId: adminUserId, publicKey: adminKp.publicKey, secretKey: adminKp.secretKey },
        clientHello: { userId: adminUserId, name: "Admin" },
      });
      const psEvents: DaemonEventMsg[] = [];
      const unsubscribePs = psTransport.onEvent((event) => psEvents.push(event));
      try {
        await psTransport.connect();
        await psTransport.addMachine(machineA!.machineId);
        await psTransport.addMachine(machineB!.machineId);
        await vi.waitFor(() => {
          const union = listedSessions(psEvents);
          expect(union.get(sessionA.sessionId)?.machineId).toBe(machineA!.machineId);
          expect(union.get(sessionB.sessionId)?.machineId).toBe(machineB!.machineId);
        }, { timeout: 10_000 });
      } finally {
        unsubscribePs();
        await psTransport.close();
      }

      let resolvedMachine: string | null = null;
      await vi.waitFor(async () => {
        resolvedMachine = await resolveSessionMachine(relayUrl, adminToken, sessionB.sessionId);
        expect(resolvedMachine).toBe(machineB!.machineId);
      }, { timeout: 10_000 });

      const attachInput = new AsyncEventQueue<string>();
      const attachClient = new RelayTransportClient({
        relayUrl,
        machineId: resolvedMachine!,
        identity: { userId: adminUserId, publicKey: adminKp.publicKey, secretKey: adminKp.secretKey },
      });
      const attachText = "hello beta via runSession attach";
      const attachRun = runSession({
        client: attachClient,
        start: { mode: "attach", sessionId: sessionB.sessionId },
        permissions: "deny",
        userId: adminUserId,
        name: "Admin",
        lock: false,
        stdout: () => {},
        stderr: () => {},
        input: attachInput,
      });
      try {
        await vi.waitFor(() => {
          if (!machineB!.fake.sent.includes(attachText)) attachInput.push(attachText);
          expect(machineB!.fake.sent).toContain(attachText);
        }, { timeout: 10_000 });
        expect(machineA!.fake.sent).not.toContain(attachText);
      } finally {
        attachInput.close();
        await attachRun;
      }

      transport.send({ type: "session.list" });
      await vi.waitFor(() => {
        const union = listedSessions(events);
        expect(union.get(sessionA.sessionId)?.machineId).toBe(machineA!.machineId);
        expect(union.get(sessionB.sessionId)?.machineId).toBe(machineB!.machineId);
      }, { timeout: 10_000 });

      await vi.waitFor(() => {
        transport.send({ type: "session.attach", sessionId: sessionB.sessionId, fromSeq: 0 });
        transport.send({
          type: "session.input",
          sessionId: sessionB.sessionId,
          userId: adminUserId,
          text: "hello beta",
          clientMsgId: "msg-beta",
        });
        expect(machineB!.fake.sent).toContain("hello beta");
      }, { timeout: 10_000 });
      expect(machineA!.fake.sent).not.toContain("hello beta");
      await vi.waitFor(() => {
        expect(events.some((event) =>
          event.type === "session.event" &&
          event.sessionId === sessionB.sessionId &&
          event.event.kind === "user_message" &&
          (event.event.data as { text?: string }).text === "hello beta",
        )).toBe(true);
      }, { timeout: 10_000 });

      transport.removeMachine(machineA!.machineId);
      expect(transport.connectedMachines()).toEqual([machineB!.machineId]);
      transport.send({
        type: "session.input",
        sessionId: sessionA.sessionId,
        userId: adminUserId,
        text: "dropped alpha route",
        clientMsgId: "msg-alpha-dropped",
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(machineA!.fake.sent).not.toContain("dropped alpha route");

      const before = events.length;
      machineA!.manager.handle({
        type: "session.input",
        sessionId: sessionA.sessionId,
        userId: adminUserId,
        text: "direct alpha after remove",
        clientMsgId: "msg-alpha-direct",
      }, { connectionId: "direct-alpha", identity: { userId: adminUserId, name: "Admin" }, reply: () => {} });
      await vi.waitFor(() => expect(machineA!.fake.sent).toContain("direct alpha after remove"), { timeout: 5_000 });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(events.slice(before).some((event) => "sessionId" in event && event.sessionId === sessionA.sessionId)).toBe(false);
    } finally {
      unsubscribe();
    }
  }, 40_000);
});

function listedSessions(events: DaemonEventMsg[]): Map<string, SessionSummary> {
  const sessions = new Map<string, SessionSummary>();
  for (const event of events) {
    if (event.type !== "session.list.result") continue;
    for (const session of event.sessions) sessions.set(session.sessionId, session);
  }
  return sessions;
}
