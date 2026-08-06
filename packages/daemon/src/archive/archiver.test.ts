import { describe, expect, it, vi } from "vitest";
import {
  b64,
  b64decode,
  generateSigningKeyPair,
  generateSymmetricKey,
  secretboxOpen,
} from "@cadre/crypto";
import type { ArchiveInfo } from "@cadre/protocol";
import { ArchiveHttpError } from "./client.js";
import { FLUSH_SIZE_THRESHOLD, MAX_CONSECUTIVE_FAILURES, SessionArchiver } from "./archiver.js";
import { publishWriterLease, revokeWriterLease } from "./fence.js";
import { SessionKeyStore } from "./key-store.js";

function makeClientMock() {
  return {
    createArchive: vi.fn(),
    findArchive: vi.fn(),
    getArchiveContents: vi.fn(),
    patchStatus: vi.fn(),
    registerChunk: vi.fn(),
    confirmChunk: vi.fn(),
    postKeyWrap: vi.fn(),
    rotateKeyEpoch: vi.fn().mockResolvedValue({ newKeyId: 1 }),
    putObject: vi.fn(),
  };
}

function archiveInfo(overrides: Partial<ArchiveInfo> = {}): ArchiveInfo {
  const owner = generateSigningKeyPair();
  return {
    id: "A1",
    sessionId: "S",
    workspaceId: "W",
    ownerUserId: "U",
    vendor: "claude",
    status: "active",
    currentKeyId: 0,
    chunkCount: 0,
    totalBytes: 0,
    createdAt: 0,
    updatedAt: 0,
    ownerRecoveryPublicKey: owner.publicKey,
    orgRecoveryPublicKey: null,
    ...overrides,
  };
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("SessionArchiver", () => {
  it("creates an archive, posts owner keywrap, and schedules flush", async () => {
    const client = makeClientMock();
    client.findArchive.mockResolvedValue(null);
    client.createArchive.mockResolvedValue(archiveInfo());
    client.postKeyWrap.mockResolvedValue(undefined);
    const archiver = new SessionArchiver(
      {
        sessionId: "S",
        machineId: "M",
        workspaceId: "W",
        ownerUserId: "U",
        vendor: "claude",
        transcriptPath: "/tmp/jsonl",
        sessionKey: generateSymmetricKey(),
      },
      { client, readBytes: async () => new Uint8Array(0), statSize: async () => 0, now: () => 0 },
    );
    await archiver.start();
    expect(client.createArchive).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "S", machineId: "M", vendor: "claude" }));
    expect(client.postKeyWrap).toHaveBeenCalledWith("S", expect.objectContaining({ recipient: "owner" }));
    archiver.stop();
  });

  it("includes parentSessionId when creating a forked archive", async () => {
    const client = makeClientMock();
    client.findArchive.mockResolvedValue(null);
    client.createArchive.mockResolvedValue(archiveInfo());
    client.postKeyWrap.mockResolvedValue(undefined);
    const archiver = new SessionArchiver(
      {
        sessionId: "S-child",
        machineId: "M",
        workspaceId: "W",
        ownerUserId: "U",
        vendor: "claude",
        transcriptPath: "/tmp/jsonl",
        sessionKey: generateSymmetricKey(),
        parentSessionId: "S-parent",
      },
      { client, readBytes: async () => new Uint8Array(0), statSize: async () => 0, now: () => 0 },
    );

    await archiver.start();

    expect(client.createArchive).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "S-child",
      parentSessionId: "S-parent",
    }));
    archiver.stop();
  });

  it("disables itself if create returns 412 for a missing recovery key", async () => {
    const client = makeClientMock();
    client.findArchive.mockResolvedValue(null);
    client.createArchive.mockRejectedValue(new ArchiveHttpError(412, "session owner has no recovery key"));
    const archiver = new SessionArchiver(
      {
        sessionId: "S",
        machineId: "M",
        workspaceId: "W",
        ownerUserId: "U",
        vendor: "claude",
        transcriptPath: "/tmp/jsonl",
        sessionKey: generateSymmetricKey(),
      },
      { client, readBytes: async () => new Uint8Array(0), statSize: async () => 0, now: () => 0 },
    );
    await expect(archiver.start()).resolves.toBeUndefined();
    await archiver.finalize();
    expect(client.registerChunk).not.toHaveBeenCalled();
  });

  it("flushes a delta: registers, PUTs, confirms, and advances offset", async () => {
    const client = makeClientMock();
    client.findArchive.mockResolvedValue(null);
    client.createArchive.mockResolvedValue(archiveInfo());
    client.postKeyWrap.mockResolvedValue(undefined);
    client.registerChunk.mockResolvedValue({ index: 0, objectKey: "k0", putUrl: "http://m/u", ttlSeconds: 300 });
    client.putObject.mockResolvedValue(undefined);
    client.confirmChunk.mockResolvedValue(undefined);

    let size = 0;
    let bytes = new Uint8Array(0);
    const archiver = new SessionArchiver(
      {
        sessionId: "S",
        machineId: "M",
        workspaceId: "W",
        ownerUserId: "U",
        vendor: "claude",
        transcriptPath: "/tmp/jsonl",
        sessionKey: generateSymmetricKey(),
      },
      { client, readBytes: async (_p, from, to) => bytes.slice(from, to), statSize: async () => size, now: () => 0 },
    );
    await archiver.start();
    bytes = new Uint8Array(FLUSH_SIZE_THRESHOLD).fill(7);
    size = bytes.length;
    await archiver.pokeOnSize(size);
    expect(client.registerChunk).toHaveBeenCalledWith("S", { index: 0, expectedKeyId: 0 });
    expect(client.putObject).toHaveBeenCalledWith("http://m/u", expect.any(Uint8Array));
    expect(client.confirmChunk).toHaveBeenCalledWith("S", 0, expect.objectContaining({ size: bytes.length }));
    const registerOrder = client.registerChunk.mock.invocationCallOrder[0]!;
    const putOrder = client.putObject.mock.invocationCallOrder[0]!;
    const confirmOrder = client.confirmChunk.mock.invocationCallOrder[0]!;
    expect(registerOrder).toBeLessThan(putOrder);
    expect(putOrder).toBeLessThan(confirmOrder);
    await archiver.pokeOnSize(size);
    expect(client.registerChunk).toHaveBeenCalledTimes(1);
    archiver.stop();
  });

  it("rotates K_s for future chunks while old chunks remain decryptable with the old key", async () => {
    const client = makeClientMock();
    const owner = generateSigningKeyPair();
    const org = generateSigningKeyPair();
    client.findArchive.mockResolvedValue(null);
    client.createArchive.mockResolvedValue(archiveInfo({
      ownerRecoveryPublicKey: owner.publicKey,
      orgRecoveryPublicKey: org.publicKey,
    }));
    client.postKeyWrap.mockResolvedValue(undefined);
    client.registerChunk.mockImplementation((_sessionId: string, body: { index: number }) =>
      Promise.resolve({ index: body.index, objectKey: `k${body.index}`, putUrl: `http://m/${body.index}`, ttlSeconds: 300 }));
    client.putObject.mockResolvedValue(undefined);
    client.confirmChunk.mockResolvedValue(undefined);

    const oldKey = generateSymmetricKey();
    const sessionKeyStore = new SessionKeyStore();
    sessionKeyStore.set("S", oldKey);
    const rotated: { sessionId: string; key: string }[] = [];
    const first = new Uint8Array(FLUSH_SIZE_THRESHOLD).fill(1);
    const second = new Uint8Array(FLUSH_SIZE_THRESHOLD).fill(2);
    let bytes = new Uint8Array(0);
    let size = 0;

    const archiver = new SessionArchiver(
      {
        sessionId: "S",
        machineId: "M",
        workspaceId: "W",
        ownerUserId: "U",
        vendor: "claude",
        transcriptPath: "/tmp/jsonl",
        sessionKey: oldKey,
      },
      {
        client,
        sessionKeyStore,
        onSessionKeyRotated: (sessionId, key) => {
          rotated.push({ sessionId, key });
        },
        readBytes: async (_p, from, to) => bytes.slice(from, to),
        statSize: async () => size,
        now: () => 0,
      },
    );

    await archiver.start();
    bytes = first;
    size = bytes.length;
    await archiver.pokeOnSize(size);
    const firstCipher = client.putObject.mock.calls[0]![1] as Uint8Array;
    const firstNonce = client.confirmChunk.mock.calls[0]![2].nonce;
    expect(secretboxOpen({ nonce: firstNonce, ciphertext: b64(firstCipher) }, oldKey)).toBe(b64(first));

    await archiver.rotateKey(1);
    const newKey = sessionKeyStore.get("S")!;
    expect(newKey).not.toBe(oldKey);
    // start() publishes once the epoch is established, so the rotation is the last
    // notification rather than the only one.
    expect(rotated.at(-1)).toEqual({ sessionId: "S", key: newKey });
    expect(client.postKeyWrap).toHaveBeenCalledWith("S", expect.objectContaining({ recipient: "owner", keyId: 1 }));
    expect(client.postKeyWrap).toHaveBeenCalledWith("S", expect.objectContaining({ recipient: "org", keyId: 1 }));

    const combined = new Uint8Array(first.length + second.length);
    combined.set(first);
    combined.set(second, first.length);
    bytes = combined;
    size = combined.length;
    await archiver.pokeOnSize(size);

    expect(client.registerChunk).toHaveBeenNthCalledWith(1, "S", { index: 0, expectedKeyId: 0 });
    expect(client.registerChunk).toHaveBeenNthCalledWith(2, "S", { index: 1, expectedKeyId: 1 });
    const secondCipher = client.putObject.mock.calls[1]![1] as Uint8Array;
    const secondNonce = client.confirmChunk.mock.calls[1]![2].nonce;
    expect(secretboxOpen({ nonce: secondNonce, ciphertext: b64(secondCipher) }, oldKey)).toBeNull();
    expect(secretboxOpen({ nonce: secondNonce, ciphertext: b64(secondCipher) }, newKey)).toBe(b64(second));
    archiver.stop();
  });

  it("waits for an in-flight flush before patching status complete", async () => {
    const client = makeClientMock();
    client.findArchive.mockResolvedValue(null);
    client.createArchive.mockResolvedValue(archiveInfo());
    client.postKeyWrap.mockResolvedValue(undefined);
    client.registerChunk.mockResolvedValue({ index: 0, objectKey: "k0", putUrl: "http://m/u", ttlSeconds: 300 });
    client.confirmChunk.mockResolvedValue(undefined);
    client.patchStatus.mockResolvedValue(archiveInfo({ status: "complete" }));

    const putStarted = deferred();
    const putDone = deferred();
    client.putObject.mockImplementation(() => {
      putStarted.resolve(undefined);
      return putDone.promise;
    });

    const bytes = new Uint8Array(FLUSH_SIZE_THRESHOLD).fill(3);
    const archiver = new SessionArchiver(
      {
        sessionId: "S",
        machineId: "M",
        workspaceId: "W",
        ownerUserId: "U",
        vendor: "claude",
        transcriptPath: "/tmp/jsonl",
        sessionKey: generateSymmetricKey(),
      },
      { client, readBytes: async (_p, from, to) => bytes.slice(from, to), statSize: async () => bytes.length, now: () => 0 },
    );
    await archiver.start();

    const tickPromise = archiver.tick();
    await putStarted.promise;
    const finalizePromise = archiver.finalize();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.patchStatus).not.toHaveBeenCalledWith("S", { status: "complete" });

    putDone.resolve(undefined);
    await tickPromise;
    await finalizePromise;

    expect(client.confirmChunk).toHaveBeenCalledWith("S", 0, expect.objectContaining({ size: bytes.length }));
    expect(client.patchStatus).toHaveBeenCalledWith("S", { status: "complete" });
    const confirmOrder = client.confirmChunk.mock.invocationCallOrder[0]!;
    const patchOrder = client.patchStatus.mock.invocationCallOrder[0]!;
    expect(confirmOrder).toBeLessThan(patchOrder);
  });

  it("resumes from manifest counters", async () => {
    const client = makeClientMock();
    client.findArchive.mockResolvedValue(archiveInfo({ chunkCount: 3, totalBytes: 4096 }));
    client.postKeyWrap.mockResolvedValue(undefined);
    const archiver = new SessionArchiver(
      {
        sessionId: "S",
        machineId: "M",
        workspaceId: "W",
        ownerUserId: "U",
        vendor: "claude",
        transcriptPath: "/tmp/jsonl",
        sessionKey: generateSymmetricKey(),
      },
      { client, readBytes: async () => new Uint8Array(0), statSize: async () => 4096, now: () => 0 },
    );
    await archiver.start();
    await archiver.pokeOnSize(4096);
    expect(client.createArchive).not.toHaveBeenCalled();
    expect(client.registerChunk).not.toHaveBeenCalled();
    archiver.stop();
  });

  it("posts wraps at the archive's own epoch, without rotating, for a fresh archive", async () => {
    const client = makeClientMock();
    client.findArchive.mockResolvedValue(null);
    client.createArchive.mockResolvedValue(archiveInfo({ orgRecoveryPublicKey: generateSigningKeyPair().publicKey }));
    client.postKeyWrap.mockResolvedValue(undefined);
    const archiver = new SessionArchiver(
      {
        sessionId: "S", machineId: "M", workspaceId: "W", ownerUserId: "U",
        vendor: "claude", transcriptPath: "/tmp/jsonl", sessionKey: generateSymmetricKey(),
      },
      { client, readBytes: async () => new Uint8Array(0), statSize: async () => 0, now: () => 0 },
    );

    await archiver.start();

    expect(client.rotateKeyEpoch).not.toHaveBeenCalled();
    expect(client.postKeyWrap).toHaveBeenCalledWith("S", expect.objectContaining({ recipient: "owner", keyId: 0 }));
    expect(client.postKeyWrap).toHaveBeenCalledWith("S", expect.objectContaining({ recipient: "org", keyId: 0 }));
    archiver.stop();
  });

  it("claims a new epoch when resuming an archive that already has chunks", async () => {
    // K_s lives only in memory, so a daemon restart mints a fresh one. Writing that
    // key's wrap over the existing epoch would destroy the only way to decrypt the
    // chunks already archived under the previous key.
    const client = makeClientMock();
    client.findArchive.mockResolvedValue(archiveInfo({
      currentKeyId: 2,
      chunkCount: 3,
      totalBytes: 4096,
      orgRecoveryPublicKey: generateSigningKeyPair().publicKey,
    }));
    client.rotateKeyEpoch.mockResolvedValue({ newKeyId: 3 });
    client.postKeyWrap.mockResolvedValue(undefined);
    const archiver = new SessionArchiver(
      {
        sessionId: "S", machineId: "M", workspaceId: "W", ownerUserId: "U",
        vendor: "claude", transcriptPath: "/tmp/jsonl", sessionKey: generateSymmetricKey(),
      },
      { client, readBytes: async () => new Uint8Array(0), statSize: async () => 4096, now: () => 0 },
    );

    await archiver.start();

    expect(client.rotateKeyEpoch).toHaveBeenCalledWith("S", expect.stringContaining("resume-S-"));
    expect(client.postKeyWrap).toHaveBeenCalledTimes(2);
    for (const [, body] of client.postKeyWrap.mock.calls) {
      expect((body as { keyId: number }).keyId).toBe(3);
    }
    archiver.stop();
  });

  it("ignores the rotate echo for an epoch it claimed itself", async () => {
    // Claiming an epoch makes the relay emit session.rotate-key back to this
    // machine. If that echo were handled while start() was still publishing, two
    // rotations would race and the epoch could end up wrapping a different key
    // than the one sealing chunks.
    const client = makeClientMock();
    client.findArchive.mockResolvedValue(archiveInfo({ currentKeyId: 0, chunkCount: 1 }));
    const gate = deferred<{ newKeyId: number }>();
    client.rotateKeyEpoch.mockReturnValue(gate.promise);
    client.postKeyWrap.mockResolvedValue(undefined);
    client.registerChunk.mockResolvedValue({ index: 0, objectKey: "o", putUrl: "u", ttlSeconds: 60 });
    client.putObject.mockResolvedValue(undefined);
    client.confirmChunk.mockResolvedValue(undefined);

    const sessionKeyStore = new SessionKeyStore();
    const key = generateSymmetricKey();
    sessionKeyStore.set("S", key);
    const payload = new Uint8Array([1, 2, 3, 4]);
    const archiver = new SessionArchiver(
      {
        sessionId: "S", machineId: "M", workspaceId: "W", ownerUserId: "U",
        vendor: "claude", transcriptPath: "/tmp/jsonl", sessionKey: key,
      },
      {
        client, sessionKeyStore,
        readBytes: async () => payload,
        statSize: async () => payload.length,
        now: () => 0,
      },
    );

    const starting = archiver.start();
    await vi.waitFor(() => expect(client.rotateKeyEpoch).toHaveBeenCalled());
    const echo = archiver.rotateKey(1); // arrives while the claim is still in flight
    gate.resolve({ newKeyId: 1 });
    await starting;
    await echo;

    // Exactly one wrap, at the epoch we claimed - the echo must not publish a second.
    expect(client.postKeyWrap.mock.calls.map(([, body]) => (body as { keyId: number }).keyId)).toEqual([1]);

    await archiver.tick();
    const cipher = client.putObject.mock.calls[0]![1] as Uint8Array;
    const nonce = client.confirmChunk.mock.calls[0]![2].nonce;
    // The key sealing chunks is still the key wrapped at that epoch.
    expect(secretboxOpen({ nonce, ciphertext: b64(cipher) }, sessionKeyStore.get("S")!)).toBe(b64(payload));
    archiver.stop();
  });

  it("resyncs counters instead of stalling when a confirmation landed but its reply was lost", async () => {
    const client = makeClientMock();
    const info = archiveInfo();
    client.findArchive.mockResolvedValueOnce(null); // start(): fresh archive
    client.createArchive.mockResolvedValue(info);
    client.postKeyWrap.mockResolvedValue(undefined);
    client.registerChunk
      .mockResolvedValueOnce({ index: 0, objectKey: "o", keyId: 0, putUrl: "u", ttlSeconds: 60 })
      .mockRejectedValueOnce(new ArchiveHttpError(409, JSON.stringify({ error: "chunk already confirmed", code: "chunk_already_confirmed" })))
      .mockResolvedValueOnce({ index: 1, objectKey: "o1", keyId: 0, putUrl: "u1", ttlSeconds: 60 });
    client.putObject.mockResolvedValue(undefined);
    // The relay recorded the chunk; only the response was lost.
    client.confirmChunk.mockRejectedValueOnce(new Error("socket hang up")).mockResolvedValue(undefined);

    let size = 4;
    const archiver = new SessionArchiver(
      {
        sessionId: "S", machineId: "M", workspaceId: "W", ownerUserId: "U",
        vendor: "claude", transcriptPath: "/tmp/jsonl", sessionKey: generateSymmetricKey(),
      },
      { client, readBytes: async (_p, from, to) => new Uint8Array(to - from), statSize: async () => size, now: () => 0 },
    );

    await archiver.start();
    await archiver.tick(); // registers + uploads index 0, confirm reply lost

    // The relay's manifest now shows the chunk as durable.
    client.findArchive.mockResolvedValue({ ...info, chunkCount: 1, totalBytes: 4 });
    await archiver.tick(); // hits 409 already-confirmed, resyncs rather than looping

    size = 8;
    await archiver.tick();
    // Archiving continued past the lost confirmation instead of retrying index 0.
    expect(client.registerChunk).toHaveBeenLastCalledWith("S", { index: 1, expectedKeyId: 0 });
    archiver.stop();
  });

  it("re-seals instead of uploading when registration reports the epoch moved", async () => {
    const client = makeClientMock();
    client.findArchive.mockResolvedValue(null);
    client.createArchive.mockResolvedValue(archiveInfo());
    client.postKeyWrap.mockResolvedValue(undefined);
    // The archive rotated between sealing and registering.
    client.registerChunk
      .mockRejectedValueOnce(new ArchiveHttpError(409, JSON.stringify({ error: "key epoch changed", code: "key_epoch_changed" })))
      .mockResolvedValueOnce({ index: 0, objectKey: "o", keyId: 1, putUrl: "u", ttlSeconds: 60 });
    client.putObject.mockResolvedValue(undefined);
    client.confirmChunk.mockResolvedValue(undefined);

    const payload = new Uint8Array([5, 6, 7, 8]);
    const archiver = new SessionArchiver(
      {
        sessionId: "S", machineId: "M", workspaceId: "W", ownerUserId: "U",
        vendor: "claude", transcriptPath: "/tmp/jsonl", sessionKey: generateSymmetricKey(),
      },
      { client, readBytes: async (_p, from, to) => payload.slice(from, to), statSize: async () => payload.length, now: () => 0 },
    );

    await archiver.start();
    await archiver.tick();

    // Nothing uploaded under the stale epoch, and the offset did not advance...
    expect(client.putObject).not.toHaveBeenCalled();
    expect(client.confirmChunk).not.toHaveBeenCalled();

    // ...so the same delta is re-sealed and uploaded on the next tick.
    await archiver.tick();
    expect(client.registerChunk).toHaveBeenNthCalledWith(2, "S", { index: 0, expectedKeyId: 0 });
    expect(client.putObject).toHaveBeenCalledTimes(1);
    expect(client.confirmChunk).toHaveBeenCalledWith("S", 0, expect.objectContaining({ size: payload.length }));
    archiver.stop();
  });

  it("does not seal a queued flush after a rotation failed to publish its wraps", async () => {
    // The relay has already advanced the epoch by the time the event arrives, so a
    // flush that was queued while the rotation was in flight must not go on to seal
    // with the old key: it would register under an epoch whose wraps never landed.
    const client = makeClientMock();
    client.findArchive.mockResolvedValue(null);
    client.createArchive.mockResolvedValue(archiveInfo());
    const wrapGate = deferred<void>();
    client.postKeyWrap
      .mockResolvedValueOnce(undefined) // start()'s wrap succeeds
      .mockImplementationOnce(() => wrapGate.promise); // the rotation's wrap fails
    client.registerChunk.mockResolvedValue({ index: 0, objectKey: "o", putUrl: "u", ttlSeconds: 60 });

    const payload = new Uint8Array([9, 9, 9, 9]);
    const archiver = new SessionArchiver(
      {
        sessionId: "S", machineId: "M", workspaceId: "W", ownerUserId: "U",
        vendor: "claude", transcriptPath: "/tmp/jsonl", sessionKey: generateSymmetricKey(),
      },
      { client, readBytes: async () => payload, statSize: async () => payload.length, now: () => 0 },
    );

    await archiver.start();
    const rotating = archiver.rotateKey(1);
    await vi.waitFor(() => expect(client.postKeyWrap).toHaveBeenCalledTimes(2));
    const flushing = archiver.tick(); // queued behind the in-flight rotation
    wrapGate.reject(new ArchiveHttpError(500, "wrap failed"));

    await expect(rotating).rejects.toThrow();
    await flushing;

    expect(client.registerChunk).not.toHaveBeenCalled();
    expect(client.putObject).not.toHaveBeenCalled();
    archiver.stop();
  });

  it("retries the epoch claim once with the same operation id", async () => {
    const client = makeClientMock();
    client.findArchive.mockResolvedValue(archiveInfo({ currentKeyId: 2, chunkCount: 1 }));
    client.postKeyWrap.mockResolvedValue(undefined);
    client.rotateKeyEpoch
      .mockRejectedValueOnce(new ArchiveHttpError(503, "unavailable"))
      .mockResolvedValueOnce({ newKeyId: 3 });

    const archiver = new SessionArchiver(
      {
        sessionId: "S", machineId: "M", workspaceId: "W", ownerUserId: "U",
        vendor: "claude", transcriptPath: "/tmp/jsonl", sessionKey: generateSymmetricKey(),
      },
      { client, readBytes: async () => new Uint8Array(0), statSize: async () => 0, now: () => 1234 },
    );

    await archiver.start();

    // Same operation id both times, so the relay cannot burn two epochs.
    const ids = client.rotateKeyEpoch.mock.calls.map(([, operationId]) => operationId);
    expect(ids).toEqual(["resume-S-1234", "resume-S-1234"]);
    expect(client.postKeyWrap).toHaveBeenCalledWith("S", expect.objectContaining({ keyId: 3 }));
    archiver.stop();
  });

  it("does not retry the epoch claim when the relay refuses it", async () => {
    const client = makeClientMock();
    client.findArchive.mockResolvedValue(archiveInfo({ currentKeyId: 1, chunkCount: 1 }));
    client.rotateKeyEpoch.mockRejectedValue(new ArchiveHttpError(403, "forbidden"));

    const archiver = new SessionArchiver(
      {
        sessionId: "S", machineId: "M", workspaceId: "W", ownerUserId: "U",
        vendor: "claude", transcriptPath: "/tmp/jsonl", sessionKey: generateSymmetricKey(),
      },
      { client, readBytes: async () => new Uint8Array(8), statSize: async () => 8, now: () => 1 },
    );

    await archiver.start();
    await archiver.tick();

    expect(client.rotateKeyEpoch).toHaveBeenCalledTimes(1);
    expect(client.postKeyWrap).not.toHaveBeenCalled();
    expect(client.registerChunk).not.toHaveBeenCalled();
    archiver.stop();
  });

  it("does not archive at all when claiming a new epoch on resume fails", async () => {
    const client = makeClientMock();
    client.findArchive.mockResolvedValue(archiveInfo({ currentKeyId: 1, chunkCount: 2, totalBytes: 100 }));
    client.rotateKeyEpoch.mockRejectedValue(new ArchiveHttpError(500, "boom"));
    const archiver = new SessionArchiver(
      {
        sessionId: "S", machineId: "M", workspaceId: "W", ownerUserId: "U",
        vendor: "claude", transcriptPath: "/tmp/jsonl", sessionKey: generateSymmetricKey(),
      },
      { client, readBytes: async () => new Uint8Array(8), statSize: async () => 4096, now: () => 0 },
    );

    await archiver.start();
    await archiver.pokeOnSize(4096);

    // Never clobber a wrap we cannot safely replace, and never write chunks that
    // no wrapped key can open.
    expect(client.postKeyWrap).not.toHaveBeenCalled();
    expect(client.registerChunk).not.toHaveBeenCalled();
    archiver.stop();
  });

  it("transitions to failed after MAX_CONSECUTIVE_FAILURES on the chunk path", async () => {
    const client = makeClientMock();
    client.findArchive.mockResolvedValue(null);
    client.createArchive.mockResolvedValue(archiveInfo());
    client.postKeyWrap.mockResolvedValue(undefined);
    client.registerChunk.mockRejectedValue(new ArchiveHttpError(500, "boom"));
    client.patchStatus.mockResolvedValue(archiveInfo({ status: "failed" }));

    const bytes = new Uint8Array(FLUSH_SIZE_THRESHOLD).fill(1);
    const archiver = new SessionArchiver(
      {
        sessionId: "S",
        machineId: "M",
        workspaceId: "W",
        ownerUserId: "U",
        vendor: "claude",
        transcriptPath: "/tmp/jsonl",
        sessionKey: generateSymmetricKey(),
      },
      { client, readBytes: async () => bytes, statSize: async () => bytes.length, now: () => 0 },
    );
    await archiver.start();
    for (let i = 0; i < MAX_CONSECUTIVE_FAILURES; i += 1) await archiver.pokeOnSize(bytes.length);
    expect(client.patchStatus).toHaveBeenCalledWith("S", { status: "failed" });
    archiver.stop();
  });

  it("archives arbitrary byte splits without parsing JSON lines", async () => {
    const client = makeClientMock();
    client.findArchive.mockResolvedValue(null);
    client.createArchive.mockResolvedValue(archiveInfo());
    client.postKeyWrap.mockResolvedValue(undefined);
    client.registerChunk.mockImplementation((_sessionId: string, body: { index: number }) =>
      Promise.resolve({ index: body.index, objectKey: `k${body.index}`, putUrl: `http://m/${body.index}`, ttlSeconds: 300 }));
    const puts: Uint8Array[] = [];
    client.putObject.mockImplementation((_url: string, body: Uint8Array) => {
      puts.push(body);
      return Promise.resolve();
    });
    client.confirmChunk.mockResolvedValue(undefined);

    const sessionKey = generateSymmetricKey();
    const prefix = new Uint8Array(FLUSH_SIZE_THRESHOLD).fill(120);
    const suffix = new TextEncoder().encode('{"role":"user","content":"x"}\n');
    const bytes = new Uint8Array(prefix.length + suffix.length);
    bytes.set(prefix);
    bytes.set(suffix, prefix.length);
    let size = 0;

    const archiver = new SessionArchiver(
      {
        sessionId: "S",
        machineId: "M",
        workspaceId: "W",
        ownerUserId: "U",
        vendor: "claude",
        transcriptPath: "/tmp/jsonl",
        sessionKey,
      },
      { client, readBytes: async (_p, from, to) => bytes.slice(from, to), statSize: async () => size, now: () => 0 },
    );
    await archiver.start();
    size = FLUSH_SIZE_THRESHOLD;
    await archiver.pokeOnSize(size);
    size = bytes.length;
    await archiver.finalize();

    const reconstructed = puts.map((cipherBytes, index) => {
      const [, , body] = client.confirmChunk.mock.calls[index]!;
      const opened = secretboxOpen({ nonce: body.nonce, ciphertext: b64(cipherBytes) }, sessionKey);
      expect(opened).not.toBeNull();
      return b64decode(opened!);
    });
    const out = new Uint8Array(reconstructed.reduce((sum, chunk) => sum + chunk.length, 0));
    let offset = 0;
    for (const chunk of reconstructed) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    expect(out).toEqual(bytes);
  });

  describe("writer lease (F1)", () => {
    const LEASE = { fenceEpoch: 4, writerId: "w-self" };
    const FENCED = new ArchiveHttpError(409, JSON.stringify({ error: "identity fenced", code: "identity_fenced" }));

    it("presents the lease its forwarder claimed on every archive-mutating call", async () => {
      const client = makeClientMock();
      const info = archiveInfo({ currentKeyId: 0 });
      client.findArchive.mockResolvedValue(info); // resumed, so it also rotates
      client.postKeyWrap.mockResolvedValue(undefined);
      client.rotateKeyEpoch.mockResolvedValue({ newKeyId: 1 });
      client.registerChunk.mockResolvedValue({ index: 0, objectKey: "k", keyId: 1, putUrl: "u", ttlSeconds: 1 });
      client.putObject.mockResolvedValue(undefined);
      client.confirmChunk.mockResolvedValue(undefined);
      client.patchStatus.mockResolvedValue(info);
      publishWriterLease("M-lease", LEASE);
      try {
        const archiver = new SessionArchiver(
          {
            sessionId: "S", machineId: "M-lease", workspaceId: "W", ownerUserId: "U", vendor: "claude",
            transcriptPath: "/tmp/jsonl", sessionKey: generateSymmetricKey(),
          },
          { client, readBytes: async (_p, from, to) => new Uint8Array(to - from), statSize: async () => 4, now: () => 0 },
        );
        await archiver.start();
        await archiver.finalize();

        expect(client.rotateKeyEpoch).toHaveBeenCalledWith("S", expect.stringContaining("resume-S-"), LEASE);
        expect(client.postKeyWrap).toHaveBeenCalledWith("S", expect.objectContaining(LEASE));
        expect(client.registerChunk).toHaveBeenCalledWith("S", expect.objectContaining({ index: 0, ...LEASE }));
        expect(client.confirmChunk).toHaveBeenCalledWith("S", 0, expect.objectContaining(LEASE));
        expect(client.patchStatus).toHaveBeenCalledWith("S", expect.objectContaining({ status: "complete", ...LEASE }));
      } finally {
        revokeWriterLease("M-lease");
      }
    });

    it("presents nothing when no lease was claimed, leaving pre-F1 bodies untouched", async () => {
      const client = makeClientMock();
      client.findArchive.mockResolvedValue(null);
      client.createArchive.mockResolvedValue(archiveInfo());
      client.postKeyWrap.mockResolvedValue(undefined);
      client.registerChunk.mockResolvedValue({ index: 0, objectKey: "k", keyId: 0, putUrl: "u", ttlSeconds: 1 });
      client.putObject.mockResolvedValue(undefined);
      client.confirmChunk.mockResolvedValue(undefined);
      const archiver = new SessionArchiver(
        {
          sessionId: "S", machineId: "M-noleaase", workspaceId: "W", ownerUserId: "U", vendor: "claude",
          transcriptPath: "/tmp/jsonl", sessionKey: generateSymmetricKey(),
        },
        { client, readBytes: async (_p, from, to) => new Uint8Array(to - from), statSize: async () => 4, now: () => 0 },
      );
      await archiver.start();
      await archiver.tick();
      expect(client.registerChunk).toHaveBeenCalledWith("S", { index: 0, expectedKeyId: 0 });
      archiver.stop();
    });

    it("stops archiving for good when the relay fences the identity", async () => {
      const client = makeClientMock();
      client.findArchive.mockResolvedValue(null);
      client.createArchive.mockResolvedValue(archiveInfo());
      client.postKeyWrap.mockResolvedValue(undefined);
      client.registerChunk.mockRejectedValue(FENCED);
      const archiver = new SessionArchiver(
        {
          sessionId: "S", machineId: "M-fenced", workspaceId: "W", ownerUserId: "U", vendor: "claude",
          transcriptPath: "/tmp/jsonl", sessionKey: generateSymmetricKey(),
        },
        {
          client, readBytes: async (_p, from, to) => new Uint8Array(to - from), statSize: async () => 4, now: () => 0,
          writerLease: () => LEASE,
        },
      );
      await archiver.start();
      await archiver.tick();

      expect(client.registerChunk).toHaveBeenCalledTimes(1);
      // A fence is terminal, not a retryable failure: no upload, no confirmation, and
      // crucially no status patch - that write is fenced too, and would report the
      // surviving writer's archive as failed.
      expect(client.putObject).not.toHaveBeenCalled();
      expect(client.patchStatus).not.toHaveBeenCalled();

      await archiver.tick();
      await archiver.finalize();
      expect(client.registerChunk).toHaveBeenCalledTimes(1);
      expect(client.patchStatus).not.toHaveBeenCalled();
    });

    it("retries instead of stopping while its lease is not established yet", async () => {
      const NOT_ESTABLISHED = new ArchiveHttpError(409, JSON.stringify({ code: "lease_not_established" }));
      const client = makeClientMock();
      client.findArchive.mockResolvedValue(null);
      client.createArchive.mockResolvedValue(archiveInfo());
      client.postKeyWrap.mockResolvedValue(undefined);
      // The uplink claim has not landed; the relay refuses, retryably.
      client.registerChunk
        .mockRejectedValueOnce(NOT_ESTABLISHED)
        .mockRejectedValueOnce(NOT_ESTABLISHED)
        .mockRejectedValueOnce(NOT_ESTABLISHED)
        .mockRejectedValueOnce(NOT_ESTABLISHED)
        .mockRejectedValueOnce(NOT_ESTABLISHED)
        .mockRejectedValueOnce(NOT_ESTABLISHED)
        .mockResolvedValue({ index: 0, objectKey: "k", keyId: 0, putUrl: "u", ttlSeconds: 1 });
      client.putObject.mockResolvedValue(undefined);
      client.confirmChunk.mockResolvedValue(undefined);
      const archiver = new SessionArchiver(
        {
          sessionId: "S", machineId: "M-pending", workspaceId: "W", ownerUserId: "U", vendor: "claude",
          transcriptPath: "/tmp/jsonl", sessionKey: generateSymmetricKey(),
        },
        {
          client, readBytes: async (_p, from, to) => new Uint8Array(to - from), statSize: async () => 4, now: () => 0,
          writerLease: () => LEASE,
        },
      );
      await archiver.start();
      // More refusals than MAX_CONSECUTIVE_FAILURES: a slow start must not mark the archive
      // failed, because these are not flush failures.
      for (let attempt = 0; attempt < MAX_CONSECUTIVE_FAILURES + 1; attempt += 1) await archiver.tick();
      expect(client.patchStatus).not.toHaveBeenCalled();
      expect(client.putObject).not.toHaveBeenCalled();

      // Once the claim lands, the same delta is sealed and archived from the same offset.
      await archiver.tick();
      expect(client.putObject).toHaveBeenCalledTimes(1);
      expect(client.confirmChunk).toHaveBeenCalledWith("S", 0, expect.objectContaining(LEASE));
      archiver.stop();
    });

    it("does not stop for a fence on a route it can lose harmlessly", async () => {
      const client = makeClientMock();
      client.findArchive.mockResolvedValue(null);
      client.createArchive.mockResolvedValue(archiveInfo());
      client.postKeyWrap.mockResolvedValue(undefined);
      client.registerChunk.mockResolvedValue({ index: 0, objectKey: "k", keyId: 0, putUrl: "u", ttlSeconds: 1 });
      client.putObject.mockResolvedValue(undefined);
      client.confirmChunk.mockRejectedValueOnce(FENCED).mockResolvedValue(undefined);
      const archiver = new SessionArchiver(
        {
          sessionId: "S", machineId: "M-fenced-confirm", workspaceId: "W", ownerUserId: "U", vendor: "claude",
          transcriptPath: "/tmp/jsonl", sessionKey: generateSymmetricKey(),
        },
        {
          client, readBytes: async (_p, from, to) => new Uint8Array(to - from), statSize: async () => 4, now: () => 0,
          writerLease: () => LEASE,
        },
      );
      await archiver.start();
      await archiver.tick();
      // A fenced confirmation is terminal too - the writer has lost the identity, and its
      // offset never advanced, so retrying would re-register the same index forever.
      await archiver.tick();
      await archiver.finalize();
      expect(client.registerChunk).toHaveBeenCalledTimes(1);
      expect(client.patchStatus).not.toHaveBeenCalled();
    });
  });
});
