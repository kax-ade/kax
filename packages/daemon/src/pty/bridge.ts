import type { PtyChannel } from "../adapter/index.js";
import type {
  BinaryFrameHeaderMsg, DaemonEventMsg, PtyActivityMsg, PtyOutputMsg, PtySnapshotMsg, PtyTargetMsg,
  ShellActivityMsg, ShellOutputMsg, ShellSnapshotMsg,
} from "@cadre/protocol";
import {
  OUT_OF_BAND_SEQ, PTY_OUTPUT_BINARY_TYPE, PTY_SNAPSHOT_BINARY_TYPE, SHELL_OUTPUT_BINARY_TYPE,
  SHELL_SNAPSHOT_BINARY_TYPE, agentTarget, ptyStreamRequestId, shellStreamRequestId,
} from "@cadre/protocol";
import { PtyRing, type PtyRingOptions } from "./ring.js";

/**
 * One PTY binding's terminal channel, as the daemon exposes it (design §7.2, §7.4).
 *
 * Four jobs, and deliberately no fifth:
 *
 * - **Fan out** terminal bytes to the connections that asked for them, and only those. `pty.output`
 *   is not broadcast like `session.event`: a chat-only view would receive several hundred kilobytes
 *   of escape sequences it will never render, at the rate an agent redraws a TUI. `pty.attach` is
 *   what makes a connection a subscriber.
 * - **Retain** a bounded window, so a late joiner gets a coherent screen ({@link PtyRing}).
 * - **Pace** the fan-out: coalesce a burst into one frame ({@link PtyBridgeOptions.coalesceMs}),
 *   report the terminal's *activity* to everyone whether they subscribed or not
 *   ({@link PtyBridgeOptions.idleDebounceMs}), and keep a slow subscriber from turning an unbounded
 *   byte stream into unbounded memory ({@link PtyBridgeOptions.highWaterBytes}).
 * - **Write** bytes to the PTY master. It does *not* decide who may: authorization is the
 *   {@link SessionManager}'s, because §7.2 R3 puts lease enforcement in `cadred` and a component
 *   that both holds the write handle and judges the writer is one refactor away from doing neither.
 *
 * Terminal *size* is read from the channel rather than from whatever a viewer asked for, and it
 * moves: {@link resize} plus {@link broadcastSnapshot} is how a terminal follows the pane driving
 * it. It used to be fixed for the life of the binding (§7.3), with a size change priced as a new
 * binding; `pty.resize` retires that, and **who** may move it stays the {@link SessionManager}'s
 * decision for the same reason writing is.
 *
 * ## The ordering rule that makes coalescing safe
 *
 * A pending batch is **not** in the ring, and {@link attach} flushes before it snapshots. Those two
 * facts together are what close the double-delivery hazard: the snapshot and the deltas are built
 * from the same ring, so a batch that were in the ring *and* still queued would reach a joiner twice
 * — once inside its snapshot and once as the delta that follows. Every path that reads the ring
 * therefore flushes first, and {@link flush} is the only writer.
 */

/**
 * How long a burst is allowed to accumulate before it is sent as one `pty.output`.
 *
 * 8 ms, chosen against the two cadences that bracket the choice. Above: a TUI redraw at 60 fps is
 * 16.7 ms apart, and node-pty delivers one redraw as however many reads the OS pipe happened to
 * split it into — routinely dozens — so a window shorter than a frame still collapses a redraw into
 * one frame. Below: added latency has to be invisible to a typist, and 8 ms is an order of magnitude
 * under the ~50-100 ms at which keystroke echo starts to feel detached.
 *
 * The window is also *trailing only*: the first chunk after a quiet stretch goes out immediately, so
 * an isolated keystroke echo pays nothing at all and the window exists only while output is already
 * flowing. See {@link PtyBridge.onData}.
 */
export const DEFAULT_PTY_COALESCE_MS = 8;

/**
 * How long the terminal must produce nothing before it is called idle.
 *
 * 750 ms, chosen to sit above every *animation* cadence a TUI has and below human patience. A
 * working Claude Code or Codex TUI redraws its spinner every ~100-150 ms and a blinking cursor line
 * redraws at ~500 ms; a debounce shorter than those would flap between working and idle while the
 * agent is plainly working, which is the one failure this signal cannot have. Longer than about a
 * second and "it finished" arrives after the user has already looked.
 */
