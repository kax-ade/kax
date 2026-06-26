import { describe, expect, it, vi } from "vitest";
import { ArchiveClient, ArchiveHttpError } from "./client.js";

function mockFetchFor(map: Record<string, { status: number; body: unknown }>) {
  return vi.fn(async (url: string, init?: { method?: string }) => {
    const key = `${init?.method ?? "GET"} ${url}`;
    const entry = map[key];
    if (!entry) throw new Error(`no mock for ${key}`);
    return {
      ok: entry.status >= 200 && entry.status < 300,
      status: entry.status,
      async text() {
        return typeof entry.body === "string" ? entry.body : JSON.stringify(entry.body);
      },
      async json() {
        return entry.body;
      },
    } as unknown as Response;
  });
}

function authHeader(init: RequestInit | undefined): string | undefined {
  return (init?.headers as Record<string, string> | undefined)?.authorization;
}

const getToken = async () => "T";

describe("ArchiveClient", () => {
  it("creates an archive", async () => {
    const f = mockFetchFor({
      "POST http://relay/archives": {
        status: 200,
        body: {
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
          ownerRecoveryPublicKey: "UPK",
          orgRecoveryPublicKey: null,
        },
      },
    });
    const c = new ArchiveClient({ baseUrl: "http://relay", token: "T", getToken, fetchImpl: f as unknown as typeof fetch });
    const info = await c.createArchive({ sessionId: "S", workspaceId: "W", ownerUserId: "U", vendor: "claude" });
    expect(info.id).toBe("A1");
  });

  it("returns null for findArchive 404", async () => {
    const f = mockFetchFor({ "GET http://relay/archives/S": { status: 404, body: { error: "not found" } } });
    const c = new ArchiveClient({ baseUrl: "http://relay", token: "T", getToken, fetchImpl: f as unknown as typeof fetch });
    expect(await c.findArchive("S")).toBeNull();
  });

  it("gets archive contents", async () => {
    const contents = {
      archive: {
        id: "A1",
        sessionId: "S",
        workspaceId: "W",
        ownerUserId: "U",
          vendor: "claude",
          status: "complete",
          currentKeyId: 0,
          chunkCount: 1,
        totalBytes: 10,
        createdAt: 0,
        updatedAt: 0,
        ownerRecoveryPublicKey: null,
        orgRecoveryPublicKey: null,
      },
      chunks: [{ index: 0, keyId: 0, nonce: "n", size: 10, getUrl: "https://archive.test/chunk" }],
      unwraps: [{ kind: "grant", boxed: "bk", nonce: "wn", senderPublicKey: "spk", keyId: 0 }],
      urlTtlSeconds: 60,
    };
    const f = mockFetchFor({ "GET http://relay/archives/S/contents": { status: 200, body: contents } });
    const c = new ArchiveClient({ baseUrl: "http://relay", token: "T", getToken, fetchImpl: f as unknown as typeof fetch });

    expect(await c.getArchiveContents("S")).toEqual(contents);
  });

  it("gets archive contents with fork grant selectors", async () => {
    const contents = {
      archive: {
        id: "A1",
        sessionId: "S",
        workspaceId: "W",
        ownerUserId: "U",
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
    };
    const f = mockFetchFor({
      "GET http://relay/archives/S/contents?grantMachineId=m-1&grantSessionId=s-new": { status: 200, body: contents },
    });
    const c = new ArchiveClient({ baseUrl: "http://relay", token: "T", getToken, fetchImpl: f as unknown as typeof fetch });

    expect(await c.getArchiveContents("S", { grantMachineId: "m-1", grantSessionId: "s-new" })).toEqual(contents);
  });

  it("throws ArchiveHttpError on 403/412/409", async () => {
    const f = mockFetchFor({
      "POST http://relay/archives": { status: 412, body: { error: "session owner has no recovery key" } },
    });
    const c = new ArchiveClient({ baseUrl: "http://relay", token: "T", getToken, fetchImpl: f as unknown as typeof fetch });
    await expect(c.createArchive({ sessionId: "S", workspaceId: "W", ownerUserId: "U", vendor: "claude" }))
      .rejects.toBeInstanceOf(ArchiveHttpError);
  });

  it("refreshes the token once on a relay 401 and retries", async () => {
    const refreshedToken = vi.fn(async () => "NEW");
    const f = vi.fn(async (_url: string, init?: RequestInit) => {
      if (f.mock.calls.length === 1) {
        expect(authHeader(init)).toBe("Bearer OLD");
        return {
          ok: false,
          status: 401,
          async text() { return "expired"; },
          async json() { return {}; },
        } as Response;
      }
      expect(authHeader(init)).toBe("Bearer NEW");
      return {
        ok: true,
        status: 200,
        async text() { return ""; },
        async json() {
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
            ownerRecoveryPublicKey: "UPK",
            orgRecoveryPublicKey: null,
          };
        },
      } as Response;
    });
    const c = new ArchiveClient({ baseUrl: "http://relay", token: "OLD", getToken: refreshedToken, fetchImpl: f as unknown as typeof fetch });

    await expect(c.findArchive("S")).resolves.toMatchObject({ id: "A1" });
    expect(refreshedToken).toHaveBeenCalledTimes(1);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("PUT-uploads object bytes verbatim", async () => {
    const f = vi.fn(async (_u: string, init?: { method?: string; body?: Uint8Array }) => {
      expect(init?.method).toBe("PUT");
      expect(init?.body).toBeInstanceOf(Uint8Array);
      return {
        ok: true,
        status: 200,
        async text() { return ""; },
        async json() { return {}; },
      } as Response;
    });
    const c = new ArchiveClient({ baseUrl: "http://relay", token: "T", getToken, fetchImpl: f as unknown as typeof fetch });
    await c.putObject("http://minio/presigned", new Uint8Array([1, 2, 3]));
    expect(f).toHaveBeenCalled();
  });
});
