/**
 * The client half of D1: every filesystem operation is a daemon request.
 *
 * This is the *only* place in the client that speaks `fs.*`. Before it there were two - the
 * `PathPicker` browsed over the protocol while the Explorer browsed over Tauri `plugin-fs` - and
 * they drifted in exactly the way a multi-root tree makes visible, since one Explorer window shows
 * roots from several machines side by side (decisions doc §2.2).
 *
 * ## Shape
 *
 * Every method is one independent promise correlated by `requestId`. Nothing here loops over
 * requests, and callers must not either: measured, 2000 sequential `stat`s over the socket cost
 * 234 ms where the same work pipelined cost 53 ms - *faster* than doing it in-process, because the
 * daemon fans out across libuv's threadpool while `await` in a loop does not (§2.1).
 *
 * ## Content never travels as text
 *
 * `readFile` reassembles binary frames; `writeFile` emits them. Both are correlated to their text
 * command by `requestId` and terminated by the matching `*.result`. A gap in the sequence fails the
 * request - a prefix that reports success is worse than an error, because the caller then believes
 * a truncated file is the file.
 *
 * ## Failures
 *
 * A daemon failure arrives with a symbolic errno in `errorDetail.code`, which is what
 * `workbench/fsProvider.ts` already keys its `FileSystemProviderError` mapping on. {@link FsRequestError}
 * carries it through verbatim on `.code`, so nothing downstream re-guesses a code from a string.
 * A refusal (`errorDetail.denied`) is `EACCES` and stays `EACCES`: denied must never render as
 * missing.
 */

import type {
  BinaryFrameHeaderMsg,
  ClientCommandMsg,
  DaemonEventMsg,
  FsEntry,
  FsErrorMsg,
  FsListDirResultMsg,
  FsRootsResultMsg,
  FsStatMsg,
} from "@cadre/protocol";
import { FS_READ_CHUNK, FS_WRITE_CHUNK } from "@cadre/protocol";
import { DaemonUnavailableError, FsRequestError } from "./types.js";

/** A binary frame as every transport in `@cadre/transport` reports it. */
export interface BinaryFrameIn {
  header: BinaryFrameHeaderMsg;
  payload: Uint8Array;
}

/**
 * What this module needs from the engine. Structural on purpose: the real `Engine` satisfies it,
 * and a test can supply eight lines.
 *
 * `sendBinary`/`onBinary` are optional because a transport may have neither. When `sendBinary` is
 * absent the frame still goes out, as the `binary.frame` text command every transport accepts;
 * when `onBinary` is absent nothing can *arrive*, so a read is refused up front rather than left
 * to time out (see {@link DaemonFsClient.readFile}).
 */
export interface FsWire {
  send(command: ClientCommandMsg): void;
  onEvent(handler: (event: DaemonEventMsg) => void): () => void;
  sendBinary?(header: BinaryFrameHeaderMsg, payload: Uint8Array): boolean;
  onBinary?(handler: (frame: BinaryFrameIn) => void): () => void;
  /**
   * Whether inbound content can arrive *right now*. A wire may expose `onBinary` and still have
   * nothing behind it - the engine's does, because the transport underneath can be swapped - so
   * this is asked per request rather than inferred once from the shape.
   */
  canReceiveBinary?(): boolean;
  /**
   * The engine's connection state. Only `"disconnected"` refuses a request: that is the state
   * where nothing is listening and nothing will be, so waiting for a timeout would report a hang
   * where the truth is "there is no daemon". `"connecting"`/`"reconnecting"` are allowed through
   * because the transport buffers commands until the socket opens.
   */
  status?(): string;
}

export interface DaemonFsClientOptions {
  /**
   * How long a request may go without *any* frame before it is abandoned. Reset by every frame
   * belonging to the request, so a large read is bounded by its stalls rather than by its size.
   */
  timeoutMs?: number;
  /**
   * Payload bytes per outbound write frame. 128 KiB: SCTP refuses a data-channel message over
   * ~256 KiB, so a single-frame write would be undeliverable over P2P for any real file
   * (decisions doc §3.1).
   */
  writeChunkBytes?: number;
  /** Correlation-id prefix. Distinct per client so two clients on one engine cannot collide. */
  idPrefix?: string;
}

