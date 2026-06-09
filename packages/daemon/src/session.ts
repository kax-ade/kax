import type { AgentSession, NormalizedEvent } from "@cadre/adapter";
import type { ApprovalResolvedData, DaemonEventMsg, SessionEventMsg } from "@cadre/protocol";

type Emit = (event: DaemonEventMsg) => void;

export interface SessionOptions {
  /** Max retained session.events for replay-on-attach (count, not bytes). Default 1000. */
  bufferLimit?: number;
  onClose?: (sessionId: string, status: "ended" | "error") => void;
}

const DEFAULT_BUFFER_LIMIT = 1000;

/** Wraps one AgentSession: owns sessionId + monotonic seq, builds protocol session.events,
 * retains a bounded ring of emitted events for replay-on-attach. */
export class Session {
  private seq = 0;
  private pumping: Promise<void> | undefined;
  private readonly buffer: SessionEventMsg[] = [];
  private readonly bufferLimit: number;
  private readonly onClose?: (sessionId: string, status: "ended" | "error") => void;

  constructor(
    readonly sessionId: string,
    private readonly agent: AgentSession,
    private readonly emit: Emit,
    private readonly now: () => string,
    options: SessionOptions = {},
  ) {
    this.bufferLimit = options.bufferLimit ?? DEFAULT_BUFFER_LIMIT;
    this.onClose = options.onClose;
  }

  begin(): void {
    this.emitEvent("status", { phase: "spawned" });
    this.pumping = this.pump();
  }

  /** Buffered events with seq >= fromSeq, in seq order. */
  buffered(fromSeq = 0): SessionEventMsg[] {
    return this.buffer.filter((e) => e.seq >= fromSeq);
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
    this.buffer.push(event);
    // Plain array shift is O(n) but fine: bufferLimit <= 1000 and trim fires at most once per event.
    if (this.buffer.length > this.bufferLimit) this.buffer.shift();
    this.emit(event);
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

  async stop(): Promise<void> {
    await this.agent.stop();
    await this.pumping;
  }
}
