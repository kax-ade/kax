/**
 * Relay health reporting (issue #3).
 *
 * ## Liveness, not readiness
 *
 * `GET /health` answers 200 whenever this process can still serve HTTP, and puts the
 * state of Postgres and Redis in the body rather than in the status code. That choice
 * is the whole design, so it is worth writing down why the obvious alternative is worse.
 *
 * Readiness semantics - 503 while a dependency is unreachable - hands a supervisor the
 * authority to kill the relay for a fault the relay did not cause and a restart cannot
 * fix. Prisma and ioredis both reconnect on their own, so a Postgres failover or a Redis
 * restart is a blip the relay rides out; recycling the process instead drops every live
 * uplink, every attached viewer and every WebRTC signalling exchange in flight, turning a
 * dependency blip into a full session outage. Plain Compose does not restart on health
 * (`restart:` reacts to exit, not to health), but the same healthcheck is what Swarm,
 * Kubernetes and Nomad would act on, and `condition: service_healthy` already gates
 * startup on it today.
 *
 * A route that always returns 200 with no detail is the other failure: it proves only
 * that a socket accepted a connection, which is what the port check already told you.
 *
 * So: the status code answers "should this process be restarted?" (no, unless it cannot
 * reply at all), and the body answers "is it serving correctly right now?" - the question
 * a load balancer or an alert wants. A monitor that prefers to page on `status:
 * "degraded"` can; a supervisor that only reads exit codes will not thrash.
 *
 * ## What the body may contain
 *
 * The route is unauthenticated - a container healthcheck cannot hold a token - so the
 * body is an allowlist of three-valued statuses and nothing else. No versions, no
 * hostnames, no latencies, no error text: a driver error quotes the connection string it
 * failed to dial, which is how a `DATABASE_URL` password ends up published to anyone who
 * can reach the port. Same posture as the log redaction fence in PR #28, applied to the
 * one route that has no auth in front of it.
 */

/** Rejects (or never settles) when the dependency is unreachable; resolves when it answers. */
export type HealthProbe = () => Promise<unknown>;

/** `disabled` means this deployment does not run the dependency at all - not that it is down. */
export type DependencyStatus = "up" | "down" | "disabled";

/**
 * The lifecycle outbox consumer's own view of itself (architecture §4.3).
 *
 *   - `ok` - a poll has completed inside the staleness budget.
 *   - `stale` - it has not. Revocations committed by `cadre-api` are not reaching this relay.
 *     Authorization deliberately does **not** fail closed on this: the floors already learned
 *     stay in force, so nothing is being accepted that was not accepted a moment ago, and
 *     failing closed would turn a Postgres blip into a total authorization outage. What it does
 *     mean is that *new* revocations are not landing, which is invisible from every other angle
 *     - a stopped stream and an idle one both read as "no events".
 *   - `overtaken` - a cursor write by this consumer came back holding a higher position than it
 *     wrote, so something else writes the cursor under this `CADRE_API_OUTBOX_CONSUMER`. Named
 *     after what was observed rather than after "another process is consuming right now",
 *     because the detector is one-sided in both directions: two processes writing *equal*
 *     positions are invisible to it, and once it has fired it does not clear when the other
 *     process leaves. Reported separately from `stale` because the operator action is completely
 *     different: one is "find the transaction or the outage", the other is "give each relay
 *     process its own identity". See `lifecycle-outbox.ts` for what a shared identity does and
 *     does not cost.
 *
 * Three fixed tokens and nothing else, which is the same allowlist rule the rest of this body
 * follows - the route is unauthenticated, so no principal id and no error text.
 */
export type OutboxHealth = "ok" | "stale" | "overtaken";

export interface HealthProbes {
  /** Cheapest round trip that proves the connection works, e.g. `SELECT 1`. */
  postgres?: HealthProbe;
  /** Redis `PING`. Absent when the relay runs single-node with in-memory presence. */
  redis?: HealthProbe;
  /**
   * The outbox consumer's status. Synchronous and local: it reads state the consumer already
   * holds, so it needs neither the timeout nor the cache the round-trip probes do.
   *
   * Absent when the consumer is not polling, and then the key is **omitted from the body**
   * rather than reported `disabled` as the two dependencies above are. The difference is that
   * `postgres` and `redis` are always-present facts about a deployment, while the consumer
   * ships dormant: a relay with no `CADRE_API_OUTBOX_SCHEMA` must answer byte for byte what it
   * answered before this feature existed, and a new key in the body is not that.
   */
  outbox?: () => OutboxHealth;
  /** Per-probe budget; see {@link DEFAULT_PROBE_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** How long one set of probe results is reused; see {@link DEFAULT_CACHE_TTL_MS}. */
  cacheTtlMs?: number;
}

