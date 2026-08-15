// full 4b path: WebRTC data channel over real relay signaling; post-open round-trips bypass the relay.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "socket.io";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { generateSigningKeyPair } from "@cadre/crypto";
import type { ClientCommandMsg, DaemonEventMsg, SessionSummary } from "@cadre/protocol";
import { RelayTransportClient, relayAuthenticate } from "@cadre/transport";
import type { ReplyContext } from "@cadre/transport";
import { createNodePeer } from "@cadre/transport/webrtc-node";
import nodeDataChannel from "node-datachannel";
import { RelayForwarder, SessionKeyStore } from "cadred";
import { attachLive, attachRawWebSocketIngress, buildApp, InMemoryPresenceTracker, InMemoryRelayStore, RelayAuth } from "cadre-relay";
import type { MachineAdvertisements } from "cadre-relay";
import { runEnrollMachine } from "./pair.js";
import { mintMachineAuthKey, recordingSocketFactory } from "./e2e-helpers.js";

const SECRET = new TextEncoder().encode("e2e-test-secret-32-plus-chars-long!!");

describe("webrtc e2e (4b full path)", () => {
  const adminKp = generateSigningKeyPair();
  let app: Awaited<ReturnType<typeof buildApp>>;
  let io: Server;
  let relayUrl: string;
  let forwarder: RelayForwarder;
  let client: RelayTransportClient;
  let machineId: string;
  let adminToken: string;
  let online: Set<string>;
  /**
   * Every envelope either peer put on or took off the relay wire, as sent.
   *
   * Recorded at the clients rather than through socket.io`s `onAny`: since the migration to
   * `docs/relay-ws-protocol.md` nothing reaches the socket.io ingress, so a server-side spy there would
   * have reported an empty wire and turned "no frame crossed the relay" into a test that passes
   * because nothing was looked at.
   */
  const wire: string[] = [];
  const wireTypes = (): string[] => wire.flatMap((line) => {
    try {
      return [(JSON.parse(line) as { type?: string }).type ?? ""];
    } catch {
      return [];
    }
  });
  const hostEvents = new Set<(event: DaemonEventMsg) => void>();
  const summaries = new Map<string, SessionSummary>();
  let nextSession = 0;

  const emit = (event: DaemonEventMsg): void => {
    for (const handler of hostEvents) handler(event);
  };

  const host = {
    listSessions: () => [...summaries.values()],
    onEvent: (cb: (event: DaemonEventMsg) => void) => {
      hostEvents.add(cb);
      return () => hostEvents.delete(cb);
    },
    handle: (command: ClientCommandMsg, ctx: ReplyContext) => {
      if (command.type === "session.list") {
        ctx.reply({ type: "session.list.result", sessions: [...summaries.values()] });
      } else if (command.type === "session.spawn") {
        nextSession += 1;
        const summary: SessionSummary = {
          sessionId: `s-${nextSession}`,
          machineId: "local",
          vendor: "claude",
          cwd: command.cwd ?? "",
          name: `s-${nextSession}`,
          status: "running",
          startedAt: new Date().toISOString(),
          lastSeq: -1,
          state: "alive" as const,
        };
        summaries.set(summary.sessionId, summary);
        emit({ type: "session.lifecycle", sessionId: summary.sessionId, change: "created", summary });
      } else if (command.type === "session.input") {
        emit({
          type: "session.event",
          sessionId: command.sessionId,
          seq: 1,
          ts: new Date().toISOString(),
          event: { kind: "assistant_text", data: { text: `echo: ${command.text}` } },
        });
      }
    },
  };

  const fetchGrants = async (): Promise<Array<{ scope: string; sessionId?: string }>> => {
    const res = await fetch(`${relayUrl}/machines/${machineId}/keys`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    if (!res.ok) return [];
    return (await res.json()) as Array<{ scope: string; sessionId?: string }>;
  };

  beforeAll(async () => {
    const store = new InMemoryRelayStore();
    const auth = new RelayAuth(SECRET);
    online = new Set();
    const advertisements: MachineAdvertisements = new Map();
    app = await buildApp({
      store,
      auth,
      online,
      advertisements,
      presence: new InMemoryPresenceTracker(),
      bootstrapAdminPublicKey: adminKp.publicKey,
      inviteTtlMs: 900_000,
      iceConfig: { stunUrl: "stun:127.0.0.1:3478" },
    });
    await app.ready();

    io = new Server(app.server);
    const runtime = attachLive(io, { store, auth, online, advertisements, presence: new InMemoryPresenceTracker() });
    // The clients speak `docs/relay-ws-protocol.md`, not socket.io. The socket.io ingress stays
    // attached so this fixture still proves the two share one authorization core.
    attachRawWebSocketIngress(runtime, { server: app.server });

    await app.listen({ host: "127.0.0.1", port: 0 });
    relayUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;

    adminToken = await relayAuthenticate(relayUrl, adminKp.publicKey, adminKp.secretKey);
    const authKey = await mintMachineAuthKey(relayUrl, adminToken, { workspaceName: "4b" });

    const machineDir = mkdtempSync(join(tmpdir(), "cadre-e2e-m-"));
    const paired = await runEnrollMachine({ relayUrl, authKey, name: "e2e-box", configDir: machineDir });
    machineId = paired.machineId;
    const relayConfig = JSON.parse(readFileSync(paired.configPath, "utf8")) as {
      bindingId: string;
      publicKey: string;
      secretKey: string;
    };

    forwarder = new RelayForwarder({
      relayUrl,
      machineId,
      bindingId: relayConfig.bindingId,
      publicKey: relayConfig.publicKey,
      secretKey: relayConfig.secretKey,
      listSessions: host.listSessions,
      onEvent: host.onEvent,
      handle: host.handle,
      peerFactory: createNodePeer,
      socketFactory: recordingSocketFactory(wire),
      sessionKeyStore: new SessionKeyStore(),
      // Tests must not write to the developer's real ~/.cadre: the default claim bumps a persistent
      // counter in the state dir. A fixed lease exercises the same fencing path with no side effect.
      claimWriterLease: async () => ({ fenceEpoch: 1, writerId: 'w-cli-e2e' }),
    });
    await forwarder.start();
    await vi.waitFor(() => expect(online.has(machineId)).toBe(true));
    await vi.waitFor(async () => {
      expect((await fetchGrants()).some((grant) => grant.scope === "machine")).toBe(true);
    }, { timeout: 5_000 });

    client = new RelayTransportClient({
      relayUrl,
      machineId,
      identity: { userId: "u-admin", publicKey: adminKp.publicKey, secretKey: adminKp.secretKey },
      peerFactory: createNodePeer,
      socketFactory: recordingSocketFactory(wire),
    });
    await client.connect();
  }, 30_000);

  afterAll(async () => {
    await client?.close();
    forwarder?.stop();
    io?.close();
    await app?.close();
    nodeDataChannel.cleanup();
  });

  it("opens a data channel and carries post-open machine round-trips off the relay", async () => {
    await vi.waitFor(() => expect(client.dataPathOpen).toBe(true), { timeout: 20_000 });
    expect(wireTypes()).toContain("signal"); // signaling went through the relay

    const framesBefore = wireTypes().filter((type) => type === "frame").length;
    const events: DaemonEventMsg[] = [];
    const unsubscribe = client.onEvent((event) => events.push(event));
    try {
      client.send({ type: "session.list" });
      await vi.waitFor(() => expect(events.some((e) => e.type === "session.list.result")).toBe(true), { timeout: 10_000 });
    } finally {
      unsubscribe();
    }
    // Round-trip completed, yet the relay saw no new frame from either side: both legs rode the channel.
    expect(wireTypes().filter((type) => type === "frame").length).toBe(framesBefore);
  }, 40_000);
});
