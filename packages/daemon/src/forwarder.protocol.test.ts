// The relay half of the wire hardening: the version gate on a transport that has no socket to
// close, and bulk payloads travelling as sealed `binary.frame` envelopes.
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  b64, boxOpen, convertPublicKey, convertSecretKey,
  generateSigningKeyPair, secretboxOpen, secretboxSeal,
} from "@cadre/crypto";
import type { ClientCommandMsg, KeyGrant, RelayFrame } from "@cadre/protocol";
import { toBinaryEnvelope } from "@cadre/transport";
import type { BinaryFrameMessage, ReplyContext } from "@cadre/transport";
import { SessionKeyStore } from "./archive/key-store.js";
import { RelayForwarder } from "./forwarder.js";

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
    return realEmit(event, payload);
  };
  return socket;
}

function makeHarness(extra: { protocolVersion?: string } = {}) {
  const machineKp = generateSigningKeyPair();
  const ownerKp = generateSigningKeyPair();
  const machineId = "m-proto";
  const nonce = b64(crypto.getRandomValues(new Uint8Array(32)));
  const fetchImpl = vi.fn(async (url: string) => {
    if (url.endsWith("/auth/challenge")) return { ok: true, json: async () => ({ challengeId: "c-1", nonce }) };
    if (url.endsWith("/auth/verify")) return { ok: true, json: async () => ({ token: "jwt-token" }) };
    if (url.endsWith(`/machines/${machineId}/shares`)) return { ok: true, json: async () => [] };
    if (url.endsWith(`/machines/${machineId}/owner`)) {
      return { ok: true, json: async () => ({ userId: "u-owner", publicKey: ownerKp.publicKey, displayName: "Owner" }) };
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const socket = makeFakeSocket();
  const handled: { command: ClientCommandMsg; ctx: ReplyContext }[] = [];
  const binaries: { frame: BinaryFrameMessage; ctx: ReplyContext }[] = [];
  const forwarder = new RelayForwarder({
    relayUrl: "http://relay.test", machineId, bindingId: "binding-1",
    publicKey: machineKp.publicKey, secretKey: machineKp.secretKey,
    listSessions: () => [],
    onEvent: () => () => undefined,
    handle: (command, ctx) => handled.push({ command, ctx }),
    handleBinary: (frame, ctx) => binaries.push({ frame: { header: frame.header, payload: Uint8Array.from(frame.payload) }, ctx }),
    fetchImpl: fetchImpl as unknown as typeof fetch,
    socketFactory: () => socket as never,
    sessionKeyStore: new SessionKeyStore(),
    claimWriterLease: async () => ({ fenceEpoch: 7, writerId: "w-proto" }),
    ...(extra.protocolVersion === undefined ? {} : { protocolVersion: extra.protocolVersion }),
  });
  const grants = (): KeyGrant[] => socket.sent
    .filter((m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.key.grant")
    .map((m) => (m.payload as { grant: KeyGrant }).grant);
  const machineKey = (): string => {
    const grant = grants().find((g) => g.scope === "machine")!;
    return boxOpen({ ciphertext: grant.boxedKey, nonce: grant.nonce },
      convertPublicKey(grant.senderPublicKey)!, convertSecretKey(ownerKp.secretKey))!;
  };
  const frames = (): RelayFrame[] => socket.sent.filter((m) => m.event === "frame").map((m) => m.payload as RelayFrame);
  /** Deliver a client command as the relay would: sealed, machine-scoped, sender-stamped. */
  const deliver = (command: unknown, senderUserId = "u-owner"): void => {
    const sealed = secretboxSeal(JSON.stringify(command), machineKey());
    socket.emit("frame", { type: "relay.frame", scope: "machine", machineId, senderUserId, ...sealed });
  };
  const opened = (frame: RelayFrame): unknown =>
    JSON.parse(secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, machineKey())!);
  return { forwarder, socket, handled, binaries, frames, deliver, opened, machineId };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("RelayForwarder — protocol version gate", () => {
  it("accepts a hello declaring the same version, and a patch-level difference", async () => {
    const h = makeHarness({ protocolVersion: "0.1.0" });
    await h.forwarder.start();

    h.deliver({ type: "client.hello", userId: "u-owner", name: "Owner", protocolVersion: "0.1.4" });
    h.deliver({ type: "session.list" });
    await settle();

    expect(h.handled.map((x) => x.command.type)).toEqual(["session.list"]);
    expect(h.frames().some((f) => JSON.stringify(h.opened(f)).includes("protocol.mismatch"))).toBe(false);
  });

  it("refuses a minor difference: replies with the mismatch and drops everything after", async () => {
    const h = makeHarness({ protocolVersion: "0.1.0" });
    await h.forwarder.start();

    h.deliver({ type: "client.hello", userId: "u-owner", name: "Owner", protocolVersion: "0.2.0" });
    h.deliver({ type: "session.list" });
    await settle();

    expect(h.handled).toHaveLength(0);
    const mismatch = h.frames().map((f) => h.opened(f)).find(
      (e): e is { type: string; daemonVersion: string; clientVersion: string; reason: string; hint: string } =>
        (e as { type?: string }).type === "daemon.protocol.mismatch",
    );
    expect(mismatch).toBeDefined();
    expect(mismatch!.daemonVersion).toBe("0.1.0");
    expect(mismatch!.clientVersion).toBe("0.2.0");
    expect(mismatch!.reason).toContain("0.2.0");
    expect(mismatch!.hint.length).toBeGreaterThan(0);
    // Targeted at the offending sender only, not broadcast to the machine room.
    const refusal = h.frames().find((f) => (h.opened(f) as { type?: string }).type === "daemon.protocol.mismatch")!;
    expect(refusal.targetUserId).toBe("u-owner");
  });

  it("refuses only the offending sender, not every client on the uplink", async () => {
    const h = makeHarness({ protocolVersion: "0.1.0" });
    await h.forwarder.start();

    h.deliver({ type: "client.hello", userId: "u-old", name: "Old", protocolVersion: "0.2.0" }, "u-old");
    h.deliver({ type: "session.list" }, "u-old");
    h.deliver({ type: "client.hello", userId: "u-owner", name: "Owner", protocolVersion: "0.1.0" }, "u-owner");
    h.deliver({ type: "session.list" }, "u-owner");
    await settle();

    expect(h.handled).toHaveLength(1);
    expect(h.handled[0]!.ctx.identity?.userId).toBe("u-owner");
  });

  it("lets a refused sender back in once it says hello with a compatible version", async () => {
    const h = makeHarness({ protocolVersion: "0.1.0" });
    await h.forwarder.start();

    h.deliver({ type: "client.hello", userId: "u-owner", name: "Owner", protocolVersion: "0.2.0" });
    h.deliver({ type: "session.list" });
    await settle();
    expect(h.handled).toHaveLength(0);

    h.deliver({ type: "client.hello", userId: "u-owner", name: "Owner", protocolVersion: "0.1.0" });
    h.deliver({ type: "session.list" });
    await settle();
    expect(h.handled).toHaveLength(1);
  });

  it("keeps an unversioned hello working — the existing-client promise", async () => {
    const h = makeHarness({ protocolVersion: "9.9.9" });
    await h.forwarder.start();

    h.deliver({ type: "client.hello", userId: "u-owner", name: "Owner" });
    h.deliver({ type: "session.list" });
    await settle();

    expect(h.handled.map((x) => x.command.type)).toEqual(["session.list"]);
    expect(h.frames().some((f) => (h.opened(f) as { type?: string }).type === "daemon.protocol.mismatch")).toBe(false);
  });
});

describe("RelayForwarder — binary frames", () => {
  const PAYLOAD = Uint8Array.from({ length: 300 }, (_, i) => (i * 13) % 256);

  it("decodes an inbound binary.frame into handleBinary, byte-for-byte", async () => {
    const h = makeHarness();
    await h.forwarder.start();

    h.deliver(toBinaryEnvelope({ type: "fs.writeFile.chunk", requestId: "r-1", final: true }, PAYLOAD));
    await settle();

    expect(h.binaries).toHaveLength(1);
    expect(h.binaries[0]!.frame.header).toEqual({ type: "fs.writeFile.chunk", requestId: "r-1", final: true });
    expect([...h.binaries[0]!.frame.payload]).toEqual([...PAYLOAD]);
    expect(h.handled).toHaveLength(0); // it is not a text command
  });

  it("gives the host a replyBinary that seals the payload back to the same sender", async () => {
    const h = makeHarness();
    await h.forwarder.start();

    h.deliver(toBinaryEnvelope({ type: "fs.readFile.request", requestId: "r-2" }, new Uint8Array(0)));
    await settle();
    const ctx = h.binaries[0]!.ctx;
    expect(typeof ctx.replyBinary).toBe("function");
    ctx.replyBinary!({ type: "fs.readFile.chunk", requestId: "r-2", final: true }, PAYLOAD);

    const reply = h.frames().at(-1)!;
    expect(reply.targetUserId).toBe("u-owner");
    const envelope = h.opened(reply) as { type: string; header: { requestId: string }; payloadB64: string };
    expect(envelope.type).toBe("binary.frame");
    expect(envelope.header.requestId).toBe("r-2");
    expect([...Buffer.from(envelope.payloadB64, "base64")]).toEqual([...PAYLOAD]);
    // Still end-to-end encrypted: no header text and no payload on the wire.
    expect(JSON.stringify(reply)).not.toContain("fs.readFile.chunk");
  });

  // Side effect of teaching sendEvent to scope on the presence of a sessionId rather than on one
  // hard-coded type: every sessionId-less reply — fs.*, project.*, worktree.* — now goes out
  // machine-scoped. It previously fell into the session branch with `sessionId: undefined`, sealed
  // itself under a key stored at `undefined`, and produced a RelayFrame the relay's own schema
  // rejects (`sessionId is required when scope=session`). Those replies never reached a relay
  // client at all.
  it("sends a sessionId-less reply machine-scoped, so it is actually deliverable", async () => {
    const h = makeHarness();
    await h.forwarder.start();

    h.deliver({ type: "fs.roots", machineId: h.machineId, requestId: "r-9" });
    await settle();
    h.handled[0]!.ctx.reply({
      type: "fs.roots.result", requestId: "r-9", machineId: h.machineId,
      home: "/home/u", roots: [{ name: "/", path: "/" }], separator: "/",
    });

    const reply = h.frames().at(-1)!;
    expect(reply.scope).toBe("machine");
    expect(reply.sessionId).toBeUndefined();
    expect((h.opened(reply) as { type: string }).type).toBe("fs.roots.result");
  });

  it("drops a binary frame when the host has no binary path", async () => {
    const machineKp = generateSigningKeyPair();
    const ownerKp = generateSigningKeyPair();
    const nonce = b64(crypto.getRandomValues(new Uint8Array(32)));
    const socket = makeFakeSocket();
    const forwarder = new RelayForwarder({
      relayUrl: "http://relay.test", machineId: "m-proto", bindingId: "b-1",
      publicKey: machineKp.publicKey, secretKey: machineKp.secretKey,
      listSessions: () => [],
      onEvent: () => () => undefined,
      handle: () => { throw new Error("a binary frame must never reach handle()"); },
      fetchImpl: (async (url: string) => {
        if (url.endsWith("/auth/challenge")) return { ok: true, json: async () => ({ challengeId: "c", nonce }) };
        if (url.endsWith("/auth/verify")) return { ok: true, json: async () => ({ token: "t" }) };
        if (url.endsWith("/shares")) return { ok: true, json: async () => [] };
        return { ok: true, json: async () => ({ userId: "u-owner", publicKey: ownerKp.publicKey, displayName: "O" }) };
      }) as unknown as typeof fetch,
      socketFactory: () => socket as never,
      sessionKeyStore: new SessionKeyStore(),
      claimWriterLease: async () => ({ fenceEpoch: 1, writerId: "w" }),
    });
    await forwarder.start();
    const grant = socket.sent
      .filter((m) => m.event === "uplink" && (m.payload as { type: string }).type === "uplink.key.grant")
      .map((m) => (m.payload as { grant: KeyGrant }).grant).find((g) => g.scope === "machine")!;
    const key = boxOpen({ ciphertext: grant.boxedKey, nonce: grant.nonce },
      convertPublicKey(grant.senderPublicKey)!, convertSecretKey(ownerKp.secretKey))!;
    const sealed = secretboxSeal(JSON.stringify(toBinaryEnvelope({ type: "x", requestId: "r" }, PAYLOAD)), key);
    socket.emit("frame", { type: "relay.frame", scope: "machine", machineId: "m-proto", senderUserId: "u-owner", ...sealed });
    await settle(); // no throw == dropped
  });
});
