import { mkdtempSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ClaudePtyAdapter, MAX_QUEUED_SENDS, STRIPPED_CHILD_ENV, claudePtyArgv, ptyChildEnv } from "./adapter.js";
import { APPROVAL_TOKEN_HEADER } from "./approval-gate.js";
import { APPROVAL_TOKEN_ENV, APPROVAL_URL_ENV } from "./approval-hook.js";
import type { PtyHandle, SpawnPtyOptions } from "./node-pty.js";
import type { NormalizedEvent } from "../types.js";

/** A PTY that records what was written to it instead of owning a process. */
function fakePty(): {
  spawnPty: (options: SpawnPtyOptions) => PtyHandle;
  calls: SpawnPtyOptions[];
  written: () => string;
  /** Each `write()` separately - the boundary between the text and its CR is the point (§7.2). */
  writes: () => string[];
  emit: (text: string) => void;
  exit: (code: number) => void;
  killed: () => number;
} {
  const calls: SpawnPtyOptions[] = [];
  const chunks: Uint8Array[] = [];
  const listeners: ((chunk: Uint8Array) => void)[] = [];
  const exits: ((event: { exitCode: number }) => void)[] = [];
  let kills = 0;
  return {
    calls,
    written: () => Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8"),
    writes: () => chunks.map((c) => Buffer.from(c).toString("utf8")),
    emit: (text) => { for (const listener of listeners) listener(new Uint8Array(Buffer.from(text, "utf8"))); },
    exit: (code) => { for (const listener of exits) listener({ exitCode: code }); },
    killed: () => kills,
    spawnPty(options) {
      calls.push(options);
      return {
        channel: {
          cols: options.cols,
          rows: options.rows,
          pid: 4321,
          onData(listener) {
            listeners.push(listener);
            return () => { listeners.splice(listeners.indexOf(listener), 1); };
          },
          write(data) { chunks.push(data); },
        },
        onExit(listener) { exits.push(listener); },
        kill() { kills += 1; },
      };
    },
  };
}

const flush = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 30); });

async function drain(events: AsyncIterable<NormalizedEvent>, into: NormalizedEvent[]): Promise<void> {
  for await (const event of events) into.push(event);
}

