import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchEmailVerification } from "./auth-config.js";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchEmailVerification", () => {
  it.each([true, false])("reads emailVerificationRequired=%s from GET /auth/config", async (value) => {
    const fetch = vi.fn(async () => json({ emailVerificationRequired: value }));
    vi.stubGlobal("fetch", fetch);
    await expect(fetchEmailVerification()).resolves.toBe(value);
    expect(fetch).toHaveBeenCalledWith("/auth/config", expect.anything());
  });

  // A relay from before the route, a proxy error page, or no network: what the pages assumed
  // before the route existed, so a verifying relay never loses its reclaim link to a hiccup.
  it.each([
    ["a 404", () => json({ error: "not found" }, 404)],
    ["a body without the field", () => json({ ok: true })],
    ["a body that is not JSON", () => new Response("<html>", { status: 200 })],
    ["a network failure", () => Promise.reject(new TypeError("failed to fetch"))],
  ])("reads %s as verification on", async (_name, answer) => {
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    await expect(fetchEmailVerification()).resolves.toBe(true);
  });
});
