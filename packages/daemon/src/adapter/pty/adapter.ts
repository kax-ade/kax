import { DEFAULT_PTY_COLS, DEFAULT_PTY_ROWS } from "@cadre/protocol";
import { AsyncEventQueue } from "../internal/queue.js";
import { claudeAvailability } from "../availability.js";
import { defaultClaudeExecutableDeps, resolveClaudeExecutable } from "../claude/executable.js";
import { normalizeClaudeTranscriptLine } from "../claude-tail/normalize.js";
import { FileTailer, tailerOptionsFromArgs, type FileTailerOptions } from "../mirror/tail.js";
import { spawnPty, type PtyHandle, type SpawnPtyOptions } from "./node-pty.js";
import { PtyApprovalGate } from "./approval-gate.js";
import { SessionApprovals } from "./session-approvals.js";
import {
  DEFAULT_APPROVAL_DEADLINE_MS, DEFAULT_HOOK_TIMEOUT_S, DEFAULT_SHIM_DEADLINE_MS,
  MIN_DEADLINE_MARGIN_MS, approvalHookSettings, type ApprovalHookSettings,
} from "./approval-hook.js";
import type {
  AgentAdapter, AgentSession, ApprovalDecider, NormalizedEvent, PtyChannel, SpawnOptions,
} from "../types.js";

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
  /**
   * Whether this session's tool calls are gated on a CADRE approval (`remote`, the default) or run
   * under the CLI's own rules (`off`).
   *
   * `off` is the behaviour every `pty` session had before remote approvals existed, and it is kept
   * reachable rather than removed because the default now has a cost: with no viewer attached and no
   * `ContactChannel` configured, the first matched tool call blocks for the gate's deadline and is
   * then refused. An unattended terminal session that is meant to run on its own wants `off`; a
   * session a colleague is watching wants the default.
   */
  approvals?: "remote" | "off";
  /**
   * Which tool names are gated, as a regex the CLI matches. Defaults to
   * {@link DEFAULT_APPROVAL_MATCHER}; a caller that wants every call reviewed passes `".*"`.
   */
  approvalMatcher?: string;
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
    ...(args?.approvals === "off" || args?.approvals === "remote" ? { approvals: args.approvals } : {}),
    ...(str("approvalMatcher") === undefined ? {} : { approvalMatcher: str("approvalMatcher") }),
  };
}

/**
 * The CLI invocation for a binding, so the flag mapping is testable without launching anything.
 *
 * `settings` is appended **after** `cliArgs`, and that ordering is a security property rather than a
 * style. `cliArgs` is the caller's verbatim escape hatch; a `--settings` in it that landed after
 * CADRE's would replace the approval hook with the caller's own file and silently un-gate every tool
 * call. `--settings` is refused upstream for the same reason (`RESERVED_CLI_FLAGS` in
 * `@cadre/protocol`) — this is the second lock on the same door, because the reservation lives in a
 * different package and a caller reaching this function directly bypasses it.
 */
