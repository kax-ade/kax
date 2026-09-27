import { describe, expect, it, vi } from "vitest";
import type {
  BinaryEnvelopeMsg,
  BinaryFrameHeaderMsg,
  ClientCommandMsg,
  DaemonEventMsg,
  PluginCallMsg,
} from "@cadre/protocol";
import { ASSET_MAX_IMAGE_BYTES, ASSET_STUDIO_DOWNLOAD_CHUNK, type DownloadTokenMsg } from "./assetStudioContract.js";
import type { Engine, EngineBinaryFrame, EngineStatus } from "../engine/engine.js";
import {
  PLUGIN_CALL_DISCONNECTED_MESSAGE,
  PLUGIN_CALL_FAILED_MESSAGE,
  PLUGIN_CALL_NOT_SENT_MESSAGE,
  PluginClient,
  type PluginIdentity,
} from "./pluginClient.js";
import {
  ASSET_DOWNLOAD_CORRUPT_MESSAGE,
  ASSET_DOWNLOAD_MISMATCH_MESSAGE,
  ASSET_MAX_DOWNLOAD_BYTES,
  ASSET_STUDIO_TRANSFER_TIMEOUT_MS,
  ASSET_TRANSFER_DISPOSED_MESSAGE,
  ASSET_TRANSFER_EMPTY_MESSAGE,
  ASSET_TRANSFER_TIMED_OUT_MESSAGE,
  ASSET_TRANSFER_TOO_LARGE_MESSAGE,
  ASSET_TRANSFER_WORKSPACE_MISSING_MESSAGE,
  ASSET_TRANSFER_WRITE_FAILED_MESSAGE,
  AssetStudioDownloadRefused,
  AssetStudioTransfers,
} from "./assetStudioTransfers.js";

/** Only a testing convenience now: production download frames may be any size the daemon chose. */
const ASSET_TRANSFER_CHUNK_BYTES = 256 * 1024;

const IDENTITY: PluginIdentity = {
  machineId: "machine-1",
  sessionId: "session-1",
  pluginId: "cadre.asset-studio",
  contributionId: "cadre.asset-studio.service",
  instanceId: "tab-7",
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * An `Engine` that records both wires and lets a test push events, statuses and binary frames by
 * hand. Hand-written for `pluginClient.test.ts`'s reason: these suites are about correlation and
 * reassembly, and a real transport would only put a socket between a frame and the byte it becomes.
 */
function createFakeEngine() {
  const events = new Set<(event: DaemonEventMsg) => void>();
  const statuses = new Set<(status: EngineStatus) => void>();
  const binaries = new Set<(frame: EngineBinaryFrame) => void>();
  const sent: ClientCommandMsg[] = [];
  const framesOut: Array<{ header: BinaryFrameHeaderMsg; payload: Uint8Array }> = [];
  let sendResult = true;
  /** Refuse only `binary.frame`, leaving the `plugin.call` that opened the transfer to go out. */
  let frameSendResult = true;
  /** `false` sends every frame down the `binary.frame` text fallback instead. */
  let binaryPath = true;
  /** Let `n` binary frames through, then throw - a socket that dies mid-transfer. */
  let binaryThrowsAfter = Number.POSITIVE_INFINITY;
  /** A daemon that answers inside `send` - a loopback, a fake - before the caller holds a handle. */
  let answerInSend: ((command: ClientCommandMsg) => void) | undefined;

  const engine: Engine = {
    async connect() {},
    async connectWith() {},
    async disconnect() {},
    send(command) {
      sent.push(command);
      answerInSend?.(command);
      if (command.type === "binary.frame" && !frameSendResult) return false;
      return sendResult;
    },
    onEvent(handler) {
      events.add(handler);
      return () => events.delete(handler);
    },
    sendBinary(header, payload) {
      if (framesOut.length >= binaryThrowsAfter) throw new Error("socket gone");
      if (!binaryPath) return false;
      framesOut.push({ header, payload });
      return true;
    },
    onBinary(handler) {
      binaries.add(handler);
      return () => binaries.delete(handler);
    },
    canReceiveBinary() {
      return true;
    },
    status() {
      return "connected";
    },
    onStatusChange(handler) {
      statuses.add(handler);
      return () => statuses.delete(handler);
    },
    transportInfo() {
      return undefined;
    },
  };

  return {
    engine,
    sent,
    framesOut,
    calls: () => sent.filter((c) => c.type === "plugin.call") as PluginCallMsg[],
    envelopes: () => sent.filter((c) => c.type === "binary.frame") as BinaryEnvelopeMsg[],
    emit: (event: DaemonEventMsg) => {
      for (const handler of [...events]) handler(event);
    },
    emitBinary: (header: BinaryFrameHeaderMsg, payload: Uint8Array) => {
      for (const handler of [...binaries]) handler({ header, payload });
    },
    setStatus: (status: EngineStatus) => {
      for (const handler of [...statuses]) handler(status);
    },
    refuseSends: () => {
      sendResult = false;
    },
    refuseFrameSends: () => {
      frameSendResult = false;
    },
    answerInSend: (handler: (command: ClientCommandMsg) => void) => {
      answerInSend = handler;
    },
    useTextFallback: () => {
      binaryPath = false;
    },
    throwBinaryAfter: (n: number) => {
      binaryThrowsAfter = n;
    },
    binaryHandlerCount: () => binaries.size,
  };
}

/** The answer a well-behaved daemon sends back, echoing the identity verbatim. */
function resultFor(command: PluginCallMsg, result: unknown): DaemonEventMsg {
  return {
    type: "plugin.result",
    requestId: command.requestId,
    context: command.context,
    pluginId: command.pluginId,
    contributionId: command.contributionId,
    ...(command.instanceId === undefined ? {} : { instanceId: command.instanceId }),
    result,
  };
}

/**
 * The id a `plugin.call` actually went out under.
 *
 * `PluginCall.requestId` is optional on the wire, so every read of it is `string | undefined` - but
 * `beginCall` mints one for every call these suites make, and a frame quoting `undefined` would
 * correlate against nothing. So an absent id is a defect in the client rather than a shape to
 * tiptoe around: it is asserted here, once, instead of cast away at each of the sixteen places a
 * frame quotes it.
 */
function requestIdOf(command: PluginCallMsg): string {
  const { requestId } = command;
  if (requestId === undefined) throw new Error("the plugin.call went out with no requestId");
  return requestId;
}

/** Deterministic bytes: same length, same content, every run, without a fixture on disk. */
function pattern(length: number, salt = 0): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) bytes[i] = (i * 31 + salt * 17 + 7) & 0xff;
  return bytes;
}

