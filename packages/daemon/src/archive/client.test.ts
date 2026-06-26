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
          chunkCount: 0,
          totalBytes: 0,
          createdAt: 0,
          updatedAt: 0,
          ownerRecoveryPublicKey: "UPK",
          orgRecoveryPublicKey: null,
        },
      },
    });
    const c = new ArchiveClient({ baseUrl: "http://relay", token: "T", fetchImpl: f as unknown as typeof fetch });
    const info = await c.createArchive({ sessionId: "S", workspaceId: "W", ownerUserId: "U", vendor: "claude" });
    expect(info.id).toBe("A1");
  });

  it("returns null for findArchive 404", async () => {
    const f = mockFetchFor({ "GET http://relay/archives/S": { status: 404, body: { error: "not found" } } });
    const c = new ArchiveClient({ baseUrl: "http://relay", token: "T", fetchImpl: f as unknown as typeof fetch });
    expect(await c.findArchive("S")).toBeNull();
  });

  it("throws ArchiveHttpError on 403/412/409", async () => {
    const f = mockFetchFor({
      "POST http://relay/archives": { status: 412, body: { error: "session owner has no recovery key" } },
    });
    const c = new ArchiveClient({ baseUrl: "http://relay", token: "T", fetchImpl: f as unknown as typeof fetch });
    await expect(c.createArchive({ sessionId: "S", workspaceId: "W", ownerUserId: "U", vendor: "claude" }))
      .rejects.toBeInstanceOf(ArchiveHttpError);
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
    const c = new ArchiveClient({ baseUrl: "http://relay", token: "T", fetchImpl: f as unknown as typeof fetch });
    await c.putObject("http://minio/presigned", new Uint8Array([1, 2, 3]));
    expect(f).toHaveBeenCalled();
  });
});