export function claudePtyArgv(opts: SpawnOptions, settings?: ApprovalHookSettings): string[] {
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
  if (settings !== undefined) argv.push("--settings", JSON.stringify(settings));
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

/**
 * How long after the text a lone CR is written — and why the CR is a separate write at all.
 *
 * **The defect.** `send()` used to write `${text}\r` as one PTY write. Claude Code's TUI classifies a
 * burst that size as a **paste**, and a CR inside a paste is a newline in its editor, not a submit.
 * Measured against `claude` 2.1.218 through this adapter: 40, 56 and 60 characters submit; 64 fails
 * 2/2 and 72 fails 0/3; the same 72 characters split into a text write and a CR 80 ms later submit
 * 3/3. §7.2 R2 forbids an optimistic echo, so the loss was silent — no turn, no error, no draft back.
 *
 * **Why 150 and not 80.** 80 ms is the smallest delay *measured* to work, which makes it the worst
 * possible choice: it is the boundary itself, with no margin for a slower machine, a loaded event
 * loop, or a CLI version that widens its window. The threshold is a heuristic inside somebody else's
 * TUI and may move by version and by platform, so what this number needs is headroom, not precision.
 * 150 ms is a little under twice the measured floor and still under the ~200 ms at which added
 * latency becomes perceptible — and it is paid once per *message*, not per keystroke.
 *
 * **Never assert this number.** A test that pins 150 ms pins a guess about somebody else's parser.
 * Assert the consequence — that the turn submits — against the real CLI (`adapter.live.test.ts`),
 * and inject a shorter delay wherever a fake PTY makes the wait pointless.
 */
export const DEFAULT_SUBMIT_DELAY_MS = 150;

/**
 * How long a binding waits for its transcript to produce a line after a message was typed into it,
 * before saying out loud that the structure channel looks dead.
 *
 * Measured, from a real `claude` 2.1.218 under this adapter: the JSONL does not exist at all before
 * the first turn (24 s of idle TUI, no file), and then appears **within ~450 ms of a submit**, with
 * the normalized `user_message` reaching the tail ~400 ms after that. So 10 s is roughly 25× the
 * observed latency — late enough that a slow disk or a stalled poll cannot trip it, early enough that
 * a reader is told before they give up on an empty chat view.
 *
 * See {@link PtySession} for what makes this free of false positives on a long block.
 */
export const DEFAULT_TRANSCRIPT_SILENCE_MS = 10_000;

/**
 * How many messages may be waiting to be typed into one terminal before a send is refused.
 *
 * Splitting the write made `send()` take time, and anything that takes time can be queued behind
 * itself. Unbounded, a client looping on `session.input` would park every message it ever sent - each
 * one retained as a string, each one still to be typed a fifth of a second later - and the terminal
 * would keep producing turns long after the person stopped. Sixteen is far past any human's backlog
 * and small enough that a runaway client is told within a couple of seconds.
 */
export const MAX_QUEUED_SENDS = 16;

export interface ClaudePtyDeps {
  /** Test seam. Production resolves the real `claude` and launches a real PTY. */
  spawnPty?: (options: SpawnPtyOptions) => PtyHandle;
  resolveExecutable?: () => string;
  /**
   * The gap between the text and the CR that submits it. See {@link DEFAULT_SUBMIT_DELAY_MS}.
   *
   * Injectable because a test driving a fake PTY should not pay a real 150 ms per message, and
   * because the number is a heuristic about a CLI rather than a property of this code — a caller
   * pinned to a build whose paste window moved needs a way to say so without a release here.
   */
  submitDelayMs?: number;
  /** Test seam for the wait above; production sleeps on a timer. */
  sleep?: (ms: number) => Promise<void>;
  /** How long a silent transcript is tolerated after a send. See {@link DEFAULT_TRANSCRIPT_SILENCE_MS}. */
  transcriptSilenceMs?: number;
  /**
   * The loopback endpoint the `PreToolUse` shim asks. Defaults to one gate per adapter instance,
   * started on the first `pty` spawn that wants approvals and stopped when the last one ends.
   */
  approvalGate?: PtyApprovalGate;
  /** How long CADRE waits for a human before refusing. See {@link DEFAULT_APPROVAL_DEADLINE_MS}. */
  approvalDeadlineMs?: number;
  /** How long the shim waits for the gate. Must exceed {@link approvalDeadlineMs}. */
  shimDeadlineMs?: number;
  /** How long the CLI lets the hook run. Seconds, and must exceed {@link shimDeadlineMs}. */
  hookTimeoutSeconds?: number;
  /** The interpreter that runs the shim. Defaults to the one running cadred. */
  execPath?: string;
}

function timerSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    // Unref'd: a pending submit-CR must never be the reason a daemon (or a test runner) refuses to
    // exit. The write is best-effort by then anyway — `stop()` short-circuits it.
    const timer = setTimeout(resolve, ms);
    if (typeof timer === "object" && typeof timer.unref === "function") timer.unref();
  });
}

