import { describe, expect, it, vi } from "vitest";
import { rotateArchiveKey } from "./archive-rotate.js";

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

describe("rotateArchiveKey", () => {
  it("posts a rotate-key request with bearer auth", async () => {
    let request: { auth?: string; method?: string; body?: unknown } = {};
    const fetchImpl = fakeFetch({
      "http://relay.test/archives/s-1/rotate-key": (init) => {
        request = {
          auth: (init?.headers as Record<string, string> | undefined)?.authorization,
          method: init?.method,
          body: JSON.parse(String(init?.body)),
        };
        return { body: { newKeyId: 1 } };
      },
    });

    await expect(rotateArchiveKey("http://relay.test/", "tok-1", "s-1", { reason: "revoke u-2" }, fetchImpl))
      .resolves.toEqual({ newKeyId: 1 });
    expect(request).toEqual({
      auth: "Bearer tok-1",
      method: "POST",
      body: { reason: "revoke u-2" },
    });
  });

  it("throws on non-2xx responses", async () => {
    const fetchImpl = fakeFetch({
      "http://relay.test/archives/s-1/rotate-key": () => ({ status: 403, body: { error: "forbidden" } }),
    });

    await expect(rotateArchiveKey("http://relay.test", "tok-1", "s-1", {}, fetchImpl))
      .rejects.toThrow(/archive key rotation failed \(403\)/);
  });
});
