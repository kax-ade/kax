import type { ClientCommandMsg, DaemonEventMsg, Vendor } from "@cadre/protocol";
import { PTY_OUTPUT_BINARY_TYPE } from "@cadre/protocol";
import { canReceiveBinaryFrames, type SessionTransport } from "@cadre/transport";

/**
 * `cadre run claude` — the wrapper launch of design §3.4.
 *
 * Take-over exists for exactly one reason: the human launched the CLI outside CADRE. A process's
 * stdin cannot be written by a process that does not control its terminal, so a session CADRE did
 * not spawn is physically read-only, and even if injection worked the turn lease could not arbitrate
 * a writer it does not mediate. The wrapper removes the premise instead of fighting the consequence:
 * `cadred` spawns the real CLI under a PTY it owns (§3.1) and this command attaches the human's own
 * terminal to it. The human still gets the real TUI; the session is **born writable and shared**;
 * every writer — local keystroke or remote GUI — goes through `cadred`, so the lease works and there
 * is no takeover, no second native id, and no lossy transition.
 *
 * Everything below the transport already existed after P2: the `pty` binding, the daemon-owned PTY,
 * the late-joiner snapshot ring, the lease gate on byte writes. This file adds no mechanism, only the
 * one missing end — a local terminal on the client side of `pty.attach` / `pty.input`.
 *
 * ## What this is not
 *
 * Not a local spawn. `cadre run` starts no process itself: if it did, CADRE would be back to owning
 * a terminal it cannot share, which is the problem. The child belongs to the daemon.
 *
 * Not a resize channel. §7.3 fixes the terminal size when the binding is created, so the size this
 * command reports at launch is the size for the binding's life and a later local resize letterboxes
 * rather than reflowing every other viewer's screen.
 */

/**
 * The local terminal, as the wrapper needs it — a byte sink, a byte source, and a size.
 *
 * An interface rather than `process.stdin`/`process.stdout` directly because a test must be able to
 * drive both ends, and because the wrapper's job is precisely to be indifferent to which terminal is
 * on the other side: the same bytes reach an `xterm.js` in the desktop app.
 */
export interface WrapperTerminal {
  /** Reported once, at spawn. The binding is created at this size and keeps it (§7.3). */
  readonly cols: number;
  readonly rows: number;
  /** Raw local keystrokes. Ending this iterable means the local terminal is gone. */
  readonly bytes: AsyncIterable<Uint8Array>;
  /** Paint bytes on the local screen, verbatim — snapshot and deltas alike. */
  write(data: Uint8Array): void;
  /**
   * Enter or leave raw mode, for a terminal that has one.
   *
   * Required for a TUI, not cosmetic: without it the local line discipline eats every keystroke
   * until Enter, echoes it locally *and* remotely, and turns Ctrl-C into a signal for this process
   * instead of a byte for the agent.
   */
  setRaw?(raw: boolean): void;
}

/** The subset of `process.stdin` a terminal needs, so {@link nodeTerminal} is testable. */
export interface TerminalInput extends AsyncIterable<Uint8Array | Buffer> {
  isTTY?: boolean;
  setRawMode?(raw: boolean): unknown;
  resume(): unknown;
  pause(): unknown;
  unref?(): unknown;
}

/** The subset of `process.stdout` a terminal needs. */
export interface TerminalOutput {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  write(data: Uint8Array): unknown;
}

/**
 * This process's own terminal, or `undefined` when it does not have one.
 *
 * Lives here rather than in `bin.ts` so it can be tested without executing the CLI entry point, and
 * because three of its four lines are load-bearing decisions rather than plumbing:
 *
 * - **Raw mode.** Without it the local line discipline holds every keystroke until Enter (a TUI sees
 *   nothing), echoes it locally as well as remotely (every character doubled), and turns Ctrl-C into
 *   a signal for *this* process instead of a byte for the agent — so interrupting the agent would
 *   kill the wrapper.
 * - **No `setEncoding`.** This is a byte channel; a decoder would mangle a paste that splits a
 *   multi-byte character across two reads.
 * - **`unref` on the way out.** Measured: a pending async iterator over a TTY `stdin` keeps the event
 *   loop alive even after `pause()`, so `cadre run` printed its last line and then **hung forever**
 *   after the wrapped CLI exited (1500 ms → never exits; with `unref()` → exits in ~1510 ms). Not
 *   `destroy()`: that would tear stdin down for whatever runs next in the same process (a host
 *   embedding this, a later command), and the only thing needed is to stop *holding the loop open*.
 * - **`isTTY` on both ends.** A pipe has no size to create the binding at (§7.3) and no raw mode, and
 *   the vendor TUIs behave differently enough there that attaching anyway produces a session nobody
 *   can read. `cadre run` refuses instead.
 */
