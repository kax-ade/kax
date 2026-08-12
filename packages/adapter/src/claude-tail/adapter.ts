import { AsyncEventQueue } from "../internal/queue.js";
import { normalizeClaudeTranscriptLine, type TranscriptNormalizeOptions } from "./normalize.js";
import { FileTailer, tailerOptionsFromArgs } from "../mirror/tail.js";
import type { AgentAdapter, AgentSession, NormalizedEvent, SpawnOptions } from "../types.js";

export class ReadOnlySessionError extends Error {
  constructor() {
    super("this session is not CADRE's to write to: something outside it holds the conversation");
    this.name = "ReadOnlySessionError";
  }
}

/** Read-only adapter: mirrors a Claude transcript file. opts.args.transcriptPath
 * is required; opts.args.pollMs overrides the tail interval (tests use a small
 * value) and startOffset/backfillBytes/backfillLines/maxChunkBytes bound the
 * backfill (see FileTailerOptions). opts.args.rawUnknownLines re-enables the raw
 * JSONL fallback for records the normalizer cannot classify (debugging only —
 * see `./normalize.ts`). send/respondPermission reject. */
export class ClaudeTailAdapter implements AgentAdapter {
  readonly id = "claude-tail";
  readonly vendor = "claude" as const;
  readonly capabilities = { interactiveApprovals: false };

  async start(opts: SpawnOptions): Promise<AgentSession> {
    const transcriptPath = opts.args?.transcriptPath;
    if (typeof transcriptPath !== "string" || transcriptPath.length === 0) {
      throw new Error("claude-tail requires a string args.transcriptPath");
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
        for (const ev of normalizeClaudeTranscriptLine(line, normalizeOpts)) events.push(ev);
      }
    } finally {
      events.close();
    }
  }
}
