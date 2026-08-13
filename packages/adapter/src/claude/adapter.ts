import { AsyncEventQueue } from "../internal/queue.js";
import { claudeAvailability } from "../availability.js";
import { defaultClaudeExecutableDeps, resolveClaudeExecutable } from "./executable.js";
import { normalizeClaude } from "./normalize.js";
import type { AgentAdapter, AgentSession, NormalizedEvent, SpawnOptions } from "../types.js";

type QueryFn = (args: { prompt: unknown; options: Record<string, unknown> }) => any;

/**
 * The test seam. Production builds a {@link ClaudeAdapter} with no deps (`packages/cli/src/host.ts`)
 * and gets {@link loadDefaultDeps}: the real SDK *and* the real executable resolver, together.
 * Passing a fake `query` therefore also opts out of resolution, which is what a unit test wants —
 * there is no CLI to find — but it does mean the two must be substituted as a pair.
 */
export interface ClaudeDeps {
  query: QueryFn;
  /** Where the `claude` executable lives (see `./executable.ts`). Omitted means "do not pass one". */
  resolveExecutable?: () => string;
}

/**
 * Loaded on first spawn rather than at module load. The SDK pulls in a large
 * dependency graph, and a daemon with no Claude session should not pay for it.
 */
async function loadDefaultDeps(): Promise<Required<ClaudeDeps>> {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  return {
    query: query as unknown as QueryFn,
    resolveExecutable: () => resolveClaudeExecutable(defaultClaudeExecutableDeps()),
  };
}

export class ClaudeAdapter implements AgentAdapter {
  readonly id = "claude";
  readonly vendor = "claude" as const;
  readonly capabilities = { interactiveApprovals: true };
  /**
   * The same resolution {@link start} performs, asked without spawning anything — and shared with
   * `ClaudePtyAdapter`, which needs the identical executable.
   */
  readonly probe = claudeAvailability;

  constructor(private readonly deps?: ClaudeDeps) {}

  async start(opts: SpawnOptions): Promise<AgentSession> {
    const deps = this.deps ?? (await loadDefaultDeps());
    // A caller who already knows the path outranks the search — and must not be denied a session
    // because the search would have failed, so it does not run at all in that case.
    const fromArgs = opts.args?.pathToClaudeCodeExecutable;
    const executable =
      typeof fromArgs === "string" && fromArgs.length > 0 ? fromArgs : deps.resolveExecutable?.();
    return new ClaudeSession(deps.query, opts, executable);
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

  constructor(queryFn: QueryFn, opts: SpawnOptions, pathToClaudeCodeExecutable?: string) {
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
        // Typed binding fields first, so an explicit `args` key still wins — `args` is the escape
        // hatch for anything this layer has not modelled and must stay the more specific one.
        ...(opts.model === undefined ? {} : { model: opts.model }),
        // Merged over `process.env` rather than replacing it: the SDK documents that omitting `env`
        // inherits the parent environment, so handing it a bare `{ ANTHROPIC_BASE_URL }` would strip
        // PATH and the credentials from the subprocess.
        ...(opts.env === undefined ? {} : { env: { ...process.env, ...opts.env } }),
        ...(opts.mcpServers === undefined ? {} : { mcpServers: opts.mcpServers }),
        ...(opts.args ?? {}),
        // After the spread, because `start` already gave `args` precedence when it named a path:
        // an `args` key present but `undefined` must not clobber the resolved one and hand the SDK
        // back its own broken lookup.
        ...(pathToClaudeCodeExecutable === undefined ? {} : { pathToClaudeCodeExecutable }),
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

  /**
   * T0 rebind: `Query.setModel` is documented as "change the model used for subsequent responses",
   * available only in streaming input mode — which is the mode this adapter always uses.
   *
   * Throws rather than no-ops when the SDK build has no `setModel`, because the daemon's contract is
   * that a T0 that cannot happen becomes a *reported* T1, never a silent nothing.
   */
  async setModel(model: string): Promise<void> {
    if (typeof this.query.setModel !== "function") {
      throw new Error("this Claude SDK build cannot change model in place");
    }
    await this.query.setModel(model);
  }

  /** Stop the turn in flight, leaving the session usable. Best-effort, like `stop`'s own call. */
  async interrupt(): Promise<void> {
    try {
      await this.query.interrupt?.();
    } catch {
      // best-effort: a query with no turn under way rejects, and that is not a failure to report
    }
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
