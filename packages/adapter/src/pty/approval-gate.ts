import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { APPROVAL_TIMEOUT_ENV, APPROVAL_TOKEN_ENV, APPROVAL_URL_ENV } from "./approval-hook.js";

/**
 * The loopback endpoint the `PreToolUse` shim asks, and the only new listening socket `pty` mode
 * adds. See `approval-hook.ts` for why the question arrives here at all.
 *
 * ## What this is a boundary against, and what it is not
 *
 * Anything listening locally that can allow a tool call is a privilege boundary, so it is worth
 * being exact about which one. **This endpoint cannot allow anything.** It carries a *question*
 * ("the CLI is about to run `Bash(rm -rf …)`") and returns whatever answer the CADRE session
 * produced; the answer itself is only ever produced by `permission.decision` arriving over the
 * authenticated CADRE protocol from an identified client, or by this gate's own deadline, which
 * denies. There is no request shape that makes this server say `allow` on its own.
 *
 * That is the property that makes the remaining exposure tolerable, because the exposure is real:
 *
 * - **A same-user process can read the token.** It lives in the CLI child's environment
 *   ({@link APPROVAL_TOKEN_ENV}), so the agent's own `Bash` tool can print it — into a transcript
 *   that is then archived and shared. What that buys an attacker is the ability to *raise a
 *   spurious prompt* — a phantom `tool_use_id` that a human may answer and that gates nothing — and
 *   to consume the per-session in-flight budget. It does not let them answer a real one.
 *
 *   **This was weighed and accepted, rather than left unexamined; the reasoning is the mitigation.**
 *   The threat is *social*, not technical: an agent that has been prompt-injected could raise
 *   plausible-looking approval requests to train a human into clicking Allow, and to learn that
 *   somebody is there and says yes. Nothing runs when they do — a phantom id gates no tool call, so
 *   the `allow` is returned to the attacker's own HTTP client and stops there — and the flood case
 *   is fail-closed in the useful direction: past {@link MAX_INFLIGHT_PER_SESSION} the *real* calls
 *   are refused (429 → the shim exits 2 → blocked), so spending the budget is a self-denial, not an
 *   escape. Three things decided it:
 *
 *   1. **The two proposed fixes do not work here.** *Binding the token to an id the daemon has
 *      independently seen* has nothing to bind against: in `pty` mode the hook is the **only**
 *      channel that carries a `tool_use_id`, and it carries it *before* the tool runs. The
 *      transcript tail learns the id only afterwards, so there is no earlier independent witness —
 *      and a check that cannot be made must not become a refusal, because refusing every
 *      unvalidatable id blocks every real call. *Rotating per call* has no delivery channel: the
 *      shim reads {@link APPROVAL_TOKEN_ENV} from an environment block fixed when the CLI was
 *      spawned, so a one-shot token would simply fail the second real tool call. Either would be
 *      machinery that looks like a control and closes nothing.
 *   2. **The principal in question already has strictly more.** The reader of this environment is
 *      the agent, running as this user. By default the daemon's loopback socket requires **no**
 *      token at all (`requireToken` is opt-in, behind `CADRE_REQUIRE_TOKEN=1` — `cli.ts`), so that
 *      principal can already drive the entire protocol; and with the flag on, the capability token
 *      is in `daemon.lock`, readable by the same user, and drives it too — including *answering*
 *      approvals and spawning sessions. Hardening a strictly weaker path while the stronger one is
 *      open is theatre.
 *   3. **What the token does buy is not this.** See below: it keeps out everything that is not this
 *      user, and that part is real and unaffected.
 *
 *   The honest residual, stated so it is not rediscovered as a surprise: *an agent can make a
 *   prompt appear that no tool call is behind.* If that ever needs closing, the place to close it is
 *   the boundary above — a gate that only accepts ids the vendor's own process is known to have
 *   minted — and that needs a channel `PreToolUse` does not currently give anyone.
 * - **What the token *does* stop** is everything that is not this user: another account on a shared
 *   machine, and a web page. A browser cannot set `x-cadre-approval-token` on a cross-origin request
 *   without a preflight this server answers with 405, and a request that arrives with an `Origin`
 *   header at all is refused outright — a shim never sends one.
 *
 * The rest is ordinary hardening, all of it fail-closed because every refusal here becomes a
 * non-200, and a non-200 makes the shim exit 2, which blocks the tool call:
 *
 * - bound to `127.0.0.1` on an ephemeral port, never `0.0.0.0`;
 * - one 256-bit token **per session**, compared in constant time, so session A's token cannot answer
 *   for session B;
 * - the payload's `session_id` must match the CLI session the token was minted for;
 * - one decision per `tool_use_id` — a replay of a decided or in-flight id is refused;
 * - a body cap, a body-read deadline and a connection cap, so a slow or fat client cannot pin memory
 *   or sockets;
 * - `content-type: application/json` required, which is what a form-post CSRF cannot produce.
 */