export function nodeTerminal(stdin: TerminalInput, stdout: TerminalOutput): WrapperTerminal | undefined {
  if (stdin.isTTY !== true || stdout.isTTY !== true) return undefined;
  return {
    cols: stdout.columns ?? 80,
    rows: stdout.rows ?? 24,
    bytes: (async function* () {
      for await (const chunk of stdin) yield new Uint8Array(chunk as Buffer);
    })(),
    write: (data) => { stdout.write(data); },
    setRaw: (raw) => {
      stdin.setRawMode?.(raw);
      if (raw) {
        stdin.resume();
        return;
      }
      stdin.unref?.();
      stdin.pause();
    },
  };
}

/**
 * Why the wrapper stopped, which is not the same question as what to exit with.
 *
 * - `exited` — the wrapped CLI ended (a human typing `/exit`, or a crash). Carries its code.
 * - `detached` — the local terminal let go; the session is still live under the daemon and can be
 *   re-entered with `cadre attach`. This is the shared-session case, so it is a success.
 * - `daemon-gone` — the connection died under us. See {@link EXIT_DAEMON_GONE}.
 * - `failed` — the spawn was refused, or the transport never came up.
 */
export type WrapperOutcome =
  | { end: "exited"; sessionId: string; exitCode: number }
  | { end: "detached"; sessionId: string }
  | { end: "daemon-gone"; sessionId?: string }
  | { end: "failed"; message: string };

/**
 * Exit code when the daemon goes away under a live wrapper.
 *
 * 75 is `EX_TEMPFAIL` — "the user is invited to retry later" — which is the accurate advice: the
 * lifetime rule below means the wrapped CLI went with it, so the work is not lost, it is unbound,
 * and re-running the command resumes it.
 */
export const EXIT_DAEMON_GONE = 75;

/**
 * `0x1d`, Ctrl-`]`: leave the terminal, leave the session running.
 *
 * The telnet/docker detach byte, chosen because it is the one convention users already have for
 * exactly this operation, and because it is not otherwise produced by any TUI keybinding. It is
 * consumed here and never forwarded — a byte the agent must not see.
 *
 * Detach exists because §3.4's session is *shared*: the wrapped CLI is not this command's property,
 * so closing the window must not be the only way out, and the only way out must not kill the agent.
 */
const DETACH_BYTE = 0x1d;

/**
 * Largest raw payload per `pty.input`, in bytes.
 *
 * `PtyInput.dataB64` is capped at 64 KiB of base64 by the protocol, so a paste larger than ~48 KiB
 * has to be split or it is rejected at the boundary — silently, from the user's point of view, since
 * the refusal arrives as a session error while the keystrokes simply never appear.
 */
const MAX_INPUT_BYTES = 32 * 1024;

export interface RunWrappedOptions {
  client: SessionTransport;
  vendor: Vendor;
  cwd: string;
  terminal: WrapperTerminal;
  userId: string;
  name: string;
  /** Flags for the wrapped CLI, forwarded verbatim after the ones the daemon owns. */
  cliArgs?: string[];
  /** The binding's, not adapter passthrough (§2) — same surface as `cadre spawn`. */
  model?: string;
  endpoint?: string;
  /** Progress and refusals. Never the terminal: that stream is the agent's screen. */
  stderr: (line: string) => void;
}

/**
 * Attach a local terminal to a freshly spawned `pty` binding, and stay until one of them ends.
 *
 * The sequence is fixed by what the daemon guarantees rather than by preference: `session.spawn`
 * carries `mode: "pty"` so the *adapter* is resolved by mode (a `pty` binding recorded against an
 * sdk process is the summary-versus-process lie the daemon refuses elsewhere), and `pty.attach` can
 * only follow the `spawned` status because the bridge that answers it is created with the session.
 */