export interface FsRequestOptions {
  /** Abort in flight. Sends `request.cancel`, so the daemon stops rather than finishing unseen. */
  signal?: AbortSignal;
}

export interface ReadFileResult {
  bytes: Uint8Array;
  /** The file's mtime at read time, for the caller's etag. */
  mtime?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_WRITE_CHUNK_BYTES = 128 * 1024;

/** "The result arrived but the payload has not": keep waiting rather than settling. */
const PENDING = Symbol("fs.pending");

/** Build the error a failed `*.result` describes, preferring the structured half. */
function errorFrom(path: string, flat: string | undefined, detail: FsErrorMsg | undefined): FsRequestError {
  if (detail) return FsRequestError.fromDetail(detail, path);
  return new FsRequestError(flat ?? `filesystem request failed: ${path}`, { code: "EUNKNOWN", path });
}

interface Pending {
  /** Frames for this request keep it alive; the deadline is idle time, not total time. */
  touch(): void;
  settle(event: DaemonEventMsg): void;
  chunk?(frame: BinaryFrameIn): void;
  fail(error: Error): void;
}

export class DaemonFsClient {
  private readonly wire: FsWire;
  private readonly timeoutMs: number;
  private readonly writeChunkBytes: number;
  private readonly prefix: string;
  private readonly pending = new Map<string, Pending>();
  private readonly unsubscribe: (() => void)[] = [];
  private counter = 0;

  constructor(wire: FsWire, options: DaemonFsClientOptions = {}) {
    this.wire = wire;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.writeChunkBytes = options.writeChunkBytes ?? DEFAULT_WRITE_CHUNK_BYTES;
    this.prefix = options.idPrefix ?? `fs-${Math.random().toString(36).slice(2, 8)}`;
    this.unsubscribe.push(
      wire.onEvent((event) => this.onEvent(event)),
      wire.onBinary?.((frame) => this.onBinary(frame)) ?? (() => {}),
    );
  }

  dispose(): void {
    for (const off of this.unsubscribe) off();
    this.unsubscribe.length = 0;
    for (const [, entry] of this.pending) entry.fail(new DaemonUnavailableError("the filesystem client was disposed"));
    this.pending.clear();
  }

  /** True when file *content* can reach us. See {@link FsWire}. */
  canReceiveContent(): boolean {
    if (this.wire.canReceiveBinary) return this.wire.canReceiveBinary();
    return typeof this.wire.onBinary === "function";
  }

  // -- requests --------------------------------------------------------------

  roots(machineId: string, opts: FsRequestOptions = {}): Promise<FsRootsResultMsg> {
    return this.request(
      machineId,
      (requestId) => ({ type: "fs.roots", machineId, requestId }),
      "fs.roots.result",
      (event) => {
        const result = event as FsRootsResultMsg;
        if (result.error !== undefined || result.errorDetail) {
          throw errorFrom(machineId, result.error, result.errorDetail);
        }
        return result;
      },
      opts,
    );
  }

  listDir(
    machineId: string,
    path: string,
    opts: FsRequestOptions & { stat?: boolean } = {},
  ): Promise<FsListDirResultMsg> {
    return this.request(
      machineId,
      (requestId) => ({
        type: "fs.listDir",
        machineId,
        path,
        requestId,
        ...(opts.stat === undefined ? {} : { stat: opts.stat }),
      }),
      "fs.listDir.result",
      (event) => {
        const result = event as FsListDirResultMsg;
        if (result.error !== undefined || result.errorDetail) {
          throw errorFrom(path, result.error, result.errorDetail);
        }
        return result;
      },
      opts,
    );
  }

  stat(machineId: string, path: string, opts: FsRequestOptions = {}): Promise<FsStatMsg> {
    return this.request(
      machineId,
      (requestId) => ({ type: "fs.stat", machineId, path, requestId }),
      "fs.stat.result",
      (event) => {
        const result = event as { stat?: FsStatMsg; error?: string; errorDetail?: FsErrorMsg };
        if (!result.stat) throw errorFrom(path, result.error, result.errorDetail);
        return result.stat;
      },
      opts,
    );
  }

