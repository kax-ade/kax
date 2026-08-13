import { AsyncEventQueue } from "../internal/queue.js";
import {
  normalizeClaudeTranscriptLine,
  normalizeClaudeTranscriptRecord,
  type TranscriptNormalizeOptions,
} from "./normalize.js";
import { ClaudeThread, type ThreadItem } from "./thread.js";
import { FileTailer, tailerOptionsFromArgs } from "../mirror/tail.js";
import type { AgentAdapter, AgentSession, NormalizedEvent, SpawnOptions } from "../types.js";

/**
 * Ceiling on the records held for one branch decision. Only reached by a catch-up
 * read of a file that grew by megabytes while unwatched; past it the batch is
 * resolved as it stands, which costs the precision of a fork that straddles the
 * boundary, not correctness.
 */
const MAX_BATCH_RECORDS = 4096;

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

  /**
   * Lines in, conversation out.
   *
   * A transcript's records form a tree rather than a list, so what reaches the
   * wire is decided per *batch* rather than per line (`./thread.ts`): everything
   * the tailer has already produced is resolved together. That makes the backfill
   * window one batch — a reader attaching to a conversation the human rewound
   * gets the surviving thread, not both branches interleaved — while a live tail,
   * which yields a line at a time, still streams a line at a time.
   */
  private async pump(
    tailer: FileTailer,
    events: AsyncEventQueue<NormalizedEvent>,
    normalizeOpts: TranscriptNormalizeOptions,
  ): Promise<void> {
    const thread = new ClaudeThread();
    const resolve = (): void => {
      for (const item of thread.flush()) {
        for (const ev of eventsOf(item, normalizeOpts)) events.push(ev);
      }
    };
    try {
      for await (const line of tailer.lines) {
        thread.push(line);
        if (tailer.lines.pending === 0 || thread.pending >= MAX_BATCH_RECORDS) resolve();
      }
      resolve();
    } finally {
      events.close();
    }
  }
}

function eventsOf(item: ThreadItem, normalizeOpts: TranscriptNormalizeOptions): NormalizedEvent[] {
  if (item.kind === "marker") {
    return [{ kind: "status", data: item.detail === undefined ? { phase: item.phase } : { phase: item.phase, detail: item.detail } }];
  }
  // A line the reconstruction could not parse falls back to the line-based entry
  // point, which is the one that tells "<unparseable>" from "<non-object>".
  return item.record === undefined
    ? normalizeClaudeTranscriptLine(item.line, normalizeOpts)
    : normalizeClaudeTranscriptRecord(item.record, item.line, normalizeOpts);
}