export class ClaudePtyAdapter implements AgentAdapter {
  readonly id = "claude-pty";
  readonly vendor = "claude" as const;
  /**
   * `mode: "pty"` is the whole registration: it is what makes this a legal rebind destination.
   *
   * `interactiveApprovals` used to be `false` here, and §8.1 was right at the time: the TUI owned its
   * own prompt, so there was no `canUseTool` to intercept. A `PreToolUse` hook restores exactly that
   * interception point — same `tool_use_id`, blocking, honoured against `bypassPermissions` — so the
   * claim is now true. It reverts to `false` for a session spawned with `approvals: "off"`, but a
   * *capability* describes the adapter rather than one binding, and this adapter can.
   */
  readonly capabilities = { interactiveApprovals: true, mode: "pty" as const };
  /**
   * The `claude` probe, once shared with the SDK-driving `ClaudeAdapter`: a terminal binding runs the same executable, so
   * a machine with no Claude Code must stop advertising `claude/pty` for the same reason it stops
   * advertising `claude/sdk`. Registration alone answers "does this build have a PTY adapter"; this
   * answers "is there anything for it to run".
   */
  readonly probe = claudeAvailability;

  /** Lazily created: a daemon that never spawns a gated `pty` session never opens a socket. */
  private readonly gate: PtyApprovalGate;

  constructor(private readonly deps: ClaudePtyDeps = {}) {
    this.gate = deps.approvalGate ?? new PtyApprovalGate();
  }

  async start(opts: SpawnOptions): Promise<AgentSession> {
    const args = readArgs(opts.args);
    const executable = args.pathToClaudeCodeExecutable
      ?? (this.deps.resolveExecutable ?? (() => resolveClaudeExecutable(defaultClaudeExecutableDeps())))();
    const spawn = this.deps.spawnPty ?? spawnPty;
    // Registered *before* the spawn, because the endpoint's URL and token have to be in the child's
    // environment and the hook has to be on its command line — both are fixed once the process
    // exists. `undefined` when this binding is ungated.
    const gated = args.approvals === "off" ? undefined : await this.arm(args);
    let handle: PtyHandle;
    try {
      handle = spawn({
        file: executable,
        args: claudePtyArgv(opts, gated?.settings),
        cwd: opts.cwd,
        cols: opts.cols ?? DEFAULT_PTY_COLS,
        rows: opts.rows ?? DEFAULT_PTY_ROWS,
        env: ptyChildEnv(process.env, { ...(opts.env ?? {}), ...(gated?.env ?? {}) }),
      });
    } catch (err) {
      // The endpoint is open and a token is live for a CLI that does not exist. Nothing will ever
      // retire them — `PtySession.disarm` is the only other caller and there is no session — so a
      // daemon that failed to spawn repeatedly would accumulate valid tokens and keep a listener up
      // for the rest of its life. Found by review; the `spawn` here really can throw (a missing
      // executable, a `node-pty` that will not allocate a PTY).
      if (gated !== undefined) await this.gate.unregister(gated.token);
      throw err;
    }
    return new PtySession(handle, args, args.sessionId ?? args.resume, {
      ...(gated === undefined ? {} : { approvals: gated.approvals, retire: () => this.gate.unregister(gated.token) }),
      submitDelayMs: this.deps.submitDelayMs ?? DEFAULT_SUBMIT_DELAY_MS,
      sleep: this.deps.sleep ?? timerSleep,
      transcriptSilenceMs: this.deps.transcriptSilenceMs ?? DEFAULT_TRANSCRIPT_SILENCE_MS,
      // Read from the **raw** args, not from `readArgs`'s output: `PtyArgs` models only the keys
      // this adapter passes to the CLI, so a `pollMs` or `startOffset` filtered through it was
      // silently dropped and every binding tailed at the 250 ms default from byte 0. Nothing in
      // `cadred` sets them for a pty binding today, which is why it went unnoticed — but the
      // options exist to be settable, and a dependency that ignores what it was told is the same
      // class of silence this file's other checks exist to break.
      tailerOptions: tailerOptionsFromArgs(opts.args),
    });
  }

