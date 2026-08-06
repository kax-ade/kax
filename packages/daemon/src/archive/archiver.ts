import { open, stat } from "node:fs/promises";
import {
  b64,
  b64decode,
  boxSeal,
  convertPublicKey,
  convertSecretKey,
  generateSigningKeyPair,
  generateSymmetricKey,
  secretboxSeal,
} from "@cadre/crypto";
import type {
  ArchiveCreateRequest,
  ArchiveContentsResponse,
  ArchiveInfo,
  ArchiveKeyWrapPostRequest,
  ArchiveRotateKeyResponse,
  ArchiveStatusPatch,
  ArchiveVendor,
  ChunkConfirmRequest,
  ChunkRegisterRequest,
  ChunkRegisterResponse,
  WriterLease,
} from "@cadre/protocol";
import { ArchiveHttpError } from "./client.js";
import { writerLeaseFor } from "./fence.js";
import type { SessionKeyStore } from "./key-store.js";

export const FLUSH_PERIOD_MS = 10_000;
export const FLUSH_SIZE_THRESHOLD = 256 * 1024;
export const MAX_CONSECUTIVE_FAILURES = 5;

export interface ArchiveClientLike {
  createArchive(body: ArchiveCreateRequest): Promise<ArchiveInfo>;
  findArchive(sessionId: string): Promise<ArchiveInfo | null>;
  getArchiveContents(sessionId: string, options?: { grantMachineId?: string; grantSessionId?: string }): Promise<ArchiveContentsResponse>;
  patchStatus(sessionId: string, body: ArchiveStatusPatch): Promise<ArchiveInfo>;
  registerChunk(sessionId: string, body: ChunkRegisterRequest): Promise<ChunkRegisterResponse>;
  confirmChunk(sessionId: string, index: number, body: ChunkConfirmRequest): Promise<void>;
  postKeyWrap(sessionId: string, body: ArchiveKeyWrapPostRequest): Promise<void>;
  rotateKeyEpoch(sessionId: string, operationId?: string, lease?: WriterLease): Promise<ArchiveRotateKeyResponse>;
  putObject(putUrl: string, ciphertext: Uint8Array): Promise<void>;
}

export interface ArchiverDeps {
  client: ArchiveClientLike;
  /**
   * F1: the writer lease this daemon presents on every archive-mutating call
   * (bundled-daemon design §15). Defaults to the lease the machine's forwarder claimed at
   * startup; injectable for tests. Absent means "present no lease", which is what a
   * daemon that never reached the relay does.
   */
  writerLease?: () => WriterLease | undefined;
  sessionKeyStore?: SessionKeyStore;
  onSessionKeyRotated?: (sessionId: string, newKey: string) => void | Promise<void>;
  readBytes: (path: string, from: number, to: number) => Promise<Uint8Array>;
  statSize: (path: string) => Promise<number>;
  now: () => number;
}

export interface ArchiverInit {
  sessionId: string;
  machineId: string;
  workspaceId: string;
  ownerUserId: string;
  vendor: ArchiveVendor;
  transcriptPath: string;
  sessionKey: string;
  parentSessionId?: string;
}

export interface ArchiverState {
  archive?: ArchiveInfo;
  lastOffset: number;
  nextIndex: number;
  keyId: number;
  consecutiveFailures: number;
  /** `fenced`: another writer holds this machine identity's lease (F1). Terminal. */
  status: "active" | "disabled" | "failed" | "complete" | "fenced";
}

export async function statSize(path: string): Promise<number> {
  return (await stat(path)).size;
}

