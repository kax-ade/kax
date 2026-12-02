import {
  ASSET_MAX_DOWNLOAD_BYTES,
  ASSET_MAX_IMAGE_BYTES,
  ASSET_STUDIO_DOWNLOAD_CHUNK,
  DownloadSummary,
  StudioResult,
  type DownloadTokenMsg,
  type StudioErrorMsg,
} from "./assetStudioContract.js";
import type { Engine, EngineBinaryFrame } from "../engine/engine.js";
import { randomPluginToken } from "../workbench/pluginBridge.js";
import { createDaemonFsClient, type DaemonFsClient } from "../fs/daemonClient.js";
import type { PluginClient, PluginIdentity, TrackedCall } from "./pluginClient.js";

/**
 * 2D Asset Studio's bulk half: the bytes that do not fit in a `plugin.call`.
 */

/** Checked against the token before the call goes out: the bytes are assembled in this page's heap. */
export { ASSET_MAX_DOWNLOAD_BYTES } from "./assetStudioContract.js";

/**
 * How long a transfer may take, end to end.
 *
 * Bounded, and generously: {@link ASSET_MAX_DOWNLOAD_BYTES} is 160 MiB, which over a relay that
 * base64s every frame is ~213 MiB on the wire, and ten minutes is about 3 Mbit/s sustained. A
 * tighter bound would fail a legitimate export pack on a slow link, which is the one case this
 * deadline exists to survive rather than to cause; an unbounded one would leave a torn stream
 * pinned in the page forever, which is what it exists to prevent.
 */
export const ASSET_STUDIO_TRANSFER_TIMEOUT_MS = 600_000;

/** The picked file had no bytes. Refused here rather than staged and refused by `importPath`. */
export const ASSET_TRANSFER_EMPTY_MESSAGE = "The image is empty.";

/** Over {@link ASSET_MAX_IMAGE_BYTES} out, or {@link ASSET_MAX_DOWNLOAD_BYTES} in. */
export const ASSET_TRANSFER_TOO_LARGE_MESSAGE = "The image is larger than 2D Asset Studio accepts.";

/** The staging write failed - disk full, a permission error, or the transport dropped a frame. */
export const ASSET_TRANSFER_WRITE_FAILED_MESSAGE = "The image could not be saved.";

/** The tab no longer maps to an absolute workspace on the machine it names. */
export const ASSET_TRANSFER_WORKSPACE_MISSING_MESSAGE = "The session workspace is unavailable.";

/** {@link ASSET_STUDIO_TRANSFER_TIMEOUT_MS} elapsed with the transfer incomplete. */
export const ASSET_TRANSFER_TIMED_OUT_MESSAGE = "The transfer timed out.";

/** The transfers client was disposed - a pane unmounted - with a transfer in flight. */
export const ASSET_TRANSFER_DISPOSED_MESSAGE = "The transfer client was disposed.";

/**
 * The download's frames disagreed with the token that authorized them.
 *
 * Wrong machine or session, a gap or a repeat in `seq`, a frame after `final`, a running total past
 * `token.byteLength`, a final total short of it, or a header carrying an `error`. That last one is
 * *not* forwarded: `BinaryFrameHeader.error` is a string a remote daemon supplies, and
 * `PLUGIN_CALL_FAILED_MESSAGE` in `pluginClient.ts` documents at length why such a string never
 * reaches a toast.
 */
export const ASSET_DOWNLOAD_CORRUPT_MESSAGE = "The download did not arrive intact.";

/**
 * The `plugin.result` disagreed with the token or with the frames actually received.
 *
 * Told apart from {@link ASSET_DOWNLOAD_CORRUPT_MESSAGE} because it is a different accusation: the
 * frames were well-formed and the *header* describing them was not - a different filename, mime or
 * length than the token was minted for, or a `chunks` count that is not how many frames arrived.
 */
export const ASSET_DOWNLOAD_MISMATCH_MESSAGE = "The download did not match the token.";

/** The studio refused the download and said why. See {@link AssetStudioDownloadRefused}. */
export const ASSET_DOWNLOAD_REFUSED_MESSAGE = "2D Asset Studio refused the download.";

/**
 * A *domain* refusal, carried out with its typed error.
 *
 * `asset-studio.ts` is explicit that a studio failure is a `plugin.result` with an
 * {@link StudioErrorMsg} inside rather than a `plugin.error`, exactly so the UI can match on
 * `code` and offer a retry on `recoverable`. `download` has no room to return one - its resolved
 * value is bytes - so it travels on the rejection instead. The `message` is fixed; the plugin's own
 * string stays on `studioError`, where a caller has to choose to read it.
 */