  mkdir(machineId: string, path: string, opts: FsRequestOptions & { recursive?: boolean } = {}): Promise<void> {
    return this.mutate(
      machineId,
      path,
      (requestId) => ({
        type: "fs.mkdir",
        machineId,
        path,
        requestId,
        ...(opts.recursive === undefined ? {} : { recursive: opts.recursive }),
      }),
      "fs.mkdir.result",
      opts,
    );
  }

  delete(machineId: string, path: string, opts: FsRequestOptions & { recursive?: boolean } = {}): Promise<void> {
    return this.mutate(
      machineId,
      path,
      (requestId) => ({
        type: "fs.delete",
        machineId,
        path,
        requestId,
        ...(opts.recursive === undefined ? {} : { recursive: opts.recursive }),
      }),
      "fs.delete.result",
      opts,
    );
  }

  rename(
    machineId: string,
    from: string,
    to: string,
    opts: FsRequestOptions & { overwrite?: boolean } = {},
  ): Promise<void> {
    return this.mutate(
      machineId,
      from,
      (requestId) => ({
        type: "fs.rename",
        machineId,
        from,
        to,
        requestId,
        ...(opts.overwrite === undefined ? {} : { overwrite: opts.overwrite }),
      }),
      "fs.rename.result",
      opts,
    );
  }

  /**
   * Read a file, reassembling its binary frames.
   *
   * The terminal `fs.readFile.result` states how many chunks and how many bytes were sent, and both
   * are checked before anything is returned: a short total or a missing `seq` fails the read rather
   * than yielding a prefix.
   *
   * **The result is not assumed to arrive last.** A browser `WebSocket` (and Node's) delivers a
   * binary message as a `Blob`, which can only be read asynchronously, while a text frame is
   * decoded synchronously - so a chunk sent *before* the result can be handed to us *after* it.
   * Treating the result as terminal therefore reports a phantom gap on exactly the transport the
   * desktop app uses. Instead the result records what to expect, and the read settles when the
   * chunks catch up; a real gap is caught by the idle deadline, with the progress in its message.
   */
  readFile(machineId: string, path: string, opts: FsRequestOptions = {}): Promise<ReadFileResult> {
    if (!this.canReceiveContent()) {
      return Promise.reject(
        new DaemonUnavailableError(
          `this connection cannot carry file content, so "${path}" cannot be read from machine "${machineId}"`,
        ),
      );
    }
    const chunks = new Map<number, Uint8Array>();
    let finalSeq: number | undefined;
    let expected: number | undefined;
    return this.request<ReadFileResult>(
      machineId,
      (requestId) => ({ type: "fs.readFile", machineId, path, requestId }),
      "fs.readFile.result",
      (event) => {
        const result = event as {
          bytes?: number;
          chunks?: number;
          mtime?: number;
          error?: string;
          errorDetail?: FsErrorMsg;
        };
        if (result.error !== undefined || result.errorDetail || result.bytes === undefined) {
          throw errorFrom(path, result.error, result.errorDetail);
        }
        expected = result.chunks ?? chunks.size;
        if (chunks.size > expected) {
          throw new FsRequestError(
            `EIO: bad read of '${path}': ${chunks.size} chunks arrived for a payload of ${expected}`,
            { code: "EIO", path },
          );
        }
        if (chunks.size < expected) return PENDING; // still in flight; the deadline is the backstop
        if (expected > 0 && (finalSeq === undefined || finalSeq !== expected - 1)) {
          throw new FsRequestError(
            `EIO: incomplete read of '${path}': the final chunk is missing`,
            { code: "EIO", path },
          );
        }
        const bytes = joinChunks(chunks, expected, path);
        if (bytes.byteLength !== result.bytes) {
          throw new FsRequestError(
            `EIO: incomplete read of '${path}': ${bytes.byteLength} of ${result.bytes} bytes arrived`,
            { code: "EIO", path },
          );
        }
        return { bytes, ...(result.mtime === undefined ? {} : { mtime: result.mtime }) };
      },
      opts,
      (frame) => {
        if (frame.header.type !== FS_READ_CHUNK) return;
        // "Absent seq means the whole payload" (BinaryFrameHeader), which is also the last frame.
        const seq = frame.header.seq ?? 0;
        if (frame.header.final ?? frame.header.seq === undefined) finalSeq = seq;
        chunks.set(seq, frame.payload);
      },
      () =>
        expected === undefined
          ? undefined
          : `${chunks.size} of ${expected} chunks arrived`,
    );
  }

