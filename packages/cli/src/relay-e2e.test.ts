// Full 0b path, in-process, no docker: relay app (in-memory store) + RelayForwarder
// (fake SessionHost) + RelayTransportClient. Asserts remote spawn/input/event round-trip
// and that the relay only ever sees relay.frame envelopes (no plaintext session content).
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "socket.io";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { generateSigningKeyPair } from "@cadre/crypto";
import { PROTOCOL_VERSION } from "@cadre/protocol";
import type { ClientCommandMsg, DaemonEventMsg, SessionSummary } from "@cadre/protocol";
import { RelayTransportClient, relayAuthenticate } from "@cadre/transport";
import type { BinaryFrameMessage, ReplyContext } from "@cadre/transport";
import { RelayForwarder, SessionKeyStore } from "cadred";
import { attachLive, attachRawWebSocketIngress, buildApp, InMemoryPresenceTracker, InMemoryRelayStore, RelayAuth } from "cadre-relay";
import type { MachineAdvertisements } from "cadre-relay";
import { runEnrollMachine } from "./pair.js";
import { mintMachineAuthKey, recordingSocketFactory } from "./e2e-helpers.js";

const SECRET = new TextEncoder().encode("e2e-test-secret-32-plus-chars-long!!");
const MARKER = "hello-from-e2e-plaintext-marker";

