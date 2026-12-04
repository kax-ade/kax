import { normalizeClaudeTranscriptLine, normalizeClaudeTranscriptRecord } from "./normalize.js";
import { ClaudeThread, type ThreadItem } from "./thread.js";
import type { TranscriptNormalizeOptions } from "../mirror/transcript.js";
import type { NormalizedEvent } from "../types.js";

/**
 * **A whole Claude transcript file in, a conversation out.** The one Claude entry point this package
 * exposes, and the only shape of caller left in TypeScript: an archive holds the vendor's own
 * `~/.claude/projects/<slug>/<session>.jsonl`, copied verbatim, and
 * `packages/client/src/crypto/archive-reader.ts` decrypts the whole of it in the page before it
 * renders anything. Nothing here reads a transcript incrementally any more — the live mirror is
 * `crates/cadre-adapter`.
 *
 * It exists because neither half it composes is usable alone, and picking either one on its own is a
 * bug that looks like it works (#197):
 *
 *  - {@link normalizeClaudeTranscriptLine} alone renders **both sides of a rewind**. A transcript
 *    is a DAG, not a list: editing a prompt and re-sending it leaves the abandoned draft in the
 *    file, and line by line it is indistinguishable from the prompt that was actually sent. Only
 *    `ClaudeThread` can tell them apart, by which records share a parent.
 *  - `normalizeClaude` — the Claude *Agent SDK* normalizer — silently renders almost nothing.
 *    The two shapes overlap just enough to be mistaken for each other (an `assistant` record with
 *    array content maps the same way in both), so a one-line fixture passes; a real transcript
 *    loses every human turn, because a transcript records `message.content` as a bare string,
 *    every `thinking` block, and all of the human-input extraction.
 *
 * The whole file is resolved as **one batch**, which is what makes reading a finished file simpler
 * than tailing a growing one: every fork is already knowable, so a superseded branch is dropped
 * before it can reach the caller and no `rewound` marker is ever needed. `ClaudeThread`'s node bound
 * cannot degrade this either — eviction runs after a flush, never inside one, so a single flush sees
 * every parent.
 */
export function normalizeClaudeTranscript(
  jsonl: string,
  opts: TranscriptNormalizeOptions = {},
): NormalizedEvent[] {
  const thread = new ClaudeThread({ maxNodes: Number.MAX_SAFE_INTEGER });
  // Scan lines in place with `indexOf` to avoid allocating an intermediate array of every line
  // for multi-megabyte archived transcripts.
  const len = jsonl.length;
  let pos = 0;
  while (pos < len) {
    let nl = jsonl.indexOf("\n", pos);
    if (nl === -1) nl = len;
    let end = nl;
    if (nl < len && end > pos && jsonl.charCodeAt(end - 1) === 13 /* \r */) end -= 1;
    // A trailing newline is not a record, and neither is the blank line some writers leave — which
    // is why this trims: `"  ".length > 0`, so the untrimmed guard let a whitespace-only line reach
    // the normalizer and report a diagnostic-only `<unparseable>` (#224). The Codex reader's guard
    // (`packages/client/src/crypto/archive-reader.ts`) trims for the same reason, so the two
    // vendors agree on what a blank line is.
    if (end > pos) {
      const line = jsonl.slice(pos, end);
      if (line.trim().length > 0) thread.push(line);
    }
    pos = nl + 1;
  }
  const resolved = thread.flush();
  const out: NormalizedEvent[] = [];
  for (let i = 0; i < resolved.length; i += 1) {
    const events = eventsOf(resolved[i]!, opts);
    for (let j = 0; j < events.length; j += 1) out.push(events[j]!);
  }
  return out;
}

/**
 * One item of a resolved thread as events: the step between `ClaudeThread.flush()` and the caller.
 *
 * A marker is an aside about the *shape* of the thread, so it becomes a `status`; a record the
 * reconstruction could not parse falls back to the line-based normalizer, which is the one that
 * tells `<unparseable>` from `<non-object>`. Private, because the only caller is above it: this was
 * shared with the daemon's incremental tailer until that package was deleted.
 */
function eventsOf(item: ThreadItem, opts: TranscriptNormalizeOptions): NormalizedEvent[] {
  if (item.kind === "marker") {
    return [{
      kind: "status",
      data: item.detail === undefined ? { phase: item.phase } : { phase: item.phase, detail: item.detail },
    }];
  }
  return item.record === undefined
    ? normalizeClaudeTranscriptLine(item.line, opts)
    : normalizeClaudeTranscriptRecord(item.record, item.line, opts);
}