/** Fixed, so a request to any other path is refused before anything reads its body. */
export const APPROVAL_PATH = "/pty-approval";
export const APPROVAL_TOKEN_HEADER = "x-cadre-approval-token";

/**
 * Body cap. A `Write` of a large file arrives here in full (`tool_input.content`), so this cannot be
 * small; 4 MiB is well past any plausible one and still a bound.
 */
export const MAX_APPROVAL_BODY_BYTES = 4 * 1024 * 1024;
/** How long a request body may take to arrive. Guards the slow-body half of a slowloris. */
export const APPROVAL_BODY_DEADLINE_MS = 30_000;
/**
 * How many questions one session may have open at once.
 *
 * A real agent runs tool calls in small parallel batches; anything past this is either a runaway or
 * a same-user process spending the budget on phantom prompts. Refusing is fail-closed (the extra
 * calls are blocked), which is the right direction for a flood.
 */
export const MAX_INFLIGHT_PER_SESSION = 32;
/** Sockets the server will hold. Bounds the header-phase slowloris that `headersTimeout` shortens. */
const MAX_CONNECTIONS = 64;
/** How long {@link PtyApprovalGate.stop} waits for answers already produced to reach the wire. */
const DRAIN_DEADLINE_MS = 2_000;

export interface HookRequest {
  /** The CLI's `tool_use_id` — the same id `trackPendingRequest` keys on. */
  requestId: string;
  tool: string;
  input: unknown;
  /** The CLI's own session id, from the payload. */
  vendorSessionId: string;
}

export type HookDecision =
  | { decision: "allow"; reason?: string }
  | { decision: "deny"; reason: string };

/**
 * What a session must offer to be gated. Implemented by `PtySession`; the HTTP layer knows nothing
 * about events, queues or the CLI.
 */
export interface ApprovalTarget {
  /**
   * The CLI session id this token is bound to, when the daemon named it (`--session-id`). Undefined
   * for a `--resume` whose id the adapter was not told, and the check is then skipped rather than
   * failed — refusing every request for a resumed session would be fail-closed in the useless
   * direction: no tool would ever run.
   */
  readonly expectedVendorSessionId: string | undefined;
  /** Raise the question, and resolve when a decision (or this session's deadline) produces one. */
  decide(request: HookRequest): Promise<HookDecision>;
}

interface Registration {
  token: Buffer;
  target: ApprovalTarget;
  inflight: number;
}

export interface PtyApprovalGateDeps {
  /** Test seam: production mints 32 random bytes per session. */
  mintToken?: () => string;
}

/**
 * One listener, shared by every `pty` session of one adapter instance.
 *
 * Per-adapter rather than per-session: a listener per session is a port per session and a shutdown
 * path per session, for a server whose whole job is answering one question at a time. Started lazily
 * on the first registration and stopped when the last one goes, so a daemon that never spawns a PTY
 * never opens a socket.
 */
export class PtyApprovalGate {
  private server: Server | undefined;
  private starting: Promise<void> | undefined;
  private port = 0;
  /** Requests being handled or written back, so shutdown can flush what it already answered. */
  private open = 0;
  private readonly registrations = new Map<string, Registration>();

  constructor(private readonly deps: PtyApprovalGateDeps = {}) {}

  /** The bound port, or 0 before the first registration. Test/diagnostic use. */
  get boundPort(): number {
    return this.port;
  }

  get registered(): number {
    return this.registrations.size;
  }

  /**
   * Mint this session's endpoint. The returned `env` is merged into the CLI child's environment; the
   * URL and token are never put on a command line (see `approval-hook.ts`).
   */
  async register(target: ApprovalTarget, timeoutMs: number): Promise<{ token: string; env: Record<string, string> }> {
    await this.ensureStarted();
    const token = this.deps.mintToken?.() ?? randomBytes(32).toString("hex");
    this.registrations.set(token, { token: Buffer.from(token, "utf8"), target, inflight: 0 });
    return {
      token,
      env: {
        [APPROVAL_URL_ENV]: `http://127.0.0.1:${this.port}${APPROVAL_PATH}`,
        [APPROVAL_TOKEN_ENV]: token,
        [APPROVAL_TIMEOUT_ENV]: String(timeoutMs),
      },
    };
  }

  /**
   * Retire a session's token, and close the listener when it was the last.
   *
   * Retiring matters beyond hygiene: a token that outlived its session would let a late hook — from
   * a CLI that survived `stop()` — raise a question nothing can answer, which under the shim's own
   * deadline is 700 s of a blocked tool call rather than an immediate refusal.
   */
  async unregister(token: string): Promise<void> {
    this.registrations.delete(token);
    if (this.registrations.size === 0) await this.stop();
  }