export interface HealthReport {
  /** `ok` when every configured dependency answered; `degraded` when one did not. */
  status: "ok" | "degraded";
  checks: {
    postgres: DependencyStatus;
    redis: DependencyStatus;
    /** Present only when the lifecycle outbox consumer is running. See {@link HealthProbes.outbox}. */
    outbox?: OutboxHealth;
  };
}

/**
 * A hung dependency must not hang the answer. ioredis queues commands while it is
 * offline and Prisma's own connect timeout is measured in seconds, so an unbounded probe
 * would stall the reply past the container healthcheck's timeout - which reads as "this
 * process is dead" and produces exactly the restart this route exists to avoid. One
 * second is far above a healthy `SELECT 1` and far below any sane healthcheck timeout.
 */
export const DEFAULT_PROBE_TIMEOUT_MS = 1_000;

/**
 * The route is unauthenticated and cannot be rate limited (see the registration in
 * `app.ts`), so without this any anonymous caller could turn one HTTP request into one
 * database round trip and one Redis command - and, worse, into a queued command per
 * request while the dependency is *down*, since a timeout stops this code waiting but
 * cannot cancel work already handed to a driver. Reusing one result for a second caps
 * the whole endpoint at one probe per dependency per second no matter how hard it is
 * hammered, and incidentally flattens the response-time signal that would otherwise leak
 * dependency latency to an anonymous caller.
 *
 * A second is well under any healthcheck interval, so a real probe never reads a cached
 * answer: freshness costs nothing here.
 */
export const DEFAULT_CACHE_TTL_MS = 1_000;

async function probe(check: HealthProbe | undefined, timeoutMs: number): Promise<DependencyStatus> {
  if (!check) return "disabled";
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      check(),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
        timer.unref?.(); // a health probe must never be the reason the process stays alive
      }),
    ]);
    return "up";
  } catch {
    // Deliberately swallowed: the reason is a diagnostic for the operator's own logs,
    // never for this body. See the file header. `Promise.race` subscribes to both
    // branches, so a probe that rejects *after* losing the race is still handled here
    // and never surfaces as an unhandled rejection.
    return "down";
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Runs the configured probes concurrently, so one slow dependency does not serialise onto another. */
async function checkHealth(probes: HealthProbes | undefined): Promise<HealthReport> {
  const timeoutMs = probes?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const [postgres, redis] = await Promise.all([
    probe(probes?.postgres, timeoutMs),
    probe(probes?.redis, timeoutMs),
  ]);
  let outbox: OutboxHealth | undefined;
  if (probes?.outbox) {
    // A reader of local state should not be able to throw, and if it ever does the honest
    // answer is not "healthy": a consumer that cannot describe itself is not one an operator
    // should be told is fine.
    try {
      outbox = probes.outbox();
    } catch {
      outbox = "stale";
    }
  }
  return {
    status: postgres === "down" || redis === "down" || (outbox !== undefined && outbox !== "ok") ? "degraded" : "ok",
    checks: { postgres, redis, ...(outbox === undefined ? {} : { outbox }) },
  };
}

/**
 * Builds the `GET /health` handler's body source: probes behind a short TTL and a
 * single-flight guard, so concurrent requests share one round trip rather than each
 * opening their own. See {@link DEFAULT_CACHE_TTL_MS}.
 */
export function createHealthReporter(probes: HealthProbes | undefined): () => Promise<HealthReport> {
  const ttlMs = probes?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  let cached: { at: number; report: HealthReport } | undefined;
  let inFlight: Promise<HealthReport> | undefined;

  return async (): Promise<HealthReport> => {
    if (cached && Date.now() - cached.at < ttlMs) return cached.report;
    // Recorded on completion, not on entry: a probe that took the full timeout should
    // buy a full TTL of quiet afterwards, not be immediately re-run.
    inFlight ??= checkHealth(probes).then(
      (report) => {
        cached = { at: Date.now(), report };
        inFlight = undefined;
        return report;
      },
      (err: unknown) => {
        // checkHealth swallows probe failures and cannot reject; this only guards against
        // a future edit leaving the endpoint permanently wedged on a stuck promise.
        inFlight = undefined;
        throw err;
      },
    );
    return await inFlight;
  };
}