  /**
   * Open this session's approval endpoint and build the `--settings` that points the CLI at it.
   *
   * The three deadlines are checked here rather than trusted, because getting their *order* wrong is
   * the one configuration mistake that fails open: if the CLI kills the hook before CADRE has
   * refused, the session falls through to its own permission logic and — under `bypassPermissions`,
   * the mode a CADRE terminal most often runs in — runs the tool. A misconfiguration that silently
   * disables a security control is not a thing to discover from a log line.
   */
  private async arm(args: PtyArgs): Promise<{
    approvals: SessionApprovals;
    settings: ApprovalHookSettings;
    env: Record<string, string>;
    token: string;
  }> {
    const deadlineMs = this.deps.approvalDeadlineMs ?? DEFAULT_APPROVAL_DEADLINE_MS;
    const shimMs = this.deps.shimDeadlineMs ?? DEFAULT_SHIM_DEADLINE_MS;
    const hookSeconds = this.deps.hookTimeoutSeconds ?? DEFAULT_HOOK_TIMEOUT_S;
    const hookMs = hookSeconds * 1000;
    const ordered = [deadlineMs, shimMs, hookMs].every((ms) => Number.isFinite(ms) && ms > 0)
      && shimMs - deadlineMs >= MIN_DEADLINE_MARGIN_MS
      && hookMs - shimMs >= MIN_DEADLINE_MARGIN_MS;
    if (!ordered) {
      throw new Error(
        "approval deadlines must be ordered daemon < shim < hook timeout with at least "
        + `${MIN_DEADLINE_MARGIN_MS}ms between each, got ${deadlineMs}ms / ${shimMs}ms / ${hookMs}ms; `
        + "a margin smaller than a node start-up lets the outer timer fire first, and the CLI then "
        + "decides for itself — which under bypassPermissions runs the tool",
      );
    }
    const approvals = new SessionApprovals(args.sessionId ?? args.resume, deadlineMs);
    const { token, env } = await this.gate.register(approvals, shimMs);
    return {
      approvals,
      env,
      token,
      settings: approvalHookSettings({
        execPath: this.deps.execPath ?? process.execPath,
        timeoutSeconds: hookSeconds,
        ...(args.approvalMatcher === undefined ? {} : { matcher: args.approvalMatcher }),
      }),
    };
  }
}

interface PtySessionDeps {
  submitDelayMs: number;
  sleep: (ms: number) => Promise<void>;
  transcriptSilenceMs: number;
  tailerOptions: FileTailerOptions;
  /** Present exactly when this binding's tool calls are gated. */
  approvals?: SessionApprovals;
  /** Hand this session's token back to the gate when it ends. */
  retire?: () => Promise<void>;
}

