import { AsyncEventQueue } from "../internal/queue.js";
import type {
  AgentAdapter,
  AgentSession,
  NormalizedEvent,
  SpawnOptions,
} from "../types.js";

export interface FakeAdapterOptions {
  scripted: NormalizedEvent[];
  /**
   * Make `respondPermission` reject with this message.
   *
   * The daemon records an audit entry and emits `approval_resolved` *before* the agent has confirmed
   * anything, so "the agent refused the decision" is a path with observable consequences — and one no
   * real adapter offers a way to provoke.
   */
  respondPermissionError?: string;
}

export class FakeAdapter implements AgentAdapter {
  readonly id = "fake";
  readonly vendor = "claude" as const;
  readonly capabilities = { interactiveApprovals: true };
  readonly sent: string[] = [];
  readonly decisions: { requestId: string; decision: string; scope: string }[] = [];

  constructor(private readonly options: FakeAdapterOptions) {}

  async start(_opts: SpawnOptions): Promise<AgentSession> {
    const queue = new AsyncEventQueue<NormalizedEvent>();
    for (const ev of this.options.scripted) queue.push(ev);
    queue.close();
    const self = this;
    return {
      events: queue,
      async send(text) {
        self.sent.push(text);
      },
      async respondPermission(requestId, decision, scope) {
        if (self.options.respondPermissionError !== undefined) throw new Error(self.options.respondPermissionError);
        self.decisions.push({ requestId, decision, scope });
      },
      async stop() {},
    };
  }
}
