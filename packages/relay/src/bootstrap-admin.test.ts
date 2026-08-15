import nacl from "tweetnacl";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { RelayAuth } from "./auth.js";
import { b64, b64decode } from "./crypto.js";
import { InMemoryPresenceTracker } from "./presence.js";
import { InMemoryRelayStore } from "./store.js";
import { WriterGenerationRefused, WriterGenerationUnreadable } from "./writer-generation.js";

/**
 * `CADRE_BOOTSTRAP_ADMIN_PUBKEY` on the boot path, after §10.1 made identity writes fenceable.
 *
 * The defect these cover: `bootstrapAdmin` is an identity write, it runs inside `buildApp`
 * *before this relay serves anything*, and a write refused by the generation row throws. So a
 * deployment that performed the cutover and left the variable set — which every deployment
 * does, because nobody edits an env file to perform a bump — had a relay that **would not
 * start**. Not a failing route: a failing process, taking the whole connection plane down over
 * a table it had just been told it no longer owns.
 *
 * Three cases, and the middle one is the fix:
 *
 *   1. holds the generation  -> seeds, exactly as before.
 *   2. does not hold it      -> logs and serves. The admin either already exists (this is not a
 *                              fresh database, or `cadre-api` seeded it) or it does not and
 *                              `cadre-api` is the service that may create it. Neither is a
 *                              reason to refuse to accept a websocket.
 *   3. no mechanism at all   -> seeds, exactly as before. The store's absent branch, covered
 *                              against a real database in store.test.ts; here it is the
 *                              InMemoryRelayStore, which asserts nothing.
 */

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");

/** Collects everything the app logs. Same shape as logging.test.ts's, kept local for the same reason. */
class LogCapture {
  readonly stream = new PassThrough();
  private text = "";

  constructor() {
    this.stream.on("data", (chunk: Buffer) => {
      this.text += chunk.toString("utf8");
    });
  }

  async records(): Promise<Record<string, unknown>[]> {
    await new Promise((resolve) => setImmediate(resolve));
    return this.text
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }
}

const adminKp = nacl.sign.keyPair();

async function bootWith(
  store: InMemoryRelayStore,
  capture: LogCapture,
): Promise<FastifyInstance> {
  return await buildApp({
    store,
    auth: new RelayAuth(SECRET),
    online: new Set(),
    advertisements: new Map(),
    presence: new InMemoryPresenceTracker(),
    bootstrapAdminPublicKey: b64(adminKp.publicKey),
    inviteTtlMs: 900_000,
    logLevel: "info",
    logStream: capture.stream,
  });
}

/** The relay's own challenge/verify flow, which is the only way to prove the admin row is real. */
async function authenticates(app: FastifyInstance): Promise<boolean> {
  const challenge = await app.inject({
    method: "POST",
    url: "/auth/challenge",
    payload: { publicKey: b64(adminKp.publicKey) },
  });
  const { challengeId, nonce } = challenge.json();
  const signature = b64(nacl.sign.detached(b64decode(nonce), adminKp.secretKey));
  const verified = await app.inject({
    method: "POST",
    url: "/auth/verify",
    payload: { challengeId, signature },
  });
  return verified.statusCode === 200;
}

describe("bootstrapping the first admin", () => {
  it("seeds the admin when this relay may write the identity tables", async () => {
    const app = await bootWith(new InMemoryRelayStore(), new LogCapture());
    try {
      expect(await authenticates(app)).toBe(true);
    } finally {
      await app.close();
    }
  });

  /**
   * The fix. A refused bootstrap is the *designed* state on the far side of a cutover, so it
   * must not be able to stop the process — and it must not be silent either, because "why is
   * there no admin" is otherwise unanswerable from the logs.
   */
  it("starts and serves when this relay no longer holds the identity generation", async () => {
    const store = new InMemoryRelayStore();
    store.bootstrapAdmin = async () => {
      throw new WriterGenerationRefused(
        "claimed generation 1 as 'cadre-relay', database holds generation 2 held by 'cadre-api'",
      );
    };
    const capture = new LogCapture();

    const app = await bootWith(store, capture);
    try {
      // The property that matters: this process is serving. `buildApp` resolved at all, and the
      // route plane answers.
      const health = await app.inject({ method: "GET", url: "/health" });
      expect(health.statusCode).toBe(200);
      // And the seed did not happen — the refusal was tolerated, not worked around.
      expect(await authenticates(app)).toBe(false);

      const warning = (await capture.records()).find(
        (record) => record.level === 40 && String(record.msg).includes("bootstrap admin"),
      );
      expect(warning, "a tolerated refusal must still be visible in the log").toBeDefined();
      // The verdict reaches the operator: this is the line that answers "which of the two
      // services is supposed to have created the admin".
      expect(String(warning?.msg)).toContain("cadre-api");
    } finally {
      await app.close();
    }
  });

  /**
   * The other direction, and the reason the catch is a filter rather than a swallow: a boot-time
   * failure that is *not* a refusal is still a reason not to start. A database that cannot be
   * reached, a constraint violation, a bug — none of them mean "another service owns this table".
   */
  it("still refuses to start when the bootstrap fails for any other reason", async () => {
    const store = new InMemoryRelayStore();
    store.bootstrapAdmin = async () => {
      throw new Error("boom");
    };
    await expect(bootWith(store, new LogCapture())).rejects.toThrow("boom");
  });

  /**
   * Deliberately fatal, and the argument is in app.ts: a role that cannot *read* the generation
   * row does not know who owns the tables. That is a missing grant — a misconfiguration, in the
   * same family as `misconfiguredSchemaProblem`, which already exits the process at boot — and
   * not the designed post-bump state. Failing here is loud and fixable; continuing would make
   * "the fence is switched off" and "the fence says somebody else owns this" the same log line.
   */
  it("still refuses to start when it cannot read the generation row at all", async () => {
    const store = new InMemoryRelayStore();
    store.bootstrapAdmin = async () => {
      throw new WriterGenerationUnreadable("api", "42501", "permission denied for schema api");
    };
    await expect(bootWith(store, new LogCapture())).rejects.toThrow(/cannot read the writer generation/);
  });

  /** No key configured is not a bootstrap at all: nothing is called and nothing is logged. */
  it("does not touch the store when no bootstrap key is configured", async () => {
    const store = new InMemoryRelayStore();
    let called = false;
    store.bootstrapAdmin = async () => {
      called = true;
      return null;
    };
    const app = await buildApp({
      store,
      auth: new RelayAuth(SECRET),
      online: new Set(),
      advertisements: new Map(),
      presence: new InMemoryPresenceTracker(),
      inviteTtlMs: 900_000,
    });
    try {
      expect(called).toBe(false);
    } finally {
      await app.close();
    }
  });
});