export class AssetStudioDownloadRefused extends Error {
  readonly studioError: StudioErrorMsg;

  constructor(studioError: StudioErrorMsg) {
    super(ASSET_DOWNLOAD_REFUSED_MESSAGE);
    this.name = "AssetStudioDownloadRefused";
    this.studioError = studioError;
  }
}

/** What `upload` needs beyond the bytes and the identity. */
export interface AssetStudioUploadRequest {
  readonly projectId: string;
  readonly fileName: string;
}

/** Resolve the workspace the bridge identity is allowed to address, at the instant of upload. */
export type AssetStudioWorkspaceResolver = (identity: PluginIdentity) => string | undefined;

/** A completed download: the token's own metadata, and the bytes it authorized. */
export interface AssetStudioDownloadResult {
  readonly filename: string;
  readonly mime: string;
  readonly bytes: Uint8Array;
}

interface DownloadState {
  readonly identity: PluginIdentity;
  readonly token: DownloadTokenMsg;
  /**
   * The call these frames answer - assigned the instant `beginCall` returns, and **not** before.
   *
   * It cannot be: the state is registered from inside `beginCall`'s `beforeSend`, which is exactly
   * one statement earlier than the handle exists. So a frame that arrives synchronously inside the
   * send - a loopback transport, a fake - can reach {@link AssetStudioTransfers} before there is
   * anything to fail, which is what `failedWith` is for.
   */
  tracked: TrackedCall<unknown> | undefined;
  /** A failure that beat the handle here. Replayed against it as soon as it lands. */
  failedWith: string | undefined;
  /** Held as they arrived; copied into one buffer exactly once, at the end. */
  chunks: Uint8Array[];
  received: number;
  nextSeq: number;
  /** The `final` frame has arrived *and* the total matched. */
  complete: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  resolveBytes: () => void;
  rejectBytes: (error: Error) => void;
  readonly bytesReady: Promise<void>;
}

/**
 * 2D Asset Studio's `upload` and `download`, over one {@link PluginClient} and one {@link Engine}.
 */
export class AssetStudioTransfers {
  readonly #engine: Engine;
  readonly #client: PluginClient;
  readonly #fs: DaemonFsClient;
  readonly #workspaceFor: AssetStudioWorkspaceResolver;
  readonly #unsubscribeBinary: () => void;
  readonly #downloads = new Map<string, DownloadState>();
  /** Uploads have no frame buffer; they are held so {@link dispose} can fail them. */
  readonly #uploads = new Set<TrackedCall<unknown>>();
  /** An upload still staging its bytes has no `TrackedCall` yet - this is what {@link dispose}
   *  aborts to reach it too, rather than leaving it to hang on a write nobody will answer. */
  readonly #pendingWrites = new Set<AbortController>();
  #disposed = false;

  constructor(engine: Engine, client: PluginClient, workspaceFor: AssetStudioWorkspaceResolver) {
    this.#engine = engine;
    this.#client = client;
    this.#fs = createDaemonFsClient(engine);
    this.#workspaceFor = workspaceFor;
    this.#unsubscribeBinary = engine.onBinary((frame) => this.#routeFrame(frame));
  }

  /** How many transfers are open, in either direction. For tests and teardown assertions. */
  get pendingTransfers(): number {
    return this.#downloads.size + this.#uploads.size + this.#pendingWrites.size;
  }

