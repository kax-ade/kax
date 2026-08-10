import { mkdtempSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ClaudePtyAdapter, claudePtyArgv } from "./adapter.js";
import type { PtyHandle, SpawnPtyOptions } from "./node-pty.js";
import type { NormalizedEvent } from "../types.js";

/** A PTY that records what was written to it instead of owning a process. */
function fakePty(): {
  spawnPty: (options: SpawnPtyOptions) => PtyHandle;
  calls: SpawnPtyOptions[];
  written: () => string;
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
    // §8.1: the TUI owns its own approval prompt, so there is nothing to intercept.
    expect(adapter.capabilities.interactiveApprovals).toBe(false);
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

  it("defaults to 80x24 when the caller names no size", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" });
    const session = await adapter.start({ cwd: "/work", args: {} });
    expect([pty.calls[0]?.cols, pty.calls[0]?.rows]).toEqual([80, 24]);
    await session.stop();
  });

  it("types a GUI turn into the CLI — the fix for a read-only mirror (§3.4)", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" });
    const session = await adapter.start({ cwd: "/work", args: {} });
    await session.send("hello there");
    expect(pty.written()).toBe("hello there\r");
    await session.stop();
  });

  it("interrupts with Ctrl-C, which is what a TUI understands (§4.2)", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" });
    const session = await adapter.start({ cwd: "/work", args: {} });
    await session.interrupt?.();
    expect(pty.written()).toBe("\u0003");
    await session.stop();
  });

  it("refuses a structured approval, saying where the prompt actually is (§8.1)", async () => {
    const pty = fakePty();
    const adapter = new ClaudePtyAdapter({ spawnPty: pty.spawnPty, resolveExecutable: () => "/bin/claude" });
    const session = await adapter.start({ cwd: "/work", args: {} });
    await expect(session.respondPermission("r-1", "allow", "once")).rejects.toThrow(/answers approvals in the terminal/);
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
