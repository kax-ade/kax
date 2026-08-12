import childProcess from "node:child_process";

/**
 * Keep node-pty's ConPTY console-list helper from writing `Error: AttachConsole failed` onto this
 * process's stderr, **without silencing a stream**.
 *
 * ## What actually happens
 *
 * `WindowsPtyAgent.kill` asks which processes are attached to the pseudoconsole before it tears the
 * console down, and that question can only be answered from a process with no console of its own — so
 * node-pty `fork`s `conpty_console_list_agent.js` to ask it. `child_process.fork` inherits the
 * parent's stdio by default (`silent: false`), and when the console has already gone the helper's
 * `getConsoleProcessList` throws at module scope. The uncaught error is printed by the *helper's*
 * Node runtime, straight onto the fd it inherited — ours.
 *
 * Reproduced on this repo's `node-pty@1.1.0`: spawn `cmd.exe` under a PTY, `kill()` it, and the exact
 * text above appears on stderr with a stack rooted in `conpty_console_list_agent.js:13`. The PTY is
 * killed either way; the helper's answer is only used to reap stragglers, and node-pty already falls
 * back to the shell pid after a 5 s timeout.
 *
 * ## Why it cannot be filtered anywhere else
 *
 * It is not this process writing, so no console patch, log sink or stream wrapper in `cadred` can see
 * it: a separate process holds the same OS handle. The only interception point is the moment the
 * handle is handed over — i.e. the `fork` call itself.
 *
 * ## What this does, and the two properties that make it safe
 *
 * Replaces `child_process.fork` for the duration of one **synchronous** call, and only for a module
 * path spelled `conpty_console_list_agent`. Everything else forks exactly as before.
 *
 * - **Nothing is swallowed.** The helper's stderr is piped rather than ignored, accumulated, and on
 *   close *forwarded verbatim* to `process.stderr` unless **every line of it** belongs to the known
 *   `AttachConsole failed` report ({@link isKnownNoise}). A helper that fails some other way — a
 *   missing addon, a load error — still reaches the log with its stack, and so does a stream that
 *   merely *contains* the known report alongside something else.
 * - **The window cannot leak.** `run()` is synchronous and node-pty's `fork` call is synchronous
 *   inside it, so no unrelated `fork` in this process can be observed by the patch: JavaScript runs
 *   one turn at a time and the original is restored in a `finally` before the turn ends. That is why
 *   this is a scoped patch and not an install-once shim.
 *
 * Win32-only, because the helper is: on every other platform this is a straight call.
 */

/**
 * The report to drop, matched on **both** halves and over the **whole** capture.
 *
 * Two conditions, and the second is the one that keeps this a filter rather than a mute:
 *
 * - the capture must name `AttachConsole failed` **and** the helper module, so a coincidentally
 *   similar error raised anywhere else is still printed;
 * - **every non-blank line must belong to that report.** Checking only that the two strings appear
 *   somewhere would drop a stream in which the helper had also printed a warning or a loader
 *   diagnostic *before* it threw — real output, discarded because it shared a pipe with noise.
 *
 * When a line is not attributable the **whole capture is forwarded, unedited** — the noise included.
 * Editing a stream would leave the reader with a message whose stack had been removed by something
 * they cannot see, and once the capture contains something unexplained the noise is context rather
 * than clutter.
 *
 * A stricter match (the exact stack) would rot on the next node-pty release and start printing the
 * noise again, which is the cheapest way for this to fail — so the attribution is deliberately by
 * line shape and nothing more.
 */
const ATTACH_CONSOLE_MESSAGE = "Error: AttachConsole failed";
const HELPER_MODULE = "conpty_console_list_agent";
/** The Node footer that closes an uncaught-exception report (`Node.js v26.2.0`). */
const NODE_FOOTER = /^Node\.js v\d/;

/**
 * Is this line part of the helper's uncaught-exception report?
 *
 * The shapes a real one has, in order: the `file.js:13` header, the echoed source line, the caret,
 * the `Error:` line, the indented `at …` stack frames, and the Node footer. Indentation covers the
 * caret and the frames together — nothing the helper prints deliberately is indented.
 */
function belongsToReport(line: string): boolean {
  if (line.trim().length === 0) return true;
  if (line.includes(HELPER_MODULE)) return true;
  if (line.includes("getConsoleProcessList")) return true;
  if (line.trimEnd() === ATTACH_CONSOLE_MESSAGE) return true;
  if (/^\s/.test(line)) return true;
  return NODE_FOOTER.test(line);
}

function isKnownNoise(text: string): boolean {
  if (!text.includes(ATTACH_CONSOLE_MESSAGE) || !text.includes(HELPER_MODULE)) return false;
  return text.split("\n").every(belongsToReport);
}

type ForkFn = typeof childProcess.fork;

/**
 * True while the patch is installed.
 *
 * Nesting is not reachable from the two callers (`PtyHandle.kill`, `ShellHandle.close`, both of which
 * wrap one synchronous `child.kill()`), but without this a nested call would record the *outer*
 * wrapper as its `original` — so a matching fork would pass through two wrappers, attach two close
 * handlers to one stream, and print any real diagnostic twice. A boolean makes the property
 * structural instead of a fact about today's call sites.
 */
let patchInstalled = false;

/**
 * Run `fn` with the console-list helper's stderr filtered. Returns whatever `fn` returns.
 *
 * `fn` **must be synchronous** — see the window argument above. Callers are `PtyHandle.kill` and
 * `ShellHandle.close`, both of which are.
 */
export function withoutConptyConsoleNoise<T>(fn: () => T): T {
  if (process.platform !== "win32" || patchInstalled) return fn();
  const patchable = childProcess as { fork: ForkFn };
  const original = patchable.fork;
  patchInstalled = true;
  patchable.fork = function forkFilteringConsoleListNoise(
    this: unknown,
    modulePath: string | URL,
    ...rest: unknown[]
  ) {
    if (typeof modulePath !== "string" || !modulePath.includes(HELPER_MODULE)) {
      return (original as (...args: unknown[]) => ReturnType<ForkFn>).call(this, modulePath, ...rest);
    }
    // node-pty calls `fork(path, [pid])` with no options. The IPC channel is required — the helper
    // answers with `process.send` — and stdout is unused, so only stderr is taken.
    const args = Array.isArray(rest[0]) ? (rest[0] as readonly string[]) : [];
    const options = (typeof rest[0] === "object" && !Array.isArray(rest[0]) ? rest[0] : rest[1]) as
      Record<string, unknown> | undefined;
    const child = original.call(childProcess, modulePath, [...args], {
      ...(options ?? {}),
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let captured = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => { captured += chunk; });
    // On close rather than per chunk: the report arrives in several writes, and deciding per chunk
    // would forward the stack of a message whose first line identified it as the known one.
    child.stderr?.on("close", () => {
      if (captured.length > 0 && !isKnownNoise(captured)) process.stderr.write(captured);
    });
    // A pipe that errors must not take the daemon down; there is nothing to report about a helper
    // whose stderr we could not read that its exit does not already say.
    child.stderr?.on("error", () => {});
    return child;
  } as ForkFn;
  try {
    return fn();
  } finally {
    patchable.fork = original;
    patchInstalled = false;
  }
}
