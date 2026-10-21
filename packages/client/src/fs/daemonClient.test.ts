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
  const statuses = new Set<(status: string) => void>();
  let current = "connected";
  /** Set by a test to make the next `send` (or `sendBinary`) throw, as a closed socket does. */
  let failSends: string | undefined;
  let binaryBudget: number | undefined;
  const wire = {
    sent,
    binaryOut,
    send(command: ClientCommandMsg) {
      if (failSends !== undefined) throw new Error(failSends);
      sent.push(command);
    },
    sendBinary(header: BinaryFrameHeaderMsg, payload: Uint8Array) {
      if (failSends !== undefined) throw new Error(failSends);
      if (binaryBudget !== undefined && binaryOut.length >= binaryBudget) throw new Error("the socket is closed");
      if (options.noBinaryOut) return false;
      binaryOut.push({ header, payload: Uint8Array.from(payload) });
      return true;
    },
    breakSends(message = "the socket is closed") {
      failSends = message;
    },
    /** Let `n` binary frames through, then throw - a socket that dies mid-transfer. */
    breakBinaryAfter(n: number) {
      binaryBudget = n;
    },
    onStatusChange(handler: (status: string) => void) {
      statuses.add(handler);
      return () => statuses.delete(handler);
    },
    setStatus(status: string) {
      current = status;
      for (const handler of [...statuses]) handler(status);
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
    status: options.status ?? (() => current),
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

/**
 * The daemon is a peer, not an authority.
 *
 * `FsManager` bounds what *we* send it - a chunk index ceiling, a byte ceiling, a contradiction
 * check on `final`. These are the mirror image, and they matter for the same reason: "the frame
 * came from our own daemon" is a statement about the happy path, not a property of the wire.
 */
describe("DaemonFsClient bounds an inbound stream", () => {
  it("rejects a duplicate seq outright, rather than letting the later payload win", async () => {
    // The corruption this prevents: two 5-byte payloads under seq 0 plus one under seq 1 gives a
    // byte count that matches the result exactly, so every other check passes and the caller is
    // handed a file it never asked for.
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const read = client.readFile("m-1", "/x/a.txt");
    const requestId = wire.idOf();
    wire.chunk(requestId, [...new TextEncoder().encode("hello")], { seq: 0, final: false });
    wire.chunk(requestId, [...new TextEncoder().encode("EVIL!")], { seq: 0, final: false });
    wire.chunk(requestId, [...new TextEncoder().encode("world")], { seq: 1, final: true });
    wire.emit({ type: "fs.readFile.result", requestId, machineId: "m-1", path: "/x/a.txt", bytes: 10, chunks: 2 });

    await expect(read).rejects.toThrow(/chunk 0 arrived twice/);
    await expect(read).rejects.toMatchObject({ code: "EIO" });
  });

  it("rejects a byte-identical duplicate too: a repeat is a contradiction, not a no-op", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const read = client.readFile("m-1", "/x/a.txt");
    const requestId = wire.idOf();
    wire.chunk(requestId, [1, 2, 3], { seq: 0, final: true });
    wire.chunk(requestId, [1, 2, 3], { seq: 0, final: true });
    await expect(read).rejects.toThrow(/chunk 0 arrived twice/);
  });

  it("rejects a second, contradictory final chunk", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const read = client.readFile("m-1", "/x/a.txt");
    const requestId = wire.idOf();
    wire.chunk(requestId, [1], { seq: 0, final: true });
    wire.chunk(requestId, [2], { seq: 1, final: true });
    await expect(read).rejects.toThrow(/contradicts final chunk 0/);
  });

  it("refuses a chunk index outside the bounded range", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const read = client.readFile("m-1", "/x/a.txt");
    // The index bounds the O(count) reassembly walk, so two billion is a one-frame denial of
    // service - the same reason `FsManager` caps it on the way in.
    wire.chunk(wire.idOf(), [1], { seq: 2_000_000_000, final: true });
    await expect(read).rejects.toThrow(/chunk index 2000000000 is out of range/);
  });

  it("refuses a result that claims an absurd chunk count", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const read = client.readFile("m-1", "/x/a.txt");
    wire.emit({
      type: "fs.readFile.result",
      requestId: wire.idOf(), machineId: "m-1", path: "/x/a.txt", bytes: 1, chunks: 2_000_000_000,
    });
    await expect(read).rejects.toThrow(/claims 2000000000 chunks/);
  });

  it("stops a peer that streams forever instead of buffering it into the webview", async () => {
    vi.useFakeTimers();
    try {
      const wire = fakeWire();
      // 2 KiB of headroom and an idle deadline that a chunk every 10 ms keeps resetting forever.
      const client = createDaemonFsClient(wire, { timeoutMs: 100, maxReadBytes: 2048 });
      const read = client.readFile("m-1", "/x/hostile.bin");
      const requestId = wire.idOf();
      const rejected = read.catch((err: unknown) => err);

      let seq = 0;
      const payload = Array.from({ length: 256 }, () => 0x41);
      for (; seq < 64; seq += 1) {
        vi.advanceTimersByTime(10); // every frame resets the idle deadline; it never fires
        wire.chunk(requestId, payload, { seq, final: false });
        if (await Promise.race([rejected, Promise.resolve("pending")]) !== "pending") break;
      }

      // Bounded by bytes, long before the idle deadline had anything to say.
      expect(seq).toBeLessThan(64);
      expect(await rejected).toMatchObject({ code: "EFBIG" });
      expect(String(await rejected)).toMatch(/more than 2048 bytes arrived/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let unrelated traffic under our requestId hold the idle deadline open", async () => {
    vi.useFakeTimers();
    try {
      const wire = fakeWire();
      const client = createDaemonFsClient(wire, { timeoutMs: 100 });
      const read = client.readFile("m-1", "/x/a.txt");
      const requestId = wire.idOf();
      const rejected = read.catch((err: unknown) => err);
      // Frames of a type this request does not want, and an event that is not its result. Both
      // used to reset the deadline before anything looked at what they were.
      for (let i = 0; i < 5; i += 1) {
        vi.advanceTimersByTime(40);
        wire.chunk(requestId, [1], { type: "some.other.chunk" as never, seq: i });
        wire.emit({ type: "request.cancelled", requestId, outcome: "unknown" } as never);
      }
      expect(await rejected).toMatchObject({ code: "ETIMEDOUT" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses content that arrives from a machine other than the one asked", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const read = client.readFile("m-1", "/x/a.txt");
    wire.chunk(wire.idOf(), [1, 2, 3], { seq: 0, final: true, machineId: "m-2" });
    await expect(read).rejects.toThrow(/a chunk arrived from machine "m-2"/);
  });

  it("refuses a write that would need more frames than a transfer may use", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire, { writeChunkBytes: 1 });
    // The daemon drops a frame whose `seq` is over its ceiling, so this would send every byte and
    // then wait out the deadline for a completion that cannot arrive.
    await expect(
      client.writeFile("m-1", "/x/huge.bin", new Uint8Array(65_537)),
    ).rejects.toMatchObject({ code: "EFBIG" });
    expect(wire.sent).toHaveLength(0);
    expect(wire.binaryOut).toHaveLength(0);
  });

  it("checks both ends of a rename, not just the source", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const renamed = client.rename("m-1", "/x/a.ts", "/x/b.ts");
    wire.emit({
      type: "fs.rename.result",
      requestId: wire.idOf(), machineId: "m-1", from: "/x/a.ts", to: "/x/somewhere-else.ts",
    });
    await expect(renamed).rejects.toThrow(/destination '\/x\/somewhere-else.ts'/);
  });

  it("sends fs.openNative and carries the daemon's refusal reason through", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const opened = client.openNative("m-1", "/x/run.sh", { action: "open", sessionId: "s-1" });
    expect(wire.sent[0]).toMatchObject({ type: "fs.openNative", machineId: "m-1", path: "/x/run.sh", action: "open", sessionId: "s-1" });
    expect(wire.sent[0]).not.toHaveProperty("allowExecutable");
    wire.emit({
      type: "fs.openNative.result",
      requestId: wire.idOf(), machineId: "m-1", path: "/x/run.sh",
      error: "EACCES opening this file with its default program would run it",
      errorDetail: { code: "EACCES", message: "opening this file with its default program would run it", denied: "executable" },
    });
    await expect(opened).rejects.toMatchObject({ denied: "executable" });

    const confirmed = client.openNative("m-1", "/x/run.sh", { action: "open", allowExecutable: true });
    expect(wire.sent[1]).toMatchObject({ allowExecutable: true });
    wire.emit({ type: "fs.openNative.result", requestId: wire.idOf(1), machineId: "m-1", path: "/x/run.sh" });
    await expect(confirmed).resolves.toBeUndefined();
  });

  it("gives a transfer a total deadline, which no amount of traffic resets", async () => {
    vi.useFakeTimers();
    try {
      const wire = fakeWire();
      const client = createDaemonFsClient(wire, { timeoutMs: 100, totalTimeoutMs: 1000, maxReadBytes: 1 << 30 });
      const read = client.readFile("m-1", "/x/endless.bin");
      const requestId = wire.idOf();
      const rejected = read.catch((err: unknown) => err);
      for (let seq = 0; seq < 200; seq += 1) {
        vi.advanceTimersByTime(10);
        wire.chunk(requestId, [1], { seq, final: false });
      }
      const error = await rejected;
      expect(error).toMatchObject({ code: "ETIMEDOUT" });
      expect(String(error)).toMatch(/transfer deadline/);
      // And the daemon is told to stop sending, rather than being left streaming into nothing.
      expect(wire.sent[1]).toMatchObject({ type: "request.cancel", requestId, machineId: "m-1" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("DaemonFsClient checks who answered", () => {
  it("refuses a reply stamped with a different machine", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const stat = client.stat("m-1", "/x/a.ts");
    wire.emit({
      type: "fs.stat.result",
      requestId: wire.idOf(), machineId: "m-2", path: "/x/a.ts",
      stat: { size: 1, isDir: false },
    });
    await expect(stat).rejects.toThrow(/answered with machine "m-2"/);
  });

  it("refuses a reply about a different path", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const read = client.readFile("m-1", "/x/mine.txt");
    wire.emit({
      type: "fs.readFile.result",
      requestId: wire.idOf(), machineId: "m-1", path: "/x/secrets.env", bytes: 0, chunks: 0,
    });
    await expect(read).rejects.toThrow(/answered with path '\/x\/secrets.env'/);
  });

  it("accepts the path the daemon resolved, which is the same path spelled its way", async () => {
    // `FsManager` replies with `resolve(command.path)`, so a Windows daemon flips the separators of
    // a path we sent with forward slashes. That is agreement, not a mismatch.
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const stat = client.stat("m-1", "C:/work/repo/a.ts");
    wire.emit({
      type: "fs.stat.result",
      requestId: wire.idOf(), machineId: "m-1", path: "C:\\work\\repo\\a.ts",
      stat: { size: 3, isDir: false },
    });
    await expect(stat).resolves.toMatchObject({ size: 3 });
  });

  it("gives two clients distinct ids even when they are handed the same prefix", async () => {
    const wire = fakeWire();
    const a = createDaemonFsClient(wire, { idPrefix: "cli-fs" });
    const b = createDaemonFsClient(wire, { idPrefix: "cli-fs" });
    const fromA = a.stat("m-1", "/x/a.ts");
    void b.stat("m-1", "/x/b.ts").catch(() => undefined);
    expect(wire.idOf(0)).not.toBe(wire.idOf(1));

    // And the reply to one is not the reply to the other.
    wire.emit({ type: "fs.stat.result", requestId: wire.idOf(0), machineId: "m-1", path: "/x/a.ts", stat: { size: 1, isDir: false } });
    await expect(fromA).resolves.toMatchObject({ size: 1 });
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

  it("tells the daemon to stop when a request times out, not only the caller", async () => {
    vi.useFakeTimers();
    try {
      const wire = fakeWire();
      const client = createDaemonFsClient(wire, { timeoutMs: 50 });
      const first = client.stat("m-1", "/x/slow.ts").catch(() => undefined);
      const requestId = wire.idOf();
      const second = client.stat("m-2", "/x/other.ts").catch(() => undefined);
      vi.advanceTimersByTime(100);
      await Promise.all([first, second]);
      // A timeout that only rejects locally leaves the machine reading a file nobody wants.
      expect(wire.sent.filter((c) => (c as { type: string }).type === "request.cancel")).toEqual([
        { type: "request.cancel", requestId, machineId: "m-1", reason: "client timed out" },
        { type: "request.cancel", requestId: wire.idOf(1), machineId: "m-2", reason: "client timed out" },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails everything in flight the moment the connection drops, instead of waiting out the deadline", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire, { timeoutMs: 10_000 });
    const listing = client.listDir("m-1", "/x");
    const read = client.readFile("m-1", "/x/a.txt");

    wire.setStatus("disconnected");

    await expect(listing).rejects.toBeInstanceOf(DaemonUnavailableError);
    await expect(read).rejects.toThrow(/connection closed/);
  });

  it("fails in-flight work when the transport is replaced, because the new one cannot answer it", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire);
    const listing = client.listDir("m-1", "/x");
    wire.setStatus("connecting"); // a second connectWith: the old socket is gone
    await expect(listing).rejects.toThrow(/was replaced/);
  });

  /**
   * The other half of the rule, and the half nothing else states: a status change to `connected`
   * is the connection **arriving**, so it must leave in-flight work alone.
   *
   * Every test above drives `onStatus` with a status that means the socket is gone, so the early
   * return for `connected` can be deleted with all of them still green - and the app would then
   * reject a request the moment the dial it was buffered for succeeded. `send` is not gated on
   * `connected` (see "still sends while the socket is connecting"), so that window is a normal
   * one: the Explorer issues a listing during a reconnect and the reconnect *working* is what
   * fails it.
   */
  it("keeps in-flight work when the connection comes up, because a successful dial can answer it", async () => {
    const wire = fakeWire({ status: () => "connecting" });
    const client = createDaemonFsClient(wire);
    const listing = client.listDir("m-1", "/x");
    const requestId = wire.idOf();
    let outcome: string | undefined;
    void listing.then(
      () => { outcome = "resolved"; },
      (err: Error) => { outcome = `rejected: ${err.message}`; },
    );

    wire.setStatus("connected");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(outcome, "the dial succeeding must not settle anything").toBeUndefined();

    // And it is still the *same* request: the daemon's answer to the id that was sent lands.
    wire.emit({ type: "fs.listDir.result", requestId, machineId: "m-1", path: "/x", parent: null, entries: [] });
    await expect(listing).resolves.toMatchObject({ path: "/x", entries: [] });
  });
});

describe("DaemonFsClient send failures", () => {
  it("fails cleanly when the wire throws, leaving no pending state behind", async () => {
    vi.useFakeTimers();
    try {
      const wire = fakeWire();
      const client = createDaemonFsClient(wire, { timeoutMs: 50 });
      wire.breakSends();
      const listing = client.listDir("m-1", "/x");
      await expect(listing).rejects.toBeInstanceOf(DaemonUnavailableError);
      // The timers and the correlation went with it: nothing fires later, and a status change has
      // nothing left to fail. Either would be an unhandled rejection on an already-settled promise.
      expect(() => vi.advanceTimersByTime(1_000)).not.toThrow();
      expect(() => wire.setStatus("disconnected")).not.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops emitting write chunks once one fails to leave", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire, { writeChunkBytes: 4 });
    wire.breakBinaryAfter(1); // the socket dies after the first frame of three
    const write = client.writeFile("m-1", "/x/a.txt", new TextEncoder().encode("abcdefghijkl"));
    await expect(write).rejects.toBeInstanceOf(DaemonUnavailableError);
    // Not two, not three: pushing the rest feeds a transfer the daemon will never be able to
    // complete, and the request it belongs to is already dead.
    expect(wire.binaryOut).toHaveLength(1);
  });

  it("does not send a byte of content for a write whose command never left", async () => {
    const wire = fakeWire();
    const client = createDaemonFsClient(wire, { writeChunkBytes: 4 });
    wire.breakSends();
    await expect(
      client.writeFile("m-1", "/x/a.txt", new TextEncoder().encode("abcdefghijkl")),
    ).rejects.toBeInstanceOf(DaemonUnavailableError);
    expect(wire.binaryOut).toHaveLength(0);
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
