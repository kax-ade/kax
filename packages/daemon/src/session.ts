import type { AgentSession, ApprovalDecider, NormalizedEvent } from "./adapter/index.js";
import type {
  ApprovalResolvedData, BindingChangedData, DaemonEventMsg, PermissionWithdrawnData, SessionEventMsg,
} from "@cadre/protocol";

type Emit = (event: DaemonEventMsg) => void;

export interface SessionOptions {
  /** Max retained session.events for replay-on-attach (count, not bytes). Default 1000. */
  bufferLimit?: number;
  /** Max estimated payload bytes retained for replay-on-attach. Default 4MiB. A
   * count cap alone is not a memory bound: single transcript lines reach 1.3MB. */
  bufferBytesLimit?: number;
  /** First seq to emit. Non-zero when a mirror's tailer is re-materialised after
   * eviction, so a client holding a fromSeq is not thrown backwards. Default 0. */
  startSeq?: number;
  /**
   * Events to pre-load into the replay ring, from the Session this one replaces.
   *
   * A T1 rebind builds a new Session for the same conversation. Without carrying the ring across,
   * a client attaching after the rebind replays nothing that happened before it — the conversation
   * would appear to start at the restart. Trimmed to the same caps as any other push.
   */
  seed?: { event: SessionEventMsg; bytes: number }[];
  onClose?: (sessionId: string, status: "ended" | "error") => void;
}

const DEFAULT_BUFFER_LIMIT = 1000;
const DEFAULT_BUFFER_BYTES_LIMIT = 4 * 1024 * 1024;
/** Walk budget for approxBytes: enough for real payloads, cheap for pathological ones. */
const APPROX_NODE_BUDGET = 512;
const APPROX_DEPTH_BUDGET = 8;
/** Flat charge for a non-string scalar (number/bool/null) — V8 pays roughly this. */
const APPROX_SCALAR_BYTES = 16;
/**
 * How many un-matched senders a session remembers. See {@link Session.expectUserMessage}.
 *
 * Small on purpose: these are turns typed through CADRE that the transcript has not reported yet,
 * and the CLI writes a submitted turn within about half a second (measured). More than a handful
 * outstanding means they are not coming — a message the TUI never submitted, or a transcript that is
 * not being written — and holding those forever is a leak, not a longer memory.
 */
const MAX_PENDING_AUTHORS = 16;
/**
 * How long a parked sender is still believed to belong to the next matching turn.
 *
 * Measured: a real `claude` writes a submitted turn to its transcript within about 450 ms, and the
 * tail normalizes it a few hundred milliseconds after that. A minute is well over a hundred times
 * that, and short enough that a name cannot outlive the message it was parked for and be spent on an
 * identical one typed later at the terminal by somebody else.
 */
const PENDING_AUTHOR_TTL_MS = 60_000;

/** Wraps one AgentSession: owns sessionId + monotonic seq, builds protocol session.events,
 * retains a bounded ring of emitted events for replay-on-attach. */
export class Session {
  private seq: number;
  private pumping: Promise<void> | undefined;
  private readonly buffer: { event: SessionEventMsg; bytes: number }[] = [];
  private bufferBytes = 0;
  private readonly bufferLimit: number;
  private readonly bufferBytesLimit: number;
  private readonly onClose?: (sessionId: string, status: "ended" | "error") => void;
  /** Senders of turns typed through CADRE, waiting for the tail to report them. See
   * {@link expectUserMessage}. */
  private readonly pendingAuthors: { userId: string; name: string; text: string; at: number }[] = [];

  constructor(
    readonly sessionId: string,
    private readonly agent: AgentSession,
    private readonly emit: Emit,
    private readonly now: () => string,
    options: SessionOptions = {},
  ) {
    this.bufferLimit = options.bufferLimit ?? DEFAULT_BUFFER_LIMIT;
    this.bufferBytesLimit = options.bufferBytesLimit ?? DEFAULT_BUFFER_BYTES_LIMIT;
    this.seq = options.startSeq ?? 0;
    this.onClose = options.onClose;
    for (const entry of options.seed ?? []) {
      this.buffer.push(entry);
      this.bufferBytes += entry.bytes;
    }
    this.trimBuffer();
  }

  /** The replay ring, for handing to the Session that replaces this one across a rebind. */
  snapshot(): { event: SessionEventMsg; bytes: number }[] {
    return [...this.buffer];
  }

