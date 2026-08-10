import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ClaudePtyAdapter } from "./adapter.js";
import { loadNodePty, PtyUnavailableError, setNodePtyForTest, spawnPty } from "./node-pty.js";

/**
 * A **real** pseudoterminal, not a fake (design §8.3 calls `node-pty` the one real packaging risk in
 * P2, so the round trip has to be exercised against the addon).
 *
 * The child is this test's own Node binary running a script written to a temp directory rather than
 * a shell: `cmd.exe` and `/bin/sh` disagree about prompts, echo and argument quoting, and node-pty
 * builds a Windows command line from an argv array, so a `-e` program would be re-quoted per
 * platform. A script file removes every one of those variables while still being a genuine child
 * process on the other side of a real PTY.
 */

const CHILD = `
process.stdout.write("READY\\r\\n");
process.stdin.on("data", (chunk) => {
  const text = chunk.toString("utf8");
  if (text.includes("q")) { process.exit(7); }
  process.stdout.write("SAW:" + JSON.stringify(text) + "\\r\\n");
});
`;

function childScript(): string {
  const dir = mkdtempSync(join(tmpdir(), "cadre-pty-live-"));
  const path = join(dir, "child.mjs");
  writeFileSync(path, CHILD);
  return path;
}

const settle = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

async function waitFor(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for PTY output");
    await settle(50);
  }
}

