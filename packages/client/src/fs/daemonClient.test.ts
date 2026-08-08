import { describe, it, expect, vi } from "vitest";
import type { BinaryFrameHeaderMsg, ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import { FS_READ_CHUNK } from "@cadre/protocol";
import { createDaemonFsClient, type BinaryFrameIn } from "./daemonClient.js";
import { DaemonUnavailableError, FsRequestError } from "./types.js";

interface FakeWireOptions {
  status?: () => string;
  /** Omit the binary path entirely, as `MultiMachineTransport` does. */
  noBinaryIn?: boolean;
  /** Refuse `sendBinary`, so the caller has to fall back to the `binary.frame` text command. */
  noBinaryOut?: boolean;
}

function fakeWire(options: FakeWireOptions = {}) {
  const sent: ClientCommandMsg[] = [];
  const binaryOut: { header: BinaryFrameHeaderMsg; payload: Uint8Array }[] = [];
  const events = new Set<(event: DaemonEventMsg) => void>();
  const binaries = new Set<(frame: BinaryFrameIn) => void>();
  const wire = {
    sent,
    binaryOut,
    send(command: ClientCommandMsg) {
      sent.push(command);
    },
    sendBinary(header: BinaryFrameHeaderMsg, payload: Uint8Array) {
      if (options.noBinaryOut) return false;
      binaryOut.push({ header, payload: Uint8Array.from(payload) });
      return true;
    },
    onEvent(handler: (event: DaemonEventMsg) => void) {
      events.add(handler);
      return () => events.delete(handler);
    },
    ...(options.noBinaryIn
      ? {}
      : {
          onBinary(handler: (frame: BinaryFrameIn) => void) {
            binaries.add(handler);
            return () => binaries.delete(handler);
          },
        }),
    status: options.status ?? (() => "connected"),
    emit(event: DaemonEventMsg) {
      for (const handler of [...events]) handler(event);
    },
    chunk(requestId: string, payload: number[], extra: Partial<BinaryFrameHeaderMsg> = {}) {
      const frame: BinaryFrameIn = {
        header: { type: FS_READ_CHUNK, requestId, ...extra },
        payload: Uint8Array.from(payload),
      };
      for (const handler of [...binaries]) handler(frame);
    },
    /** The requestId of the nth command sent. */
    idOf(index = 0) {
      return (sent[index] as { requestId: string }).requestId;
    },
  };
  return wire;
}

const utf8 = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe("DaemonFsClient reads", () => {
  it("reassembles a read that spans several chunks, in the order the sequence says", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const read = client.readFile("m-1", "/x/big.txt");
    const requestId = wire.idOf();
    expect((wire.sent[0] as { type: string }).type).toBe("fs.readFile");

    // Deliberately out of order: `seq` is the truth, arrival order is not.
    wire.chunk(requestId, [...new TextEncoder().encode("world")], { seq: 1, final: true });
    wire.chunk(requestId, [...new TextEncoder().encode("hello ")], { seq: 0, final: false });
    wire.emit({
      type: "fs.readFile.result",
      requestId,
      machineId: "m-1",
      path: "/x/big.txt",
      bytes: 11,
      chunks: 2,
      mtime: 42,
    });

    const result = await read;
    expect(utf8(result.bytes)).toBe("hello world");
    expect(result.mtime).toBe(42);
  });

  it("settles a chunk that overtook its own result, rather than reporting a phantom gap", async () => {
    // A browser WebSocket delivers a binary message as a Blob, read asynchronously, while a text
    // frame is decoded synchronously - so the terminal result can genuinely arrive first.
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const read = client.readFile("m-1", "/x/big.txt");
    const requestId = wire.idOf();

    wire.emit({
      type: "fs.readFile.result",
      requestId, machineId: "m-1", path: "/x/big.txt", bytes: 6, chunks: 2,
    });
    wire.chunk(requestId, [1, 2, 3], { seq: 0, final: false });
    wire.chunk(requestId, [4, 5, 6], { seq: 1, final: true });

    expect([...(await read).bytes]).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("fails a read with a gap in the sequence instead of returning the prefix", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire, { timeoutMs: 20 });
    const read = client.readFile("m-1", "/x/big.txt");
    const requestId = wire.idOf();

    // Chunk 1 never arrives; chunk 2 claims to be the last.
    wire.chunk(requestId, [1, 2, 3], { seq: 0, final: false });
    wire.chunk(requestId, [7, 8, 9], { seq: 2, final: true });
    wire.emit({
      type: "fs.readFile.result",
      requestId, machineId: "m-1", path: "/x/big.txt", bytes: 9, chunks: 3,
    });

    // The deadline is what catches a real gap, and it says how far the read got.
    await expect(read).rejects.toThrow(/incomplete read of '\/x\/big.txt': 2 of 3 chunks/);
    await expect(read).rejects.toMatchObject({ code: "ETIMEDOUT" });
  });

  it("rejects a payload with more chunks than the daemon says it sent", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const read = client.readFile("m-1", "/x/big.txt");
    const requestId = wire.idOf();
    wire.chunk(requestId, [1], { seq: 0, final: false });
    wire.chunk(requestId, [2], { seq: 1, final: true });
    wire.emit({ type: "fs.readFile.result", requestId, machineId: "m-1", path: "/x/big.txt", bytes: 1, chunks: 1 });
    await expect(read).rejects.toThrow(/bad read/);
  });

  it("fails a read whose bytes do not add up to what the daemon says it sent", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const read = client.readFile("m-1", "/x/short.txt");
    const requestId = wire.idOf();
    wire.chunk(requestId, [1, 2, 3], { seq: 0, final: true });
    wire.emit({
      type: "fs.readFile.result",
      requestId, machineId: "m-1", path: "/x/short.txt", bytes: 9, chunks: 1,
    });
    await expect(read).rejects.toThrow(/3 of 9 bytes/);
  });

  it("reads an empty file, which arrives as no chunks at all", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const read = client.readFile("m-1", "/x/empty.txt");
    wire.emit({
      type: "fs.readFile.result",
      requestId: wire.idOf(), machineId: "m-1", path: "/x/empty.txt", bytes: 0, chunks: 0,
    });
    expect((await read).bytes.byteLength).toBe(0);
  });

  it("refuses to read over a transport that cannot deliver content, rather than waiting for it", async () => {
    const client = createDaemonFsClient(fakeWire({ noBinaryIn: true }));
    await expect(client.readFile("m-1", "/x/a.txt")).rejects.toBeInstanceOf(DaemonUnavailableError);
  });
});