  begin(): void {
    // A resumed session (startSeq > 0) was already announced as spawned; re-emitting
    // it would surface an internal re-materialise as a lifecycle change to clients.
    if (this.seq === 0) this.emitEvent("status", { phase: "spawned" });
    this.pumping = this.pump();
  }

  /** Buffered events with seq >= fromSeq, in seq order. */
  buffered(fromSeq = 0): SessionEventMsg[] {
    return this.buffer.filter((e) => e.event.seq >= fromSeq).map((e) => e.event);
  }

  /** Consumed byte offset of a file-tailing agent, if it exposes one. */
  tailOffset(): number | undefined {
    return this.agent.tailOffset?.();
  }

  /** The vendor's own session/thread id, once the agent knows it. Names the transcript to resume. */
  get vendorSessionId(): string | undefined {
    return this.agent.vendorSessionId;
  }

  /**
   * Whether this agent can change model without a restart — the difference between a T0 rebind and
   * a T1 one (§4.1). Read from the live agent rather than from an adapter advertisement, so it
   * cannot claim a capability the running process does not have.
   */
  canSetModel(): boolean {
    return typeof this.agent.setModel === "function";
  }

  /**
   * Whether `scope: "session"` would actually persist a rule in this agent, rather than behaving as
   * a one-shot under a name that promises otherwise.
   *
   * From the live agent for the same reason {@link canSetModel} is: an advertisement on the adapter
   * could disagree with the process that is running.
   */
  canScopeApprovals(): boolean {
    return this.agent.sessionScopedApprovals === true;
  }

  async setModel(model: string): Promise<void> {
    if (this.agent.setModel === undefined) throw new Error("agent cannot change model in place");
    await this.agent.setModel(model);
  }

  /** Stop the turn in flight, leaving the session usable (§4.2). No-op if the agent cannot. */
  async interrupt(): Promise<void> {
    await this.agent.interrupt?.();
  }

  /** Record a binding change in the session's seq stream + replay buffer (§4.2). */
  emitBindingChanged(data: BindingChangedData): void {
    this.emitEvent("binding_changed", data);
  }

  /** Seq of the last emitted event, or -1 before begin() emits the first. */
  get lastSeq(): number {
    return this.seq - 1;
  }

  private async pump(): Promise<void> {
    let status: "ended" | "error" = "ended";
    try {
      for await (const ev of this.agent.events) {
        this.emitEvent(ev.kind, this.fromAgent(ev));
      }
    } catch (err) {
      status = "error";
      this.emitEvent("error", { message: err instanceof Error ? err.message : String(err) });
    } finally {
      this.onClose?.(this.sessionId, status);
    }
  }

  private emitEvent(kind: NormalizedEvent["kind"], data: unknown): void {
    const event: SessionEventMsg = {
      type: "session.event",
      sessionId: this.sessionId,
      seq: this.seq++,
      ts: this.now(),
      event: { kind, data },
    };
    const bytes = approxBytes(data, this.bufferBytesLimit);
    this.buffer.push({ event, bytes });
    this.bufferBytes += bytes;
    this.trimBuffer();
    this.emit(event);
  }

  /** Plain array shift is O(n) but fine: bufferLimit <= 1000 and each push drops at most a
   *  handful. Always keep the newest event, even if it alone exceeds the cap. */
  private trimBuffer(): void {
    while (
      this.buffer.length > 1 &&
      (this.buffer.length > this.bufferLimit || this.bufferBytes > this.bufferBytesLimit)
    ) {
      this.bufferBytes -= this.buffer.shift()?.bytes ?? 0;
    }
  }

  send(text: string): Promise<void> {
    return this.agent.send(text);
  }

  /** Emit an attributed user message into the session's seq stream + replay buffer
   * so late-joiners replay who-said-what. Does NOT forward to the agent. */
  emitUserMessage(userId: string, name: string, text: string): void {
    this.emitEvent("user_message", { userId, name, text });
  }

