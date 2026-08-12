import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withoutConptyConsoleNoise } from "./conpty-noise.js";

/**
 * The filter around node-pty's ConPTY console-list helper.
 *
 * Reproduced before it was fixed: spawning `cmd.exe` under a PTY and calling `kill()` printed
 * `Error: AttachConsole failed` with a stack rooted in
 * `node-pty/lib/conpty_console_list_agent.js:13` onto this process's stderr. It is a *forked child*
 * writing to an inherited fd, so nothing inside this process can intercept it after the fork — only
 * at the fork.
 *
 * These tests drive the patch with a fake `fork` rather than a real PTY, because what has to hold is
 * the filtering policy: the right stream is captured, the known report is dropped, everything else is
 * forwarded, and the patch does not outlive the call.
 */

const HELPER = "C:/x/node_modules/node-pty/lib/conpty_console_list_agent";

const REAL_REPORT = [
  "C:\\x\\node_modules\\node-pty\\lib\\conpty_console_list_agent.js:13",
  "var consoleProcessList = getConsoleProcessList(shellPid);",
  "                         ^",
  "",
  "Error: AttachConsole failed",
  "    at Object.<anonymous> (C:\\x\\node_modules\\node-pty\\lib\\conpty_console_list_agent.js:13:26)",
  "",
].join("\n");

interface FakeChild extends EventEmitter {
  stderr: PassThrough;
}

/** A `fork` stand-in that hands back a child whose stderr the test drives. */
function fakeFork(): { spy: (...args: never[]) => unknown; children: { options: unknown; child: FakeChild }[] } {
  const children: { options: unknown; child: FakeChild }[] = [];
  const spy = vi.fn((_modulePath: unknown, _args?: unknown, options?: unknown) => {
    const child = new EventEmitter() as FakeChild;
    child.stderr = new PassThrough();
    children.push({ options, child });
    return child;
  });
  return { spy: spy as unknown as (...args: never[]) => unknown, children };
}

/**
 * The filter decides on `close`, not per chunk — a report arrives in several writes and judging the
 * first would forward the stack of a message whose first line identified it. So the assertion has to
 * wait for the stream to finish, and a test that did not would pass for the wrong reason.
 */
async function settle(): Promise<void> {
  await new Promise((resolve) => { setImmediate(resolve); });
  await new Promise((resolve) => { setImmediate(resolve); });
}

function withFakeFork<T>(spy: unknown, run: () => T): T {
  const patchable = childProcess as unknown as { fork: unknown };
  const original = patchable.fork;
  patchable.fork = spy;
  try {
    return run();
  } finally {
    patchable.fork = original;
  }
}

/** Capture `process.stderr.write` for the duration of one call. */
function captureStderr(): { written: () => string; restore: () => void } {
  const chunks: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  return { written: () => chunks.join(""), restore: () => { process.stderr.write = original; } };
}

const isWin32 = process.platform === "win32";

