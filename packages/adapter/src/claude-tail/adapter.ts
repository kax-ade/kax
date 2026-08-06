import { AsyncEventQueue } from "../internal/queue.js";
import { normalizeClaude } from "../claude/normalize.js";
import { FileTailer, tailerOptionsFromArgs } from "../mirror/tail.js";
import type { AgentAdapter, AgentSession, NormalizedEvent, SpawnOptions } from "../types.js";

export class ReadOnlySessionError extends Error {
  constructor() {
    super("session is read-only (human-started mirror); use takeover to gain write access");
    this.name = "ReadOnlySessionError";
  }
}

/** Read-only adapter: mirrors a Claude transcript file. opts.args.transcriptPath
 * is required; opts.args.pollMs overrides the tail interval (tests use a small
 * value) and startOffset/backfillBytes/backfillLines/maxChunkBytes bound the
 * backfill (see FileTailerOptions). send/respondPermission reject. */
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

    void this.pump(tailer, events);
    tailer.start();

    return {
      events,
      async send() { throw new ReadOnlySessionError(); },
      async respondPermission() { throw new ReadOnlySessionError(); },
      async stop() { tailer.stop(); events.close(); },
      tailOffset: () => tailer.offset,
    };
  }

  private async pump(tailer: FileTailer, events: AsyncEventQueue<NormalizedEvent>): Promise<void> {
    try {
      for await (const line of tailer.lines) {
        for (const ev of normalizeLine(line)) events.push(ev);
      }
    } finally {
      events.close();
    }
  }
}

function normalizeLine(line: string): NormalizedEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [{ kind: "transcript_line", data: { raw: line } }];
  }
  const events = normalizeClaude(parsed);
  return events.length > 0 ? events : [{ kind: "transcript_line", data: { raw: line, parsed } }];
}