export const DEFAULT_PTY_IDLE_DEBOUNCE_MS = 750;

/**
 * Aggregate backlog at which the PTY is paused, per binding.
 *
 * 1 MiB is four full ring-loads of retained screen: a subscriber that far behind is not experiencing
 * a hiccup. Pausing here is not a performance tactic, it is the policy — see
 * {@link PtyChannel.pause}. Resume happens at an eighth of it ({@link RESUME_FRACTION}) so a
 * borderline consumer does not toggle the child between blocked and running on every frame.
 */
export const DEFAULT_PTY_HIGH_WATER_BYTES = 1024 * 1024;

/** Resume at 1/8 of the high-water mark: hysteresis, so pause/resume is not a per-frame flip-flop. */
const RESUME_FRACTION = 8;

/** How often a paused channel re-checks whether its subscribers have drained. */
const PRESSURE_POLL_MS = 20;

/**
 * Backlog at which one subscriber is cut loose instead of being waited for.
 *
 * 8 MiB — eight times the pause threshold, so it is only ever reached by a connection that stayed
 * stuck while the whole binding was already paused on its behalf. Without this, the policy above has
 * a hole: pausing the PTY protects memory but lets the *slowest* viewer dictate the frame rate of
 * every other viewer and of the agent itself, which is head-of-line blocking by whoever has the
 * worst link. Cutting the subscription is bounded and legible — the connection keeps its chat
 * channel, is told why, and gets a coherent screen back by re-attaching. Cutting *bytes* would not
 * be: there is no re-request on this stream, so a hole in it is permanent.
 */
export const DEFAULT_PTY_SUBSCRIBER_LIMIT_BYTES = 8 * 1024 * 1024;

/**
 * How long the PTY may stay paused for a slow subscriber before that subscriber is cut instead.
 *
 * 5 s, and this is the bound that actually holds. The byte ceiling above cannot be reached while
 * paused — it is evaluated when a frame is sent, and a pause is exactly the absence of frames — so a
 * connection stuck *between* the two thresholds would block the child indefinitely and every other
 * viewer would see a hung session. A terminal 5 s behind is already unusable to the person watching
 * it, so ending its subscription costs them nothing they still had, and it puts a stated ceiling on
 * how long one bad link can stop the agent.
 */
export const DEFAULT_PTY_MAX_PAUSE_MS = 5_000;

/**
 * Ceiling on a pending batch, so the window is not the only thing bounding it.
 *
 * The window bounds the batch under a healthy event loop. Under a blocked one — a long synchronous
 * task somewhere else in the daemon — the timer does not fire while `onData` still does, and the
 * pending list would grow for as long as the block lasts. 256 KiB matches the ring: past that point
 * the batch already contains more than a snapshot would replay.
 */
export const MAX_PENDING_BATCH_BYTES = 256 * 1024;

/** A connection that asked for terminal bytes, and how it wants them. */
export interface PtySubscriber {
  /** The text path: a `pty.output` event, base64. Always present — it is the fallback. */
  send: (event: DaemonEventMsg) => void;
  /** The byte path, when this reply channel has one that is genuinely raw. */
  sendBinary?: (header: BinaryFrameHeaderMsg, payload: Uint8Array) => void;
  /**
   * Bytes queued toward this connection but not yet on the wire, if it can say.
   *
   * **Where it is absent, none of the policy below applies to that subscriber**, and that is worth
   * knowing precisely rather than discovering: the direct WebSocket answers it from
   * `socket.bufferedAmount`, and the relay reply channel does not answer it at all, so a
   * relay-attached terminal viewer is neither paused for nor cut off. Its bytes queue inside
   * socket.io, whose buffer this process has no supported way to measure — and even measured, the
   * queue that matters for a relay viewer is the relay's own, on the far side of a hop this daemon
   * cannot see. Bounding that is a relay-side change, not one this class can make honestly.
   */
  bufferedBytes?: () => number;
}

