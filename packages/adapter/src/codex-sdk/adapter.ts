import { AsyncEventQueue } from "../internal/queue.js";
import { codexAvailability } from "../availability.js";
import {
  codexSdkOptions,
  defaultCodexExecutableDeps,
  resolveCodexExecutable,
  sdkCanResolveOwnBinary,
} from "./executable.js";
import { normalizeCodexSdk } from "./normalize.js";
import type { AgentAdapter, AgentSession, NormalizedEvent, SpawnOptions } from "../types.js";

type CodexFactory = (...args: any[]) => any;

export interface CodexSdkDeps {
  createCodex: CodexFactory;
}

/**
 * Loaded on first spawn rather than at module load, so a daemon with no Codex
 * session does not pay for the SDK's dependency graph.
 *
 * `new Codex()` resolves the CLI **in its constructor**, and the SDK's resolution has no `PATH`
 * fallback — in the engine bundle it throws `Unable to locate Codex CLI binaries …` before a
 * thread exists. So the path is resolved here instead (see `./executable.ts`), with one exception
 * that is the whole subtlety of this fix: when the SDK *can* resolve, we pass nothing and let it,
 * because `codexPathOverride` makes it discard the sidecar directories it would have prepended to
 * the child's `PATH`. When we do override, those directories come back through `env`.
 */
async function createDefaultCodex(): Promise<unknown> {
  const { Codex } = await import("@openai/codex-sdk");
  const resolved = resolveCodexExecutable(
    defaultCodexExecutableDeps(() => sdkCanResolveOwnBinary(Codex)),
  );
  return new Codex(codexSdkOptions(resolved, process.env, process.platform));
}

export class CodexSdkAdapter implements AgentAdapter {
  readonly id = "codex-sdk";
  readonly vendor = "codex" as const;
  readonly capabilities = { interactiveApprovals: false };
  /**
   * The shared `codex` probe — which is `codex-app-server`'s resolution, and therefore *conservative*
   * for this adapter: it cannot see the binary vendored inside `@openai/codex`, which the SDK can
   * resolve in a workspace install. `codexAvailabilityProbe` records why, and why the default
   * adapter's answer is the one a vendor-level advertisement should carry.
   */
  readonly probe = codexAvailability;

  constructor(private readonly deps?: CodexSdkDeps) {}

  async start(opts: SpawnOptions): Promise<AgentSession> {
    const codex: any = this.deps ? await this.deps.createCodex() : await createDefaultCodex();
    const thread = codex.startThread({ workingDirectory: opts.cwd });
    return new CodexSdkSession(thread, opts);
  }
}

class CodexSdkSession implements AgentSession {
  readonly events = new AsyncEventQueue<NormalizedEvent>();
  /** Captured from thread.started; Thread.id is null until the thread starts. */
  private startedThreadId?: string;

  constructor(private readonly thread: any, opts: SpawnOptions) {
    const initialPrompt = typeof opts.args?.prompt === "string" ? opts.args.prompt : "";
    void this.runTurn(initialPrompt);
  }

  /**
   * The native thread id, which names the rollout file the archiver tails. Without it
   * the daemon fell back to CADRE's own session id, matched no rollout, and silently
   * skipped archiving every codex-sdk session.
   */
  get vendorSessionId(): string | undefined {
    const threadId: unknown = this.thread?.id;
    return typeof threadId === "string" && threadId.length > 0 ? threadId : this.startedThreadId;
  }

  private async runTurn(prompt: string): Promise<void> {
    try {
      const { events } = await this.thread.runStreamed(prompt);
      for await (const ev of events) {
        const threadId: unknown = (ev as { thread_id?: unknown })?.thread_id;
        if (typeof threadId === "string" && threadId.length > 0) this.startedThreadId = threadId;
        for (const out of normalizeCodexSdk(ev)) this.events.push(out);
      }
    } catch (err) {
      this.events.push({ kind: "error", data: { message: err instanceof Error ? err.message : String(err) } });
    } finally {
      this.events.close();
    }
  }

  async send(text: string): Promise<void> {
    await this.runTurn(text);
  }

  async respondPermission(): Promise<void> {
    // No-op: codex-sdk runs under a static approval policy (capabilities.interactiveApprovals === false).
  }

  async stop(): Promise<void> {
    this.events.close();
  }
}