  /**
   * "The next `user_message` reading exactly this text is theirs" — attribution for a mode where the
   * log's only writer cannot know it.
   *
   * In `pty` mode §7.2 R2 forbids emitting a turn when it is sent, and the vendor transcript the tail
   * reads records no identity at all, so a turn typed in CADRE came back anonymous and rendered as
   * somebody else's to the very person who typed it. This is the missing half: the caller (the
   * manager, which knows the sender) parks an identity, and {@link attributed} spends it on the
   * matching event as it goes past.
   *
   * **Matched on the text, and only exactly.** A `clientMsgId` would be better and does not survive:
   * the transcript is the vendor's file and carries nothing of ours. Text is what both sides have.
   * A turn the CLI rewrote before writing it down (a slash command expanded) simply does not match
   * and stays unattributed, which is the honest outcome — the alternative, spending the oldest
   * pending identity on whatever arrives, would eventually put one person's name on another's words.
   *
   * The queue is FIFO among equal texts and bounded: an entry that never matches (a message the CLI
   * never submitted, a session whose transcript is dead) would otherwise sit here for the life of the
   * daemon, and the oldest is dropped rather than the newest, because the newest is the one still
   * plausibly in flight.
   */
  expectUserMessage(userId: string, name: string, text: string): void {
    this.dropStaleAuthors();
    this.pendingAuthors.push({ userId, name, text, at: Date.parse(this.now()) });
    while (this.pendingAuthors.length > MAX_PENDING_AUTHORS) this.pendingAuthors.shift();
  }

  /**
   * Forget identities whose turn never came back. See {@link PENDING_AUTHOR_TTL_MS}.
   *
   * Not merely hygiene: an entry that is never matched is an entry that can be matched by the *wrong*
   * event later. A message the CLI swallowed (a trust dialog took the keystrokes, the send failed
   * after the text was typed) leaves a name parked against a string, and somebody typing the same
   * words at the terminal an hour later would be handed that name. A turn is written within about
   * half a second of being submitted, so anything this old is not the turn it was parked for.
   */
  private dropStaleAuthors(): void {
    if (this.pendingAuthors.length === 0) return;
    const cutoff = Date.parse(this.now()) - PENDING_AUTHOR_TTL_MS;
    // `Date.parse` of an injected clock can be NaN in a test that hands back a fixed label; NaN
    // comparisons are false, so a bad clock keeps entries rather than dropping them all.
    while (this.pendingAuthors.length > 0 && this.pendingAuthors[0]!.at < cutoff) this.pendingAuthors.shift();
  }

  /**
   * The two adjustments an event gets on its way out of an agent and into the log.
   *
   * Both are narrow and neither invents anything: one fills in an author the tail could not know,
   * the other removes an identity a withdrawal may not carry. Everything else passes through
   * untouched — I4 keeps the agent as the sole writer of its own events.
   */
  private fromAgent(ev: NormalizedEvent): unknown {
    if (ev.kind === "permission_withdrawn") return withdrawalOnly(ev.data);
    return this.attributed(ev);
  }

  /**
   * Fill in the author of a tail-derived `user_message`, when this session parked one for it.
   *
   * Deliberately narrow: only `user_message`, only when the event carries **no** identity of its
   * own, and only on an exact text match. Anything else is passed through untouched — this is a
   * field being filled in on the way past, not a rewrite of the log (I4: the tail stays the sole
   * writer, and it wrote everything here except the name).
   */
  private attributed(ev: NormalizedEvent): unknown {
    if (ev.kind !== "user_message" || this.pendingAuthors.length === 0) return ev.data;
    const data = ev.data as { text?: unknown; userId?: unknown } | undefined;
    if (typeof data?.text !== "string" || data.userId !== undefined) return ev.data;
    this.dropStaleAuthors();
    const index = this.pendingAuthors.findIndex((pending) => pending.text === data.text);
    if (index === -1) return ev.data;
    const [author] = this.pendingAuthors.splice(index, 1);
    return { ...data, userId: author!.userId, name: author!.name };
  }

  /**
   * `by` is forwarded because in `pty` mode the vendor shows it: the `PreToolUse` hook's
   * `permissionDecisionReason` reaches both the TUI and the model, so a denial can name the person
   * who made it rather than arriving as an anonymous block. Optional, and ignored by every adapter
   * whose deny message nobody reads.
   */
  respondPermission(
    requestId: string,
    decision: "allow" | "deny",
    scope: "once" | "session",
    by?: ApprovalDecider,
  ): Promise<void> {
    return this.agent.respondPermission(requestId, decision, scope, by);
  }

