import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { filterConptyConsoleNoise } from "./conpty-noise.js";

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
 * forwarded, and **a fork that happens in a later turn is still covered** — which is the property the
 * first version did not have, and the reason the report survived on CI (see `conpty-noise.ts`).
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

/**
 * Install the filter over a fake `fork`, run `body`, and put everything back.
 *
 * `body` is awaited rather than called: the change under test is precisely that the fork does **not**
 * have to happen inside a synchronous window, so the harness must not impose one.
 */
async function withFilterOver(spy: unknown, body: () => unknown): Promise<void> {
  const patchable = childProcess as unknown as { fork: unknown };
  const original = patchable.fork;
  patchable.fork = spy;
  const uninstall = filterConptyConsoleNoise();
  try {
    await body();
  } finally {
    uninstall();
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

/** `fork` as it stands right now, i.e. through whatever wrapper is installed. */
function forkNow(modulePath: string, args: string[]): void {
  (childProcess.fork as unknown as (path: string, args: string[]) => unknown)(modulePath, args);
}

describe("filterConptyConsoleNoise", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.skipIf(!isWin32)("installs once, and uninstalls back to the original fork", () => {
    const before = childProcess.fork;
    const uninstall = filterConptyConsoleNoise();
    expect(childProcess.fork).not.toBe(before);
    // The same uninstall for a second install: two wrappers over one `fork` would put two close
    // handlers on one stream and print every genuine diagnostic twice.
    expect(filterConptyConsoleNoise()).toBe(uninstall);
    uninstall();
    expect(childProcess.fork).toBe(before);
    // Uninstalling twice is not a way to clobber whatever is installed by then.
    uninstall();
    expect(childProcess.fork).toBe(before);
  });

  it.skipIf(isWin32)("is a no-op off win32, because the helper is win32's", () => {
    const before = childProcess.fork;
    filterConptyConsoleNoise()();
    expect(childProcess.fork).toBe(before);
  });

  it.skipIf(!isWin32)("drops the AttachConsole report instead of letting it reach stderr", async () => {
    const { spy, children } = fakeFork();
    const captured = captureStderr();
    try {
      await withFilterOver(spy, async () => {
        forkNow(HELPER, ["4242"]);
        const entry = children[0];
        expect(entry).toBeDefined();
        // stderr is piped rather than inherited, and the IPC channel the helper answers on is kept.
        expect((entry?.options as { stdio: unknown[] }).stdio).toEqual(["ignore", "ignore", "pipe", "ipc"]);
        entry?.child.stderr.end(REAL_REPORT);
        await settle();
      });
      expect(captured.written()).toBe("");
    } finally {
      captured.restore();
    }
  });

  it.skipIf(!isWin32)("recognises the report after Node has coloured the stack", async () => {
    // The other half of why this printed on CI. Node dims internal stack frames when it believes it
    // is writing to a terminal, and `FORCE_COLOR` - set by Playwright in its workers, so set on
    // every windows CI run here - makes it believe that through a pipe. A dimmed frame starts with
    // an escape rather than with whitespace, so every frame failed attribution, the capture counted
    // as "not all ours", and the whole report was forwarded verbatim.
    const dim = (line: string) => `\u001B[90m${line}\u001B[39m`;
    const coloured = [
      "C:\\x\\node_modules\\node-pty\\lib\\conpty_console_list_agent.js:13",
      "var consoleProcessList = getConsoleProcessList(shellPid);",
      "                         ^",
      "",
      "Error: AttachConsole failed",
      dim("    at Object.<anonymous> (C:\\x\\node_modules\\node-pty\\lib\\conpty_console_list_agent.js:13:26)"),
      dim("    at Module._compile (node:internal/modules/cjs/loader:1873:14)"),
      dim("    at node:internal/main/run_main_module:33:47"),
      "",
      "Node.js v26.2.0",
      "",
    ].join("\r\n");
    const { spy, children } = fakeFork();
    const captured = captureStderr();
    try {
      await withFilterOver(spy, async () => {
        forkNow(HELPER, ["4242"]);
        children[0]?.child.stderr.end(coloured);
        await settle();
      });
      expect(captured.written()).toBe("");
    } finally {
      captured.restore();
    }
  });

  it.skipIf(!isWin32)("covers a fork node-pty defers to a later turn", async () => {
    // The regression. `WindowsTerminal.kill` queues `_agent.kill()` — and the fork inside it — until
    // the pseudoconsole's first data event, so a terminal closed before it has produced any output
    // forks from a socket handler some turns later. The previous filter was scoped to one
    // synchronous call and missed exactly that, which is why the report kept appearing on the
    // windows CI runner and not on a developer's machine.
    const { spy, children } = fakeFork();
    const captured = captureStderr();
    try {
      await withFilterOver(spy, async () => {
        await new Promise((resolve) => { setTimeout(resolve, 0); });
        forkNow(HELPER, ["4242"]);
        children[0]?.child.stderr.end(REAL_REPORT);
        await settle();
      });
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
      await withFilterOver(spy, async () => {
        forkNow(HELPER, ["4242"]);
        children[0]?.child.stderr.end(other);
        await settle();
      });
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
      await withFilterOver(spy, async () => {
        forkNow(HELPER, ["4242"]);
        children[0]?.child.stderr.end(lookalike);
        await settle();
      });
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
      await withFilterOver(spy, async () => {
        forkNow(HELPER, ["4242"]);
        children[0]?.child.stderr.end(mixed);
        await settle();
      });
      expect(captured.written()).toBe(mixed);
    } finally {
      captured.restore();
    }
  });

  it.skipIf(!isWin32)("does not stack when installed twice, so a real error is never printed twice", async () => {
    const other = "Error: Cannot find module 'conpty_console_list'\n";
    const { spy, children } = fakeFork();
    const captured = captureStderr();
    try {
      await withFilterOver(spy, async () => {
        filterConptyConsoleNoise();
        forkNow(HELPER, ["4242"]);
        expect(children).toHaveLength(1);
        children[0]?.child.stderr.end(other);
        await settle();
      });
      expect(captured.written()).toBe(other);
    } finally {
      captured.restore();
    }
  });

  it.skipIf(!isWin32)("leaves every other fork exactly as it was", async () => {
    const { spy, children } = fakeFork();
    await withFilterOver(spy, () => {
      forkNow("./some/other/worker.js", ["arg"]);
    });
    expect(spy).toHaveBeenCalledWith("./some/other/worker.js", ["arg"]);
    // No stdio was imposed: the caller's own options reached `fork` untouched.
    expect(children[0]?.options).toBeUndefined();
  });
});