/**
 * Byte-for-byte, in one assertion.
 *
 * `toEqual` on a 25 MiB pair is minutes of diffing on failure and seconds on success; this walks
 * once and reports the first index that disagrees, which is the only thing a failure needs to say.
 */
function expectBytesEqual(actual: Uint8Array, expected: Uint8Array): void {
  expect(actual.byteLength).toBe(expected.byteLength);
  let firstMismatch = -1;
  for (let i = 0; i < expected.byteLength; i += 1) {
    if (actual[i] !== expected[i]) {
      firstMismatch = i;
      break;
    }
  }
  expect(firstMismatch).toBe(-1);
}

function tokenFor(byteLength: number, overrides: Partial<DownloadTokenMsg> = {}): DownloadTokenMsg {
  return {
    token: "0123456789abcdef0123456789abcdef",
    expiresAt: "2026-09-02T12:00:00.000Z",
    filename: "hero-walk.png",
    mime: "image/png",
    byteLength,
    ...overrides,
  };
}

/** A download frame as `DownloadStream` emits one. */
function downloadFrame(
  requestId: string,
  seq: number,
  final: boolean,
  overrides: Partial<BinaryFrameHeaderMsg> = {},
): BinaryFrameHeaderMsg {
  return {
    type: ASSET_STUDIO_DOWNLOAD_CHUNK,
    requestId,
    machineId: IDENTITY.machineId,
    sessionId: IDENTITY.sessionId,
    seq,
    final,
    contentType: "application/octet-stream",
    ...overrides,
  };
}

/** The header a completed download answers with, agreeing with its token by default. */
function downloadResult(token: DownloadTokenMsg, chunks: number, overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    value: { filename: token.filename, mime: token.mime, byteLength: token.byteLength, chunks, ...overrides },
  };
}

/** How many frames a payload of `length` takes. */
function frameCount(length: number): number {
  return Math.ceil(length / ASSET_TRANSFER_CHUNK_BYTES);
}

function setup(workspace = "/workspace/game") {
  const fake = createFakeEngine();
  const client = new PluginClient(fake.engine);
  const transfers = new AssetStudioTransfers(fake.engine, client, () => workspace || undefined);
  return { fake, client, transfers };
}

/** Drive one download to completion by pushing its frames, then its result. */
function pushDownload(
  fake: ReturnType<typeof createFakeEngine>,
  requestId: string,
  bytes: Uint8Array,
): number {
  const total = frameCount(bytes.byteLength);
  for (let seq = 0; seq < total; seq += 1) {
    const offset = seq * ASSET_TRANSFER_CHUNK_BYTES;
    const end = Math.min(offset + ASSET_TRANSFER_CHUNK_BYTES, bytes.byteLength);
    fake.emitBinary(downloadFrame(requestId, seq, end === bytes.byteLength), bytes.subarray(offset, end));
  }
  return total;
}

