import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { AgentAdapter, NormalizedEvent } from "./adapter/index.js";
import { AsyncEventQueue } from "./adapter/index.js";
import {
  b64, b64decode, boxOpen, convertPublicKey, convertSecretKey,
  generateSigningKeyPair, generateSymmetricKey, secretboxOpen, secretboxSeal, signDetached,
} from "@cadre/crypto";
import type { ClientCommandMsg, DaemonEventMsg, KeyGrant, MachineCapability, RelayFrame, SessionForkEvent, SessionRotateKeyEvent, SessionSummary, Vendor } from "@cadre/protocol";
import { MAX_RELAY_FRAME_BYTES } from "@cadre/protocol";
import type { BinaryFrameMessage, PeerFactory, ReplyContext } from "@cadre/transport";
import {
  BinaryChunkReassembler, TRANSPORT_CHUNK, chunkBinaryFrame, chunkTextFrame, exceedsMessageLimit,
  fromBinaryEnvelope, textFromFrame, toBinaryEnvelope,
} from "@cadre/transport";
import { SessionKeyStore } from "./archive/key-store.js";
import { revokeWriterLease, writerLeaseFor } from "./archive/fence.js";
import { AdapterRegistry, type AdapterAdvertisement } from "./registry.js";
import { RelayForwarder } from "./forwarder.js";
import { SessionManager } from "./manager.js";

const SUMMARY: SessionSummary = {
  sessionId: "s-1", machineId: "m-local", vendor: "claude", cwd: "C:/work",
  name: "work", status: "running", startedAt: new Date().toISOString(), lastSeq: 4, state: "alive" as const,
};

interface FakeSocket extends EventEmitter {
  sent: { event: string; payload: unknown }[];
  connected: boolean;
  connect(): FakeSocket;
  disconnect(): void;
}

function makeFakeSocket(): FakeSocket {
  const socket = Object.assign(new EventEmitter(), {
    sent: [] as { event: string; payload: unknown }[],
    connected: false,
    connect() { this.connected = true; queueMicrotask(() => (this as unknown as EventEmitter).emit("connect")); return this; },
    disconnect() { this.connected = false; },
  }) as FakeSocket;
  const realEmit = socket.emit.bind(socket);
  (socket as unknown as { emit: (event: string, payload?: unknown) => boolean }).emit = (event, payload) => {
    if (event === "uplink") { socket.sent.push({ event, payload }); return true; }
    if (event === "frame") { socket.sent.push({ event, payload }); return realEmit(event, payload); }
    if (event === "signal") { socket.sent.push({ event, payload }); return realEmit(event, payload); }
    return realEmit(event, payload);
  };
  return socket;
}