  /** How many download bytes are held in this page right now. Must reach zero on every exit. */
  get bufferedBytes(): number {
    let total = 0;
    for (const state of this.#downloads.values()) total += state.received;
    return total;
  }

  /**
   * Import a picked file: stage its bytes under `.cadre/asset-studio/`, then ask the studio to
   * read that path.
   */
  async upload<T = unknown>(
    identity: PluginIdentity,
    request: AssetStudioUploadRequest,
    bytes: Uint8Array,
  ): Promise<T> {
    if (bytes.byteLength > ASSET_MAX_IMAGE_BYTES) throw new Error(ASSET_TRANSFER_TOO_LARGE_MESSAGE);
    const stagingPath = await this.stage(identity, bytes);
    const tracked = this.#client.beginCall<T>(identity, "importPath", {
      projectId: request.projectId,
      path: stagingPath,
      label: request.fileName,
    });
    this.#uploads.add(tracked);
    try {
      return await tracked.result;
    } finally {
      this.#uploads.delete(tracked);
    }
  }

  async stage(identity: PluginIdentity, bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
    if (this.#disposed) throw new Error(ASSET_TRANSFER_DISPOSED_MESSAGE);
    // Both refused before anything is written. `importPath`'s own ceiling would also catch the
    // second, but refusing here spares a needless write of a file that can only be rejected.
    if (bytes.byteLength === 0) throw new Error(ASSET_TRANSFER_EMPTY_MESSAGE);
    if (bytes.byteLength > ASSET_MAX_DOWNLOAD_BYTES) throw new Error(ASSET_TRANSFER_TOO_LARGE_MESSAGE);

    const workspace = this.#workspaceFor(identity);
    if (workspace === undefined) throw new Error(ASSET_TRANSFER_WORKSPACE_MISSING_MESSAGE);
    const staging = stagingPathIn(workspace, randomPluginToken());
    let stagingPath = staging.file;
    const parts: string[] = [];
    const controller = new AbortController();
    this.#pendingWrites.add(controller);
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) controller.abort();
    const offStatus = this.#engine.onStatusChange?.((status) => { if (status !== "connected") controller.abort(); });
    const stillBound = () => !controller.signal.aborted && this.#workspaceFor(identity) === workspace;
    try {
      // `fs.writeFile`'s `create` makes the file, never its parents, and a fresh workspace has no
      // `.cadre/asset-studio/.import-tmp/` yet -- the first upload into any project failed here
      // with ENOENT until the directory was asked for first. Recursive, so a half-existing chain
      // is not an error either.
      await this.#fs.mkdir(identity.machineId, staging.dir, { recursive: true, signal: controller.signal });
      if (!stillBound()) throw new Error(ASSET_TRANSFER_WORKSPACE_MISSING_MESSAGE);
      for (let offset = 0; offset < bytes.length; offset += 32 * 1024 * 1024) {
        const path = bytes.length <= 32 * 1024 * 1024 ? stagingPath : `${stagingPath}.part${parts.length}`;
        await this.#fs.writeFile(identity.machineId, path, bytes.subarray(offset, offset + 32 * 1024 * 1024), {
          create: true, overwrite: false, signal: controller.signal,
        });
        parts.push(path);
        if (!stillBound()) throw new Error(ASSET_TRANSFER_WORKSPACE_MISSING_MESSAGE);
      }
      if (parts.length > 1) {
        const result = StudioResult.parse(await this.#client.call(identity, "transfer.assemble", { parts }));
        if (!result.ok) throw new Error(result.error.message);
        stagingPath = (result.value as { stagedPath: string }).stagedPath;
      }
      if (!stillBound()) throw new Error(ASSET_TRANSFER_WORKSPACE_MISSING_MESSAGE);
    } catch {
      // Only random names created by this transfer are eligible for cleanup.
      if (parts.length && !this.#disposed && this.#workspaceFor(identity) === workspace && this.#engine.status?.() === "connected") await Promise.allSettled([...new Set([...parts, stagingPath])].map(path => this.#fs.delete(identity.machineId, path)));
      // Disposed while still staging has no `TrackedCall` for `dispose` to fail, so the write's own
      // abort is what has to say which refusal this is.
      throw new Error(this.#disposed ? ASSET_TRANSFER_DISPOSED_MESSAGE : ASSET_TRANSFER_WRITE_FAILED_MESSAGE);
    } finally {
      this.#pendingWrites.delete(controller);
      offStatus?.();
      signal?.removeEventListener("abort", abort);
    }
    return stagingPath;
  }

  /**
   * Redeem a download token and reassemble the bytes it authorizes.
   *
   * The frame state is registered **before** the command reaches the transport (`beforeSend`), not
   * after `beginCall` returns: a loopback transport can deliver the whole stream synchronously
   * inside the send, and state registered afterwards would route those frames against an empty map
   * and drop them.
   */
  async download(
    identity: PluginIdentity,
    token: DownloadTokenMsg,
  ): Promise<AssetStudioDownloadResult> {
    if (this.#disposed) throw new Error(ASSET_TRANSFER_DISPOSED_MESSAGE);
    if (token.byteLength > ASSET_MAX_DOWNLOAD_BYTES) throw new Error(ASSET_TRANSFER_TOO_LARGE_MESSAGE);

    let state!: DownloadState;
    const tracked = this.#client.beginCall<unknown>(identity, "download", { token: token.token }, {
      // No deadline on the call: the result can arrive with bytes still outstanding, so the
      // transfer's deadline is armed here and covers both halves. See the class doc.
      timeoutMs: 0,
      beforeSend: (requestId) => {
        state = this.#openDownload(requestId, identity, token);
      },
    });
    // `beforeSend` runs inside `beginCall`, so `state` exists by now - and the handle it could not
    // be given then is handed over here, along with any failure that arrived in the gap.
    state.tracked = tracked;
    if (state.failedWith !== undefined) tracked.fail(state.failedWith);
    try {
      const raw = await tracked.result;
      const envelope = StudioResult.safeParse(raw);
      if (!envelope.success) throw new Error(ASSET_DOWNLOAD_MISMATCH_MESSAGE);
      if (!envelope.data.ok) throw new AssetStudioDownloadRefused(envelope.data.error);
      const parsed = DownloadSummary.safeParse(envelope.data.value);
      if (!parsed.success) throw new Error(ASSET_DOWNLOAD_MISMATCH_MESSAGE);
      const payload = parsed.data;
      // The token is the authority, not the answer: it is what the user was shown and what this
      // client sized its buffer against, so a header describing something else is a mismatch even
      // when the bytes are impeccable.
      if (
        payload.filename !== token.filename
        || payload.mime !== token.mime
        || payload.byteLength !== token.byteLength
      ) {
        throw new Error(ASSET_DOWNLOAD_MISMATCH_MESSAGE);
      }
      // Only now can the frames be *finished*: a zero-length download sends none at all, so
      // "complete" for it is the token saying there was nothing to carry.
      await state.bytesReady;
      if (payload.chunks !== state.chunks.length) throw new Error(ASSET_DOWNLOAD_MISMATCH_MESSAGE);
      return { filename: token.filename, mime: token.mime, bytes: joinExactly(state.chunks, token.byteLength) };
    } finally {
      this.#discard(tracked.requestId, ASSET_DOWNLOAD_MISMATCH_MESSAGE);
    }
  }

  /**
   * Drop the subscription and fail every transfer still open, buffers included.
   *
   * Idempotent, and terminal: a transfer started after this rejects rather than joining a map
   * nothing delivers frames into any more.
   */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#unsubscribeBinary();
    this.#fs.dispose();
    for (const requestId of [...this.#downloads.keys()]) {
      this.#discard(requestId, ASSET_TRANSFER_DISPOSED_MESSAGE);
    }
    for (const tracked of [...this.#uploads]) tracked.fail(ASSET_TRANSFER_DISPOSED_MESSAGE);
    for (const controller of [...this.#pendingWrites]) controller.abort();
  }

  // -- downloads --------------------------------------------------------------

  #openDownload(
    requestId: string,
    identity: PluginIdentity,
    token: DownloadTokenMsg,
  ): DownloadState {
    let resolveBytes!: () => void;
    let rejectBytes!: (error: Error) => void;
    const bytesReady = new Promise<void>((resolve, reject) => {
      resolveBytes = resolve;
      rejectBytes = reject;
    });
    // A rejection this promise may collect *after* the download has already settled some other way
    // - a mismatch thrown from the result, a dispose after a resolve - would otherwise be
    // unhandled. Attaching a sink here does not stop the real `await` from seeing it.
    void bytesReady.catch(() => {});
    const state: DownloadState = {
      identity,
      token,
      tracked: undefined,
      failedWith: undefined,
      chunks: [],
      received: 0,
      nextSeq: 0,
      complete: false,
      timer: undefined,
      resolveBytes,
      rejectBytes,
      bytesReady,
    };
    this.#downloads.set(requestId, state);
    state.timer = setTimeout(
      () => this.#discard(requestId, ASSET_TRANSFER_TIMED_OUT_MESSAGE),
      ASSET_STUDIO_TRANSFER_TIMEOUT_MS,
    );
    // A zero-length export carries no frames at all and answers `chunks: 0`, which is the honest
    // shape for an empty file rather than a frame with nothing in it. Nothing will ever arrive to
    // mark this complete, so the token itself does.
    if (token.byteLength === 0) {
      state.complete = true;
      resolveBytes();
    }
    return state;
  }

  #routeFrame({ header, payload }: EngineBinaryFrame): void {
    if (header.type !== ASSET_STUDIO_DOWNLOAD_CHUNK) return;
    const state = this.#downloads.get(header.requestId);
    // Not ours: another correlator's request, a frame for a download already settled, a stale one.
    // Silently ignored - never an error, never a stored byte.
    if (state === undefined) return;
    const { identity, token } = state;
    const corrupt = (): void => this.#discard(header.requestId, ASSET_DOWNLOAD_CORRUPT_MESSAGE);

    // Exact, on both, and absent counts as different. The daemon stamps them (`DownloadStream`),
    // `sessionId` is the relay's routing scope, and a frame naming another machine's is a frame
    // that reached this page across a boundary it should not have crossed.
    if (header.machineId !== identity.machineId || header.sessionId !== identity.sessionId) return corrupt();
    // Read as "there was a failure", never forwarded. See ASSET_DOWNLOAD_CORRUPT_MESSAGE.
    if (header.error !== undefined) return corrupt();
    // `final` was already seen: whatever this is, the stream it claims to extend is closed.
    if (state.complete) return corrupt();
    if (payload.byteLength === 0 && header.final !== true) return corrupt();
    // Contiguous from zero, no gaps, no repeats - the same rule the upload side is held to. An
    // absent `seq` fails it: the daemon sets one on every frame, including a lone one.
    if (header.seq !== state.nextSeq) return corrupt();
    // Mid-stream, not at `final`: an over-long download stops at the frame that would have
    // overrun rather than after all of it is in this page's heap.
    if (state.received + payload.byteLength > token.byteLength) return corrupt();

    state.chunks.push(payload);
    state.received += payload.byteLength;
    state.nextSeq += 1;
    if (header.final !== true) return;
    if (state.received !== token.byteLength) return corrupt();
    state.complete = true;
    state.resolveBytes();
  }

  /**
   * Forget a download and reject whatever is still waiting on it.
   *
   * The one exit for every failure - a torn frame, the deadline, a dispose - and a no-op for a
   * download that has already been forgotten, which is what makes it safe as the `finally` of a
   * successful one. Buffers are dropped before anything else runs.
   */
  #discard(requestId: string, message: string): void {
    const state = this.#downloads.get(requestId);
    if (state === undefined) return;
    this.#downloads.delete(requestId);
    state.chunks = [];
    state.received = 0;
    if (state.timer !== undefined) clearTimeout(state.timer);
    // Fails the plugin call too, so a stream that tore before its result does not sit waiting for
    // an answer that would tell it nothing it can use. A tear that beat the handle here is held
    // until `download` hands it over, one statement after the send it raced.
    if (state.tracked === undefined) state.failedWith = message;
    else state.tracked.fail(message);
    state.rejectBytes(new Error(message));
  }
}

