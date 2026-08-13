import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import nacl from "tweetnacl";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { RelayAuth } from "./auth.js";
import { b64 } from "./crypto.js";
import {
  buildLoggerOptions,
  DEFAULT_LOG_LEVEL,
  generateRequestId,
  REDACTED,
  resolveLogLevel,
  sanitizeUrl,
} from "./logging.js";
import { InMemoryPresenceTracker } from "./presence.js";
import { InMemoryRelayStore } from "./store.js";

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");

/** Collects everything the app logs, so a test can assert over the raw bytes. */
class LogCapture {
  readonly stream = new PassThrough();
  private text = "";

  constructor() {
    this.stream.on("data", (chunk: Buffer) => {
      this.text += chunk.toString("utf8");
    });
  }

  /** Every record as one blob - what a `docker logs` reader or a log shipper would see. */
  async drain(): Promise<string> {
    await new Promise((resolve) => setImmediate(resolve));
    return this.text;
  }

  async records(): Promise<Record<string, unknown>[]> {
    return (await this.drain())
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }
}

describe("log level configuration", () => {
  it("defaults to info so a deployed relay is never silent", () => {
    expect(resolveLogLevel(undefined).level).toBe(DEFAULT_LOG_LEVEL);
    expect(resolveLogLevel("").level).toBe("info");
  });

  it("accepts the pino levels, case- and whitespace-insensitively", () => {
    expect(resolveLogLevel("debug").level).toBe("debug");
    expect(resolveLogLevel(" WARN ").level).toBe("warn");
    expect(resolveLogLevel("silent").level).toBe("silent");
  });

  it("reports an unrecognised level instead of obeying it", () => {
    expect(resolveLogLevel("verbose")).toEqual({ level: "info", rejected: "verbose" });
  });

  /**
   * buildApp has to read the env var itself. Resolving it in server.ts and passing the
   * result would strip `rejected`, leaving the complaint unreachable in the one process
   * that has an operator to complain to.
   */
  it("complains through the log when RELAY_LOG_LEVEL is not a level", async () => {
    const previous = process.env.RELAY_LOG_LEVEL;
    process.env.RELAY_LOG_LEVEL = "verbose";
    const capture = new LogCapture();
    try {
      const app = await buildApp({
        store: new InMemoryRelayStore(),
        auth: new RelayAuth(SECRET),
        online: new Set(),
        advertisements: new Map(),
        presence: new InMemoryPresenceTracker(),
        inviteTtlMs: 900_000,
        logStream: capture.stream,
      });
      const warning = (await capture.records()).find((r) => r.level === 40);
      expect(warning?.msg).toBe('RELAY_LOG_LEVEL="verbose" is not a pino level; using "info"');
      expect(app.log.level).toBe("info");
      await app.close();
    } finally {
      if (previous === undefined) delete process.env.RELAY_LOG_LEVEL;
      else process.env.RELAY_LOG_LEVEL = previous;
    }
  });

  it("takes the level from RELAY_LOG_LEVEL when the caller does not pass one", async () => {
    const previous = process.env.RELAY_LOG_LEVEL;
    process.env.RELAY_LOG_LEVEL = "debug";
    try {
      const app = await buildApp({
        store: new InMemoryRelayStore(),
        auth: new RelayAuth(SECRET),
        online: new Set(),
        advertisements: new Map(),
        presence: new InMemoryPresenceTracker(),
        inviteTtlMs: 900_000,
        logStream: new LogCapture().stream,
      });
      expect(app.log.level).toBe("debug");
      await app.close();
    } finally {
      if (previous === undefined) delete process.env.RELAY_LOG_LEVEL;
      else process.env.RELAY_LOG_LEVEL = previous;
    }
  });
});