/**
 * One binding: a PTY to display, and (usually) a transcript to normalize.
 *
 * Two properties of this class are about the *seam* between those channels rather than about either
 * one, and both exist because a chat view that renders nothing looks identical to a broken app:
 *
 * - **A message is typed, then submitted.** See {@link DEFAULT_SUBMIT_DELAY_MS}.
 * - **A transcript that never produces a line is reported.** The static half — no path at all —
 *   was already said out loud below. The *dynamic* half is a path that exists and is never written,
 *   which is what `CLAUDE_CODE_CHILD_SESSION` does (see {@link STRIPPED_CHILD_ENV}): the CLI runs
 *   perfectly and saves nothing, so the terminal looks healthy beside a chat view that stays empty
 *   forever.
 *
 *   The check is armed by a **send**, not by output activity, and that is what keeps it free of false
 *   positives. Output alone is not evidence of anything: a person browsing `/config` in the TUI
 *   produces bytes for as long as they scroll, and no transcript line is due for any of it. A message
 *   CADRE typed *is* evidence — the CLI writes the user turn to the JSONL within ~450 ms of a submit
 *   (measured), so a binding that has typed a message and read nothing at all after
 *   {@link DEFAULT_TRANSCRIPT_SILENCE_MS} is diverging.
 *
 *   And it fires only while **no line has ever been read**. A long block cannot trip it: the user
 *   turn that started the block is itself a line, so by the time the agent has been working for ten
 *   seconds the channel has already proved itself. A message queued *during* a block is covered by
 *   the same clause — the block's own lines arrived long before.
 *
 *   The wording reports what was observed (a send, an elapsed time, whether the terminal is
 *   producing output) rather than a cause: the same silence is produced by a disabled transcript, a
 *   trust dialog swallowing the text, and a CLI wedged before its first write, and naming the wrong
 *   one is worse than naming none. If a line does arrive later, the recovery is said too - a stale
 *   warning with no correction reads as a permanent state.
 */
class PtySession implements AgentSession {
  readonly events = new AsyncEventQueue<NormalizedEvent>();
  readonly pty: PtyChannel;
  private readonly tailer: FileTailer | undefined;
  private stopped = false;
  /** Serializes `send()`, so two messages cannot interleave across the gap before the CR. */
  private writes: Promise<void> = Promise.resolve();
  /** Messages typed or waiting to be typed, so the queue above cannot grow without bound. */
  private queued = 0;
  /** Whether the tail has ever produced a line - the proof that the structure channel works. */
  private sawLine = false;
  /** Bytes the PTY produced since the first send, i.e. "is the CLI responding at all". */
  private bytesSinceSend = 0;
  private silenceTimer: ReturnType<typeof setTimeout> | undefined;
  private warnedSilent = false;
  private transcriptPath: string | undefined;
  private unwatchBytes: (() => void) | undefined;

  constructor(
    private readonly handle: PtyHandle,
    args: PtyArgs,
    readonly vendorSessionId: string | undefined,
    private readonly deps: PtySessionDeps,
  ) {
    this.pty = handle.channel;
    // Before anything can produce a question: a `PreToolUse` hook that fires while this is unset is
    // refused, and the CLI cannot have run a tool this early, but "cannot" is not a thing to rely on
    // in a constructor that also starts a tailer.
    deps.approvals?.attach((event) => this.events.push(event));
    handle.onExit(({ exitCode }) => {
      // The CLI exiting ends the session, exactly as an SDK query completing does. Said as a status
      // rather than an error even for a non-zero code: a human typing `/exit` in the TUI is the
      // ordinary way a PTY binding ends, and the exit code is what tells the two cases apart.
      //
      // The tailer is stopped here and not only in `stop()`: a session that ends by the CLI exiting is
      // the common case, and nothing guarantees anyone calls `stop()` afterwards — the poll loop would
      // keep reading a file whose writer is gone for as long as the daemon lives.
      //
      // **`stopped` is set here too, and that is what makes the split write safe.** A message being
      // typed when the CLI exits has its CR still to come; without this the Return would be written
      // into a dead PTY, every queued message behind it would be typed into the same nothing, and the
      // silence check would be armed for a session that had already ended and closed its stream.
      this.disarm();
      this.events.push({ kind: "status", data: { phase: "exited", exitCode } });
      this.events.close();
    });
    if (args.transcriptPath !== undefined) {
      this.transcriptPath = args.transcriptPath;
      this.tailer = new FileTailer(args.transcriptPath, deps.tailerOptions);
      void this.pump(this.tailer, args.rawUnknownLines === true);
      this.tailer.start();
      // Only while a divergence check could still be pending: counting bytes for the whole life of a
      // healthy binding would subscribe a listener to a TUI's redraws for nothing.
      this.unwatchBytes = this.pty.onData((chunk) => {
        this.bytesSinceSend += chunk.byteLength;
      });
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
      this.noteLine();
      for (const event of normalizeClaudeTranscriptLine(line, { rawUnknownLines })) this.events.push(event);
    }
  }

