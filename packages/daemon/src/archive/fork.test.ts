import { describe, expect, it, vi } from "vitest";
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
import type { ArchiveContentsResponse } from "@cadre/protocol";
import { downloadAndDecrypt } from "./fork.js";

function archiveContents(overrides: Partial<ArchiveContentsResponse> = {}): ArchiveContentsResponse {
  return {
    archive: {
      id: "a-1",
      sessionId: "s-old",
      workspaceId: "w-1",
      ownerUserId: "u-1",
      vendor: "claude",
      status: "complete",
      currentKeyId: 0,
      chunkCount: 0,
      totalBytes: 0,
      createdAt: 0,
      updatedAt: 0,
      ownerRecoveryPublicKey: null,
      orgRecoveryPublicKey: null,
    },
    chunks: [],
    unwraps: [],
    urlTtlSeconds: 60,
    ...overrides,
  };
}

describe("downloadAndDecrypt", () => {
  it("opens a grant unwrap with the machine key and concatenates decrypted chunks in archive order", async () => {
    const machine = generateSigningKeyPair();
    const sender = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();
    const grant = boxSeal(sessionKey, convertPublicKey(machine.publicKey)!, convertSecretKey(sender.secretKey));
    const first = new TextEncoder().encode("{\"one\":1}\n");
    const second = new TextEncoder().encode("{\"two\":2}\n");
    const sealedFirst = secretboxSeal(b64(first), sessionKey);
    const sealedSecond = secretboxSeal(b64(second), sessionKey);
    const chunks = new Map<string, Uint8Array>([
      ["https://archive.test/first", b64decode(sealedFirst.ciphertext)],
      ["https://archive.test/second", b64decode(sealedSecond.ciphertext)],
    ]);
    const fetchImpl = vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => chunks.get(url)!.buffer,
    })) as unknown as typeof fetch;

    const bytes = await downloadAndDecrypt(archiveContents({
      chunks: [
        { index: 1, keyId: 0, nonce: sealedSecond.nonce, size: second.byteLength, getUrl: "https://archive.test/second" },
        { index: 0, keyId: 0, nonce: sealedFirst.nonce, size: first.byteLength, getUrl: "https://archive.test/first" },
      ],
      unwraps: [{ kind: "grant", boxed: grant.ciphertext, nonce: grant.nonce, senderPublicKey: sender.publicKey, keyId: 0 }],
    }), machine.secretKey, fetchImpl);

    expect(new TextDecoder().decode(bytes)).toBe("{\"one\":1}\n{\"two\":2}\n");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("opens one grant unwrap per key epoch", async () => {
    const machine = generateSigningKeyPair();
    const sender0 = generateSigningKeyPair();
    const sender1 = generateSigningKeyPair();
    const key0 = generateSymmetricKey();
    const key1 = generateSymmetricKey();
    const grant0 = boxSeal(key0, convertPublicKey(machine.publicKey)!, convertSecretKey(sender0.secretKey));
    const grant1 = boxSeal(key1, convertPublicKey(machine.publicKey)!, convertSecretKey(sender1.secretKey));
    const first = new TextEncoder().encode("{\"old\":true}\n");
    const second = new TextEncoder().encode("{\"new\":true}\n");
    const sealedFirst = secretboxSeal(b64(first), key0);
    const sealedSecond = secretboxSeal(b64(second), key1);
    const chunks = new Map<string, Uint8Array>([
      ["https://archive.test/old", b64decode(sealedFirst.ciphertext)],
      ["https://archive.test/new", b64decode(sealedSecond.ciphertext)],
    ]);
    const fetchImpl = vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => chunks.get(url)!.buffer,
    })) as unknown as typeof fetch;

    const bytes = await downloadAndDecrypt(archiveContents({
      archive: { ...archiveContents().archive, currentKeyId: 1, chunkCount: 2 },
      chunks: [
        { index: 1, keyId: 1, nonce: sealedSecond.nonce, size: second.byteLength, getUrl: "https://archive.test/new" },
        { index: 0, keyId: 0, nonce: sealedFirst.nonce, size: first.byteLength, getUrl: "https://archive.test/old" },
      ],
      unwraps: [
        { kind: "grant", boxed: grant1.ciphertext, nonce: grant1.nonce, senderPublicKey: sender1.publicKey, keyId: 1 },
        { kind: "grant", boxed: grant0.ciphertext, nonce: grant0.nonce, senderPublicKey: sender0.publicKey, keyId: 0 },
      ],
    }), machine.secretKey, fetchImpl);

    expect(new TextDecoder().decode(bytes)).toBe("{\"old\":true}\n{\"new\":true}\n");
  });

  it("throws cleanly when a chunk fetch fails", async () => {
    const machine = generateSigningKeyPair();
    const sender = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();
    const grant = boxSeal(sessionKey, convertPublicKey(machine.publicKey)!, convertSecretKey(sender.secretKey));
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 503 })) as unknown as typeof fetch;

    await expect(downloadAndDecrypt(archiveContents({
      chunks: [{ index: 0, keyId: 0, nonce: "nonce", size: 1, getUrl: "https://archive.test/down" }],
      unwraps: [{ kind: "grant", boxed: grant.ciphertext, nonce: grant.nonce, senderPublicKey: sender.publicKey, keyId: 0 }],
    }), machine.secretKey, fetchImpl)).rejects.toThrow("chunk 0:0 returned 503");
  });

  it("requires a grant unwrap", async () => {
    await expect(downloadAndDecrypt(archiveContents(), "machine-secret"))
      .rejects.toThrow("daemon fork requires a grant unwrap");
  });
});
