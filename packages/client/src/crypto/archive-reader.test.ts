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
import { ArchiveReadError, readArchive, unwrapArchiveSessionKey, unwrapArchiveSessionKeys } from "./archive-reader.js";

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
    currentKeyId: 0,
    chunkCount: 1,
    totalBytes: 0,
    createdAt: 1,
    updatedAt: 2,
    ownerRecoveryPublicKey: "UPK",
    orgRecoveryPublicKey: null,
  };
}

function sealChunk(input: { bytes: Uint8Array; sessionKey: string; index: number; getUrl: string; keyId?: number }) {
  const sealed = secretboxSeal(b64(input.bytes), input.sessionKey);
  return {
    entry: { index: input.index, keyId: input.keyId ?? 0, nonce: sealed.nonce, size: input.bytes.byteLength, getUrl: input.getUrl },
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

function ownerWrap(sessionKey: string, recoveryPublicKey: string, keyId = 0) {
  const sender = generateSigningKeyPair();
  const recipientCurve = convertPublicKey(recoveryPublicKey);
  if (recipientCurve === null) throw new Error("bad recovery public key");
  const sealed = boxSeal(sessionKey, recipientCurve, convertSecretKey(sender.secretKey));
  return { kind: "owner" as const, boxed: sealed.ciphertext, nonce: sealed.nonce, senderPublicKey: sender.publicKey, keyId };
}

function grantWrap(sessionKey: string, devicePublicKey: string, keyId = 0) {
  const sender = generateSigningKeyPair();
  const recipientCurve = convertPublicKey(devicePublicKey);
  if (recipientCurve === null) throw new Error("bad device public key");
  const sealed = boxSeal(sessionKey, recipientCurve, convertSecretKey(sender.secretKey));
  return { kind: "grant" as const, boxed: sealed.ciphertext, nonce: sealed.nonce, senderPublicKey: sender.publicKey, keyId };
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
      unwraps: [ownerWrap(sessionKey, provisioning.recoveryPublicKey)],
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
      unwraps: [grantWrap(sessionKey, device.publicKey)],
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
      unwraps: [],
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
      unwraps: [grantWrap(sessionKey, device.publicKey)],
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

  it("decrypts mixed key epochs with the matching unwrap for each chunk", async () => {
    const device = generateSigningKeyPair();
    const key0 = generateSymmetricKey();
    const key1 = generateSymmetricKey();
    const firstBytes = new TextEncoder().encode("{\"type\":\"event_msg\",\"payload\":{\"type\":\"agent_message\",\"message\":\"old\"}}\n");
    const secondBytes = new TextEncoder().encode("{\"type\":\"event_msg\",\"payload\":{\"type\":\"agent_message\",\"message\":\"new\"}}\n");
    const first = sealChunk({ bytes: firstBytes, sessionKey: key0, index: 0, keyId: 0, getUrl: "https://minio.test/e0" });
    const second = sealChunk({ bytes: secondBytes, sessionKey: key1, index: 0, keyId: 1, getUrl: "https://minio.test/e1" });
    const contents: ArchiveContentsResponse = {
      archive: { ...archiveBase("codex"), currentKeyId: 1, chunkCount: 2, totalBytes: firstBytes.byteLength + secondBytes.byteLength },
      chunks: [second.entry, first.entry],
      unwraps: [grantWrap(key1, device.publicKey, 1), grantWrap(key0, device.publicKey, 0)],
      urlTtlSeconds: 60,
    };

    const result = await readArchive(contents, {
      deviceSecretKeyB64: device.secretKey,
      fetchImpl: fakeFetch({
        "https://minio.test/e0": first.cipherBytes,
        "https://minio.test/e1": second.cipherBytes,
      }),
    });

    expect(result.rawJsonl).toBe(`${new TextDecoder().decode(firstBytes)}${new TextDecoder().decode(secondBytes)}`);
    expect(result.events).toEqual([
      { kind: "assistant_text", data: { text: "old" } },
      { kind: "assistant_text", data: { text: "new" } },
    ]);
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
      unwraps: [{ ...wrap, boxed: b64(new Uint8Array(24)) }],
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
      unwraps: [grantWrap(sessionKey, device.publicKey)],
      urlTtlSeconds: 60,
    };

    expect(unwrapArchiveSessionKey(contents, { deviceSecretKeyB64: device.secretKey })).toBe(sessionKey);
  });
});

describe("org recovery unwraps (mechanism C)", () => {
  function orgWrap(sessionKey: string, orgPublicKey: string, keyId = 0) {
    const sender = generateSigningKeyPair();
    const recipientCurve = convertPublicKey(orgPublicKey);
    if (recipientCurve === null) throw new Error("bad org public key");
    const sealed = boxSeal(sessionKey, recipientCurve, convertSecretKey(sender.secretKey));
    return { kind: "org" as const, boxed: sealed.ciphertext, nonce: sealed.nonce, senderPublicKey: sender.publicKey, keyId };
  }

  it("decrypts an archive with the reconstructed org secret", async () => {
    const orgKey = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();
    const rawBytes = new TextEncoder().encode(claudeJsonl);
    const chunk = sealChunk({ bytes: rawBytes, sessionKey, index: 0, getUrl: "https://minio.test/org-0" });
    const contents: ArchiveContentsResponse = {
      archive: { ...archiveBase("claude"), orgRecoveryPublicKey: orgKey.publicKey, totalBytes: rawBytes.byteLength },
      chunks: [chunk.entry],
      unwraps: [orgWrap(sessionKey, orgKey.publicKey)],
      urlTtlSeconds: 60,
    };

    const result = await readArchive(contents, {
      orgSecretKeyB64: orgKey.secretKey,
      fetchImpl: fakeFetch({ "https://minio.test/org-0": chunk.cipherBytes }),
    });

    expect(result.rawJsonl).toBe(claudeJsonl);
  });

  it("reports which secret an org unwrap needs when it is missing", () => {
    const orgKey = generateSigningKeyPair();
    const contents: ArchiveContentsResponse = {
      archive: archiveBase("claude"),
      chunks: [],
      unwraps: [orgWrap(generateSymmetricKey(), orgKey.publicKey)],
      urlTtlSeconds: 60,
    };

    // A device or user secret must not be silently tried against an org wrap.
    expect(() => unwrapArchiveSessionKeys(contents, { deviceSecretKeyB64: orgKey.secretKey }))
      .toThrow(/org unwrap requires orgSecretKeyB64/);
  });
});
