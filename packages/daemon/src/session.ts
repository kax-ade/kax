import type { AgentSession, NormalizedEvent } from "@cadre/adapter";
import type { DaemonEventMsg } from "@cadre/protocol";

type Emit = (event: DaemonEventMsg) => void;

/** Wraps one AgentSession: owns sessionId + monotonic seq, builds protocol session.events. */
export class Session {
  private seq = 0;
  private pumping: Promise<void> | undefined;

  constructor(
    readonly sessionId: string,
    private readonly agent: AgentSession,
    private readonly emit: Emit,
    private readonly now: () => string,
  ) {}

  /** Emit the initial spawned status (seq 0), then start pumping adapter events. */
  begin(): void {
    this.emitEvent("status", { phase: "spawned" });
    this.pumping = this.pump();
  }

  private async pump(): Promise<void> {
    try {
      for await (const ev of this.agent.events) {
        this.emitEvent(ev.kind, ev.data);
      }
    } catch (err) {
      this.emitEvent("error", { message: err instanceof Error ? err.message : String(err) });
    }
  }

  private emitEvent(kind: NormalizedEvent["kind"], data: unknown): void {
    this.emit({
      type: "session.event",
      sessionId: this.sessionId,
      seq: this.seq++,
      ts: this.now(),
      event: { kind, data },
    });
  }

  send(text: string): Promise<void> {
    return this.agent.send(text);
  }

  respondPermission(
    requestId: string,
    decision: "allow" | "deny",
    scope: "once" | "session",
  ): Promise<void> {
    return this.agent.respondPermission(requestId, decision, scope);
  }

  async stop(): Promise<void> {
    await this.agent.stop();
    await this.pumping;
  }
}