describe("ClaudePtyAdapter (§3.1)", () => {
  it("advertises pty mode, which is the whole registration", () => {
    const adapter = new ClaudePtyAdapter();
    expect(adapter.capabilities.mode).toBe("pty");
    expect(adapter.vendor).toBe("claude");
    expect(adapter.id).toBe("claude-pty");
    /**
     * Pinned to `false` while §8.1 held — "the TUI owns its own approval prompt, so there is nothing
     * to intercept" — and inverted here rather than deleted, because the sentence stopped being true
     * for a measurable reason. A `PreToolUse` hook is the interception point: it fires under
     * `bypassPermissions`, carries `tool_use_id`, and blocks (spike findings, 2026-08-11). What the
     * capability describes is the *adapter*, so it stays true for a binding spawned with
     * `approvals: "off"`, which cannot intercept — the test below covers that one.
     */
    expect(adapter.capabilities.interactiveApprovals).toBe(true);
  });

  it("names the session it is starting, so no discovery race is needed (§3.1)", () => {
    expect(claudePtyArgv({ cwd: "/x", args: { sessionId: "s-1" } })).toEqual(["--session-id", "s-1"]);
  });

  it("resumes in place, and never forks unless asked (§3.3)", () => {
    expect(claudePtyArgv({ cwd: "/x", args: { resume: "n-1" } })).toEqual(["--resume", "n-1"]);
    expect(claudePtyArgv({ cwd: "/x", args: { resume: "n-1", forkSession: true } }))
      .toEqual(["--resume", "n-1", "--fork-session"]);
  });

  it("prefers resume over a stale session-id, which the CLI would refuse", () => {
    // A rebind carries both: `sessionId` from the spawn that created the conversation, and the
    // `resume` the daemon adds. `--session-id` for a session that already exists does not continue
    // it, it fails.
    expect(claudePtyArgv({ cwd: "/x", args: { sessionId: "s-1", resume: "s-1" } })).toEqual(["--resume", "s-1"]);
  });

  it("passes the binding's model, and ignores args meant for the SDK adapter", () => {
    const argv = claudePtyArgv({
      cwd: "/x",
      model: "opus",
      args: { sessionId: "s-1", permissionMode: "default", mcpServers: {}, transcriptPath: "/t.jsonl" },
    });
    expect(argv).toEqual(["--session-id", "s-1", "--model", "opus"]);
  });

  it("launches with the binding's size and merges env over the daemon's own (§7.3)", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" });
    const session = await adapter.start({
      cwd: "/work", cols: 120, rows: 40, env: { ANTHROPIC_BASE_URL: "https://proxy.test" },
      args: { sessionId: "s-1" },
    });
    const [call] = pty.calls;
    expect([call?.file, call?.cwd, call?.cols, call?.rows]).toEqual(["/bin/claude", "/work", 120, 40]);
    expect(call?.env?.ANTHROPIC_BASE_URL).toBe("https://proxy.test");
    // Merged, not replaced: a bare env would strip PATH from a process that has to find its tools.
    expect(call?.env?.PATH ?? call?.env?.Path).toBeDefined();
    expect(session.pty).toMatchObject({ cols: 120, rows: 40, pid: 4321 });
    await session.stop();
  });

  it("drops the inherited CLAUDE_CODE_CHILD_SESSION marker, which turns transcript saving off", async () => {
    // Measured from a live wrapper launch (`cadre run claude` with the daemon started from inside a
    // Claude Code session): the TUI came up with "Transcript saving is off — inherited
    // CLAUDE_CODE_CHILD_SESSION marker". In pty mode the transcript is the *only* structure channel
    // (§3.1, I4), so the terminal looks healthy while every chat view gets an empty event stream.
    expect(ptyChildEnv({ PATH: "/usr/bin", CLAUDE_CODE_CHILD_SESSION: "1" }, undefined))
      .toEqual({ PATH: "/usr/bin" });
    // Deleted rather than blanked: an empty string is still "set" to the CLI that reads it.
    expect("CLAUDE_CODE_CHILD_SESSION" in ptyChildEnv({ CLAUDE_CODE_CHILD_SESSION: "1" }, undefined)).toBe(false);
    // Case-insensitively, because Windows environment names are: a spread of `process.env` carries
    // whatever case the environment block used, and the child reads it back under the canonical name.
    expect(ptyChildEnv({ PATH: "/usr/bin", Claude_Code_Child_Session: "1" }, undefined))
      .toEqual({ PATH: "/usr/bin" });
    // A binding's own env still wins over the daemon's, and is not filtered.
    expect(ptyChildEnv({ ANTHROPIC_BASE_URL: "https://a" }, { ANTHROPIC_BASE_URL: "https://b" }))
      .toEqual({ ANTHROPIC_BASE_URL: "https://b" });
    expect(STRIPPED_CHILD_ENV).toContain("CLAUDE_CODE_CHILD_SESSION");

    const previous = process.env.CLAUDE_CODE_CHILD_SESSION;
    process.env.CLAUDE_CODE_CHILD_SESSION = "1";
    try {
      const pty = fakePty();
      const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" });
      const session = await adapter.start({ cwd: "/work", args: { sessionId: "s-1" } });
      expect(pty.calls[0]?.env).not.toHaveProperty("CLAUDE_CODE_CHILD_SESSION");
      await session.stop();
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CODE_CHILD_SESSION;
      else process.env.CLAUDE_CODE_CHILD_SESSION = previous;
    }
  });

  it("defaults to 80x24 when the caller names no size", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" });
    const session = await adapter.start({ cwd: "/work", args: {} });
    expect([pty.calls[0]?.cols, pty.calls[0]?.rows]).toEqual([80, 24]);
    await session.stop();
  });

  /**
   * The text and the CR are two writes, and the *boundary* is the assertion.
   *
   * One write of `${text}\r` is read by Claude Code's TUI as a paste, and a CR inside a paste is a
   * newline in its editor rather than a submit - measured on the real CLI at 64 characters and up
   * (see `DEFAULT_SUBMIT_DELAY_MS`). §7.2 R2 forbids an optimistic echo, so the message was lost
   * with no turn, no error and nothing handed back.
   *
   * The *delay* is deliberately not asserted anywhere: it is a guess about somebody else's parser,
   * and pinning it here would turn a CLI version bump into a failure in this file. What is asserted
   * against a real `claude` is the consequence - the turn submits - in `adapter.live.test.ts`.
   */
  it("types the text and submits with a separate CR, which is what makes a long turn land", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({
      spawnPty: pty.spawnPty,
      resolveExecutable: () => "/bin/claude",
      submitDelayMs: 1,
    });
    const session = await adapter.start({ cwd: "/work", args: {} });
    await session.send("hello there");
    expect(pty.writes()).toEqual(["hello there", "\r"]);
    // The bytes the CLI receives are unchanged; only their grouping is.
    expect(pty.written()).toBe("hello there\r");
    await session.stop();
  });

  it("serializes two messages, so a race cannot type both and submit twice", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({
      spawnPty: pty.spawnPty,
      resolveExecutable: () => "/bin/claude",
      submitDelayMs: 5,
    });
    const session = await adapter.start({ cwd: "/work", args: {} });
    // Both in flight at once: without the queue the gap before each CR interleaves them into
    // "first" + "second" on one line, then two bare Returns.
    await Promise.all([session.send("first"), session.send("second")]);
    expect(pty.writes()).toEqual(["first", "\r", "second", "\r"]);
    await session.stop();
  });

  it("refuses a message rather than queueing an unbounded backlog behind the submit delay", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({
      spawnPty: pty.spawnPty,
      resolveExecutable: () => "/bin/claude",
      submitDelayMs: 50,
    });
    const session = await adapter.start({ cwd: "/work", args: {} });
    // Splitting the write made `send()` take time, and anything that takes time can be queued behind
    // itself: a client looping on `session.input` would otherwise park every message it ever sent and
    // keep typing them into the terminal long after the person stopped.
    const sends = Array.from({ length: MAX_QUEUED_SENDS }, (_, i) => session.send(`m${i}`));
    await expect(session.send("one too many")).rejects.toThrow(/already waiting/);
    // Refused *loudly* - the whole subject of the defect the split fixed - and the queue still drains.
    await Promise.all(sends);
    expect(pty.writes().filter((w) => w === "\r")).toHaveLength(MAX_QUEUED_SENDS);
    // ...and the room it frees is real: a send after the backlog drains is accepted.
    await session.send("after the queue drained");
    expect(pty.writes().at(-2)).toBe("after the queue drained");
    await session.stop();
  });

  it("stops typing when the CLI exits under a message that is half sent", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({
      spawnPty: pty.spawnPty,
      resolveExecutable: () => "/bin/claude",
      submitDelayMs: 50,
    });
    const session = await adapter.start({ cwd: "/work", args: {} });
    const sending = session.send("hello there");
    const queued = session.send("and another");
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    // A CLI that exits on its own (a human typing /exit, a crash) is not a `stop()` - and the Return
    // still owed to the message being typed must not be written into the dead PTY, nor the message
    // queued behind it typed into nothing.
    pty.exit(0);
    await Promise.all([sending, queued]);
    expect(pty.writes()).toEqual(["hello there"]);
    await session.stop();
  });

  it("does not submit into a PTY that was stopped while the message was being typed", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({
      spawnPty: pty.spawnPty,
      resolveExecutable: () => "/bin/claude",
      submitDelayMs: 50,
    });
    const session = await adapter.start({ cwd: "/work", args: {} });
    const sending = session.send("hello there");
    // Long enough for the text to be typed, short enough to land inside the 50 ms before the CR:
    // that window is what the split created, and a session stopped inside it must not go on to
    // press Return into a PTY whose process is gone.
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    await session.stop();
    await sending;
    expect(pty.writes()).toEqual(["hello there"]);
  });

  it("interrupts with Ctrl-C, which is what a TUI understands (§4.2)", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" });
    const session = await adapter.start({ cwd: "/work", args: {} });
    await session.interrupt?.();
    expect(pty.written()).toBe("\u0003");
    await session.stop();
  });

  /**
   * The §8.1 refusal, kept alive for the one binding it is still true of.
   *
   * This used to be unconditional: `pty` mode answered approvals in the terminal and
   * `respondPermission` had nothing to answer. A gated binding now does (see `approvals.test.ts`),
   * so the refusal narrowed to `approvals: "off"` — and it has to *keep* naming the terminal,
   * because that is where a person on an ungated session really does answer.
   */
  it("refuses a structured approval on an ungated binding, saying where the prompt actually is", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" });
    const session = await adapter.start({ cwd: "/work", args: { approvals: "off" } });
    await expect(session.respondPermission("r-1", "allow", "once")).rejects.toThrow(/answers them in the terminal/);
    await session.stop();
  });

  /** A gated binding refuses an id nothing is waiting on — and says which of the three it was. */
  it("refuses an approval for a request no tool call is waiting on", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" });
    const session = await adapter.start({ cwd: "/work", args: {} });
    await expect(session.respondPermission("r-1", "allow", "once")).rejects.toThrow(/no tool call is waiting on r-1/);
    await session.stop();
  });

  it("turns terminal bytes into a channel and never into events (I4)", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" });
    const session = await adapter.start({ cwd: "/work", args: {} });
    const seen: Uint8Array[] = [];
    const events: NormalizedEvent[] = [];
    void drain(session.events, events);
    session.pty?.onData((chunk) => seen.push(chunk));
    pty.emit("\u001b[2Jhello");
    await flush();
    expect(Buffer.concat(seen.map((c) => Buffer.from(c))).toString()).toBe("\u001b[2Jhello");
    // The bytes reached the channel and *nothing* in the event stream carries them: the normalized
    // log is archived and replayed, and a screen redraw is neither content nor bounded.
    expect(events.filter((e) => JSON.stringify(e).includes("hello"))).toEqual([]);
    expect(events.filter((e) => JSON.stringify(e).includes("2J"))).toEqual([]);
    await session.stop();
  });

  it("normalizes the transcript tail into events — the structure channel of §3.1", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-pty-"));
    const transcript = join(dir, "s-1.jsonl");
    writeFileSync(transcript, "");
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" });
    const session = await adapter.start({
      cwd: "/work",
      args: { sessionId: "s-1", transcriptPath: transcript, pollMs: 10 },
    });
    const events: NormalizedEvent[] = [];
    void drain(session.events, events);
    appendFileSync(
      transcript,
      `${JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "from the tail" }] } })}\n`,
    );
    await flush();
    await flush();
    expect(JSON.stringify(events)).toContain("from the tail");
    // Turn-granular, from the file — never from the bytes (§3.2, I4).
    expect(events.some((e) => e.kind === "assistant_text")).toBe(true);
    await session.stop();
  });

  it("says out loud that a binding with no transcript has no structured log", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" });
    const session = await adapter.start({ cwd: "/work", args: {} });
    const events: NormalizedEvent[] = [];
    void drain(session.events, events);
    await flush();
    expect(events[0]).toMatchObject({ kind: "status", data: { structured: false } });
    await session.stop();
  });

  /**
   * The *dynamic* half of "no structure channel": a transcript path that exists and is never written.
   *
   * The static check below only covers a missing path. The reachable bug is the other one - the
   * `CLAUDE_CODE_CHILD_SESSION` marker turns transcript saving off, so `claude` runs perfectly, the
   * terminal is healthy, and chat is empty for good with nothing said about it.
   */
  it("says so when a message was typed and the transcript never produced a line", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({
      spawnPty: pty.spawnPty,
      resolveExecutable: () => "/bin/claude",
      submitDelayMs: 1,
      transcriptSilenceMs: 30,
    });
    const session = await adapter.start({
      cwd: "/work",
      args: { sessionId: "s-1", transcriptPath: join(tmpdir(), "cadre-never-written.jsonl"), pollMs: 10 },
    });
    const events: NormalizedEvent[] = [];
    void drain(session.events, events);
    // Nothing is due before a message is sent: an idle TUI writes no transcript for as long as it
    // sits at its prompt (measured: 24 s, no file at all), so arming on time alone would cry wolf.
    await flush();
    expect(events.filter((e) => e.kind === "status")).toEqual([]);

    await session.send("anything");
    pty.emit("the CLI is alive and painting");
    await flush();
    await flush();
    const warning = events.find((e) => e.kind === "status" && (e.data as { structured?: boolean }).structured === false);
    expect(warning, "a binding that typed a message and read nothing said nothing").toBeDefined();
    expect(String((warning?.data as { reason?: string }).reason)).toContain("the terminal is producing output");
    await session.stop();
  });

  it("stays quiet - and retracts - when the transcript does produce lines", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-pty-"));
    const transcript = join(dir, "s-1.jsonl");
    writeFileSync(transcript, "");
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({
      spawnPty: pty.spawnPty,
      resolveExecutable: () => "/bin/claude",
      submitDelayMs: 1,
      transcriptSilenceMs: 30,
    });
    const session = await adapter.start({
      cwd: "/work",
      args: { sessionId: "s-1", transcriptPath: transcript, pollMs: 10 },
    });
    const events: NormalizedEvent[] = [];
    void drain(session.events, events);
    await session.send("anything");
    const line = JSON.stringify({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "alive" }] },
    });
    appendFileSync(transcript, `${line}\n`);
    await flush();
    await flush();
    await flush();
    expect(events.some((e) => e.kind === "assistant_text")).toBe(true);
    // A healthy binding is not told it is broken...
    expect(events.filter((e) => e.kind === "status" && (e.data as { structured?: boolean }).structured === false))
      .toEqual([]);
    // ...and neither is it told it recovered from something that never happened.
    expect(events.filter((e) => e.kind === "status" && (e.data as { structured?: boolean }).structured === true))
      .toEqual([]);
    await session.stop();
  });

  it("ends the session when the CLI exits, reporting the code (a human typing /exit)", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" });
    const session = await adapter.start({ cwd: "/work", args: { transcriptPath: "/nope.jsonl", pollMs: 10 } });
    const events: NormalizedEvent[] = [];
    const drained = drain(session.events, events);
    pty.exit(3);
    await drained;
    expect(events.at(-1)).toMatchObject({ kind: "status", data: { phase: "exited", exitCode: 3 } });
    await session.stop();
  });

  it("kills the PTY on stop, once", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" });
    const session = await adapter.start({ cwd: "/work", args: {} });
    await session.stop();
    await session.stop();
    expect(pty.killed()).toBe(1);
  });

  it("does not search for an executable when the caller supplies one", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({
      spawnPty: pty.spawnPty,
      resolveExecutable: () => { throw new Error("must not search"); },
    });
    const session = await adapter.start({ cwd: "/work", args: { pathToClaudeCodeExecutable: "/opt/claude" } });
    expect(pty.calls[0]?.file).toBe("/opt/claude");
    await session.stop();
  });
});

