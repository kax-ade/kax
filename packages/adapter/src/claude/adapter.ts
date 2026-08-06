import { AsyncEventQueue } from "../internal/queue.js";
import { normalizeClaude } from "./normalize.js";
import type { AgentAdapter, AgentSession, NormalizedEvent, SpawnOptions } from "../types.js";

type QueryFn = (args: { prompt: unknown; options: Record<string, unknown> }) => any;

export interface ClaudeDeps {
  query: QueryFn;
}

/**
 * Loaded on first spawn rather than at module load. The SDK pulls in a large
 * dependency graph, and a daemon with no Claude session should not pay for it.
 */
async function loadDefaultQuery(): Promise<QueryFn> {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  return query as unknown as QueryFn;
}

export class ClaudeAdapter implements AgentAdapter {
  readonly id = "claude";
  readonly vendor = "claude" as const;
  readonly capabilities = { interactiveApprovals: true };

  constructor(private readonly deps?: ClaudeDeps) {}

  async start(opts: SpawnOptions): Promise<AgentSession> {
    const query = this.deps?.query ?? (await loadDefaultQuery());
    return new ClaudeSession(query, opts);
  }
}

type PermissionResult =
  | { behavior: "allow" }
  | { behavior: "deny"; message: string };

class ClaudeSession implements AgentSession {
  readonly events = new AsyncEventQueue<NormalizedEvent>();
  private readonly input = new AsyncEventQueue<unknown>();
  private readonly pending = new Map<string, (r: PermissionResult) => void>();
  private readonly query: any;

  constructor(queryFn: QueryFn, opts: SpawnOptions) {
    const self = this;
    async function* inputStream() {
      for await (const m of self.input) yield m;
    }
    this.query = queryFn({
      prompt: inputStream(),
      options: {
        cwd: opts.cwd,
        permissionMode: "default",
        canUseTool: (toolName: string, input: unknown, o: { toolUseID: string }) =>
          new Promise<PermissionResult>((resolve) => {
            self.pending.set(o.toolUseID, resolve);
            self.events.push({
              kind: "permission_request",
              data: { requestId: o.toolUseID, tool: toolName, input },
            });
          }),
        ...(opts.args ?? {}),
      },
    });
    void this.pump();
  }

  private async pump(): Promise<void> {
    try {
      for await (const msg of this.query) {
        for (const ev of normalizeClaude(msg)) this.events.push(ev);
      }
    } catch (err) {
      this.events.push({ kind: "error", data: { message: errMessage(err) } });
    } finally {
      this.events.close();
    }
  }

  async send(text: string): Promise<void> {
    this.input.push({ type: "user", message: { role: "user", content: text } });
  }

  async respondPermission(
    requestId: string,
    decision: "allow" | "deny",
    _scope: "once" | "session",
  ): Promise<void> {
    const resolve = this.pending.get(requestId);
    if (!resolve) return;
    this.pending.delete(requestId);
    resolve(decision === "allow" ? { behavior: "allow" } : { behavior: "deny", message: "denied by user" });
  }

  async stop(): Promise<void> {
    try {
      await this.query.interrupt?.();
    } catch {
      // best-effort
    }
    this.query.close?.();
    this.input.close();
    this.events.close();
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
