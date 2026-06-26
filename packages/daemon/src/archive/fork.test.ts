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
      chunkCount: 0,
      totalBytes: 0,
      createdAt: 0,
      updatedAt: 0,
      ownerRecoveryPublicKey: null,
      orgRecoveryPublicKey: null,
    },
    chunks: [],
    unwrap: null,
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
      unwrap: { kind: "grant", boxed: grant.ciphertext, nonce: grant.nonce, senderPublicKey: sender.publicKey },
    }), machine.secretKey, fetchImpl);

    expect(new TextDecoder().decode(bytes)).toBe("{\"one\":1}\n{\"two\":2}\n");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("throws cleanly when a chunk fetch fails", async () => {
    const machine = generateSigningKeyPair();
    const sender = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();
    const grant = boxSeal(sessionKey, convertPublicKey(machine.publicKey)!, convertSecretKey(sender.secretKey));
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 503 })) as unknown as typeof fetch;

    await expect(downloadAndDecrypt(archiveContents({
      chunks: [{ index: 0, keyId: 0, nonce: "nonce", size: 1, getUrl: "https://archive.test/down" }],
      unwrap: { kind: "grant", boxed: grant.ciphertext, nonce: grant.nonce, senderPublicKey: sender.publicKey },
    }), machine.secretKey, fetchImpl)).rejects.toThrow("chunk 0:0 returned 503");
  });

  it("requires a grant unwrap", async () => {
    await expect(downloadAndDecrypt(archiveContents(), "machine-secret"))
      .rejects.toThrow("daemon fork requires a grant unwrap");
  });
});
