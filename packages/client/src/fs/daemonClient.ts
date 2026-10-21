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
 *
 * ## The daemon is a peer, not an authority
 *
 * Inbound framing is bounded the same way `FsManager` bounds ours (`packages/daemon/src/fs/
 * fs-manager.ts`): a chunk index is a small non-negative integer, a duplicate index is a
 * contradiction rather than an update, the reassembly buffer has a ceiling, and a transfer has a
 * *total* deadline as well as an idle one - otherwise a peer that keeps sending keeps the idle
 * timer alive forever. A reply is also checked against the request it claims to answer: the
 * `requestId` alone is a correlation, not an identity.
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
import { normalize } from "./sandbox.js";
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
  /**
   * Connection-state changes. Optional - a fixture that never disconnects need not have one - but
   * without it a request that was in flight when the socket closed waits out its idle deadline
   * before anyone learns the answer is never coming.
   */
  onStatusChange?(handler: (status: string) => void): () => void;
}

export interface DaemonFsClientOptions {
  /**
   * How long a request may go without *any* frame before it is abandoned. Reset by every frame
   * belonging to the request, so a large read is bounded by its stalls rather than by its size.
   */
  timeoutMs?: number;
  /**
   * The ceiling on a request's *whole* life, idle or not. Distinct from {@link timeoutMs} on
   * purpose: an accepted frame resets the idle deadline, so a peer that keeps sending valid chunks
   * is a peer that never times out. Default 5 minutes, which is well past the worst honest transfer
   * the byte ceiling below allows.
   */
  totalTimeoutMs?: number;
  /**
   * Payload bytes per outbound write frame. 128 KiB: SCTP refuses a data-channel message over
   * ~256 KiB, so a single-frame write would be undeliverable over P2P for any real file
   * (decisions doc §3.1).
   */
  writeChunkBytes?: number;
  /**
   * The most content one read may reassemble. Default 64 MiB, matching `FsManager`'s own
   * `maxReadBytes`: an honest daemon refuses to send more than this, so accepting more is
   * accepting only what a broken or hostile one sends.
   */
  maxReadBytes?: number;
  /** The most chunks one read may reassemble. Default 65 536, matching `FsManager.MAX_CHUNK_SEQ`. */
  maxReadChunks?: number;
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
const DEFAULT_TOTAL_TIMEOUT_MS = 300_000;
const DEFAULT_WRITE_CHUNK_BYTES = 128 * 1024;
const MIB = 1024 * 1024;
const DEFAULT_MAX_READ_BYTES = 64 * MIB;
/**
 * Highest accepted chunk index, and therefore the most chunks a read may hold. The same ceiling
 * `FsManager` applies to inbound write frames, for the same reason: `joinChunks` is O(count), so an
 * index - or a `chunks` count on the result - of two billion is a one-message denial of service.
 */
const MAX_CHUNK_SEQ = 65_535;
const DEFAULT_MAX_READ_CHUNKS = MAX_CHUNK_SEQ + 1;

/** "The result arrived but the payload has not": keep waiting rather than settling. */
const PENDING = Symbol("fs.pending");

/** Build the error a failed `*.result` describes, preferring the structured half. */
function errorFrom(path: string, flat: string | undefined, detail: FsErrorMsg | undefined): FsRequestError {
  if (detail) return FsRequestError.fromDetail(detail, path);
  return new FsRequestError(flat ?? `filesystem request failed: ${path}`, { code: "EUNKNOWN", path });
}

interface Pending {
  /**
   * Frames for this request keep it alive; the deadline is idle time, not total time.
   *
   * Both take the frame *first* and reset the deadline only if it was one this request wanted.
   * Resetting on arrival instead would let a peer hold a stalled request open indefinitely by
   * sending anything at all under its `requestId` - a frame of an unknown binary type, an event of
   * the wrong type - which is the idle deadline paying for traffic rather than progress.
   */
  settle(event: DaemonEventMsg): void;
  chunk?(frame: BinaryFrameIn): void;
  fail(error: Error): void;
}

export class DaemonFsClient {
  private readonly wire: FsWire;
  private readonly timeoutMs: number;
  private readonly totalTimeoutMs: number;
  private readonly writeChunkBytes: number;
  private readonly maxReadBytes: number;
  private readonly maxReadChunks: number;
  private readonly prefix: string;
  private readonly pending = new Map<string, Pending>();
  private readonly unsubscribe: (() => void)[] = [];
  private counter = 0;

