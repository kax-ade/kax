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
  /**
   * Escape hatch for CLI flags this layer has not modelled, appended verbatim.
   *
   * Appended **last**, which is what makes it dangerous as well as useful: a `--resume` in here
   * lands after the `--session-id` below and wins, silently pointing the CLI at a different
   * conversation. The identity flags are therefore reserved and refused *upstream*, by the daemon,
   * for every caller — see `RESERVED_CLI_FLAGS` in `@cadre/protocol`. Nothing is filtered here: an
   * adapter that quietly dropped arguments would make the process disagree with the request, and
   * this array's whole contract is that it is passed through untouched.
   */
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

/**
 * Environment variables removed from the child's inherited environment.
 *
 * `CLAUDE_CODE_CHILD_SESSION=1` is the marker Claude Code sets for processes it spawns inside one of
 * its own sessions, and a CLI that sees it **turns transcript saving off** — measured, from a live
 * wrapper launch: the TUI came up with *"Transcript saving is off — inherited
 * CLAUDE_CODE_CHILD_SESSION marker · restart with CLAUDE_CODE_FORCE_SESSION_PERSISTENCE"* on its
 * status line. In `pty` mode the transcript is not a nice-to-have, it is the **only** structure
 * channel there is (§3.1, invariant I4), so inheriting that marker silently costs every chat view its
 * entire event stream while the terminal looks perfectly healthy.
 *
 * The daemon inherits its own environment from whoever started it, so this is not a hypothetical: a
 * developer who runs `cadre up` from inside a Claude Code session hands the marker to every session
 * they subsequently wrap.
 *
 * Removed rather than answered with `CLAUDE_CODE_FORCE_SESSION_PERSISTENCE`: the marker is simply
 * false here — a daemon-owned interactive CLI is not a subprocess turn of another session — and
 * overriding the consequence would also override a user who set the force flag off deliberately.
 *
 * Deliberately *not* stripped: `CLAUDE_CODE_SESSION_ID`, which names the launching session. It is
 * equally untrue for the child, but nothing observed depends on it, and a list of "variables that
 * look wrong" is a list that grows without evidence.
 */
export const STRIPPED_CHILD_ENV = ["CLAUDE_CODE_CHILD_SESSION"] as const;

/** The child's environment: the daemon's, minus the markers above, plus the binding's overrides. */
export function ptyChildEnv(
  base: NodeJS.ProcessEnv,
  overrides: Record<string, string> | undefined,
): Record<string, string | undefined> {
  // Merged over the daemon's own, exactly as the SDK adapter does: handing the child a bare
  // `{ ANTHROPIC_BASE_URL }` would strip PATH and its credentials.
  const env: Record<string, string | undefined> = { ...base, ...(overrides ?? {}) };
  // Compared case-insensitively, because Windows environment names are: a `{...process.env}` spread
  // produces a plain object carrying whatever case the environment block happened to use, so an
  // exact-match delete would leave `Claude_Code_Child_Session` in place — and the child would read it
  // back under the canonical name and disable its transcript anyway.
  //
  // Deleted, not set to `undefined`: node-pty builds the child's block from the object's own keys, so
  // a key present with an undefined value can still reach the child as an empty string — which is
  // still "set" as far as a `process.env.X !== undefined` check is concerned.
  const stripped = new Set<string>(STRIPPED_CHILD_ENV.map((name) => name.toLowerCase()));
  for (const name of Object.keys(env)) {
    if (stripped.has(name.toLowerCase())) delete env[name];
  }
  return env;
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
      env: ptyChildEnv(process.env, opts.env),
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
