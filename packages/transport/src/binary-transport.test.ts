import { describe, it, expect, afterEach, vi } from "vitest";
import type { BinaryFrameHeaderMsg, ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import { TransportClient } from "./client.js";
import type { BinaryFrameMessage, ReplyContext, SessionHost } from "./host.js";
import { TransportServer } from "./server.js";
import { MultiMachineTransport } from "./multi-machine.js";
import { canReceiveBinaryFrames, type SessionTransport } from "./session-transport.js";

/** Echoes every binary frame back with `type` suffixed, so a round trip is observable. */
class BinaryEchoHost implements SessionHost {
  readonly commands: ClientCommandMsg[] = [];
  readonly frames: BinaryFrameMessage[] = [];
  readonly sawReplyBinary: boolean[] = [];
  private readonly handlers = new Set<(e: DaemonEventMsg) => void>();
  handle(command: ClientCommandMsg): void { this.commands.push(command); }
  onEvent(handler: (e: DaemonEventMsg) => void): () => void {
    this.handlers.add(handler);
    return () => { this.handlers.delete(handler); };
  }
  readonly contexts: ReplyContext[] = [];
  handleBinary(frame: BinaryFrameMessage, ctx: ReplyContext): void {
    this.frames.push({ header: frame.header, payload: Uint8Array.from(frame.payload) });
    this.sawReplyBinary.push(typeof ctx.replyBinary === "function");
    this.contexts.push(ctx);
    ctx.replyBinary?.({ ...frame.header, type: `${frame.header.type}.echo` }, frame.payload);
  }
}

/** A host that never implements handleBinary — the pre-existing shape. */
class TextOnlyHost implements SessionHost {
  readonly commands: ClientCommandMsg[] = [];
  handle(command: ClientCommandMsg): void { this.commands.push(command); }
  onEvent(): () => void { return () => {}; }
}

let server: TransportServer | undefined;
afterEach(async () => { await server?.stop(); server = undefined; });

const HELLO: ClientCommandMsg = { type: "client.hello", userId: "u-1", name: "u" };
const HEADER: BinaryFrameHeaderMsg = { type: "fs.readFile.chunk", requestId: "r-1", seq: 0, final: true };

async function connected(): Promise<{ client: TransportClient; host: BinaryEchoHost }> {
  const host = new BinaryEchoHost();
  server = new TransportServer(host);
  await server.start();
  const client = new TransportClient(`ws://127.0.0.1:${server.port}`);
  await client.connect();
  client.send(HELLO);
  return { client, host };
}

describe("binary frames over the direct WebSocket", () => {
  it("round-trips a payload byte-for-byte, in both directions", async () => {
    const { client, host } = await connected();
    const echoes: BinaryFrameMessage[] = [];
    client.onBinary((frame) => echoes.push(frame));

    const payload = Uint8Array.from({ length: 4096 }, (_, i) => (i * 31) % 256);
    expect(client.sendBinary(HEADER, payload)).toBe(true);

    await vi.waitFor(() => expect(echoes).toHaveLength(1), { timeout: 3000 });
    expect(host.frames[0]?.header).toEqual(HEADER);
    expect([...(host.frames[0]?.payload ?? [])]).toEqual([...payload]);
    expect(echoes[0]?.header.type).toBe("fs.readFile.chunk.echo");
    expect(echoes[0]?.header.requestId).toBe("r-1");
    expect([...(echoes[0]?.payload ?? [])]).toEqual([...payload]);
    expect(host.sawReplyBinary).toEqual([true]);
    await client.close();
  });

  it("carries 10 MiB unchanged", async () => {
    const { client } = await connected();
    const echoes: BinaryFrameMessage[] = [];
    client.onBinary((frame) => echoes.push(frame));

    const payload = new Uint8Array(10 * 1024 * 1024);
    for (let i = 0; i < payload.length; i += 65_536) payload[i] = (i / 65_536) % 251;
    client.sendBinary(HEADER, payload);

    await vi.waitFor(() => expect(echoes).toHaveLength(1), { timeout: 20_000 });
    expect(echoes[0]?.payload.byteLength).toBe(payload.byteLength);
    for (let i = 0; i < payload.length; i += 65_536) expect(echoes[0]?.payload[i]).toBe(payload[i]);
    await client.close();
  }, 30_000);

  it("leaves text frames exactly as they were", async () => {
    const { client, host } = await connected();
    // See `frame.test.ts`: compared against the decoded value, so it states the defaulted field.
    const input: ClientCommandMsg = { type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "c-1", mentions: [], queueWhenBusy: false, steer: false };
    client.send(input);
    // The opening client.hello is the handshake, consumed by the transport itself, so only the input
    // reaches the host. (A *repeat* hello is a rename and does get handed on — see server.test.ts.)
    await vi.waitFor(() => expect(host.commands).toHaveLength(1), { timeout: 3000 });
    expect(host.commands[0]).toEqual(input);
    expect(host.frames).toHaveLength(0);
    await client.close();
  });

  it("drops a binary frame for a host that has no binary path, without disturbing text", async () => {
    const host = new TextOnlyHost();
    server = new TransportServer(host);
    await server.start();
    const client = new TransportClient(`ws://127.0.0.1:${server.port}`);
    await client.connect();
    client.send(HELLO);
    client.sendBinary(HEADER, Uint8Array.from([1, 2, 3]));
    client.send({ type: "session.list" });

    await vi.waitFor(() => expect(host.commands).toHaveLength(1), { timeout: 3000 });
    expect(host.commands.map((c) => c.type)).toEqual(["session.list"]);
    await client.close();
  });

  it("refuses to send before the socket is open rather than buffering megabytes", async () => {
    const host = new BinaryEchoHost();
    server = new TransportServer(host);
    await server.start();
    const client = new TransportClient(`ws://127.0.0.1:${server.port}`);
    expect(client.sendBinary(HEADER, Uint8Array.from([1]))).toBe(false); // no socket yet
    await client.connect();
    expect(client.sendBinary(HEADER, Uint8Array.from([1]))).toBe(true);
    await client.close();
  });

  it("drops a binary frame from a connection that has not authenticated", async () => {
    const host = new BinaryEchoHost();
    server = new TransportServer(host, { requireToken: "secret" });
    await server.start();
    let raw: { send(data: string): void } | undefined;
    const client = new TransportClient(`ws://127.0.0.1:${server.port}`, {
      socketFactory: (u) => {
        const socket = new WebSocket(u);
        raw = socket;
        return socket as never;
      },
    });
    await client.connect();
    client.sendBinary(HEADER, Uint8Array.from([1, 2, 3]));
    await new Promise((r) => setTimeout(r, 100));
    expect(host.frames).toHaveLength(0);

    // Written past the client: this test host cannot answer the identity challenge, and the client
    // rightly sends no token to a listener that has not proved itself (#995 §1). What is under test
    // is the server's gate, so the hello goes straight onto the socket.
    raw!.send(JSON.stringify({ type: "client.hello", userId: "u-1", name: "u", token: "secret" }));
    await new Promise((r) => setTimeout(r, 50));
    client.sendBinary(HEADER, Uint8Array.from([1, 2, 3]));
    await vi.waitFor(() => expect(host.frames).toHaveLength(1), { timeout: 3000 });
    await client.close();
  });
});

describe("what the direct WebSocket tells a host about its own reply channel", () => {
  it("declares its binary path raw, which is what makes choosing bytes worth it", async () => {
    // A host with content it could send either way (a terminal's bytes) reads this to decide. The
    // relay's `replyBinary` exists too but re-encodes as base64 inside the sealed envelope, so
    // presence of the method is not the question — this flag is.
    const { client, host } = await connected();
    client.sendBinary(HEADER, Uint8Array.from([1, 2, 3]));
    await vi.waitFor(() => expect(host.contexts).toHaveLength(1), { timeout: 3000 });
    expect(host.contexts[0]?.rawBinary).toBe(true);
    await client.close();
  });

  it("reports what it has queued but not flushed, so a host can see a subscriber fall behind", async () => {
    // Without this a fan-out over a byte stream cannot tell a fast consumer from a stalled one:
    // `reply()` returns void either way.
    const { client, host } = await connected();
    client.sendBinary(HEADER, Uint8Array.from([1, 2, 3]));
    await vi.waitFor(() => expect(host.contexts).toHaveLength(1), { timeout: 3000 });
    const buffered = host.contexts[0]?.bufferedBytes;
    expect(typeof buffered).toBe("function");
    // A drained loopback socket reports zero; the contract is that it answers a number at all.
    expect(buffered?.()).toBeGreaterThanOrEqual(0);
    await client.close();
  });
});

describe("canReceiveBinaryFrames", () => {
  const base = {
    async connect() {}, send() {}, onEvent() { return () => {}; }, async close() {},
  } satisfies SessionTransport;

  it("prefers the transport's own answer over its shape", () => {
    // A pool exposes `onBinary` unconditionally and has nothing behind it until a machine joins.
    // Reading the shape there reports a capability nobody has.
    expect(canReceiveBinaryFrames({ ...base, onBinary: () => () => {}, canReceiveBinary: () => false })).toBe(false);
    expect(canReceiveBinaryFrames({ ...base, onBinary: () => () => {}, canReceiveBinary: () => true })).toBe(true);
  });

  it("falls back to the shape for a transport whose binary path exists for as long as it does", () => {
    expect(canReceiveBinaryFrames({ ...base, onBinary: () => () => {} })).toBe(true);
    expect(canReceiveBinaryFrames(base)).toBe(false);
  });

  it("is the same rule the pool applies to its members", () => {
    // One rule, two callers: a client asking `pty.attach { binary }` and the pool aggregating. A
    // second copy of this logic is how the two would drift.
    const pool = new MultiMachineTransport({
      relayUrl: "http://relay.test",
      identity: { userId: "u-1", publicKey: "pk", secretKey: "sk" },
    });
    expect(canReceiveBinaryFrames(pool)).toBe(pool.canReceiveBinary());
  });
});
