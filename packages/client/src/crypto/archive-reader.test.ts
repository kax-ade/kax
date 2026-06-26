// @vitest-environment node
import { describe, expect, it } from "vitest";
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
import { buildProvisioning } from "./recovery.js";
import { ArchiveReadError, readArchive, unwrapArchiveSessionKey } from "./archive-reader.js";

const claudeJsonl = `${JSON.stringify({
  type: "assistant",
  message: { content: [{ type: "text", text: "hello archive" }] },
})}\n`;

const codexJsonl = `${JSON.stringify({
  type: "event_msg",
  payload: { type: "agent_message", message: "grant hello" },
})}\n`;

function archiveBase(vendor: "claude" | "codex"): ArchiveContentsResponse["archive"] {
  return {
    id: "a-1",
    sessionId: "s-1",
    workspaceId: "w-1",
    ownerUserId: "u-1",
    vendor,
    status: "complete",
    chunkCount: 1,
    totalBytes: 0,
    createdAt: 1,
    updatedAt: 2,
    ownerRecoveryPublicKey: "UPK",
    orgRecoveryPublicKey: null,
  };
}

function sealChunk(input: { bytes: Uint8Array; sessionKey: string; index: number; getUrl: string }) {
  const sealed = secretboxSeal(b64(input.bytes), input.sessionKey);
  return {
    entry: { index: input.index, keyId: 0, nonce: sealed.nonce, size: input.bytes.byteLength, getUrl: input.getUrl },
    cipherBytes: b64decode(sealed.ciphertext),
  };
}

function fakeFetch(chunks: Record<string, Uint8Array>, failures: Record<string, number> = {}): typeof fetch {
  return (async (url: string) => {
    if (failures[url] !== undefined) {
      return { ok: false, status: failures[url], arrayBuffer: async () => new ArrayBuffer(0) } as Response;
    }
    const bytes = chunks[url];
    if (bytes === undefined) throw new Error(`unexpected fetch ${url}`);
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    return { ok: true, status: 200, arrayBuffer: async () => copy } as Response;
  }) as unknown as typeof fetch;
}

function ownerWrap(sessionKey: string, recoveryPublicKey: string) {
  const sender = generateSigningKeyPair();
  const recipientCurve = convertPublicKey(recoveryPublicKey);
  if (recipientCurve === null) throw new Error("bad recovery public key");
  const sealed = boxSeal(sessionKey, recipientCurve, convertSecretKey(sender.secretKey));
  return { kind: "owner" as const, boxed: sealed.ciphertext, nonce: sealed.nonce, senderPublicKey: sender.publicKey, keyId: 0 };
}

function grantWrap(sessionKey: string, devicePublicKey: string) {
  const sender = generateSigningKeyPair();
  const recipientCurve = convertPublicKey(devicePublicKey);
  if (recipientCurve === null) throw new Error("bad device public key");
  const sealed = boxSeal(sessionKey, recipientCurve, convertSecretKey(sender.secretKey));
  return { kind: "grant" as const, boxed: sealed.ciphertext, nonce: sealed.nonce, senderPublicKey: sender.publicKey };
}