/**
 * Remote approvals: the wiring between a spawn and the endpoint, driven over a real socket.
 *
 * The CLI is faked here — what a fake PTY cannot judge (does `claude` honour the hook? does it block?
 * does exit 2 beat `bypassPermissions`?) is proven against the real binary in `adapter.live.test.ts`.
 * What *this* file can prove is everything on CADRE's side of the socket: that the hook is on the
 * command line, that the token is in the environment and not on the command line, that a POST becomes
 * a `permission_request`, and that a decision becomes a reply.
 */
describe("ClaudePtyAdapter remote approvals", () => {
  async function ask(url: string, token: string, over: Record<string, unknown> = {}): Promise<Response> {
    return fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", [APPROVAL_TOKEN_HEADER]: token },
      body: JSON.stringify({
        session_id: "s-1",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "rm -rf /" },
        tool_use_id: "toolu_01",
        ...over,
      }),
    });
  }

  function endpoint(call: SpawnPtyOptions | undefined): { url: string; token: string } {
    return {
      url: String(call?.env?.[APPROVAL_URL_ENV]),
      token: String(call?.env?.[APPROVAL_TOKEN_ENV]),
    };
  }

  it("installs the hook on the command line and the secret in the environment", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" });
    const session = await adapter.start({ cwd: "/work", args: { sessionId: "s-1" } });
    try {
      const call = pty.calls[0];
      const argv = call?.args ?? [];
      expect(argv.slice(0, 2)).toEqual(["--session-id", "s-1"]);
      expect(argv[argv.length - 2]).toBe("--settings");
      const settings = JSON.parse(argv[argv.length - 1]!) as { hooks: { PreToolUse: unknown[] } };
      expect(settings.hooks.PreToolUse).toHaveLength(1);
      // **The token is nowhere on the command line.** A command line is world-readable
      // (`Win32_Process.CommandLine`, `/proc/pid/cmdline`); an environment block is not.
      const { url, token } = endpoint(call);
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      expect(argv.join(" ")).not.toContain(token);
      expect(argv.join(" ")).not.toContain(url);
    } finally {
      await session.stop();
    }
  });

  /**
   * `cliArgs` is the caller's verbatim escape hatch and is appended *last* by design — so CADRE's own
   * `--settings` has to come after it, or a caller-supplied one would replace the approval hook and
   * silently un-gate the session. `RESERVED_CLI_FLAGS` refuses it a layer up; this is the other lock.
   */
  it("appends its --settings after cliArgs, so a caller's cannot win", () => {
    const argv = claudePtyArgv(
      { cwd: "/x", args: { sessionId: "s-1", cliArgs: ["--settings", "{}"] } },
      { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "x", timeout: 900 }] }] } },
    );
    expect(argv.slice(0, 4)).toEqual(["--session-id", "s-1", "--settings", "{}"]);
    expect(argv[4]).toBe("--settings");
    expect(JSON.parse(argv[5]!)).toMatchObject({ hooks: { PreToolUse: [{ matcher: "Bash" }] } });
  });

  it("turns a hook POST into a permission_request and a decision into its reply", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" });
    const session = await adapter.start({ cwd: "/work", args: { sessionId: "s-1" } });
    const events: NormalizedEvent[] = [];
    void drain(session.events, events);
    try {
      const { url, token } = endpoint(pty.calls[0]);
      const pending = ask(url, token);
      await vi.waitFor(() => expect(events.filter((e) => e.kind === "permission_request")).toHaveLength(1));
      expect(events.find((e) => e.kind === "permission_request")?.data).toEqual({
        requestId: "toolu_01", tool: "Bash", input: { command: "rm -rf /" },
      });
      await session.respondPermission("toolu_01", "deny", "once", { userId: "u-1", name: "Alice" });
      const reply = await pending;
      expect(reply.status).toBe(200);
      expect(await reply.json()).toEqual({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "CADRE: Alice (u-1) denied this tool call in CADRE",
        },
      });
    } finally {
      await session.stop();
    }
  });

  it("refuses a hook that names a different CLI session than the token was minted for", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" });
    const session = await adapter.start({ cwd: "/work", args: { sessionId: "s-1" } });
    try {
      const { url, token } = endpoint(pty.calls[0]);
      expect((await ask(url, token, { session_id: "someone-else" })).status).toBe(403);
    } finally {
      await session.stop();
    }
  });

  it("closes the endpoint when the session ends, so a late hook is refused at once", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" });
    const session = await adapter.start({ cwd: "/work", args: { sessionId: "s-1" } });
    const { url, token } = endpoint(pty.calls[0]);
    await session.stop();
    // The listener is gone; the shim's connect fails, which is its exit-2 path.
    await vi.waitFor(async () => { await expect(ask(url, token)).rejects.toThrow(); });
  });

  it("spawns no hook and opens no socket when approvals are off", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" });
    const session = await adapter.start({ cwd: "/work", args: { sessionId: "s-1", approvals: "off" } });
    try {
      expect(pty.calls[0]?.args).toEqual(["--session-id", "s-1"]);
      expect(pty.calls[0]?.env?.[APPROVAL_TOKEN_ENV]).toBeUndefined();
    } finally {
      await session.stop();
    }
  });

  it("honours a caller's matcher", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" });
    const session = await adapter.start({ cwd: "/work", args: { sessionId: "s-1", approvalMatcher: ".*" } });
    try {
      const argv = pty.calls[0]?.args ?? [];
      expect(JSON.parse(argv[argv.length - 1]!)).toMatchObject({ hooks: { PreToolUse: [{ matcher: ".*" }] } });
    } finally {
      await session.stop();
    }
  });

  /**
   * **The one configuration mistake that fails open.** If the CLI kills the hook before CADRE has
   * refused, the session falls through to its own permission logic — under `bypassPermissions`, that
   * runs the tool. So an out-of-order set of deadlines must refuse to start rather than produce a
   * session that looks gated and is not.
   */
  it("refuses to spawn when the three deadlines are out of order", async () => {
    const pty = fakePty();
    for (const deps of [
      { approvalDeadlineMs: 700_000, shimDeadlineMs: 600_000, hookTimeoutSeconds: 900 },
      { approvalDeadlineMs: 600_000, shimDeadlineMs: 700_000, hookTimeoutSeconds: 600 },
      // Ordered, and useless: a review pointed out that `<` alone accepts a one-millisecond margin.
      // The outer timers belong to other processes — Claude starts counting before it has launched a
      // node interpreter — so a margin under a process start-up is one the *outer* timer wins, and
      // the outer timer firing first is fail-open.
      { approvalDeadlineMs: 600_000, shimDeadlineMs: 600_001, hookTimeoutSeconds: 600.002 },
      { approvalDeadlineMs: Number.NaN, shimDeadlineMs: 700_000, hookTimeoutSeconds: 900 },
      { approvalDeadlineMs: -1, shimDeadlineMs: 700_000, hookTimeoutSeconds: 900 },
    ]) {
      const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude", ...deps });
      await expect(adapter.start({ cwd: "/work", args: { sessionId: "s-1" } }))
        .rejects.toThrow(/deadlines must be ordered daemon < shim < hook timeout/);
    }
    expect(pty.calls).toEqual([]);
  });

  /**
   * A spawn that throws must not leave the endpoint open with a live token for a CLI that does not
   * exist. `PtySession.disarm` is the only other thing that retires one, and there is no session
   * here — so without this the listener stayed up for the life of the daemon and the token stayed
   * valid. Found by review.
   */
  it("retires the endpoint when the spawn itself fails", async () => {
    const adapter = new ClaudePtyAdapter({
      spawnPty: () => { throw new Error("node-pty could not allocate a terminal"); },
      resolveExecutable: () => "/bin/claude",
    });
    await expect(adapter.start({ cwd: "/work", args: { sessionId: "s-1" } }))
      .rejects.toThrow(/could not allocate/);
    // Nothing left listening: the next connection to any port this gate had is refused because the
    // gate closed with its last registration.
    const gate = (adapter as unknown as { gate: { boundPort: number; registered: number } }).gate;
    expect(gate.registered).toBe(0);
    expect(gate.boundPort).toBe(0);
  });
});