describe("url sanitising", () => {
  it("redacts query values that are not explicitly allowlisted", () => {
    expect(sanitizeUrl("/auth/verify?token=s3cret")).toBe(`/auth/verify?token=${REDACTED}`);
    // Fails closed: a parameter nobody has thought about yet is still redacted.
    expect(sanitizeUrl("/whatever?apiKey=abc&next=xyz")).toBe(`/whatever?apiKey=${REDACTED}&next=${REDACTED}`);
  });

  it("keeps allowlisted, non-secret parameters readable", () => {
    expect(sanitizeUrl("/archives/s1/contents?grantMachineId=m1&grantSessionId=s1")).toBe(
      "/archives/s1/contents?grantMachineId=m1&grantSessionId=s1",
    );
  });

  it("redacts an allowlisted parameter whose value is not shaped like an id", () => {
    // The name is allowlisted, the value is not an id - so it is not logged. A caller
    // cannot smuggle a credential into the log by picking a blessed parameter name.
    expect(sanitizeUrl(`/archives/s1/contents?grantMachineId=${"x".repeat(65)}`)).toBe(
      `/archives/s1/contents?grantMachineId=${REDACTED}`,
    );
    expect(sanitizeUrl("/archives/s1/contents?grantSessionId=eyJhbGciOiJIUzI1NiJ9.payload here")).toBe(
      `/archives/s1/contents?grantSessionId=${REDACTED}`,
    );
  });

  it("leaves plain paths alone", () => {
    expect(sanitizeUrl("/machines")).toBe("/machines");
    expect(sanitizeUrl("/machines?")).toBe("/machines");
  });
});

describe("request ids", () => {
  it("generates one when the caller supplies nothing", () => {
    const first = generateRequestId({ headers: {} });
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(generateRequestId({ headers: {} })).not.toBe(first);
  });

  it("adopts a well-formed inbound id so desktop -> relay can be correlated", () => {
    expect(generateRequestId({ headers: { "x-request-id": "desktop-01HXYZ-42" } })).toBe("desktop-01HXYZ-42");
  });

  it("replaces an id that could poison a log line or a response header", () => {
    for (const hostile of ["a", "x".repeat(65), "bad id", "bad\nid", "bad\r\nSet-Cookie: x=y"]) {
      expect(generateRequestId({ headers: { "x-request-id": hostile } })).toMatch(/^[0-9a-f-]{36}$/);
    }
  });
});

