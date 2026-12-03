import { normalizeClaude } from "../claude/normalize.js";
import { extractClaudeHumanInput } from "../mirror/human-input.js";
import {
  humanTurn,
  reportUnknown,
  stamped,
  unclassifiedRecord,
  vendorTimestamp,
  type TranscriptNormalizeOptions,
} from "../mirror/transcript.js";
import type { NormalizedEvent } from "../types.js";
import type { VendorRecord } from "../vendor-record.js";

export type { TranscriptNormalizeOptions };

/**
 * Maps one line of a Claude Code transcript JSONL file
 * (`~/.claude/projects/<slug>/<session>.jsonl`) to zero or more normalized events
 * for read-only mirroring. A function of its input alone, except that it reports
 * anything it had to drop through `opts.onUnknown` (default: warn once per type).
 *
 * A transcript file is **not** the Claude Agent SDK message stream that
 * `../claude/normalize.ts` handles: it interleaves the conversation with a dozen
 * kinds of session bookkeeping. And a caller holding a whole file wants
 * `./transcript.ts` rather than this: the records form a DAG, so normalizing them
 * in file order renders both sides of a rewind. Anything this function does not classify used to
 * be emitted as `transcript_line` carrying the raw JSONL text, which the client
 * renders verbatim — 44% of the lines of a real 5,688-line transcript, and the
 * first three lines of *every* transcript. So the default here is silence: an
 * unclassified record is dropped (and its type logged once), and the raw text is
 * available only under `rawUnknownLines` for debugging.
 *
 * Record types measured over 157 real transcripts (Claude Code 2.1.x, 108,861
 * lines; every one of them classified below, none unknown), with the
 * decision taken for each:
 *
 *   assistant                 -> assistant_text / tool_call / status(thinking)
 *   user                      -> user_message / tool_result (see userRecord)
 *   system                    -> status, or error when `level: "error"`
 *   attachment                -> dropped: context injected into the model's prompt -- except a
 *                                queued `task-notification`, a background task's end
 *                                (see `queuedTaskNotification`)
 *                                (system-reminders, hook output, skill/agent
 *                                listings), not conversation the human sees
 *   last-prompt               -> dropped: duplicate of the user turn, for resume UI
 *   mode                     -> dropped: transient status-bar state
 *   permission-mode          -> session metadata for read-only approval display
 *   ai-title, custom-title,
 *     agent-name              -> dropped: session-list metadata
 *   queue-operation           -> dropped: the queued text is replayed as a real
 *                                user turn when it is dequeued
 *   file-history-snapshot,
 *     file-history-delta      -> dropped: checkpoint/undo bookkeeping
 *   worktree-state, relocated -> dropped: cwd/worktree bookkeeping
 *   pr-link                   -> pr: a PR this session opened (number, url, repository)
 *   summary                   -> dropped: resume-list title (pre-2.1 transcripts)
 *   result                    -> delegated to normalizeClaude (SDK-only in practice)
 */
export function normalizeClaudeTranscriptLine(
  line: string,
  opts: TranscriptNormalizeOptions = {},
): NormalizedEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    // A tailer only emits complete lines, so this is a corrupt or non-JSONL file
    // rather than a torn write. Nothing useful can be rendered from it.
    return unclassified(line, "<unparseable>", opts);
  }
  if (!parsed || typeof parsed !== "object") return unclassified(line, "<non-object>", opts, parsed);
  return normalizeClaudeTranscriptRecord(parsed as VendorRecord, line, opts);
}

/**
 * {@link normalizeClaudeTranscriptLine} for a record that has already been
 * parsed, which is how the adapter avoids parsing every line twice: the thread
 * reconstruction (`./thread.ts`) has to read `uuid`/`parentUuid` before deciding
 * whether the record is part of the conversation at all. `line` is only used for
 * the raw fallback under `rawUnknownLines`.
 */
export function normalizeClaudeTranscriptRecord(
  rec: VendorRecord,
  line: string,
  opts: TranscriptNormalizeOptions = {},
): NormalizedEvent[] {
  // **Issue #455**, and stamped here rather than inside each arm on purpose: the record's own
  // `timestamp` is a property of the *record*, so one read covers every arm — including `result`,
  // which delegates to the SDK normalizer, and the raw fallback under `rawUnknownLines`. A per-arm
  // copy would be several chances for one of them to leave a week-old line undated.
  return stamped(classifyRecord(rec, line, opts), vendorTimestamp(rec));
}

