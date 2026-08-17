/**
 * The loopback endpoint's boundary, tested from the outside — over a real socket, with real HTTP.
 *
 * Everything asserted here is *fail-closed by construction*: a refusal is a non-200, a non-200 makes
 * the shim exit 2, and exit 2 blocks the tool call. So a hole in this file is not "a request gets
 * a 500", it is "a tool call ran". That is why the checks are enumerated one per test rather than
 * folded into a table — a table that loses a row loses it silently.
 */
import { request as httpRequest } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  APPROVAL_PATH, APPROVAL_TOKEN_HEADER, MAX_APPROVAL_BODY_BYTES, MAX_INFLIGHT_PER_SESSION,
  PtyApprovalGate, hookOutput, readHookPayload, type ApprovalTarget, type HookDecision, type HookRequest,
} from "./approval-gate.js";

let gate: PtyApprovalGate | undefined;

afterEach(async () => {
  await gate?.stop();
  gate = undefined;
});

/** A target that answers immediately, or holds, and records what it was asked. */
function target(p: {
  expected?: string;
  answer?: (request: HookRequest) => HookDecision | Promise<HookDecision>;
} = {}): ApprovalTarget & { seen: HookRequest[] } {
  const seen: HookRequest[] = [];
  return {
    seen,
    expectedVendorSessionId: p.expected,
    async decide(request) {
      seen.push(request);
      return p.answer?.(request) ?? { decision: "allow" };
    },
  };
}

interface Reply {
  status: number;
  body: unknown;
}

async function post(
  url: string,
  p: { token?: string; body?: string; contentType?: string | null; method?: string; origin?: string } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (p.contentType !== null) headers["content-type"] = p.contentType ?? "application/json";
  if (p.token !== undefined) headers[APPROVAL_TOKEN_HEADER] = p.token;
  if (p.origin !== undefined) headers["origin"] = p.origin;
  const method = p.method ?? "POST";
  const res = await fetch(url, {
    method,
    headers,
    ...(method === "GET" || method === "HEAD" ? {} : { body: p.body ?? "{}" }),
  });
  const text = await res.text();
  return { status: res.status, body: text.length === 0 ? undefined : JSON.parse(text) };
}

function payload(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    session_id: "s-1",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "echo hi" },
    tool_use_id: "toolu_01",
    ...over,
  });
}

async function armed(p: Parameters<typeof target>[0] = {}): Promise<{
  url: string;
  token: string;
  env: Record<string, string>;
  seen: HookRequest[];
}> {
  gate = new PtyApprovalGate();
  const t = target(p);
  const { token, env } = await gate.register(t, 5_000);
  return { url: `http://127.0.0.1:${gate.boundPort}${APPROVAL_PATH}`, token, env, seen: t.seen };
}