describe("relay e2e (0b full path)", () => {
  const adminKp = generateSigningKeyPair();
  let app: Awaited<ReturnType<typeof buildApp>>;
  let io: Server;
  let relayUrl: string;
  let forwarder: RelayForwarder;
  let client: RelayTransportClient;
  let machineId: string;
  let adminToken: string;
  let online: Set<string>;
  const wireTraffic: string[] = [];
  const hostEvents = new Set<(event: DaemonEventMsg) => void>();
  const summaries = new Map<string, SessionSummary>();
  let nextSession = 0;

  const emit = (event: DaemonEventMsg): void => {
    for (const handler of hostEvents) handler(event);
  };

  /** Bulk payloads the daemon side received, for the binary-frame case. */
  const binaries: BinaryFrameMessage[] = [];

  const host = {
    listSessions: () => [...summaries.values()],
    handleBinary: (frame: BinaryFrameMessage, ctx: ReplyContext) => {
      binaries.push({ header: frame.header, payload: Uint8Array.from(frame.payload) });
      ctx.replyBinary?.({ ...frame.header, type: `${frame.header.type}.echo` }, frame.payload);
    },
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
          cwd: command.cwd!,
          name: "session",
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
    app = await buildApp({ store, auth, online, advertisements, presence: new InMemoryPresenceTracker(), bootstrapAdminPublicKey: adminKp.publicKey, inviteTtlMs: 900_000 });
    await app.ready();

    io = new Server(app.server);
    const runtime = attachLive(io, { store, auth, online, advertisements, presence: new InMemoryPresenceTracker() });
    // The clients speak `docs/relay-ws-protocol.md`, not socket.io. The socket.io ingress stays
    // attached so this fixture still proves the two share one authorization core.
    attachRawWebSocketIngress(runtime, { server: app.server });

    await app.listen({ host: "127.0.0.1", port: 0 });
    relayUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;

    adminToken = await relayAuthenticate(relayUrl, adminKp.publicKey, adminKp.secretKey);
    const authKey = await mintMachineAuthKey(relayUrl, adminToken);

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
      handleBinary: host.handleBinary,
      sessionKeyStore: new SessionKeyStore(),
      socketFactory: recordingSocketFactory(wireTraffic),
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
      socketFactory: recordingSocketFactory(wireTraffic),
    });
    await client.connect();
  }, 30_000);

  afterAll(async () => {
    await client?.close();
    forwarder?.stop();
    io?.close();
    await app?.close();
  });

  it("spawns remotely, round-trips input -> event, and the relay never sees plaintext", async () => {
    const events: DaemonEventMsg[] = [];
    const unsubscribe = client.onEvent((event) => events.push(event));
    try {
      client.send({ type: "client.hello", userId: "u-admin", name: "Admin" });
      client.send({ type: "session.spawn", machineId, vendor: "claude", cwd: "C:/e2e", args: {} });
      await vi.waitFor(() => expect(summaries.size).toBeGreaterThan(0), { timeout: 5_000 });
      const sessionId = [...summaries.keys()].at(-1)!;
      await vi.waitFor(async () => {
        expect((await fetchGrants()).some((grant) => grant.scope === "session" && grant.sessionId === sessionId)).toBe(true);
      }, { timeout: 5_000 });

      client.send({ type: "session.attach", sessionId, fromSeq: 0 });
      await vi.waitFor(() => {
        const hasEcho = events.some((e) => e.type === "session.event" && JSON.stringify(e).includes(`echo: ${MARKER}`));
        if (!hasEcho) client.send({ type: "session.input", sessionId, userId: "u-admin", text: MARKER, clientMsgId: "c-1" });
        expect(hasEcho).toBe(true);
      }, { timeout: 5_000 });

      expect(wireTraffic.length).toBeGreaterThan(0);
      for (const payload of wireTraffic) expect(payload).not.toContain(MARKER);
    } finally {
      unsubscribe();
    }
  }, 20_000);

  it("lists sessions through the machine channel", async () => {
    const events: DaemonEventMsg[] = [];
    const unsubscribe = client.onEvent((event) => events.push(event));
    try {
      client.send({ type: "session.list" });
      await vi.waitFor(() => expect(events.some((e) => e.type === "session.list.result")).toBe(true), { timeout: 5_000 });
    } finally {
      unsubscribe();
    }
  });

  it("round-trips a binary frame through the relay, byte-exact and still opaque to it", async () => {
    const echoes: BinaryFrameMessage[] = [];
    const unsubscribe = client.onBinary((frame) => echoes.push({ header: frame.header, payload: Uint8Array.from(frame.payload) }));
    const before = wireTraffic.length;
    try {
      // Every byte value, including the ones a text frame could not carry intact.
      const payload = Uint8Array.from({ length: 4096 }, (_, i) => i % 256);
      expect(client.sendBinary({ type: "fs.readFile.chunk", requestId: "r-bin", final: true }, payload)).toBe(true);

      await vi.waitFor(() => expect(echoes).toHaveLength(1), { timeout: 10_000 });
      expect(binaries.at(-1)?.header.requestId).toBe("r-bin");
      expect([...(binaries.at(-1)?.payload ?? [])]).toEqual([...payload]);
      expect(echoes[0]!.header.type).toBe("fs.readFile.chunk.echo");
      expect([...echoes[0]!.payload]).toEqual([...payload]);

      // The relay forwards it without ever seeing the header or the bytes.
      const seen = wireTraffic.slice(before);
      expect(seen.length).toBeGreaterThan(0);
      for (const payloadSeen of seen) expect(payloadSeen).not.toContain("fs.readFile.chunk");
    } finally {
      unsubscribe();
    }
  }, 20_000);

  it("refuses an incompatible client over the relay, where there is no socket to close", async () => {
    const refused = new RelayTransportClient({
      relayUrl, machineId,
      identity: { userId: "u-admin", publicKey: adminKp.publicKey, secretKey: adminKp.secretKey },
    });
    const events: DaemonEventMsg[] = [];
    await refused.connect();
    refused.onEvent((event) => events.push(event));
    try {
      const bumped = PROTOCOL_VERSION.replace(/^(\d+)\.(\d+)/, (_, major: string, minor: string) => `${major}.${Number(minor) + 1}`);
      refused.send({ type: "client.hello", userId: "u-admin", name: "Admin", protocolVersion: bumped });
      await vi.waitFor(() => expect(events.some((e) => e.type === "daemon.protocol.mismatch")).toBe(true), { timeout: 10_000 });
      const mismatch = events.find((e) => e.type === "daemon.protocol.mismatch");
      if (mismatch?.type !== "daemon.protocol.mismatch") throw new Error("unreachable");
      expect(mismatch.daemonVersion).toBe(PROTOCOL_VERSION);
      expect(mismatch.clientVersion).toBe(bumped);

      // And the refusal sticks: further commands from that sender are not dispatched.
      const listed = summaries.size;
      refused.send({ type: "session.spawn", machineId, vendor: "claude", cwd: "C:/refused", args: {} });
      await new Promise((r) => setTimeout(r, 300));
      expect(summaries.size).toBe(listed);
    } finally {
      await refused.close();
    }
  }, 20_000);
});