function classifyRecord(
  rec: VendorRecord,
  line: string,
  opts: TranscriptNormalizeOptions,
): NormalizedEvent[] {
  switch (rec.type) {
    case "assistant":
      return assistantRecord(rec, opts);
    case "user":
      return userRecord(rec, opts);
    case "system":
      return systemRecord(rec);
    case "result":
      // Not written to transcript files by any observed version; kept so a line
      // that is an SDK message still normalizes the way the live adapter does.
      return normalizeClaude(rec);
    // Named before the DROPPED_TYPES check below, which is the whole point: this
    // one used to be *in* that set.
    case "pr-link":
      return prLinkRecord(rec);
    case "attachment":
      return queuedTaskNotification(rec);
    case "permission-mode":
      return typeof rec.permissionMode === "string" && rec.permissionMode.trim()
        ? [{ kind: "status", data: { phase: "session_metadata", permissionMode: rec.permissionMode } }] : [];
    default:
      if (typeof rec.type === "string" && DROPPED_TYPES.has(rec.type)) return [];
      return unclassified(line, String(rec.type), opts, rec);
  }
}

/**
 * An `attachment` that is a background task's **end notice**, as the same `status` aside a
 * `<task-notification>` user turn becomes; every other attachment is dropped. Newer Claude Code
 * writes the notice as a `queued_command` attachment with `commandMode: "task-notification"` and
 * no user turn, and dropping it left the shell "running" forever. A queued `prompt` stays dropped:
 * it is replayed as a real user turn when dequeued. Mirrors `queued_task_notification` in
 * `crates/cadre-adapter/src/claude_tail/normalize.rs`.
 */
function queuedTaskNotification(rec: VendorRecord): NormalizedEvent[] {
  const attachment = rec.attachment;
  if (typeof attachment !== "object" || attachment === null) return [];
  if (attachment.type !== "queued_command" || attachment.commandMode !== "task-notification") return [];
  return typeof attachment.prompt === "string" ? userMessage(attachment.prompt) : [];
}

/**
 * A `pr-link` record — a pull request this session opened
 * `{sessionId, prNumber, prUrl, prRepository}` — as a `pr` event.
 *
 * **Every field is read defensively, and that is not boilerplate.** The record
 * is vendor-written text off a disk, so a field may be missing, of the wrong
 * type, or a number where a string was expected, and the line must still
 * normalize rather than being thrown away whole. Each field is therefore read on
 * its own and dropped on its own; an event with only a number, which no real
 * transcript produces but a truncated one could, is worth more than nothing.
 *
 * A record carrying **none** of the four becomes an empty `data` object rather
 * than being silently dropped, matching how every other arm here treats a thin
 * record: the event is a fact ("a pr-link line was here"), and a consumer
 * checking for `number` finds it absent. Dropping it would make an unreadable PR
 * indistinguishable from no PR, which is the defect this change undoes.
 *
 * The URL is copied **verbatim**, including a scheme `PrData` would refuse.
 * Deliberate: this layer normalizes what the vendor wrote and the schema is what
 * validates, so a hostile URL is rejected at the parse rather than being
 * rewritten here into something that merely looks checked.
 */
function prLinkRecord(rec: VendorRecord): NormalizedEvent[] {
  const data: Record<string, unknown> = {};
  // `Number.isSafeInteger` rather than a bare `typeof === "number"`, and it enforces the
  // **whole** range in one call: fractional and non-finite values would fail the schema's
  // `int().positive()`, and anything above `Number.MAX_SAFE_INTEGER` is a value the Rust
  // side holds exactly and a JS consumer rounds. `PrData.number` caps at the same number,
  // so the two agree by construction rather than by coincidence.
  if (Number.isSafeInteger(rec.prNumber) && rec.prNumber > 0) data.number = rec.prNumber;
  if (typeof rec.prUrl === "string" && rec.prUrl.length > 0) data.url = rec.prUrl;
  if (typeof rec.prRepository === "string" && rec.prRepository.length > 0) {
    data.repository = rec.prRepository;
  }
  // **`vendorSessionId`, not `sessionId`.** The vendor's field is `sessionId`; CADRE has a
  // `sessionId` of its own meaning its live handle, and the two are both plain strings, so the
  // wrong name here would read as CADRE's and typecheck. `crates/cadred/src/transcripts.rs`
  // spells the same idea `vendor_session_id`.
  if (typeof rec.sessionId === "string" && rec.sessionId.length > 0) {
    data.vendorSessionId = rec.sessionId;
  }
  return [{ kind: "pr", data }];
}