/**
 * Answer the `fs.mkdir` a staged upload sends first, then return the `fs.writeFile` that follows.
 * The directory is asked for before a byte is written: `fs.writeFile` creates a file, not its
 * parents, and the first upload into a fresh workspace has no `.import-tmp/` yet.
 */
async function writeCommand(fake: ReturnType<typeof createFakeEngine>): Promise<ClientCommandMsg & { type: "fs.writeFile" }> {
  const mkdir = await vi.waitFor(() => {
    const found = fake.sent.find((c) => c.type === "fs.mkdir");
    if (found === undefined) throw new Error("no fs.mkdir was sent");
    return found as ClientCommandMsg & { type: "fs.mkdir" };
  });
  expect(fake.sent.some((c) => c.type === "fs.writeFile")).toBe(false);
  expect(mkdir.recursive).toBe(true);
  fake.emit({ type: "fs.mkdir.result", requestId: mkdir.requestId, machineId: mkdir.machineId, path: mkdir.path });
  const command = await vi.waitFor(() => {
    const found = fake.sent.find((c) => c.type === "fs.writeFile");
    if (found === undefined) throw new Error("no fs.writeFile was sent");
    return found as ClientCommandMsg & { type: "fs.writeFile" };
  });
  // The file goes exactly one segment below the directory that was just made.
  expect(command.path.startsWith(`${mkdir.path}`)).toBe(true);
  expect(command.path.slice(mkdir.path.length)).toMatch(/^[\\/][^\\/]+$/);
  return command;
}

function writeResult(command: { requestId: string; machineId: string; path: string }, bytes: number): DaemonEventMsg {
  return { type: "fs.writeFile.result", requestId: command.requestId, machineId: command.machineId, path: command.path, bytes };
}

