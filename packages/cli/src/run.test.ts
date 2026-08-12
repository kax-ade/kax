import { describe, expect, it } from "vitest";
import { AsyncEventQueue } from "@cadre/adapter";
import type { BinaryFrameHeaderMsg, ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import { PTY_OUTPUT_BINARY_TYPE } from "@cadre/protocol";
import type { BinaryFrameMessage, SessionTransport } from "@cadre/transport";
import {
  describeOutcome, EXIT_DAEMON_GONE, nodeTerminal, runWrapped,
  type TerminalInput, type TerminalOutput, type WrapperTerminal,
} from "./run.js";

const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

/** A transport whose two ends the test drives: what the wrapper sent, and what the daemon says. */
class FakeTransport implements SessionTransport {
  readonly sent: ClientCommandMsg[] = [];
  connected = false;
  closed = false;
  private readonly events = new Set<(e: DaemonEventMsg) => void>();
  private readonly binary = new Set<(f: BinaryFrameMessage) => void>();
  private readonly closes = new Set<(info: { reason?: string }) => void>();

  constructor(private readonly options: { withBinary?: boolean } = {}) {}

  async connect(): Promise<void> { this.connected = true; }
  send(command: ClientCommandMsg): void { this.sent.push(command); }
  onEvent(handler: (e: DaemonEventMsg) => void): () => void {
    this.events.add(handler);
    return () => this.events.delete(handler);
  }
  onClose(handler: (info: { reason?: string }) => void): () => void {
    this.closes.add(handler);
    return () => this.closes.delete(handler);
  }
  async close(): Promise<void> { this.closed = true; }

  onBinary: ((handler: (f: BinaryFrameMessage) => void) => () => void) | undefined;

  emit(event: DaemonEventMsg): void { for (const handler of [...this.events]) handler(event); }
  emitBinary(header: BinaryFrameHeaderMsg, payload: Uint8Array): void {
    for (const handler of [...this.binary]) handler({ header, payload });
  }
  drop(): void { for (const handler of [...this.closes]) handler({ reason: "socket closed" }); }

  /** Only when the test asked for it, so the negotiation branch is observable both ways. */
  enableBinary(): void {
    this.onBinary = (handler) => {
      this.binary.add(handler);
      return () => this.binary.delete(handler);
    };
  }

  commands(type: string): ClientCommandMsg[] { return this.sent.filter((c) => c.type === type); }
}

interface FakeTerminal extends WrapperTerminal {
  keys: AsyncEventQueue<Uint8Array>;
  painted: () => string;
  raw: () => boolean[];
}

function fakeTerminal(size = { cols: 100, rows: 30 }): FakeTerminal {
  const keys = new AsyncEventQueue<Uint8Array>();
  const out: Uint8Array[] = [];
  const raw: boolean[] = [];
  return {
    cols: size.cols,
    rows: size.rows,
    bytes: keys,
    keys,
    write: (data) => { out.push(data); },
    setRaw: (on) => { raw.push(on); },
    painted: () => Buffer.concat(out.map((c) => Buffer.from(c))).toString("utf8"),
    raw: () => raw,
  };
}

/** The daemon's summary for a session, as `session.lifecycle` carries it. */
function lifecycle(
  client: FakeTransport,
  sessionId: string,
  change: "created" | "ended",
  over: { cwd?: string; vendor?: "claude" | "codex"; state?: "dead" | "alive" | "occupied" } = {},
): void {
  client.emit({
    type: "session.lifecycle", sessionId, change,
    summary: {
      sessionId, machineId: "cli", vendor: over.vendor ?? "claude", cwd: over.cwd ?? ".",
      status: change === "ended" ? "ended" : "running",
      startedAt: "T", modifiedAt: "T", lastSeq: -1, state: over.state ?? "alive", name: "n",
    },
  });
}

/**
 * The pair of events a spawn produces, in the daemon's own order.
 *
 * `created` first, and it is not decoration: the wrapper correlates its spawn through that summary,
 * because `session.spawn` has no reply and every event is broadcast to every connection.
 */
function spawned(client: FakeTransport, sessionId = "s-1", cwd = "."): void {
  lifecycle(client, sessionId, "created", { cwd });
  client.emit({
    type: "session.event", sessionId, seq: 0, ts: "T",
    event: { kind: "status", data: { phase: "spawned" } },
  });
}

function exited(client: FakeTransport, exitCode: number, sessionId = "s-1"): void {
  client.emit({
    type: "session.event", sessionId, seq: 1, ts: "T",
    event: { kind: "status", data: { phase: "exited", exitCode } },
  });
}

const settle = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 5); });