/** Known, deliberately silent: session bookkeeping a human never wanted in a transcript. */
const DROPPED_TYPES = new Set([
  "attachment",
  "last-prompt",
  "mode",
  "ai-title",
  "custom-title",
  "agent-name",
  "queue-operation",
  "file-history-snapshot",
  "file-history-delta",
  "worktree-state",
  "relocated",
  // **`pr-link` is deliberately absent.** It was dropped here for the same reason
  // the entries around it are, and that was wrong for this one: the record is the
  // only GitHub datum the product has, and dropping it made a session that opened
  // three PRs indistinguishable from one that opened none. It is classified by
  // `prLinkRecord` instead. See `EventKind`'s `pr` member.
  "summary",
]);

function unclassified(
  line: string,
  type: string,
  opts: TranscriptNormalizeOptions,
  parsed?: unknown,
): NormalizedEvent[] {
  return unclassifiedRecord("claude-tail", line, type, opts, parsed);
}

function blocksOf(rec: VendorRecord): VendorRecord[] {
  const content = rec.message?.content;
  return Array.isArray(content) ? content : [];
}

/**
 * `text` and `tool_use` map as they always have. `thinking` is the addition: an
 * extended-thinking record holds *only* a thinking block, so 596 of one file's
 * 2,429 assistant records used to render as raw JSON. It becomes a one-line
 * `status` — the same collapsed marker Claude Code draws — with the reasoning
 * text carried in `detail` so nothing is discarded on the wire. It is deliberately
 * not `assistant_text`: reasoning is not output, and conflating them is
 * unrecoverable downstream.
 */
function assistantRecord(rec: VendorRecord, opts: TranscriptNormalizeOptions): NormalizedEvent[] {
  const model = rec.message?.model;
  const metadata: NormalizedEvent[] = typeof model === "string" && model.trim() && model !== "<synthetic>"
    ? [{ kind: "status", data: { phase: "session_metadata", model } }] : [];
  return [...metadata, ...blocksOf(rec).flatMap((block): NormalizedEvent[] => {
    switch (block?.type) {
      case "text":
        return typeof block.text === "string" ? [{ kind: "assistant_text", data: { text: block.text } }] : [];
      case "tool_use":
        return toolUse(block);
      case "thinking":
        return typeof block.thinking === "string" && block.thinking.trim().length > 0
          ? [{ kind: "status", data: { phase: "thinking", detail: block.thinking } }]
          : [];
      case "redacted_thinking":
        // Encrypted by the API: a marker with no text says nothing a reader can
        // use, so it is dropped rather than emitted as a content-free status.
        return [];
      default:
        // A block type this build has never seen (a server-side tool block, say).
        // Reported so a reader that starts losing content says so in the log.
        reportUnknown("claude-tail", `assistant/${String(block?.type)}`, opts);
        return [];
    }
  })];
}

function toolUse(block: VendorRecord): NormalizedEvent[] {
  const events: NormalizedEvent[] = [
    { kind: "tool_call", data: { toolCallId: block.id, name: block.name, input: block.input } },
  ];
  const todos: unknown = block.input?.todos;
  if (block.name !== "TodoWrite" || !Array.isArray(todos)) return events;
  const entries = [];
  for (const todo of todos) {
    // A plan replaces the previous list, so a malformed row invalidates the entire update.
    const text: unknown = todo?.content;
    if (typeof text !== "string") return events;
    const status = todo.status === "in_progress" || todo.status === "completed" ? todo.status : "pending";
    entries.push({ content: text, priority: "medium", status });
  }
  events.push({ kind: "plan", data: { entries } });
  return events;
}

/**
 * A `user` record is one of three things:
 *
 *  - **tool results** (93% of them) — `content` is an array of `tool_result`
 *    blocks, mapped as before;
 *  - **a human turn** — `content` is a bare string (or `text` blocks). It used to
 *    render as raw JSON; it now becomes a `user_message`, which also gives a
 *    mirrored session a title in the sidebar. It is *not* purely what the human
 *    typed: the same payload carries whatever Claude Code injected into the turn,
 *    so it goes through `userMessage` below rather than straight onto an event;
 *  - **injected context** — the same shape but `isMeta: true` (skill bodies,
 *    caveat notices). Claude Code does not show these as turns and neither do we;
 *    the `Skill` tool call that pulled the body in is already in the transcript.
 *
 * `isCompactSummary` marks the model-written summary that replaces the dropped
 * history after a compaction. It is not a human turn, so it rides on a `status`
 * next to the `system`/`compact_boundary` record rather than being attributed to
 * the user.
 */
