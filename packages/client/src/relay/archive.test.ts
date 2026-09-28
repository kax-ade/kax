import { describe, expect, it, vi } from "vitest";
import { forkArchive, getArchive, getArchiveContents, postKeyGrant } from "./archive.js";

const archive = {
  id: "a-1",
  sessionId: "s-1",
  workspaceId: "w-1",
  ownerUserId: "u-1",
  vendor: "claude",
  status: "complete",
  currentKeyId: 0,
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
      chunks: [{ index: 0, keyId: 0, nonce: "chunk-nonce", size: 25, getUrl: "https://objects.test/chunk-0" }],
      unwraps: [{ kind: "owner", boxed: "boxed", nonce: "wrap-nonce", senderPublicKey: "SPK", keyId: 0 }],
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

    await expect(getArchiveContents("http://relay.test", "tok-1", "s-1", fetchImpl)).rejects.toThrowError(
      new Error("getting archive contents failed (403): forbidden. Your account does not have permission for this"),
    );
  });

  it("throws on non-404 archive metadata failures rather than reporting no archive", async () => {
    const fetchImpl = fakeFetch({
      "http://relay.test/archives/s-1": () => ({ status: 403, body: { error: "forbidden" } }),
    });

    await expect(getArchive("http://relay.test", "tok-1", "s-1", fetchImpl)).rejects.toThrowError(
      new Error("getting archive failed (403): forbidden. Your account does not have permission for this"),
    );
  });

  // ForkSessionDialog renders err.message; a fork collides (409) or the grant is
  // refused (403) often enough that the person needs to be told which one failed.
  it("reports a refused key grant with the relay's reason", async () => {
    const fetchImpl = fakeFetch({
      "http://relay.test/machines/m-2/key-grants": () => ({ status: 403, body: { error: "not a grantee" } }),
    });

    await expect(
      postKeyGrant(
        "http://relay.test",
        "tok-1",
        {
          scope: "session" as const,
          machineId: "m-2",
          sessionId: "s-new",
          granteeUserId: "u-1",
          boxedKey: "boxed",
          nonce: "nonce",
          senderPublicKey: "SPK",
        },
        fetchImpl,
      ),
    ).rejects.toThrowError(
      new Error("posting key grant failed (403): not a grantee. Your account does not have permission for this"),
    );
  });

  it("reports a rejected fork with the relay's reason", async () => {
    const fetchImpl = fakeFetch({
      "http://relay.test/archives/s-1/fork": () => ({ status: 409, body: { error: "session id taken" } }),
    });

    await expect(
      forkArchive("http://relay.test", "tok-1", "s-1", { targetMachineId: "m-2", newSessionId: "s-new" }, fetchImpl),
    ).rejects.toThrowError(
      new Error("fork failed (409): session id taken. It conflicts with something already on the relay; reload and try again"),
    );
  });

  it("reads a plain-text failure body from a real Response", async () => {
    const fetchImpl = vi.fn(async () => new Response("collision", { status: 409 })) as unknown as typeof fetch;

    await expect(
      forkArchive("http://relay.test", "tok-1", "s-1", { targetMachineId: "m-2", newSessionId: "s-new" }, fetchImpl),
    ).rejects.toThrowError(
      new Error("fork failed (409): collision. It conflicts with something already on the relay; reload and try again"),
    );
  });

  it("parses archive contents with the protocol schema", async () => {
    const fetchImpl = fakeFetch({
      "http://relay.test/archives/s-1/contents": () => ({
        body: {
          archive,
          chunks: [{ index: 0, keyId: 0, nonce: "chunk-nonce", size: 25, getUrl: "not a url" }],
          unwraps: [],
          urlTtlSeconds: 60,
        },
      }),
    });

    await expect(getArchiveContents("http://relay.test", "tok-1", "s-1", fetchImpl)).rejects.toThrow();
  });

  it("posts an archive fork request with bearer auth", async () => {
    let request: { auth?: string; method?: string; body?: unknown } = {};
    const fetchImpl = fakeFetch({
      "http://relay.test/archives/s-1/fork": (init) => {
        request = {
          auth: (init?.headers as Record<string, string> | undefined)?.authorization,
          method: init?.method,
          body: JSON.parse(String(init?.body)),
        };
        return { body: { newSessionId: "s-new", archiveId: "a-1" } };
      },
    });

    await expect(
      forkArchive(
        "http://relay.test",
        "tok-1",
        "s-1",
        { targetMachineId: "m-2", newSessionId: "s-new", cwd: "C:/work/cadre" },
        fetchImpl,
      ),
    ).resolves.toEqual({ newSessionId: "s-new", archiveId: "a-1" });
    expect(request).toEqual({
      auth: "Bearer tok-1",
      method: "POST",
      body: { targetMachineId: "m-2", newSessionId: "s-new", cwd: "C:/work/cadre" },
    });
  });

  it("posts a session key grant to the target machine", async () => {
    let request: { auth?: string; method?: string; body?: unknown } = {};
    const grant = {
      scope: "session" as const,
      machineId: "m-2",
      sessionId: "s-new",
      granteeUserId: "u-1",
      boxedKey: "boxed",
      nonce: "nonce",
      senderPublicKey: "SPK",
    };
    const fetchImpl = fakeFetch({
      "http://relay.test/machines/m-2/key-grants": (init) => {
        request = {
          auth: (init?.headers as Record<string, string> | undefined)?.authorization,
          method: init?.method,
          body: JSON.parse(String(init?.body)),
        };
        return { body: { ok: true } };
      },
    });

    await expect(postKeyGrant("http://relay.test/", "tok-1", grant, fetchImpl)).resolves.toBeUndefined();
    expect(request).toEqual({
      auth: "Bearer tok-1",
      method: "POST",
      body: grant,
    });
  });
});