export interface PtyBridgeOptions {
  /** Retained bytes for late-joiner snapshots. Default {@link DEFAULT_PTY_RING_BYTES}. */
  ringBytes?: number;
  /**
   * Retained *age*, for a target whose ring holds secrets rather than a screen.
   *
   * See {@link DEFAULT_SHELL_RING_AGE_MS}. Absent means no age bound, which is what an agent binding
   * wants: its ring is the only description of a TUI that may not redraw for minutes.
   */
  ringMaxAgeMs?: number;
  /** Clock for the ring's age bound, in epoch ms. */
  ringNow?: () => number;
  /** Trailing coalescing window. Default {@link DEFAULT_PTY_COALESCE_MS}. 0 disables batching. */
  coalesceMs?: number;
  /** Quiet time before `idle: true`. Default {@link DEFAULT_PTY_IDLE_DEBOUNCE_MS}. */
  idleDebounceMs?: number;
  /** Aggregate backlog that pauses the PTY. Default {@link DEFAULT_PTY_HIGH_WATER_BYTES}. */
  highWaterBytes?: number;
  /** Per-subscriber backlog that ends its subscription. Default {@link DEFAULT_PTY_SUBSCRIBER_LIMIT_BYTES}. */
  subscriberLimitBytes?: number;
  /** Longest the PTY may stay paused before the laggards are cut. Default {@link DEFAULT_PTY_MAX_PAUSE_MS}. */
  maxPauseMs?: number;
  /** Timer seam, matching `SessionManagerDeps.scheduleTimeout`. Returns a canceller. */
  scheduleTimeout?: (cb: () => void, ms: number) => () => void;
  /** Clock for the one event this bridge stamps itself — see {@link PtyBridge.cutLoose}. */
  now?: () => string;
  /**
   * Where the activity edge goes. Broadcast by the daemon, *not* fanned out to subscribers: the
   * whole point of the signal is to serve a view that never subscribed.
   *
   * A shell's edge arrives here as a `shell.activity`, never a `pty.activity` with an absent session
   * id — spec §6 requires that a shell's activity cannot enter session bookkeeping, and the way to
   * make that structural rather than remembered is for the message not to be the shape a session
   * consumer accepts.
   */
  onActivity?: (activity: PtyActivityMsg | ShellActivityMsg) => void;
}

/** The two message shapes a bridge emits, depending on what it is a terminal *of*. */
export type BridgeSnapshotMsg = PtySnapshotMsg | ShellSnapshotMsg;
export type BridgeOutputMsg = PtyOutputMsg | ShellOutputMsg;
export type BridgeActivityMsg = PtyActivityMsg | ShellActivityMsg;

export class PtyBridge {
  private readonly ring: PtyRing;
  private readonly subscribers = new Map<string, PtySubscriber>();
  private readonly unsubscribeChannel: () => void;
  private disposed = false;

  private readonly coalesceMs: number;
  private readonly idleDebounceMs: number;
  private readonly highWaterBytes: number;
  private readonly subscriberLimitBytes: number;
  private readonly maxPauseMs: number;
  private readonly scheduleTimeout: (cb: () => void, ms: number) => () => void;
  private readonly now: () => string;
  private readonly onActivity?: (activity: BridgeActivityMsg) => void;
  /**
   * What this bridge is a terminal *of*, kinded.
   *
   * Not a bare id, and that is spec §3: every internal key gains the kind, not merely the stamped
   * message. A shell reaching a session-keyed map as `undefined` collides two namespaces, and the
   * observable failure is one terminal's output being written into another terminal's screen.
   */
  private readonly target: PtyTargetMsg;

  /** Chunks received since the last flush. Never in the ring — see the class comment. */
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  /** Cancels the open coalescing window, or undefined when none is open. */
  private closeWindow: (() => void) | undefined;
  /** Cancels the pending idle transition. Its presence means "bytes arrived recently". */
  private cancelIdle: (() => void) | undefined;
  private idle = true;
  private paused = false;
  /** Poll ticks accumulated in the current pause, in milliseconds. Reset on pause and on resume. */
  private pausedForMs = 0;
  private cancelPressurePoll: (() => void) | undefined;

