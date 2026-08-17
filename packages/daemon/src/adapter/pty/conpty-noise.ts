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
 * ## Two reasons it printed on CI anyway
 *
 * The report kept appearing on every windows CI run with this filter in place, and it took two
 * separate defects to explain it. Both are fixed here, and **either one alone still prints**: the
 * fork has to be intercepted (below), *and* the capture has to be recognised once Node has
 * coloured it (see {@link plain}).
 *
 * ## Why the filter is installed once and left on
 *
 * It used to wrap one **synchronous** call — `child.kill()` — on the argument that node-pty forks
 * inside it, so the patch could be removed again before the turn ended and could never observe an
 * unrelated fork. **That argument is wrong on a PTY that has not produced output yet**, and the
 * gap is exactly where the noise came from:
 *
 * ```js
 * // node-pty 1.1.0, windowsTerminal.js
 * WindowsTerminal.prototype.kill = function (signal) {
 *   this._deferNoArgs(function () { … this._agent.kill(); });   // queued unless `_isReady`
 * };
 * ```
 *
 * `_isReady` only becomes true on the pseudoconsole's **first data event**. A terminal closed
 * before then — a `shell.open` the user abandons, a test's `afterEach`, `stopAll()` on a daemon
 * shutting down seconds after it started — has its `kill` queued and run later, from a socket
 * handler, long after any synchronous window has closed. The fork then inherits the real stderr and
 * prints the report.
 *
 * Measured, on this repo's node-pty, spawning `cmd.exe` through `spawnShell`: closing before the
 * first data event printed the report **5 times out of 5**; closing after it printed it **0 times
 * out of 5**. That is also why the deferral bites a loaded CI runner and not a developer's machine —
 * a slow runner reaches `close()` before the shell has echoed anything, and a fast one does not.
 *
 * So the patch goes on when node-pty is loaded and stays on. The property that used to come from the
 * narrow window comes from the **module path** instead, which is the honest guard: everything whose
 * path is not spelled `conpty_console_list_agent` is forwarded to the original `fork` with its own
 * arguments, untouched, and nothing else in this process forks that module.
 *
 * ## What this does, and the property that makes it safe
 *
 * - **Nothing is swallowed.** The helper's stderr is piped rather than ignored, accumulated, and on
 *   close *forwarded verbatim* to `process.stderr` unless **every line of it** belongs to the known
 *   `AttachConsole failed` report ({@link isKnownNoise}). A helper that fails some other way — a
 *   missing addon, a load error — still reaches the log with its stack, and so does a stream that
 *   merely *contains* the known report alongside something else.
 *
 * Win32-only, because the helper is: on every other platform installing this is a no-op.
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
/** SGR sequences, which is all Node's stack colouring emits. */
const ANSI = /\u001B\[[0-9;]*m/g;

/**
 * The capture with its colours removed, **for the decision only** — what gets forwarded is still the
 * bytes the helper wrote.
 *
 * Not cosmetic. Node dims internal stack frames when it thinks the output is a terminal, and
 * `FORCE_COLOR` — which Playwright sets in its workers, and which is therefore set on every one of
 * this repo's windows CI runs — makes it think so even through a pipe. Coloured frames read
 * `ESC[90m    at Module._compile …ESC[39m`, which no longer starts with whitespace, so every
 * frame failed attribution, the capture counted as "not all ours", and the whole report was
 * forwarded. That is why this filter looked correct locally and printed on CI anyway.
 */
function plain(text: string): string {
  return text.replace(ANSI, "");
}

/**
 * Is this line part of the helper's uncaught-exception report?
 *
 * The shapes a real one has, in order: the `file.js:13` header, the echoed source line, the caret,
 * the `Error:` line, the indented `at …` stack frames, and the Node footer. Indentation covers the
 * caret and the frames together — nothing the helper prints deliberately is indented.
 */
function belongsToReport(coloured: string): boolean {
  const line = plain(coloured);
  if (line.trim().length === 0) return true;
  if (line.includes(HELPER_MODULE)) return true;
  if (line.includes("getConsoleProcessList")) return true;
  if (line.trimEnd() === ATTACH_CONSOLE_MESSAGE) return true;
  if (/^\s/.test(line)) return true;
  return NODE_FOOTER.test(line);
}

function isKnownNoise(captured: string): boolean {
  const text = plain(captured);
  if (!text.includes(ATTACH_CONSOLE_MESSAGE) || !text.includes(HELPER_MODULE)) return false;
  return captured.split("\n").every(belongsToReport);
}

type ForkFn = typeof childProcess.fork;

/**
 * The uninstall for the patch currently in place, or `undefined` when there is none.
 *
 * Installing twice would wrap the wrapper: a matching fork would pass through both, attach two close
 * handlers to one stream, and print any genuine diagnostic twice. `loadNodePty` is already
 * idempotent, but this makes the property structural rather than a fact about one caller.
 */
let uninstall: (() => void) | undefined;

/**
 * Install the filter, once, and hand back the uninstall.
 *
 * Called from `loadNodePty` — the single point where node-pty enters this process — and never
 * uninstalled in production: the fork it intercepts happens whenever node-pty gets round to killing
 * a pseudoconsole, which is not necessarily inside any call of ours (see the deferral above). The
 * returned function exists for tests, which have to put `child_process.fork` back.
 *
 * A no-op off win32, and on a second call: the same uninstall comes back both times.
 */
export function filterConptyConsoleNoise(): () => void {
  if (process.platform !== "win32") return () => {};
  if (uninstall !== undefined) return uninstall;
  const patchable = childProcess as { fork: ForkFn };
  const original = patchable.fork;
  const wrapper = function forkFilteringConsoleListNoise(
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
  patchable.fork = wrapper;
  uninstall = () => {
    // Only if ours is still the one installed. Something that patched `fork` after us owns it now,
    // and restoring `original` over the top would silently drop that wrapper — so this becomes a
    // no-op *and leaves the flag set*, because our wrapper really is still in the chain underneath
    // theirs. Clearing it there would let a later install wrap it a second time, which is how a
    // genuine diagnostic gets printed twice.
    if (patchable.fork !== wrapper) return;
    patchable.fork = original;
    uninstall = undefined;
  };
  return uninstall;
}