describe("relay request logging", () => {
  let app: FastifyInstance;
  let capture: LogCapture;
  const adminKp = nacl.sign.keyPair();

  beforeEach(async () => {
    capture = new LogCapture();
    app = await buildApp({
      store: new InMemoryRelayStore(),
      auth: new RelayAuth(SECRET),
      online: new Set(),
      advertisements: new Map(),
      presence: new InMemoryPresenceTracker(),
      bootstrapAdminPublicKey: b64(adminKp.publicKey),
      inviteTtlMs: 900_000,
      logLevel: "info",
      logStream: capture.stream,
    });
  });

  afterEach(async () => {
    await app.close();
  });

  it("logs a request and its completion", async () => {
    const response = await app.inject({ method: "GET", url: "/machines" });
    expect(response.statusCode).toBe(401);

    const records = await capture.records();
    const incoming = records.find((r) => r.msg === "incoming request");
    const completed = records.find((r) => r.msg === "request completed");
    expect(incoming).toBeDefined();
    expect(completed).toBeDefined();
    expect((incoming?.req as { method: string; url: string }).method).toBe("GET");
    expect((incoming?.req as { method: string; url: string }).url).toBe("/machines");
    expect((completed?.res as { statusCode: number }).statusCode).toBe(401);
  });

  it("echoes the request id in the response and stamps it on the log records", async () => {
    const response = await app.inject({ method: "GET", url: "/machines" });
    const requestId = response.headers["x-request-id"];
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);

    const records = await capture.records();
    expect(records.filter((r) => r.reqId === requestId).length).toBeGreaterThan(0);
  });

  it("echoes the request id on routes that do not exist, so a 404 is still quotable", async () => {
    const response = await app.inject({ method: "GET", url: "/definitely-not-a-route" });
    expect(response.statusCode).toBe(404);
    expect(response.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("echoes the request id on a rate-limited reply, which is when users ask about it", async () => {
    let rateLimited: Awaited<ReturnType<typeof app.inject>> | undefined;
    for (let i = 0; i < 120 && rateLimited === undefined; i += 1) {
      const response = await app.inject({ method: "GET", url: "/machines" });
      if (response.statusCode === 429) rateLimited = response;
    }
    expect(rateLimited?.statusCode).toBe(429);
    expect(rateLimited?.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("does not echo an unvalidated inbound id back to the caller", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/machines",
      headers: { "x-request-id": "spoof\r\nX-Injected: yes" },
    });
    expect(response.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(response.headers["x-injected"]).toBeUndefined();
  });

  /**
   * The deliverable of issue #15. Every credential the relay handles goes through a real
   * request, then the whole captured log is searched for the literal secret. If any of
   * these strings ever reaches a log record - via a new serializer, a `request.log.info({
   * body })`, or a query parameter someone adds to a URL - this test goes red.
   */
  it("never writes a password, token, auth key or ciphertext to the log", async () => {
    const password = "correct-horse-battery-staple-9271";
    const verifyToken = "email-verify-token-a1b2c3d4e5f6a7b8";
    const boxedKey = "BOXED-CIPHERTEXT-9f8e7d6c5b4a3210";
    const sealedShare = "SEALED-SHARE-CIPHERTEXT-0f1e2d3c4b5a";

    const register = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: { email: "leak@example.com", password, displayName: "Leak Test" },
    });
    expect(register.statusCode).toBe(200);

    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: "leak@example.com", password },
    });
    expect(login.statusCode).toBe(200);
    const token = login.json().token as string;
    const refreshToken = login.json().refreshToken as string;

    const workspace = await app.inject({
      method: "POST",
      url: "/workspaces",
      headers: { authorization: `Bearer ${token}` },
      payload: { name: "Leak" },
    });
    expect(workspace.statusCode).toBe(200);
    const workspaceId = workspace.json().workspaceId as string;

    const key = await app.inject({
      method: "POST",
      url: `/workspaces/${workspaceId}/auth-keys`,
      headers: { authorization: `Bearer ${token}` },
      payload: { name: "leak-machine", role: "member", maxUses: 1 },
    });
    expect(key.statusCode).toBe(200);
    const authKey = key.json().authKey as string;

    const machineKp = nacl.sign.keyPair();
    const enroll = await app.inject({
      method: "POST",
      url: "/enroll/machine",
      payload: { authKey, publicKey: b64(machineKp.publicKey), name: "leaky" },
    });
    expect(enroll.statusCode).toBe(200);
    const machineId = enroll.json().machineId as string;

    // E2E ciphertext: a key grant's boxed session key.
    const grant = await app.inject({
      method: "POST",
      url: `/machines/${machineId}/key-grants`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        scope: "machine",
        machineId,
        granteeUserId: login.json().userId ?? register.json().userId,
        boxedKey,
        nonce: "nonce-0001",
        senderPublicKey: b64(machineKp.publicKey),
      },
    });
    expect(grant.statusCode).toBe(200);

    // A sealed recovery share, likewise ciphertext the relay only stores - and nested
    // one array deep, which is the shape fast-redact's wildcards get wrong by default.
    const shares = await app.inject({
      method: "POST",
      url: "/auth/recovery/shares",
      headers: { authorization: `Bearer ${token}` },
      payload: {
        userId: register.json().userId,
        threshold: 2,
        totalShares: 2,
        shares: [
          { guardianDeviceId: "d1", sealedShare, nonce: "n1", senderPublicKey: "pk1" },
          { guardianDeviceId: "d2", sealedShare: `${sealedShare}-2`, nonce: "n2", senderPublicKey: "pk2" },
        ],
      },
    });
    expect(shares.statusCode).toBe(200);

    // A secret in the URL itself: the relay mails this link to users.
    await app.inject({ method: "GET", url: `/auth/verify?token=${verifyToken}` });

    // A refresh, so the refresh token travels in a body too.
    await app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken } });

    const log = await capture.drain();

    // Guard against a vacuous pass: the assertions below are worthless if nothing was logged.
    expect(log).toContain("incoming request");
    expect(log).toContain("/enroll/machine");
    expect(log.split("\n").filter((line) => line.trim().length > 0).length).toBeGreaterThan(10);

    for (const [label, secret] of Object.entries({
      password,
      "access token": token,
      "refresh token": refreshToken,
      "auth key": authKey,
      "email verification token": verifyToken,
      "key-grant ciphertext": boxedKey,
      "recovery share ciphertext": sealedShare,
    })) {
      expect(log, `${label} leaked into the relay log`).not.toContain(secret);
    }

    // The secret-bearing URL is still logged, minus the secret, so it stays diagnosable.
    expect(log).toContain(`/auth/verify?token=${REDACTED}`);
  });

  /**
   * fast-redact wildcards consume exactly one level each and an array index counts as a
   * level, so the depth ladder in REDACT_PATHS has to be checked at every shape the relay
   * actually produces - `body.shares[0].sealedShare` is a real request body.
   */
  it("redacts secret-named fields at every nesting depth a relay record reaches", async () => {
    app.log.info(
      {
        headers: { authorization: "Bearer depth1-jwt" },
        body: { password: "depth2-password", shares: [{ sealedShare: "depth4-ciphertext" }] },
        outer: { body: { boxedKey: "depth3-ciphertext" } },
        shares: [{ sealedShare: "array-ciphertext" }],
      },
      "hand-rolled record",
    );
    const log = await capture.drain();
    expect(log).toContain("hand-rolled record");
    for (const secret of ["depth1-jwt", "depth2-password", "depth3-ciphertext", "depth4-ciphertext", "array-ciphertext"]) {
      expect(log, `${secret} survived redaction`).not.toContain(secret);
    }
  });

  it("redacts secrets attached to a logged error object", async () => {
    const err = Object.assign(new Error("store write failed"), {
      boxedKey: "err-prop-ciphertext",
      meta: { password: "err-nested-password" },
    });
    app.log.error({ err }, "failed");
    const log = await capture.drain();
    expect(log).toContain("store write failed"); // still diagnosable
    expect(log).not.toContain("err-prop-ciphertext");
    expect(log).not.toContain("err-nested-password");
  });

  it("keeps no headers under req, whatever a caller attaches there", async () => {
    app.log.info({ req: { url: "/x", headers: { authorization: "Bearer serializer-dropped-jwt" } } }, "req record");
    const [record] = (await capture.records()).filter((r) => r.msg === "req record");
    // Proves the serializer ran, rather than redaction happening to cover for its absence.
    expect(record?.req).toEqual({ method: undefined, url: "/x", host: undefined, remoteAddress: undefined });
    expect(await capture.drain()).not.toContain("serializer-dropped-jwt");
  });

  it("does not let a malformed req value take down the log call", async () => {
    expect(() => app.log.info({ req: "not-a-request" }, "odd record")).not.toThrow();
    expect(() => app.log.info({ req: null }, "null record")).not.toThrow();
    const hostile = {
      get url(): string {
        throw new Error("nope");
      },
    };
    expect(() => app.log.info({ req: hostile }, "hostile record")).not.toThrow();

    const records = await capture.records();
    expect(records.find((r) => r.msg === "odd record")?.req).toEqual({});
    expect(records.find((r) => r.msg === "hostile record")?.req).toEqual({ url: REDACTED });
  });
});

