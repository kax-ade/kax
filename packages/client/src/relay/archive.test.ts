import { describe, expect, it, vi } from "vitest";
import { getArchive, getArchiveContents } from "./archive.js";

const archive = {
  id: "a-1",
  sessionId: "s-1",
  workspaceId: "w-1",
  ownerUserId: "u-1",
  vendor: "claude",
  status: "complete",
  chunkCount: 1,
  totalBytes: 25,
  createdAt: 1,
  updatedAt: 2,
  ownerRecoveryPublicKey: "UPK",
  orgRecoveryPublicKey: null,
};

function fakeFetch(routes: Record<string, (init?: RequestInit) => { status?: number; body?: unknown }>) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    for (const [expectedUrl, handler] of Object.entries(routes)) {
      if (url === expectedUrl) {
        const out = handler(init);
        const status = out.status ?? 200;
        return { ok: status < 400, status, json: async () => out.body ?? {} };
      }
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof fetch;
}

describe("relay archive REST", () => {
  it("gets archive metadata with a bearer token", async () => {
    let request: { auth?: string; method?: string } = {};
    const fetchImpl = fakeFetch({
      "http://relay.test/archives/s-1": (init) => {
        request = {
          auth: (init?.headers as Record<string, string> | undefined)?.authorization,
          method: init?.method,
        };
        return { body: archive };
      },
    });

    await expect(getArchive("http://relay.test/", "tok-1", "s-1", fetchImpl)).resolves.toEqual(archive);
    expect(request).toEqual({ auth: "Bearer tok-1", method: undefined });
  });

  it("maps missing archive metadata to null", async () => {
    const fetchImpl = fakeFetch({
      "http://relay.test/archives/s-missing": () => ({ status: 404, body: { error: "not found" } }),
    });

    await expect(getArchive("http://relay.test", "tok-1", "s-missing", fetchImpl)).resolves.toBeNull();
  });

  it("gets archive contents with chunks and unwrap material", async () => {
    let request: { auth?: string; method?: string } = {};
    const contents = {
      archive,
      chunks: [{ index: 0, keyId: 0, nonce: "chunk-nonce", size: 25, getUrl: "https://minio.test/chunk-0" }],
      unwrap: { kind: "owner", boxed: "boxed", nonce: "wrap-nonce", senderPublicKey: "SPK", keyId: 0 },
      urlTtlSeconds: 60,
    };
    const fetchImpl = fakeFetch({
      "http://relay.test/archives/s-1/contents": (init) => {
        request = {
          auth: (init?.headers as Record<string, string> | undefined)?.authorization,
          method: init?.method,
        };
        return { body: contents };
      },
    });

    await expect(getArchiveContents("http://relay.test", "tok-1", "s-1", fetchImpl)).resolves.toEqual(contents);
    expect(request).toEqual({ auth: "Bearer tok-1", method: undefined });
  });

  it("throws on non-2xx content responses", async () => {
    const fetchImpl = fakeFetch({
      "http://relay.test/archives/s-1/contents": () => ({ status: 403, body: { error: "forbidden" } }),
    });

    await expect(getArchiveContents("http://relay.test", "tok-1", "s-1", fetchImpl)).rejects.toThrow(/getting archive contents failed \(403\)/);
  });

  it("parses archive contents with the protocol schema", async () => {
    const fetchImpl = fakeFetch({
      "http://relay.test/archives/s-1/contents": () => ({
        body: {
          archive,
          chunks: [{ index: 0, keyId: 0, nonce: "chunk-nonce", size: 25, getUrl: "not a url" }],
          unwrap: null,
          urlTtlSeconds: 60,
        },
      }),
    });

    await expect(getArchiveContents("http://relay.test", "tok-1", "s-1", fetchImpl)).rejects.toThrow();
  });
});
