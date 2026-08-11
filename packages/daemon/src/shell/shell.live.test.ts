import { describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DaemonEventMsg, ShellErrorMsg, ShellOpenedMsg } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import { ShellManager } from "./manager.js";

/**
 * **A real shell, in a real PTY.**
 *
 * Everything in `manager.test.ts` runs against a `ShellHandle` stand-in, which is right for
 * authorization — that is arithmetic over identities and roles — and wrong for the three claims that
 * are only true if an operating system agrees:
 *
 * - a command typed into this thing runs and its output comes back;
 * - a resize reaches the child, so a program can see the new width;
 * - **closing it kills the descendants**, not just the shell. A fake PTY cannot fail that way, so a
 *   fake PTY cannot be evidence for it.
 *
 * **What this file does and does not prove about the tree kill, measured rather than assumed.**
 * Mutating `spawnShell.close` to do nothing at all fails the third test below, so "closing reaps the
 * descendants" is genuinely under test here. Mutating away only `killProcessTree` — leaving
 * node-pty's own `kill` — still passes **on win32**, because `windowsPtyAgent.kill` walks
 * `getConsoleProcessList` and kills every process on the pseudoconsole. On POSIX it would not:
 * `unixTerminal.kill` calls `process.kill(this.pid, …)`, which signals the shell and nothing under
 * it. So the explicit process-group kill is load-bearing on POSIX and belt-and-braces here, and the
 * evidence for the POSIX half is the unit assertion in `adapter/src/pty/shell.test.ts` that the
 * *group* is what gets signalled — not this file, on this machine.
 *
 * Unlike the live *adapter* test this is not gated on an env var: it costs no API call and needs
 * nothing on PATH but the platform's own shell and `node`, which is running this file.
 */

const OPEN_TIMEOUT_MS = 20_000;

function connection(): {
  ctx: ReplyContext;
  events: DaemonEventMsg[];
  text(): string;
  errors(): ShellErrorMsg[];
} {
  const events: DaemonEventMsg[] = [];
  const ctx: ReplyContext = {
    connectionId: "ws-live",
    identity: { userId: "u-live", name: "live" },
    local: true,
    reply: (event) => events.push(event),
  };
  return {
    ctx,
    events,
    // Snapshot and output are one stream: a snapshot is a byte prefix chosen to reproduce a screen,
    // and the deltas follow it, so reading them in arrival order is what a terminal does.
    text: () => events
      .filter((e) => e.type === "shell.output" || e.type === "shell.snapshot")
      .map((e) => Buffer.from((e as { dataB64: string }).dataB64, "base64").toString("utf8"))
      .join(""),
    errors: () => events.filter((e): e is ShellErrorMsg => e.type === "shell.error"),
  };
}

async function waitFor(check: () => boolean, ms = OPEN_TIMEOUT_MS): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > ms) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** `\r` is what a terminal sends for Return; `\n` alone leaves `cmd.exe` waiting. */
const ENTER = "\r";
const line = (text: string): string => Buffer.from(text + ENTER, "utf8").toString("base64");