  /**
   * Write a file as binary frames under the command's `requestId`.
   *
   * The command goes first and the chunks follow, but the daemon buffers either order. An **empty**
   * file still sends one frame, marked `final`: the write completes when the final chunk arrives,
   * so a zero-frame write would simply never run. `bytes` is stated on the command so a transfer
   * that loses a frame is refused rather than half-applied.
   */
  async writeFile(
    machineId: string,
    path: string,
    content: Uint8Array,
    opts: FsRequestOptions & { create?: boolean; overwrite?: boolean } = {},
  ): Promise<void> {
    const requestId = this.nextId();
    const total = content.byteLength;
    const chunkSize = this.writeChunkBytes;
    const settled = this.awaitResult(
      machineId,
      path,
      requestId,
      { type: "fs.writeFile", machineId, path, requestId, bytes: total,
        ...(opts.create === undefined ? {} : { create: opts.create }),
        ...(opts.overwrite === undefined ? {} : { overwrite: opts.overwrite }) },
      "fs.writeFile.result",
      (event) => {
        const result = event as { error?: string; errorDetail?: FsErrorMsg };
        if (result.error !== undefined || result.errorDetail) {
          throw errorFrom(path, result.error, result.errorDetail);
        }
        return undefined;
      },
      opts,
    );
    const count = Math.max(1, Math.ceil(total / chunkSize));
    for (let seq = 0; seq < count; seq += 1) {
      const start = seq * chunkSize;
      const payload = content.subarray(start, Math.min(start + chunkSize, total));
      this.sendBinary(
        { type: FS_WRITE_CHUNK, requestId, machineId, seq, final: seq === count - 1 },
        payload,
      );
    }
    await settled;
  }

  // -- plumbing --------------------------------------------------------------

  private nextId(): string {
    this.counter += 1;
    return `${this.prefix}-${this.counter.toString(36)}`;
  }

  /**
   * A binary frame out. Prefers the transport's own binary path; falls back to the `binary.frame`
   * text command, which every transport accepts and which is how the relay carries bytes anyway.
   */
  private sendBinary(header: BinaryFrameHeaderMsg, payload: Uint8Array): void {
    if (this.wire.sendBinary?.(header, payload)) return;
    this.wire.send({ type: "binary.frame", header, payloadB64: base64Encode(payload) });
  }

  private mutate(
    machineId: string,
    path: string,
    build: (requestId: string) => ClientCommandMsg,
    resultType: string,
    opts: FsRequestOptions,
  ): Promise<void> {
    return this.request(
      machineId,
      build,
      resultType,
      (event) => {
        const result = event as { error?: string; errorDetail?: FsErrorMsg };
        if (result.error !== undefined || result.errorDetail) {
          throw errorFrom(path, result.error, result.errorDetail);
        }
        return undefined;
      },
      opts,
    );
  }

  private request<T>(
    machineId: string,
    build: (requestId: string) => ClientCommandMsg,
    resultType: string,
    read: (event: DaemonEventMsg) => T | typeof PENDING,
    opts: FsRequestOptions,
    chunk?: (frame: BinaryFrameIn) => void,
    progress?: () => string | undefined,
  ): Promise<T> {
    const requestId = this.nextId();
    const command = build(requestId);
    return this.awaitResult(machineId, describe(command), requestId, command, resultType, read, opts, chunk, progress);
  }