export async function runWrapped(options: RunWrappedOptions): Promise<WrapperOutcome> {
  const { client, vendor, cwd, terminal, userId, name, stderr } = options;

  let sessionId: string | undefined;
  let outcome: WrapperOutcome | undefined;
  let settle: (() => void) | undefined;
  const finished = new Promise<void>((resolve) => { settle = resolve; });
  const finish = (result: WrapperOutcome): void => {
    outcome ??= result;
    settle?.();
  };

  const send = (command: ClientCommandMsg): void => { client.send(command); };

  const paint = (dataB64: string): void => {
    if (dataB64.length === 0) return;
    terminal.write(new Uint8Array(Buffer.from(dataB64, "base64")));
  };

  /**
   * Correlates every answer to *this* spawn, and nothing else's.
   *
   * Every daemon event is broadcast to every connection (`TransportServer.onConnection` subscribes
   * each socket to the whole stream), so without an id the wrapper has to *infer* which session it
   * asked for and which refusal answered it. The daemon echoes this back on the `created` lifecycle
   * and on a refusal (`@cadre/protocol`), which turns both inferences into equality checks.
   *
   * Random rather than a counter: two `cadre run` processes are two program runs, so nothing shared
   * numbers them, and the whole failure being closed here is exactly two wrappers at once. Two draws
   * (~62 bits) rather than one, because the id is broadcast to every connection — a value another
   * client could guess is one it could send a spawn under, and then this terminal would adopt theirs.
   */
  const requestId = `run-${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`;

  /**
   * Sessions that could be the one we asked for.
   *
   * The fallback for a daemon too old to echo {@link requestId}, kept because a wrapper that
   * attaches to nothing against an older daemon is a regression, not a safety improvement. Its
   * limit is what motivated the correlation: `session.lifecycle { change: "created" }` carries the
   * full summary and is emitted immediately before the `spawned` status, on the same synchronous
   * path, so matching vendor + cwd + class narrows the window to "another client spawned the same
   * vendor in the same directory in the same instant" — and leaves it open. Matching strictly is the
   * safe direction to be wrong in: an unmatched spawn means this command attaches to nothing, which
   * is visible, rather than to a stranger's terminal, which is not.
   */
  const candidates = new Set<string>();

  const unsubscribe = client.onEvent((event: DaemonEventMsg) => {
    if (event.type === "pty.snapshot" || event.type === "pty.output") {
      paint(event.dataB64);
      return;
    }
    // `turn.acquire` is a request, not a guarantee: the daemon refuses a contested lease and answers
    // by re-announcing the holder. Said out loud because the consequence is otherwise mystifying —
    // the terminal renders, the user types, and nothing happens except a refusal per keystroke.
    if (event.type === "turn" && event.sessionId === sessionId) {
      const holder = event.holder;
      if (holder !== null && holder !== undefined && holder.userId !== userId) {
        stderr(`cadre: ${holder.name} holds the keyboard for this session; your keystrokes are refused until they release it`);
      }
      return;
    }
    if (event.type === "session.lifecycle" && event.change === "created") {
      // Correlated: this is our session, whatever else is being spawned on this daemon right now.
      if (event.requestId === requestId) {
        candidates.add(event.sessionId);
        return;
      }
      // A `created` that names *someone else's* request is positively not ours, so it must not fall
      // through to the heuristic — that is the crossed-answer case, and the id has just settled it.
      if (event.requestId !== undefined) return;
      const summary = event.summary;
      // `cwd` is compared verbatim because the daemon echoes back what this command sent — it only
      // rewrites it for a `target`, which the wrapper never sends.
      // `alive`, not an origin test: what this heuristic needs is a session this daemon is
      // executing and can therefore hand back, which is exactly what the state says.
      if (summary.vendor === vendor && summary.cwd === cwd && summary.state === "alive") {
        candidates.add(event.sessionId);
      }
      return;
    }
    if (event.type === "session.event") {
      const { kind, data } = event.event;
      const d = (data ?? {}) as Record<string, unknown>;
      if (kind === "status" && d.phase === "spawned"
        && sessionId === undefined && outcome === undefined && candidates.has(event.sessionId)) {
        sessionId = event.sessionId;
        // Acquired before the first keystroke, not on it. `pty.input` would arm the lease anyway,
        // but only for whoever types first — and the person sitting at the wrapped terminal is the
        // writer this session was created for, so a remote viewer must not be able to take the
        // keyboard in the window before they touch it.
        send({ type: "turn.acquire", sessionId });
        send({ type: "pty.attach", sessionId, binary: canReceiveBinaryFrames(client) });
        return;
      }
      // Scoped to our own session for the same reason the spawn is correlated: every event on this
      // connection is a broadcast, so an unscoped check would end this terminal when some *other*
      // session exited.
      if (kind === "status" && d.phase === "exited" && event.sessionId === sessionId) {
        const code = typeof d.exitCode === "number" ? d.exitCode : 0;
        finish({ end: "exited", sessionId: event.sessionId, exitCode: code });
        return;
      }
      if (kind === "error") {
        const message = String(d.message ?? "spawn failed");
        // A refusal before the session exists — no adapter for the mode, a cwd the daemon rejected, a
        // conversation already bound, a reserved flag in the passthrough, a native id a surviving
        // terminal still holds. Fatal rather than logged: there is no terminal to attach to, and a
        // wrapper that waits anyway hangs with the explanation already on screen.
        //
        // Attributable now: a pre-spawn refusal is stamped with an id the daemon minted and never
        // told us, so `sessionId` can never identify it — but a daemon that echoes our `requestId`
        // says outright that this refusal is ours, and one that names *another* request says it is
        // not, so a colleague's failed spawn no longer kills this terminal.
        if (event.requestId !== undefined && event.requestId !== requestId) return;
        // The old behaviour for a daemon that echoes nothing: err towards fatal. The user ran this
        // command a moment ago, so a refusal is overwhelmingly theirs, and the alternative failure is
        // a wrapper that hangs forever having printed nothing.
        if (sessionId === undefined) finish({ end: "failed", message });
        else if (event.sessionId === sessionId) stderr(`cadre: ${message}`);
      }
      return;
    }
    // The CLI exiting reaches us as a status event above; this is the daemon retiring the session for
    // any other reason (eviction, `stopAll`, a rebind that failed). Either way the terminal is gone.
    if (event.type === "session.lifecycle" && event.sessionId === sessionId && event.change === "ended") {
      finish({ end: "exited", sessionId: event.sessionId, exitCode: 0 });
    }
  });

  const unsubscribeBinary = client.onBinary?.((frame) => {
    if (frame.header.type !== PTY_OUTPUT_BINARY_TYPE) return;
    terminal.write(frame.payload);
  });

  // Registered before `connect()`: a daemon that dies during the handshake is exactly the case a
  // wrapper must report rather than hang on.
  const unsubscribeClose = client.onClose?.(() => {
    finish({ end: "daemon-gone", ...(sessionId === undefined ? {} : { sessionId }) });
  });

  // Held explicitly rather than driven by `for await`, so it can be **closed** on the way out. A
  // `for await` that is still suspended on the next byte when an exit or a disconnect settles the
  // outcome keeps the iterator and its listeners alive, and — for a host whose terminal source
  // outlives one attachment — swallows the first keystroke of the next one before noticing.
  const keys = terminal.bytes[Symbol.asyncIterator]();

  const pump = async (): Promise<void> => {
    for (;;) {
      const next = await keys.next();
      if (next.done === true) break;
      if (outcome !== undefined) return;
      const chunk = next.value;
      // Detach only on a chunk that is *nothing but* the byte. A keypress arrives as its own read,
      // whereas pasted content arrives in large chunks — and 0x1d is a legal byte inside a paste, so
      // scanning for it anywhere would let pasting a file detach the terminal and silently drop
      // everything after the byte. Failing the other way costs a repeated keypress.
      if (chunk.length === 1 && chunk[0] === DETACH_BYTE) {
        if (sessionId === undefined) return finish({ end: "failed", message: "detached before the session started" });
        return finish({ end: "detached", sessionId });
      }
      // Keystrokes before `spawned` are dropped, deliberately: unlike `session.input` there is
      // nothing to buffer them *for*. A TUI has not drawn its prompt yet, so replaying them into it
      // afterwards would type into whatever it puts on screen first — a trust dialog, a model
      // picker — which is worse than losing them.
      if (sessionId === undefined) continue;
      for (let at = 0; at < chunk.length; at += MAX_INPUT_BYTES) {
        send({
          type: "pty.input",
          sessionId,
          dataB64: Buffer.from(chunk.subarray(at, at + MAX_INPUT_BYTES)).toString("base64"),
        });
      }
    }
    // The local terminal closed without a detach byte. Detached if there is a session — it is not
    // ours to end — and a definite failure if there is not: returning without an outcome here left
    // the wrapper waiting forever for a terminal that no longer exists.
    finish(sessionId === undefined
      ? { end: "failed", message: "the terminal closed before the session started" }
      : { end: "detached", sessionId });
  };

  try {
    terminal.setRaw?.(true);
    await client.connect();
    send({ type: "client.hello", userId, name });
    send({
      type: "session.spawn",
      machineId: "cli",
      vendor,
      cwd,
      requestId,
      args: {
        mode: "pty",
        cols: terminal.cols,
        rows: terminal.rows,
        ...(options.cliArgs === undefined || options.cliArgs.length === 0 ? {} : { cliArgs: options.cliArgs }),
        ...(options.model === undefined ? {} : { model: options.model }),
        ...(options.endpoint === undefined ? {} : { endpoint: options.endpoint }),
      },
    });
    void pump();
    await finished;
    return outcome ?? { end: "failed", message: "wrapper ended without an outcome" };
  } catch (err) {
    return { end: "failed", message: err instanceof Error ? err.message : String(err) };
  } finally {
    // **Every step here is individually guarded**, because the most common way to reach this block is
    // the connection having *already* died: an unguarded `send` on a closed transport that throws
    // would replace a chosen outcome with a rejection — turning "the daemon went away, exit 75" into
    // an exception out of `main` — and would skip the unsubscribes and the close behind it. The
    // outcome is decided before cleanup runs; nothing in cleanup may overrule it.
    attempt(() => terminal.setRaw?.(false));
    // Closes the byte source, so a still-suspended `keys.next()` cannot outlive this call.
    attempt(() => { void keys.return?.(); });
    if (sessionId !== undefined) {
      // Detaching hands the keyboard back rather than keeping it: it announces the free keyboard to
      // the viewers that remain *before* the socket teardown rather than after it.
      // (`SessionManager.onDisconnect` also releases the lease of a closing connection, so for a
      // caller that hands over its transport — as this one does — the two overlap.)
      const id = sessionId;
      attempt(() => send({ type: "turn.release", sessionId: id }));
      attempt(() => send({ type: "pty.detach", sessionId: id }));
    }
    attempt(unsubscribe);
    attempt(() => unsubscribeBinary?.());
    attempt(() => unsubscribeClose?.());
    await client.close().catch(() => {});
  }
}