async function waitFor(predicate: () => boolean, label = "condition"): Promise<void> {
  for (let tries = 0; tries < 400; tries += 1) {
    if (predicate()) return;
    await settle();
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe("cadre run — the wrapper launch (§3.4)", () => {
  it("spawns a pty binding at this terminal's size, then takes the keyboard and the bytes", async () => {
    const client = new FakeTransport();
    const terminal = fakeTerminal({ cols: 123, rows: 45 });
    const run = runWrapped({
      client, vendor: "claude", cwd: "/work", terminal, userId: "u", name: "U",
      cliArgs: ["--dangerously-skip-permissions"], model: "opus", endpoint: "https://e",
      stderr: () => {},
    });

    await waitFor(() => client.commands("session.spawn").length === 1, "spawn");
    const spawn = client.commands("session.spawn")[0] as Extract<ClientCommandMsg, { type: "session.spawn" }>;
    expect(spawn.vendor).toBe("claude");
    expect(spawn.cwd).toBe("/work");
    // mode drives adapter resolution in the daemon; without it a pty wrapper gets the sdk adapter.
    expect(spawn.args).toMatchObject({
      mode: "pty", cols: 123, rows: 45, model: "opus", endpoint: "https://e",
      cliArgs: ["--dangerously-skip-permissions"],
    });
    // Nothing terminal-shaped before the session exists.
    expect(client.commands("pty.attach")).toHaveLength(0);

    spawned(client, "s-1", "/work");
    await waitFor(() => client.commands("pty.attach").length === 1, "attach");
    // The turn is taken *before* the first keystroke, so a remote viewer cannot grab the keyboard in
    // the window between spawn and the human typing.
    expect(client.sent.map((c) => c.type)).toEqual(
      ["client.hello", "session.spawn", "turn.acquire", "pty.attach"],
    );

    exited(client, 0);
    await run;
    expect(terminal.raw()).toEqual([true, false]);
  });

  it("paints the snapshot and every following chunk into the local terminal", async () => {
    const client = new FakeTransport();
    const terminal = fakeTerminal();
    const run = runWrapped({ client, vendor: "claude", cwd: ".", terminal, userId: "u", name: "U", stderr: () => {} });
    await waitFor(() => client.commands("session.spawn").length === 1);
    spawned(client);
    await waitFor(() => client.commands("pty.attach").length === 1);

    client.emit({ type: "pty.snapshot", sessionId: "s-1", cols: 100, rows: 30, seq: 3, dataB64: b64("SCREEN"), truncated: false });
    client.emit({ type: "pty.output", sessionId: "s-1", seq: 4, dataB64: b64("-more") });
    await waitFor(() => terminal.painted() === "SCREEN-more", "paint");

    exited(client, 0);
    await run;
  });

  it("renders terminal bytes from a binary frame, and asks for them only when it can receive them", async () => {
    const text = new FakeTransport();
    const textTerminal = fakeTerminal();
    const textRun = runWrapped({ client: text, vendor: "claude", cwd: ".", terminal: textTerminal, userId: "u", name: "U", stderr: () => {} });
    await waitFor(() => text.commands("session.spawn").length === 1);
    spawned(text);
    await waitFor(() => text.commands("pty.attach").length === 1);
    expect(text.commands("pty.attach")[0]).toMatchObject({ binary: false });
    exited(text, 0);
    await textRun;

    const client = new FakeTransport();
    client.enableBinary();
    const terminal = fakeTerminal();
    const run = runWrapped({ client, vendor: "claude", cwd: ".", terminal, userId: "u", name: "U", stderr: () => {} });
    await waitFor(() => client.commands("session.spawn").length === 1);
    spawned(client);
    await waitFor(() => client.commands("pty.attach").length === 1);
    expect(client.commands("pty.attach")[0]).toMatchObject({ binary: true });

    client.emitBinary(
      { type: PTY_OUTPUT_BINARY_TYPE, requestId: "pty:s-1", sessionId: "s-1" },
      new Uint8Array(Buffer.from("RAW", "utf8")),
    );
    // A frame of some other kind on the same channel is not screen content.
    client.emitBinary({ type: "fs.readFile.chunk", requestId: "r-9" }, new Uint8Array(Buffer.from("NOPE", "utf8")));
    await waitFor(() => terminal.painted() === "RAW", "binary paint");

    exited(client, 0);
    await run;
  });

  it("forwards keystrokes as base64 pty.input, and splits a paste too large for one frame", async () => {
    const client = new FakeTransport();
    const terminal = fakeTerminal();
    const run = runWrapped({ client, vendor: "claude", cwd: ".", terminal, userId: "u", name: "U", stderr: () => {} });
    await waitFor(() => client.commands("session.spawn").length === 1);
    spawned(client);
    await waitFor(() => client.commands("pty.attach").length === 1);

    terminal.keys.push(new Uint8Array([0x03]));
    terminal.keys.push(new Uint8Array(Buffer.from("hi\r", "utf8")));
    await waitFor(() => client.commands("pty.input").length === 2, "keystrokes");
    const inputs = client.commands("pty.input") as Extract<ClientCommandMsg, { type: "pty.input" }>[];
    expect(inputs.map((c) => Buffer.from(c.dataB64, "base64").toString("latin1"))).toEqual(["", "hi\r"]);

    // 80 KiB of base64 would be refused by PtyInput's own cap, so a big paste has to arrive as
    // several frames rather than one that never reaches the process. The payload is *reconstructed*
    // and compared, not merely counted: equal-length frames in the wrong order, or with bytes
    // substituted, would satisfy a length assertion and corrupt the paste.
    const paste = new Uint8Array(70 * 1024);
    for (let at = 0; at < paste.length; at += 1) paste[at] = at % 251;
    terminal.keys.push(paste);
    await waitFor(() => client.commands("pty.input").length >= 4, "split paste");
    const split = (client.commands("pty.input") as Extract<ClientCommandMsg, { type: "pty.input" }>[]).slice(2);
    expect(split.every((c) => c.dataB64.length <= 64 * 1024)).toBe(true);
    expect(new Uint8Array(Buffer.concat(split.map((c) => Buffer.from(c.dataB64, "base64"))))).toEqual(paste);

    exited(client, 0);
    await run;
  });

  it("drops keystrokes that arrive before the session exists rather than replaying them into a TUI", async () => {
    const client = new FakeTransport();
    const terminal = fakeTerminal();
    const run = runWrapped({ client, vendor: "claude", cwd: ".", terminal, userId: "u", name: "U", stderr: () => {} });
    await waitFor(() => client.commands("session.spawn").length === 1);
    terminal.keys.push(new Uint8Array(Buffer.from("early\r", "utf8")));
    await settle();
    expect(client.commands("pty.input")).toHaveLength(0);

    spawned(client);
    await waitFor(() => client.commands("pty.attach").length === 1);
    await settle();
    // Not buffered and flushed: a TUI has not drawn its prompt yet, so replaying them would type
    // into whatever it shows first.
    expect(client.commands("pty.input")).toHaveLength(0);

    exited(client, 0);
    await run;
  });

  it("exits with the wrapped CLI's own code", async () => {
    const client = new FakeTransport();
    const run = runWrapped({ client, vendor: "claude", cwd: ".", terminal: fakeTerminal(), userId: "u", name: "U", stderr: () => {} });
    await waitFor(() => client.commands("session.spawn").length === 1);
    spawned(client);
    exited(client, 7);
    expect(await run).toEqual({ end: "exited", sessionId: "s-1", exitCode: 7 });
    expect(describeOutcome({ end: "exited", sessionId: "s-1", exitCode: 7 })).toEqual({ exitCode: 7 });
  });

  it("ends when the daemon retires the session for a reason that is not an exit", async () => {
    const client = new FakeTransport();
    const run = runWrapped({ client, vendor: "claude", cwd: ".", terminal: fakeTerminal(), userId: "u", name: "U", stderr: () => {} });
    await waitFor(() => client.commands("session.spawn").length === 1);
    spawned(client);
    await waitFor(() => client.commands("pty.attach").length === 1);
    lifecycle(client, "s-1", "ended");
    expect(await run).toMatchObject({ end: "exited", sessionId: "s-1" });
  });

  it("Ctrl-] detaches: the session stays live, the byte never reaches the agent, the lease is handed back", async () => {
    const client = new FakeTransport();
    const terminal = fakeTerminal();
    const run = runWrapped({ client, vendor: "claude", cwd: ".", terminal, userId: "u", name: "U", stderr: () => {} });
    await waitFor(() => client.commands("session.spawn").length === 1);
    spawned(client);
    await waitFor(() => client.commands("pty.attach").length === 1);

    // 0x1d is a legal byte *inside* pasted content, so a chunk that merely contains one is forwarded
    // whole. Detaching on it would drop the byte and everything after it — a paste truncated at an
    // arbitrary point, with the terminal gone and no explanation.
    terminal.keys.push(new Uint8Array([0x61, 0x1d, 0x62]));
    await waitFor(() => client.commands("pty.input").length === 1, "the paste");
    // Only the byte on its own — which is how a keypress arrives — detaches.
    terminal.keys.push(new Uint8Array([0x1d]));
    const outcome = await run;
    expect(outcome).toEqual({ end: "detached", sessionId: "s-1" });
    const forwarded = (client.commands("pty.input") as Extract<ClientCommandMsg, { type: "pty.input" }>[])
      .map((c) => Buffer.from(c.dataB64, "base64").toString("latin1")).join("");
    expect(forwarded).toBe("ab");
    // Nothing that would end the session, and nothing that would leave the keyboard locked for the
    // viewers that remain.
    expect(client.sent.map((c) => c.type)).toContain("turn.release");
    expect(client.sent.map((c) => c.type)).toContain("pty.detach");
    expect(client.sent.map((c) => c.type)).not.toContain("session.stop");
    expect(describeOutcome(outcome).exitCode).toBe(0);
    expect(describeOutcome(outcome).message).toContain("cadre attach s-1");
  });

  it("ignores a spawn that is not the one it asked for, and the exit of a session that is not its own", async () => {
    // Every daemon event is broadcast to every connection, and `session.spawn` has no reply and no
    // request id — so a desktop client or another `cadre spawn` starting a session at the same moment
    // would otherwise have this wrapper attach its terminal to a process it did not launch.
    const client = new FakeTransport();
    const terminal = fakeTerminal();
    const run = runWrapped({ client, vendor: "claude", cwd: "/mine", terminal, userId: "u", name: "U", stderr: () => {} });
    await waitFor(() => client.commands("session.spawn").length === 1);

    // Somebody else's session, in another directory: created, spawned, and exited — none of it ours.
    spawned(client, "theirs", "/theirs");
    exited(client, 3, "theirs");
    await settle();
    expect(client.commands("pty.attach")).toHaveLength(0);

    // A discovered mirror in our own cwd is not a spawn either.
    lifecycle(client, "mirror", "created", { cwd: "/mine", state: "occupied" as const });
    client.emit({
      type: "session.event", sessionId: "mirror", seq: 0, ts: "T",
      event: { kind: "status", data: { phase: "spawned" } },
    });
    await settle();
    expect(client.commands("pty.attach")).toHaveLength(0);

    spawned(client, "ours", "/mine");
    await waitFor(() => client.commands("pty.attach").length === 1, "our attach");
    expect(client.commands("pty.attach")[0]).toMatchObject({ sessionId: "ours" });

    // And an unrelated session exiting does not end this terminal.
    exited(client, 9, "theirs");
    await settle();
    exited(client, 0, "ours");
    expect(await run).toEqual({ end: "exited", sessionId: "ours", exitCode: 0 });
  });

  it("says who has the keyboard when the lease is contested, instead of dropping keystrokes silently", async () => {
    // `turn.acquire` is a request the daemon can refuse; it answers by re-announcing the holder.
    const client = new FakeTransport();
    const errors: string[] = [];
    const run = runWrapped({
      client, vendor: "claude", cwd: ".", terminal: fakeTerminal(), userId: "u", name: "U",
      stderr: (l) => errors.push(l),
    });
    await waitFor(() => client.commands("session.spawn").length === 1);
    spawned(client);
    await waitFor(() => client.commands("pty.attach").length === 1);

    client.emit({ type: "turn", sessionId: "s-1", holder: { userId: "other", name: "Dana" }, expiresAt: "T" });
    await waitFor(() => errors.length === 1, "the contested-lease line");
    expect(errors[0]).toContain("Dana holds the keyboard");
    // Our own hold is not news, and neither is a free keyboard.
    client.emit({ type: "turn", sessionId: "s-1", holder: { userId: "u", name: "U" }, expiresAt: "T" });
    client.emit({ type: "turn", sessionId: "s-1", holder: null, expiresAt: null });
    await settle();
    expect(errors).toHaveLength(1);

    exited(client, 0);
    await run;
  });

  it("does not let a failing cleanup replace the outcome, or escape as a rejection", async () => {
    // The commonest way to reach cleanup is the connection having already died, so a transport that
    // throws on a closed send would otherwise turn "the daemon went away, exit 75" into an exception
    // out of `main`.
    const client = new FakeTransport();
    const terminal = fakeTerminal();
    const run = runWrapped({ client, vendor: "claude", cwd: ".", terminal, userId: "u", name: "U", stderr: () => {} });
    await waitFor(() => client.commands("session.spawn").length === 1);
    spawned(client);
    await waitFor(() => client.commands("pty.attach").length === 1);

    client.send = () => { throw new Error("WebSocket is not open"); };
    client.close = async () => { throw new Error("close after error"); };
    terminal.setRaw = () => { throw new Error("stdin is gone"); };
    client.drop();
    expect(await run).toEqual({ end: "daemon-gone", sessionId: "s-1" });
  });

  it("treats the local terminal closing as a detach, not as an end", async () => {
    const client = new FakeTransport();
    const terminal = fakeTerminal();
    const run = runWrapped({ client, vendor: "claude", cwd: ".", terminal, userId: "u", name: "U", stderr: () => {} });
    await waitFor(() => client.commands("session.spawn").length === 1);
    spawned(client);
    await waitFor(() => client.commands("pty.attach").length === 1);
    terminal.keys.close();
    expect(await run).toEqual({ end: "detached", sessionId: "s-1" });
  });

  it("ends with a reason when the terminal closes before the session ever starts", async () => {
    // Returning without an outcome here left the wrapper waiting forever for a terminal that no
    // longer existed — and then attaching to the session anyway when `spawned` finally arrived.
    const client = new FakeTransport();
    const terminal = fakeTerminal();
    const run = runWrapped({ client, vendor: "claude", cwd: ".", terminal, userId: "u", name: "U", stderr: () => {} });
    await waitFor(() => client.commands("session.spawn").length === 1);
    terminal.keys.close();
    const outcome = await run;
    expect(outcome).toEqual({ end: "failed", message: "the terminal closed before the session started" });
    spawned(client);
    await settle();
    expect(client.commands("pty.attach")).toHaveLength(0);
  });

  it("closes the byte source on the way out, so a suspended read cannot outlive the wrapper", async () => {
    // A `for await` still suspended when an exit settles the outcome keeps the iterator and its
    // listeners alive, and for a host whose terminal source outlives one attachment it swallows the
    // first keystroke of the next one.
    let returned = 0;
    const client = new FakeTransport();
    const terminal: WrapperTerminal = {
      cols: 80, rows: 24,
      write: () => {},
      bytes: {
        [Symbol.asyncIterator]: () => ({
          next: () => new Promise<IteratorResult<Uint8Array>>(() => {}),
          return: async () => { returned += 1; return { done: true, value: undefined }; },
        }),
      },
    };
    const run = runWrapped({ client, vendor: "claude", cwd: ".", terminal, userId: "u", name: "U", stderr: () => {} });
    await waitFor(() => client.commands("session.spawn").length === 1);
    spawned(client);
    await waitFor(() => client.commands("pty.attach").length === 1);
    exited(client, 0);
    await run;
    expect(returned).toBe(1);
  });

  it("reports the daemon going away as its own outcome, with the lifetime rule in the message", async () => {
    const client = new FakeTransport();
    const run = runWrapped({ client, vendor: "claude", cwd: ".", terminal: fakeTerminal(), userId: "u", name: "U", stderr: () => {} });
    await waitFor(() => client.commands("session.spawn").length === 1);
    spawned(client);
    await waitFor(() => client.commands("pty.attach").length === 1);
    client.drop();
    const outcome = await run;
    expect(outcome).toEqual({ end: "daemon-gone", sessionId: "s-1" });
    const described = describeOutcome(outcome);
    expect(described.exitCode).toBe(EXIT_DAEMON_GONE);
    // The decision, stated where the user meets it: the CLI did not survive the daemon.
    expect(described.message).toContain("went with it");
  });

  it("fails fast when the spawn is refused, instead of waiting for a terminal that will never exist", async () => {
    const client = new FakeTransport();
    const run = runWrapped({ client, vendor: "claude", cwd: ".", terminal: fakeTerminal(), userId: "u", name: "U", stderr: () => {} });
    await waitFor(() => client.commands("session.spawn").length === 1);
    client.emit({
      type: "session.event", sessionId: "s-1", seq: -1, ts: "T",
      event: { kind: "error", data: { message: "no adapter for vendor claude in mode pty (this daemon has: sdk)" } },
    });
    const outcome = await run;
    expect(outcome).toEqual({ end: "failed", message: "no adapter for vendor claude in mode pty (this daemon has: sdk)" });
    expect(describeOutcome(outcome).exitCode).toBe(1);
    expect(client.closed).toBe(true);
  });

  it("reports a refusal that arrives mid-session on stderr without ending the terminal", async () => {
    const client = new FakeTransport();
    const errors: string[] = [];
    const terminal = fakeTerminal();
    const run = runWrapped({ client, vendor: "claude", cwd: ".", terminal, userId: "u", name: "U", stderr: (l) => errors.push(l) });
    await waitFor(() => client.commands("session.spawn").length === 1);
    spawned(client);
    await waitFor(() => client.commands("pty.attach").length === 1);
    client.emit({
      type: "session.event", sessionId: "s-1", seq: -1, ts: "T",
      event: { kind: "error", data: { message: "U holds the turn; acquire it before writing to this session" } },
    });
    await waitFor(() => errors.length === 1, "stderr line");
    expect(errors[0]).toContain("holds the turn");
    exited(client, 0);
    expect(await run).toMatchObject({ end: "exited" });
  });

  it("builds a terminal only from a real TTY, and lets go of stdin when it leaves raw mode", async () => {
    const calls: string[] = [];
    const written: Uint8Array[] = [];
    const stdin: TerminalInput = {
      isTTY: true,
      setRawMode: (raw) => calls.push(`raw:${raw}`),
      resume: () => calls.push("resume"),
      pause: () => calls.push("pause"),
      unref: () => calls.push("unref"),
      async *[Symbol.asyncIterator]() {
        // A Buffer, as a real stdin yields, and a byte that is not valid UTF-8 on its own: the
        // channel must carry it unchanged rather than decode it.
        yield Buffer.from([0x1b, 0x5b, 0x41, 0xc3]);
      },
    };
    const stdout: TerminalOutput = { isTTY: true, columns: 137, rows: 41, write: (d) => written.push(d) };

    const terminal = nodeTerminal(stdin, stdout);
    expect(terminal).toBeDefined();
    expect([terminal?.cols, terminal?.rows]).toEqual([137, 41]);

    terminal?.setRaw?.(true);
    // `unref()` is what makes `cadre run` exit at all: measured, a pending async iterator over a TTY
    // stdin keeps the event loop alive after `pause()`, so the command hung forever once the wrapped
    // CLI had exited. It must come before the pause, and there must be no `destroy()` — that would
    // tear stdin down for whatever runs next in the process.
    terminal?.setRaw?.(false);
    expect(calls).toEqual(["raw:true", "resume", "raw:false", "unref", "pause"]);

    const chunks: Uint8Array[] = [];
    for await (const chunk of terminal?.bytes ?? []) chunks.push(chunk);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toBeInstanceOf(Uint8Array);
    expect([...(chunks[0] ?? [])]).toEqual([0x1b, 0x5b, 0x41, 0xc3]);

    terminal?.write(new Uint8Array([1, 2]));
    expect(written).toEqual([new Uint8Array([1, 2])]);

    // Either end not a TTY means no terminal: there is no size to create the binding at (§7.3) and
    // no raw mode, and `cadre run` refuses rather than attaching one it cannot drive.
    expect(nodeTerminal({ ...stdin, isTTY: false }, stdout)).toBeUndefined();
    expect(nodeTerminal(stdin, { ...stdout, isTTY: undefined })).toBeUndefined();
    // A TTY that does not report a size still gets the VT100 default rather than NaN.
    expect(nodeTerminal(stdin, { isTTY: true, write: () => {} })).toMatchObject({ cols: 80, rows: 24 });
  });

  it("restores the terminal even when connect throws", async () => {
    const terminal = fakeTerminal();
    const client = new FakeTransport();
    client.connect = async () => { throw new Error("ECONNREFUSED 127.0.0.1:7878"); };
    const outcome = await runWrapped({
      client, vendor: "claude", cwd: ".", terminal, userId: "u", name: "U", stderr: () => {},
    });
    expect(outcome).toEqual({ end: "failed", message: "ECONNREFUSED 127.0.0.1:7878" });
    expect(terminal.raw()).toEqual([true, false]);
  });
});

describe("cadre run correlates its own spawn (§3.4)", () => {
  const spawnOf = (client: FakeTransport): Extract<ClientCommandMsg, { type: "session.spawn" }> =>
    client.commands("session.spawn")[0] as Extract<ClientCommandMsg, { type: "session.spawn" }>;

  it("sends a requestId, and adopts only the session the daemon stamps with it", async () => {
    // Two wrappers in the same cwd at the same instant is the case vendor+cwd matching cannot
    // separate: it would have this one attach its terminal to a process it did not launch and type
    // into it. Here the *other* wrapper's session arrives first, with the other request's id.
    const client = new FakeTransport();
    const run = runWrapped({
      client, vendor: "claude", cwd: "/work", terminal: fakeTerminal(), userId: "u", name: "U", stderr: () => {},
    });
    await waitFor(() => client.commands("session.spawn").length === 1, "spawn");
    const ours = spawnOf(client).requestId;
    expect(ours).toBeDefined();

    client.emit({
      type: "session.lifecycle", sessionId: "s-theirs", change: "created", requestId: "someone-else",
      summary: {
        sessionId: "s-theirs", machineId: "cli", vendor: "claude", cwd: "/work", status: "running",
        startedAt: "T", modifiedAt: "T", lastSeq: -1, state: "alive" as const, name: "n",
      },
    });
    client.emit({
      type: "session.event", sessionId: "s-theirs", seq: 0, ts: "T",
      event: { kind: "status", data: { phase: "spawned" } },
    });
    await settle();
    // Same vendor, same cwd, same instant — and not adopted, because the id says whose it is.
    expect(client.commands("pty.attach")).toHaveLength(0);

    client.emit({
      type: "session.lifecycle", sessionId: "s-ours", change: "created", requestId: ours as string,
      summary: {
        sessionId: "s-ours", machineId: "cli", vendor: "claude", cwd: "/work", status: "running",
        startedAt: "T", modifiedAt: "T", lastSeq: -1, state: "alive" as const, name: "n",
      },
    });
    client.emit({
      type: "session.event", sessionId: "s-ours", seq: 0, ts: "T",
      event: { kind: "status", data: { phase: "spawned" } },
    });
    await waitFor(() => client.commands("pty.attach").length === 1, "attach to our own session");
    expect(client.commands("pty.attach")[0]).toMatchObject({ sessionId: "s-ours" });
    exited(client, 0, "s-ours");
    expect(await run).toMatchObject({ end: "exited", sessionId: "s-ours" });
  });

  it("ignores a refusal that answers somebody else's spawn, instead of dying on it", async () => {
    // Before the correlation this was fatal-by-default: a pre-session refusal was stamped with an id
    // the daemon minted and never told anyone, so a colleague's failed spawn on the same broadcast
    // channel killed this terminal. The wrapper must now survive it and still start.
    const client = new FakeTransport();
    const run = runWrapped({
      client, vendor: "claude", cwd: "/work", terminal: fakeTerminal(), userId: "u", name: "U", stderr: () => {},
    });
    await waitFor(() => client.commands("session.spawn").length === 1, "spawn");
    const ours = spawnOf(client).requestId as string;

    client.emit({
      type: "session.event", sessionId: "s-stranger", seq: -1, ts: "T", requestId: "someone-else",
      event: { kind: "error", data: { message: "--resume is reserved by the daemon and cannot be passed in args.cliArgs" } },
    });
    await settle();

    client.emit({
      type: "session.lifecycle", sessionId: "s-ours", change: "created", requestId: ours,
      summary: {
        sessionId: "s-ours", machineId: "cli", vendor: "claude", cwd: "/work", status: "running",
        startedAt: "T", modifiedAt: "T", lastSeq: -1, state: "alive" as const, name: "n",
      },
    });
    client.emit({
      type: "session.event", sessionId: "s-ours", seq: 0, ts: "T",
      event: { kind: "status", data: { phase: "spawned" } },
    });
    await waitFor(() => client.commands("pty.attach").length === 1, "attach after the stranger's refusal");
    exited(client, 0, "s-ours");
    expect(await run).toMatchObject({ end: "exited", sessionId: "s-ours" });
  });

  it("still fails fast on a refusal stamped with its own requestId", async () => {
    const client = new FakeTransport();
    const run = runWrapped({
      client, vendor: "claude", cwd: "/work", terminal: fakeTerminal(), userId: "u", name: "U", stderr: () => {},
    });
    await waitFor(() => client.commands("session.spawn").length === 1, "spawn");
    client.emit({
      type: "session.event", sessionId: "s-minted", seq: -1, ts: "T",
      requestId: spawnOf(client).requestId as string,
      event: { kind: "error", data: { message: "--from-pr is reserved by the daemon" } },
    });
    expect(await run).toEqual({ end: "failed", message: "--from-pr is reserved by the daemon" });
  });

  it("falls back to vendor+cwd matching against a daemon that echoes nothing", async () => {
    // A wrapper that attached to nothing against an older daemon would be a regression, not a
    // safety improvement: the heuristic stays underneath the id.
    const client = new FakeTransport();
    const run = runWrapped({
      client, vendor: "claude", cwd: "/work", terminal: fakeTerminal(), userId: "u", name: "U", stderr: () => {},
    });
    await waitFor(() => client.commands("session.spawn").length === 1, "spawn");
    spawned(client, "s-1", "/work");
    await waitFor(() => client.commands("pty.attach").length === 1, "attach via the fallback");
    exited(client, 0);
    expect(await run).toMatchObject({ end: "exited", sessionId: "s-1" });
  });
});