  /**
   * `target` accepts a bare session id as well as a kinded target, because every existing caller
   * names an agent binding and rewriting them all would be churn that hides the one thing that
   * matters here — that a *shell* must arrive kinded and can never be spelled as a bare id.
   */
  constructor(
    target: string | PtyTargetMsg,
    private readonly channel: PtyChannel,
    options: PtyBridgeOptions = {},
  ) {
    this.target = typeof target === "string" ? agentTarget(target) : target;
    const ringOptions: PtyRingOptions = {};
    if (options.ringBytes !== undefined) ringOptions.limitBytes = options.ringBytes;
    if (options.ringMaxAgeMs !== undefined) ringOptions.maxAgeMs = options.ringMaxAgeMs;
    if (options.ringNow !== undefined) ringOptions.now = options.ringNow;
    this.ring = new PtyRing(ringOptions);
    this.coalesceMs = options.coalesceMs ?? DEFAULT_PTY_COALESCE_MS;
    this.idleDebounceMs = options.idleDebounceMs ?? DEFAULT_PTY_IDLE_DEBOUNCE_MS;
    this.highWaterBytes = options.highWaterBytes ?? DEFAULT_PTY_HIGH_WATER_BYTES;
    this.subscriberLimitBytes = options.subscriberLimitBytes ?? DEFAULT_PTY_SUBSCRIBER_LIMIT_BYTES;
    this.maxPauseMs = options.maxPauseMs ?? DEFAULT_PTY_MAX_PAUSE_MS;
    this.scheduleTimeout = options.scheduleTimeout ?? ((cb, ms) => {
      const timer = setTimeout(cb, ms);
      return () => clearTimeout(timer);
    });
    this.now = options.now ?? (() => new Date().toISOString());
    this.onActivity = options.onActivity;
    this.unsubscribeChannel = channel.onData((chunk) => this.onData(chunk));
  }

  get cols(): number {
    return this.channel.cols;
  }

  get rows(): number {
    return this.channel.rows;
  }