  constructor(wire: FsWire, options: DaemonFsClientOptions = {}) {
    this.wire = wire;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.totalTimeoutMs = options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
    this.writeChunkBytes = options.writeChunkBytes ?? DEFAULT_WRITE_CHUNK_BYTES;
    this.maxReadBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
    this.maxReadChunks = options.maxReadChunks ?? DEFAULT_MAX_READ_CHUNKS;
    // Every instance gets its own id space even when the caller names one: a prefix shared by two
    // clients on one engine is a prefix whose counters restart together, and `<prefix>-1` from the
    // one is then a reply the other accepts (their pending maps are separate but the wire is not).
    this.prefix = `${options.idPrefix ?? "fs"}-${Math.random().toString(36).slice(2, 8)}`;
    this.unsubscribe.push(
      wire.onEvent((event) => this.onEvent(event)),
      wire.onBinary?.((frame) => this.onBinary(frame)) ?? (() => {}),
      wire.onStatusChange?.((status) => this.onStatus(status)) ?? (() => {}),
    );
  }

  dispose(): void {
    for (const off of this.unsubscribe) off();
    this.unsubscribe.length = 0;
    this.failAll(new DaemonUnavailableError("the filesystem client was disposed"));
  }

  /**
   * A connection that is not `connected` cannot answer anything that was sent on the old one.
   *
   * The daemon has already forgotten those requests - `FsManager.onDisconnect` cancels everything a
   * closed connection was waiting for - so there is nothing to cancel and nothing to wait for; the
   * only thing left is to tell the caller, instead of leaving the Explorer busy until the idle
   * deadline expires.
   */
  private onStatus(status: string): void {
    if (status === "connected") return;
    if (this.pending.size === 0) return;
    this.failAll(
      new DaemonUnavailableError(
        `the daemon connection ${status === "disconnected" ? "closed" : "was replaced"} before the filesystem request completed`,
      ),
    );
  }