describe("ArchiveReader", () => {
  it("decrypts owner-wrapped archive chunks and normalizes Claude JSONL", async () => {
    const device = generateSigningKeyPair();
    const provisioning = await buildProvisioning({ deviceId: "dev1", devicePublicKey: device.publicKey, deviceSecretKey: device.secretKey });
    const sessionKey = generateSymmetricKey();
    const rawBytes = new TextEncoder().encode(claudeJsonl);
    const chunk = sealChunk({ bytes: rawBytes, sessionKey, index: 0, getUrl: "https://minio.test/chunk-0" });
    const contents: ArchiveContentsResponse = {
      archive: { ...archiveBase("claude"), ownerRecoveryPublicKey: provisioning.recoveryPublicKey, totalBytes: rawBytes.byteLength },
      chunks: [chunk.entry],
      unwrap: ownerWrap(sessionKey, provisioning.recoveryPublicKey),
      urlTtlSeconds: 60,
    };

    const result = await readArchive(contents, {
      uskB64: provisioning.usk,
      fetchImpl: fakeFetch({ "https://minio.test/chunk-0": chunk.cipherBytes }),
    });

    expect(result.rawJsonl).toBe(claudeJsonl);
    expect(result.bytesRead).toBe(rawBytes.byteLength);
    expect(result.events).toEqual([{ kind: "assistant_text", data: { text: "hello archive" } }]);
  });

  it("decrypts grant-wrapped archive chunks and normalizes Codex rollout JSONL", async () => {
    const device = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();
    const rawBytes = new TextEncoder().encode(codexJsonl);
    const chunk = sealChunk({ bytes: rawBytes, sessionKey, index: 0, getUrl: "https://minio.test/grant-0" });
    const contents: ArchiveContentsResponse = {
      archive: { ...archiveBase("codex"), totalBytes: rawBytes.byteLength },
      chunks: [chunk.entry],
      unwrap: grantWrap(sessionKey, device.publicKey),
      urlTtlSeconds: 60,
    };

    const result = await readArchive(contents, {
      deviceSecretKeyB64: device.secretKey,
      fetchImpl: fakeFetch({ "https://minio.test/grant-0": chunk.cipherBytes }),
    });

    expect(result.rawJsonl).toBe(codexJsonl);
    expect(result.events).toEqual([{ kind: "assistant_text", data: { text: "grant hello" } }]);
  });

  it("throws no-key when relay allowed read but returned no unwrap material", async () => {
    const contents: ArchiveContentsResponse = {
      archive: archiveBase("claude"),
      chunks: [],
      unwrap: null,
      urlTtlSeconds: 60,
    };

    await expect(readArchive(contents, { fetchImpl: fakeFetch({}) })).rejects.toMatchObject({ reason: "no-key" });
  });

  it("concatenates chunks before parsing a line split across chunk boundaries", async () => {
    const device = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();
    const rawBytes = new TextEncoder().encode(claudeJsonl);
    const first = sealChunk({ bytes: rawBytes.slice(0, 19), sessionKey, index: 0, getUrl: "https://minio.test/split-0" });
    const second = sealChunk({ bytes: rawBytes.slice(19), sessionKey, index: 1, getUrl: "https://minio.test/split-1" });
    const contents: ArchiveContentsResponse = {
      archive: { ...archiveBase("claude"), totalBytes: rawBytes.byteLength },
      chunks: [second.entry, first.entry],
      unwrap: grantWrap(sessionKey, device.publicKey),
      urlTtlSeconds: 60,
    };

    const result = await readArchive(contents, {
      deviceSecretKeyB64: device.secretKey,
      fetchImpl: fakeFetch({
        "https://minio.test/split-0": first.cipherBytes,
        "https://minio.test/split-1": second.cipherBytes,
      }),
    });

    expect(result.rawJsonl).toBe(claudeJsonl);
    expect(result.events).toEqual([{ kind: "assistant_text", data: { text: "hello archive" } }]);
  });

  it("throws decrypt-failed when the key wrap has been tampered with", async () => {
    const device = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();
    const rawBytes = new TextEncoder().encode(claudeJsonl);
    const chunk = sealChunk({ bytes: rawBytes, sessionKey, index: 0, getUrl: "https://minio.test/tampered" });
    const wrap = ownerWrap(sessionKey, device.publicKey);
    const contents: ArchiveContentsResponse = {
      archive: archiveBase("claude"),
      chunks: [chunk.entry],
      unwrap: { ...wrap, boxed: b64(new Uint8Array(24)) },
      urlTtlSeconds: 60,
    };

    await expect(readArchive(contents, {
      uskB64: device.secretKey,
      fetchImpl: fakeFetch({ "https://minio.test/tampered": chunk.cipherBytes }),
    })).rejects.toMatchObject({ reason: "decrypt-failed" });
  });

  it("unwraps the archive session key without downloading chunks", () => {
    const device = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();
    const contents: ArchiveContentsResponse = {
      archive: archiveBase("claude"),
      chunks: [],
      unwrap: grantWrap(sessionKey, device.publicKey),
      urlTtlSeconds: 60,
    };

    expect(unwrapArchiveSessionKey(contents, { deviceSecretKeyB64: device.secretKey })).toBe(sessionKey);
  });
});