/**
 * Put a private staging name (and the directory it goes in) below an absolute session workspace
 * without borrowing this page's OS path rules. The workspace came from the addressed daemon, so its own spelling decides the
 * separator; both slash forms are accepted for a Windows drive, while a POSIX path must begin at
 * `/`. UNC roots stay UNC rather than being normalized into a different path.
 */
function stagingPathIn(workspace: string, id: string): { dir: string; file: string } {
  const root = workspace;
  if (root.trim().length === 0) throw new Error(ASSET_TRANSFER_WORKSPACE_MISSING_MESSAGE);
  const windowsDrive = /^[a-zA-Z]:[\\/]/.test(root);
  const unc = /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(root);
  const posix = root.startsWith("/") && !unc;
  if (!windowsDrive && !unc && !posix) throw new Error(ASSET_TRANSFER_WORKSPACE_MISSING_MESSAGE);

  const separator = (windowsDrive || unc) && root.includes("\\") ? "\\" : "/";
  const withoutTrailing = root.replace(/[\\/]+$/, "");
  const base = withoutTrailing || "/";
  const dir = base === "/"
    ? "/.cadre/asset-studio/.import-tmp"
    : `${base}${separator}.cadre${separator}asset-studio${separator}.import-tmp`;
  return { dir, file: `${dir}${separator}${id}` };
}

/**
 * One allocation, one pass. `total` is the token's declared length, which the frames have already
 * been proven to add up to exactly.
 *
 * Not `Uint8Array` concatenation per frame: a 160 MiB download reassembled that way copies its way
 * through gigabytes and holds two of itself at the last step.
 */
function joinExactly(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