  private ensureStarted(): Promise<void> {
    if (this.server !== undefined) return Promise.resolve();
    if (this.starting !== undefined) return this.starting;
    const server = createServer((req, res) => {
      this.open += 1;
      // `close` on the *response*, not `finish`: it fires for a connection that died mid-write too,
      // so a client that vanishes cannot leave the drain counter above zero forever.
      res.on("close", () => { this.open -= 1; });
      this.handle(req, res).catch(() => {
        // A handler that threw has told the caller nothing, and silence is fail-open: the shim would
        // sit on an open socket until its own deadline. Answer 500, which is a refusal.
        respond(res, 500, { error: "the approval gate failed" });
      });
    });
    // Node's `requestTimeout` (300 s by default) bounds *receiving* a request, which is already
    // bounded here by `APPROVAL_BODY_DEADLINE_MS` and cannot be allowed to interfere with a response
    // that is deliberately held for 600 s. `headersTimeout` keeps the header-phase slowloris short.
    server.requestTimeout = 0;
    server.timeout = 0;
    server.headersTimeout = 60_000;
    server.keepAliveTimeout = 5_000;
    server.maxConnections = MAX_CONNECTIONS;
    this.starting = new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (address !== null && typeof address === "object") this.port = address.port;
        server.removeListener("error", reject);
        // Swallowed rather than fatal: a socket error after binding must not take the daemon down,
        // and every request has its own error path already.
        server.on("error", () => {});
        this.server = server;
        this.starting = undefined;
        resolve();
      });
    });
    return this.starting;
  }

  /**
   * Close the listener. Idempotent; safe on a gate that never started.
   *
   * **In-flight answers are flushed first, and that ordering was a defect before it was a comment.**
   * A session ending refuses everything it was holding (`SessionApprovals.close`), and those
   * refusals resolve on a microtask — so tearing the sockets down in the same tick sent the shim a
   * reset instead of the denial. Both exit 2, so nothing unsafe ran; what was lost was the *reason*,
   * leaving "the tool was blocked" with no account of why. The drain is bounded, because a client
   * that never reads its answer must not keep a daemon from shutting down.
   *
   * **Tokens are retired here too**, and that is not tidying. Leaving them meant a later
   * `register()` re-opened a listener on which every *previous* token was valid again — a token
   * whose session is long gone, answering 200 (a deny, from a closed `SessionApprovals`, but a 200).
   * Stopping a gate has to mean the same thing as never having had one. Found by review.
   */
  async stop(): Promise<void> {
    const server = this.server;
    this.registrations.clear();
    this.server = undefined;
    this.port = 0;
    if (server === undefined) return;
    // Stops accepting; existing responses may still be written.
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    await this.drain();
    server.closeAllConnections?.();
    await closed;
  }

  /** Wait for answers already produced to reach the wire, up to {@link DRAIN_DEADLINE_MS}. */
  private async drain(): Promise<void> {
    const deadline = Date.now() + DRAIN_DEADLINE_MS;
    while (this.open > 0 && Date.now() < deadline) {
      await new Promise((resolve) => { setTimeout(resolve, 5); });
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== "POST") {
      respond(res, 405, { error: "POST only" });
      return;
    }
    // `req.url` is a path here (no absolute-form requests reach a plain http server from a client
    // that is not a proxy), and the query string is not part of the contract.
    const path = (req.url ?? "").split("?")[0];
    if (path !== APPROVAL_PATH) {
      respond(res, 404, { error: "no such endpoint" });
      return;
    }
    // A shim never sends `Origin`; a browser always does on a cross-origin request. Refusing it is
    // the cheap half of the CSRF answer, the other half being the custom header below (which forces
    // a preflight this server answers 405).
    if (req.headers.origin !== undefined) {
      respond(res, 403, { error: "not a browser endpoint" });
      return;
    }
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      respond(res, 415, { error: "application/json only" });
      return;
    }
    const registration = this.match(req.headers[APPROVAL_TOKEN_HEADER]);
    if (registration === undefined) {
      respond(res, 403, { error: "unknown approval token" });
      return;
    }
    let raw: string;
    try {
      raw = await readBody(req);
    } catch (err) {
      respond(res, err instanceof BodyTooLarge ? 413 : 400, { error: err instanceof Error ? err.message : "bad body" });
      return;
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      respond(res, 400, { error: "not JSON" });
      return;
    }
    const request = readHookPayload(payload);
    if (request === undefined) {
      respond(res, 400, { error: "not a PreToolUse payload" });
      return;
    }
    const expected = registration.target.expectedVendorSessionId;
    if (expected !== undefined && expected !== request.vendorSessionId) {
      // The token was minted for one CLI and used by another. Under a fail-open gate this would be
      // the interesting attack; here it is merely refused.
      respond(res, 403, { error: "this token belongs to another session" });
      return;
    }
    if (registration.inflight >= MAX_INFLIGHT_PER_SESSION) {
      respond(res, 429, { error: "too many approval requests are already open for this session" });
      return;
    }
    registration.inflight += 1;
    try {
      const decided = await registration.target.decide(request);
      respond(res, 200, hookOutput(decided));
    } finally {
      registration.inflight -= 1;
    }
  }

  /**
   * The token, compared in constant time against every registration.
   *
   * A `Map.get` would be a hash lookup on attacker-supplied bytes; the timing signal on a 256-bit
   * random token is not a practical attack, but the number of registrations is a handful and the
   * comparison is not worth being clever about.
   */
  private match(header: string | string[] | undefined): Registration | undefined {
    if (typeof header !== "string" || header.length === 0) return undefined;
    const offered = Buffer.from(header, "utf8");
    let found: Registration | undefined;
    for (const registration of this.registrations.values()) {
      if (registration.token.length !== offered.length) continue;
      if (timingSafeEqual(registration.token, offered)) found = registration;
    }
    return found;
  }
}