export async function readBytes(path: string, from: number, to: number): Promise<Uint8Array> {
  const length = Math.max(0, to - from);
  if (length === 0) return new Uint8Array(0);
  const fh = await open(path, "r");
  try {
    const buffer = new Uint8Array(length);
    const { bytesRead } = await fh.read(buffer, 0, length, from);
    return bytesRead === buffer.length ? buffer : buffer.slice(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** Machine-readable discriminator from a relay error body, when it carries one. */
function errorCodeOf(err: ArchiveHttpError): string | undefined {
  try {
    const parsed = JSON.parse(err.body) as { code?: unknown };
    return typeof parsed.code === "string" ? parsed.code : undefined;
  } catch {
    return undefined;
  }
}

export class SessionArchiver {
  private state?: ArchiverState;
  private timer?: ReturnType<typeof setInterval>;
  /** F1: so a permanently unclaimed lease is reported once, not every tick or never. */
  private reportedUnestablishedLease = false;
  private currentFlush: Promise<void> | undefined;
  private keyOp: Promise<unknown> = Promise.resolve();

  constructor(private readonly init: ArchiverInit, private readonly deps: ArchiverDeps) {}

  /**
   * Serializes everything that reads or writes the (key, epoch) pair: claiming an
   * epoch, publishing wraps, and sealing a chunk. Without it, a rotation that is
   * still awaiting `postKeyWraps` has not yet assigned `init.sessionKey`, so an
   * overlapping caller reads the previous key and can publish it over the same
   * epoch — leaving chunks sealed with one key and that epoch wrapping another.
   */
  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.keyOp.then(fn, fn);
    this.keyOp = result.then(() => undefined, () => undefined);
    return result;
  }

  async start(): Promise<void> {
    if (this.state !== undefined) return;

    let archive: ArchiveInfo;
    let resumed = false;
    try {
      const existing = await this.deps.client.findArchive(this.init.sessionId);
      resumed = existing !== null;
      archive = existing ?? await this.deps.client.createArchive(this.createArchiveBody());
    } catch (err) {
      if (err instanceof ArchiveHttpError && (err.status === 403 || err.status === 412)) {
        this.state = this.disabledState();
        await this.allowGrantsWithoutArchive();
        return;
      }
      throw err;
    }

    this.state = {
      archive,
      lastOffset: archive.totalBytes,
      nextIndex: archive.chunkCount,
      keyId: archive.currentKeyId,
      consecutiveFailures: 0,
      status: "active",
    };

    // K_s is held only in memory (SessionKeyStore), so a resumed session arrives
    // with a freshly minted key while the archive's current epoch still wraps the
    // previous one. The relay stamps each chunk with its own currentKeyId and
    // upserts key wraps, so reusing that epoch would overwrite the only wrap that
    // can open the chunks already archived — and leave our new key unwrapped.
    // Claim a fresh epoch instead, leaving every earlier epoch's wrap intact.
    //
    // Every resume rotates, not just those with confirmed chunks: chunkCount only
    // counts *confirmed* chunks, so a predecessor that uploaded a chunk and died
    // before confirming it is invisible here, and its late confirmation would
    // otherwise land under a wrap we had already overwritten.
    const ok = await this.runExclusive(async () => {
      const state = this.state!;
      let wrapKeyId = archive.currentKeyId;
      if (resumed) {
        // One id for both attempts: the relay applies it at most once, so a retry
        // after a lost response returns the same epoch rather than burning another.
        const operationId = `resume-${this.init.sessionId}-${this.deps.now()}`;
        try {
          wrapKeyId = (await this.claimEpoch(operationId)).newKeyId;
        } catch {
          // Better to archive nothing than to write chunks no wrapped key can open.
          this.state = this.disabledState();
          return false;
        }
      }
      try {
        await this.postKeyWraps(archive, this.init.sessionKey, wrapKeyId);
      } catch (err) {
        // The epoch is claimed but has no usable wraps. Fail before releasing the
        // lock so a flush queued behind us cannot seal into it.
        state.status = "failed";
        throw err;
      }
      // Advertised only once its wraps exist.
      state.keyId = wrapKeyId;
      // Grants published from here on are stamped with this epoch.
      this.deps.sessionKeyStore?.setKeyId(this.init.sessionId, wrapKeyId);
      return true;
    });
    if (!ok) {
      // Archiving is off for this session; let its grants flow at epoch 0.
      await this.allowGrantsWithoutArchive();
      return;
    }

    // The forwarder holds back session grants until the epoch is known, so publish now
    // that it is. Without this a resumed session's grantees get no grant at all.
    await this.deps.onSessionKeyRotated?.(this.init.sessionId, this.init.sessionKey);

    this.timer = setInterval(() => { void this.tick(); }, FLUSH_PERIOD_MS);
  }

  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async finalize(): Promise<void> {
    this.stop();
    if (this.currentFlush !== undefined) await this.currentFlush;
    if (this.state === undefined || this.state.status !== "active") return;
    await this.flush();
    if (this.state.status !== "active") return;
    try {
      await this.deps.client.patchStatus(this.init.sessionId, { status: "complete", ...this.lease() });
      this.state.status = "complete";
    } catch {
      // Leave active; a future daemon run can resume and finalize.
    }
  }

  async pokeOnSize(currentSize?: number): Promise<void> {
    if (this.state === undefined || this.state.status !== "active") return;
    const size = currentSize ?? await this.deps.statSize(this.init.transcriptPath);
    if (size - this.state.lastOffset < FLUSH_SIZE_THRESHOLD) return;
    await this.tick();
  }

  async tick(): Promise<void> {
    await this.flush();
  }

  async rotateKey(newKeyId: number): Promise<void> {
    const rotatedKey = await this.runExclusive(async (): Promise<string | undefined> => {
      // Re-checked inside the lock: an epoch this archiver claimed itself echoes
      // back as a relay event, and by then state.keyId already covers it.
      if (this.state === undefined || this.state.status !== "active") return undefined;
      if (newKeyId <= this.state.keyId) return undefined;

      const newSessionKey = generateSymmetricKey();
      try {
        await this.postKeyWraps(this.state.archive!, newSessionKey, newKeyId);
      } catch (err) {
        // The relay has already moved to newKeyId, so every future chunk would be
        // stamped with an epoch whose wraps are missing or incomplete. Stop rather
        // than upload ciphertext that no recovery key can open.
        this.stop();
        this.state.status = "failed";
        throw err;
      }
      this.deps.sessionKeyStore?.rotate(this.init.sessionId, newSessionKey, newKeyId);
      this.state.keyId = newKeyId;
      this.init.sessionKey = newSessionKey;
      return newSessionKey;
    });

    // Deliberately outside the lock: this is an external callback, and awaiting it
    // while holding the lock would deadlock if it ever re-entered the archiver.
    if (rotatedKey !== undefined) {
      await this.deps.onSessionKeyRotated?.(this.init.sessionId, rotatedKey);
    }
  }

  /**
   * F1: the lease proving this process is the writer for its machine identity, spread into
   * every mutating request body. Empty before the forwarder has claimed one (or on a
   * daemon whose uplink never came up), which the relay tolerates until some daemon does.
   */
  private lease(): WriterLease | Record<string, never> {
    return this.currentLease() ?? {};
  }

  private currentLease(): WriterLease | undefined {
    if (this.deps.writerLease !== undefined) return this.deps.writerLease();
    return writerLeaseFor(this.init.machineId);
  }

  /** Rotation builds its body inside the client, so the lease rides a third argument. */
  private async rotate(operationId: string): Promise<ArchiveRotateKeyResponse> {
    const lease = this.currentLease();
    return lease === undefined
      ? await this.deps.client.rotateKeyEpoch(this.init.sessionId, operationId)
      : await this.deps.client.rotateKeyEpoch(this.init.sessionId, operationId, lease);
  }

  /**
   * F1: the relay refused this write because another writer holds the machine identity's
   * lease — a state dir running on two hosts. Terminal by design: retrying is what turns a
   * duplicate identity into a livelock, and every remaining route (including the status
   * patch that would otherwise report *the survivor's* archive as failed) is fenced too.
   */
  /**
   * An unestablished lease is retried indefinitely, so without this the archive would sit
   * "active" and make no progress with nothing said. Logged once per archiver: the usual
   * cause is a startup window that resolves in seconds, the pathological one is an uplink
   * that never connects.
   */
  private reportUnestablishedLease(): void {
    if (this.reportedUnestablishedLease) return;
    this.reportedUnestablishedLease = true;
    console.error(
      `[cadred:archive] ${this.init.sessionId}: the relay has not seen this machine's writer lease claimed; ` +
      `retrying every flush. Archiving stays paused until the relay uplink connects.`,
    );
  }

  private fenceOut(): void {
    this.stop();
    if (this.state !== undefined) this.state.status = "fenced";
  }

  /**
   * Claims a fresh key epoch, retrying once. Safe because `operationId` makes the
   * relay apply the rotation at most once, so the retry either lands the original
   * rotation or returns the epoch it already created.
   */
  private async claimEpoch(operationId: string): Promise<ArchiveRotateKeyResponse> {
    try {
      return await this.rotate(operationId);
    } catch (err) {
      // A 4xx is a decision, not a blip; only retry transport/server failures.
      if (err instanceof ArchiveHttpError && err.status < 500) throw err;
      return await this.rotate(operationId);
    }
  }

  /**
   * Archiving is off for this session, so no epoch will ever be claimed. Pin epoch 0 and
   * publish, or the forwarder would withhold this session's grants forever.
   */
  private async allowGrantsWithoutArchive(): Promise<void> {
    if (this.deps.sessionKeyStore?.hasKeyId(this.init.sessionId) === false) {
      this.deps.sessionKeyStore.setKeyId(this.init.sessionId, 0);
    }
    await this.deps.onSessionKeyRotated?.(this.init.sessionId, this.init.sessionKey);
  }

  /** Re-reads offset/index from the relay's manifest after a lost confirmation. */
  private async resyncCounters(): Promise<void> {
    const state = this.state;
    if (state === undefined) return;
    const archive = await this.deps.client.findArchive(this.init.sessionId);
    if (archive === null) return;
    state.lastOffset = archive.totalBytes;
    state.nextIndex = archive.chunkCount;
  }

  private createArchiveBody(): ArchiveCreateRequest {    const body: ArchiveCreateRequest = {
      sessionId: this.init.sessionId,
      machineId: this.init.machineId,
      workspaceId: this.init.workspaceId,
      ownerUserId: this.init.ownerUserId,
      vendor: this.init.vendor,
    };
    if (this.init.parentSessionId !== undefined) body.parentSessionId = this.init.parentSessionId;
    return body;
  }

  private async postKeyWraps(archive: ArchiveInfo, sessionKey: string, keyId: number): Promise<void> {
    if (archive.ownerRecoveryPublicKey !== null) {
      await this.postKeyWrap(archive.ownerRecoveryPublicKey, "owner", sessionKey, keyId);
    }
    if (archive.orgRecoveryPublicKey !== null) {
      await this.postKeyWrap(archive.orgRecoveryPublicKey, "org", sessionKey, keyId);
    }
  }

  private async postKeyWrap(recipientPublicKey: string, recipient: "owner" | "org", sessionKey: string, keyId: number): Promise<void> {
    const recipientCurve = convertPublicKey(recipientPublicKey);
    if (recipientCurve === null) return;
    const eph = generateSigningKeyPair();
    const sealed = boxSeal(sessionKey, recipientCurve, convertSecretKey(eph.secretKey));
    await this.deps.client.postKeyWrap(this.init.sessionId, {
      keyId,
      recipient,
      boxed: sealed.ciphertext,
      nonce: sealed.nonce,
      senderPublicKey: eph.publicKey,
      ...this.lease(),
    });
  }

  private async flush(): Promise<void> {
    if (this.currentFlush !== undefined) {
      await this.currentFlush;
      return;
    }
    if (this.state === undefined || this.state.status !== "active") return;
    // Sealing shares the key lock with rotation: a chunk must be sealed with the
    // key that is wrapped at the epoch it will be registered under. The check above
    // is only a fast path — it goes stale while queued, since a rotation ahead of
    // us can fail and stop archiving. flushOnce re-reads the status when it runs.
    const run = this.runExclusive(() => this.flushOnce());
    this.currentFlush = run;
    try {
      await run;
    } finally {
      if (this.currentFlush === run) this.currentFlush = undefined;
    }
  }

  private async flushOnce(): Promise<void> {
    const state = this.state;
    if (state === undefined || state.status !== "active") return;
    try {
      const size = await this.deps.statSize(this.init.transcriptPath);
      if (size <= state.lastOffset) return;

      const from = state.lastOffset;
      const delta = await this.deps.readBytes(this.init.transcriptPath, from, size);
      if (delta.byteLength === 0) return;

      const sealed = secretboxSeal(b64(delta), this.init.sessionKey);
      const cipherBytes = b64decode(sealed.ciphertext);
      const index = state.nextIndex;
      let registered: ChunkRegisterResponse;
      try {
        registered = await this.deps.client.registerChunk(this.init.sessionId, {
          index,
          expectedKeyId: state.keyId,
          ...this.lease(),
        });
      } catch (err) {
        if (err instanceof ArchiveHttpError && err.status === 409) {
          const code = errorCodeOf(err);
          if (code === "identity_fenced") {
            this.fenceOut();
            return;
          }
          if (code === "lease_not_established") {
            // Our uplink has not claimed the lease yet (just started, or partitioned).
            // Drop this ciphertext, leave the offset alone and re-seal on the next tick -
            // the same shape as a rotation landing mid-flush, and explicitly not a failure.
            this.reportUnestablishedLease();
            return;
          }
          if (code === "key_epoch_changed") {
            // The archive rotated between sealing and registering. Drop this
            // ciphertext and leave lastOffset alone: the next tick re-seals the same
            // delta under the new key. Expected during rotation, so not a failure.
            return;
          }
          if (code === "chunk_already_confirmed") {
            // A previous attempt's confirmation landed but its response was lost, so
            // our counters are behind. Re-read them from the manifest; retrying this
            // index forever would stall archiving for the rest of the session.
            await this.resyncCounters();
            return;
          }
        }
        throw err;
      }
      await this.deps.client.putObject(registered.putUrl, cipherBytes);
      await this.deps.client.confirmChunk(this.init.sessionId, index, {
        nonce: sealed.nonce,
        size: delta.byteLength,
        expectedKeyId: registered.keyId,
        ...this.lease(),
      });

      state.lastOffset = from + delta.byteLength;
      state.nextIndex = index + 1;
      state.consecutiveFailures = 0;
    } catch (err) {
      await this.handleFlushError(err);
    }
  }

  private async handleFlushError(err: unknown): Promise<void> {
    if (this.state === undefined || this.state.status !== "active") return;
    // Lease verdicts are decisions about who the writer is, not flush failures, so they are
    // classified before consecutiveFailures moves: counting an unestablished lease would
    // mark the archive failed after five ticks of an ordinary slow start.
    if (err instanceof ArchiveHttpError && err.status === 409) {
      const code = errorCodeOf(err);
      if (code === "identity_fenced") {
        this.fenceOut();
        return;
      }
      if (code === "lease_not_established") {
        this.reportUnestablishedLease();
        return;
      }
    }
    this.state.consecutiveFailures += 1;
    if (err instanceof ArchiveHttpError && err.status === 403) {
      this.state.status = "disabled";
      return;
    }
    if (this.state.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      this.state.status = "failed";
      try {
        await this.deps.client.patchStatus(this.init.sessionId, { status: "failed", ...this.lease() });
      } catch {
        // Session archiving is best-effort; the live session continues.
      }
    }
  }

  private disabledState(): ArchiverState {
    return {
      lastOffset: 0,
      nextIndex: 0,
      keyId: 0,
      consecutiveFailures: 0,
      status: "disabled",
    };
  }
}