/** Run a cleanup step, or ignore its failure. See the `finally` block above for why. */
function attempt(step: () => void): void {
  try {
    step();
  } catch {
    // Cleanup must not overrule the outcome.
  }
}

/**
 * The exit code for an outcome, and the line that explains it.
 *
 * ## The two lifetime decisions (§3.4)
 *
 * **The daemon's lifetime is an upper bound on the wrapped process's.** `cadred` holds the PTY
 * master, so when it exits the child loses the only handle its terminal has: `stopAll` kills it
 * explicitly on a clean shutdown, and on a hard kill the master closes and the child gets EOF or
 * SIGHUP. That is not a limitation to be engineered around — it is the same fact that makes the
 * lease enforceable, because an arbiter cannot outlive its own process. So a wrapper whose
 * connection dies reports {@link EXIT_DAEMON_GONE} and says the session is unbound rather than
 * pretending the agent is still there. A child that somehow survives is not adopted: the new daemon
 * cannot obtain a master for a PTY it did not create, and `live_session` is what lets it *notice*
 * (see `SessionManager.reconcileLiveSessions`).
 *
 * **The daemon outliving the wrapped process is the ordinary case, and outliving the wrapper is the
 * point.** The CLI exiting ends the binding and this command exits with its code; the conversation
 * row, the transcript and the lineage survive it, because those are the durable half of §2. The
 * *wrapper* detaching ends nothing at all: the session stays live and shared, which is why
 * `cadre run` is not "run the CLI" but "put this terminal on a session everyone can reach".
 */
export function describeOutcome(outcome: WrapperOutcome): { exitCode: number; message?: string } {
  switch (outcome.end) {
    case "exited":
      return { exitCode: outcome.exitCode };
    case "detached":
      return { exitCode: 0, message: `detached; the session is still running as ${outcome.sessionId} — cadre attach ${outcome.sessionId}` };
    case "daemon-gone":
      return {
        exitCode: EXIT_DAEMON_GONE,
        message: "the daemon went away; the wrapped CLI went with it (it owned the terminal). Start the daemon and run this again.",
      };
    case "failed":
      return { exitCode: 1, message: `error: ${outcome.message}` };
  }
}
