// Full 3R path, in-process with a REAL SessionManager: the owner shares the machine;
// the sharee decrypts, sends attributed input, gets targeted replies, appears in
// verified presence, and a role downgrade to observer is enforced by the daemon.
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "socket.io";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FakeAdapter } from "@cadre/adapter";
import { generateSigningKeyPair } from "@cadre/crypto";
import type { DaemonEventMsg } from "@cadre/protocol";
import { RelayTransportClient, relayAuthenticate } from "@cadre/transport";
import { AdapterRegistry, RelayForwarder, SessionKeyStore, SessionManager } from "cadred";
import { attachLive, attachRawWebSocketIngress, buildApp, InMemoryPresenceTracker, InMemoryRelayStore, RelayAuth } from "cadre-relay";
import type { MachineAdvertisements } from "cadre-relay";
import { runEnrollMachine } from "./pair.js";
import { mintMachineAuthKey } from "./e2e-helpers.js";

const SECRET = new TextEncoder().encode("e2e-test-secret-32-plus-chars-long!!");

describe("share e2e (3R two users, real manager)", () => {
  const adminKp = generateSigningKeyPair();
  let app: Awaited<ReturnType<typeof buildApp>>;
  let io: Server;
  let relayUrl: string;
  let manager: SessionManager;
  let forwarder: RelayForwarder;
  let ownerClient: RelayTransportClient;
  let shareeClient: RelayTransportClient;
  let machineId: string;
  let adminToken: string;
  let adminUserId: string;
  let shareeUserId: string;
  let sessionId: string;
  const ownerEvents: DaemonEventMsg[] = [];
  const shareeEvents: DaemonEventMsg[] = [];

  const share = (role: "collaborator" | "observer") =>
    fetch(`${relayUrl}/machines/${machineId}/shares`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ userId: shareeUserId, role }),
    });

  beforeAll(async () => {
    const store = new InMemoryRelayStore();
    const auth = new RelayAuth(SECRET);
    const online = new Set<string>();
    const advertisements: MachineAdvertisements = new Map();
    const shareEvents = new EventEmitter();
    app = await buildApp({
      store, auth, online, advertisements, presence: new InMemoryPresenceTracker(), shareEvents,
      bootstrapAdminPublicKey: adminKp.publicKey, inviteTtlMs: 900_000,
    });
    await app.ready();
    io = new Server(app.server);
    const runtime = attachLive(io, { store, auth, online, advertisements, presence: new InMemoryPresenceTracker(), shareEvents });
    // The clients speak `docs/relay-ws-protocol.md`, not socket.io. The socket.io ingress stays
    // attached so this fixture still proves the two share one authorization core.
    attachRawWebSocketIngress(runtime, { server: app.server });
    await app.listen({ host: "127.0.0.1", port: 0 });
    relayUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;

    adminToken = await relayAuthenticate(relayUrl, adminKp.publicKey, adminKp.secretKey);
    adminUserId = (await store.findUserByPublicKey(adminKp.publicKey))!.id;

    // Both invite kinds were retired: /enroll/user is gone entirely, so the sharee
    // is created directly against the store, and the machine enrols with an auth key.
    const shareeKp = generateSigningKeyPair();
    shareeUserId = (await store.createUser(shareeKp.publicKey, "Bob")).id;
    const shareeConfig = { publicKey: shareeKp.publicKey, secretKey: shareeKp.secretKey };

    const machineDir = mkdtempSync(join(tmpdir(), "cadre-3r-m-"));
    const authKey = await mintMachineAuthKey(relayUrl, adminToken, { workspaceName: "3r" });
    const paired = await runEnrollMachine({ relayUrl, authKey, name: "3r-box", configDir: machineDir });
    machineId = paired.machineId;
    const relayConfig = JSON.parse(readFileSync(paired.configPath, "utf8")) as {
      bindingId: string;
      publicKey: string; secretKey: string;
    };

    const registry = new AdapterRegistry();
    // `keepOpen`: these drive real sends. A conversation whose agent has exited is `dead`, and
    // writing to a dead one awakens it rather than delivering - a different path, tested in the
    // daemon where it belongs.
    registry.register(new FakeAdapter({ scripted: [], keepOpen: true }));
    manager = new SessionManager({ registry });

    forwarder = new RelayForwarder({
      relayUrl, machineId,
      bindingId: relayConfig.bindingId,
      publicKey: relayConfig.publicKey, secretKey: relayConfig.secretKey,
      listSessions: () => manager.listSessionSummariesFor(relayConfig.bindingId),
      onEvent: (cb) => manager.onEvent(cb),
      handle: (command, ctx) => manager.handle(command, ctx),
      setDefaultRole: (userId, role) => manager.setDefaultRole(userId, role),
      revokeDefaultRole: (userId) => manager.revokeDefaultRole(userId),
      sessionKeyStore: new SessionKeyStore(),
      // Tests must not write to the developer's real ~/.cadre: the default claim bumps a persistent
      // counter in the state dir. A fixed lease exercises the same fencing path with no side effect.
      claimWriterLease: async () => ({ fenceEpoch: 1, writerId: 'w-cli-e2e' }),
    });
    await forwarder.start();
    await vi.waitFor(() => expect(online.has(machineId)).toBe(true));

    expect((await share("collaborator")).status).toBe(200);

    ownerClient = new RelayTransportClient({
      relayUrl, machineId,
      identity: { userId: adminUserId, publicKey: adminKp.publicKey, secretKey: adminKp.secretKey },
    });
    await ownerClient.connect();
    ownerClient.onEvent((event) => ownerEvents.push(event));
    shareeClient = new RelayTransportClient({
      relayUrl, machineId,
      identity: { userId: shareeUserId, publicKey: shareeConfig.publicKey, secretKey: shareeConfig.secretKey },
    });
    await shareeClient.connect();
    shareeClient.onEvent((event) => shareeEvents.push(event));
  }, 30_000);

  afterAll(async () => {
    await ownerClient?.close();
    await shareeClient?.close();
    forwarder?.stop();
    io?.close();
    await app?.close();
  });

  it("spawns, attaches both users, and shows both in verified presence", async () => {
    ownerClient.send({ type: "client.hello", userId: adminUserId, name: "Admin" });
    shareeClient.send({ type: "client.hello", userId: shareeUserId, name: "Bob" });
    ownerClient.send({ type: "session.spawn", machineId, vendor: "claude", cwd: "C:/3r", args: { adapterId: "fake" } });
    // Broadcast lifecycle events go to the (still-empty) session room over the relay;
    // production discovers new sessions via the registry; mirror that here.
    await vi.waitFor(async () => {
      const res = await fetch(`${relayUrl}/machines/${machineId}/sessions`, {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      const sessions = (await res.json()) as { sessionId: string }[];
      expect(sessions.length).toBeGreaterThan(0);
      sessionId = sessions[0]!.sessionId;
    }, { timeout: 10_000 });

    ownerClient.send({ type: "session.attach", sessionId, fromSeq: 0 });
    const expected = [adminUserId, shareeUserId].sort();
    await vi.waitFor(() => {
      shareeClient.send({ type: "session.attach", sessionId, fromSeq: 0 }); // retried until the key grant lands
      const seen = shareeEvents.some((e) =>
        e.type === "presence" &&
        JSON.stringify(e.viewers.filter((v) => v.verified === true).map((v) => v.userId).sort()) === JSON.stringify(expected),
      );
      expect(seen).toBe(true);
    }, { timeout: 10_000 });
  }, 20_000);

  it("attributes the sharee's input with the relay-verified identity", async () => {
    shareeClient.send({ type: "session.input", sessionId, userId: shareeUserId, text: "hi from bob", clientMsgId: "c-1" });
    await vi.waitFor(() => {
      const um = ownerEvents.find(
        (e) => e.type === "session.event" && e.event.kind === "user_message" &&
          JSON.stringify(e.event.data).includes("hi from bob"),
      );
      expect(um).toBeDefined();
      expect((um as { event: { data: { userId: string; name: string } } }).event.data).toMatchObject({
        userId: shareeUserId, name: "Bob",
      });
    }, { timeout: 10_000 });
  }, 20_000);

  it("targets session.list replies at the requesting user only", async () => {
    const ownerBefore = ownerEvents.filter((e) => e.type === "session.list.result").length;
    shareeClient.send({ type: "session.list" });
    await vi.waitFor(() => expect(shareeEvents.some((e) => e.type === "session.list.result")).toBe(true), { timeout: 5_000 });
    expect(ownerEvents.filter((e) => e.type === "session.list.result")).toHaveLength(ownerBefore); // not broadcast
  });

  it("enforces an observer downgrade via re-share", async () => {
    expect((await share("observer")).status).toBe(200);
    await vi.waitFor(() => {
      shareeClient.send({ type: "session.input", sessionId, userId: shareeUserId, text: "should fail", clientMsgId: "c-2" });
      const err = shareeEvents.find((e) => e.type === "session.event" && e.event.kind === "error");
      expect(err).toBeDefined(); // retried: the share role update propagates async via the share event
    }, { timeout: 10_000 });
    // the rejection is a targeted reply, not a broadcast
    expect(ownerEvents.some((e) => e.type === "session.event" && e.event.kind === "error")).toBe(false);
  }, 20_000);

  /**
   * Issue #103 end to end: the whole point of the new signal is that a role can be *taken back*.
   * Until `DELETE /machines/:id/shares/:userId` and `share.revoked` existed, this test could not
   * have been written — there was no revocation route, and the daemon had no way to be told.
   */
  it("retracts the machine role when the share is deleted", async () => {
    expect(manager.machineRoleFor(shareeUserId)).toBe("observer");

    const removed = await fetch(`${relayUrl}/machines/${machineId}/shares/${shareeUserId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(removed.status).toBe(200);

    // The sharee belongs to no workspace here, so nothing survives the share: `machineRoleFor`
    // goes back to `undefined`, which is what makes `FsAuthorizer` deny.
    await vi.waitFor(() => expect(manager.machineRoleFor(shareeUserId)).toBeUndefined(), { timeout: 10_000 });
  }, 20_000);
});
