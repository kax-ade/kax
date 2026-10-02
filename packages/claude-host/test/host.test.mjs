/**
 * The host process, driven over a real pipe.
 *
 * These spawn `host.mjs` as a child and speak frames to it, which is the only way to test the thing
 * that actually ships: the session tests drive `Session` in-process, so they would not notice a
 * host whose stdin handler never fires or whose ready frame never arrives. The Rust side spawns
 * exactly this way, so a mistake here is a mistake the daemon would meet at runtime.
 */

import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { FrameReader, METHOD, encodeFrame, notification, request, result } from "../src/frames.mjs";

const HOST = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "host.mjs");

/** Spawn the host and give back a framed conversation with it. */
function startHost() {
  const child = spawn(process.execPath, [HOST], { stdio: ["pipe", "pipe", "pipe"] });
  const reader = new FrameReader();
  const heads = [];
  const waiters = [];
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    for (const frame of reader.push(chunk)) {
      heads.push(frame.head);
      // Wake anyone waiting for a head matching their predicate.
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].match(frame.head)) {
          waiters[i].resolve(frame.head);
          waiters.splice(i, 1);
        }
      }
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  return {
    child,
    heads,
    stderr: () => stderr,
    send: (head) => child.stdin.write(encodeFrame(head)),
    /** The next head satisfying `match`, or a rejection rather than a hang. */
    next: (match, ms = 5000) =>
      new Promise((resolveHead, reject) => {
        const found = heads.find(match);
        if (found !== undefined) return resolveHead(found);
        const waiter = { match, resolve: resolveHead };
        waiters.push(waiter);
        setTimeout(() => {
          const at = waiters.indexOf(waiter);
          if (at >= 0) waiters.splice(at, 1);
          reject(new Error(`timed out waiting for a frame; saw ${JSON.stringify(heads)}\nstderr: ${stderr}`));
        }, ms);
      }),
  };
}

let running;
afterEach(() => {
  running?.child.kill("SIGKILL");
  running = undefined;
});

describe("the host process", () => {
  it("announces itself before anything is asked of it", async () => {
    // The Rust side spawns and waits; this frame is what turns "the process started" into "the
    // protocol is live", so a host that stayed silent would look like a hung spawn.
    running = startHost();
    expect(await running.next((h) => h.method === "ready")).toMatchObject({ method: "ready" });
  });

  it("refuses an unknown method by name rather than ignoring it", async () => {
    // A silent no-op would look to the daemon like a request that never completed.
    running = startHost();
    running.send(request(1, "host/nonsense"));
    const reply = await running.next((h) => h.id === 1);
    expect(reply.error.message).toMatch(/unsupported method/);
  });

  it("refuses input before a session is started", async () => {
    running = startHost();
    running.send(request(1, METHOD.INPUT, { text: "hello" }));
    expect((await running.next((h) => h.id === 1)).error.message).toMatch(/no session/);
  });

  it("refuses a start with no executable, naming the reason", async () => {
    /*
      **The refusal a real machine hits**, and the one worth pinning: the SDK has no `PATH` fallback,
      so a start without a resolved `claude` must fail here with a message about resolution rather
      than half-way through the SDK's own "Native CLI binary not found".
    */
    running = startHost();
    running.send(request(1, METHOD.START));
    const reply = await running.next((h) => h.id === 1);
    expect(reply.error.message).toMatch(/never searches/);
  });

  it("allows a retry after a start that failed, and refuses a second session once one is live", async () => {
    /*
      **Two different refusals, and the distinction is the point.**

      A start that *failed* leaves no session, so a retry must be allowed — a transient failure
      should not wedge the host for the life of the process. The "one session" guard exists for a
      start that *succeeded*, which needs a real `claude`; that half is asserted in `live.test.mjs`,
      where one is available.

      This case is here because the first version asserted the guard on the failure path, where it
      does not apply — it passed only because a failed start used to be reported as a success.
    */
    running = startHost();
    running.send(request(1, METHOD.START, { executable: "/nonexistent/claude" }));
    const first = await running.next((h) => h.id === 1);
    expect(first.error.message).toMatch(/not found|native binary/i);

    // The retry is permitted, and fails for the same real reason rather than a false "already
    // started".
    running.send(request(2, METHOD.START, { executable: "/nonexistent/claude" }));
    const second = await running.next((h) => h.id === 2);
    expect(second.error.message).toMatch(/not found|native binary/i);
    expect(second.error.message).not.toMatch(/already been started/);
  });

  it("ends the process when the pipe closes", async () => {
    /*
      The daemon closing stdin is how a session is torn down without a `close` call. If the host
      outlived its parent it would be a process to reap by hand, and on Windows an orphan holding
      the `claude` child.
    */
    running = startHost();
    await running.next((h) => h.method === "ready");
    const exited = new Promise((r) => running.child.on("exit", r));
    running.child.stdin.end();
    await expect(
      Promise.race([exited, new Promise((_, r) => setTimeout(() => r(new Error("still running")), 5000))]),
    ).resolves.toBeDefined();
  });

  it("reports a framing error on stderr instead of writing it to stdout", async () => {
    // stdout is the protocol; a diagnostic there corrupts the stream for every later frame.
    running = startHost();
    await running.next((h) => h.method === "ready");
    const header = Buffer.allocUnsafe(8);
    header.writeUInt32BE(8 * 1024 * 1024 + 1, 0);
    header.writeUInt32BE(0, 4);
    running.child.stdin.write(header);
    await new Promise((r) => setTimeout(r, 300));
    expect(running.stderr()).toMatch(/framing error/);
    // And nothing extra landed on stdout.
    expect(running.heads.filter((h) => h.method !== "ready")).toEqual([]);
  });

  it("treats a reply to its own request as an answer, not as a new request", async () => {
    /*
      The rule `JsonRpcMessage::from_value` applies on the Rust side and this side must match: no
      `method` + an `id` is a *response*. Getting it wrong would make the host try to dispatch an
      approval answer as if it were a command, and log an "unsupported method" for every decision.
    */
    running = startHost();
    running.send(request(1, METHOD.START, { executable: "/nonexistent/claude" }));
    await running.next((h) => h.id === 1);
    // An answer for a permission nobody is waiting on: silently ignored, and no reply frame.
    running.send(result("perm-1", { allow: true }));
    await new Promise((r) => setTimeout(r, 200));
    expect(running.heads.filter((h) => h.id === "perm-1")).toEqual([]);
    expect(running.stderr()).not.toMatch(/unsupported method/);
  });
});