describe("DaemonFsClient failures", () => {
  it("carries the daemon's errno through instead of re-deriving it from the message", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const stat = client.stat("m-1", "/x/gone.txt");
    wire.emit({
      type: "fs.stat.result",
      requestId: wire.idOf(), machineId: "m-1", path: "/x/gone.txt",
      error: "ENOENT: no such file or directory, stat '/x/gone.txt'",
      errorDetail: { code: "ENOENT", message: "no such file or directory", path: "/x/gone.txt", errno: -2, syscall: "stat" },
    });
    await expect(stat).rejects.toMatchObject({ code: "ENOENT", syscall: "stat" });
  });

  it("reports a refusal as denied - EACCES with a reason - and never as missing", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const listing = client.listDir("m-1", "/etc");
    wire.emit({
      type: "fs.listDir.result",
      requestId: wire.idOf(), machineId: "m-1", path: "/etc", parent: null, entries: [],
      error: "EACCES: path is outside every granted root",
      errorDetail: { code: "EACCES", message: "path is outside every granted root", denied: "outside-roots", path: "/etc" },
    });
    const error = await listing.catch((err: unknown) => err);
    expect(error).toBeInstanceOf(FsRequestError);
    expect((error as FsRequestError).isDenial).toBe(true);
    expect((error as FsRequestError).denied).toBe("outside-roots");
    expect((error as FsRequestError).code).toBe("EACCES");
  });

  it("says 'not connected' when the engine is down, rather than timing out", async () => {
    const client = createDaemonFsClient(fakeWire({ status: () => "disconnected" }));
    await expect(client.listDir("m-1", "/x")).rejects.toBeInstanceOf(DaemonUnavailableError);
    await expect(client.listDir("m-1", "/x")).rejects.toThrow(/not connected/i);
  });

  it("still sends while the socket is connecting, because the transport buffers", async () => {
    const wire = fakeWire({ status: () => "connecting" });
    const client = createDaemonFsClient(wire);
    void client.listDir("m-1", "/x").catch(() => undefined);
    expect(wire.sent).toHaveLength(1);
  });
});

describe("DaemonFsClient cancellation", () => {
  it("cancels an in-flight read: the daemon is told, and the caller is released", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const controller = new AbortController();
    const read = client.readFile("m-1", "/x/huge.bin", { signal: controller.signal });
    const requestId = wire.idOf();
    wire.chunk(requestId, [1, 2, 3], { seq: 0, final: false });

    controller.abort();

    await expect(read).rejects.toThrow(/cancelled/i);
    expect(wire.sent[1]).toMatchObject({ type: "request.cancel", requestId, machineId: "m-1" });
    // A late result for a cancelled request settles nothing and throws nothing.
    expect(() =>
      wire.emit({ type: "fs.readFile.result", requestId, machineId: "m-1", path: "/x/huge.bin", bytes: 3, chunks: 1 }),
    ).not.toThrow();
  });

  it("refuses a request whose signal is already aborted, without sending anything", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    await expect(
      client.listDir("m-1", "/x", { signal: AbortSignal.abort() }),
    ).rejects.toBeTruthy();
    expect(wire.sent).toHaveLength(0);
  });
});

