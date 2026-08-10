import type { AgentSession, NormalizedEvent } from "@cadre/adapter";
import type { ApprovalResolvedData, BindingChangedData, DaemonEventMsg, SessionEventMsg } from "@cadre/protocol";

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
        this.emitEvent(ev.kind, ev.data);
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

  respondPermission(
    requestId: string,
    decision: "allow" | "deny",
    scope: "once" | "session",
  ): Promise<void> {
    return this.agent.respondPermission(requestId, decision, scope);
  }

  /** Emit an attributed approval_resolved event into the session's seq stream + replay
   * buffer so the transcript and late-joiners record who decided. Does NOT call the agent. */
  emitApprovalResolved(data: ApprovalResolvedData): void {
    this.emitEvent("approval_resolved", data);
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
