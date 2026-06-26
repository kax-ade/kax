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
    expect(client.registerChunk).toHaveBeenCalledWith("S", { index: 0 });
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
    expect(rotated).toEqual([{ sessionId: "S", key: newKey }]);
    expect(client.postKeyWrap).toHaveBeenCalledWith("S", expect.objectContaining({ recipient: "owner", keyId: 1 }));
    expect(client.postKeyWrap).toHaveBeenCalledWith("S", expect.objectContaining({ recipient: "org", keyId: 1 }));

    const combined = new Uint8Array(first.length + second.length);
    combined.set(first);
    combined.set(second, first.length);
    bytes = combined;
    size = combined.length;
    await archiver.pokeOnSize(size);

    expect(client.registerChunk).toHaveBeenNthCalledWith(1, "S", { index: 0 });
    expect(client.registerChunk).toHaveBeenNthCalledWith(2, "S", { index: 1 });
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
});
