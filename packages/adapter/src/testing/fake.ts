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
  /**
   * Keep the event stream open until `stop()`, instead of closing it after the scripted events.
   *
   * **This matters, and it used not to.** Closing the stream is how an agent says it is *gone*: the
   * daemon ends the session on it, and — since `permission_withdrawn` exists — retires every
   * question the agent was still holding, because a decision made afterwards can reach nothing. A
   * fake that closes the instant it starts therefore models a CLI that exited before anyone could
   * answer, which is exactly the wrong fixture for a test about *answering*: the scripted
   * `permission_request` is withdrawn in the same tick it is raised.
   *
   * So a test that decides a request after spawning sets this. One that only reads the scripted
   * events (and wants the session to end) leaves it alone.
   */
  keepOpen?: boolean;
  /**
   * Claim {@link AgentSession.sessionScopedApprovals}. Off by default, which is the majority truth:
   * only `codex-app-server` can persist an approval rule, and the daemon refuses a
   * `scope: "session"` decision for every agent that cannot.
   */
  sessionScopedApprovals?: boolean;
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
    if (this.options.keepOpen !== true) queue.close();
    const self = this;
    return {
      events: queue,
      ...(this.options.sessionScopedApprovals === true ? { sessionScopedApprovals: true } : {}),
      async send(text) {
        self.sent.push(text);
      },
      async respondPermission(requestId, decision, scope) {
        if (self.options.respondPermissionError !== undefined) throw new Error(self.options.respondPermissionError);
        self.decisions.push({ requestId, decision, scope });
      },
      async stop() {
        queue.close();
      },
    };
  }
}