  /** The structure channel proved itself. Disarms the watchdog, and retracts a warning it emitted. */
  private noteLine(): void {
    if (this.sawLine) return;
    this.sawLine = true;
    this.clearSilenceTimer();
    this.unwatchBytes?.();
    this.unwatchBytes = undefined;
    if (!this.warnedSilent) return;
    this.events.push({
      kind: "status",
      data: {
        phase: "running",
        structured: true,
        reason: `transcript ${this.transcriptPath ?? ""} is being read after all; chat is live from here`,
      },
    });
  }

  /** Arm the divergence check on the first send. See the class comment for why a send and not bytes. */
  private armSilenceCheck(): void {
    if (this.tailer === undefined || this.sawLine || this.warnedSilent || this.silenceTimer !== undefined) return;
    this.bytesSinceSend = 0;
    const timer = setTimeout(() => {
      this.silenceTimer = undefined;
      if (this.stopped || this.sawLine || this.warnedSilent) return;
      this.warnedSilent = true;
      const seconds = Math.round(this.deps.transcriptSilenceMs / 1000);
      const terminal = this.bytesSinceSend > 0
        ? "the terminal is producing output"
        : "the terminal has produced nothing either";
      this.events.push({
        kind: "status",
        data: {
          phase: "running",
          structured: false,
          reason:
            `no transcript lines ${seconds}s after a message was sent (${terminal}); `
            + `chat stays empty while ${this.transcriptPath ?? "the transcript"} is not being written`,
        },
      });
    }, this.deps.transcriptSilenceMs);
    if (typeof timer === "object" && typeof timer.unref === "function") timer.unref();
    this.silenceTimer = timer;
  }

  private clearSilenceTimer(): void {
    if (this.silenceTimer !== undefined) clearTimeout(this.silenceTimer);
    this.silenceTimer = undefined;
  }

  /**
   * Stop writing and stop watching. Shared by `stop()` and by the CLI exiting on its own, because
   * "this PTY takes no more writes" is true of both and only one of them is under anyone's control.
   */
  private disarm(): void {
    this.stopped = true;
    this.tailer?.stop();
    this.clearSilenceTimer();
    this.unwatchBytes?.();
    this.unwatchBytes = undefined;
    // Refuse, rather than leave the shim holding a socket until its own deadline. The CLI whose tool
    // call this was is the process that just died, so the refusal reaches nobody — but a hook from a
    // CLI that somehow outlived us reaches a closed door immediately instead of in twelve minutes.
    this.deps.approvals?.close("the terminal session ended before anyone could answer");
    void this.deps.retire?.().catch(() => undefined);
  }

  tailOffset(): number {
    return this.tailer?.offset ?? 0;
  }

