import { AsyncEventQueue } from "../internal/queue.js";
import { normalizeCodexSdk } from "./normalize.js";
import type { AgentAdapter, AgentSession, NormalizedEvent, SpawnOptions } from "../types.js";

type CodexFactory = (...args: any[]) => any;

export interface CodexSdkDeps {
  createCodex: CodexFactory;
}

/**
 * Loaded on first spawn rather than at module load, so a daemon with no Codex
 * session does not pay for the SDK's dependency graph.
 */
async function createDefaultCodex(): Promise<unknown> {
  const { Codex } = await import("@openai/codex-sdk");
  return new Codex();
}

export class CodexSdkAdapter implements AgentAdapter {
  readonly id = "codex-sdk";
  readonly vendor = "codex" as const;
  readonly capabilities = { interactiveApprovals: false };

  constructor(private readonly deps?: CodexSdkDeps) {}

  async start(opts: SpawnOptions): Promise<AgentSession> {
    const codex: any = this.deps ? await this.deps.createCodex() : await createDefaultCodex();
    const thread = codex.startThread({ workingDirectory: opts.cwd });
    return new CodexSdkSession(thread, opts);
  }
}

class CodexSdkSession implements AgentSession {
  readonly events = new AsyncEventQueue<NormalizedEvent>();

  constructor(private readonly thread: any, opts: SpawnOptions) {
    const initialPrompt = typeof opts.args?.prompt === "string" ? opts.args.prompt : "";
    void this.runTurn(initialPrompt);
  }

  private async runTurn(prompt: string): Promise<void> {
    try {
      const { events } = await this.thread.runStreamed(prompt);
      for await (const ev of events) {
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
