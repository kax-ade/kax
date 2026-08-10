import { DEFAULT_PTY_COLS, DEFAULT_PTY_ROWS } from "@cadre/protocol";
import { AsyncEventQueue } from "../internal/queue.js";
import { defaultClaudeExecutableDeps, resolveClaudeExecutable } from "../claude/executable.js";
import { normalizeClaudeTranscriptLine } from "../claude-tail/normalize.js";
import { FileTailer, tailerOptionsFromArgs } from "../mirror/tail.js";
import { spawnPty, type PtyHandle, type SpawnPtyOptions } from "./node-pty.js";
import type { AgentAdapter, AgentSession, NormalizedEvent, PtyChannel, SpawnOptions } from "../types.js";

/**
 * `pty` mode: the real vendor CLI under a daemon-owned PTY (design §3.1).
 *
 * **Not a new subsystem.** It is the mirror subsystem with ownership added — the two channels are
 * exactly the ones §3.1 names:
 *
 * - **PTY bytes** → {@link AgentSession.pty}, a display channel, never the log (invariant I4);
 * - **transcript JSONL tail** → normalized events, through the *same* `claude-tail` normalizer a
 *   read-only mirror uses.
 *
 * What ownership buys is everything §3.4 is about: because `cadred` launched the process it holds
 * the PTY master, so `send()` works, the turn lease can arbitrate every writer, and there is no
 * discovery race — the daemon passes `--session-id` instead of guessing which file appeared.
 *
 * What it costs is §3.2: structured events are turn-granular here, because
 * `--output-format stream-json` requires `--print`, which is mutually exclusive with a TUI. And
 * §8.1: approvals are answered inside the TUI, so `respondPermission` has nothing to answer.
 */

/** The `args` keys this adapter reads. Everything else is ignored rather than passed to the CLI:
 *  `args` is shared with the SDK adapter, and forwarding `forkSession: true` as a bare `--forkSession`
 *  would make the CLI refuse to start over a key that was never meant for it. */
interface PtyArgs {
  /** Fresh session: becomes `--session-id`, so the transcript stem is an id CADRE already knows. */
  sessionId?: string;
  /** Resume in place: becomes `--resume`. Never combined with a fresh `--session-id`. */
  resume?: string;
  /** Only with `resume`. §3.3: a rebind must not fork, so the daemon never sets this. */
  forkSession?: boolean;
  /** The JSONL to tail for structured events. Absent means bytes only — see {@link PtySession}. */
  transcriptPath?: string;
  pathToClaudeCodeExecutable?: string;
  /** Escape hatch for CLI flags this layer has not modelled, appended verbatim. */
  cliArgs?: string[];
  rawUnknownLines?: boolean;
}