  /**
   * A turn from a GUI, typed into the CLI on the user's behalf — §3.4's point, and the reason
   * `ReadOnlySessionError` does not exist here.
   *
   * **Typed, then submitted, as two writes.** One write of `${text}\r` is read by the TUI as a paste
   * and the CR lands in its editor as a newline — see {@link DEFAULT_SUBMIT_DELAY_MS} for the
   * measurement. Serialized on {@link writes} because the gap between the two makes concurrency
   * observable: two `send()` calls racing would otherwise type both messages and then submit twice,
   * sending one line the user never wrote and losing the other.
   *
   * **What the gap does not protect against, and why that is acceptable.** This queue orders
   * `send()` against `send()`; it cannot order it against the *other* writers of this PTY, which go
   * straight to the channel — a terminal view's keystrokes (`PtyBridge.write`) and `interrupt()`.
   * So a keystroke landing inside the gap is appended to the text before the Return submits it. The
   * turn lease is what makes that tolerable rather than a race: §7.2 R3 refuses a second *identity*
   * outright, so the only person who can type into their own pending message is the one who is
   * already sending it, doing two things at once on purpose. The exception is a terminal report,
   * which now bypasses the lease deliberately (`isTerminalReportOnly`) and which a TUI consumes as
   * an event rather than as text.
   *
   * **Bounded.** A queue that grows without limit is a queue an unattended client can turn into
   * minutes of typing and megabytes of retained strings, so past {@link MAX_QUEUED_SENDS} pending
   * messages a send is *refused* rather than parked — refused loudly, which is the whole subject of
   * the defect this split fixed.
   *
   * No echo of our own: §7.2 R2 forbids optimistic rendering in `pty` mode, because the PTY echoes
   * the keystrokes to every terminal view and the CLI later writes the user turn to the transcript,
   * which the tail then normalizes. The daemon enforces that; this method only types.
   */
  async send(text: string): Promise<void> {
    if (this.queued >= MAX_QUEUED_SENDS) {
      throw new Error(
        `${MAX_QUEUED_SENDS} messages are already waiting to be typed into this terminal; `
        + "wait for them to be sent",
      );
    }
    this.queued += 1;
    const typed = this.writes.then(async () => {
      try {
        // `stopped` covers both ways a PTY stops taking writes: `stop()`, and the CLI exiting under
        // us. Checked again after the wait, because the gap is exactly when either can happen - a CR
        // written into a dead PTY is at best a no-op and at worst a throw out of a `void`-ed promise.
        if (this.stopped) return;
        this.pty.write(encode(text));
        if (this.deps.submitDelayMs > 0) await this.deps.sleep(this.deps.submitDelayMs);
        if (this.stopped) return;
        this.pty.write(CR);
        this.armSilenceCheck();
      } finally {
        this.queued -= 1;
      }
    });
    // The chain must not be poisoned by one failed write, or every later send resolves rejected.
    this.writes = typed.catch(() => undefined);
    return typed;
  }

  /**
   * Answer a tool call the `PreToolUse` hook is holding open.
   *
   * This used to throw unconditionally — §8.1's "approvals live in the TUI, send the keystroke". It
   * does not any more for a gated binding, and the difference is the whole feature: the decision now
   * arrives from an identified client over the CADRE protocol, so it is recorded, routable and
   * escalatable, where a keystroke was none of those things.
   *
   * An **ungated** binding still throws, and the message still points at the terminal, because that
   * is exactly what a session spawned with `approvals: "off"` is.
   */
  async respondPermission(
    requestId: string,
    decision: "allow" | "deny",
    _scope: "once" | "session",
    by?: ApprovalDecider,
  ): Promise<void> {
    const approvals = this.deps.approvals;
    if (approvals === undefined) {
      throw new Error(
        "this terminal session was spawned with approvals off, so it answers them in the terminal; "
        + "send the keystroke as pty.input",
      );
    }
    approvals.respond(requestId, decision, by);
  }

  /** §4.2's explicit interrupt: for a TUI that is Ctrl-C, not an API call. */
  async interrupt(): Promise<void> {
    this.pty.write(new Uint8Array([0x03]));
  }

  async stop(): Promise<void> {
    // Not short-circuited on `stopped`, which the CLI exiting on its own also sets (see `disarm`):
    // a caller that stops an already-exited session still expects the stream closed and the tailer
    // stopped. The *kill* keeps its own guard, because killing twice is the thing that was never
    // wanted - and after an exit there is nothing left to kill.
    const gone = this.stopped;
    this.disarm();
    if (!gone) this.handle.kill();
    this.events.close();
  }
}

/** The submit, on its own. See {@link DEFAULT_SUBMIT_DELAY_MS}. */
const CR = new Uint8Array([0x0d]);

function encode(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "utf8"));
}