describe("plugin warnings", () => {
  /**
   * The concrete regression #15 closes. `@fastify/static` only *warns* when its root is
   * missing, and the relay ran with `logger: false`, so `/`, `/login` and `/device`
   * 404'd with the explanation thrown away (#1, PR #23). With the logger on, the warning
   * reaches the operator.
   */
  it("surfaces the @fastify/static missing-root warning that logger:false swallowed", async () => {
    const capture = new LogCapture();
    const app = Fastify({ logger: buildLoggerOptions({ level: "info", stream: capture.stream }) });
    await app.register(fastifyStatic, {
      root: join(tmpdir(), "cadre-no-such-web-root-3f9a1c"),
      prefix: "/",
    });
    await app.ready();

    const log = await capture.drain();
    expect(log).toContain("must exist");
    await app.close();
  });

  it("says so through the logger when the relay boots without its web bundle", async () => {
    const capture = new LogCapture();
    const app = await buildApp({
      store: new InMemoryRelayStore(),
      auth: new RelayAuth(SECRET),
      online: new Set(),
      advertisements: new Map(),
      presence: new InMemoryPresenceTracker(),
      inviteTtlMs: 900_000,
      webRoot: join(tmpdir(), "cadre-no-such-web-root-3f9a1c"),
      logLevel: "info",
      logStream: capture.stream,
    });

    const log = await capture.drain();
    expect(log).toContain("no web bundle at");
    expect(log).toContain("serving API only");
    await app.close();
  });
});
