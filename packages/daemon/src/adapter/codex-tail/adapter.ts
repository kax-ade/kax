import { AsyncEventQueue } from "../internal/queue.js";
import { normalizeCodexRollout } from "@cadre/adapter/normalize";
import { FileTailer, tailerOptionsFromArgs } from "../mirror/tail.js";
import type { TranscriptNormalizeOptions } from "@cadre/adapter/normalize";
import { ReadOnlySessionError } from "../claude-tail/adapter.js";
import type { AgentAdapter, AgentSession, NormalizedEvent, SpawnOptions } from "../types.js";

/** Read-only adapter: mirrors a Codex rollout file. opts.args.transcriptPath is
 * required; opts.args.pollMs overrides the tail interval and startOffset/
 * backfillBytes/backfillLines/maxChunkBytes bound the backfill (see
 * FileTailerOptions). opts.args.rawUnknownLines re-enables the raw JSONL fallback
 * for records the normalizer cannot classify (debugging only — see
 * `./normalize.ts`). send/respondPermission reject. */
export class CodexTailAdapter implements AgentAdapter {
  readonly id = "codex-tail";
  readonly vendor = "codex" as const;
  readonly capabilities = { interactiveApprovals: false };

  async start(opts: SpawnOptions): Promise<AgentSession> {
    const transcriptPath = opts.args?.transcriptPath;
    if (typeof transcriptPath !== "string" || transcriptPath.length === 0) {
      throw new Error("codex-tail requires a string args.transcriptPath");
    }
    const tailer = new FileTailer(transcriptPath, tailerOptionsFromArgs(opts.args));
    const events = new AsyncEventQueue<NormalizedEvent>();
    void this.pump(tailer, events, { rawUnknownLines: opts.args?.rawUnknownLines === true });
    tailer.start();
    return {
      events,
      async send() { throw new ReadOnlySessionError(); },
      async respondPermission() { throw new ReadOnlySessionError(); },
      async stop() { tailer.stop(); events.close(); },
      tailOffset: () => tailer.offset,
    };
  }

  private async pump(
    tailer: FileTailer,
    events: AsyncEventQueue<NormalizedEvent>,
    normalizeOpts: TranscriptNormalizeOptions,
  ): Promise<void> {
    try {
      for await (const line of tailer.lines) {
        for (const ev of normalizeCodexRollout(line, normalizeOpts)) events.push(ev);
      }
    } finally {
      events.close();
    }
  }
}