describe("AssetStudioTransfers upload", () => {
  it("stages the bytes under .cadre/asset-studio, then calls importPath with that path", async () => {
    const { fake, client, transfers } = setup();
    const bytes = pattern(64);

    const pending = transfers.upload(IDENTITY, { projectId: "p1", fileName: "hero.png" }, bytes);

    const write = await writeCommand(fake);
    expect(write.path.split("/").at(-1)).toMatch(UUID);
    expect(write.path).toMatch(/^\/workspace\/game\/\.cadre\/asset-studio\/\.import-tmp\//);
    expect(write.path).not.toContain("hero.png"); // the picked name never becomes part of the path
    expect((write as { bytes?: number }).bytes).toBe(bytes.byteLength);
    // Reassembled from the frames alone - the property the daemon's buffer depends on.
    const reassembled = new Uint8Array(bytes.byteLength);
    let offset = 0;
    for (const frame of fake.framesOut) {
      reassembled.set(frame.payload, offset);
      offset += frame.payload.byteLength;
    }
    expectBytesEqual(reassembled, bytes);

    fake.emit(writeResult(write, bytes.byteLength));

    const command = await vi.waitFor(() => {
      const found = fake.calls().find((c) => c.method === "importPath");
      if (found === undefined) throw new Error("importPath was not called yet");
      return found;
    });
    expect(command).toMatchObject({
      pluginId: "cadre.asset-studio",
      contributionId: "cadre.asset-studio.service",
      instanceId: "tab-7",
      method: "importPath",
      params: { projectId: "p1", path: write.path, label: "hero.png" },
    });

    const payload = { project: { id: "p1" } };
    fake.emit(resultFor(command, payload));
    // The exact payload, not a copy of it: shaping an `importPath` answer is the caller's business.
    await expect(pending).resolves.toBe(payload);
    expect(client.pendingCount).toBe(0);
    expect(transfers.pendingTransfers).toBe(0);
  });

  it("uses an absolute Windows session workspace rather than a browser-relative path", async () => {
    const { fake, transfers } = setup("C:\\work\\game");
    const pending = transfers.upload(IDENTITY, { projectId: "p1", fileName: "hero.png" }, pattern(8));
    const write = await writeCommand(fake);

    expect(write.path).toMatch(/^C:\\work\\game\\\.cadre\\asset-studio\\\.import-tmp\\/);
    expect(write.path.split("\\").at(-1)).toMatch(UUID);
    fake.emit(writeResult(write, 8));
    const command = await vi.waitFor(() => {
      const found = fake.calls().find((c) => c.method === "importPath");
      if (found === undefined) throw new Error("importPath was not called yet");
      return found;
    });
    fake.emit(resultFor(command, { project: { id: "p1" } }));
    await pending;
  });

  it("refuses a relative or missing workspace before writing any bytes", async () => {
    for (const workspace of ["", "relative/workspace"]) {
      const { fake, transfers } = setup(workspace);
      await expect(
        transfers.upload(IDENTITY, { projectId: "p1", fileName: "hero.png" }, pattern(8)),
      ).rejects.toThrow(ASSET_TRANSFER_WORKSPACE_MISSING_MESSAGE);
      expect(fake.sent).toHaveLength(0);
      expect(fake.framesOut).toHaveLength(0);
    }
  });

  it("refuses an empty or oversize image before anything is written", async () => {
    const { fake, transfers } = setup();

    await expect(transfers.upload(IDENTITY, { projectId: "p1", fileName: "a.png" }, new Uint8Array(0)))
      .rejects.toThrow(ASSET_TRANSFER_EMPTY_MESSAGE);
    await expect(
      transfers.upload(IDENTITY, { projectId: "p1", fileName: "a.png" }, new Uint8Array(ASSET_MAX_IMAGE_BYTES + 1)),
    ).rejects.toThrow(ASSET_TRANSFER_TOO_LARGE_MESSAGE);

    expect(fake.sent).toHaveLength(0);
    expect(fake.framesOut).toHaveLength(0);
    expect(transfers.pendingTransfers).toBe(0);
  });

  it("rejects when the staging write itself fails, and never calls importPath", async () => {
    const { fake, transfers } = setup();
    // `DaemonFsClient.writeFile` only reports failure when `send` throws - a closed socket - not
    // when it returns `false`, which is a different transport's "not sent" convention.
    fake.engine.send = () => {
      throw new Error("the socket is closed");
    };

    await expect(transfers.upload(IDENTITY, { projectId: "p1", fileName: "a.png" }, pattern(8)))
      .rejects.toThrow(ASSET_TRANSFER_WRITE_FAILED_MESSAGE);
    expect(fake.calls().some((c) => c.method === "importPath")).toBe(false);
    expect(transfers.pendingTransfers).toBe(0);
  });

  it("surfaces a plugin.error from importPath as the generic failure and keeps nothing pending", async () => {
    const { fake, client, transfers } = setup();
    const pending = transfers.upload(IDENTITY, { projectId: "p1", fileName: "a.png" }, pattern(8));
    fake.emit(writeResult(await writeCommand(fake), 8));

    const command = await vi.waitFor(() => {
      const found = fake.calls().find((c) => c.method === "importPath");
      if (found === undefined) throw new Error("importPath was not called yet");
      return found;
    });
    fake.emit({
      type: "plugin.error",
      requestId: command.requestId,
      context: command.context,
      pluginId: command.pluginId,
      contributionId: command.contributionId,
      instanceId: command.instanceId,
      message: "permission denied reading /Users/someone/.cadre/relay-token",
    });

    await expect(pending).rejects.toThrow(PLUGIN_CALL_FAILED_MESSAGE);
    expect(client.pendingCount).toBe(0);
    expect(transfers.pendingTransfers).toBe(0);
  });

  it("refuses a call made after dispose", async () => {
    const { transfers } = setup();
    transfers.dispose();
    await expect(transfers.upload(IDENTITY, { projectId: "p1", fileName: "a.png" }, pattern(8)))
      .rejects.toThrow(ASSET_TRANSFER_DISPOSED_MESSAGE);
  });

  it("fails an upload still waiting on importPath when the client is disposed", async () => {
    const { fake, transfers } = setup();
    const pending = transfers.upload(IDENTITY, { projectId: "p1", fileName: "a.png" }, pattern(8));
    fake.emit(writeResult(await writeCommand(fake), 8));
    await vi.waitFor(() => {
      if (!fake.calls().some((c) => c.method === "importPath")) throw new Error("not yet");
    });

    transfers.dispose();

    await expect(pending).rejects.toThrow(ASSET_TRANSFER_DISPOSED_MESSAGE);
  });
});

describe("AssetStudioTransfers download", () => {
  it("sends the call, then reassembles frames that arrive before the result", async () => {
    const { fake, client, transfers } = setup();
    const bytes = pattern(ASSET_TRANSFER_CHUNK_BYTES * 2 + 11, 5);
    const token = tokenFor(bytes.byteLength);

    const pending = transfers.download(IDENTITY, token);
    const command = fake.calls()[0]!;
    expect(command.method).toBe("download");
    expect(command.params).toEqual({ token: token.token });

    const chunks = pushDownload(fake, requestIdOf(command), bytes);
    expect(chunks).toBe(3);
    expect(transfers.bufferedBytes).toBe(bytes.byteLength);
    fake.emit(resultFor(command, downloadResult(token, chunks)));

    const result = await pending;
    expect(result.filename).toBe("hero-walk.png");
    expect(result.mime).toBe("image/png");
    expectBytesEqual(result.bytes, bytes);
    expect(client.pendingCount).toBe(0);
    expect(transfers.pendingTransfers).toBe(0);
    expect(transfers.bufferedBytes).toBe(0);
  });

  it("reassembles frames that arrive after their result", async () => {
    const { fake, transfers } = setup();
    const bytes = pattern(ASSET_TRANSFER_CHUNK_BYTES + 3, 6);
    const token = tokenFor(bytes.byteLength);

    const pending = transfers.download(IDENTITY, token);
    const command = fake.calls()[0]!;

    // The daemon emits frames first, but a relay and a fan-out pool each interleave text and binary
    // their own way, so the result overtaking its bytes has to be an ordering, not a failure.
    fake.emit(resultFor(command, downloadResult(token, 2)));
    await Promise.resolve();
    expect(transfers.pendingTransfers).toBe(1);
    pushDownload(fake, requestIdOf(command), bytes);

    expectBytesEqual((await pending).bytes, bytes);
    expect(transfers.pendingTransfers).toBe(0);
  });

  it("reassembles 25 MiB and 7 bytes exactly", async () => {
    const { fake, transfers } = setup();
    const bytes = pattern(25 * 1024 * 1024 + 7, 9);
    const token = tokenFor(bytes.byteLength, { filename: "pack.zip", mime: "application/zip" });

    const pending = transfers.download(IDENTITY, token);
    const command = fake.calls()[0]!;
    const chunks = pushDownload(fake, requestIdOf(command), bytes);
    expect(chunks).toBe(101); // 100 full frames and a 7-byte tail
    fake.emit(resultFor(command, downloadResult(token, chunks)));

    const result = await pending;
    expect(result.filename).toBe("pack.zip");
    expect(result.mime).toBe("application/zip");
    expectBytesEqual(result.bytes, bytes);
    expect(transfers.bufferedBytes).toBe(0);
  });

  it("completes a zero-byte download with no frame at all", async () => {
    const { fake, transfers } = setup();
    const token = tokenFor(0, { filename: "empty.png" });

    const pending = transfers.download(IDENTITY, token);
    fake.emit(resultFor(fake.calls()[0]!, downloadResult(token, 0)));

    const result = await pending;
    expect(result.bytes.byteLength).toBe(0);
    expect(result.filename).toBe("empty.png");
    expect(transfers.pendingTransfers).toBe(0);
  });

  it("refuses a token larger than this page will assemble, before the call is sent", async () => {
    const { fake, transfers } = setup();

    await expect(transfers.download(IDENTITY, tokenFor(ASSET_MAX_DOWNLOAD_BYTES + 1)))
      .rejects.toThrow(ASSET_TRANSFER_TOO_LARGE_MESSAGE);
    expect(fake.sent).toHaveLength(0);
    expect(transfers.pendingTransfers).toBe(0);
  });

  it("discards the state, buffer and deadline it pre-registered when the call is refused", async () => {
    vi.useFakeTimers();
    try {
      const { fake, client, transfers } = setup();
      fake.refuseSends();

      // The one direction that registers state *before* the send: `beforeSend` opens the download so
      // a loopback's frames are not routed against an empty map, which means a refused send is the
      // one path that can strand a buffer and a ten-minute timer under an id nobody holds.
      await expect(transfers.download(IDENTITY, tokenFor(64))).rejects.toThrow(PLUGIN_CALL_NOT_SENT_MESSAGE);

      expect(transfers.pendingTransfers).toBe(0);
      expect(transfers.bufferedBytes).toBe(0);
      expect(client.pendingCount).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      // And the state really is gone, not merely counted out: a frame under that id is nobody's.
      fake.emitBinary(downloadFrame(requestIdOf(fake.calls()[0]!), 0, true), pattern(64));
      expect(transfers.bufferedBytes).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("a frame that disagrees with the token ends the download", () => {
    const bytes = pattern(ASSET_TRANSFER_CHUNK_BYTES + 40, 11);

    /** Each case sends one bad frame under the live `requestId`. */
    const torn: ReadonlyArray<readonly [string, (requestId: string) => Array<[BinaryFrameHeaderMsg, Uint8Array]>]> = [
      ["another machine", (id) => [[downloadFrame(id, 0, false, { machineId: "machine-2" }), bytes.subarray(0, 8)]]],
      ["another session", (id) => [[downloadFrame(id, 0, false, { sessionId: "session-2" }), bytes.subarray(0, 8)]]],
      ["no machine at all", (id) => {
        const header = downloadFrame(id, 0, false) as Record<string, unknown>;
        delete header.machineId;
        return [[header as BinaryFrameHeaderMsg, bytes.subarray(0, 8)]];
      }],
      ["no session at all", (id) => {
        const header = downloadFrame(id, 0, false) as Record<string, unknown>;
        delete header.sessionId;
        return [[header as BinaryFrameHeaderMsg, bytes.subarray(0, 8)]];
      }],
      ["a header error", (id) => [[downloadFrame(id, 0, false, { error: "ENOENT /Users/someone/secret.png" }), new Uint8Array(0)]]],
      ["a gap in seq", (id) => [[downloadFrame(id, 1, false), bytes.subarray(0, 8)]]],
      ["no seq at all", (id) => {
        const header = downloadFrame(id, 0, false) as Record<string, unknown>;
        delete header.seq;
        return [[header as BinaryFrameHeaderMsg, bytes.subarray(0, 8)]];
      }],
      ["a repeated seq", (id) => [
        [downloadFrame(id, 0, false), bytes.subarray(0, 8)],
        [downloadFrame(id, 0, false), bytes.subarray(0, 8)],
      ]],
      ["a frame after final", (id) => [
        [downloadFrame(id, 0, true), bytes],
        [downloadFrame(id, 1, true), bytes.subarray(0, 8)],
      ]],
      ["more bytes than the token declared", (id) => [
        [downloadFrame(id, 0, false), bytes],
        [downloadFrame(id, 1, true), new Uint8Array(1)],
      ]],
      ["fewer bytes than the token declared, marked final", (id) => [
        [downloadFrame(id, 0, true), bytes.subarray(0, 8)],
      ]],
    ];

    for (const [name, frames] of torn) {
      it(`rejects on ${name}, discarding what was buffered`, async () => {
        const { fake, client, transfers } = setup();
        const pending = transfers.download(IDENTITY, tokenFor(bytes.byteLength));
        const command = fake.calls()[0]!;

        for (const [header, payload] of frames(requestIdOf(command))) fake.emitBinary(header, payload);

        await expect(pending).rejects.toThrow(ASSET_DOWNLOAD_CORRUPT_MESSAGE);
        expect(transfers.bufferedBytes).toBe(0);
        expect(transfers.pendingTransfers).toBe(0);
        // The call is failed too, rather than left to sit out its transfer deadline.
        expect(client.pendingCount).toBe(0);
      });
    }

    it("never puts the daemon's own header error in the rejection", async () => {
      const { fake, transfers } = setup();
      const pending = transfers.download(IDENTITY, tokenFor(bytes.byteLength));
      const leaky = "permission denied reading /Users/someone/.cadre/relay-token: sk-live-abc123";

      fake.emitBinary(downloadFrame(requestIdOf(fake.calls()[0]!), 0, true, { error: leaky }), new Uint8Array(0));

      const error = await pending.then(() => undefined, (e: unknown) => e as Error);
      const serialized = `${String(error)} ${JSON.stringify(error, Object.getOwnPropertyNames(error))}`;
      expect(serialized).not.toContain("sk-live-abc123");
      expect(serialized).not.toContain("/Users/someone");
    });

    it("ignores a later frame for a download a tear already failed", async () => {
      const { fake, transfers } = setup();
      const pending = transfers.download(IDENTITY, tokenFor(bytes.byteLength));
      const command = fake.calls()[0]!;

      fake.emitBinary(downloadFrame(requestIdOf(command), 3, false), bytes.subarray(0, 8));
      await expect(pending).rejects.toThrow(ASSET_DOWNLOAD_CORRUPT_MESSAGE);
      expect(() => fake.emitBinary(downloadFrame(requestIdOf(command), 0, true), bytes)).not.toThrow();
      expect(transfers.bufferedBytes).toBe(0);
    });
  });

  describe("a result that disagrees with the token or with its own frames", () => {
    const bytes = pattern(64, 13);

    const mismatches: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["another filename", { filename: "other.png" }],
      ["another mime", { mime: "image/webp" }],
      ["another byteLength", { byteLength: 63 }],
      ["a chunk count that is not how many arrived", { chunks: 2 }],
      ["no filename at all", { filename: undefined }],
      ["a payload that is not a download header", { filename: 7 }],
    ];

    for (const [name, overrides] of mismatches) {
      it(`rejects on ${name}`, async () => {
        const { fake, client, transfers } = setup();
        const token = tokenFor(bytes.byteLength);
        const pending = transfers.download(IDENTITY, token);
        const command = fake.calls()[0]!;

        pushDownload(fake, requestIdOf(command), bytes);
        fake.emit(resultFor(command, downloadResult(token, 1, overrides)));

        await expect(pending).rejects.toThrow(ASSET_DOWNLOAD_MISMATCH_MESSAGE);
        expect(transfers.bufferedBytes).toBe(0);
        expect(transfers.pendingTransfers).toBe(0);
        expect(client.pendingCount).toBe(0);
      });
    }

    it("carries a domain refusal out with its typed error", async () => {
      const { fake, transfers } = setup();
      const token = tokenFor(bytes.byteLength);
      const pending = transfers.download(IDENTITY, token);
      const studioError = { code: "TOKEN_EXPIRED", message: "That link has expired.", recoverable: true };

      fake.emit(resultFor(fake.calls()[0]!, { ok: false, error: studioError }));

      const error = await pending.then(() => undefined, (e: unknown) => e as Error);
      expect(error).toBeInstanceOf(AssetStudioDownloadRefused);
      expect((error as AssetStudioDownloadRefused).studioError).toEqual(studioError);
      expect(transfers.pendingTransfers).toBe(0);
    });
  });

  it("keeps two downloads apart, and ignores a frame for neither", async () => {
    const { fake, transfers } = setup();
    const mine = pattern(100, 1);
    const theirs = pattern(200, 2);
    const otherIdentity: PluginIdentity = { ...IDENTITY, machineId: "machine-2", sessionId: "session-2" };
    const myToken = tokenFor(mine.byteLength, { filename: "mine.png" });
    const theirToken = tokenFor(theirs.byteLength, { filename: "theirs.png", token: "ffffffffffffffffffffffffffffffff" });

    const first = transfers.download(IDENTITY, myToken);
    const second = transfers.download(otherIdentity, theirToken);
    const [one, two] = fake.calls();
    expect(requestIdOf(one!)).not.toBe(requestIdOf(two!));

    // Nobody's: a stale id, and one that is not this stream's type at all.
    fake.emitBinary(downloadFrame("some-other-request", 0, true), new Uint8Array(4));
    fake.emitBinary({ ...downloadFrame(requestIdOf(one!), 0, true), type: "fs.readFile.chunk" }, new Uint8Array(4));
    expect(transfers.bufferedBytes).toBe(0);

    fake.emitBinary(downloadFrame(requestIdOf(one!), 0, true), mine);
    fake.emitBinary(
      { ...downloadFrame(requestIdOf(two!), 0, true), machineId: "machine-2", sessionId: "session-2" },
      theirs,
    );
    fake.emit(resultFor(two!, downloadResult(theirToken, 1)));
    fake.emit(resultFor(one!, downloadResult(myToken, 1)));

    expectBytesEqual((await first).bytes, mine);
    expectBytesEqual((await second).bytes, theirs);
    expect(transfers.pendingTransfers).toBe(0);
  });
});

describe("AssetStudioTransfers teardown", () => {
  it("gives up on the transfer deadline and drops what it buffered", async () => {
    vi.useFakeTimers();
    try {
      const { fake, client, transfers } = setup();
      const bytes = pattern(ASSET_TRANSFER_CHUNK_BYTES * 2, 17);
      const token = tokenFor(bytes.byteLength);
      const pending = transfers.download(IDENTITY, token);
      const settled = pending.then(() => "resolved", (e: Error) => e.message);
      const command = fake.calls()[0]!;

      // Half a download, and then silence.
      fake.emitBinary(downloadFrame(requestIdOf(command), 0, false), bytes.subarray(0, ASSET_TRANSFER_CHUNK_BYTES));
      expect(transfers.bufferedBytes).toBe(ASSET_TRANSFER_CHUNK_BYTES);

      await vi.advanceTimersByTimeAsync(ASSET_STUDIO_TRANSFER_TIMEOUT_MS - 1);
      expect(transfers.pendingTransfers).toBe(1);
      await vi.advanceTimersByTimeAsync(1);

      expect(await settled).toBe(ASSET_TRANSFER_TIMED_OUT_MESSAGE);
      expect(transfers.bufferedBytes).toBe(0);
      expect(transfers.pendingTransfers).toBe(0);
      expect(client.pendingCount).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the transfer deadline once a download completes", async () => {
    vi.useFakeTimers();
    try {
      const { fake, transfers } = setup();
      const bytes = pattern(32, 19);
      const token = tokenFor(bytes.byteLength);
      const pending = transfers.download(IDENTITY, token);
      const command = fake.calls()[0]!;
      pushDownload(fake, requestIdOf(command), bytes);
      fake.emit(resultFor(command, downloadResult(token, 1)));
      expectBytesEqual((await pending).bytes, bytes);

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a half-received download when the connection goes away, buffers included", async () => {
    const { fake, client, transfers } = setup();
    const bytes = pattern(ASSET_TRANSFER_CHUNK_BYTES * 2, 21);
    const pending = transfers.download(IDENTITY, tokenFor(bytes.byteLength));
    fake.emitBinary(
      downloadFrame(requestIdOf(fake.calls()[0]!), 0, false),
      bytes.subarray(0, ASSET_TRANSFER_CHUNK_BYTES),
    );
    expect(transfers.bufferedBytes).toBe(ASSET_TRANSFER_CHUNK_BYTES);

    fake.setStatus("disconnected");

    await expect(pending).rejects.toThrow(PLUGIN_CALL_DISCONNECTED_MESSAGE);
    expect(transfers.bufferedBytes).toBe(0);
    expect(transfers.pendingTransfers).toBe(0);
    expect(client.pendingCount).toBe(0);
  });

  it("subscribes to binary once and unsubscribes on dispose", async () => {
    const { fake, transfers } = setup();
    // Two: this object's own download subscription, and the internal `DaemonFsClient`'s -
    // one per client, never per transfer.
    expect(fake.binaryHandlerCount()).toBe(2);

    const bytes = pattern(ASSET_TRANSFER_CHUNK_BYTES * 2, 23);
    const download = transfers.download(IDENTITY, tokenFor(bytes.byteLength));
    const upload = transfers.upload(IDENTITY, { projectId: "p1", fileName: "a.png" }, pattern(16));
    fake.emitBinary(
      downloadFrame(requestIdOf(fake.calls()[0]!), 0, false),
      bytes.subarray(0, ASSET_TRANSFER_CHUNK_BYTES),
    );
    expect(transfers.pendingTransfers).toBe(2);
    expect(fake.binaryHandlerCount()).toBe(2); // per client, never per transfer

    transfers.dispose();

    await expect(download).rejects.toThrow(ASSET_TRANSFER_DISPOSED_MESSAGE);
    await expect(upload).rejects.toThrow(ASSET_TRANSFER_DISPOSED_MESSAGE);
    expect(transfers.bufferedBytes).toBe(0);
    expect(transfers.pendingTransfers).toBe(0);
    expect(fake.binaryHandlerCount()).toBe(0);
    transfers.dispose(); // idempotent
  });

  it("refuses a transfer started after dispose, and leaves the transport alone", async () => {
    const { fake, transfers } = setup();
    transfers.dispose();

    await expect(transfers.upload(IDENTITY, { projectId: "p1", fileName: "a.png" }, pattern(8)))
      .rejects.toThrow(ASSET_TRANSFER_DISPOSED_MESSAGE);
    await expect(transfers.download(IDENTITY, tokenFor(8)))
      .rejects.toThrow(ASSET_TRANSFER_DISPOSED_MESSAGE);
    expect(fake.sent).toHaveLength(0);
    expect(fake.framesOut).toHaveLength(0);
  });

  it("leaves a late frame inert after teardown rather than throwing", () => {
    const { fake, transfers } = setup();
    void transfers.download(IDENTITY, tokenFor(16)).catch(() => {});
    const requestId = requestIdOf(fake.calls()[0]!);

    transfers.dispose();
    expect(() => fake.emitBinary(downloadFrame(requestId, 0, true), new Uint8Array(16))).not.toThrow();
    expect(transfers.bufferedBytes).toBe(0);
  });
});

it("does not stage or import into a replacement connection after mkdir completes", async () => {
  const fake = createFakeEngine();
  const client = new PluginClient(fake.engine);
  let workspace: string | undefined = "/game";
  const transfers = new AssetStudioTransfers(fake.engine, client, () => workspace);
  try {
    const identity = { ...IDENTITY, sessionId: undefined, contextId: "local", workspacePath: workspace };
    const pending = transfers.upload(identity, { projectId: "p1", fileName: "hero.png" }, pattern(8));
    const rejected = expect(pending).rejects.toThrow(ASSET_TRANSFER_WRITE_FAILED_MESSAGE);
    const mkdir = fake.sent.find((c) => c.type === "fs.mkdir")!;
    if (mkdir.type !== "fs.mkdir") throw new Error("missing mkdir");
    fake.emit({ type: "fs.mkdir.result", requestId: mkdir.requestId, machineId: mkdir.machineId, path: mkdir.path });
    workspace = undefined;
    await rejected;
    expect(fake.sent.some((c) => c.type === "fs.writeFile" || c.type === "plugin.call")).toBe(false);
  } finally { transfers.dispose(); client.dispose(); }
});