  private failAll(error: Error): void {
    // Snapshot: `fail` deletes from the map it is iterating.
    for (const entry of [...this.pending.values()]) entry.fail(error);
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
   * Hand a file to the **daemon machine's** desktop: show it in the file manager, or open it with
   * its default program (#1378). The daemon decides everything — the grants, the locality, whether
   * the file would run — and a refusal arrives as an {@link FsRequestError} whose `denied` says
   * which (`not-local`, `executable`, `outside-roots`, …).
   */
  openNative(
    machineId: string,
    path: string,
    opts: FsRequestOptions & { action: "reveal" | "open"; sessionId?: string; allowExecutable?: boolean },
  ): Promise<void> {
    return this.mutate(
      machineId,
      path,
      (requestId) => ({
        type: "fs.openNative",
        machineId,
        path,
        requestId,
        action: opts.action,
        ...(opts.sessionId === undefined ? {} : { sessionId: opts.sessionId }),
        ...(opts.allowExecutable === undefined ? {} : { allowExecutable: opts.allowExecutable }),
      }),
      "fs.openNative.result",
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
    let received = 0;
    const bad = (message: string, code = "EIO"): FsRequestError =>
      new FsRequestError(`${code}: bad read of '${path}': ${message}`, { code, path });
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
        // The daemon's own numbers are input too. `joinChunks` walks `expected`, and the read waits
        // for `expected` chunks before it settles, so an absurd count is both a walk and a hang.
        if (!isCount(result.bytes, this.maxReadBytes)) {
          throw bad(`the payload is ${String(result.bytes)} bytes`, "EFBIG");
        }
        if (result.chunks !== undefined && !isCount(result.chunks, this.maxReadChunks)) {
          throw bad(`the result claims ${String(result.chunks)} chunks`);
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
        if (frame.header.type !== FS_READ_CHUNK) return false;
        // Content is checked for the same identity the text result is. A `requestId` is unique to
        // this client, but the frame carrying it need not have come from the machine we asked -
        // over a fan-out there are several - and bytes from the wrong one would be assembled into
        // a file whose terminal result looks perfectly correct.
        if (frame.header.machineId !== undefined && frame.header.machineId !== machineId) {
          throw bad(`a chunk arrived from machine "${frame.header.machineId}"`);
        }
        // "Absent seq means the whole payload" (BinaryFrameHeader), which is also the last frame.
        const seq = frame.header.seq ?? 0;
        const final = frame.header.final ?? frame.header.seq === undefined;
        // Everything below throws rather than dropping the frame. The daemon *drops* a malformed
        // write chunk because it has no one to tell; here there is a caller waiting, and a read
        // that silently ignores frames is a read that reports a timeout for a protocol violation.
        if (!isCount(seq, MAX_CHUNK_SEQ)) throw bad(`chunk index ${String(seq)} is out of range`);
        // A duplicate is a contradiction, not an update: `chunks.set` would overwrite, and two
        // payloads of equal length under one `seq` reassemble to a byte count that matches the
        // result while the content is whatever arrived last.
        if (chunks.has(seq)) throw bad(`chunk ${seq} arrived twice`);
        if (chunks.size >= this.maxReadChunks) throw bad(`more than ${this.maxReadChunks} chunks arrived`);
        received += frame.payload.byteLength;
        if (received > this.maxReadBytes) {
          throw bad(`more than ${this.maxReadBytes} bytes arrived`, "EFBIG");
        }
        if (final && finalSeq !== undefined && finalSeq !== seq) {
          throw bad(`chunk ${seq} contradicts final chunk ${finalSeq}`);
        }
        if (final) finalSeq = seq;
        chunks.set(seq, frame.payload);
        return true;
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
    const total = content.byteLength;
    const chunkSize = this.writeChunkBytes;
    const count = Math.max(1, Math.ceil(total / chunkSize));
    // The ceiling the daemon applies to inbound chunk indices, applied before the first frame
    // rather than discovered afterwards: it *drops* a frame with too high a `seq`, so a write past
    // it would push every byte onto the wire and then wait out its deadline for a completion that
    // cannot come. Only reachable with a small `writeChunkBytes`; the daemon's 64 MiB write ceiling
    // arrives first at the default of 128 KiB.
    if (count > MAX_CHUNK_SEQ + 1) {
      return Promise.reject(
        new FsRequestError(
          `EFBIG: '${path}' needs ${count} write frames, more than the ${MAX_CHUNK_SEQ + 1} a transfer may use`,
          { code: "EFBIG", path },
        ),
      );
    }
    const requestId = this.nextId();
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
    for (let seq = 0; seq < count; seq += 1) {
      // The command's own send may have failed synchronously, which drops the correlation. Sending
      // the rest of the bytes then feeds a transfer nobody is waiting for, and on the daemon's side
      // buffers a write that will never be completed by a command.
      if (!this.pending.has(requestId)) break;
      const start = seq * chunkSize;
      const payload = content.subarray(start, Math.min(start + chunkSize, total));
      if (
        !this.sendBinary(
          { type: FS_WRITE_CHUNK, requestId, machineId, seq, final: seq === count - 1 },
          payload,
        )
      ) {
        this.pending.get(requestId)?.fail(
          new DaemonUnavailableError(`the content of "${path}" could not be sent to machine "${machineId}"`),
        );
        break;
      }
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
   *
   * Returns false when the frame did not leave, *including* when the wire threw: a transport that
   * has lost its socket throws rather than returning, and the caller has a half-sent transfer to
   * abandon either way.
   */
  private sendBinary(header: BinaryFrameHeaderMsg, payload: Uint8Array): boolean {
    try {
      if (this.wire.sendBinary?.(header, payload)) return true;
      this.wire.send({ type: "binary.frame", header, payloadB64: base64Encode(payload) });
      return true;
    } catch {
      return false;
    }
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
    chunk?: (frame: BinaryFrameIn) => boolean,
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
    chunk?: (frame: BinaryFrameIn) => boolean,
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
      let total: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        if (timer !== undefined) clearTimeout(timer);
        if (total !== undefined) clearTimeout(total);
        this.pending.delete(requestId);
        opts.signal?.removeEventListener("abort", onAbort);
      };
      const fail = (error: Error) => {
        done();
        reject(error);
      };
      /**
       * Tell the daemon to stop. An abandoned request that nobody is listening for still costs the
       * machine a read, and a stream nobody is reassembling still costs it bandwidth.
       * `request.cancel` is always acknowledged, so this cannot hang; it is best-effort because the
       * reason we are cancelling may be that the wire is gone.
       */
      const cancelRemote = (reason: string) => {
        try {
          this.wire.send({ type: "request.cancel", requestId, machineId, reason });
        } catch {
          // Nothing to do: the local failure is the answer the caller gets either way.
        }
      };
      const onAbort = () => {
        cancelRemote("client cancelled");
        fail(abortError(opts.signal));
      };
      const expire = (message: string) => {
        // A request in flight when the connection dropped times out with nothing to show for it.
        // "Not connected" is the true answer there, and it is the one the user can act on.
        if (this.wire.status?.() === "disconnected") {
          fail(new DaemonUnavailableError(`the daemon connection dropped while reading "${path}"`));
          return;
        }
        cancelRemote("client timed out");
        fail(new FsRequestError(message, { code: "ETIMEDOUT", path }));
      };
      const arm = () => {
        if (timer !== undefined) clearTimeout(timer);
        timer = setTimeout(() => {
          const stalled = progress?.();
          expire(
            stalled === undefined
              ? `ETIMEDOUT: ${resultType} timed out for '${path}'`
              : `ETIMEDOUT: incomplete read of '${path}': ${stalled}`,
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
        chunk: chunk === undefined ? undefined : (frame) => {
          let consumed: boolean;
          try {
            consumed = chunk(frame);
          } catch (err) {
            // A frame the reassembler refuses fails the *request*: the bytes it is building can no
            // longer be trusted, and continuing would settle on a payload assembled from them.
            fail(err instanceof Error ? err : new Error(String(err)));
            return;
          }
          if (!consumed) return; // not ours: it buys no more time
          arm();
          if (held !== undefined) attempt(held);
        },
        settle: (event) => {
          if (event.type !== resultType) return;
          arm();
          // A `requestId` correlates; it does not identify. Two correlators on one wire, or a peer
          // that answers with whatever it likes, both produce a well-formed reply for the wrong
          // file - and the caller would hand its editor the contents of another path, or of
          // another machine, with nothing to say anything was wrong.
          const wrong = mismatch(event, command, machineId);
          if (wrong !== undefined) {
            fail(
              new FsRequestError(
                `EIO: ${resultType} for '${path}' was answered with ${wrong}`,
                { code: "EIO", path },
              ),
            );
            return;
          }
          attempt(event);
        },
        fail,
      });
      arm();
      // The idle deadline is reset by every frame the request accepts, so a peer that keeps sending
      // *valid* chunks never trips it. This one is not reset by anything. Armed after the
      // already-aborted check above, so a request that never starts leaves no timer behind.
      total = setTimeout(() => {
        expire(`ETIMEDOUT: ${resultType} for '${path}' exceeded the ${this.totalTimeoutMs} ms transfer deadline`);
      }, this.totalTimeoutMs);
      try {
        this.wire.send(command);
      } catch (err) {
        // The pending entry, the timers and the abort listener are already installed; rejecting
        // without `done()` would leave all three behind for a request that never left.
        fail(
          new DaemonUnavailableError(
            `"${path}" could not be sent to machine "${machineId}": ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });
  }

  private onEvent(event: DaemonEventMsg): void {
    const requestId = (event as { requestId?: unknown }).requestId;
    if (typeof requestId !== "string") return;
    const entry = this.pending.get(requestId);
    if (!entry) return;
    if (event.type === "binary.frame") return; // handled by onBinary, or unwrapped by the transport
    entry.settle(event);
  }

  private onBinary(frame: BinaryFrameIn): void {
    const entry = this.pending.get(frame.header.requestId);
    if (!entry) return;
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

/**
 * How a reply disagrees with the request it claims to answer, or `undefined` when it agrees.
 *
 * Paths are compared **normalized**, not verbatim: the daemon answers with `resolve(command.path)`
 * (`FsManager.absoluteOrEcho`), so the separators can come back flipped on Windows for a path that
 * is the same one we sent. Both ends of a rename are checked, since a reply that agrees about the
 * source and not the destination is a reply about a different move.
 *
 * A field the reply omits is not a mismatch. Every `fs.*` result carries `machineId` and its path,
 * and the transport drops anything that fails `DaemonEvent` validation before it reaches here
 * (`transport/src/frame.ts`), so this is a cross-check against a *valid* message rather than the
 * schema check - and a field added to the protocol later must not turn every reply into a failure.
 */
function mismatch(event: DaemonEventMsg, command: ClientCommandMsg, machineId: string): string | undefined {
  const reply = event as { machineId?: unknown; path?: unknown; from?: unknown; to?: unknown };
  if (typeof reply.machineId === "string" && reply.machineId !== machineId) {
    return `machine "${reply.machineId}"`;
  }
  const asked = command as { path?: string; from?: string; to?: string };
  const source = asked.path ?? asked.from;
  const answered = typeof reply.path === "string" ? reply.path : typeof reply.from === "string" ? reply.from : undefined;
  if (source !== undefined && answered !== undefined && normalize(answered) !== normalize(source)) {
    return `path '${answered}'`;
  }
  if (asked.to !== undefined && typeof reply.to === "string" && normalize(reply.to) !== normalize(asked.to)) {
    return `destination '${reply.to}'`;
  }
  return undefined;
}

/** A bounded, non-negative integer - what every count and index off the wire has to be. */
function isCount(value: unknown, max: number): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;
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