  /** Emit an attributed approval_resolved event into the session's seq stream + replay
   * buffer so the transcript and late-joiners record who decided. Does NOT call the agent. */
  emitApprovalResolved(data: ApprovalResolvedData): void {
    this.emitEvent("approval_resolved", data);
  }

  /**
   * Record that a permission request can no longer be answered.
   *
   * In the seq stream rather than out of band, for the same reason `approval_resolved` is: the
   * `permission_request` this retires **is** in the replay ring and in the archive, so a withdrawal
   * delivered out of band would reach whoever happened to be attached at that instant and nobody
   * else — leaving a reconnecting client, a replay and the permanent record all still showing an
   * open question with buttons under it.
   *
   * Emitted by the manager, not by the agent's own pump, because the events this answers arrive from
   * both directions: a `pty` gate withdraws its own (through the pump, like any adapter event), and
   * the manager withdraws the ones nobody is left to speak for.
   */
  emitPermissionWithdrawn(data: PermissionWithdrawnData): void {
    this.emitEvent("permission_withdrawn", data);
  }

  /**
   * Emit an error **into the session's stream**, so it is replayed and archived like any other event.
   *
   * Distinct from the manager's out-of-band `emitError`, which carries a sentinel seq and is neither
   * replayed nor archived. That is right for a refusal that answers a command, and wrong for a
   * retraction: an `approval_resolved` this session already emitted *is* in the ring and in the
   * archive, so a correction delivered out of band would be seen by whoever was watching at the time
   * and by nobody else — leaving the permanent record still claiming a decision that never landed.
   */
  emitStreamError(message: string): void {
    this.emitEvent("error", { message });
  }

  async stop(): Promise<void> {
    await this.agent.stop();
    await this.pumping;
  }
}

/**
 * A withdrawal, and **only** the three fields a withdrawal has.
 *
 * The whole design rests on one claim: a `permission_withdrawn` can never be mistaken for a decision,
 * for as long as the record exists. That claim was true by convention — every emitter here writes the
 * right shape — and convention is not an invariant. `emitEvent` does not validate anything (no event
 * kind does), so an adapter that put `userId`, `name` or `decision` on a withdrawal would have them
 * land in the seq stream, the replay ring and the archive, where a later reader has no way to know
 * they were never meant to be there. Narrowed **here**, at the one boundary where agent-authored data
 * enters the log, so the guarantee holds regardless of what an adapter emits.
 *
 * A missing field is left missing rather than defaulted: the protocol schema is what says a
 * withdrawal needs all three, and quietly inventing a `cause` would be this function committing the
 * sin it exists to prevent.
 */
function withdrawalOnly(data: unknown): unknown {
  const d = (data ?? {}) as Record<string, unknown>;
  return {
    ...(d["requestId"] === undefined ? {} : { requestId: d["requestId"] }),
    ...(d["cause"] === undefined ? {} : { cause: d["cause"] }),
    ...(d["reason"] === undefined ? {} : { reason: d["reason"] }),
  };
}

/** Estimate an event payload's retained size without a JSON.stringify per event
 * (they arrive at agent token rates). Sums string/key lengths and charges a flat
 * cost per scalar. The walk is capped at APPROX_NODE_BUDGET nodes and
 * APPROX_DEPTH_BUDGET levels; exhausting either charges `overBudget`, i.e. treats
 * an unusual payload as large. Undercounting only loosens the ring's byte cap and
 * overcounting only shortens scrollback — neither can produce a wrong event. */
export function approxBytes(value: unknown, overBudget: number): number {
  const state = { nodes: 0, over: false };
  const total = walk(value, 0, state);
  return state.over ? overBudget : total;
}

function walk(value: unknown, depth: number, state: { nodes: number; over: boolean }): number {
  if (state.over) return 0;
  if (state.nodes >= APPROX_NODE_BUDGET || depth > APPROX_DEPTH_BUDGET) {
    state.over = true;
    return 0;
  }
  state.nodes += 1;
  if (typeof value === "string") return value.length;
  if (value === null || typeof value !== "object") return APPROX_SCALAR_BYTES;
  if (Array.isArray(value)) {
    let sum = 0;
    for (const item of value) sum += walk(item, depth + 1, state);
    return sum;
  }
  let sum = 0;
  for (const [key, item] of Object.entries(value)) sum += key.length + walk(item, depth + 1, state);
  return sum;
}