  /**
   * Register the correlation, send the command, and resolve when the matching result lands.
   *
   * Split out of {@link request} so `writeFile` can send its chunks *after* the correlation exists
   * but *before* it awaits - a chunk sent before the pending entry is registered would race its own
   * result on a fast local socket.
   */
  private awaitResult<T>(
    machineId: string,
    path: string,
    requestId: string,
    command: ClientCommandMsg,
    resultType: string,
    read: (event: DaemonEventMsg) => T | typeof PENDING,
    opts: FsRequestOptions,
    chunk?: (frame: BinaryFrameIn) => void,
    progress?: () => string | undefined,
  ): Promise<T> {
    if (this.wire.status?.() === "disconnected") {
      return Promise.reject(
        new DaemonUnavailableError(
          `not connected: "${path}" cannot be reached on machine "${machineId}" until the daemon connection is up`,
        ),
      );
    }
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        if (timer !== undefined) clearTimeout(timer);
        this.pending.delete(requestId);
        opts.signal?.removeEventListener("abort", onAbort);
      };
      const fail = (error: Error) => {
        done();
        reject(error);
      };
      const onAbort = () => {
        // Tell the daemon: an abandoned request that nobody is listening for still costs the
        // machine a read. `request.cancel` is always acknowledged, so this cannot hang.
        this.wire.send({ type: "request.cancel", requestId, machineId, reason: "client cancelled" });
        fail(abortError(opts.signal));
      };
      const arm = () => {
        if (timer !== undefined) clearTimeout(timer);
        timer = setTimeout(() => {
          // A request in flight when the connection dropped times out with nothing to show for it.
          // "Not connected" is the true answer there, and it is the one the user can act on.
          if (this.wire.status?.() === "disconnected") {
            fail(new DaemonUnavailableError(`the daemon connection dropped while reading "${path}"`));
            return;
          }
          const stalled = progress?.();
          fail(
            new FsRequestError(
              stalled === undefined
                ? `ETIMEDOUT: ${resultType} timed out for '${path}'`
                : `ETIMEDOUT: incomplete read of '${path}': ${stalled}`,
              { code: "ETIMEDOUT", path },
            ),
          );
        }, this.timeoutMs);
      };

      /**
       * Try to settle from the result. `PENDING` means "the result is in, the payload is not" -
       * the entry stays registered and every later chunk retries it, so a binary frame that
       * overtook its own text result cannot be mistaken for a lost one.
       */
      let held: DaemonEventMsg | undefined;
      const attempt = (event: DaemonEventMsg) => {
        let value: T | typeof PENDING;
        try {
          value = read(event);
        } catch (err) {
          fail(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        if (value === PENDING) {
          held = event;
          return;
        }
        done();
        resolve(value);
      };

      if (opts.signal?.aborted) {
        reject(abortError(opts.signal));
        return;
      }
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      this.pending.set(requestId, {
        touch: arm,
        chunk: chunk === undefined ? undefined : (frame) => {
          chunk(frame);
          if (held !== undefined) attempt(held);
        },
        settle: (event) => {
          if (event.type !== resultType) return;
          attempt(event);
        },
        fail,
      });
      arm();
      this.wire.send(command);
    });
  }

  private onEvent(event: DaemonEventMsg): void {
    const requestId = (event as { requestId?: unknown }).requestId;
    if (typeof requestId !== "string") return;
    const entry = this.pending.get(requestId);
    if (!entry) return;
    if (event.type === "binary.frame") return; // handled by onBinary, or unwrapped by the transport
    entry.touch();
    entry.settle(event);
  }

  private onBinary(frame: BinaryFrameIn): void {
    const entry = this.pending.get(frame.header.requestId);
    if (!entry) return;
    entry.touch();
    entry.chunk?.(frame);
  }
}

export function createDaemonFsClient(wire: FsWire, options: DaemonFsClientOptions = {}): DaemonFsClient {
  return new DaemonFsClient(wire, options);
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** The path a command is about, for error messages. */
function describe(command: ClientCommandMsg): string {
  const c = command as { path?: string; from?: string; machineId?: string };
  return c.path ?? c.from ?? c.machineId ?? command.type;
}

function joinChunks(chunks: Map<number, Uint8Array>, count: number, path: string): Uint8Array {
  let total = 0;
  for (let seq = 0; seq < count; seq += 1) {
    const part = chunks.get(seq);
    if (!part) {
      throw new FsRequestError(`EIO: incomplete read of '${path}': chunk ${seq} is missing`, { code: "EIO", path });
    }
    total += part.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (let seq = 0; seq < count; seq += 1) {
    const part = chunks.get(seq)!;
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function abortError(signal: AbortSignal | undefined): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error("the filesystem request was cancelled");
  error.name = "AbortError";
  return error;
}

/** base64 without Node's Buffer: this runs in a webview. */
function base64Encode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + 0x8000, bytes.byteLength)));
  }
  return btoa(binary);
}

export type { FsEntry };
