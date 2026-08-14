import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp, type AppDeps } from "./app.js";
import { RelayAuth } from "./auth.js";
import { DEFAULT_PROBE_TIMEOUT_MS } from "./health.js";
import { InMemoryPresenceTracker } from "./presence.js";
import { InMemoryRelayStore } from "./store.js";

const SECRET = new TextEncoder().encode("test-secret-at-least-32-bytes-long!!");

let app: FastifyInstance | undefined;

async function build(health?: AppDeps["health"]): Promise<FastifyInstance> {
  app = await buildApp({
    store: new InMemoryRelayStore(),
    auth: new RelayAuth(SECRET),
    online: new Set(),
    advertisements: new Map(),
    presence: new InMemoryPresenceTracker(),
    inviteTtlMs: 900_000,
    ...(health ? { health } : {}),
  });
  return app;
}

const up = async (): Promise<void> => undefined;
const down = (message: string) => async (): Promise<void> => {
  throw new Error(message);
};

/**
 * A probe that never answers, plus a promise that settles the moment it is *called*.
 *
 * The handshake is what makes driving the clock sound. `health.ts` builds the timeout inside the
 * same `Promise.race([check(), ...])` expression, so the timer is installed synchronously right
 * after this function returns - but `inject` dispatches the request asynchronously, and advancing
 * virtual time before that dispatch would anchor the budget at the wrong instant and leave the
 * reply waiting past the point the test claims it lands. Awaiting `entered` removes the guess.
 */
function hangingProbe(): { probe: () => Promise<void>; entered: Promise<void> } {
  let called: () => void;
  const entered = new Promise<void>((resolve) => {
    called = resolve;
  });
  return {
    probe: () => {
      called();
      return new Promise<void>(() => {});
    },
    entered,
  };
}

afterEach(async () => {
  // First, and here rather than in a `finally` inside the two budget tests: if one of those ever
  // fails by hanging, its `finally` runs whenever the aborted test resumes - which is during the
  // *next* test, tearing that one's fake timers out from under it and burying the real failure
  // under "Timers are not mocked". A hook cannot land in the middle of another test.
  vi.useRealTimers();
  await app?.close();
  app = undefined;
});