function readArgs(args: Record<string, unknown> | undefined): PtyArgs {
  const str = (key: keyof PtyArgs): string | undefined => {
    const value = args?.[key];
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
  return {
    ...(str("sessionId") === undefined ? {} : { sessionId: str("sessionId") }),
    ...(str("resume") === undefined ? {} : { resume: str("resume") }),
    ...(args?.forkSession === true ? { forkSession: true } : {}),
    ...(str("transcriptPath") === undefined ? {} : { transcriptPath: str("transcriptPath") }),
    ...(str("pathToClaudeCodeExecutable") === undefined
      ? {}
      : { pathToClaudeCodeExecutable: str("pathToClaudeCodeExecutable") }),
    ...(Array.isArray(args?.cliArgs) && args.cliArgs.every((a) => typeof a === "string")
      ? { cliArgs: args.cliArgs as string[] }
      : {}),
    ...(args?.rawUnknownLines === true ? { rawUnknownLines: true } : {}),
  };
}

/** The CLI invocation for a binding, so the flag mapping is testable without launching anything. */
export function claudePtyArgv(opts: SpawnOptions): string[] {
  const args = readArgs(opts.args);
  const argv: string[] = [];
  // Resume wins: a rebind carries both the original `sessionId` (from the spawn that created the
  // conversation) and the `resume` the daemon adds, and passing `--session-id` for a session that
  // already exists is what makes the CLI refuse rather than continue.
  if (args.resume !== undefined) {
    argv.push("--resume", args.resume);
    if (args.forkSession === true) argv.push("--fork-session");
  } else if (args.sessionId !== undefined) {
    argv.push("--session-id", args.sessionId);
  }
  if (opts.model !== undefined) argv.push("--model", opts.model);
  if (args.cliArgs !== undefined) argv.push(...args.cliArgs);
  return argv;
}

export interface ClaudePtyDeps {
  /** Test seam. Production resolves the real `claude` and launches a real PTY. */
  spawnPty?: (options: SpawnPtyOptions) => PtyHandle;
  resolveExecutable?: () => string;
}

export class ClaudePtyAdapter implements AgentAdapter {
  readonly id = "claude-pty";
  readonly vendor = "claude" as const;
  /**
   * `mode: "pty"` is the whole registration: it is what makes this a legal rebind destination, and
   * `interactiveApprovals: false` is the honest statement of §8.1 — the TUI owns its own prompt, so
   * there is no `canUseTool` to intercept and no structured `PermissionPrompt` to render.
   */
  readonly capabilities = { interactiveApprovals: false, mode: "pty" as const };

  constructor(private readonly deps: ClaudePtyDeps = {}) {}

  async start(opts: SpawnOptions): Promise<AgentSession> {
    const args = readArgs(opts.args);
    const executable = args.pathToClaudeCodeExecutable
      ?? (this.deps.resolveExecutable ?? (() => resolveClaudeExecutable(defaultClaudeExecutableDeps())))();
    const spawn = this.deps.spawnPty ?? spawnPty;
    const handle = spawn({
      file: executable,
      args: claudePtyArgv(opts),
      cwd: opts.cwd,
      cols: opts.cols ?? DEFAULT_PTY_COLS,
      rows: opts.rows ?? DEFAULT_PTY_ROWS,
      // Merged over the daemon's own, exactly as the SDK adapter does: handing the child a bare
      // `{ ANTHROPIC_BASE_URL }` would strip PATH and its credentials.
      env: { ...process.env, ...(opts.env ?? {}) },
    });
    return new PtySession(handle, args, args.sessionId ?? args.resume);
  }
}

class PtySession implements AgentSession {
  readonly events = new AsyncEventQueue<NormalizedEvent>();
  readonly pty: PtyChannel;
  private readonly tailer: FileTailer | undefined;
  private stopped = false;

  constructor(
    private readonly handle: PtyHandle,
    args: PtyArgs,
    readonly vendorSessionId: string | undefined,
  ) {
    this.pty = handle.channel;
    handle.onExit(({ exitCode }) => {
      // The CLI exiting ends the session, exactly as an SDK query completing does. Said as a status
      // rather than an error even for a non-zero code: a human typing `/exit` in the TUI is the
      // ordinary way a PTY binding ends, and the exit code is what tells the two cases apart.
      //
      // The tailer is stopped here and not only in `stop()`: a session that ends by the CLI exiting is
      // the common case, and nothing guarantees anyone calls `stop()` afterwards — the poll loop would
      // keep reading a file whose writer is gone for as long as the daemon lives.
      this.tailer?.stop();
      this.events.push({ kind: "status", data: { phase: "exited", exitCode } });
      this.events.close();
    });
    if (args.transcriptPath !== undefined) {
      this.tailer = new FileTailer(args.transcriptPath, tailerOptionsFromArgs(args as Record<string, unknown>));
      void this.pump(this.tailer, args.rawUnknownLines === true);
      this.tailer.start();
    } else {
      // Said out loud rather than degraded in silence: without a transcript to tail this binding has
      // a terminal and no normalized log, so a chat view attached to it would look broken with no
      // explanation. The daemon supplies the path for every managed spawn.
      this.events.push({
        kind: "status",
        data: { phase: "running", structured: false, reason: "no transcript path; terminal bytes only" },
      });
    }
  }

  private async pump(tailer: FileTailer, rawUnknownLines: boolean): Promise<void> {
    for await (const line of tailer.lines) {
      for (const event of normalizeClaudeTranscriptLine(line, { rawUnknownLines })) this.events.push(event);
    }
  }

  tailOffset(): number {
    return this.tailer?.offset ?? 0;
  }

  /**
   * A turn from a GUI, typed into the CLI on the user's behalf — §3.4's point, and the reason
   * `ReadOnlySessionError` does not exist here.
   *
   * No echo of our own: §7.2 R2 forbids optimistic rendering in `pty` mode, because the PTY echoes
   * the keystrokes to every terminal view and the CLI later writes the user turn to the transcript,
   * which the tail then normalizes. The daemon enforces that; this method only types.
   */
  async send(text: string): Promise<void> {
    this.pty.write(encode(`${text}\r`));
  }

  async respondPermission(): Promise<void> {
    // §8.1: the approval prompt lives inside the TUI. What is genuinely lost is attribution, not the
    // ability to approve — a client sends the keystroke like any other, through the lease.
    throw new Error("pty mode answers approvals in the terminal; send the keystroke as pty.input");
  }

  /** §4.2's explicit interrupt: for a TUI that is Ctrl-C, not an API call. */
  async interrupt(): Promise<void> {
    this.pty.write(new Uint8Array([0x03]));
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.tailer?.stop();
    this.handle.kill();
    this.events.close();
  }
}

function encode(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "utf8"));
}