describe("withoutConptyConsoleNoise", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("returns what the wrapped call returns, and restores fork afterwards", () => {
    const before = childProcess.fork;
    expect(withoutConptyConsoleNoise(() => "killed")).toBe("killed");
    expect(childProcess.fork).toBe(before);
    // ...including when the wrapped call throws, or a failing kill would leave the patch installed
    // for the rest of the process — the one way this could ever observe an unrelated fork.
    expect(() => withoutConptyConsoleNoise(() => { throw new Error("kill failed"); })).toThrow("kill failed");
    expect(childProcess.fork).toBe(before);
  });

  it.skipIf(!isWin32)("drops the AttachConsole report instead of letting it reach stderr", async () => {
    const { spy, children } = fakeFork();
    const captured = captureStderr();
    try {
      withFakeFork(spy, () => {
        withoutConptyConsoleNoise(() => { (childProcess.fork as unknown as typeof spy)(HELPER as never, ["4242"] as never); });
      });
      const entry = children[0];
      expect(entry).toBeDefined();
      // stderr is piped rather than inherited, and the IPC channel the helper answers on is kept.
      expect((entry?.options as { stdio: unknown[] }).stdio).toEqual(["ignore", "ignore", "pipe", "ipc"]);
      entry?.child.stderr.end(REAL_REPORT);
      await settle();
      expect(captured.written()).toBe("");
    } finally {
      captured.restore();
    }
  });

  it.skipIf(!isWin32)("forwards anything else the helper says, verbatim and with its stack", async () => {
    // The property that makes this a filter rather than a silencer: a helper that fails some other
    // way — a missing addon, a load error — still reaches the log.
    const other = "Error: Cannot find module 'conpty_console_list'\n    at Module._resolveFilename\n";
    const { spy, children } = fakeFork();
    const captured = captureStderr();
    try {
      withFakeFork(spy, () => {
        withoutConptyConsoleNoise(() => { (childProcess.fork as unknown as typeof spy)(HELPER as never, ["4242"] as never); });
      });
      children[0]?.child.stderr.end(other);
      await settle();
      expect(captured.written()).toBe(other);
    } finally {
      captured.restore();
    }
  });

  it.skipIf(!isWin32)("matches on the helper as well as the message, so a lookalike elsewhere still prints", async () => {
    // Anchored on both halves: `AttachConsole failed` from anything that is not this helper is a
    // report about something else and is not ours to drop.
    const lookalike = "Error: AttachConsole failed\n    at somewhere/else.js:1:1\n";
    const { spy, children } = fakeFork();
    const captured = captureStderr();
    try {
      withFakeFork(spy, () => {
        withoutConptyConsoleNoise(() => { (childProcess.fork as unknown as typeof spy)(HELPER as never, ["4242"] as never); });
      });
      children[0]?.child.stderr.end(lookalike);
      await settle();
      expect(captured.written()).toBe(lookalike);
    } finally {
      captured.restore();
    }
  });

  it.skipIf(!isWin32)("forwards the whole stream when the report is not all of it", async () => {
    // Checking only that the two strings appear *somewhere* would discard a warning or a loader
    // diagnostic the helper printed before it threw — real output, lost because it shared a pipe
    // with noise. Forwarded unedited rather than with the report stripped out: once the capture
    // contains something unexplained, the noise is context.
    const mixed = `(node:1) Warning: something the helper wanted us to know\n${REAL_REPORT}`;
    const { spy, children } = fakeFork();
    const captured = captureStderr();
    try {
      withFakeFork(spy, () => {
        withoutConptyConsoleNoise(() => { (childProcess.fork as unknown as typeof spy)(HELPER as never, ["4242"] as never); });
      });
      children[0]?.child.stderr.end(mixed);
      await settle();
      expect(captured.written()).toBe(mixed);
    } finally {
      captured.restore();
    }
  });

  it.skipIf(!isWin32)("does not stack when nested, so a real error is never printed twice", async () => {
    // Unreachable from today's callers — each wraps one synchronous `child.kill()` — but a nested
    // call would otherwise record the outer wrapper as its `original`, put two close handlers on one
    // stream, and forward every genuine diagnostic twice.
    const other = "Error: Cannot find module 'conpty_console_list'\n";
    const { spy, children } = fakeFork();
    const captured = captureStderr();
    try {
      withFakeFork(spy, () => {
        withoutConptyConsoleNoise(() => {
          withoutConptyConsoleNoise(() => {
            (childProcess.fork as unknown as typeof spy)(HELPER as never, ["4242"] as never);
          });
        });
      });
      expect(children).toHaveLength(1);
      children[0]?.child.stderr.end(other);
      await settle();
      expect(captured.written()).toBe(other);
    } finally {
      captured.restore();
    }
  });

  it.skipIf(!isWin32)("leaves every other fork exactly as it was", () => {
    const { spy, children } = fakeFork();
    withFakeFork(spy, () => {
      withoutConptyConsoleNoise(() => {
        (childProcess.fork as unknown as typeof spy)("./some/other/worker.js" as never, ["arg"] as never);
      });
    });
    expect(spy).toHaveBeenCalledWith("./some/other/worker.js", ["arg"]);
    // No stdio was imposed: the caller's own options reached `fork` untouched.
    expect(children[0]?.options).toBeUndefined();
  });
});