describe("GET /health", () => {
  it("answers 200 without a token when every dependency is reachable", async () => {
    const server = await build({ postgres: up, redis: up });

    const res = await server.inject({ method: "GET", url: "/health" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok", checks: { postgres: "up", redis: "up" } });
  });

  /**
   * The load-bearing assertion of the whole route: liveness, not readiness. Postgres
   * blipping does not mean this process needs killing - Prisma reconnects, and a restart
   * drops every live uplink and viewer for a fault it cannot fix. So the code stays 200
   * and the body carries the bad news.
   */
  it("stays 200 but reports degraded when postgres is unreachable", async () => {
    const server = await build({ postgres: down("connect ECONNREFUSED"), redis: up });

    const res = await server.inject({ method: "GET", url: "/health" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "degraded", checks: { postgres: "down", redis: "up" } });
  });

  it("stays 200 but reports degraded when redis is unreachable", async () => {
    const server = await build({ postgres: up, redis: down("connect ECONNREFUSED") });

    const res = await server.inject({ method: "GET", url: "/health" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "degraded", checks: { postgres: "up", redis: "down" } });
  });

  /**
   * ioredis queues commands while it is offline and Prisma's connect has a timeout of
   * its own, so an unbounded probe would hang the reply - and a healthcheck that times
   * out reads as "this process is dead", which is exactly the wrong answer.
   *
   * ## Virtual time, not measured time
   *
   * This used to read the wall clock and assert `elapsed < DEFAULT_PROBE_TIMEOUT_MS / 2`,
   * which is 500 ms of headroom on hardware nobody controls (issue #53). Two problems, and
   * the flake was the smaller one: a bound *below* the default is the only way a wall-clock
   * assertion can tell the configured 25 ms from the 1 s default at all, and even then it
   * only says "somewhere under 500", so it passes for a probe with no budget of its own.
   *
   * Driving the timer instead states the thing exactly. The reply is still outstanding one
   * millisecond before the configured budget and lands on the millisecond it expires, so
   * the assertion is that `timeoutMs` **is** what releases the reply - a claim the default
   * would fail 975 ms later, and one no runner's load can shift, because no time passes.
   */
  it("releases the reply exactly when the configured probe budget expires", async () => {
    // Built under real timers: fastify's own startup should not be tangled up in the clock
    // under test, and only the probe's `setTimeout` is the subject here.
    const postgres = hangingProbe();
    const server = await build({ postgres: postgres.probe, redis: up, timeoutMs: 25 });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let answered = false;
    const reply = server.inject({ method: "GET", url: "/health" }).then((res) => {
      answered = true;
      return res;
    });
    await postgres.entered;

    await vi.advanceTimersByTimeAsync(24);
    // Still waiting: the probe never resolves, so nothing but the budget can end this.
    expect(answered).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    // Before awaiting it, so a probe that ignores its budget fails *here*, naming the claim,
    // rather than hanging on `await reply` until vitest reports a bare test timeout.
    expect(answered).toBe(true);
    const res = await reply;
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "degraded", checks: { postgres: "down", redis: "up" } });
  });

  /**
   * The other half of the same claim: a deployment that configures nothing still gets a bounded
   * reply, and gets it at {@link DEFAULT_PROBE_TIMEOUT_MS} rather than whenever. Together with the
   * test above this pins both ends - a probe budget that was silently ignored would have to be
   * ignored differently in each case to pass both.
   */
  it("falls back to the default probe budget when none is configured", async () => {
    const postgres = hangingProbe();
    const server = await build({ postgres: postgres.probe, redis: up });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let answered = false;
    const reply = server.inject({ method: "GET", url: "/health" }).then((res) => {
      answered = true;
      return res;
    });
    await postgres.entered;

    await vi.advanceTimersByTimeAsync(DEFAULT_PROBE_TIMEOUT_MS - 1);
    expect(answered).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(answered).toBe(true);
    expect((await reply).json()).toEqual({
      status: "degraded",
      checks: { postgres: "down", redis: "up" },
    });
  });

  /**
   * The loser of `Promise.race` still settles. If its rejection were not observed, a
   * dependency that fails just after the timeout would crash the process under Node's
   * default unhandled-rejection policy - vitest fails the run on one, which is the
   * assertion here.
   */
  it("survives a probe that rejects after the timeout has already fired", async () => {
    const server = await build({
      postgres: () => new Promise<void>((_resolve, reject) => {
        setTimeout(() => reject(new Error("late failure")), 40);
      }),
      redis: up,
      timeoutMs: 5,
    });

    const res = await server.inject({ method: "GET", url: "/health" });
    expect(res.json()).toEqual({ status: "degraded", checks: { postgres: "down", redis: "up" } });

    await new Promise((resolve) => setTimeout(resolve, 120));
  });

  /**
   * The lifecycle outbox consumer's staleness, on the one route an operator already watches
   * (architecture §4.3, review finding 4).
   *
   * Authorization does **not** fail closed when polling stops - that would make a Postgres blip
   * a total authorization outage, where stalling leaves every floor already learned in force.
   * The cost of that choice is that a stopped revocation stream is otherwise indistinguishable
   * from a quiet one, since both produce no events and no errors. This is the only thing that
   * tells them apart.
   */
  describe("the lifecycle outbox consumer", () => {
    it("is absent from the body when the relay does not run one", async () => {
      const server = await build({ postgres: up, redis: up });

      const res = await server.inject({ method: "GET", url: "/health" });

      // Byte for byte what a relay answered before the consumer existed: a dormant feature must
      // not change the shape of a body that container healthchecks and monitors already parse.
      expect(res.json()).toEqual({ status: "ok", checks: { postgres: "up", redis: "up" } });
    });

    it("reports ok while it is polling, without changing the overall status", async () => {
      const server = await build({ postgres: up, redis: up, outbox: () => "ok" });

      const res = await server.inject({ method: "GET", url: "/health" });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: "ok", checks: { postgres: "up", redis: "up", outbox: "ok" } });
    });

    it("degrades - still 200 - when revocations have stopped arriving", async () => {
      const server = await build({ postgres: up, redis: up, outbox: () => "stale" });

      const res = await server.inject({ method: "GET", url: "/health" });

      // 200, like every other degradation here: a stalled consumer is not fixed by a restart,
      // and killing the process would drop every live uplink for a fault it did not cause.
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: "degraded", checks: { postgres: "up", redis: "up", outbox: "stale" } });
    });

    it("distinguishes a contended consumer identity from a stalled stream", async () => {
      const server = await build({ postgres: up, redis: up, outbox: () => "conflicted" });

      const res = await server.inject({ method: "GET", url: "/health" });

      // A different operator action entirely - "give each process its own identity", not "find
      // the stuck transaction" - so it must not be flattened into `stale`.
      expect(res.json()).toEqual({
        status: "degraded",
        checks: { postgres: "up", redis: "up", outbox: "conflicted" },
      });
    });

    it("does not report healthy when the consumer cannot describe itself", async () => {
      const server = await build({
        postgres: up,
        redis: up,
        outbox: () => {
          throw new Error("consumer is wedged");
        },
      });

      const res = await server.inject({ method: "GET", url: "/health" });

      expect(res.json()).toEqual({ status: "degraded", checks: { postgres: "up", redis: "up", outbox: "stale" } });
      expect(res.body).not.toContain("wedged");
    });
  });

  it("reports a dependency this deployment does not run as disabled", async () => {
    const server = await build({ postgres: up });

    const res = await server.inject({ method: "GET", url: "/health" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok", checks: { postgres: "up", redis: "disabled" } });
  });

  /**
   * The redaction fence of PR #28 applied to a route with no auth at all. A driver error
   * quotes the connection string it failed to dial, so "just include the error" would
   * publish the database password to anyone who can reach the port. The body is an
   * allowlist - a future field has to be added here before it can ship.
   */
  it("publishes status only: no error text, connection strings or credentials", async () => {
    const server = await build({
      postgres: down("connect ECONNREFUSED postgresql://cadre:hunter2@postgres:5432/cadre"),
      redis: down("connect ECONNREFUSED redis://redis:6379"),
    });

    const res = await server.inject({ method: "GET", url: "/health" });

    expect(Object.keys(res.json() as object).sort()).toEqual(["checks", "status"]);
    expect(Object.keys((res.json() as { checks: object }).checks).sort()).toEqual(["postgres", "redis"]);
    for (const secret of ["hunter2", "ECONNREFUSED", "postgres:5432", "redis:6379", "postgresql://"]) {
      expect(res.body).not.toContain(secret);
    }
  });

  /**
   * The app registers @fastify/rate-limit globally at 100/minute. A 429 is not an answer
   * to "is this process alive": a monitor or orchestrator reading the status code would
   * kill a relay that is serving perfectly, so the route opts out of the limiter.
   */
  it("does not rate-limit itself out of answering", async () => {
    const server = await build({ postgres: up, redis: up });

    const codes = new Set<number>();
    for (let i = 0; i < 150; i += 1) {
      codes.add((await server.inject({ method: "GET", url: "/health" })).statusCode);
    }

    expect([...codes]).toEqual([200]);
  });

  /**
   * The other half of that bargain: unmetered *and* uncached would let an anonymous
   * caller turn each request into a database round trip. A timeout stops this code
   * waiting but cannot cancel work already handed to a driver, so while a dependency is
   * down the queued commands would be the amplification.
   */
  it("reuses one probe result rather than dialling per request", async () => {
    let calls = 0;
    const counted = async (): Promise<void> => {
      calls += 1;
    };
    const server = await build({ postgres: counted, redis: up });

    for (let i = 0; i < 20; i += 1) {
      expect((await server.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    }

    expect(calls).toBe(1);
  });

  it("collapses concurrent requests onto a single in-flight probe", async () => {
    let calls = 0;
    const slow = async (): Promise<void> => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
    };
    const server = await build({ postgres: slow, redis: up });

    const replies = await Promise.all(
      Array.from({ length: 10 }, async () => await server.inject({ method: "GET", url: "/health" })),
    );

    expect(replies.every((r) => r.statusCode === 200)).toBe(true);
    expect(calls).toBe(1);
  });

  /** The cache is a TTL, not a memo: a recovered dependency has to be visible again. */
  it("probes again once the cached result has expired", async () => {
    let calls = 0;
    const counted = async (): Promise<void> => {
      calls += 1;
    };
    const server = await build({ postgres: counted, redis: up, cacheTtlMs: 0 });

    for (let i = 0; i < 3; i += 1) {
      await server.inject({ method: "GET", url: "/health" });
    }

    expect(calls).toBe(3);
  });
});