  /** The PTY child's pid, so the daemon can record the process it owns (§2.2 `live_session`). */
  get pid(): number {
    return this.channel.pid;
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  /** Whether the PTY is currently paused for backpressure. Exposed for tests and diagnostics. */
  get pausedForPressure(): boolean {
    return this.paused;
  }

  /**
   * Bytes the ring is still holding.
   *
   * Exposed because "the ring was cleared" is otherwise a statement about this process's heap that
   * nothing above can check — and for a shell that statement is a requirement (spec §7), not an
   * implementation detail. A number a caller can assert on is the difference between a rule that is
   * enforced and one that is merely written down.
   */
  get retainedBytes(): number {
    return this.ring.bytesRetained;
  }

  /**
   * Subscribe a connection and hand it the snapshot.
   *
   * **The flush is load-bearing, and its position is the whole invariant.** A pending batch is not in
   * the ring, so a snapshot taken with one outstanding would show a screen missing the most recent
   * bytes — every other viewer has already seen them — and the joiner would then receive them as a
   * delta on top of a screen that was stale by exactly that much. Flushing first puts them in the
   * ring and delivers them to the subscribers that exist *now*; the snapshot then contains them, and
   * this connection, added afterwards, receives them exactly once. Reversing any two of the three
   * steps produces either a stale screen or a double delivery.
   *
   * All three steps are synchronous and PTY data arrives from the event loop, so no chunk can land
   * between them.
   */
  attach(connectionId: string, subscriber: PtySubscriber): void {
    if (this.disposed) return;
    this.flush();
    this.sendSnapshot(subscriber);
    // The current activity state, immediately and per-connection: the signal is edge-triggered, so a
    // viewer that attached mid-burst would otherwise render "idle" until the burst ended. Not folded
    // into the snapshot — see PtyActivity.
    subscriber.send(this.activity());
    this.subscribers.set(connectionId, subscriber);
  }

  detach(connectionId: string): void {
    this.subscribers.delete(connectionId);
    // One fewer place for pressure to hide: the departing connection may have been the only one over
    // the high-water mark, and nothing else would re-check until the next chunk arrives.
    if (this.paused) this.applyPressure();
  }

  snapshot(): BridgeSnapshotMsg {
    const { bytes, seq, truncated } = this.ring.snapshot();
    const common = { cols: this.cols, rows: this.rows, seq, dataB64: encode(bytes), truncated };
    return this.target.kind === "agent"
      ? { type: "pty.snapshot", sessionId: this.target.sessionId, ...common }
      : { type: "shell.snapshot", terminalId: this.target.terminalId, ...common };
  }

  /**
   * The snapshot as a binary frame: the screen in the payload, its geometry in the header.
   *
   * The **largest single frame in the channel** — a whole ring-load where an output frame is one
   * redraw — so it is where base64's third costs most. It stayed on the text path only because
   * `BinaryFrameHeader` had nowhere to put `cols`, `rows` and `truncated`; it now does.
   *
   * Rides the *same* `requestId` as the deltas, because it is the head of the same stream: `seq`
   * continues into the frames that follow, so a receiver gets a screen and then its updates under one
   * correlation id rather than having to join two.
   */
  snapshotFrame(): { header: BinaryFrameHeaderMsg; payload: Uint8Array } {
    const { bytes, seq, truncated } = this.ring.snapshot();
    const common = { seq, cols: this.cols, rows: this.rows, ...(truncated ? { truncated } : {}) };
    // Bound to its target exactly as `emit` binds an output frame: a shell frame carries no
    // `sessionId`, which `BinaryFrameHeader` enforces on the `shell.` prefix.
    const header: BinaryFrameHeaderMsg = this.target.kind === "agent"
      ? {
        type: PTY_SNAPSHOT_BINARY_TYPE,
        requestId: ptyStreamRequestId(this.target.sessionId),
        sessionId: this.target.sessionId,
        ...common,
      }
      : {
        type: SHELL_SNAPSHOT_BINARY_TYPE,
        requestId: shellStreamRequestId(this.target.terminalId),
        ...common,
      };
    return { header, payload: bytes };
  }

  /**
   * Hand one subscriber the screen, in the encoding it negotiated.
   *
   * The negotiation is the one that already exists (`pty.attach { binary }` / `shell.attach
   * { binary }`, and the daemon agreeing only where the reply channel carries raw bytes — never over
   * the relay, which re-encodes base64 inside its sealed envelope and would pay for two wrappers).
   * There is deliberately no second flag: a connection that can receive a `pty.output` frame can
   * receive a `pty.snapshot` one, and asking twice would let a client end up in a state where it is
   * subscribed to deltas it cannot anchor.
   *
   * Only *this* path moves to bytes. A re-requested `shell.snapshot` and the snapshot re-broadcast
   * after a resize stay on the text channel: both are answered through a reply/broadcast path that
   * fans out to authorized viewers rather than to byte subscribers, and both are rare. A client that
   * negotiated bytes therefore has to accept a snapshot in either encoding — which costs it nothing,
   * because the text one is the encoding it already handled.
   */
  sendSnapshot(subscriber: PtySubscriber): void {
    if (subscriber.sendBinary === undefined) {
      subscriber.send(this.snapshot());
      return;
    }
    const { header, payload } = this.snapshotFrame();
    subscriber.sendBinary(header, payload);
  }

  /**
   * Hand **every** subscriber a fresh screen, in the encoding each of them negotiated.
   *
   * Exists for one caller: a resize. The geometry lives in the snapshot and nowhere else on this
   * channel, so a viewer that is not the one who resized has no way to learn the screen changed
   * shape — it would go on letterboxing against the old grid and drawing the new bytes into it.
   *
   * The flush is the same invariant {@link attach} depends on and for the same reason: a batch
   * held by the coalescing window is not in the ring, so a snapshot taken with one outstanding
   * would be stale by exactly those bytes and every subscriber would then receive them again as
   * the delta that follows. Flushing first delivers them once, as a delta, before the screen that
   * contains them.
   *
   * A send that throws drops that subscriber, exactly as {@link emit} does: a socket that has gone
   * must not stop the others being told.
   */
  broadcastSnapshot(): void {
    if (this.disposed) return;
    this.flush();
    for (const [connectionId, subscriber] of [...this.subscribers]) {
      try {
        this.sendSnapshot(subscriber);
      } catch {
        this.subscribers.delete(connectionId);
      }
    }
  }

  /** The current edge state, for replay to a connection that just attached. */
  activity(): BridgeActivityMsg {
    return this.target.kind === "agent"
      ? { type: "pty.activity", sessionId: this.target.sessionId, idle: this.idle }
      : { type: "shell.activity", terminalId: this.target.terminalId, idle: this.idle };
  }

  /** Write keystrokes to the PTY master. The caller has already decided this writer may. */
  write(data: Uint8Array): void {
    if (this.disposed) return;
    this.channel.write(data);
  }

  /**
   * Change the terminal's size, if this one has a size to change.
   *
   * Answers whether it did, rather than assuming: a channel is free not to offer `resize` (a fake, a
   * replay), and a caller asking is told no rather than believing a resize happened and broadcasting
   * a geometry nothing moved to.
   */
  resize(cols: number, rows: number): boolean {
    if (this.disposed || this.channel.resize === undefined) return false;
    this.channel.resize(cols, rows);
    return true;
  }

  /**
   * Forget the retained bytes, keeping the subscribers and the sequence numbering.
   *
   * Spec §7: the ring is cleared on close and on revocation, because what it holds is not a
   * transcript but it is *output*, and shell output routinely contains a token somebody printed.
   */
  clearRing(): void {
    this.ring.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    // Before the flag, so the flush is not refused by its own guard: a batch held by the window when
    // the CLI exits is usually the most important output of the session — the error it died of, or
    // the last frame of the TUI — and swallowing it would make the coalescer lose data that the
    // un-batched path delivered.
    this.flush();
    this.disposed = true;
    this.closeWindow?.();
    this.closeWindow = undefined;
    this.cancelIdle?.();
    this.cancelIdle = undefined;
    this.cancelPressurePoll?.();
    this.cancelPressurePoll = undefined;
    // A terminal that is gone is not working. Without this, a client that saw `idle: false` would
    // animate a spinner for a session that has ended and nothing would ever contradict it.
    if (!this.idle) {
      this.idle = true;
      this.onActivity?.(this.activity());
    }
    if (this.paused) {
      this.paused = false;
      this.channel.resume?.();
    }
    this.unsubscribeChannel();
    this.subscribers.clear();
  }

  private onData(chunk: Uint8Array): void {
    if (this.disposed) return;
    // An empty write is not output: it would consume a sequence number, cost a ring entry that no
    // byte cap can reclaim, and put an empty frame on every subscriber's wire.
    if (chunk.byteLength === 0) return;
    this.markBusy();
    if (this.closeWindow === undefined) {
      // Nothing is in flight: send now and open the window behind it. This is what keeps the
      // coalescer free — an isolated write (a keystroke echo, a one-line answer) is never delayed,
      // and batching only engages once output is already flowing.
      this.emit(chunk);
      this.openWindow();
      return;
    }
    this.pending.push(chunk);
    this.pendingBytes += chunk.byteLength;
    if (this.pendingBytes >= MAX_PENDING_BATCH_BYTES) this.flush();
  }

  private openWindow(): void {
    if (this.coalesceMs <= 0) return;
    this.closeWindow = this.scheduleTimeout(() => {
      this.closeWindow = undefined;
      if (this.pending.length === 0) return; // quiet: the next chunk goes out immediately
      this.flush();
      this.openWindow(); // still flowing: keep the batch rate at one frame per window
    }, this.coalesceMs);
  }

  /**
   * Send everything accumulated as **one** chunk, or do nothing.
   *
   * Concatenating before {@link PtyRing.append} rather than appending each chunk is what keeps `seq`
   * contiguous: a batch that consumed N sequence numbers and shipped one frame would look to every
   * client like N-1 dropped frames, and `seq` is exactly how a client decides it must re-attach. It
   * also costs the ring one entry instead of N, and changes nothing for the ring's scanner, which is
   * incremental across chunk boundaries and cannot tell concatenation from arrival.
   */
  private flush(): void {
    if (this.pending.length === 0) return;
    const batch = this.pending.length === 1 ? this.pending[0] as Uint8Array : concat(this.pending, this.pendingBytes);
    this.pending = [];
    this.pendingBytes = 0;
    this.emit(batch);
  }

  /** Append to the ring and fan out, in the encoding each subscriber negotiated. */
  private emit(bytes: Uint8Array): void {
    const seq = this.ring.append(bytes);
    // Both built lazily: a fan-out that is all-binary must not pay for base64, which is the entire
    // point of the byte path, and one that is all-text must not build a frame nobody reads.
    let text: BridgeOutputMsg | undefined;
    let header: BinaryFrameHeaderMsg | undefined;
    // Snapshot the list: a send that throws (a socket closing mid-write) must not stop the others,
    // and a subscriber removed during the loop must not skip its neighbour.
    for (const [connectionId, subscriber] of [...this.subscribers]) {
      const buffered = this.backlogOf(subscriber);
      if (buffered > this.subscriberLimitBytes) {
        this.cutLoose(connectionId, subscriber, buffered);
        continue;
      }
      try {
        if (subscriber.sendBinary) {
          // **Bound to the target it was negotiated for** (spec §3). A shell frame carries no
          // `sessionId` at all: that field is the relay's routing scope, so a shell borrowing one
          // would be a sessionless stream routed by somebody else's session membership.
          header ??= this.target.kind === "agent"
            ? {
              type: PTY_OUTPUT_BINARY_TYPE,
              requestId: ptyStreamRequestId(this.target.sessionId),
              sessionId: this.target.sessionId,
              seq,
            }
            : {
              type: SHELL_OUTPUT_BINARY_TYPE,
              requestId: shellStreamRequestId(this.target.terminalId),
              seq,
            };
          subscriber.sendBinary(header, bytes);
        } else {
          text ??= this.target.kind === "agent"
            ? { type: "pty.output", sessionId: this.target.sessionId, seq, dataB64: encode(bytes) }
            : { type: "shell.output", terminalId: this.target.terminalId, seq, dataB64: encode(bytes) };
          subscriber.send(text);
        }
      } catch {
        this.subscribers.delete(connectionId);
      }
    }
    this.applyPressure();
  }

  /**
   * One subscriber's backlog, or 0 when it cannot or will not say.
   *
   * Wrapped because every caller is on a path that must not throw: inside the fan-out a throwing
   * probe would skip every subscriber after it in the loop, and inside the pressure poll it would end
   * the loop that is the only thing able to un-pause the PTY — turning a broken accessor into a
   * permanently blocked child. 0 rather than Infinity, so a probe that is merely broken costs a
   * subscriber its backpressure, not its subscription; a socket that is genuinely gone is dropped by
   * the `send` below throwing, which is the signal that means what it says.
   */
  private backlogOf(subscriber: PtySubscriber): number {
    try {
      return subscriber.bufferedBytes?.() ?? 0;
    } catch {
      return 0;
    }
  }

  /**
   * Pause or resume the PTY according to the worst subscriber's backlog.
   *
   * Read from the *maximum* rather than the sum: the question is whether any one consumer is falling
   * behind, and summing would pause a binding with ten healthy viewers for the same reason it pauses
   * one with a stuck one.
   */
  private applyPressure(): void {
    if (this.disposed) return;
    let worst = 0;
    for (const subscriber of this.subscribers.values()) {
      const buffered = this.backlogOf(subscriber);
      if (buffered > worst) worst = buffered;
    }
    if (!this.paused) {
      if (worst <= this.highWaterBytes) return;
      // A channel with no `pause` cannot be paused; say so by staying unpaused rather than by
      // recording a pause that never happened, or `applyPressure` would poll forever.
      if (this.channel.pause === undefined) return;
      this.paused = true;
      this.pausedForMs = 0;
      this.channel.pause();
      this.pollPressure();
      return;
    }
    if (worst > this.resumeBytes()) return;
    this.paused = false;
    this.pausedForMs = 0;
    this.cancelPressurePoll?.();
    this.cancelPressurePoll = undefined;
    this.channel.resume?.();
  }

  /** Backlog a subscriber must fall under before the PTY is un-paused. See {@link RESUME_FRACTION}. */
  private resumeBytes(): number {
    return this.highWaterBytes / RESUME_FRACTION;
  }

  /**
   * While paused, nothing arrives to re-check the backlog — so the check has to come from a timer.
   *
   * This loop exists only for as long as the pause does. Without it a pause is permanent: `onData`
   * is the only other caller of {@link applyPressure}, and pausing is precisely what stops it.
   *
   * **It is also where the pause is bounded, and that is not a refinement of the byte limit but the
   * case the byte limit cannot reach.** A connection stalled *between* the two thresholds — over the
   * high-water mark, under the per-subscriber ceiling — is never re-measured against the ceiling,
   * because the ceiling is checked while emitting a frame and pausing is precisely what stops frames
   * being emitted. The child then blocks for as long as that one viewer stays stuck, and every other
   * viewer sees a session that has hung. So a pause that outlives {@link DEFAULT_PTY_MAX_PAUSE_MS}
   * ends by cutting whoever is still behind, whatever their absolute backlog.
   */
  private pollPressure(): void {
    this.cancelPressurePoll = this.scheduleTimeout(() => {
      this.cancelPressurePoll = undefined;
      if (!this.paused || this.disposed) return;
      this.pausedForMs += PRESSURE_POLL_MS;
      if (this.pausedForMs >= this.maxPauseMs) this.cutLaggards();
      this.applyPressure();
      if (this.paused) this.pollPressure();
    }, PRESSURE_POLL_MS);
  }

  /**
   * End the subscription of every connection still behind, so the pause can. Counted in poll ticks
   * rather than from a clock: the loop is the only thing running while paused, so its own period is
   * the most accurate measure of the pause available, and it needs no second time source to agree
   * with.
   */
  private cutLaggards(): void {
    const limit = this.resumeBytes();
    for (const [connectionId, subscriber] of [...this.subscribers]) {
      const buffered = this.backlogOf(subscriber);
      if (buffered > limit) this.cutLoose(connectionId, subscriber, buffered);
    }
  }

  /**
   * End one subscription that has stopped draining, and say why.
   *
   * The error goes through the connection's own reply channel, which is backed up — so it lands when
   * the socket drains, which is exactly when the client can act on it. Nothing else is torn down: the
   * connection's chat channel, presence and turn lease are untouched, because a slow link is not a
   * reason to eject someone from a session.
   */
  private cutLoose(connectionId: string, subscriber: PtySubscriber, buffered: number): void {
    this.subscribers.delete(connectionId);
    const message = `terminal subscription dropped: this connection is ${buffered} bytes behind. `
      + "Re-attach to resync from a fresh snapshot.";
    try {
      // A shell says so on its own channel. Routing it through `session.event` would mean inventing
      // a session id for a terminal that has none, and every consumer of that stream would then have
      // to know that some of its session ids are not sessions.
      subscriber.send(this.target.kind === "shell"
        ? { type: "shell.error", terminalId: this.target.terminalId, message }
        : {
          type: "session.event",
          sessionId: this.target.sessionId,
          // OUT_OF_BAND_SEQ, not 0: this refusal never enters the replay ring, so claiming
          // position 0 asserts a place in the session's numbered stream that it does not hold —
          // and 0 is a real position, belonging to the session's first event.
          seq: OUT_OF_BAND_SEQ,
          ts: this.now(),
          event: { kind: "error", data: { message } },
        });
    } catch {
      // The socket is already gone, which is the same outcome by a shorter route.
    }
  }

  /**
   * Note that bytes arrived, and report the *edge* if this is one.
   *
   * Driven by arrival rather than by {@link flush}, so the "working" edge is not delayed by the
   * coalescing window: the two paces are independent and the activity signal is the one a human is
   * watching. Re-arming the debounce on every chunk is what makes the idle edge trailing.
   */
  private markBusy(): void {
    this.cancelIdle?.();
    if (this.idle) {
      this.idle = false;
      this.onActivity?.(this.activity());
    }
    this.armIdle();
  }

  /**
   * Arm the trailing idle edge, or re-arm it if output is still being held.
   *
   * The pending check is what keeps the two paces from contradicting each other. They are configured
   * independently, and a coalescing window longer than the debounce would otherwise announce `idle`
   * while a batch was still sitting in {@link pending} — so a client would be told the terminal went
   * quiet and *then* receive its output, which is the one statement this signal must never make.
   * "Idle" means nothing left to deliver, not merely nothing new arriving.
   */
  private armIdle(): void {
    this.cancelIdle = this.scheduleTimeout(() => {
      this.cancelIdle = undefined;
      if (this.disposed || this.idle) return;
      if (this.pending.length > 0) {
        this.armIdle();
        return;
      }
      this.idle = true;
      this.onActivity?.(this.activity());
    }, this.idleDebounceMs);
  }
}

function encode(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function concat(parts: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

export function decodePtyInput(dataB64: string): Uint8Array {
  return new Uint8Array(Buffer.from(dataB64, "base64"));
}