/** The response body the shim forwards to the CLI verbatim. */
export function hookOutput(decided: HookDecision): {
  hookSpecificOutput: {
    hookEventName: "PreToolUse";
    permissionDecision: "allow" | "deny";
    permissionDecisionReason?: string;
  };
} {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: decided.decision,
      ...(decided.reason === undefined ? {} : { permissionDecisionReason: decided.reason }),
    },
  };
}

class BodyTooLarge extends Error {}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    let size = 0;
    let settled = false;
    const deadline = setTimeout(() => {
      // Nothing useful to say to a client that is not finishing its sentence, and holding the socket
      // is the cost this guard exists to avoid.
      req.destroy();
      finish(() => reject(new Error("the request body did not arrive in time")));
    }, APPROVAL_BODY_DEADLINE_MS);
    deadline.unref?.();
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      fn();
    };
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_APPROVAL_BODY_BYTES) {
        // Rejected but **not destroyed**: the caller still has to be told *why*, and a socket torn
        // down before the response is written reaches the shim as a transport error rather than as
        // an answer. Both exit 2, so this is not a safety difference — it is the difference between
        // a reason a human can act on and `ECONNRESET`. Node closes the connection by itself when a
        // response is sent for a request that was not fully read.
        finish(() => reject(new BodyTooLarge("the hook payload is too large")));
        return;
      }
      body += chunk;
    });
    req.on("error", (err) => finish(() => reject(err)));
    req.on("end", () => finish(() => resolve(body)));
  });
}

/**
 * The three fields CADRE needs out of a `PreToolUse` payload, or undefined when this is not one.
 *
 * Narrow on purpose: `hook_event_name` is checked because a `PermissionRequest` payload would
 * otherwise be accepted and answered in a shape that event ignores, and `tool_use_id` is checked
 * because it is the correlation key — a request without one could never be resolved, so accepting it
 * would hold the tool call open until a deadline for no reason.
 */
export function readHookPayload(payload: Record<string, unknown>): HookRequest | undefined {
  if (payload["hook_event_name"] !== "PreToolUse") return undefined;
  const requestId = payload["tool_use_id"];
  const tool = payload["tool_name"];
  const vendorSessionId = payload["session_id"];
  if (typeof requestId !== "string" || requestId.length === 0) return undefined;
  if (typeof tool !== "string" || tool.length === 0) return undefined;
  if (typeof vendorSessionId !== "string" || vendorSessionId.length === 0) return undefined;
  return { requestId, tool, input: payload["tool_input"], vendorSessionId };
}

/**
 * Answer, and — for a refusal — hang up.
 *
 * Every non-200 path here answers *without having read the request body*: a wrong method, a wrong
 * path, an `Origin`, a wrong content-type, a bad token, an over-sized body. A client that then keeps
 * dribbling bytes has a socket the server is not reading and not closing, and with `requestTimeout`
 * disabled (it has to be, so a 600 s held response is not cut off) nothing else reclaims it —
 * {@link MAX_CONNECTIONS} of those and the endpoint stops answering the real shim, which is a
 * *denial of gate*, not merely a leak. Closing the socket after a refusal is the whole fix, and it
 * costs a refused caller nothing: it has its answer. Found by review.
 *
 * Only after `finish`, never before: destroying first is what turns a 413 into an `ECONNRESET` the
 * shim cannot explain — the same defect this file already fixed once on the shutdown path.
 */
function respond(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  if (status !== 200) res.once("finish", () => res.req.destroy());
  res.end(text);
}