describe("a real PTY", () => {
  it("loads the addon on this platform", () => {
    expect(typeof loadNodePty().spawn).toBe("function");
  });

  it("spawns, echoes bytes back, and exits with the child's code", async () => {
    const handle = spawnPty({
      file: process.execPath,
      args: [childScript()],
      cwd: process.cwd(),
      cols: 100,
      rows: 30,
    });
    let output = "";
    let allBytes = true;
    handle.channel.onData((chunk) => {
      // The channel's declared type, checked against the real addon on this platform: node-pty hands
      // a string on win32 whatever `encoding: null` says, and the whole byte pipeline below assumes
      // otherwise.
      allBytes = allBytes && chunk instanceof Uint8Array;
      output += Buffer.from(chunk).toString("utf8");
    });
    let exit: { exitCode: number } | undefined;
    handle.onExit((event) => { exit = event; });

    expect(handle.channel.pid).toBeGreaterThan(0);
    // The size the PTY actually allocated, which is what every viewer letterboxes against (§7.3).
    expect([handle.channel.cols, handle.channel.rows]).toEqual([100, 30]);

    await waitFor(() => output.includes("READY"));
    expect(allBytes).toBe(true);
    // With the carriage return: a PTY's input side starts in line mode, so bytes without one sit in
    // the terminal's own line buffer and never reach the child. That is a property of the terminal,
    // not of this channel, and it is why `send()` appends one.
    handle.channel.write(new Uint8Array(Buffer.from("ping\r", "utf8")));
    await waitFor(() => output.includes("SAW:"));
    expect(output).toContain("ping");

    handle.channel.write(new Uint8Array(Buffer.from("q\r", "utf8")));
    await waitFor(() => exit !== undefined);
    expect(exit?.exitCode).toBe(7);
    handle.kill();
  }, 40_000);

  it("refuses a resize: the operation §7.3 rejected is not on the surface", async () => {
    const handle = spawnPty({
      file: process.execPath, args: [childScript()], cwd: process.cwd(), cols: 81, rows: 25,
    });
    try {
      // node-pty's own IPty *can* resize. Exposing it would make one viewer's pane drag reflow every
      // other viewer's screen, which is exactly what §7.3 forbids — so the channel does not carry it,
      // and the size stays what the binding was created with.
      const surface = handle.channel as unknown as Record<string, unknown>;
      expect(surface.resize).toBeUndefined();
      expect(Object.keys(surface).some((key) => /resize/i.test(key))).toBe(false);
      handle.channel.write(new Uint8Array(Buffer.from("x", "utf8")));
      await settle(200);
      expect([handle.channel.cols, handle.channel.rows]).toEqual([81, 25]);
    } finally {
      handle.kill();
    }
  }, 40_000);

  // The second-kill assertion is a guarantee the daemon relies on (stopping an already-ended session
  // is the normal path) but it is not falsifiable on win32, where node-pty's own `kill` tolerates a
  // dead PTY. It bites on platforms whose `kill` raises for a reaped pid.
  it("kills the child, and a second kill is not an error", async () => {
    const handle = spawnPty({
      file: process.execPath, args: [childScript()], cwd: process.cwd(), cols: 80, rows: 24,
    });
    let output = "";
    handle.channel.onData((chunk) => { output += Buffer.from(chunk).toString("utf8"); });
    let exited = false;
    handle.onExit(() => { exited = true; });
    await waitFor(() => output.includes("READY"));
    handle.kill();
    await waitFor(() => exited);
    expect(() => handle.kill()).not.toThrow();
  }, 40_000);

  it("drives the pty adapter end to end, through the AgentSession surface", async () => {
    // The same path the daemon takes: adapter.start -> a real PTY -> bytes on the channel.
    const adapter = new ClaudePtyAdapter({ resolveExecutable: () => process.execPath });
    const session = await adapter.start({
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
      args: { pathToClaudeCodeExecutable: process.execPath, cliArgs: [childScript()] },
    });
    let output = "";
    session.pty?.onData((chunk) => { output += Buffer.from(chunk).toString("utf8"); });
    await waitFor(() => output.includes("READY"));
    await session.send("hello");
    await waitFor(() => output.includes("SAW:"));
    expect(output).toContain("hello");
    // Ctrl-C reaches the child as a byte, which is what a TUI understands (§4.2).
    await session.interrupt?.();
    await session.stop();
  }, 40_000);

  it("stops delivering while paused and picks up again on resume", async () => {
    // The backpressure the daemon's fan-out depends on, against the real addon rather than a fake: a
    // subscriber that has fallen behind is answered by pausing the PTY, so the child blocks instead of
    // the daemon buffering bytes it can never ask for again.
    const dir = mkdtempSync(join(tmpdir(), "cadre-pty-chatty-"));
    const script = join(dir, "chatty.mjs");
    // Exits on input rather than needing a kill: node-pty's win32 `kill` forks
    // `conpty_console_list_agent.js` with inherited stdio, and that helper's `AttachConsole failed`
    // exit has been seen to escape as the whole vitest run's exit code. Letting the child leave on
    // its own keeps this test from adding another chance of that.
    writeFileSync(
      script,
      'setInterval(() => { process.stdout.write("TICK\\r\\n"); }, 10);\n'
      + 'process.stdin.on("data", () => process.exit(0));\n',
    );
    const handle = spawnPty({
      file: process.execPath, args: [script], cwd: process.cwd(), cols: 80, rows: 24,
    });
    let exited = false;
    handle.onExit(() => { exited = true; });
    try {
      let ticks = 0;
      handle.channel.onData((chunk) => { ticks += Buffer.from(chunk).toString("utf8").split("TICK").length - 1; });
      await waitFor(() => ticks > 2);
      expect(typeof handle.channel.pause).toBe("function");
      handle.channel.pause?.();
      const atPause = ticks;
      await settle(300); // ~30 ticks' worth of output the child would have produced
      expect(ticks).toBe(atPause);
      handle.channel.resume?.();
      await waitFor(() => ticks > atPause);
      expect(ticks).toBeGreaterThan(atPause);
    } finally {
      handle.channel.write(new Uint8Array(Buffer.from("q\r", "utf8")));
      await waitFor(() => exited);
      handle.kill(); // a no-op once it has exited, which is the point
    }
  }, 40_000);

  it("delivers bytes even where node-pty ignores `encoding: null` and hands back a string", () => {
    // win32: `windowsPtyAgent` calls `setEncoding('utf8')` on its output socket unconditionally, so the
    // byte channel is handed a `string` there whatever the spawn options say. A string has no
    // `byteLength`, so every consumer downstream degrades silently — the daemon's ring accounts each
    // chunk as NaN and therefore never evicts, its escape-sequence scan runs zero iterations, and
    // base64-encoding it throws on `undefined.buffer`.
    let emit: ((chunk: Buffer | string) => void) | undefined;
    setNodePtyForTest({
      spawn: () => ({
        pid: 1, cols: 80, rows: 24,
        onData: (listener: (chunk: Buffer | string) => void) => { emit = listener; return { dispose() {} }; },
        onExit: () => ({ dispose() {} }),
        write() {},
        kill() {},
      }),
    });
    try {
      const handle = spawnPty({ file: "x", args: [], cwd: ".", cols: 80, rows: 24 });
      const seen: Uint8Array[] = [];
      handle.channel.onData((chunk) => { seen.push(chunk); });
      emit?.("héllo[2J");
      emit?.(Buffer.from([0x01, 0x02]));
      expect(seen.every((chunk) => chunk instanceof Uint8Array)).toBe(true);
      expect(seen.map((chunk) => chunk.byteLength)).toEqual([Buffer.byteLength("héllo[2J", "utf8"), 2]);
      expect(Buffer.from(seen[0] as Uint8Array).toString("utf8")).toBe("héllo[2J");
      expect([...(seen[1] as Uint8Array)]).toEqual([1, 2]);
    } finally {
      setNodePtyForTest(undefined);
    }
  });

  it("omits pause and resume for a process that has neither, rather than throwing from a pressure check", () => {
    // The daemon calls these from a periodic check while it believes the channel is paused. A channel
    // that advertised a method its process does not have would turn a backpressure decision into an
    // exception inside a timer.
    setNodePtyForTest({
      spawn: () => ({
        pid: 1, cols: 80, rows: 24,
        onData: () => ({ dispose() {} }),
        onExit: () => ({ dispose() {} }),
        write() {},
        kill() {},
      }),
    });
    try {
      const handle = spawnPty({ file: "x", args: [], cwd: ".", cols: 80, rows: 24 });
      expect(handle.channel.pause).toBeUndefined();
      expect(handle.channel.resume).toBeUndefined();
    } finally {
      setNodePtyForTest(undefined);
    }
  });

  it("names the fix when the addon cannot be loaded — a Linux install with no toolchain", () => {
    // node-pty ships prebuilds for darwin and win32 only; elsewhere it is compiled at install time
    // and a machine without a toolchain has none. That must read as "this installation has no
    // terminal mode", not as a broken daemon.
    setNodePtyForTest(undefined);
    try {
      expect(() => loadNodePty(() => { throw new Error("Cannot find module 'node-pty'"); }))
        .toThrow(PtyUnavailableError);
      expect(() => loadNodePty(() => { throw new Error("Cannot find module 'node-pty'"); }))
        .toThrow(/pty mode requires node-pty.*sdk-mode binding/s);
    } finally {
      setNodePtyForTest(undefined);
    }
  });
});