describe("DaemonFsClient writes", () => {
  it("chunks a write, marks the last frame final, and states the total", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire, { writeChunkBytes: 4 });
    const content = new TextEncoder().encode("abcdefghij"); // 10 bytes -> 3 chunks of 4/4/2
    const write = client.writeFile("m-1", "/x/a.txt", content);
    const requestId = wire.idOf();

    expect(wire.sent[0]).toMatchObject({ type: "fs.writeFile", path: "/x/a.txt", bytes: 10 });
    expect(wire.binaryOut.map((f) => [f.header.seq, f.header.final, f.payload.byteLength])).toEqual([
      [0, false, 4],
      [1, false, 4],
      [2, true, 2],
    ]);
    expect(utf8(new Uint8Array([...wire.binaryOut.flatMap((f) => [...f.payload])]))).toBe("abcdefghij");

    wire.emit({ type: "fs.writeFile.result", requestId, machineId: "m-1", path: "/x/a.txt", bytes: 10 });
    await expect(write).resolves.toBeUndefined();
  });

  it("writes an empty file as one final frame, because zero frames would never complete", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const write = client.writeFile("m-1", "/x/empty.txt", new Uint8Array(0));
    expect(wire.binaryOut).toHaveLength(1);
    expect(wire.binaryOut[0].header.final).toBe(true);
    wire.emit({ type: "fs.writeFile.result", requestId: wire.idOf(), machineId: "m-1", path: "/x/empty.txt", bytes: 0 });
    await expect(write).resolves.toBeUndefined();
  });

  it("falls back to the binary.frame text command when the transport has no binary path", async () => {
    const wire = fakeWire({ noBinaryOut: true });
    const client = createDaemonFsClient(wire);
    void client.writeFile("m-1", "/x/a.txt", new TextEncoder().encode("hi")).catch(() => undefined);
    expect(wire.binaryOut).toHaveLength(0);
    expect(wire.sent[1]).toMatchObject({ type: "binary.frame", payloadB64: btoa("hi") });
  });
});

describe("DaemonFsClient concurrency", () => {
  /**
   * The measured reason this matters: 2000 `stat`s cost 234 ms sequentially over the socket and
   * 53 ms pipelined - faster than doing them in-process (decisions doc §2.1). Nothing in the client
   * may serialize them, so this asserts that N requests are in flight at once rather than N round
   * trips deep.
   */
  it("pipelines: many requests are outstanding together, not one at a time", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const paths = Array.from({ length: 200 }, (_, i) => `/x/${i}.ts`);

    const all = Promise.all(paths.map((path) => client.stat("m-1", path)));
    expect(wire.sent).toHaveLength(200); // every command left before any answer came back
    const ids = new Set(wire.sent.map((c) => (c as { requestId: string }).requestId));
    expect(ids.size).toBe(200); // and every one is separately correlated

    for (const command of wire.sent) {
      const { requestId, path } = command as { requestId: string; path: string };
      wire.emit({
        type: "fs.stat.result", requestId, machineId: "m-1", path,
        stat: { size: 1, isDir: false, mtime: 7 },
      });
    }
    expect((await all)).toHaveLength(200);
  });

  it("keeps two clients on one wire from settling each other's requests", async () => {
    const wire = fakeWire();
    const a = createDaemonFsClient(wire, { idPrefix: "a" });
    const b = createDaemonFsClient(wire, { idPrefix: "b" });
    const fromA = a.stat("m-1", "/x/a.ts");
    const fromB = b.stat("m-1", "/x/b.ts");
    expect(wire.idOf(0).startsWith("a-")).toBe(true);
    expect(wire.idOf(1).startsWith("b-")).toBe(true);
    wire.emit({ type: "fs.stat.result", requestId: wire.idOf(1), machineId: "m-1", path: "/x/b.ts", stat: { size: 2, isDir: false } });
    await expect(fromB).resolves.toMatchObject({ size: 2 });
    wire.emit({ type: "fs.stat.result", requestId: wire.idOf(0), machineId: "m-1", path: "/x/a.ts", stat: { size: 1, isDir: false } });
    await expect(fromA).resolves.toMatchObject({ size: 1 });
  });

  it("abandons a request that goes quiet, and keeps the deadline alive while chunks arrive", async () => {
    vi.useFakeTimers();
    try {
      const wire = fakeWire();
      const client = createDaemonFsClient(wire, { timeoutMs: 100 });
      const read = client.readFile("m-1", "/x/slow.bin");
      const requestId = wire.idOf();
      const rejected = read.catch((err: unknown) => err);
      for (let seq = 0; seq < 5; seq += 1) {
        vi.advanceTimersByTime(80); // under the deadline, but only because each chunk resets it
        wire.chunk(requestId, [seq], { seq, final: false });
      }
      vi.advanceTimersByTime(80);
      expect(await Promise.race([rejected, Promise.resolve("pending")])).toBe("pending");
      vi.advanceTimersByTime(200);
      expect(await rejected).toMatchObject({ code: "ETIMEDOUT" });
    } finally {
      vi.useRealTimers();
    }
  });
});