describe("PtyApprovalGate", () => {
  it("binds loopback only, and publishes the endpoint through the environment", async () => {
    const { url, token, env } = await armed();
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/pty-approval$/);
    // The URL and the token travel in the child's *environment*, never on a command line: an
    // environment block needs PROCESS_VM_READ / ownership of /proc/pid/environ, while a command line
    // is published by Win32_Process and /proc/pid/cmdline to anyone.
    expect(env["CADRE_APPROVAL_URL"]).toBe(url);
    expect(env["CADRE_APPROVAL_TOKEN"]).toBe(token);
    expect(env["CADRE_APPROVAL_TIMEOUT_MS"]).toBe("5000");
    expect(token).toHaveLength(64);
  });

  it("answers a well-formed question with the target's decision", async () => {
    const { url, token, seen } = await armed({ answer: () => ({ decision: "deny", reason: "no" }) });
    const reply = await post(url, { token, body: payload() });
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual(hookOutput({ decision: "deny", reason: "no" }));
    expect(seen).toEqual([{
      requestId: "toolu_01", tool: "Bash", input: { command: "echo hi" }, vendorSessionId: "s-1",
    }]);
  });

  it("refuses an unknown token, and never reaches the session", async () => {
    const { url, seen } = await armed();
    expect((await post(url, { token: "nope", body: payload() })).status).toBe(403);
    expect((await post(url, { body: payload() })).status).toBe(403);
    expect(seen).toEqual([]);
  });

  /** Session A's token must not answer for session B, or one compromised CLI gates the other. */
  it("refuses a token minted for another session", async () => {
    gate = new PtyApprovalGate();
    const a = target({ expected: "s-a" });
    const b = target({ expected: "s-b" });
    const first = await gate.register(a, 5_000);
    await gate.register(b, 5_000);
    const url = `http://127.0.0.1:${gate.boundPort}${APPROVAL_PATH}`;
    expect((await post(url, { token: first.token, body: payload({ session_id: "s-b" }) })).status).toBe(403);
    expect((await post(url, { token: first.token, body: payload({ session_id: "s-a" }) })).status).toBe(200);
    expect(b.seen).toEqual([]);
  });

  it("refuses anything but a POST of JSON to the one path", async () => {
    const { url, token, seen } = await armed();
    expect((await post(url, { token, method: "GET" })).status).toBe(405);
    // A browser's CORS preflight lands here, and 405 is what refuses it — the custom token header
    // cannot be set cross-origin without one.
    expect((await post(url, { token, method: "OPTIONS" })).status).toBe(405);
    expect((await post(`${url}x`, { token, body: payload() })).status).toBe(404);
    expect((await post(url, { token, body: payload(), contentType: "text/plain" })).status).toBe(415);
    // The shape a form-post CSRF can produce without a preflight.
    expect((await post(url, { token, body: payload(), contentType: "application/x-www-form-urlencoded" })).status)
      .toBe(415);
    expect(seen).toEqual([]);
  });

  it("refuses a request that carries an Origin, which no shim sends and every browser does", async () => {
    const { url, token, seen } = await armed();
    expect((await post(url, { token, body: payload(), origin: "https://evil.example" })).status).toBe(403);
    expect((await post(url, { token, body: payload(), origin: "null" })).status).toBe(403);
    expect(seen).toEqual([]);
  });

  it("refuses a body that is not a PreToolUse payload", async () => {
    const { url, token, seen } = await armed();
    expect((await post(url, { token, body: "{" })).status).toBe(400);
    // `PermissionRequest` is the near-miss that matters: same transport, disqualified event.
    expect((await post(url, { token, body: payload({ hook_event_name: "PermissionRequest" }) })).status).toBe(400);
    expect((await post(url, { token, body: payload({ tool_use_id: "" }) })).status).toBe(400);
    expect((await post(url, { token, body: payload({ tool_use_id: undefined }) })).status).toBe(400);
    expect((await post(url, { token, body: payload({ tool_name: undefined }) })).status).toBe(400);
    expect(seen).toEqual([]);
  });

  it("refuses an over-sized body rather than buffering it", async () => {
    const { url, token, seen } = await armed();
    const fat = payload({ tool_input: { content: "x".repeat(MAX_APPROVAL_BODY_BYTES + 1024) } });
    const reply = await post(url, { token, body: fat });
    expect(reply.status).toBe(413);
    expect(seen).toEqual([]);
  });

  it("caps the questions one session may have open, and refuses the rest", async () => {
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const { url, token } = await armed({
      answer: async () => { await held; return { decision: "allow" }; },
    });
    const inflight = Array.from({ length: MAX_INFLIGHT_PER_SESSION }, (_, i) =>
      post(url, { token, body: payload({ tool_use_id: `toolu_${i}` }) }));
    // Every slot taken; the next question is refused, which blocks that tool call rather than
    // queueing it behind a flood.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await post(url, { token, body: payload({ tool_use_id: "toolu_over" }) })).status).toBe(429);
    release?.();
    expect((await Promise.all(inflight)).every((r) => r.status === 200)).toBe(true);
    // ...and the budget comes back.
    expect((await post(url, { token, body: payload({ tool_use_id: "toolu_after" }) })).status).toBe(200);
  }, 20_000);

  it("answers 500 rather than nothing when the session throws", async () => {
    // Silence would be worse than an error: the shim would hold an open socket until its own
    // deadline, so a bug in the session would cost the user twelve minutes per tool call.
    const { url, token } = await armed({ answer: () => { throw new Error("boom"); } });
    expect((await post(url, { token, body: payload() })).status).toBe(500);
  });

  /**
   * A refusal hangs up. Every non-200 above answers *without reading the body*, and with
   * `requestTimeout` disabled (it must be, so a 600 s held response survives) a client that keeps
   * dribbling afterwards owns that socket for good — `MAX_CONNECTIONS` of them and the real shim
   * cannot get an answer at all. Found by review.
   */
  it("closes the connection after a refusal, so a refused client cannot hold a socket", async () => {
    const { url } = await armed();
    const target = new URL(url);
    const answered = await new Promise<{ status: number; closed: boolean }>((resolve, reject) => {
      const request = httpRequest(
        {
          host: target.hostname,
          port: target.port,
          path: target.pathname,
          method: "POST",
          headers: { "content-type": "text/plain" },
        },
        (res) => {
          res.resume();
          const status = res.statusCode ?? 0;
          // The server refuses (415) and then drops the socket rather than waiting for a body it
          // will never read. Asserted on the socket's own `close`, with a bound: a socket that is
          // *not* closed simply never fires it, and a test that waited forever would hang the run
          // instead of failing it.
          const timer = setTimeout(() => resolve({ status, closed: false }), 3_000);
          request.socket?.once("close", () => {
            clearTimeout(timer);
            resolve({ status, closed: true });
          });
        },
      );
      request.on("error", reject);
      // Headers sent, body deliberately never finished — the shape a slow client takes.
      request.write("{");
    });
    expect(answered.status).toBe(415);
    expect(answered.closed, "the socket survived a refusal").toBe(true);
  }, 15_000);

  it("closes the listener when the last session goes, and reopens for the next", async () => {
    gate = new PtyApprovalGate();
    const first = await gate.register(target(), 5_000);
    const port = gate.boundPort;
    expect(port).toBeGreaterThan(0);
    const second = await gate.register(target(), 5_000);
    await gate.unregister(first.token);
    // One session left: still listening, and the surviving token still works.
    expect(gate.boundPort).toBe(port);
    expect(gate.registered).toBe(1);
    await gate.unregister(second.token);
    expect(gate.boundPort).toBe(0);
    await expect(fetch(`http://127.0.0.1:${port}${APPROVAL_PATH}`, { method: "POST" })).rejects.toThrow();
    // A retired token cannot be revived by a later session's listener.
    await gate.register(target(), 5_000);
    expect((await post(`http://127.0.0.1:${gate.boundPort}${APPROVAL_PATH}`, {
      token: first.token, body: payload(),
    })).status).toBe(403);
  });

  /**
   * `stop()` retires tokens as well as the listener. Without that, a gate that was stopped and
   * later re-registered came back with every previous session's token still valid — answering 200
   * for a session that no longer exists. Found by review; "stopped" has to mean the same thing as
   * "never started".
   */
  it("retires every token when it is stopped, not only the listener", async () => {
    gate = new PtyApprovalGate();
    const stale = await gate.register(target(), 5_000);
    await gate.stop();
    expect(gate.registered).toBe(0);
    await gate.register(target(), 5_000);
    expect((await post(`http://127.0.0.1:${gate.boundPort}${APPROVAL_PATH}`, {
      token: stale.token, body: payload(),
    })).status).toBe(403);
  });
});

describe("readHookPayload", () => {
  it("takes only PreToolUse, and only with the fields correlation needs", () => {
    expect(readHookPayload(JSON.parse(payload()) as Record<string, unknown>)).toEqual({
      requestId: "toolu_01", tool: "Bash", input: { command: "echo hi" }, vendorSessionId: "s-1",
    });
    expect(readHookPayload({ hook_event_name: "PostToolUse", tool_use_id: "x" })).toBeUndefined();
    expect(readHookPayload({ hook_event_name: "PreToolUse", tool_use_id: "x", tool_name: "Bash" })).toBeUndefined();
  });
});
