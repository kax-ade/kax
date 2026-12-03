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
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { FrameReader, METHOD, encodeFrame, request, result } from "../src/frames.mjs";

const HOST = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "host.mjs");
const FAKE_CLAUDE = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-claude.mjs");

/** Spawn the host and give back a framed conversation with it. `env` is the host's whole environment. */
function startHost(env = process.env) {
  const child = spawn(process.execPath, [HOST], { stdio: ["pipe", "pipe", "pipe"], env });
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

  it("flushes queued replies through stdout backpressure before closing", async () => {
    running = startHost();
    await running.next((h) => h.method === "ready");
    const { child, heads } = running;
    const closed = once(child, "close");
    child.stdout.pause();
    child.stdin.end(Buffer.concat([
      encodeFrame(request(1, "x".repeat(1024 * 1024))),
      encodeFrame(request(2, METHOD.CLOSE)),
    ]));
    try {
      await once(child.stdin, "finish");
    } finally {
      child.stdout.resume();
    }
    expect(await closed).toEqual([0, null]);
    expect(heads.find((h) => h.id === 1)?.error?.message).toHaveLength(
      "unsupported method: ".length + 1024 * 1024,
    );
    expect(heads.find((h) => h.id === 2)?.result).toEqual({ ok: true });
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

describe("the start frame, through the host and the real SDK, to the process it spawns", () => {
  /*
    **Read back off the spawned process, not off an options object.** `mcpServers` was once dropped
    at exactly this layer while a test of the layer below it stayed green, so these assert at the
    far end: `host.mjs` receives the frame, `Session` builds the options, the real SDK turns them
    into an argv and an environment, and `fixtures/fake-claude.mjs` writes down what it got.
  */
  let scratch;
  afterEach(() => {
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
    scratch = undefined;
  });

  /**
   * Start a session against the fake and return the host's reply and what the fake recorded.
   * `hostEnv` is the host process's own environment — what a daemon would have handed it.
   */
  async function startAgainstFake(params, hostEnv = process.env) {
    scratch = mkdtempSync(join(tmpdir(), "cadre-claude-host-"));
    const recordPath = join(scratch, "launch.json");
    running = startHost(hostEnv);
    await running.next((h) => h.method === "ready");
    running.send(
      request(1, METHOD.START, {
        executable: FAKE_CLAUDE,
        ...params,
        env: { ...params.env, CADRE_FAKE_CLAUDE_RECORD: recordPath },
      }),
    );
    const reply = await running.next((h) => h.id === 1, 30_000);
    return { reply, launch: JSON.parse(readFileSync(recordPath, "utf8")) };
  }

  it("finishes a queued start before handling stdin EOF", async () => {
    running = startHost();
    await running.next((h) => h.method === "ready");
    const { child, heads } = running;
    const closed = once(child, "close");
    child.stdin.end(encodeFrame(request(1, METHOD.START, { executable: FAKE_CLAUDE })));
    expect(await closed).toEqual([0, null]);
    expect(heads.find((h) => h.id === 1)?.result?.ok).toBe(true);
    expect(heads.some((h) => h.method === "writer_exit")).toBe(true);
  });

  it("delivers exact inline PNG bytes through the host and real SDK to the fake CLI", { timeout: 60_000 }, async () => {
    const inputDir = mkdtempSync(join(tmpdir(), "cadre-image-input-"));
    try {
      const input = join(inputDir, "input.json");
      const { reply } = await startAgainstFake({ env: { CADRE_FAKE_CLAUDE_INPUT: input } });
      expect(reply.error).toBeUndefined();
      const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1kAAAAASUVORK5CYII=";
      running.send(request(2, METHOD.INPUT, { text: "Judge this capture", uuid: "capture-turn", images: [png] }));
      expect((await running.next((h) => h.id === 2)).result.accepted).toBe(true);
      await running.next((h) => h.method === "event" && h.params?.message?.type === "result");
      const received = JSON.parse(readFileSync(input, "utf8"));
      expect(received.uuid).toBe("capture-turn");
      expect(received.message.content).toEqual([
        { type: "text", text: "Judge this capture" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: png } },
      ]);
    } finally {
      rmSync(inputDir, { recursive: true, force: true });
    }
  });

  it("reports the managed Claude child exit before acknowledging graceful close", { timeout: 60_000 }, async () => {
    const { reply } = await startAgainstFake({});
    expect(reply.error).toBeUndefined();
    expect(running.heads.some((head) => head.method === "writer_exit")).toBe(false);
    running.send(request(2, METHOD.CLOSE));
    await running.next((head) => head.id === 2, 10_000);
    const receipt = running.heads.findIndex((head) => head.method === "writer_exit");
    const acknowledged = running.heads.findIndex((head) => head.id === 2);
    expect(receipt).toBeGreaterThanOrEqual(0);
    expect(receipt).toBeLessThan(acknowledged);
    expect(running.heads[receipt].params.observed).toBe(true);
  });

  it("forwards extraArgs onto the spawned claude's argv, a null value as a bare flag", { timeout: 60_000 }, async () => {
    const { reply, launch } = await startAgainstFake({
      extraArgs: { "strict-mcp-config": null, "append-system-prompt": "be brief" },
      mcpServers: { probe: { type: "stdio", command: "probe-server" } },
    });
    expect(reply.error, `start failed: ${reply.error?.message}`).toBeUndefined();
    expect(launch.argv).toContain("--strict-mcp-config");
    const at = launch.argv.indexOf("--append-system-prompt");
    expect(at, `argv: ${JSON.stringify(launch.argv)}`).toBeGreaterThanOrEqual(0);
    expect(launch.argv[at + 1]).toBe("be brief");
    // The field this layer once dropped, held at the same end.
    expect(launch.argv.join(" ")).toContain("probe-server");
  });

  it("keeps the empty tools value and safe planning fences on the actual CLI argv", { timeout: 60_000 }, async () => {
    const { reply, launch } = await startAgainstFake({
      permissionMode: "plan",
      persistSession: false,
      extraArgs: { tools: "", "strict-mcp-config": null, "safe-mode": null },
    });
    expect(reply.error, `start failed: ${reply.error?.message}`).toBeUndefined();
    const tools = launch.argv.indexOf("--tools");
    expect(tools).toBeGreaterThanOrEqual(0);
    expect(launch.argv[tools + 1]).toBe("");
    expect(launch.argv).toContain("--strict-mcp-config");
    expect(launch.argv).toContain("--safe-mode");
    expect(launch.argv).toContain("--no-session-persistence");
    const permission = launch.argv.indexOf("--permission-mode");
    expect((permission >= 0 && launch.argv[permission + 1] === "plan") || launch.argv.includes("--permission-mode=plan")).toBe(true);
  });

  it("forwards sessionId onto the spawned claude's argv (#1476)", { timeout: 60_000 }, async () => {
    // End to end, because a field dropped between the frame and the SDK is invisible to a unit test
    // of either half -- which is how this one was lost in the port to the SDK.
    const id = "0f8f2b6e-5d1c-4c62-9a43-3c7f3d1f2a10";
    const { reply, launch } = await startAgainstFake({ sessionId: id });
    expect(reply.error, `start failed: ${reply.error?.message}`).toBeUndefined();
    const at = launch.argv.indexOf("--session-id");
    const split = at >= 0 && launch.argv[at + 1] === id;
    const joined = launch.argv.includes(`--session-id=${id}`);
    expect(split || joined, `argv: ${JSON.stringify(launch.argv)}`).toBe(true);
  });

  it("forwards skillsDir onto the spawned claude's argv as a plugin directory without MCP", { timeout: 60_000 }, async () => {
    const { reply, launch } = await startAgainstFake({ skillsDir: "/state/agent-skills/abc" });
    expect(reply.error, `start failed: ${reply.error?.message}`).toBeUndefined();
    // `skipMcpDiscovery` is this flag, not `--plugin-dir`: the daemon owns the MCP roster.
    // Agent SDK 0.3.295 joins a named option to its value (`--flag=value`); older releases sent
    // them as two arguments. `claude` reads either, so either passes.
    const dir = "/state/agent-skills/abc";
    const at = launch.argv.indexOf("--plugin-dir-no-mcp");
    const split = at >= 0 && launch.argv[at + 1] === dir;
    const joined = launch.argv.includes(`--plugin-dir-no-mcp=${dir}`);
    expect(split || joined, `argv: ${JSON.stringify(launch.argv)}`).toBe(true);
  });

  /*
    **No-approval mode reaches `claude` as its own bypass (#1417).** The reporter's transcript said
    `permissionMode: default` on every line, because CADRE's gate answered each request itself and
    every tool call left two rows in the chat. Read off the argv, so the SDK's own translation of the
    option is part of what is checked.
  */
  it("launches claude in bypassPermissions, and makes bypass available only then", { timeout: 60_000 }, async () => {
    // `IS_SANDBOX` so a root CI runner does not take the root downgrade, which is tested apart.
    const { reply, launch } = await startAgainstFake({ permissionMode: "bypassPermissions", env: { IS_SANDBOX: "1" } });
    expect(reply.error, `start failed: ${reply.error?.message}`).toBeUndefined();
    const argv = launch.argv.join(" ");
    expect(argv).toMatch(/--permission-mode[ =]bypassPermissions/);
    expect(launch.argv).toContain("--allow-dangerously-skip-permissions");
    // The Rust side reads this to know the vendor, not CADRE's gate, is answering.
    expect(reply.result.permissionMode).toBe("bypassPermissions");
  });

  it("never makes bypass available to a session that asks", { timeout: 60_000 }, async () => {
    const { reply, launch } = await startAgainstFake({});
    expect(reply.error, `start failed: ${reply.error?.message}`).toBeUndefined();
    expect(launch.argv).not.toContain("--allow-dangerously-skip-permissions");
    expect(launch.argv.join(" ")).not.toContain("bypassPermissions");
    expect(reply.result.permissionMode).toBeNull();
  });

  it("adds no flag when extraArgs is null, which is what the Rust side sends for none", { timeout: 60_000 }, async () => {
    const { reply, launch } = await startAgainstFake({ extraArgs: null });
    expect(reply.error, `start failed: ${reply.error?.message}`).toBeUndefined();
    expect(launch.argv).not.toContain("--strict-mcp-config");
    expect(launch.argv).not.toContain("--append-system-prompt");
    // The one flag the host always adds: where a steer landed is read off its replay (#1443).
    expect(launch.argv).toContain("--replay-user-messages");
  });

  /**
   * **A control the build does not know is reported as unsupported, not as a failure.**
   *
   * The vendor answers an unknown subtype with `{subtype: "error", error: "Unsupported control
   * request subtype: …"}`, and the SDK throws that string. The Rust side reads `unsupported` off
   * this reply to tell "an older `claude` cannot rebind the model" from "the session broke" —
   * and until this test, nothing on this side ever set the flag for the case it exists for: the
   * only producer was an unknown *op name*, which the Rust side never sends. A CLI that has the
   * subtype cannot be made to forget it, so the far end is a fake that refuses on purpose.
   */
  it("reports a control the CLI refuses as unsupported, naming no failure", { timeout: 60_000 }, async () => {
    scratch = mkdtempSync(join(tmpdir(), "cadre-claude-host-"));
    running = startHost();
    await running.next((h) => h.method === "ready");
    running.send(
      request(1, METHOD.START, {
        executable: FAKE_CLAUDE,
        // `set_model` is the subtype the SDK sends for `setModel`; see `session.mjs`'s `control`.
        env: { CADRE_FAKE_CLAUDE_REJECT: "set_model" },
      }),
    );
    const started = await running.next((h) => h.id === 1, 30_000);
    expect(started.error, `start failed: ${started.error?.message}`).toBeUndefined();

    running.send(request(2, METHOD.CONTROL, { control: "setModel", value: "opus" }));
    const reply = await running.next((h) => h.id === 2, 30_000);
    // A reply, not an error frame: an error would reach the Rust side as a failure rather than the
    // refusal this is, and it would end a session whose model merely did not change.
    expect(reply.error).toBeUndefined();
    expect(reply.result.ok).toBe(false);
    expect(reply.result.unsupported).toBe(true);
    expect(reply.result.reason).toContain("Unsupported control request subtype");
  });

  it("still fails a control that broke for another reason", { timeout: 60_000 }, async () => {
    /*
      The other half of the distinction, and the one a classifier gets wrong by matching too much:
      a rejection that is *not* the vendor's "unsupported" wording must stay an error, or a broken
      host would be reported to the operator as a build that cannot do something.
    */
    scratch = mkdtempSync(join(tmpdir(), "cadre-claude-host-"));
    running = startHost();
    await running.next((h) => h.method === "ready");
    running.send(
      request(1, METHOD.START, {
        executable: FAKE_CLAUDE,
        env: { CADRE_FAKE_CLAUDE_REJECT: "set_permission_mode", CADRE_FAKE_CLAUDE_REJECT_WITH: "permission mode is locked" },
      }),
    );
    const started = await running.next((h) => h.id === 1, 30_000);
    expect(started.error, `start failed: ${started.error?.message}`).toBeUndefined();

    running.send(request(2, METHOD.CONTROL, { control: "setPermissionMode", value: "plan" }));
    const reply = await running.next((h) => h.id === 2, 30_000);
    expect(reply.error?.message).toContain("permission mode is locked");
    expect(reply.result).toBeUndefined();
  });

  it("stamps the spawned claude as CADRE's over an inherited entrypoint, keeping the host's environment", { timeout: 60_000 }, async () => {
    /*
      Three properties of one environment. The entrypoint is what `mirror/spawn_source.rs` reads to
      tell CADRE's sessions from somebody else's SDK program — the SDK on its own would stamp
      `sdk-ts`, which that table files as automation. The host is started with an inherited `cli`,
      which is what a daemon launched from a Claude Code shell carries. And the only per-spawn
      variable is the record path, while the SDK treats a supplied `env` as the *whole*
      environment — so the inherited marker and `PATH` arriving is the proof the host merged rather
      than substituted.
    */
    const { reply, launch } = await startAgainstFake(
      {},
      { ...process.env, CLAUDE_CODE_ENTRYPOINT: "cli", CADRE_FAKE_CLAUDE_MARKER: "inherited" },
    );
    expect(reply.error, `start failed: ${reply.error?.message}`).toBeUndefined();
    expect(launch.env.CLAUDE_CODE_ENTRYPOINT).toBe("sdk-rs");
    expect(launch.env.CADRE_FAKE_CLAUDE_MARKER).toBe("inherited");
    expect(launch.env.PATH).toBe(process.env.PATH);
  });

  it("lets an entrypoint the caller set for this spawn win", { timeout: 60_000 }, async () => {
    const { reply, launch } = await startAgainstFake({ env: { CLAUDE_CODE_ENTRYPOINT: "custom" } });
    expect(reply.error, `start failed: ${reply.error?.message}`).toBeUndefined();
    expect(launch.env.CLAUDE_CODE_ENTRYPOINT).toBe("custom");
  });

  /**
   * The CLI asks, the daemon answers, and the answer is read back **at the CLI**.
   *
   * The session tests hand `Session.answer` its arguments directly, so they cannot see what
   * `host.mjs` drops between the daemon's frame and that call — which is exactly where an answered
   * question's `updatedInput` was once lost, leaving the model a question answered with nothing.
   */
  async function answerAtTheCli(ask, decision) {
    scratch = mkdtempSync(join(tmpdir(), "cadre-claude-host-"));
    const answerPath = join(scratch, "answer.json");
    running = startHost();
    await running.next((h) => h.method === "ready");
    running.send(
      request(1, METHOD.START, {
        executable: FAKE_CLAUDE,
        env: { CADRE_FAKE_CLAUDE_ASK: JSON.stringify(ask), CADRE_FAKE_CLAUDE_ANSWER: answerPath },
      }),
    );
    const reply = await running.next((h) => h.id === 1, 30_000);
    expect(reply.error, `start failed: ${reply.error?.message}`).toBeUndefined();
    const asked = await running.next((h) => h.method === METHOD.PERMISSION, 30_000);
    expect(asked.params.toolUseId).toBe(ask.tool_use_id);
    running.send(result(asked.id, decision));
    const deadline = Date.now() + 30_000;
    while (!existsSync(answerPath)) {
      if (Date.now() > deadline) throw new Error(`the CLI never received an answer; stderr: ${running.stderr()}`);
      await new Promise((r) => setTimeout(r, 25));
    }
    return JSON.parse(readFileSync(answerPath, "utf8")).response;
  }

  it("delivers an answered question's replacement input to the CLI", { timeout: 60_000 }, async () => {
    const questions = [{ question: "Which colour?", header: "Colour", options: [{ label: "Red" }, { label: "Blue" }] }];
    const updatedInput = { questions, answers: { "Which colour?": "Blue" } };
    const answer = await answerAtTheCli(
      { tool_name: "AskUserQuestion", input: { questions }, tool_use_id: "toolu_question" },
      { allow: true, updatedInput },
    );
    expect(answer.behavior).toBe("allow");
    expect(answer.updatedInput).toEqual(updatedInput);
  });

  it("remembers a session-wide approval with the CLI's own suggestions", { timeout: 60_000 }, async () => {
    // The Rust side sends `scope: "session"` and nothing else; the rules are the ones the CLI
    // offered with the request, held by the host. An answer carrying no rules is the real shape.
    const suggestions = [{ type: "addRules", rules: [{ toolName: "Bash" }], behavior: "allow", destination: "session" }];
    const answer = await answerAtTheCli(
      { tool_name: "Bash", input: { command: "ls" }, tool_use_id: "toolu_bash", permission_suggestions: suggestions },
      { allow: true, scope: "session" },
    );
    expect(answer.behavior).toBe("allow");
    expect(answer.updatedPermissions).toEqual(suggestions);
  });
});