describe("a real shell terminal", () => {
  it("runs a command and gives the output back, resizes, and closes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadre-shell-"));
    const manager = new ShellManager({ roleFor: () => "owner", isElevated: () => false, defaultCwd: () => dir });
    const c = connection();
    try {
      manager.handle({ type: "shell.open", requestId: "r-1", cwd: dir, cols: 100, rows: 30 }, c.ctx);
      const opened = c.events.find((e) => e.type === "shell.opened") as ShellOpenedMsg | undefined;
      expect(c.errors().map((e) => e.message)).toEqual([]);
      expect(opened, "the shell did not start").toBeDefined();
      const terminalId = opened!.terminal.terminalId;
      const target = { kind: "shell", terminalId } as const;
      expect(opened!.terminal).toMatchObject({ cwd: dir, cols: 100, rows: 30 });

      manager.handle({ type: "shell.attach", target }, c.ctx);
      // A marker the *echo* of the command line cannot contain, which `echo hello` would not be: a
      // terminal echoes what is typed, so a literal string appears on screen whether or not anything
      // ran. The joined form exists only if a program computed it. The quoting works unchanged in
      // `cmd.exe` and in a POSIX shell.
      manager.handle({ type: "shell.input", target, dataB64: line(`node -e "console.log('CADRE' + 'SHELL' + 'OK')"`) }, c.ctx);
      await waitFor(() => c.text().includes("CADRESHELLOK"));

      // A resize the child can observe: `mode con` on Windows and `stty size` elsewhere read the
      // terminal's own geometry, which only changes if the resize reached the pty.
      manager.handle({ type: "shell.resize", target, cols: 132, rows: 43 }, c.ctx);
      const before = c.events.length;
      manager.handle({
        type: "shell.input",
        target,
        dataB64: line(process.platform === "win32" ? "mode con" : "stty size"),
      }, c.ctx);
      await waitFor(() => {
        const seen = c.events.slice(before)
          .filter((e) => e.type === "shell.output")
          .map((e) => Buffer.from((e as { dataB64: string }).dataB64, "base64").toString("utf8"))
          .join("");
        return process.platform === "win32" ? /Columns:\s*132/.test(seen) : /43 132/.test(seen);
      });

      manager.handle({ type: "shell.close", target }, c.ctx);
      expect(manager.count).toBe(0);
    } finally {
      await manager.stopAll();
      // Windows holds a directory that is a live process's cwd, and the shell has only just been
      // signalled. A temp directory that outlives the run is not a test failure.
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // left for the OS to sweep
      }
    }
  }, 60_000);

  it("takes its descendants with it when it closes", async () => {
    // The claim a fake PTY cannot make. A `node` started from the shell is a *grandchild* of the pty
    // process, which is exactly the population node-pty's own kill leaves running.
    const manager = new ShellManager({ roleFor: () => "owner", isElevated: () => false, defaultCwd: () => process.cwd() });
    const c = connection();
    let childPid = 0;
    try {
      manager.handle({ type: "shell.open", requestId: "r-1" }, c.ctx);
      const opened = c.events.find((e) => e.type === "shell.opened") as ShellOpenedMsg | undefined;
      expect(opened, c.errors().map((e) => e.message).join("; ")).toBeDefined();
      const target = { kind: "shell", terminalId: opened!.terminal.terminalId } as const;
      manager.handle({ type: "shell.attach", target }, c.ctx);

      // Prints its own pid and then refuses to exit. Same quoting in `cmd.exe` and in a POSIX shell.
      const program = `node -e "console.log('CHILD' + 'PID=' + process.pid); setInterval(function () {}, 1000)"`;
      manager.handle({ type: "shell.input", target, dataB64: line(program) }, c.ctx);
      await waitFor(() => /CHILDPID=(\d+)/.test(c.text()), 40_000);
      childPid = Number(/CHILDPID=(\d+)/.exec(c.text())![1]);
      expect(childPid).toBeGreaterThan(0);
      expect(alive(childPid), "the descendant should be running before the close").toBe(true);

      manager.handle({ type: "shell.close", target }, c.ctx);
      await waitFor(() => !alive(childPid), 20_000);
      expect(alive(childPid), "a descendant outlived shell.close").toBe(false);
    } finally {
      await manager.stopAll();
      // Belt and braces: a failed assertion above must not leave a `node` running for a minute.
      if (childPid > 0 && alive(childPid)) {
        try { process.kill(childPid, "SIGKILL"); } catch { /* already gone */ }
      }
    }
  }, 90_000);

  it("dies with the daemon", async () => {
    const manager = new ShellManager({ roleFor: () => "owner", isElevated: () => false, defaultCwd: () => process.cwd() });
    const c = connection();
    manager.handle({ type: "shell.open" }, c.ctx);
    const opened = c.events.find((e) => e.type === "shell.opened") as ShellOpenedMsg | undefined;
    expect(opened, c.errors().map((e) => e.message).join("; ")).toBeDefined();
    await manager.stopAll();
    expect(manager.count).toBe(0);
    expect(c.events.some((e) => e.type === "shell.closed" && e.reason === "daemon-stopping")).toBe(true);
  }, 60_000);
});