function makeFakePeer() {
  const cbs: {
    desc?: (sdp: string, type: "offer" | "answer") => void;
    open?: () => void;
    close?: () => void;
    msg?: (data: string) => void;
  } = {};
  const peer = {
    sent: [] as string[],
    closed: false,
    opts: undefined as { role?: string; iceServers?: unknown } | undefined,
    accepted: [] as { sdp: string; type: string }[],
    start: async () => undefined,
    acceptRemoteDescription: async (sdp: string, type: string) => { peer.accepted.push({ sdp, type }); },
    addRemoteCandidate: () => undefined,
    onLocalDescription: (cb: (sdp: string, type: "offer" | "answer") => void) => { cbs.desc = cb; },
    onLocalCandidate: () => undefined,
    onChannelOpen: (cb: () => void) => { cbs.open = cb; },
    onChannelClose: (cb: () => void) => { cbs.close = cb; },
    onMessage: (cb: (data: string) => void) => { cbs.msg = cb; },
    onStateChange: () => undefined,
    selectedCandidatePair: () => undefined,
    send: (data: string) => { peer.sent.push(data); },
    close: () => { peer.closed = true; },
    fireAnswer: () => cbs.desc?.("v=0-answer", "answer"),
    fireOpen: () => cbs.open?.(),
    fireClose: () => cbs.close?.(),
    fireMessage: (data: string) => cbs.msg?.(data),
  };
  return peer;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function makeHarness(extra: {
  bindingId?: string;
  machineId?: string;
  relayUrl?: string;
  listSessions?: () => SessionSummary[];
  onEvent?: (cb: (event: DaemonEventMsg) => void) => () => void;
  handle?: (command: ClientCommandMsg, ctx: ReplyContext) => void;
  handleBinary?: (frame: BinaryFrameMessage, ctx: ReplyContext) => void;
  peerFactory?: PeerFactory;
  relayOnly?: boolean;
  log?: (line: string) => void;
  advertisement?: () => AdapterAdvertisement;
  capabilities?: () => Vendor[];
  adapters?: () => MachineCapability[];
  handleSessionFork?: (event: SessionForkEvent) => void;
  handleSessionRotateKey?: (event: SessionRotateKeyEvent) => void;
  shareFetchGate?: () => Promise<void>;
  claimWriterLease?: () => Promise<{ fenceEpoch: number; writerId: string }>;
  onFenced?: (event: { fenceEpoch: number }) => void;
  releaseRelayViewer?: (connectionId: string, sessionId: string) => void;
} = {}) {
  const machineKp = generateSigningKeyPair();
  const ownerKp = generateSigningKeyPair();
  const shareeKp = generateSigningKeyPair();
  const relayUrl = extra.relayUrl ?? "http://relay.test";
  const machineId = extra.machineId ?? "m-relay";
  const harnessShares: { machineId: string; userId: string; role: string; publicKey: string; displayName: string }[] = [];
  const roleCalls: { userId: string; role: string }[] = [];
  const revokeCalls: string[] = [];
  const nonce = b64(crypto.getRandomValues(new Uint8Array(32)));
  const fetchImpl = vi.fn(async (url: string, init?: { headers?: Record<string, string>; body?: string }) => {
    if (url.endsWith("/auth/challenge")) {
      return { ok: true, json: async () => ({ challengeId: "c-1", nonce }) };
    }
    if (url.endsWith("/auth/verify")) {
      return { ok: true, json: async () => ({ token: "jwt-token", principal: { kind: "machine", id: "m-relay" } }) };
    }
    if (url.endsWith("/ice-servers")) {
      return { ok: true, json: async () => ({ iceServers: [{ urls: ["stun:s:3478"] }], ttlSeconds: 3600 }) };
    }
    if (url.endsWith(`/machines/${machineId}/shares`)) {
      // The response body is snapshotted at request time and handed over only once the gate
      // opens, so a test can land a live share event *inside* the reconciliation's fetch window.
      const snapshot = harnessShares.map((share) => ({ ...share }));
      return { ok: true, json: async () => { await (extra.shareFetchGate?.() ?? Promise.resolve()); return snapshot; } };
    }
    if (url.endsWith(`/machines/${machineId}/owner`)) {
      expect(init?.headers?.authorization).toBe("Bearer jwt-token");
      return { ok: true, json: async () => ({ userId: "u-owner", publicKey: ownerKp.publicKey, displayName: "Owner" }) };
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const socket = makeFakeSocket();
  const lifecycle = new EventEmitter();
  const handled: { command: ClientCommandMsg; ctx: ReplyContext }[] = [];
  const binaries: { frame: BinaryFrameMessage; ctx: ReplyContext }[] = [];
  const injected: unknown[] = [];
  const released: { connectionId: string; sessionId: string }[] = [];
  const sessionKeyStore = new SessionKeyStore();
  const forwarder = new RelayForwarder({
    relayUrl, machineId, bindingId: extra.bindingId ?? "binding-1",
    publicKey: machineKp.publicKey, secretKey: machineKp.secretKey,
    listSessions: extra.listSessions ?? (() => [SUMMARY]),
    onEvent: extra.onEvent ?? ((cb) => { lifecycle.on("event", cb); return () => lifecycle.off("event", cb); }),
    handle: extra.handle ?? ((command, ctx) => handled.push({ command, ctx })),
    handleBinary: extra.handleBinary ?? ((frame, ctx) => binaries.push({ frame, ctx })),
    listLocalPresence: () => [{ type: "presence" as const, sessionId: "s-1", viewers: [{ userId: "gui-1", name: "Local" }] }],
    advertisement: extra.advertisement,
    capabilities: extra.capabilities,
    adapters: extra.adapters,
    emitExternalPresence: (msg) => injected.push(msg),
    setDefaultRole: (userId, role) => roleCalls.push({ userId, role }),
    revokeDefaultRole: (userId) => revokeCalls.push(userId),
    releaseRelayViewer: extra.releaseRelayViewer ?? ((connectionId, sessionId) => released.push({ connectionId, sessionId })),
    handleSessionFork: extra.handleSessionFork,
    handleSessionRotateKey: extra.handleSessionRotateKey,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    socketFactory: () => socket as never,
    peerFactory: extra.peerFactory,
    relayOnly: extra.relayOnly,
    log: extra.log,
    sessionKeyStore,
    // Never let a test bump the real ~/.cadre counter.
    claimWriterLease: extra.claimWriterLease ?? (async () => ({ fenceEpoch: 7, writerId: `w-${machineId}` })),
    ...(extra.onFenced !== undefined ? { onFenced: extra.onFenced } : {}),
  });
  const openGrant = (grant: KeyGrant): string | null =>
    boxOpen({ ciphertext: grant.boxedKey, nonce: grant.nonce },
      convertPublicKey(grant.senderPublicKey)!, convertSecretKey(ownerKp.secretKey));
  const grants = () => socket.sent
    .filter((m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.key.grant")
    .map((m) => (m.payload as { grant: KeyGrant }).grant);
  const frames = () => socket.sent.filter((m) => m.event === "frame").map((m) => m.payload as RelayFrame);
  return { forwarder, socket, lifecycle, handled, binaries, fetchImpl, openGrant, grants, frames, machineKp, ownerKp, injected, released, shareeKp, harnessShares, roleCalls, revokeCalls, sessionKeyStore };
}

function openAdapter(): AgentAdapter {
  return {
    id: "open",
    vendor: "claude",
    capabilities: { interactiveApprovals: true },
    async start() {
      const queue = new AsyncEventQueue<NormalizedEvent>();
      return {
        events: queue,
        async send() {},
        async respondPermission() {},
        async stop() { queue.close(); },
      };
    },
  };
}

function seqIds(ids: string[]) {
  let i = 0;
  return () => ids[i++] ?? `extra-${i}`;
}

describe("RelayForwarder", () => {
  it("advertises only sessions owned by each binding", async () => {
    const registry = new AdapterRegistry();
    registry.register(openAdapter());
    const manager = new SessionManager({ registry, newId: seqIds(["s-b1", "s-b2"]), now: () => "T" });
    manager.handle(
      { type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/b1", args: { adapterId: "open" } },
      { connectionId: "c-b1", bindingId: "b1", reply: () => {} } as ReplyContext & { bindingId: string },
    );
    manager.handle(
      { type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/b2", args: { adapterId: "open" } },
      { connectionId: "c-b2", bindingId: "b2", reply: () => {} } as ReplyContext & { bindingId: string },
    );
    await settle();

    const h1 = makeHarness({
      relayUrl: "http://relay-a.test",
      machineId: "m-relay-a",
      bindingId: "b1",
      listSessions: () => manager.listSessionSummariesFor("b1"),
      onEvent: (cb) => manager.onEvent(cb),
      handle: (command, ctx) => manager.handle(command, ctx),
    });
    const h2 = makeHarness({
      relayUrl: "http://relay-b.test",
      machineId: "m-relay-b",
      bindingId: "b2",
      listSessions: () => manager.listSessionSummariesFor("b2"),
      onEvent: (cb) => manager.onEvent(cb),
      handle: (command, ctx) => manager.handle(command, ctx),
    });

    await h1.forwarder.start();
    await h2.forwarder.start();

    const hello1 = h1.socket.sent.find((m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.hello")!
      .payload as { sessions: { sessionId: string }[] };
    const hello2 = h2.socket.sent.find((m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.hello")!
      .payload as { sessions: { sessionId: string }[] };
    expect(hello1.sessions.map((session) => session.sessionId)).toEqual(["s-b1"]);
    expect(hello2.sessions.map((session) => session.sessionId)).toEqual(["s-b2"]);

    h1.forwarder.stop();
    h2.forwarder.stop();
    await manager.stopAll();
  });

  it("tags inbound spawned sessions with the forwarder's binding", async () => {
    const registry = new AdapterRegistry();
    registry.register(openAdapter());
    const manager = new SessionManager({ registry, newId: seqIds(["s-inbound"]), now: () => "T" });
    const h1 = makeHarness({
      relayUrl: "http://relay-a.test",
      machineId: "m-relay-a",
      bindingId: "b1",
      listSessions: () => manager.listSessionSummariesFor("b1"),
      onEvent: (cb) => manager.onEvent(cb),
      handle: (command, ctx) => manager.handle(command, ctx),
    });
    const h2 = makeHarness({
      relayUrl: "http://relay-b.test",
      machineId: "m-relay-b",
      bindingId: "b2",
      listSessions: () => manager.listSessionSummariesFor("b2"),
      onEvent: (cb) => manager.onEvent(cb),
      handle: (command, ctx) => manager.handle(command, ctx),
    });

    await h1.forwarder.start();
    await h2.forwarder.start();
    const machineKey = h2.openGrant(h2.grants().find((g) => g.scope === "machine")!)!;
    const command: ClientCommandMsg = {
      type: "session.spawn",
      machineId: "m",
      vendor: "claude",
      cwd: "/b2-new",
      args: { adapterId: "open" },
    };
    const sealed = secretboxSeal(JSON.stringify(command), machineKey);
    h2.socket.emit("frame", { type: "relay.frame", scope: "machine", machineId: "m-relay-b", ...sealed });
    await settle();

    expect(manager.listSessionSummariesFor("b1")).toEqual([]);
    expect(manager.listSessionSummariesFor("b2").map((summary) => summary.sessionId)).toEqual(["s-inbound"]);
    const b1Upserts = h1.socket.sent.filter(
      (m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.session.upsert",
    );
    const b2Upserts = h2.socket.sent.filter(
      (m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.session.upsert",
    );
    expect(b1Upserts).toHaveLength(0);
    expect(b2Upserts.map((m) => ((m.payload as { session: { sessionId: string } }).session.sessionId))).toEqual(["s-inbound"]);

    h1.forwarder.stop();
    h2.forwarder.stop();
    await manager.stopAll();
  });

  it("keeps multi-binding forwarders isolated through reconnect and teardown", async () => {
    const registry = new AdapterRegistry();
    registry.register(openAdapter());
    const manager = new SessionManager({ registry, newId: seqIds(["s-b1", "s-b2"]), now: () => "T" });
    const h1 = makeHarness({
      relayUrl: "http://relay-a.test",
      machineId: "m-relay-a",
      bindingId: "b1",
      listSessions: () => manager.listSessionSummariesFor("b1"),
      onEvent: (cb) => manager.onEvent(cb),
      handle: (command, ctx) => manager.handle(command, ctx),
    });
    const h2 = makeHarness({
      relayUrl: "http://relay-b.test",
      machineId: "m-relay-b",
      bindingId: "b2",
      listSessions: () => manager.listSessionSummariesFor("b2"),
      onEvent: (cb) => manager.onEvent(cb),
      handle: (command, ctx) => manager.handle(command, ctx),
    });
    const upsertSessionIds = (h: typeof h1) => h.socket.sent
      .filter((m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.session.upsert")
      .map((m) => (m.payload as { session: { sessionId: string } }).session.sessionId);
    const latestHelloSessionIds = (h: typeof h1) => {
      const hello = h.socket.sent
        .filter((m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.hello")
        .at(-1)!.payload as { sessions: { sessionId: string }[] };
      return hello.sessions.map((session) => session.sessionId);
    };
    const spawnVia = (h: typeof h1, machineId: string, cwd: string) => {
      const machineKey = h.openGrant(h.grants().find((g) => g.scope === "machine")!)!;
      const command: ClientCommandMsg = {
        type: "session.spawn",
        machineId: "m",
        vendor: "claude",
        cwd,
        args: { adapterId: "open" },
      };
      const sealed = secretboxSeal(JSON.stringify(command), machineKey);
      h.socket.emit("frame", { type: "relay.frame", scope: "machine", machineId, ...sealed });
    };

    try {
      await h1.forwarder.start();
      await h2.forwarder.start();

      spawnVia(h1, "m-relay-a", "/b1");
      spawnVia(h2, "m-relay-b", "/b2");
      await settle();

      expect(manager.listSessionSummariesFor("b1").map((summary) => summary.sessionId)).toEqual(["s-b1"]);
      expect(manager.listSessionSummariesFor("b2").map((summary) => summary.sessionId)).toEqual(["s-b2"]);
      expect(upsertSessionIds(h1)).toEqual(["s-b1"]);
      expect(upsertSessionIds(h2)).toEqual(["s-b2"]);

      h1.socket.connect();
      h2.socket.connect();
      await settle();
      expect(latestHelloSessionIds(h1)).toEqual(["s-b1"]);
      expect(latestHelloSessionIds(h2)).toEqual(["s-b2"]);

      const h1UpsertsBefore = upsertSessionIds(h1).length;
      const h2UpsertsBefore = upsertSessionIds(h2).length;
      manager.markStatus("s-b1", "ended");
      expect(upsertSessionIds(h1).slice(h1UpsertsBefore)).toEqual(["s-b1"]);
      expect(upsertSessionIds(h2).slice(h2UpsertsBefore)).toEqual([]);

      h1.forwarder.stop();
      expect(h1.socket.connected).toBe(false);
      expect(h2.socket.connected).toBe(true);
      h2.socket.connect();
      await settle();
      expect(latestHelloSessionIds(h2)).toEqual(["s-b2"]);
      expect(manager.listSessionSummariesFor("b2").map((summary) => summary.sessionId)).toEqual(["s-b2"]);
      expect(manager.listSessionSummaries().map((summary) => summary.sessionId)).toContain("s-b2");
    } finally {
      h1.forwarder.stop();
      h2.forwarder.stop();
      await manager.stopAll();
    }
  });

  it("publishes machine + session grants and a sealed hello snapshot on connect", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    const grants = h.grants();
    expect(grants.map((g) => g.scope).sort()).toEqual(["machine", "session"]);
    const sessionGrant = grants.find((g) => g.scope === "session")!;
    expect(sessionGrant.sessionId).toBe("s-1");
    expect(sessionGrant.granteeUserId).toBe("u-owner");
    const sessionKey = h.openGrant(sessionGrant);
    expect(sessionKey).not.toBeNull();

    const hello = h.socket.sent.find((m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.hello")!
      .payload as { sessions: { sessionId: string; encryptedMeta: string }[] };
    expect(hello.sessions).toHaveLength(1);
    const meta = secretboxOpen(JSON.parse(hello.sessions[0]!.encryptedMeta), sessionKey!);
    expect(JSON.parse(meta!)).toEqual({ vendor: "claude", cwd: "C:/work" });
  });

  it("includes capability vendors in the hello snapshot", async () => {
    const h = makeHarness({ capabilities: () => ["claude", "codex"] });
    await h.forwarder.start();
    const hello = h.socket.sent.find((m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.hello")!
      .payload as { capabilities: string[] };
    expect(hello.capabilities).toEqual(["claude", "codex"]);
  });

  it("advertises (vendor, mode) beside the vendor list when it has any", async () => {
    const h = makeHarness({
      capabilities: () => ["claude"],
      adapters: () => [{ vendor: "claude", mode: "sdk" }, { vendor: "claude", mode: "pty" }],
    });
    await h.forwarder.start();
    const hello = h.socket.sent.find((m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.hello")!
      .payload as { capabilities: string[]; adapters?: { vendor: string; mode: string }[] };
    expect(hello.capabilities).toEqual(["claude"]);
    expect(hello.adapters).toEqual([{ vendor: "claude", mode: "sdk" }, { vendor: "claude", mode: "pty" }]);
  });

  /**
   * The vendor list and the mode list are one statement about this machine, and a hello is a snapshot
   * the relay keeps until the next connect — so they are read in one probe pass, not two.
   */
  it("takes both advertisement lists from a single call, and prefers it over the two accessors", async () => {
    let passes = 0;
    const h = makeHarness({
      advertisement: () => {
        passes += 1;
        return { capabilities: ["claude"], adapters: [{ vendor: "claude", mode: "sdk" }], unavailable: [] };
      },
      // Stale answers from the superseded accessors, which must not reach the wire.
      capabilities: () => ["claude", "codex"],
      adapters: () => [{ vendor: "codex", mode: "sdk" }],
    });
    await h.forwarder.start();
    const hello = h.socket.sent.find((m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.hello")!
      .payload as { capabilities: string[]; adapters?: { vendor: string; mode: string }[] };
    expect(hello.capabilities).toEqual(["claude"]);
    expect(hello.adapters).toEqual([{ vendor: "claude", mode: "sdk" }]);
    expect(passes).toBe(1);
  });

  it("omits adapters entirely when it has none, because [] would claim it can execute nothing", async () => {
    // The compatibility contract: absent means "does not advertise modes", and a relay or client that
    // received `[]` would conclude this machine cannot run any mode at all.
    const h = makeHarness({ capabilities: () => ["claude"], adapters: () => [] });
    await h.forwarder.start();
    const hello = h.socket.sent.find((m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.hello")!
      .payload as Record<string, unknown>;
    expect("adapters" in hello).toBe(false);
    // ...and an older daemon that supplies no accessor at all behaves the same way.
    const legacy = makeHarness({ capabilities: () => ["claude"] });
    await legacy.forwarder.start();
    const legacyHello = legacy.socket.sent.find((m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.hello")!
      .payload as Record<string, unknown>;
    expect("adapters" in legacyHello).toBe(false);
  });

  /**
   * The hello says how this machine spells its paths (#33).
   *
   * Unconditional, unlike `adapters`: every other message this daemon sends carries paths, and a
   * relay client that has to guess guesses from the OS it is *rendering* on - which is how a Linux
   * desktop came to be unable to open any file on a Windows machine.
   */
  it("states this machine's path style in the hello", async () => {
    const h = makeHarness({ capabilities: () => ["claude"] });
    await h.forwarder.start();
    const hello = h.socket.sent.find((m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.hello")!
      .payload as { pathStyle?: string };
    expect(hello.pathStyle).toBe(process.platform === "win32" ? "windows" : "posix");
  });

  it("encrypts outbound session events; plaintext never appears in the envelope", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    const event: DaemonEventMsg = {
      type: "session.event", sessionId: "s-1", seq: 5, ts: new Date().toISOString(),
      event: { kind: "assistant_text", data: { text: "super-secret-token" } },
    };
    h.lifecycle.emit("event", event);
    const frame = h.frames().find((f) => f.scope === "session")!;
    expect(frame.sessionId).toBe("s-1");
    expect(JSON.stringify(frame)).not.toContain("super-secret-token");
    const sessionKey = h.openGrant(h.grants().find((g) => g.scope === "session")!)!;
    const opened = secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, sessionKey);
    expect(JSON.parse(opened!)).toEqual(event);
  });

  it("decrypts inbound command frames into handle() and drops garbage", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    const sessionKey = h.openGrant(h.grants().find((g) => g.scope === "session")!)!;
    const command: ClientCommandMsg = { type: "session.input", sessionId: "s-1", userId: "u-owner", text: "hi", clientMsgId: "c1" };
    const sealed = secretboxSeal(JSON.stringify(command), sessionKey);
    h.socket.emit("frame", { type: "relay.frame", scope: "session", machineId: "m-relay", sessionId: "s-1", ...sealed });
    expect(h.handled).toHaveLength(1);
    expect(h.handled[0]!.command).toEqual(command);

    h.socket.emit("frame", { type: "relay.frame", scope: "session", machineId: "m-relay", sessionId: "s-1", nonce: "n", ciphertext: "garbage" });
    h.socket.emit("frame", { type: "relay.frame", scope: "session", machineId: "other", sessionId: "s-1", ...sealed });
    h.socket.emit("frame", { nonsense: true });
    const wrongShape = secretboxSeal(JSON.stringify({ type: "not.a.command" }), sessionKey);
    h.socket.emit("frame", { type: "relay.frame", scope: "session", machineId: "m-relay", sessionId: "s-1", ...wrongShape });
    expect(h.handled).toHaveLength(1);
  });

  it("consumes client.hello as identity and stamps it on later commands", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    const machineGrant = h.grants().find((g) => g.scope === "machine")!;
    const machineKey = h.openGrant(machineGrant)!;
    const hello = secretboxSeal(JSON.stringify({ type: "client.hello", userId: "u-owner", name: "Owner" }), machineKey);
    h.socket.emit("frame", { type: "relay.frame", scope: "machine", machineId: "m-relay", ...hello });
    expect(h.handled).toHaveLength(0); // hello not forwarded

    const list = secretboxSeal(JSON.stringify({ type: "session.list" }), machineKey);
    h.socket.emit("frame", { type: "relay.frame", scope: "machine", machineId: "m-relay", ...list });
    expect(h.handled).toHaveLength(1);
    expect(h.handled[0]!.ctx.identity).toEqual({ userId: "u-owner", name: "Owner" });
    expect(h.handled[0]!.ctx.connectionId).toBe("relay:m-relay");
  });

  it("encrypts replies under the right scope key", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    const machineKey = h.openGrant(h.grants().find((g) => g.scope === "machine")!)!;
    const list = secretboxSeal(JSON.stringify({ type: "session.list" }), machineKey);
    h.socket.emit("frame", { type: "relay.frame", scope: "machine", machineId: "m-relay", ...list });
    const framesBefore = h.frames().length;
    h.handled[0]!.ctx.reply({ type: "session.list.result", sessions: [SUMMARY] });
    const reply = h.frames()[framesBefore]!;
    expect(reply.scope).toBe("machine");
    const opened = secretboxOpen({ nonce: reply.nonce, ciphertext: reply.ciphertext }, machineKey);
    expect((JSON.parse(opened!) as { type: string }).type).toBe("session.list.result");
  });

  it("still advertises lifecycle changes as registry upserts (0a behavior)", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    h.lifecycle.emit("event", { type: "session.lifecycle", sessionId: "s-1", change: "ended", summary: { ...SUMMARY, status: "ended" } });
    const upserts = h.socket.sent.filter(
      (m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.session.upsert",
    );
    expect(upserts.length).toBeGreaterThanOrEqual(1);
    const last = upserts.at(-1)!.payload as { session: { status: string } };
    expect(last.session.status).toBe("ended");
  });

  it("fetches a fresh token per connection attempt (getToken)", async () => {
    const h = makeHarness();
    let captured: (() => Promise<string>) | undefined;
    const forwarder = new RelayForwarder({
      relayUrl: "http://relay.test", machineId: "m-relay",
      bindingId: "binding-1",
      publicKey: h.machineKp.publicKey, secretKey: h.machineKp.secretKey,
      listSessions: () => [], onEvent: () => () => {}, handle: () => {},
      sessionKeyStore: new SessionKeyStore(),
      fetchImpl: h.fetchImpl as unknown as typeof fetch,
      claimWriterLease: async () => ({ fenceEpoch: 1, writerId: "w-token-test" }),
      socketFactory: (_url, getToken) => { captured = getToken; return makeFakeSocket() as never; },
    });
    await forwarder.start();
    const callsAfterStart = h.fetchImpl.mock.calls.length;
    await captured!();
    await captured!();
    // each getToken() re-runs challenge + verify (2 fetches each)
    expect(h.fetchImpl.mock.calls.length).toBe(callsAfterStart + 4);
  });

  it("uplinks local presence deltas but never relay-derived ones (loop guard)", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    const local = { type: "presence", sessionId: "s-1", viewers: [{ userId: "gui-1", name: "Local" }] };
    h.lifecycle.emit("event", local);
    const uplinked = h.socket.sent.filter(
      (m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.presence",
    );
    // one snapshot on connect + this delta
    expect(uplinked.length).toBeGreaterThanOrEqual(1);
    expect((uplinked.at(-1)!.payload as { viewers: unknown[] }).viewers).toEqual(local.viewers);
    // presence is NOT encrypted-forwarded anymore
    expect(h.frames().filter((f) => f.scope === "session")).toHaveLength(0);

    const before = uplinked.length;
    const merged = { type: "presence", sessionId: "s-1", viewers: [{ userId: "u-1", name: "Remote", verified: true }] };
    h.lifecycle.emit("event", merged);
    const after = h.socket.sent.filter(
      (m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.presence",
    );
    expect(after).toHaveLength(before); // unchanged; guarded
  });

  it("injects inbound relay presence into the local broadcast", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    const msg = { type: "presence", sessionId: "s-1", viewers: [{ userId: "u-1", name: "Remote", verified: true }] };
    h.socket.emit("presence", msg);
    expect(h.injected).toEqual([msg]);
    h.socket.emit("presence", { garbage: true });
    expect(h.injected).toHaveLength(1);
  });

  it("uplinks a local presence snapshot on connect", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    const snapshots = h.socket.sent.filter(
      (m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.presence",
    );
    expect(snapshots.length).toBeGreaterThanOrEqual(1);
  });

  it("publishes grants to sharees listed at connect and applies their roles", async () => {
    const h = makeHarness();
    h.harnessShares.push({
      machineId: "m-relay", userId: "u-sharee", role: "observer",
      publicKey: h.shareeKp.publicKey, displayName: "Bob",
    });
    await h.forwarder.start();
    const shareeGrants = h.grants().filter((g) => g.granteeUserId === "u-sharee");
    expect(shareeGrants.map((g) => g.scope).sort()).toEqual(["machine", "session"]);
    // boxed to the sharee's key, openable by the sharee
    const opened = boxOpen(
      { ciphertext: shareeGrants[0]!.boxedKey, nonce: shareeGrants[0]!.nonce },
      convertPublicKey(shareeGrants[0]!.senderPublicKey)!, convertSecretKey(h.shareeKp.secretKey),
    );
    expect(opened).not.toBeNull();
    expect(h.roleCalls).toContainEqual({ userId: "u-sharee", role: "observer" });
  });

  it("grants keys to a sharee added live via the share event", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    expect(h.grants().some((g) => g.granteeUserId === "u-late")).toBe(false);
    // the socket "share" handler is synchronous; no settling needed
    h.socket.emit("share", {
      machineId: "m-relay", userId: "u-late", role: "collaborator",
      publicKey: h.shareeKp.publicKey, displayName: "Late",
    });
    const lateGrants = h.grants().filter((g) => g.granteeUserId === "u-late");
    expect(lateGrants.map((g) => g.scope).sort()).toEqual(["machine", "session"]);
    expect(h.roleCalls).toContainEqual({ userId: "u-late", role: "collaborator" });
    // wrong-machine share events are dropped
    h.socket.emit("share", {
      machineId: "other", userId: "u-evil", role: "collaborator",
      publicKey: h.shareeKp.publicKey, displayName: "Evil",
    });
    expect(h.grants().some((g) => g.granteeUserId === "u-evil")).toBe(false);
  });

  // Issue #103. Before this, the only share signal was additive: a user removed from the workspace
  // kept whatever role the daemon was last told, for the lifetime of the process.
  it("revokes a sharee named by a share.revoked event, and stops granting them keys", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    h.socket.emit("share", {
      machineId: "m-relay", userId: "u-late", role: "collaborator",
      publicKey: h.shareeKp.publicKey, displayName: "Late",
    });
    expect(h.grants().some((g) => g.granteeUserId === "u-late")).toBe(true);

    h.socket.emit("share.revoked", { machineId: "m-relay", userId: "u-late" });
    expect(h.revokeCalls).toEqual(["u-late"]);

    // ...and they are off the grantee list, so the next publication skips them. Keys already
    // published cannot be unpublished; what revocation buys is that no *further* key reaches them.
    const before = h.grants().length;
    h.socket.emit("connect");
    await settle();
    expect(h.grants().slice(before).some((g) => g.granteeUserId === "u-late")).toBe(false);
    expect(h.grants().slice(before).some((g) => g.granteeUserId === "u-owner")).toBe(true);
  });

  it("ignores a share.revoked for another machine, or for the machine owner", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    h.socket.emit("share.revoked", { machineId: "other", userId: "u-late" });
    // The owner's access comes from ownership, not from a share; a revocation naming them is
    // either a relay bug or a spoof, and applying it would lock the machine's own user out.
    h.socket.emit("share.revoked", { machineId: "m-relay", userId: "u-owner" });
    h.socket.emit("share.revoked", { machineId: "m-relay", userId: 42 });
    expect(h.revokeCalls).toEqual([]);
  });

  // The half a live event cannot cover: an event that fired while this daemon was offline, or a
  // relay too old to send one at all. `syncShares` is the reconciliation point, so it is where
  // "the relay no longer lists you" has to mean something.
  it("revokes a sharee the relay has stopped listing, on reconnect", async () => {
    const h = makeHarness();
    h.harnessShares.push({
      machineId: "m-relay", userId: "u-sharee", role: "observer",
      publicKey: h.shareeKp.publicKey, displayName: "Bob",
    });
    await h.forwarder.start();
    expect(h.roleCalls).toContainEqual({ userId: "u-sharee", role: "observer" });
    expect(h.revokeCalls).toEqual([]);

    h.harnessShares.length = 0;
    h.socket.emit("connect");
    await settle();
    expect(h.revokeCalls).toEqual(["u-sharee"]);

    const before = h.grants().length;
    h.socket.emit("connect");
    await settle();
    expect(h.grants().slice(before).some((g) => g.granteeUserId === "u-sharee")).toBe(false);
  });

  // Reconciliation reads an unversioned snapshot over HTTP, so a live event can land while it is
  // in flight. Once `syncShares` became subtractive it could act on a stale list in *both*
  // directions, so the live event — which is strictly newer than any snapshot taken before it —
  // wins for the users it names.
  describe("a live share event that races the reconnect snapshot", () => {
    const gated = () => {
      let open: (() => void) | undefined;
      let gate: Promise<void> | null = null;
      return {
        arm: () => { gate = new Promise<void>((resolve) => { open = resolve; }); },
        release: () => { gate = null; open?.(); },
        hook: () => gate ?? Promise.resolve(),
      };
    };

    it("keeps a grant the snapshot predates", async () => {
      const gate = gated();
      const h = makeHarness({ shareFetchGate: gate.hook });
      await h.forwarder.start();

      gate.arm();
      h.socket.emit("connect");
      await settle();
      h.socket.emit("share", {
        machineId: "m-relay", userId: "u-new", role: "collaborator",
        publicKey: h.shareeKp.publicKey, displayName: "New",
      });
      gate.release();
      await settle();

      expect(h.revokeCalls).toEqual([]);
      expect(h.grants().some((g) => g.granteeUserId === "u-new")).toBe(true);
    });

    it("keeps a revocation the snapshot predates", async () => {
      const gate = gated();
      const h = makeHarness({ shareFetchGate: gate.hook });
      h.harnessShares.push({
        machineId: "m-relay", userId: "u-sharee", role: "observer",
        publicKey: h.shareeKp.publicKey, displayName: "Bob",
      });
      await h.forwarder.start();
      const admitsBefore = h.roleCalls.filter((call) => call.userId === "u-sharee").length;
      expect(admitsBefore).toBeGreaterThan(0);

      gate.arm();
      h.socket.emit("connect");
      await settle();
      h.socket.emit("share.revoked", { machineId: "m-relay", userId: "u-sharee" });
      gate.release();
      await settle();

      expect(h.revokeCalls).toEqual(["u-sharee"]);
      // ...and the snapshot, which still listed them, did not put the role back.
      expect(h.roleCalls.filter((call) => call.userId === "u-sharee")).toHaveLength(admitsBefore);
    });
  });

  it("re-publishes a rotated session key only to current relay sharees", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    const staleKp = generateSigningKeyPair();
    h.socket.emit("share", {
      machineId: "m-relay", userId: "u-stale", role: "collaborator",
      publicKey: staleKp.publicKey, displayName: "Stale",
    });
    expect(h.grants().some((g) => g.granteeUserId === "u-stale")).toBe(true);
    h.harnessShares.push({
      machineId: "m-relay", userId: "u-active", role: "collaborator",
      publicKey: h.shareeKp.publicKey, displayName: "Active",
    });

    const rotatedKey = generateSymmetricKey();
    h.sessionKeyStore.rotate("s-1", rotatedKey);
    const before = h.grants().length;
    await h.forwarder.republishSessionKey("s-1", rotatedKey);

    const republished = h.grants().slice(before).filter((grant) => grant.scope === "session");
    expect(republished.map((grant) => grant.granteeUserId).sort()).toEqual(["u-active", "u-owner"]);
    expect(republished.some((grant) => grant.granteeUserId === "u-stale")).toBe(false);
  });

  it("dispatches session.fork socket events to the manager hook", async () => {
    const forks: SessionForkEvent[] = [];
    const h = makeHarness({ handleSessionFork: (event) => forks.push(event) });
    await h.forwarder.start();
    const event: SessionForkEvent = {
      type: "session.fork",
      archiveSessionId: "s-old",
      newSessionId: "s-new",
      parentSessionId: "s-old",
      vendor: "claude",
      cwd: "C:\\repo",
      workspaceId: "w-1",
    };

    h.socket.emit("session.fork", event);
    h.socket.emit("session.fork", { ...event, type: "wrong" });

    expect(forks).toEqual([event]);
  });

  it("dispatches session.rotate-key socket events to the manager hook", async () => {
    const rotations: SessionRotateKeyEvent[] = [];
    const h = makeHarness({ handleSessionRotateKey: (event) => rotations.push(event) });
    await h.forwarder.start();
    const event: SessionRotateKeyEvent = {
      type: "session.rotate-key",
      sessionId: "s-1",
      archiveId: "a-1",
      newKeyId: 1,
    };

    h.socket.emit("session.rotate-key", event);
    h.socket.emit("session.rotate-key", { ...event, type: "wrong" });

    expect(rotations).toEqual([event]);
  });

  it("demuxes senders by relay-stamped id; identities do not clobber (3R)", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    const machineKey = h.openGrant(h.grants().find((g) => g.scope === "machine")!)!;
    const helloA = secretboxSeal(JSON.stringify({ type: "client.hello", userId: "u-a", name: "Alice" }), machineKey);
    h.socket.emit("frame", { type: "relay.frame", scope: "machine", machineId: "m-relay", senderUserId: "u-a", ...helloA });
    const helloB = secretboxSeal(JSON.stringify({ type: "client.hello", userId: "ignored", name: "Bob" }), machineKey);
    h.socket.emit("frame", { type: "relay.frame", scope: "machine", machineId: "m-relay", senderUserId: "u-b", ...helloB });

    const listA = secretboxSeal(JSON.stringify({ type: "session.list" }), machineKey);
    h.socket.emit("frame", { type: "relay.frame", scope: "machine", machineId: "m-relay", senderUserId: "u-a", ...listA });
    const listB = secretboxSeal(JSON.stringify({ type: "session.list" }), machineKey);
    h.socket.emit("frame", { type: "relay.frame", scope: "machine", machineId: "m-relay", senderUserId: "u-b", ...listB });

    expect(h.handled).toHaveLength(2);
    expect(h.handled[0]!.ctx.connectionId).toBe("relay:m-relay:u-a");
    expect(h.handled[0]!.ctx.identity).toEqual({ userId: "u-a", name: "Alice" });
    expect(h.handled[1]!.ctx.connectionId).toBe("relay:m-relay:u-b");
    expect(h.handled[1]!.ctx.identity).toEqual({ userId: "u-b", name: "Bob" }); // verified id wins over hello's userId
  });

  it("addresses replies to the requesting user (targetUserId)", async () => {
    const h = makeHarness();
    await h.forwarder.start();
    const machineKey = h.openGrant(h.grants().find((g) => g.scope === "machine")!)!;
    const list = secretboxSeal(JSON.stringify({ type: "session.list" }), machineKey);
    h.socket.emit("frame", { type: "relay.frame", scope: "machine", machineId: "m-relay", senderUserId: "u-a", ...list });
    const framesBefore = h.frames().length;
    h.handled.at(-1)!.ctx.reply({ type: "session.list.result", sessions: [] });
    const reply = h.frames()[framesBefore]!;
    expect((reply as { targetUserId?: string }).targetUserId).toBe("u-a");
  });

  it("answers a relay-stamped offer with a targeted answer signal", async () => {
    const peers: ReturnType<typeof makeFakePeer>[] = [];
    const h = makeHarness({ peerFactory: (opts) => { const p = makeFakePeer(); p.opts = opts as never; peers.push(p); return p as never; } });
    await h.forwarder.start();
    h.socket.emit("signal", {
      type: "relay.signal", machineId: "m-relay", peerId: "p-1", senderUserId: "u-owner",
      body: { kind: "offer", sdp: "v=0-offer" },
    });
    await settle();
    await settle(); // ice fetch + path start are async
    expect(peers).toHaveLength(1);
    expect(peers[0]!.opts!.role).toBe("answerer");
    expect(peers[0]!.opts!.iceServers).toEqual([{ urls: ["stun:s:3478"] }]);
    expect(peers[0]!.accepted).toEqual([{ sdp: "v=0-offer", type: "offer" }]);
    peers[0]!.fireAnswer();
    // the inbound offer is also recorded in sent (the fake socket records all "signal" emits) - pick the answer
    const answer = h.socket.sent
      .filter((m) => m.event === "signal")
      .map((m) => m.payload as { targetUserId?: string; peerId: string; body: { kind: string } })
      .find((p) => p.body.kind === "answer")!;
    expect(answer.targetUserId).toBe("u-owner");
    expect(answer.peerId).toBe("p-1");
  });

  it("forces relay-only answerer peers when configured machine-wide", async () => {
    const peers: ReturnType<typeof makeFakePeer>[] = [];
    const h = makeHarness({
      relayOnly: true,
      peerFactory: (opts) => { const p = makeFakePeer(); p.opts = opts as never; peers.push(p); return p as never; },
    });
    await h.forwarder.start();
    h.socket.emit("signal", {
      type: "relay.signal", machineId: "m-relay", peerId: "p-1", senderUserId: "u-owner",
      body: { kind: "offer", sdp: "v=0" }, // offer does NOT request relayOnly
    });
    await settle(); await settle();
    expect((peers[0]!.opts as { relayOnly?: boolean }).relayOnly).toBe(true);
  });

  it("logs a structured line when a channel opens and closes", async () => {
    const peers: ReturnType<typeof makeFakePeer>[] = [];
    const logs: string[] = [];
    const h = makeHarness({
      log: (line) => logs.push(line),
      peerFactory: () => { const p = makeFakePeer(); peers.push(p); return p as never; },
    });
    await h.forwarder.start();
    h.socket.emit("signal", {
      type: "relay.signal", machineId: "m-relay", peerId: "p-1", senderUserId: "u-owner",
      body: { kind: "offer", sdp: "v=0" },
    });
    await settle(); await settle();
    peers[0]!.fireOpen();
    expect(logs.some((l) => l.includes("data path open") && l.includes("user=u-owner"))).toBe(true);
    peers[0]!.fireClose();
    expect(logs.some((l) => l.includes("data path closed") && l.includes("user=u-owner"))).toBe(true);
  });

  it("ignores unstamped offers (no relay-verified sender)", async () => {
    const peers: unknown[] = [];
    const h = makeHarness({ peerFactory: () => { const p = makeFakePeer(); peers.push(p); return p as never; } });
    await h.forwarder.start();
    h.socket.emit("signal", { type: "relay.signal", machineId: "m-relay", peerId: "p-1", body: { kind: "offer", sdp: "v=0" } });
    await settle();
    expect(peers).toHaveLength(0);
  });

  it("a new offer for the same user replaces the old path", async () => {
    const peers: ReturnType<typeof makeFakePeer>[] = [];
    const h = makeHarness({ peerFactory: () => { const p = makeFakePeer(); peers.push(p); return p as never; } });
    await h.forwarder.start();
    const offer = (peerId: string) => ({
      type: "relay.signal", machineId: "m-relay", peerId, senderUserId: "u-owner", body: { kind: "offer", sdp: "v=0" },
    });
    h.socket.emit("signal", offer("p-1"));
    await settle(); await settle();
    h.socket.emit("signal", offer("p-2"));
    await settle(); await settle();
    expect(peers).toHaveLength(2);
    expect(peers[0]!.closed).toBe(true);
    expect(peers[1]!.closed).toBe(false);
  });

  it("attributes channel frames to the channel-bound user, ignoring any in-frame sender", async () => {
    const peers: ReturnType<typeof makeFakePeer>[] = [];
    const h = makeHarness({ peerFactory: () => { const p = makeFakePeer(); peers.push(p); return p as never; } });
    await h.forwarder.start();
    h.socket.emit("signal", { type: "relay.signal", machineId: "m-relay", peerId: "p-1", senderUserId: "u-owner", body: { kind: "offer", sdp: "v=0" } });
    await settle(); await settle();
    peers[0]!.fireOpen();

    const machineGrant = h.grants().find((g) => g.scope === "machine")!;
    const machineKey = h.openGrant(machineGrant)!;
    const sealed = secretboxSeal(JSON.stringify({ type: "session.list" }), machineKey);
    peers[0]!.fireMessage(JSON.stringify({
      type: "relay.frame", scope: "machine", machineId: "m-relay",
      senderUserId: "u-evil", // must be ignored - the channel binding wins
      nonce: sealed.nonce, ciphertext: sealed.ciphertext,
    }));
    await settle();
    expect(h.handled).toHaveLength(1);
    expect(h.handled[0]!.command.type).toBe("session.list");
    expect(h.handled[0]!.ctx.connectionId).toBe("relay:m-relay:u-owner");
    expect(h.handled[0]!.ctx.identity?.userId).toBe("u-owner");
  });

  it("targeted replies ride the open channel and fall back to the socket when closed", async () => {
    const peers: ReturnType<typeof makeFakePeer>[] = [];
    const h = makeHarness({ peerFactory: () => { const p = makeFakePeer(); peers.push(p); return p as never; } });
    await h.forwarder.start();
    h.socket.emit("signal", { type: "relay.signal", machineId: "m-relay", peerId: "p-1", senderUserId: "u-owner", body: { kind: "offer", sdp: "v=0" } });
    await settle(); await settle();
    peers[0]!.fireOpen();

    const machineKey = h.openGrant(h.grants().find((g) => g.scope === "machine")!)!;
    const sealed = secretboxSeal(JSON.stringify({ type: "session.list" }), machineKey);
    peers[0]!.fireMessage(JSON.stringify({
      type: "relay.frame", scope: "machine", machineId: "m-relay", nonce: sealed.nonce, ciphertext: sealed.ciphertext,
    }));
    await settle();
    const socketFramesBefore = h.frames().length;
    h.handled[0]!.ctx.reply({ type: "session.list.result", sessions: [] });
    expect(peers[0]!.sent).toHaveLength(1); // reply rode the channel
    expect(h.frames()).toHaveLength(socketFramesBefore); // not the socket
    const reply = JSON.parse(peers[0]!.sent[0]!) as { nonce: string; ciphertext: string };
    expect(JSON.parse(secretboxOpen({ nonce: reply.nonce, ciphertext: reply.ciphertext }, machineKey)!))
      .toEqual({ type: "session.list.result", sessions: [] });

    peers[0]!.fireClose();
    h.handled[0]!.ctx.reply({ type: "session.list.result", sessions: [] });
    expect(peers[0]!.sent).toHaveLength(1); // channel closed: not used
    const socketReply = h.frames().at(-1)! as { targetUserId?: string };
    expect(socketReply.targetUserId).toBe("u-owner"); // floor reply, 3R-targeted
  });

  /**
   * §7.11. `FsManager` streams a file back in 1 MiB frames and SCTP will not carry a message over
   * 256 KiB, so before this every byte of a P2P file read fell back to the relay hop the data
   * channel exists to avoid.
   */
  describe("oversized bulk payloads on the data channel", () => {
    const BIG = Uint8Array.from({ length: 1024 * 1024 }, (_, i) => (i * 13 + (i >> 9)) % 256);
    const BIG_HEADER = { type: "fs.readFile.chunk", requestId: "r-big", seq: 2, final: true } as const;

    /** A started forwarder with one open answerer channel for `u-owner`. */
    async function withChannel() {
      const peers: ReturnType<typeof makeFakePeer>[] = [];
      const h = makeHarness({ peerFactory: () => { const p = makeFakePeer(); peers.push(p); return p as never; } });
      await h.forwarder.start();
      const offer = async (peerId: string) => {
        h.socket.emit("signal", {
          type: "relay.signal", machineId: "m-relay", peerId, senderUserId: "u-owner",
          body: { kind: "offer", sdp: "v=0" },
        });
        await settle(); await settle();
        peers.at(-1)!.fireOpen();
      };
      await offer("p-1");
      const machineKey = h.openGrant(h.grants().find((g) => g.scope === "machine")!)!;
      /** Deliver a client command over the channel, sealed as the real client seals it. */
      const inbound = (command: unknown) => {
        const sealed = secretboxSeal(JSON.stringify(command), machineKey);
        peers.at(-1)!.fireMessage(JSON.stringify({
          type: "relay.frame", scope: "machine", machineId: "m-relay",
          nonce: sealed.nonce, ciphertext: sealed.ciphertext,
        }));
      };
      return { h, peers, machineKey, offer, inbound };
    }

    it("splits an oversized reply into chunks rather than dropping to the relay hop", async () => {
      const { h, peers, machineKey, inbound } = await withChannel();
      inbound({ type: "session.list" });
      await settle();
      const socketFramesBefore = h.frames().length;

      h.handled.at(-1)!.ctx.replyBinary!(BIG_HEADER, BIG);

      expect(peers[0]!.sent.length).toBeGreaterThan(1);
      expect(h.frames()).toHaveLength(socketFramesBefore); // none of it took the relay hop

      const reassembler = new BinaryChunkReassembler();
      const restored = peers[0]!.sent.map((wire) => {
        expect(exceedsMessageLimit(wire)).toBe(false);
        const frame = JSON.parse(wire) as { nonce: string; ciphertext: string };
        const envelope = JSON.parse(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, machineKey)!) as
          { header: { type: string } };
        expect(envelope.header.type).toBe(TRANSPORT_CHUNK);
        return reassembler.accept(fromBinaryEnvelope(envelope as never)!);
      }).filter((frame) => frame !== null);

      expect(restored).toHaveLength(1);
      expect(restored[0]!.header).toEqual(BIG_HEADER);
      expect(Buffer.from(restored[0]!.payload).equals(Buffer.from(BIG))).toBe(true);
    });

    it("hands handleBinary the frame the client sent, not the chunks it arrived in", async () => {
      const { h, inbound } = await withChannel();
      for (const chunk of chunkBinaryFrame({ ...BIG_HEADER, type: "fs.writeFile.chunk" }, BIG)!) inbound(chunk);
      await settle();

      expect(h.binaries).toHaveLength(1);
      expect(h.binaries[0]!.frame.header.type).toBe("fs.writeFile.chunk");
      expect(Buffer.from(h.binaries[0]!.frame.payload).equals(Buffer.from(BIG))).toBe(true);
      expect(h.binaries[0]!.ctx.connectionId).toBe("relay:m-relay:u-owner");
    });

    it("still delivers an unchunked binary frame untouched", async () => {
      const { h, inbound } = await withChannel();
      const small = Uint8Array.from({ length: 512 }, (_, i) => i % 256);
      inbound(toBinaryEnvelope({ type: "fs.writeFile.chunk", requestId: "r-s", seq: 0, final: true }, small));
      await settle();

      expect(h.binaries).toHaveLength(1);
      expect(Buffer.from(h.binaries[0]!.frame.payload).equals(Buffer.from(small))).toBe(true);
    });

    it("drops a half-assembled transfer when that sender's channel is replaced", async () => {
      const { h, offer, inbound } = await withChannel();
      const chunks = chunkBinaryFrame({ ...BIG_HEADER, type: "fs.writeFile.chunk" }, BIG)!;
      for (const chunk of chunks.slice(0, -1)) inbound(chunk);
      await settle();
      expect(h.binaries).toHaveLength(0);

      await offer("p-2"); // the client redialled; the old channel's group can never complete
      for (const chunk of chunks) inbound(chunk); // a full retry over the new channel
      await settle();

      // Exactly one frame, assembled from the retry — the abandoned prefix contributed nothing.
      expect(h.binaries).toHaveLength(1);
      expect(Buffer.from(h.binaries[0]!.frame.payload).equals(Buffer.from(BIG))).toBe(true);
    });
  });

  /**
   * §7.13. The reply direction with **no data channel at all** — relay-only privacy mode, a
   * restrictive NAT, a peer without `node-datachannel`. Every byte then takes the socket floor, and
   * an unsplit 1 MiB `fs.readFile` frame there did not merely fail: socket.io answers an oversized
   * packet by closing the connection, and the daemon's uplink is **one socket for the whole
   * machine**. One oversized reply to one viewer ended every session for everybody.
   */
  describe("oversized bulk payloads on the socket floor", () => {
    const BIG = Uint8Array.from({ length: 1024 * 1024 }, (_, i) => (i * 13 + (i >> 9)) % 256);
    const BIG_HEADER = { type: "fs.readFile.chunk", requestId: "r-floor", seq: 0, final: true } as const;

    /** A started forwarder with a command in flight from `u-owner`, and no peer backend. */
    async function onTheFloor(extra: { log?: (line: string) => void } = {}) {
      const h = makeHarness(extra);
      await h.forwarder.start();
      const machineKey = h.openGrant(h.grants().find((g) => g.scope === "machine")!)!;
      const sealed = secretboxSeal(JSON.stringify({ type: "session.list" }), machineKey);
      h.socket.emit("frame", {
        type: "relay.frame", scope: "machine", machineId: "m-relay",
        senderUserId: "u-owner", nonce: sealed.nonce, ciphertext: sealed.ciphertext,
      });
      await settle();
      return { h, machineKey, ctx: h.handled.at(-1)!.ctx };
    }

    it("splits a reply that would have closed the uplink, and reassembles byte-identically", async () => {
      const { h, machineKey, ctx } = await onTheFloor();
      const before = h.frames().length;

      ctx.replyBinary!(BIG_HEADER, BIG);

      const emitted = h.frames().slice(before);
      expect(emitted.length).toBeGreaterThan(1);
      const reassembler = new BinaryChunkReassembler();
      const restored = emitted.map((frame) => {
        expect(exceedsMessageLimit(JSON.stringify(frame))).toBe(false);
        expect(frame.targetUserId).toBe("u-owner"); // still 3R-targeted, chunk by chunk
        const envelope = JSON.parse(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, machineKey)!) as
          { header: { type: string } };
        expect(envelope.header.type).toBe(TRANSPORT_CHUNK);
        return reassembler.accept(fromBinaryEnvelope(envelope as never)!);
      }).filter((frame) => frame !== null);

      expect(restored).toHaveLength(1);
      expect(restored[0]!.header).toEqual(BIG_HEADER);
      expect(Buffer.from(restored[0]!.payload).equals(Buffer.from(BIG))).toBe(true);
    });

    it("leaves an ordinary reply unsplit", async () => {
      const { h, machineKey, ctx } = await onTheFloor();
      const before = h.frames().length;

      ctx.reply({ type: "session.list.result", sessions: [] });

      const emitted = h.frames().slice(before);
      expect(emitted).toHaveLength(1);
      expect(JSON.parse(secretboxOpen({ nonce: emitted[0]!.nonce, ciphertext: emitted[0]!.ciphertext }, machineKey)!))
        .toEqual({ type: "session.list.result", sessions: [] });
    });

    /**
     * A broadcast splits too. A group id names one *sender's* transfer, this daemon is one process
     * minting them from one counter, and every member of the room receives the whole group — so
     * each of them reassembles the same frame from their own reassembler, exactly as they would a
     * targeted one. Leaving broadcasts unsplit would have left an oversized one on the old path:
     * emitted whole, and refused by the relay.
     */
    it("splits an untargeted reply as well, keeping it untargeted", async () => {
      const { h, machineKey, ctx } = await onTheFloor();
      const before = h.frames().length;

      // The legacy unstamped reply channel: `replyContextFor(undefined)`, no targetUserId.
      const untargeted = h.forwarder as unknown as {
        replyContextFor(sender: string | undefined): ReplyContext;
      };
      void ctx;
      untargeted.replyContextFor(undefined).replyBinary!(BIG_HEADER, BIG);

      const emitted = h.frames().slice(before);
      expect(emitted.length).toBeGreaterThan(1);
      const reassembler = new BinaryChunkReassembler();
      const restored = emitted.map((frame) => {
        expect(exceedsMessageLimit(JSON.stringify(frame))).toBe(false);
        expect(frame.targetUserId).toBeUndefined(); // still a broadcast, chunk by chunk
        const envelope = JSON.parse(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, machineKey)!) as
          { header: { type: string } };
        return reassembler.accept(fromBinaryEnvelope(envelope as never)!);
      }).filter((frame) => frame !== null);

      expect(restored).toHaveLength(1);
      expect(Buffer.from(restored[0]!.payload).equals(Buffer.from(BIG))).toBe(true);
    });

    it("drops an unsplittable reply over the relay ceiling rather than emitting it", async () => {
      const lines: string[] = [];
      const { h, ctx } = await onTheFloor({ log: (line) => lines.push(line) });
      const before = h.frames().length;

      // A `transport.chunk` is never nested, so this one has no split available.
      ctx.replyBinary!(
        { type: TRANSPORT_CHUNK, requestId: "chk-huge", seq: 0, final: true },
        Uint8Array.from({ length: 900 * 1024 }, (_, i) => i % 256),
      );

      expect(h.frames()).toHaveLength(before); // nothing went out
      expect(lines.some((line) => line.includes("relay frame budget"))).toBe(true);
    });
  });

  /**
   * §7.14. The text path. A `session.event` is unbounded by construction — it carries whatever the
   * vendor produced — and several MB is not exotic: a `permission_request` quotes a `Write` tool's
   * whole `content` (the approval gate caps a hook body at 4 MiB), and a mirrored `transcript_line`
   * or `tool_result` comes from a tailer that emits lines up to 8 MiB. Every one of those was
   * dropped by the sender, because no reassembly was defined for a text frame.
   */
  describe("an oversized session.event", () => {
    const eventOf = (payloadBytes: number, seq = 412) => ({
      type: "session.event" as const,
      sessionId: "s-1",
      seq,
      ts: "2026-08-14T00:00:00.000Z",
      event: { kind: "tool_result" as const, data: { output: "x".repeat(payloadBytes) } },
    });

    async function started(extra: { log?: (line: string) => void } = {}) {
      const h = makeHarness(extra);
      await h.forwarder.start();
      const sessionKey = h.openGrant(h.grants().find((g) => g.scope === "session")!)!;
      const machineKey = h.openGrant(h.grants().find((g) => g.scope === "machine")!)!;
      return { h, sessionKey, machineKey };
    }

    /** The events a client would end up with, given the frames the daemon emitted. */
    function received(frames: RelayFrame[], key: string): unknown[] {
      const reassembler = new BinaryChunkReassembler();
      const out: unknown[] = [];
      for (const frame of frames) {
        expect(exceedsMessageLimit(JSON.stringify(frame), MAX_RELAY_FRAME_BYTES)).toBe(false);
        const message = JSON.parse(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, key)!) as
          { type: string; header?: { type: string } };
        if (message.type !== "binary.frame") { out.push(message); continue; }
        const complete = reassembler.accept(fromBinaryEnvelope(message as never)!);
        if (!complete) continue;
        const text = textFromFrame(complete);
        out.push(text === null ? complete : JSON.parse(text));
      }
      expect(reassembler.pendingBytes).toBe(0); // nothing left half-assembled
      return out;
    }

    it("splits it across carriers, and the client rebuilds the event it was", async () => {
      const { h, sessionKey } = await started();
      const event = eventOf(2 * 1024 * 1024);
      const before = h.frames().length;

      h.lifecycle.emit("event", event);

      const emitted = h.frames().slice(before);
      expect(emitted.length).toBeGreaterThan(1);
      for (const frame of emitted) expect(frame.sessionId).toBe("s-1"); // routed and sealed per chunk
      expect(received(emitted, sessionKey)).toEqual([event]);
    });

    /**
     * The compatibility guarantee, stated as a test: chunking is used **only** where the frame
     * would otherwise be dropped. A text event between the data channel's 262144 and the relay's
     * frame budget crosses the socket whole today, and splitting it would stop it reaching a peer
     * that predates §7.14 — a regression bought for one hop's latency.
     */
    it("leaves an event the floor can already carry whole", async () => {
      const { h, sessionKey } = await started();
      const event = eventOf(400 * 1024);
      const before = h.frames().length;

      h.lifecycle.emit("event", event);

      const emitted = h.frames().slice(before);
      expect(emitted).toHaveLength(1);
      expect(JSON.parse(secretboxOpen({ nonce: emitted[0]!.nonce, ciphertext: emitted[0]!.ciphertext }, sessionKey)!))
        .toEqual(event);
    });

    /**
     * Beyond the split there is still a ceiling — the receiver refuses a group over its per-message
     * cap — and a transcript that silently skips a `seq` is indistinguishable from one that never
     * had it. So the hole is named where the event would have been.
     */
    it("leaves a marker in the transcript when it is too large even to split", async () => {
      const lines: string[] = [];
      const { h, sessionKey } = await started({ log: (line) => lines.push(line) });
      const before = h.frames().length;

      h.lifecycle.emit("event", eventOf(9 * 1024 * 1024, 77));

      const emitted = h.frames().slice(before);
      expect(emitted).toHaveLength(1); // the marker, and nothing of the event itself
      const marker = received(emitted, sessionKey)[0] as
        { type: string; seq: number; event: { kind: string; data: { message: string } } };
      expect(marker.type).toBe("session.event");
      expect(marker.seq).toBe(77); // the position the missing event held
      expect(marker.event.kind).toBe("error");
      expect(marker.event.data.message).toContain("could not be delivered over the relay");
      expect(marker.event.data.message).toContain("tool_result"); // what was lost
      expect(lines.some((line) => line.includes("too large to split"))).toBe(true);
    });

    it("logs the split, because a peer that predates it will drop what it just sent", async () => {
      const lines: string[] = [];
      const { h } = await started({ log: (line) => lines.push(line) });

      h.lifecycle.emit("event", eventOf(2 * 1024 * 1024));

      expect(lines.some((line) => line.includes("transport.chunk carriers"))).toBe(true);
    });

    /** The other direction: a multi-MB paste in a prompt, arriving as carriers. */
    it("rebuilds an oversized command a client split, and never mistakes it for a payload", async () => {
      const { h, sessionKey } = await started();
      const command = {
        type: "session.input" as const,
        sessionId: "s-1", userId: "u-owner", clientMsgId: "c-1",
        text: "p".repeat(2 * 1024 * 1024),
      };

      for (const chunk of chunkTextFrame(JSON.stringify(command), { machineId: "m-relay", sessionId: "s-1" })!) {
        const sealed = secretboxSeal(JSON.stringify(chunk), sessionKey);
        h.socket.emit("frame", {
          type: "relay.frame", scope: "session", machineId: "m-relay", sessionId: "s-1",
          senderUserId: "u-owner", nonce: sealed.nonce, ciphertext: sealed.ciphertext,
        });
      }
      await settle();

      expect(h.handled.map((entry) => entry.command)).toEqual([command]);
      expect(h.binaries).toHaveLength(0); // a text carrier is not a bulk payload
      expect(h.handled[0]!.ctx.connectionId).toBe("relay:m-relay:u-owner");
    });

    /** A text carrier is not a way around the never-nested rule, or one message could unfold. */
    it("refuses a binary frame smuggled inside a text carrier", async () => {
      const { h, machineKey } = await started();
      const smuggled = toBinaryEnvelope({ type: "fs.writeFile.chunk", requestId: "r-x", final: true }, Uint8Array.from([1, 2, 3]));

      for (const chunk of chunkTextFrame(JSON.stringify(smuggled), { machineId: "m-relay" })!) {
        const sealed = secretboxSeal(JSON.stringify(chunk), machineKey);
        h.socket.emit("frame", {
          type: "relay.frame", scope: "machine", machineId: "m-relay",
          senderUserId: "u-owner", nonce: sealed.nonce, ciphertext: sealed.ciphertext,
        });
      }
      await settle();

      expect(h.binaries).toHaveLength(0);
      expect(h.handled).toHaveLength(0);
    });
  });

  describe("writer lease (F1)", () => {
    const helloOf = (h: ReturnType<typeof makeHarness>) =>
      h.socket.sent.find((m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.hello")!
        .payload as { fenceEpoch?: number; writerId?: string };

    it("claims a lease, presents it on hello, and publishes it for the archiver", async () => {
      const h = makeHarness({ machineId: "m-lease", claimWriterLease: async () => ({ fenceEpoch: 9, writerId: "w-1" }) });
      try {
        await h.forwarder.start();
        expect(helloOf(h)).toMatchObject({ fenceEpoch: 9, writerId: "w-1" });
        // The archive HTTP client is built elsewhere, so the lease is handed over through
        // the process registry.
        expect(writerLeaseFor("m-lease")).toEqual({ fenceEpoch: 9, writerId: "w-1" });
      } finally {
        revokeWriterLease("m-lease");
      }
    });

    it("runs unfenced when the state-dir counter cannot be persisted", async () => {
      const logged: string[] = [];
      const h = makeHarness({
        machineId: "m-nocounter",
        log: (line) => logged.push(line),
        claimWriterLease: async () => { throw new Error("EACCES"); },
      });
      await h.forwarder.start();
      expect(helloOf(h).fenceEpoch).toBeUndefined();
      expect(writerLeaseFor("m-nocounter")).toBeUndefined();
      expect(logged.join("\n")).toContain("writer lease");
    });

    it("treats a relay fence as terminal: revokes the lease and stops reconnecting", async () => {
      const logged: string[] = [];
      const fenced: { fenceEpoch: number }[] = [];
      const h = makeHarness({
        machineId: "m-fenced",
        log: (line) => logged.push(line),
        onFenced: (event) => fenced.push(event),
        claimWriterLease: async () => ({ fenceEpoch: 2, writerId: "w-old" }),
      });
      try {
        await h.forwarder.start();
        expect(writerLeaseFor("m-fenced")).toBeDefined();
        const helloCount = h.socket.sent.filter((m) => (m.payload as { type: string })?.type === "uplink.hello").length;

        h.socket.emit("fenced", {
          type: "machine.fenced", machineId: "m-fenced", reason: "identity-fenced", fenceEpoch: 3,
        });
        await settle();

        expect(fenced).toEqual([{ type: "machine.fenced", machineId: "m-fenced", reason: "identity-fenced", fenceEpoch: 3 }]);
        expect(logged.join("\n")).toContain("identity-fenced");
        // The archiver must stop presenting a lease this daemon no longer holds.
        expect(writerLeaseFor("m-fenced")).toBeUndefined();
        expect(h.socket.connected).toBe(false);

        // A reconnect would only be fenced again, and the surviving host is archiving.
        h.socket.connect();
        await settle();
        const after = h.socket.sent.filter((m) => (m.payload as { type: string })?.type === "uplink.hello").length;
        expect(after).toBe(helloCount);
        expect(h.socket.connected).toBe(false);
      } finally {
        revokeWriterLease("m-fenced");
      }
    });

    it("ignores a stale fence notice for an epoch it has already superseded", async () => {
      const h = makeHarness({ machineId: "m-stale", claimWriterLease: async () => ({ fenceEpoch: 12, writerId: "w-new" }) });
      try {
        await h.forwarder.start();
        // Broadcast aimed at our predecessor, delivered late by a second relay node.
        h.socket.emit("fenced", {
          type: "machine.fenced", machineId: "m-stale", reason: "identity-fenced", fenceEpoch: 11,
        });
        await settle();
        expect(writerLeaseFor("m-stale")).toEqual({ fenceEpoch: 12, writerId: "w-new" });
        expect(h.socket.connected).toBe(true);
      } finally {
        revokeWriterLease("m-stale");
      }
    });

    it("ignores a fence aimed at a different machine id", async () => {
      const h = makeHarness({ machineId: "m-keep", claimWriterLease: async () => ({ fenceEpoch: 1, writerId: "w-keep" }) });
      try {
        await h.forwarder.start();
        h.socket.emit("fenced", {
          type: "machine.fenced", machineId: "m-other", reason: "identity-fenced", fenceEpoch: 5,
        });
        await settle();
        expect(writerLeaseFor("m-keep")).toBeDefined();
        expect(h.socket.connected).toBe(true);
      } finally {
        revokeWriterLease("m-keep");
      }
    });
  });

  describe("relay viewer departure", () => {
    /**
     * The relay is the only witness to a relay viewer leaving, so this signal is the whole of the
     * daemon's retirement path for them. The connection id has to match the one `replyContextFor`
     * mints, or the manager retires nothing at all and the ghost survives.
     */
    it("retires the manager connection for the departing user's session", async () => {
      const h = makeHarness({ machineId: "m-relay" });
      await h.forwarder.start();
      h.socket.emit("viewer.left", { type: "relay.viewer.left", machineId: "m-relay", sessionId: "s-1", userId: "u-remote" });
      await settle();
      expect(h.released).toEqual([{ connectionId: "relay:m-relay:u-remote", sessionId: "s-1" }]);
    });

    /**
     * A departure names one session, but the daemon's cached identity for a relay sender is per-user
     * and shared by every session they are attached to. Evicting it here would strip the display name
     * from their other sessions, and a departure racing a reconnect would delete an identity the new
     * socket had just established.
     */
    it("keeps the departing user's cached display name for their other sessions", async () => {
      const h = makeHarness({ machineId: "m-relay", listSessions: () => [SUMMARY, { ...SUMMARY, sessionId: "s-2" }] });
      await h.forwarder.start();
      const machineKey = h.openGrant(h.grants().find((g) => g.scope === "machine")!)!;
      const hello = secretboxSeal(JSON.stringify({ type: "client.hello", userId: "u-remote", name: "Remote Rita" }), machineKey);
      h.socket.emit("frame", { type: "relay.frame", scope: "machine", machineId: "m-relay", senderUserId: "u-remote", ...hello });

      h.socket.emit("viewer.left", { type: "relay.viewer.left", machineId: "m-relay", sessionId: "s-1", userId: "u-remote" });
      await settle();

      const list = secretboxSeal(JSON.stringify({ type: "session.list" }), machineKey);
      h.socket.emit("frame", { type: "relay.frame", scope: "machine", machineId: "m-relay", senderUserId: "u-remote", ...list });
      expect(h.handled.at(-1)!.ctx.identity).toEqual({ userId: "u-remote", name: "Remote Rita" });
    });

    it("ignores a departure for another machine, an unowned session, or a malformed payload", async () => {
      const h = makeHarness({ machineId: "m-relay" });
      await h.forwarder.start();
      h.socket.emit("viewer.left", { type: "relay.viewer.left", machineId: "m-other", sessionId: "s-1", userId: "u-remote" });
      h.socket.emit("viewer.left", { type: "relay.viewer.left", machineId: "m-relay", sessionId: "not-ours", userId: "u-remote" });
      h.socket.emit("viewer.left", { machineId: "m-relay", sessionId: "s-1" });
      await settle();
      expect(h.released).toEqual([]);
    });
  });
});
