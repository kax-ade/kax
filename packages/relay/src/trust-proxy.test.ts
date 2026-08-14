import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { RelayAuth } from "./auth.js";
import { InMemoryPresenceTracker } from "./presence.js";
import { InMemoryRelayStore } from "./store.js";

/**
 * What `request.ip` resolves to, which is not a cosmetic question (issue #5).
 *
 * Two things read it. `@fastify/rate-limit`'s default key generator is `req.ip`, so it
 * decides whether the 100/minute limit is per client or one bucket shared by everyone;
 * and `logging.ts`'s `req` serializer emits it as `remoteAddress`, so it decides whether
 * the request log can distinguish two callers at all.
 *
 * Putting the relay behind the compose stack's TLS terminator (deploy/caddy/Caddyfile)
 * means the socket's peer address is always the proxy's. `trustProxy` is what makes the
 * relay read the client address out of `X-Forwarded-For` instead - and what must stay
 * *off* by default, because on a directly-reachable relay that header is written by
 * whoever is calling.
 */

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");

/** The `remoteAddress` the request logger recorded, i.e. what `request.ip` resolved to. */
async function loggedAddress(
  trustProxy: boolean | number | string[] | undefined,
  forwardedFor: string,
): Promise<string | undefined> {
  const stream = new PassThrough();
  let text = "";
  stream.on("data", (chunk: Buffer) => {
    text += chunk.toString("utf8");
  });

  const app = await buildApp({
    store: new InMemoryRelayStore(),
    auth: new RelayAuth(SECRET),
    online: new Set(),
    advertisements: new Map(),
    presence: new InMemoryPresenceTracker(),
    inviteTtlMs: 900_000,
    logStream: stream,
    logLevel: "info",
    trustProxy,
  });
  try {
    await app.inject({
      method: "GET",
      url: "/ice-servers",
      headers: { "x-forwarded-for": forwardedFor },
      // The proxy, as the socket sees it. `/health` would be quieter but it logs at
      // `warn`, so `info`-level request records never reach the stream.
      remoteAddress: "172.18.0.9",
    });
  } finally {
    await app.close();
  }

  await new Promise((resolve) => setImmediate(resolve));
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue;
    const record = JSON.parse(line) as { req?: { remoteAddress?: string } };
    if (record.req?.remoteAddress !== undefined) return record.req.remoteAddress;
  }
  return undefined;
}

describe("trustProxy", () => {
  /**
   * The default is the security-relevant case. If an unconfigured relay believed this
   * header, every caller could pick its own rate-limit key and write whatever address it
   * liked into the log - so a direct request has to be attributed to its socket.
   */
  it("ignores X-Forwarded-For by default", async () => {
    expect(await loggedAddress(undefined, "203.0.113.7")).toBe("172.18.0.9");
    expect(await loggedAddress(false, "203.0.113.7")).toBe("172.18.0.9");
  });

  /** The compose topology: nothing but the proxy can reach the relay, so trust it. */
  it("takes the client address from X-Forwarded-For when the proxy is trusted", async () => {
    expect(await loggedAddress(true, "203.0.113.7")).toBe("203.0.113.7");
  });

  /**
   * With one proxy in front, the last entry is the only one it wrote; everything to the
   * left was supplied by the caller. A hop count of 1 has to land on that entry rather
   * than on the leftmost, which is what a naive "first address in the header" read would
   * return - and would hand the caller its own key back.
   */
  it("counts hops from the socket inward, so a spoofed prefix is not believed", async () => {
    expect(await loggedAddress(1, "203.0.113.7, 198.51.100.4")).toBe("198.51.100.4");
  });

  /** A list names who may be believed; an address not on it is not a proxy. */
  it("believes only the addresses a list names", async () => {
    expect(await loggedAddress(["172.18.0.9"], "203.0.113.7")).toBe("203.0.113.7");
    expect(await loggedAddress(["10.1.2.3"], "203.0.113.7")).toBe("172.18.0.9");
  });
});