function userRecord(rec: VendorRecord, opts: TranscriptNormalizeOptions): NormalizedEvent[] {
  const content = rec.message?.content;
  const text = typeof content === "string" ? content : undefined;

  if (rec.isCompactSummary === true) {
    return text === undefined
      ? [{ kind: "status", data: { phase: "compact_summary" } }]
      : [{ kind: "status", data: { phase: "compact_summary", detail: text } }];
  }
  if (text !== undefined) return rec.isMeta === true ? [] : userMessage(text);
  if (!Array.isArray(content)) return [];

  // Record-level facts about the result that only the transcript carries (the live SDK stream's
  // `tool_result` block has none of them): the child an `Agent` call started, the task a background
  // `Bash` call became, and whether an `Agent` result is a launch rather than a completion. See
  // `docs/superpowers/specs/2026-09-07-claude-shells-design.md` §2.3.
  const result: Record<string, unknown> =
    typeof rec.toolUseResult === "object" && rec.toolUseResult !== null ? (rec.toolUseResult as Record<string, unknown>) : {};
  const recordString = (key: string): string | undefined => {
    const value = result[key];
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
  const agentId = recordString("agentId");
  const backgroundTaskId = recordString("backgroundTaskId");
  const isAsync = result.isAsync === true;
  const patch = content.filter((block) => block?.type === "tool_result").length === 1
    ? editPatch(result.structuredPatch) : undefined;

  return content.flatMap((block): NormalizedEvent[] => {
    switch (block?.type) {
      case "tool_result":
        return [
          {
            kind: "tool_result",
            data: {
              toolCallId: block.tool_use_id,
              output: typeof block.content === "string" ? block.content : safeJson(block.content),
              isError: block.is_error === true,
              ...(agentId === undefined ? {} : { agentId }),
              ...(backgroundTaskId === undefined ? {} : { backgroundTaskId }),
              ...(isAsync ? { async: true } : {}),
              ...(patch === undefined ? {} : { patch }),
            },
          },
        ];
      case "text":
        return rec.isMeta === true || typeof block.text !== "string" ? [] : userMessage(block.text);
      case "image":
      case "document":
        // The human pasted something a text transcript cannot render, and
        // inventing an "[image]" line would be fiction.
        return [];
      default:
        reportUnknown("claude-tail", `user/${String(block?.type)}`, opts);
        return [];
    }
  });
}

const PATCH_LINE_COUNTS = ["oldStart", "oldLines", "newStart", "newLines"];
const MAX_EDIT_PATCH_BYTES = 512 * 1024;

/** Claude's record-level patch has the original file line numbers. Match the Rust size limit. */
function editPatch(patch: unknown): unknown[] | undefined {
  if (!Array.isArray(patch) || patch.length === 0) return;
  for (const hunk of patch) {
    if (!hunk || typeof hunk !== "object") return;
    if (!PATCH_LINE_COUNTS.every((key) => Number.isSafeInteger(hunk[key]) && hunk[key] >= 0)) return;
    if (!Array.isArray(hunk.lines) || !hunk.lines.every((line: unknown) => typeof line === "string")) return;
  }
  if (new TextEncoder().encode(safeJson(patch)).length > MAX_EDIT_PATCH_BYTES) return;
  return patch;
}

/** Renders a tool_result whose `content` is structured. Guarded because a throw
 * here escapes the whole normalization of the file and leaves the reader with an
 * error instead of a conversation: V8 currently stringifies anything `JSON.parse`
 * accepted, but that is a runtime property, not a contract, and one line of a
 * transcript is not worth the other five thousand. */
function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

/**
 * A user turn's payload is what went to the model, not what the human typed: Claude Code injects
 * task notifications, slash-command markup, local command output and context reminders into it.
 * `humanTurn` splits the two, keeps the payload verbatim on the event when they differ, and
 * demotes a payload that was injected end to end from speech to a `status` aside.
 */
function userMessage(text: string): NormalizedEvent[] {
  return humanTurn(text, extractClaudeHumanInput);
}

/**
 * `status` keyed on the record's own `subtype`, with `content` carried in
 * `detail` when it has any (`local_command`, `compact_boundary`, ...).
 *
 * The exception is keyed on `level`, not on a subtype whitelist, so a subtype
 * this build has never seen still surfaces correctly: `level: "error"` is how the
 * transcript marks what Claude Code prints in red (`api_error` and friends), and
 * that belongs in `error`, not in a dim status line.
 */
function systemRecord(rec: VendorRecord): NormalizedEvent[] {
  const phase = typeof rec.subtype === "string" ? rec.subtype : "system";
  const detail = typeof rec.content === "string" && rec.content.length > 0 ? rec.content : undefined;
  if (rec.level === "error") return [{ kind: "error", data: { message: detail ?? phase } }];
  return [{ kind: "status", data: detail === undefined ? { phase } : { phase, detail } }];
}
